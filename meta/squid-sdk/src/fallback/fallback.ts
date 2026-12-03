import {Logger, createLogger} from '@subsquid/logger'
import {BlockBatch, BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-source'
import type {MetricsSink} from '@subsquid/util-internal-processor-tools'
import {FiniteRange} from '@subsquid/util-internal-range'

import {EndSignal, delay, safeReturn} from './async'
import {ProbeResult} from './capability'
import {Claims, type HeightKind} from './claims'
import {SourceErrorInfo, capabilityFailure, classifyError, isTransientError} from './diagnostics'
import {SourceHealth} from './health'
import {fallbackMetricsSink} from './metrics'
import type {PaceRates, PaceShortfall, PaceVerdict} from './pace'
import {AllSourcesDownError, FallbackPolicy, Health, ResolvedPolicy, resolvePolicy} from './policy'
import {ReclaimBackoff} from './reclaim'
import {Selector, Sweep, passedOver} from './selector'
import {HeadDelegation} from './heads'
import {ProbeSchedule} from './probe-schedule'
import {SwitchUpProbation} from './probation'
import {REFUSAL_WARN_AFTER, Refusals} from './refusals'
import {eligibleOthers, exhaust} from './slots'
import {FallbackStream, type SelectingStream, type StreamGauges, type StreamHost} from './stream'

/** A structured snapshot of the fallback's observable state, for a metrics surface. */
export interface FallbackMetrics {
    activeIndex: number | undefined
    switchCount: number
    /** Delivery lag: the best height another source claims, minus the stream's served frontier. */
    lag: number
    /**
     * Source lag: the best height another source claims, minus the height the active source claims
     * or, if higher, the last block it delivered on this stream.
     */
    sourceLag: number
    staleness: number
    chainStalled: boolean
    /** Best known chain height: the larger of the other sources' best claim and the served frontier. */
    chainHead: number | undefined
    sources: {
        name: string
        health: Health
        active: boolean
        cause?: SourceErrorInfo
        /** Highest block this source delivered on the current stream (verified by the data). */
        servedHeight?: number
        /** Height this source last claimed for the current stream kind (latest or finalized). */
        claimedHeight?: number
        /**
         * Refusals of the stream's requests in a row since it last delivered (see `Refusals`).
         * Optional for snapshots built by other `metrics()` implementations; read as `0` if absent.
         */
        refusals?: number
    }[]
    /**
     * The last judged starvation window of the active source, while the stream is behind; see
     * {@link PaceVerdict}. `undefined` while the stream keeps within `maxLagBlocks` of the tip.
     */
    pace?: PaceReport
}

/** A judged starvation window, for logs and metrics. */
export interface PaceReport {
    verdict: PaceVerdict
    /** Why the source was too slow, unless the verdict is `keeping_up` or `consumer_too_slow`. */
    shortfall?: PaceShortfall
    rates: PaceRates
}

/**
 * The two heights the supervisor tracks per source are kept apart on purpose:
 *
 * - served: the highest block the source actually delivered on the current stream (`served`). It
 *   is verified by the data itself, and only the active source moves it.
 * - claimed: what the source says it can serve (`getHead()` / `getFinalizedHead()`, i.e. Portal
 *   `/head` and `/finalized-head`, RPC `eth_blockNumber` or the `finalized` tag), held by
 *   {@link Claims}. Informative but unverified: a source can claim blocks it then fails to deliver,
 *   or lag behind its own claim.
 */

/** Everything the supervisor keeps per source, in the ranked order of `options.sources`. */
export interface SourceSlot<B> {
    /**
     * The caller's own object, not a copy: a `RankedSource` may define its members on a prototype
     * (getters, methods), which a copy would lose.
     */
    ranked: RankedSource<B>
    health: SourceHealth
    /** When its capability probe may run, see {@link ProbeSchedule}. */
    probe: ProbeSchedule
    /** The highest block it delivered on the current stream (verified by the data). */
    served?: number
    /** How long switch-up and selection stay away after a failure for not delivering. */
    reclaim: ReclaimBackoff
    /** Its switch-up probation, see {@link SwitchUpProbation}. */
    probation: SwitchUpProbation
    /** Its refusals of the stream's requests in a row, see {@link Refusals}. */
    refusals: Refusals
}

export interface RankedSource<B> {
    name: string
    source: DataSource<B>
    /**
     * Full, infrequent capability probe — verifies the source can still serve the query's data.
     * `atBlock` is the block height the supervisor wants probed (near the current indexing
     * position, clamped off the chain tip); the probe should confirm the source can serve the
     * configured data *at that depth* and resolve not-`ok` (with a cause) if it cannot.
     */
    probeCapability?: (atBlock: number) => Promise<ProbeResult>
}

export interface FallbackDataSourceOptions<B> {
    sources: RankedSource<B>[]
    /** Extracts a source's chain position from a yielded block (for resume after a switch). */
    getBlockRef: (block: B) => BlockRef
    policy?: FallbackPolicy
}

/**
 * A meta `DataSource<B>` built from an ordered list of sources. It drives the lowest-index
 * *healthy* (or, optimistically at startup, `unknown`) source; on a non-fork stream error it
 * marks that source unhealthy and resumes the *next* source from the last committed position.
 * Because position is a `{number, hash}` pair and the sources are stateless, a fork straddling a
 * switch is just an ordinary reorg: `ForkException` is propagated untouched and the consumer's
 * existing rollback machinery handles it. `finalizedHead` is passed through unchanged —
 * the finalized high-watermark is the stateful target's job, not this stateless source's.
 *
 * **Served vs claimed heights.** Every decision distinguishes what a source has *served* (blocks it
 * delivered) from what it *claims* (its head endpoints, see {@link Claims}). The stream's
 * served `frontier` is the last block delivered from any source. Comparisons are like for like by
 * default: claims are compared with claims (is the active source itself behind?), served with
 * served. Where a claim is compared with the served frontier, the comment at that comparison says
 * why. In short:
 *
 * - lag failover: fires only when the active source's *claim* trails the other sources' best
 *   *claim* by more than `maxLagBlocks`, once the stream has read what it claims. The served
 *   frontier only gates whether the check runs, so a consumer that is slower than a healthy
 *   source never fails it over;
 * - staleness: a stream that served nothing for `maxStalenessMs` while others claim blocks beyond
 *   the frontier fails over;
 * - starvation: a claim is unverified, so a source that claims the tip but, over
 *   `paceWindowMs` of waiting on it, supplies blocks too slowly for the stream to keep up (given
 *   the chain's pace and the consumer's, see `pace.ts`) fails over too. Only served heights and
 *   the time spent waiting on the source and in the consumer decide this, see
 *   `FallbackStream.starvedBySource`. A source
 *   that showed its pace on the stream may be too slow for `slowdownGraceMs`. A source failed
 *   this way still claims the tip, so eager switch-up stays away from it for `reclaimBackoffMs`;
 *   and when every source has failed this way, the stream stays on the least slow one;
 * - switch-up: a candidate's last answered claim must reach the frontier (minus `maxLagBlocks`),
 *   at every boundary for `switchUpProbationMs`;
 * - head delegation reports the *claim* of the source the stream is driving.
 *
 * **One stream at a time, ended explicitly.** Before reading another stream from the same
 * instance, end the previous one: `return()` on its iterator, or `break` out of its `for await`
 * loop. A new stream while the previous one is still open throws; see {@link getStream}.
 */
export class FallbackDataSource<B> implements DataSource<B> {
    /** One record per source, see {@link SourceSlot}. Claims are kept in {@link Claims}. */
    private slots: SourceSlot<B>[]
    private getBlockRef: (block: B) => BlockRef
    readonly policy: ResolvedPolicy
    /** Each source's health (the slots' own objects), for metrics and tests. */
    readonly health: SourceHealth[]
    private selector: Selector
    // Static, VM-agnostic namespace (`sqd:<component>`, like `sqd:evm-rpc`) — the supervisor is not
    // EVM-specific; the cause is also exported through `metrics()` for a metrics surface.
    private logger: Logger = createLogger('sqd:fallback')

    /** Observable state (for metrics). */
    activeIndex: number | undefined
    switchCount = 0
    /** The gauges the stream being read keeps up to date, see {@link StreamGauges}. */
    #gauges: StreamGauges = {lag: 0, staleness: 0, chainHead: undefined, chainStalled: false, pace: undefined}
    /** What a stream needs from this supervisor, see {@link StreamHost}. */
    #host: StreamHost<B>
    /** Head delegation, see {@link HeadDelegation}. */
    #heads: HeadDelegation<B>

    /**
     * The most recently started stream (see {@link FallbackStream}): the one being read while
     * it is `#current`. Metrics and head delegation read its kind, frontier and delivery state.
     */
    #lastStream: FallbackStream<B> | undefined
    /** Per source: what it claims it can serve, see {@link Claims}. */
    private claims: Claims
    /** Last source we drove, retained across an all-down gap so switch-counting stays correct. */
    #lastActive: number | undefined
    /** The stream being read, until it ends or its consumer calls `return()`, see {@link getStream}. */
    #current: FallbackStream<B> | undefined

    constructor(options: FallbackDataSourceOptions<B>) {
        if (options.sources.length === 0) {
            throw new Error('FallbackDataSource requires at least one source')
        }
        this.getBlockRef = options.getBlockRef
        this.policy = resolvePolicy(options.policy)
        this.slots = options.sources.map((s) => ({
            ranked: s,
            health: new SourceHealth(this.policy, !!s.probeCapability),
            probe: new ProbeSchedule(),
            probation: new SwitchUpProbation(),
            refusals: new Refusals(),
            reclaim: new ReclaimBackoff(this.policy.reclaimBackoffMs, this.policy.maxReclaimBackoffMs),
        }))
        this.health = this.slots.map((s) => s.health)
        this.selector = new Selector(this.health)
        this.claims = new Claims(this.slots.length, this.policy, {
            request: (i, kind) => {
                let source = this.slots[i].ranked.source
                return kind === 'finalized' ? source.getFinalizedHead() : source.getHead()
            },
            // A head query *is* the liveness signal: a success records a liveness pass, which
            // resets the consecutive-fail counter so earlier transient blips don't accumulate toward
            // `livenessFailThreshold` across intervening successes. A failure is gated on that
            // threshold rather than condemning the source on a single blip.
            passed: (i) => this.slots[i].health.onLivenessPass(),
            failed: (i, e) => this.failSource(i, classifyError('liveness', e)),
        })
        this.#host = {
            policy: this.policy,
            slots: this.slots,
            claims: this.claims,
            selector: this.selector,
            gauges: this.#gauges,
            logger: this.logger,
            getBlockRef: this.getBlockRef,
            selectActive: (sweep, stream) => this.selectActive(sweep, stream),
            activate: (i) => this.activate(i),
            condemn: (i, cause, sweep) => this.condemn(i, cause, sweep),
            maybeProbeCapability: (i, kind, frontier) => this.#maybeProbeCapability(i, kind, frontier),
        }
        let self = this
        this.#heads = new HeadDelegation<B>({
            policy: this.policy,
            slots: this.slots,
            claims: this.claims,
            logger: this.logger,
            get activeIndex() {
                return self.activeIndex
            },
            lastStream: () => this.#lastStream,
            streaming: () => this.#current != null,
            selectActive: (sweep) => this.selectActive(sweep),
            waitAllDown: (since) => this.waitAllDown(since),
        })
    }

    /** Delivery lag, see {@link FallbackMetrics}. */
    get lag(): number {
        return this.#gauges.lag
    }

    /** How long the active source has had a batch request outstanding (ms). */
    get staleness(): number {
        return this.#gauges.staleness
    }

    /** Best known chain height, see {@link FallbackMetrics}. */
    get chainHead(): number | undefined {
        return this.#gauges.chainHead
    }

    /** Set when every source is stuck at the same head (no fresher alternative to switch to). */
    get chainStalled(): boolean {
        return this.#gauges.chainStalled
    }

    /**
     * Feed a failure to a source's health (the `check` selects the signal), then log *why* — but
     * only when it actually flips the source unhealthy, so a log line always marks a real transition
     * (liveness fails are noisy until they trip the threshold). The bounded `reason`/`code`/`check`
     * also reach {@link metrics}; the full `detail` (incl. the request) is logged, never a label.
     */
    /**
     * Feed a failure to source `i`'s health. `fromProbe` marks a capability probe's failure: one it
     * gave up on after retries is filed as a liveness failure, but it was still a data request the
     * source refused, so it counts towards its refusals, unlike a failed head poll.
     */
    private failSource(i: number, cause: SourceErrorInfo, fromProbe = false): void {
        let {health} = this.slots[i]
        let name = this.slots[i].ranked.name
        let before = health.state
        switch (cause.check) {
            case 'stream':
                health.onStreamError(cause)
                break
            case 'liveness':
                health.onLivenessFail(cause)
                break
            case 'capability':
                health.onCapability(false, cause)
                break
        }
        let refusal = fromProbe && cause.check === 'liveness' ? {...cause, check: 'capability' as const} : cause
        if (this.slots[i].refusals.onFailure(refusal)) {
            this.logger.warn(
                {source: name, check: cause.check, reason: cause.reason, code: cause.code},
                `fallback source "${name}" refused the stream's requests ${REFUSAL_WARN_AFTER} times in a row ` +
                    `(${cause.reason} ${cause.code}) without delivering a block. It may not be able to serve ` +
                    `this indexer at all: an RPC source in a fallback needs the headroom to serve the indexer's ` +
                    `full request rate on its own, including catch-up after a failover. Last refusal: ${cause.detail}`,
            )
        }
        if (before !== 'unhealthy' && health.state === 'unhealthy') {
            this.slots[i].probation.reset() // fell back: its probation starts over
            this.logger.warn(
                {source: name, check: cause.check, reason: cause.reason, code: cause.code},
                `fallback source "${name}" marked unhealthy: ${cause.detail}`,
            )
        }
    }

    /**
     * A stream of blocks from `req.from`, failing over between the sources.
     *
     * **One stream at a time, ended explicitly.** A `FallbackDataSource` reads one stream at a
     * time (the active source, the gauges and head delegation all describe that stream). Before
     * reading another stream from the same instance, end the previous one: break out of its
     * `for await` loop, or call `return()` on its iterator. Reading a new stream while the previous
     * one has not been ended throws; dropping an iterator without `return()` leaves it unended for
     * good.
     *
     * ```ts
     * for await (let batch of fallback.getStream({from: 100})) {
     *     if (done(batch)) break // calls return(): the stream has ended
     * }
     * let it = fallback.getStream({from: 200})[Symbol.asyncIterator]()
     * await it.next()
     * await it.return!() // required before the next getStream() / getFinalizedStream()
     * ```
     *
     * `return()` ends the stream at once, even while a `next()` is still waiting on a stalled
     * source; that wait then ends without a batch. To read two streams at the same time, use one
     * `FallbackDataSource` per stream.
     */
    getStream(req: StreamRequest): BlockStream<B> {
        return this.#open(req, 'latest')
    }

    /**
     * Like {@link getStream}, for finalized blocks. The same rule applies: end the previous stream
     * with `return()` (or `break`) before reading another from this instance.
     */
    getFinalizedStream(req: StreamRequest): BlockStream<B> {
        return this.#open(req, 'finalized')
    }

    /**
     * Yield the source index to drive, re-selecting on each iteration (after a caller's failover).
     * Owns the all-down accounting shared by streaming and head delegation: when nothing is eligible
     * it clears the active state and waits out the all-down poll, retrying until a source recovers —
     * or throwing `AllSourcesDownError` once the all-down timeout elapses. It never completes
     * normally, so callers loop over it until they return a result or it throws.
     *
     * `sweep.exhausted` holds the sources the caller condemned during the current sweep (see
     * {@link exhaust}); they are skipped until every other candidate has been tried. Without this, a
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
     * is passed over while any other source is eligible. It still claims the tip, so it would
     * otherwise be the first choice of every new stream (the batch processor opens one after each
     * chain reorganisation) as soon as its cooldown ends.
     */
    private async *selectActive(sweep: Sweep, stream?: SelectingStream): AsyncGenerator<number> {
        let allDownSince: number | undefined
        while (true) {
            // A stream that has ended stops here: clearing the active source, or waiting out the
            // all-down poll, is the next stream's business now.
            if (stream?.released) return
            let active = this.selector.pick(sweep.skip(), this.#passedOver(sweep.skip()))
            if (active == null && sweep.skipping) {
                sweep.end() // sweep complete: retry whatever has recovered since
                active = this.selector.pick(sweep.skip(), this.#passedOver(sweep.skip()))
            }
            if (active == null) {
                this.clearActive()
                if (await this.waitAllDown(allDownSince ?? (allDownSince = this.policy.clock()), stream)) continue
                throw new AllSourcesDownError()
            }
            allDownSince = undefined
            yield active
        }
    }

    /** The sources selection passes over while another one is eligible, see {@link passedOver}. */
    #passedOver(skip: ReadonlySet<number>): Set<number> {
        return passedOver(this.slots, this.selector, {
            last: this.#lastActive,
            skip,
            eager: this.policy.preferPrimary === 'eager',
            probationMs: this.policy.switchUpProbationMs,
            now: this.policy.clock(),
        })
    }

    /**
     * One stream at a time: the source choice, the gauges and head delegation describe the stream
     * being read. A stream counts as being read from its first `next()` until it ends, fails or is
     * returned, so a second one throws on its first `next()` while the first is in that state.
     */
    /**
     * The stream behind {@link getStream} / {@link getFinalizedStream}: an iterator whose `return()`
     * ends the stream at once. An async generator's `return()` would queue behind a `next()` still
     * waiting on a stalled source, so the instance would stay taken until that source answered,
     * which a stalled one may never do. The stream starts with the first `next()`.
     */
    #open(req: StreamRequest, kind: HeightKind): BlockStream<B> {
        let self = this
        let stream: FallbackStream<B> | undefined
        let inner: AsyncIterator<BlockBatch<B>> | undefined
        let ended = false
        // Ends when the stream does, so a next() still waiting on a stalled source returns at once
        // when its consumer calls return(). Reads that settle first leave nothing behind on it.
        let endSignal = new EndSignal<IteratorResult<BlockBatch<B>>>()
        let end = () => {
            ended = true
            if (stream != null && self.#current === stream) self.#current = undefined
            stream?.release()
            endSignal.end({done: true, value: undefined})
            // Not awaited: it queues behind a pending next() on a stalled source.
            if (inner != null) safeReturn(inner)
        }
        // Shaped like the async generator it replaces: its own iterator, with `next`, `return` and
        // `throw`, so code that drives it by hand keeps working.
        let iterator: AsyncIterableIterator<BlockBatch<B>> = {
            [Symbol.asyncIterator]() {
                return iterator
            },
            async next(): Promise<IteratorResult<BlockBatch<B>>> {
                if (ended) return {done: true, value: undefined}
                if (inner == null) {
                    if (self.#current != null) {
                        ended = true
                        throw new Error(
                            'FallbackDataSource reads one stream at a time, and the previous stream ' +
                                'has not been ended: break out of its for-await loop, or call return() ' +
                                'on its iterator, before reading another (see FallbackDataSource.getStream)',
                        )
                    }
                    // Fresh per-stream state: a reused instance starting a later (far-behind-head)
                    // backfill must not inherit "reached the tip" from a previous run and
                    // false-fire on lag.
                    stream = new FallbackStream(self.#host, req, kind)
                    self.#current = stream
                    self.#lastStream = stream
                    // Served heights are per stream: a new stream has not been served anything yet.
                    for (let slot of self.slots) slot.served = undefined
                    // So are the freshness gauges: the last stream's lag or pace says nothing of this one.
                    self.resetFreshnessGauges()
                    inner = stream.run()[Symbol.asyncIterator]()
                }
                let it = inner
                try {
                    let pending = it.next()
                    pending.catch(() => {}) // ended meanwhile: its outcome belongs to nobody
                    let r = await endSignal.race(pending)
                    if (r.done) end()
                    return r.done ? {done: true, value: undefined} : r
                } catch (e) {
                    end()
                    throw e
                }
            },
            async return(): Promise<IteratorResult<BlockBatch<B>>> {
                end()
                return {done: true, value: undefined}
            },
            // As on a generator that does not catch it: the stream ends, and the error comes back.
            async throw(e?: unknown): Promise<IteratorResult<BlockBatch<B>>> {
                end()
                throw e
            },
        }
        return iterator
    }

    /**
     * Source `i` becomes the active one. Taken back from another source: a spell of good service
     * on it starts now; a new stream on the source that was already being driven continues the
     * spell (see `ReclaimBackoff`).
     */
    private activate(i: number): void {
        if (this.#lastActive !== i) this.slots[i].reclaim.takenBack(this.policy.clock())
        this.slots[i].probation.reset() // driven, not a candidate
        this.setActive(i)
    }

    /** Fail source `i` over: feed the failure to its health and end its part in the sweep. */
    private condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        this.failSource(i, cause)
        exhaust(this.slots, i, sweep)
    }

    /**
     * The *claimed* head of the source the stream is driving (see `HeadDelegation`). The
     * processor compares it with its own served position (`isHead`, the chain-height metric), which
     * is the comparison it needs: how far the chain this source can serve is ahead of what it has
     * processed. The answer is also recorded as that source's claim.
     */
    async getHead(): Promise<BlockRef> {
        return this.#heads.head('latest')
    }

    async getFinalizedHead(): Promise<BlockRef> {
        return this.#heads.head('finalized')
    }

    getBlocksCountInRange(range: FiniteRange): number {
        for (let s of this.slots) {
            let source = s.ranked.source
            if (source.getBlocksCountInRange) return source.getBlocksCountInRange(range)
        }

        return 0
    }

    /**
     * A Prometheus sink exporting this fallback's observable state (`sqd_fallback_*` gauges). The
     * batch-processor's `run()` calls this automatically when the source is passed to it, so the
     * gauges appear on the processor's `/metrics` with no manual `addMetricsSink` wiring.
     */
    getMetricsSink(): MetricsSink {
        return fallbackMetricsSink(this)
    }

    /** Snapshot of the observable state for export to a metrics surface. */
    metrics(): FallbackMetrics {
        let kind = this.#lastStream?.kind ?? 'latest'
        return {
            activeIndex: this.activeIndex,
            switchCount: this.switchCount,
            lag: this.lag,
            sourceLag: this.sourceLag,
            staleness: this.staleness,
            chainStalled: this.chainStalled,
            chainHead: this.chainHead,
            sources: this.slots.map((s, i) => ({
                name: s.ranked.name,
                health: s.health.state,
                active: this.activeIndex === i,
                cause: s.health.cause,
                servedHeight: s.served,
                claimedHeight: this.claims.last(i, kind)?.height,
                refusals: s.refusals.count,
            })),
            pace: this.#gauges.pace,
        }
    }

    /**
     * Returns true if it waited (should retry), false if the all-down timeout elapsed. The wait
     * ends early when `stream` is released.
     */
    private async waitAllDown(since: number, stream?: SelectingStream): Promise<boolean> {
        if (this.policy.allDownTimeoutMs != null && this.policy.clock() - since >= this.policy.allDownTimeoutMs) {
            return false
        }
        let pause = delay(this.policy.allDownPollMs)
        try {
            await (stream ? stream.untilReleased(pause.promise) : pause.promise)
        } finally {
            pause.cancel()
        }

        return true
    }

    /**
     * Source lag from the known claims, for metrics: the best claim among the other eligible
     * sources minus the active source's claim (claimed vs claimed). Derived from the cached claims
     * only, never requests one; `0` when either side is unknown.
     *
     * The active claim is bounded below by what the source served on this stream: at the tip the
     * fallback does not refresh the active source's claim, so the cached one falls behind the
     * blocks the source goes on to deliver, and a source that delivered a block can serve at least
     * that block. Without the bound, a healthy source at the tip reads as many blocks behind.
     */
    get sourceLag(): number {
        let active = this.activeIndex
        if (active == null) return 0
        let kind = this.#lastStream?.kind ?? 'latest'
        let claimed = this.claims.last(active, kind)?.height
        if (claimed == null) return 0
        let served = this.slots[active].served
        let mine = served != null && served > claimed ? served : claimed
        let others: number | undefined
        for (let i of eligibleOthers(this.slots, active)) {
            let h = this.claims.last(i, kind)?.height
            if (h != null && (others == null || h > others)) others = h
        }
        return others == null ? 0 : Math.max(0, others - mine)
    }


    /**
     * Fire a source's optional capability probe once it is proven reachable, feeding the result
     * into its health. A source that declares a `probeCapability` cannot become `healthy` on
     * liveness alone — capability must be confirmed — so without this it could never be switched up
     * to. Fire-and-forget (a full capability slice must not block the boundary), and never
     * concurrently for the same source. Periodic re-verification, to catch a source that *loses*
     * capability after confirmation, is a future refinement.
     */
    #maybeProbeCapability(i: number, kind: HeightKind, frontier: number): void {
        let slot = this.slots[i]
        // Read from the caller's object at each probe, as before slots existed.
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
        // probe into a rejection, so the throw can't escape this method (stranding `slot.probing`
        // at `true` and blocking all future probes for the source) — it flows to the rejection handler
        // and the `.finally` still clears the flag.
        Promise.resolve()
            .then(() => probe(target))
            .then(
                (r) => {
                    if (r.ok) {
                        slot.health.onCapability(true)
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
        this.failSource(i, cause, true)
    }

    private setActive(i: number): void {
        // Count a switch against the last source we drove (not `activeIndex`, which is cleared to
        // `undefined` during an all-down gap) so resuming on a *different* source after the gap
        // still registers, and resuming on the *same* one does not.
        if (this.#lastActive !== undefined && this.#lastActive !== i) {
            this.switchCount++
            // On a switch the previous source's gauge values are stale — clear them until the new
            // source's next batch/head poll repopulates them.
            this.resetFreshnessGauges()
        }
        this.#lastActive = i
        this.activeIndex = i
    }

    /** No source is eligible (all unhealthy): nothing is being driven, so report no active source. */
    private clearActive(): void {
        this.activeIndex = undefined
        this.resetFreshnessGauges() // no active source ⇒ no gauge readings to report for the gap
    }

    /**
     * Clear the freshness gauges. They describe the *active* source, so both a switch and an all-down
     * gap make the previous source's lag/staleness/stall readings stale (e.g. `nextWithStaleness`
     * returning `STALE` can leave `staleness` non-zero); they repopulate on the next batch/head poll.
     */
    private resetFreshnessGauges(): void {
        let g = this.#gauges
        g.lag = 0
        g.staleness = 0
        g.chainStalled = false
        g.chainHead = undefined
        g.pace = undefined
    }
}
