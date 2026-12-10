import {type Logger, createLogger} from '@subsquid/logger'
import type {BlockRef, DataSource} from '@subsquid/util-internal-data-source'

import {delay} from './async'
import type {ProbeResult} from './capability'
import {Claims, type HeightKind} from './claims'
import {type SourceErrorInfo, capabilityFailure, classifyError, isTransientError} from './diagnostics'
import {SourceHealth} from './health'
import {AllSourcesDownError, type ResolvedPolicy} from './policy'
import {ProbeSchedule} from './probe-schedule'
import {SwitchUpProbation} from './probation'
import {ReclaimBackoff} from './reclaim'
import {type FailedRequest, REFUSAL_WARN_AFTER, Refusals} from './refusals'
import {type SelectionSlot, type Sweep, pick, sourcesToAvoid} from './selection'

export interface RankedSource<B> {
    readonly name: string
    readonly source: DataSource<B>
    /**
     * Full, infrequent capability probe — verifies the source can still serve the query's data.
     * `atBlock` is the block height the supervisor wants probed (near the current indexing
     * position, clamped off the chain tip); the probe should confirm the source can serve the
     * configured data *at that depth* and resolve not-`ok` (with a cause) if it cannot.
     */
    readonly probeCapability?: (atBlock: number) => Promise<ProbeResult>
}

/** Everything the fallback keeps per source, whichever stream is being read. */
export interface SourceSlot<B> {
    /**
     * The caller's own object, not a copy: a `RankedSource` may define its members on a prototype
     * (getters, methods), which a copy would lose.
     */
    readonly ranked: RankedSource<B>
    readonly health: SourceHealth
    /** When its capability probe may run, see {@link ProbeSchedule}. */
    readonly probe: ProbeSchedule
    /** How long switch-up and selection stay away after a failure for not delivering. */
    readonly reclaim: ReclaimBackoff
    /** Its switch-up probation, see {@link SwitchUpProbation}. */
    readonly probation: SwitchUpProbation
    /** Its refusals of the stream's requests in a row, see {@link Refusals}. */
    readonly refusals: Refusals
}

/** What a stream reads of a source's record, see {@link PoolView}. */
export interface SlotView<B> extends SelectionSlot {
    readonly ranked: Readonly<Pick<RankedSource<B>, 'name' | 'source'>>
    readonly reclaim: Readonly<Pick<ReclaimBackoff, 'keptAway' | 'supplyRate'>>
}

/** A wait that ends early, see `SourcePool.nextEligible`: a stream's `PoolLease`. */
export interface Revocable {
    readonly revoked: boolean
    race<T>(promise: Promise<T>): Promise<unknown>
}

/**
 * What a stream and its per-stream collaborators read of the source pool: nothing through which
 * they could change what the next stream shares. The stream records its changes in a `PoolWrites`,
 * and applies them only while it has not been released (`FallbackStream.commit`).
 *
 * One read moves state: `SourceHealth.state` turns an `unhealthy` source `unknown` once its
 * cooldown is over. That is driven by time, and happens at the next read by anyone, whoever reads.
 */
export interface PoolView<B> {
    readonly policy: ResolvedPolicy
    readonly logger: Logger
    readonly getBlockRef: (block: B) => BlockRef
    readonly slots: readonly SlotView<B>[]
    readonly claims: Readonly<Pick<Claims, 'known' | 'lastFailed' | 'last'>>
}

/**
 * The ranked sources of a `FallbackDataSource` and everything that outlives a stream: each source's
 * health, claims, probation, reclaim backoff, refusals and capability probe, which source is
 * active, and how the next one is picked. The streams (`stream.ts`) and head delegation (`heads.ts`)
 * act through it. Which source is active changes with the stream being read; head delegation
 * reports none active only while no stream is being read (see `HeadDelegation`).
 */
export class SourcePool<B> implements PoolView<B> {
    /** One record per source, in the ranked order of the options. Claims are kept in {@link claims}. */
    readonly slots: readonly SourceSlot<B>[]
    /** Per source: what it claims it can serve, see {@link Claims}. */
    readonly claims: Claims
    // Static, VM-agnostic namespace (`sqd:<component>`, like `sqd:evm-rpc`) — the supervisor is not
    // EVM-specific; the cause is also exported through `metrics()` for a metrics surface.
    readonly logger: Logger = createLogger('sqd:fallback')

    #active: number | undefined
    /** Last source we drove, retained across an all-down gap so switch-counting stays correct. */
    #lastActive: number | undefined
    #switchCount = 0

    constructor(
        sources: readonly RankedSource<B>[],
        readonly policy: ResolvedPolicy,
        /** Extracts a source's chain position from a yielded block (for resume after a switch). */
        readonly getBlockRef: (block: B) => BlockRef,
    ) {
        this.slots = sources.map((s) => ({
            ranked: s,
            health: new SourceHealth(policy, !!s.probeCapability),
            probe: new ProbeSchedule(),
            probation: new SwitchUpProbation(),
            refusals: new Refusals(),
            reclaim: new ReclaimBackoff(policy.reclaimBackoffMs, policy.maxReclaimBackoffMs),
        }))
        this.claims = new Claims(this.slots.length, policy, {
            request: (i, kind) => {
                let source = this.slots[i].ranked.source
                return kind === 'finalized' ? source.getFinalizedHead() : source.getHead()
            },
            // A head query *is* the liveness signal: a success records a liveness pass, which
            // resets the consecutive-fail counter so earlier transient blips don't accumulate toward
            // `livenessFailThreshold` across intervening successes. A failure is gated on that
            // threshold rather than condemning the source on a single blip.
            passed: (i) => this.slots[i].health.onLivenessPass(),
            failed: (i, e) => this.failSource(i, classifyError('liveness', e), 'head'),
        })
    }

    /** The source the stream drives; `undefined` while it waits for one to become eligible. */
    get activeIndex(): number | undefined {
        return this.#active
    }

    /** How many times the driven source changed. */
    get switchCount(): number {
        return this.#switchCount
    }

    /**
     * The source to use next, re-selected at each call (after a caller's failover). Chooses only:
     * the stream marks the source it drives itself ({@link activate}, {@link deactivate}), and head
     * delegation, which picks a source to ask for a head the same way, changes nothing here.
     *
     * When nothing is eligible it waits out the all-down poll, retrying until a source recovers, or
     * throws `AllSourcesDownError` once the all-down timeout elapses (counted from the start of this
     * call). For a stream (its `lease`) that is released meanwhile it resolves `undefined`.
     * `whileAllDown` is called at each poll that finds nothing eligible, before it waits.
     *
     * `sweep` skips the sources the caller condemned during the current sweep (see `Sweep.exhaust`)
     * until every other candidate has been tried. Without this, a
     * failure that takes at least `cooldownMs` to surface (a request timeout) lets the first condemned
     * source cool down while the next one is still failing, and the sweep restarts from index 0
     * forever: `[hung A, hung B, healthy C]` never reaches C. Once no unexhausted candidate is left,
     * the sweep starts over with every recovered source.
     *
     * Eager switch-up steers the pick to its target by passing over the sources more preferred than
     * it (behind the frontier, or not yet proven) for the rest of the sweep (see {@link Sweep}).
     * The next delivered batch ends the sweep.
     *
     * A source that was failed over for not delivering and is still kept away (`reclaimBackoffMs`)
     * is avoided while any other source is eligible. It still claims the tip, so it would
     * otherwise be the first choice of every new stream (the batch processor opens one after each
     * chain reorganisation) as soon as its cooldown ends.
     */
    nextEligible(sweep: Sweep, o?: {whileAllDown?: () => void}): Promise<number>
    nextEligible(sweep: Sweep, o: {lease: Revocable; whileAllDown?: () => void}): Promise<number | undefined>
    async nextEligible(
        sweep: Sweep,
        {lease, whileAllDown}: {lease?: Revocable; whileAllDown?: () => void} = {},
    ): Promise<number | undefined> {
        let allDownSince: number | undefined
        while (true) {
            // A stream that has ended stops here: waiting out the all-down poll is the next
            // stream's business now.
            if (lease?.revoked) return undefined
            let next = this.pick(sweep)
            if (next != null) return next
            whileAllDown?.()
            allDownSince ??= this.policy.clock()
            if (!(await this.waitAllDown(allDownSince, lease))) throw new AllSourcesDownError()
        }
    }

    /** The eligible source to use next, if any, see {@link nextEligible}. Ends a complete sweep. */
    pick(sweep: Sweep): number | undefined {
        let next = this.#pick(sweep)
        if (next == null && sweep.skipping) {
            sweep.end() // sweep complete: retry whatever has recovered since
            next = this.#pick(sweep)
        }
        return next
    }

    #pick(sweep: Sweep): number | undefined {
        let skip = sweep.skip()
        let avoid = sourcesToAvoid(this.slots, {
            last: this.#lastActive,
            skip,
            eager: this.policy.preferPrimary === 'eager',
            probationMs: this.policy.switchUpProbationMs,
            now: this.policy.clock(),
        })
        return pick(this.slots, skip, avoid)
    }

    /**
     * Wait one `allDownPollMs`. Returns true if it waited (should retry), false if the all-down
     * timeout has elapsed since `since`. The wait ends early when `lease` is revoked.
     */
    async waitAllDown(since: number, lease?: Revocable): Promise<boolean> {
        if (this.policy.allDownTimeoutMs != null && this.policy.clock() - since >= this.policy.allDownTimeoutMs) {
            return false
        }
        let pause = delay(this.policy.allDownPollMs)
        try {
            await (lease?.race(pause.promise) ?? pause.promise)
        } finally {
            pause.cancel()
        }
        return true
    }

    /**
     * Source `i` becomes the active one. Taken back from another source: a spell of good service
     * on it starts now; a new stream on the source that was already being driven continues the
     * spell (see `ReclaimBackoff`). Returns whether that was a switch: then whatever described the
     * source driven before (the freshness gauges) does not describe this one.
     */
    activate(i: number): boolean {
        if (this.#lastActive !== i) this.slots[i].reclaim.takenBack(this.policy.clock())
        this.slots[i].probation.reset() // driven, not a candidate
        // Count a switch against the last source we drove (not the active one, which is cleared
        // during an all-down gap) so resuming on a *different* source after the gap still
        // registers, and resuming on the *same* one does not.
        let switched = this.#lastActive !== undefined && this.#lastActive !== i
        if (switched) this.#switchCount++
        this.#lastActive = i
        this.#active = i
        return switched
    }

    /** No source is being driven: none is eligible, and the stream waits for one to recover. */
    deactivate(): void {
        this.#active = undefined
    }

    /** Source `i` delivered a batch: its health and refusals record it. */
    delivered(i: number): void {
        let slot = this.slots[i]
        slot.health.onDelivered()
        slot.refusals.onDelivered()
    }

    /** Fail source `i` over: feed the failure to its health and end its part in the sweep. */
    condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        this.failSource(i, cause, 'data')
        sweep.exhaust(i, this.slots[i])
    }

    /**
     * Feed a failure to source `i`'s health (the `check` selects the signal), then log *why* — but
     * only when it actually flips the source unhealthy, so a log line always marks a real transition
     * (liveness fails are noisy until they trip the threshold). The bounded `reason`/`code`/`check`
     * also reach the metrics; the full `detail` (incl. the request) is logged, never a label.
     * `request` says which request failed, for its refusals (see `isRefusal`).
     */
    failSource(i: number, cause: SourceErrorInfo, request: FailedRequest): void {
        let {health, refusals, probation, ranked} = this.slots[i]
        let name = ranked.name
        let before = health.state
        health.onFailure(cause)
        if (refusals.onFailure(cause, request)) {
            this.logger.warn(
                {source: name, check: cause.check, reason: cause.reason, code: cause.code},
                `fallback source "${name}" refused the stream's requests ${REFUSAL_WARN_AFTER} times in a row ` +
                    `(${cause.reason} ${cause.code}) without delivering a block. It may not be able to serve ` +
                    `this indexer at all: an RPC source in a fallback needs the headroom to serve the indexer's ` +
                    `full request rate on its own, including catch-up after a failover. Last refusal: ${cause.detail}`,
            )
        }
        if (before !== 'unhealthy' && health.state === 'unhealthy') {
            probation.reset() // fell back: its probation starts over
            this.logger.warn(
                {source: name, check: cause.check, reason: cause.reason, code: cause.code},
                `fallback source "${name}" marked unhealthy: ${cause.detail}`,
            )
        }
    }

    /**
     * Fire a source's optional capability probe once it is proven reachable, feeding the result
     * into its health. A source that declares a `probeCapability` cannot become `healthy` on
     * liveness alone — capability must be confirmed — so without this it could never be switched up
     * to. Fire-and-forget (a full capability slice must not block the boundary), and never
     * concurrently for the same source. Periodic re-verification, to catch a source that *loses*
     * capability after confirmation, is a future refinement.
     */
    maybeProbeCapability(i: number, kind: HeightKind, frontier: number): void {
        let slot = this.slots[i]
        // Read from the caller's object at each probe: it may be defined on a prototype.
        let probe = slot.ranked.probeCapability
        if (!probe || slot.health.capabilityConfirmed || !slot.probe.canStart(this.policy.clock())) return

        let claimed = this.claims.last(i, kind)?.height
        if (claimed == null) return // need a claim to clamp off the tip; skip until one is known

        // Served vs claimed, on purpose: the probe targets the block the stream is about to read
        // (served frontier + lookahead), so during a backfill it verifies the depth it will read in
        // bulk (archive pruning, trace API at old blocks); it is clamped below the source's own claim
        // (minus `capabilityTipMargin`) so a caught-up source probes a settled block it says it has.
        let target = Math.max(
            0,
            Math.min(frontier + this.policy.capabilityLookahead, claimed - this.policy.capabilityTipMargin),
        )

        slot.probe.started()
        // `Promise.resolve().then(() => probe(target))` normalizes a *synchronously*-throwing custom
        // probe into a rejection, so the throw can't escape this method (leaving the probe in
        // flight for good and blocking all future probes for the source) — it flows to the
        // rejection handler and the `.finally` still settles it.
        Promise.resolve()
            .then(() => probe(target))
            .then(
                (r) => {
                    if (r.ok) {
                        slot.health.onCapabilityConfirmed()
                    } else {
                        this.#probeFailed(i, r.cause ?? capabilityFailure('probe reported not-capable'))
                    }
                },
                // A custom probe that throws: a transient error (rate limited, overloaded, a dropped
                // connection) is evidence about liveness, any other about capability.
                (e) => this.#probeFailed(i, classifyError(isTransientError(e) ? 'liveness' : 'capability', e)),
            )
            .finally(() => {
                slot.probe.settled()
            })
    }

    /**
     * A capability probe failed. The probe runs only while the source's capability is unconfirmed.
     * One that could not get an answer (a liveness cause: the endpoint was rate limited or
     * overloaded) counts towards `livenessFailThreshold` like a failed head poll, rather than
     * condemning the source at once, and the next probe waits `cooldownMs`. Any other cause says the
     * source cannot serve the query, and condemns it at once.
     */
    #probeFailed(i: number, cause: SourceErrorInfo): void {
        if (cause.check === 'liveness') this.slots[i].probe.holdUntil(this.policy.clock() + this.policy.cooldownMs)
        this.failSource(i, cause, 'data')
    }
}
