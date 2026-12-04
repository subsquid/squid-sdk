import type {BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-source'
import type {MetricsSink} from '@subsquid/util-internal-processor-tools'
import type {FiniteRange} from '@subsquid/util-internal-range'

import type {HeightKind} from './claims'
import {StreamGauges} from './gauges'
import type {HealthStatus, SourceHealth} from './health'
import {HeadDelegation} from './heads'
import {fallbackMetricsSink} from './metrics'
import type {PaceReport} from './pace'
import {type FallbackPolicy, type ResolvedPolicy, resolvePolicy} from './policy'
import {type RankedSource, SourcePool} from './pool'
import {eligibleOthers} from './selection'
import {FallbackStream, type StreamView} from './stream'

export type {PaceReport} from './pace'
export type {RankedSource} from './pool'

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
    sources: ({
        name: string
        active: boolean
        /** Highest block this source delivered on the current stream (verified by the data). */
        servedHeight?: number
        /** Height this source last claimed for the current stream kind (latest or finalized). */
        claimedHeight?: number
        /**
         * Refusals of the stream's requests in a row since it last delivered (see `Refusals`).
         * Optional for snapshots built by other `metrics()` implementations; read as `0` if absent.
         */
        refusals?: number
    } & HealthStatus)[]
    /**
     * The last judged starvation window of the active source, while the stream is behind; see
     * {@link PaceVerdict}. `undefined` while the stream keeps within `maxLagBlocks` of the tip.
     */
    pace?: PaceReport
}

/**
 * The two heights the supervisor tracks per source are kept apart on purpose:
 *
 * - served: the highest block the source actually delivered on the current stream
 *   (`FallbackStream.served`). It is verified by the data itself, and only the active source moves it.
 * - claimed: what the source says it can serve (`getHead()` / `getFinalizedHead()`, i.e. Portal
 *   `/head` and `/finalized-head`, RPC `eth_blockNumber` or the `finalized` tag), held by
 *   `Claims`. Informative but unverified: a source can claim blocks it then fails to deliver,
 *   or lag behind its own claim.
 */

export interface FallbackDataSourceOptions<B> {
    sources: RankedSource<B>[]
    /** Extracts a source's chain position from a yielded block (for resume after a switch). */
    getBlockRef: (block: B) => BlockRef
    policy?: FallbackPolicy
}

/** The gauges reported before any stream has started. */
const NO_GAUGES = new StreamGauges()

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
 *   `PaceMonitor`. A source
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
    readonly policy: ResolvedPolicy
    /** Each source's health, for metrics and tests. */
    readonly health: readonly SourceHealth[]
    /** The sources and everything that outlives a stream, see {@link SourcePool}. */
    private readonly pool: SourcePool<B>
    /** Head delegation, see {@link HeadDelegation}. */
    #heads: HeadDelegation<B>
    /**
     * The most recently started stream (see {@link FallbackStream}): the one being read while
     * it is `#current`. Metrics and head delegation read its kind, frontier and delivery state.
     */
    #lastStream: StreamView | undefined
    /** The stream being read, until it ends or its consumer calls `return()`, see {@link getStream}. */
    #current: StreamView | undefined

    constructor(options: FallbackDataSourceOptions<B>) {
        if (options.sources.length === 0) {
            throw new Error('FallbackDataSource requires at least one source')
        }
        this.policy = resolvePolicy(options.policy)
        this.pool = new SourcePool(options.sources, this.policy, options.getBlockRef, () =>
            this.#lastStream?.gauges.clear(),
        )
        this.health = this.pool.slots.map((s) => s.health)
        this.#heads = new HeadDelegation(this.pool, {
            current: () => this.#current,
            last: () => this.#lastStream,
        })
    }

    /** The source being driven; `undefined` while every source is unavailable. */
    get activeIndex(): number | undefined {
        return this.pool.activeIndex
    }

    /** How many times the driven source changed. */
    get switchCount(): number {
        return this.pool.switchCount
    }

    /** The freshness gauges of the last stream started, see {@link StreamGauges}. */
    get #gauges(): StreamGauges {
        return this.#lastStream?.gauges ?? NO_GAUGES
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
     * One stream at a time: the source choice, the gauges and head delegation describe the stream
     * being read. A stream counts as being read from its first `next()` until it ends, fails or is
     * returned, so a second one throws on its first `next()` while the first is in that state.
     */
    #open(req: StreamRequest, kind: HeightKind): FallbackStream<B> {
        return new FallbackStream(this.pool, req, kind, {
            start: (stream) => {
                if (this.#current != null) {
                    throw new Error(
                        'FallbackDataSource reads one stream at a time, and the previous stream ' +
                            'has not been ended: break out of its for-await loop, or call return() ' +
                            'on its iterator, before reading another (see FallbackDataSource.getStream)',
                    )
                }
                this.#current = stream
                this.#lastStream = stream
            },
            end: (stream) => {
                if (this.#current === stream) this.#current = undefined
            },
        })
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
        for (let s of this.pool.slots) {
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
        let stream = this.#lastStream
        let kind = stream?.kind ?? 'latest'
        let gauges = this.#gauges
        return {
            activeIndex: this.activeIndex,
            switchCount: this.switchCount,
            lag: gauges.lag,
            sourceLag: this.sourceLag,
            staleness: gauges.staleness,
            chainStalled: gauges.chainStalled,
            chainHead: gauges.chainHead,
            sources: this.pool.slots.map((s, i) => ({
                name: s.ranked.name,
                ...s.health.status,
                active: this.activeIndex === i,
                servedHeight: stream?.served[i],
                claimedHeight: this.pool.claims.last(i, kind)?.height,
                refusals: s.refusals.count,
            })),
            pace: gauges.pace,
        }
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
        let claims = this.pool.claims
        let claimed = claims.last(active, kind)?.height
        if (claimed == null) return 0
        let served = this.#lastStream?.served[active]
        let mine = served != null && served > claimed ? served : claimed
        let others: number | undefined
        for (let i of eligibleOthers(this.pool.slots, active)) {
            let h = claims.last(i, kind)?.height
            if (h != null && (others == null || h > others)) others = h
        }
        return others == null ? 0 : Math.max(0, others - mine)
    }
}
