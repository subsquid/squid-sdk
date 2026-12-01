import type {Logger} from '@subsquid/logger'
import type {BlockRef} from '@subsquid/util-internal-data-source'

import type {Claims, HeightKind} from './claims'
import type {SourceSlot} from './fallback'
import {AllSourcesDownError, type ResolvedPolicy} from './policy'
import {Sweep} from './selector'
import {eligibleOthers, exhaust, keptAway} from './slots'
import type {FallbackStream} from './stream'

/** What head delegation needs from the supervisor that owns it. */
export interface HeadHost<B> {
    readonly policy: ResolvedPolicy
    readonly slots: readonly SourceSlot<B>[]
    readonly claims: Claims
    readonly logger: Logger
    /** The source the stream is driving, if any. */
    readonly activeIndex: number | undefined
    /** The most recently started stream, ended or not. */
    lastStream(): FallbackStream<B> | undefined
    /** Whether a stream is being read. */
    streaming(): boolean
    /** The sources to drive in turn, see `FallbackDataSource.selectActive`. */
    selectActive(sweep: Sweep): AsyncGenerator<number>
    /** Wait one `allDownPollMs`; false once `allDownTimeoutMs` has passed since `since`. */
    waitAllDown(since: number): Promise<boolean>
}

/**
 * Head delegation: the heads a `FallbackDataSource` reports (`getHead()` /
 * `getFinalizedHead()`), which the processor compares with what it has processed.
 */
export class HeadDelegation<B> {
    constructor(private host: HeadHost<B>) {}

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
    async head(kind: HeightKind): Promise<BlockRef> {
        // The consumer of the stream being read calls this between batches: the time it takes is
        // spent waiting on the sources, not in the consumer, and the pace check has to see it so.
        let stream = this.host.streaming() ? this.host.lastStream() : undefined
        let started = this.host.policy.clock()
        try {
            return await this.#head(kind)
        } finally {
            stream?.onHeadWait(this.host.policy.clock() - started)
        }
    }

    async #head(kind: HeightKind): Promise<BlockRef> {
        let streaming = this.host.activeIndex
        if (streaming != null && this.delivering(streaming)) return this.headOfDelivering(streaming, kind)

        let sweep = new Sweep()
        for await (let source of this.headCandidates(sweep)) {
            try {
                // Time-boxed by `activeHeadTimeoutMs`, not the standby `headPollTimeoutMs`: the active
                // source's head request queues behind its own batch requests, so the tight standby
                // bound would fail over a healthy-but-busy source. Success and failure are liveness
                // signals (see `ClaimRole`), and the answer is recorded as the source's claim.
                return await this.host.claims.request(source, kind, 'delegated')
            } catch {
                // The failure counted toward the liveness-fail threshold. Head and stream share one
                // `SourceHealth`, so a below-threshold fail leaves the source eligible, and this
                // retries it (transient-friendly) before failing over.
                exhaust(this.host.slots, source, sweep)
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
        let stream = this.host.lastStream()
        // A stream that has ended reads nothing: its source is not delivering any more.
        if (!this.host.streaming() || this.host.activeIndex !== i || stream == null || !stream.delivered) return false
        let window = this.host.policy.maxStalenessMs
        return window == null || stream.awaitingSince == null || this.host.policy.clock() - stream.awaitingSince < window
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
        let last = this.host.claims.last(i, kind)
        if (last != null && last.height == null) {
            this.host.claims.refresh(i, kind)
        } else {
            for (let k = 0; k < this.host.policy.livenessFailThreshold; k++) {
                try {
                    let head = await this.host.claims.request(i, kind, 'active')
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

        let since = this.host.policy.clock()
        let floor = this.servedFloor(kind)
        let away = keptAway(this.host.slots, this.host.policy.clock())
        let others = eligibleOthers(this.host.slots, i).sort((a, b) => Number(away.has(a)) - Number(away.has(b)) || a - b)
        for (let j of others) {
            try {
                let head = await this.host.claims.request(j, kind, 'delegated')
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
        let stream = this.host.lastStream()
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
            for (let j = 0; j < this.host.slots.length; j++) {
                let h = this.host.claims.highestHead(j, kind)
                if (h != null && (best == null || h.number > best.number)) best = h
            }
            if (best != null) {
                let floor = this.servedFloor(kind)
                return floor != null && floor.number > best.number ? floor : best
            }
            if (!warned) {
                warned = true
                let name = this.host.activeIndex != null ? this.host.slots[this.host.activeIndex].ranked.name : undefined
                this.host.logger.warn(
                    {source: name, kind},
                    `fallback: no source has answered a head request yet; waiting for one before the ` +
                        `processor gets a ${kind} head (the stream on "${name}" is delivering)`,
                )
            }
            if (!(await this.host.waitAllDown(since))) {
                throw new AllSourcesDownError(
                    `no fallback data source has answered a ${kind} head request, ` +
                        `although the stream is delivering`,
                )
            }
            for (let j = 0; j < this.host.slots.length; j++) this.host.claims.refresh(j, kind)
        }
    }

    /**
     * The order in which head delegation asks the sources when the streaming source is not
     * delivering: that source while it is not `unhealthy`, then the usual failover order.
     */
    private async *headCandidates(sweep: Sweep): AsyncGenerator<number> {
        let streaming = this.host.activeIndex
        // Retry the streaming source through transient failures: only once they have marked it
        // `unhealthy` does the usual failover order (possibly the parked primary) take over.
        while (streaming != null && this.host.slots[streaming].health.state !== 'unhealthy') {
            yield streaming
        }
        yield* this.host.selectActive(sweep)
    }
}
