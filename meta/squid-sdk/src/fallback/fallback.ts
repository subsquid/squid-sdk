import {Logger, createLogger} from '@subsquid/logger'
import {BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-source'
import type {MetricsSink} from '@subsquid/util-internal-processor-tools'
import {FiniteRange} from '@subsquid/util-internal-range'

import {delay} from './async'
import {ProbeResult} from './capability'
import {Claims, type HeightKind} from './claims'
import {SourceErrorInfo, capabilityFailure, classifyError} from './diagnostics'
import {SourceHealth} from './health'
import {fallbackMetricsSink} from './metrics'
import type {PaceRates, PaceShortfall, PaceVerdict} from './pace'
import {AllSourcesDownError, FallbackPolicy, Health, ResolvedPolicy, resolvePolicy} from './policy'
import {ReclaimBackoff} from './reclaim'
import {Selector, Sweep} from './selector'
import {FallbackStream, type StreamGauges, type StreamHost} from './stream'

/** A structured snapshot of the fallback's observable state, for a metrics surface. */
export interface FallbackMetrics {
    activeIndex: number | undefined
    switchCount: number
    /** Delivery lag: the best height another source claims, minus the stream's served frontier. */
    lag: number
    /** Source lag: the best height another source claims, minus the height the active source claims. */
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
    /** A capability probe is in flight: never fire a second one for this source. */
    probing: boolean
    /** The highest block it delivered on the current stream (verified by the data). */
    served?: number
    /** How long switch-up and selection stay away after a failure for not delivering. */
    reclaim: ReclaimBackoff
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
 *   {@link starvedBySource}. A source
 *   that showed its pace on the stream may be too slow for `slowdownGraceMs`. A source failed
 *   this way still claims the tip, so eager switch-up stays away from it for `reclaimBackoffMs`;
 *   and when every source has failed this way, the stream stays on the least slow one;
 * - switch-up: a candidate must claim at least the frontier (minus `maxLagBlocks`);
 * - head delegation reports the *claim* of the source the stream is driving.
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

    /** The most recently started stream, for metrics (see {@link FallbackStream}). */
    #lastStream: FallbackStream<B> | undefined
    /** Per source: what it claims it can serve, see {@link Claims}. */
    private claims: Claims
    /** Last source we drove, retained across an all-down gap so switch-counting stays correct. */
    #lastActive: number | undefined
    /** A stream is being read, see {@link runStream}. */
    #streaming = false

    constructor(options: FallbackDataSourceOptions<B>) {
        if (options.sources.length === 0) {
            throw new Error('FallbackDataSource requires at least one source')
        }
        this.getBlockRef = options.getBlockRef
        this.policy = resolvePolicy(options.policy)
        this.slots = options.sources.map((s) => ({
            ranked: s,
            health: new SourceHealth(this.policy, !!s.probeCapability),
            probing: false,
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
            selectActive: (sweep) => this.selectActive(sweep),
            activate: (i) => this.activate(i),
            condemn: (i, cause, sweep) => this.condemn(i, cause, sweep),
            eligibleOthers: (active) => this.eligibleOthers(active),
            keptAway: () => this.keptAway(),
            maybeProbeCapability: (i, kind, frontier) => this.#maybeProbeCapability(i, kind, frontier),
        }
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
    private failSource(i: number, cause: SourceErrorInfo): void {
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
        if (before !== 'unhealthy' && health.state === 'unhealthy') {
            this.logger.warn(
                {source: name, check: cause.check, reason: cause.reason, code: cause.code},
                `fallback source "${name}" marked unhealthy: ${cause.detail}`,
            )
        }
    }

    getStream(req: StreamRequest): BlockStream<B> {
        return this.runStream(req, false)
    }

    getFinalizedStream(req: StreamRequest): BlockStream<B> {
        return this.runStream(req, true)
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
    private async *selectActive(sweep: Sweep): AsyncGenerator<number> {
        let allDownSince: number | undefined
        while (true) {
            let active = this.selector.pick(sweep.skip(), this.keptAway())
            if (active == null && sweep.skipping) {
                sweep.end() // sweep complete: retry whatever has recovered since
                active = this.selector.pick(sweep.skip(), this.keptAway())
            }
            if (active == null) {
                this.clearActive()
                if (await this.waitAllDown(allDownSince ?? (allDownSince = this.policy.clock()))) continue
                throw new AllSourcesDownError()
            }
            allDownSince = undefined
            yield active
        }
    }

    /**
     * One stream at a time: the source choice, the gauges and head delegation describe the stream
     * being read. A stream counts as being read from its first `next()` until it ends, fails or is
     * returned, so a second one throws on its first `next()` while the first is in that state.
     */
    private async *runStream(req: StreamRequest, finalized: boolean): BlockStream<B> {
        if (this.#streaming) {
            throw new Error(
                'FallbackDataSource drives one stream at a time: end the previous stream (break out ' +
                    'of its for-await loop, or call return() on it) before reading another',
            )
        }
        this.#streaming = true
        try {
            // Fresh per-stream state: a reused instance starting a later (far-behind-head) backfill
            // must not inherit "reached the tip" from a previous run and false-fire on lag.
            let stream = new FallbackStream(this.#host, req, finalized)
            this.#lastStream = stream
            // Served heights are per stream: a new stream has not been served anything yet.
            for (let slot of this.slots) slot.served = undefined
            yield* stream.run()
        } finally {
            this.#streaming = false
        }
    }

    /**
     * Source `i` becomes the active one. Taken back from another source: a spell of good service
     * on it starts now; a new stream on the source that was already being driven continues the
     * spell (see `ReclaimBackoff`).
     */
    private activate(i: number): void {
        if (this.#lastActive !== i) this.slots[i].reclaim.takenBack(this.policy.clock())
        this.setActive(i)
    }

    /** Fail source `i` over: feed the failure to its health and end its part in the sweep. */
    private condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        this.failSource(i, cause)
        this.exhaust(i, sweep)
    }

    /**
     * The *claimed* head of the source the stream is driving (see {@link headCandidates}). The
     * processor compares it with its own served position (`isHead`, the chain-height metric), which
     * is the comparison it needs: how far the chain this source can serve is ahead of what it has
     * processed. The answer is also recorded as that source's claim.
     */
    async getHead(): Promise<BlockRef> {
        return this.delegateHead('latest')
    }

    async getFinalizedHead(): Promise<BlockRef> {
        return this.delegateHead('finalized')
    }

    /**
     * The *claimed* head the processor gets (`getHead()` / `getFinalizedHead()`). The source the
     * stream is driving comes first: the processor derives its chain height (`isHead`, the
     * chain-height metric) from this head, so it has to describe the chain the stream is actually
     * reading. After a failover away from a source parked at its own head, that source becomes
     * eligible again once its cooldown ends; asking it would report its stale head while the stream
     * is far below the real tip.
     *
     * How the streaming source is asked depends on whether its stream is answering (see
     * {@link delivering}): if it is, see {@link headOfDelivering}; if not (no batch yet, or a
     * request to it has been outstanding for `maxStalenessMs`), it is retried through transient
     * failures as `delegated`, a liveness signal, and only once they have marked it `unhealthy`
     * does the usual failover order (possibly the parked primary) take over.
     */
    private async delegateHead(kind: HeightKind): Promise<BlockRef> {
        let streaming = this.activeIndex
        if (streaming != null && this.delivering(streaming)) return this.headOfDelivering(streaming, kind)

        let sweep = new Sweep()
        for await (let source of this.headCandidates(sweep)) {
            try {
                // Time-boxed by `activeHeadTimeoutMs`, not the standby `headPollTimeoutMs`: the active
                // source's head request queues behind its own batch requests, so the tight standby
                // bound would fail over a healthy-but-busy source. Success and failure are liveness
                // signals (see `ClaimRole`), and the answer is recorded as the source's claim.
                return await this.claims.request(source, kind, 'delegated')
            } catch {
                // The failure counted toward the liveness-fail threshold. Head and stream share one
                // `SourceHealth`, so a below-threshold fail leaves the source eligible, and this
                // retries it (transient-friendly) before failing over.
                this.exhaust(source, sweep)
            }
        }
        throw new AllSourcesDownError() // unreachable: selectActive throws on the all-down timeout
    }

    /**
     * Whether source `i` is the one the stream is reading and its stream is answering: it has
     * delivered a batch on this stream, and no request to it has been outstanding for
     * `maxStalenessMs` (the staleness clock: time the consumer holds a batch is not the source's).
     * With the staleness trigger disabled, having delivered is enough.
     */
    private delivering(i: number): boolean {
        let stream = this.#lastStream
        // A stream that has ended reads nothing: its source is not delivering any more.
        if (!this.#streaming || this.activeIndex !== i || stream == null || !stream.delivered) return false
        let window = this.policy.maxStalenessMs
        return window == null || stream.awaitingSince == null || this.policy.clock() - stream.awaitingSince < window
    }

    /**
     * The head for the processor while the streaming source `i` delivers. Its batches are its
     * liveness signal, so a failing head does not condemn it:
     * - it is asked first, as `active` (no liveness signal), and retried through transient failures
     *   up to `livenessFailThreshold` times. If its last head request failed, it is not asked at
     *   all: a background request looks for an answer (see `Claims.refresh`), so the processor does
     *   not wait up to `activeHeadTimeoutMs` at every call on a head known to fail;
     * - then the other eligible sources, as `delegated`, preferring those not kept away. An answer
     *   below what the stream has already served describes a chain behind the one it reads (a
     *   source parked at its own head, say), and is passed over;
     * - if none of them answers, the highest head any source has answered with (see
     *   {@link highestKnownHead}). The source is not failed for it.
     */
    private async headOfDelivering(i: number, kind: HeightKind): Promise<BlockRef> {
        let last = this.claims.last(i, kind)
        if (last != null && last.height == null) {
            this.claims.refresh(i, kind)
        } else {
            for (let k = 0; k < this.policy.livenessFailThreshold; k++) {
                try {
                    let head = await this.claims.request(i, kind, 'active')
                    // Its own answer, too, has to cover what its stream has delivered: a stale or
                    // rolled-back head below the batch the processor holds would make that batch
                    // look like the tip. Then the others answer, as for a failure.
                    let floor = this.servedFloor(kind)
                    if (floor == null || head.number >= floor.number) return head
                    break
                } catch {
                    // recorded; retried below the threshold, then the others answer
                }
            }
        }

        let since = this.policy.clock()
        let floor = this.servedFloor(kind)
        let keptAway = this.keptAway()
        let others = this.eligibleOthers(i).sort((a, b) => Number(keptAway.has(a)) - Number(keptAway.has(b)) || a - b)
        for (let j of others) {
            try {
                let head = await this.claims.request(j, kind, 'delegated')
                if (floor == null || head.number >= floor.number) return head
            } catch {
                // a liveness failure of that source; try the next one
            }
        }

        return this.highestKnownHead(kind, since)
    }

    /**
     * The highest block the stream has delivered, as a lower bound on a `kind` head: the chain is
     * at least that high. Only when the stream's blocks are of that kind: a live stream's blocks
     * may not be final, so they say nothing about the finalized head (a finalized stream's blocks
     * are a bound on the latest head too). Set before the consumer gets a batch, so it covers the
     * batch the processor is holding while it asks.
     */
    private servedFloor(kind: HeightKind): BlockRef | undefined {
        let stream = this.#lastStream
        if (stream == null || (kind === 'finalized' && stream.kind !== 'finalized')) return undefined
        if (stream.deliveredHead != null) return stream.deliveredHead
        return stream.frontierHash != null ? {number: stream.frontier, hash: stream.frontierHash} : undefined
    }

    /**
     * What to tell the processor when no source answers for a delivering stream: the highest head
     * any source has ever answered with, even one now `unhealthy` or since rolled back. It is a
     * bound on how high the chain has been seen, and usually far above a backfill's position, so
     * the processor's `isHead` stays false there. If the stream has already delivered past it, the
     * last block it delivered (see {@link servedFloor}): the chain is at least that high. When no source has ever answered, there is nothing honest to return: wait for an
     * answer as when every source is down (`allDownPollMs`, up to `allDownTimeoutMs`), without
     * condemning the delivering source. The wait is logged when it starts: the batch processor
     * awaits this call between batches, so the stream is not read meanwhile.
     */
    private async highestKnownHead(kind: HeightKind, since: number): Promise<BlockRef> {
        let warned = false
        while (true) {
            let best: BlockRef | undefined
            for (let j = 0; j < this.slots.length; j++) {
                let h = this.claims.highestHead(j, kind)
                if (h != null && (best == null || h.number > best.number)) best = h
            }
            if (best != null) {
                let floor = this.servedFloor(kind)
                return floor != null && floor.number > best.number ? floor : best
            }
            if (!warned) {
                warned = true
                let name = this.activeIndex != null ? this.slots[this.activeIndex].ranked.name : undefined
                this.logger.warn(
                    {source: name, kind},
                    `fallback: no source has answered a head request yet; waiting for one before the ` +
                        `processor gets a ${kind} head (the stream on "${name}" is delivering)`,
                )
            }
            if (!(await this.waitAllDown(since))) {
                throw new AllSourcesDownError(
                    `no fallback data source has answered a ${kind} head request, ` +
                        `although the stream is delivering`,
                )
            }
            for (let j = 0; j < this.slots.length; j++) this.claims.refresh(j, kind)
        }
    }

    /**
     * The order in which head delegation asks the sources when the streaming source is not
     * delivering: that source while it is not `unhealthy`, then the usual failover order.
     */
    private async *headCandidates(sweep: Sweep): AsyncGenerator<number> {
        let streaming = this.activeIndex
        // Retry the streaming source through transient failures: only once they have marked it
        // `unhealthy` does the usual failover order (possibly the parked primary) take over.
        while (streaming != null && this.slots[streaming].health.state !== 'unhealthy') {
            yield streaming
        }
        yield* this.selectActive(sweep)
    }

    /**
     * Exclude `i` from the rest of the current failover sweep once a failure has actually condemned
     * it. A below-threshold liveness fail leaves it eligible, so it is retried as before.
     */
    private exhaust(i: number, sweep: Sweep): void {
        if (this.slots[i].health.state === 'unhealthy') sweep.exhausted.add(i)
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
            })),
            pace: this.#gauges.pace,
        }
    }

    /** Returns true if it waited (should retry), false if the all-down timeout elapsed. */
    private async waitAllDown(since: number): Promise<boolean> {
        if (this.policy.allDownTimeoutMs != null && this.policy.clock() - since >= this.policy.allDownTimeoutMs) {
            return false
        }
        await sleep(this.policy.allDownPollMs)

        return true
    }

    /**
     * Source lag from the known claims, for metrics: the best claim among the other eligible
     * sources minus the active source's claim (claimed vs claimed). Derived from the cached claims
     * only, never requests one; `0` when either side is unknown.
     */
    get sourceLag(): number {
        let active = this.activeIndex
        if (active == null) return 0
        let kind = this.#lastStream?.kind ?? 'latest'
        let mine = this.claims.last(active, kind)?.height
        if (mine == null) return 0
        let others: number | undefined
        for (let i of this.eligibleOthers(active)) {
            let h = this.claims.last(i, kind)?.height
            if (h != null && (others == null || h > others)) others = h
        }
        return others == null ? 0 : Math.max(0, others - mine)
    }

    /** The sources other than `active` that are not `unhealthy`. */
    private eligibleOthers(active: number): number[] {
        let out: number[] = []
        this.slots.forEach((slot, i) => {
            if (i !== active && slot.health.state !== 'unhealthy') out.push(i)
        })
        return out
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
        if (!probe || slot.health.capabilityConfirmed || slot.probing) return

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

        slot.probing = true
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
                        this.failSource(i, r.cause ?? capabilityFailure('probe reported not-capable'))
                    }
                },
                (e) => this.failSource(i, classifyError('capability', e)),
            )
            .finally(() => {
                slot.probing = false
            })
    }

    /** The sources eager switch-up and selection currently stay away from, see {@link ReclaimBackoff}. */
    private keptAway(): Set<number> {
        let now = this.policy.clock()
        let out = new Set<number>()
        this.slots.forEach((slot, i) => {
            if (slot.reclaim.keptAway(now)) out.add(i)
        })
        return out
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

function sleep(ms: number): Promise<void> {
    return delay(ms).promise
}
