import type {BlockRef} from '@subsquid/util-internal-data-source'

import type {HeightKind} from './claims'
import {AllSourcesDownError} from './policy'
import type {SourcePool} from './pool'
import {Sweep, eligible, eligibleOthers, keptAway} from './selection'
import type {StreamView} from './stream'

/** The fallback's streams, as head delegation sees them. */
export interface Streams {
    /** The stream being read, if any. */
    current(): StreamView | undefined
    /**
     * The most recently started stream, ended or not. The served floor is read from it when it is
     * needed, not captured with the call: a head that outlives its stream is judged against the
     * stream that replaced it, since after a reorganisation the old one's blocks may be orphaned.
     */
    last(): StreamView | undefined
}

/**
 * Head delegation: the heads a `FallbackDataSource` reports (`getHead()` /
 * `getFinalizedHead()`), which the processor compares with what it has processed.
 */
export class HeadDelegation<B> {
    constructor(
        private pool: SourcePool<B>,
        private streams: Streams,
    ) {}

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
        let stream = this.streams.current()
        let started = this.pool.policy.clock()
        try {
            return await this.#head(kind, stream)
        } finally {
            stream?.onHeadWait(this.pool.policy.clock() - started)
        }
    }

    async #head(kind: HeightKind, stream: StreamView | undefined): Promise<BlockRef> {
        let streaming = this.pool.activeIndex
        if (streaming != null && this.delivering(stream)) return this.headOfDelivering(streaming, kind)

        let sweep = new Sweep()
        // The streaming source first, retried through transient failures: only once they have marked
        // it `unhealthy` does the usual failover order (possibly the parked primary) take over, for
        // good. `nextEligible` throws `AllSourcesDownError` on the all-down timeout.
        while (true) {
            if (streaming != null && !eligible(this.pool.slots[streaming])) streaming = undefined
            let source = streaming ?? (await this.#nextEligible(sweep))
            try {
                // Time-boxed by `activeHeadTimeoutMs`, not the standby `headPollTimeoutMs`: the active
                // source's head request queues behind its own batch requests, so the tight standby
                // bound would fail over a healthy-but-busy source. Success and failure are liveness
                // signals (see `ClaimRole`), and the answer is recorded as the source's claim.
                return await this.pool.claims.request(source, kind, 'delegated')
            } catch {
                // The failure counted toward the liveness-fail threshold. Head and stream share one
                // `SourceHealth`, so a below-threshold fail leaves the source eligible, and this
                // retries it (transient-friendly) before failing over.
                sweep.exhaust(source, this.pool.slots[source])
            }
        }
    }

    /**
     * The source to ask next, see `SourcePool.nextEligible`. Which source is active, and the gauges
     * describing it, belong to the stream being read, which goes on reading its source whatever a head
     * request finds. With no stream being read nobody drives a source: if none is eligible, the
     * fallback reports none as active, and the last stream's gauges (the ones it reports) are cleared,
     * also when the stream ends while this waits. Otherwise as `SourcePool.nextEligible`.
     */
    async #nextEligible(sweep: Sweep): Promise<number> {
        let allDownSince: number | undefined
        while (true) {
            let next = this.pool.pick(sweep)
            if (next != null) return next
            // Checked at every poll: the stream may end while this waits.
            if (this.streams.current() == null) {
                this.pool.deactivate()
                this.streams.last()?.gauges.clear()
            }
            allDownSince ??= this.pool.policy.clock()
            if (!(await this.pool.waitAllDown(allDownSince))) throw new AllSourcesDownError()
        }
    }

    /**
     * Whether the source `stream` is reading (the active one) is answering: it has delivered a batch
     * on this stream, and no request to it has been outstanding for `maxStalenessMs` (the staleness
     * clock: time the consumer holds a batch is not the source's). With the staleness trigger
     * disabled, having delivered is enough.
     */
    private delivering(stream: StreamView | undefined): boolean {
        // No stream is being read (none started, or it has ended): no source is delivering.
        if (stream == null || !stream.delivered) return false
        let window = this.pool.policy.maxStalenessMs
        return window == null || stream.awaitingSince == null || this.pool.policy.clock() - stream.awaitingSince < window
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
        if (this.pool.claims.lastFailed(i, kind)) {
            this.pool.claims.refresh(i, kind)
        } else {
            for (let k = 0; k < this.pool.policy.livenessFailThreshold; k++) {
                try {
                    let head = await this.pool.claims.request(i, kind, 'active')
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

        let since = this.pool.policy.clock()
        let floor = this.servedFloor(kind)
        let away = keptAway(this.pool.slots, this.pool.policy.clock())
        let others = eligibleOthers(this.pool.slots, i).sort((a, b) => Number(away.has(a)) - Number(away.has(b)) || a - b)
        for (let j of others) {
            try {
                let head = await this.pool.claims.request(j, kind, 'delegated')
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
        let stream = this.streams.last()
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
            for (let j = 0; j < this.pool.slots.length; j++) {
                let h = this.pool.claims.highestHead(j, kind)
                if (h != null && (best == null || h.number > best.number)) best = h
            }
            if (best != null) {
                let floor = this.servedFloor(kind)
                return floor != null && floor.number > best.number ? floor : best
            }
            if (!warned) {
                warned = true
                let name = this.pool.activeIndex != null ? this.pool.slots[this.pool.activeIndex].ranked.name : undefined
                this.pool.logger.warn(
                    {source: name, kind},
                    `fallback: no source has answered a head request yet; waiting for one before the ` +
                        `processor gets a ${kind} head (the stream on "${name}" is delivering)`,
                )
            }
            if (!(await this.pool.waitAllDown(since))) {
                throw new AllSourcesDownError(
                    `no fallback data source has answered a ${kind} head request, ` +
                        `although the stream is delivering`,
                )
            }
            for (let j = 0; j < this.pool.slots.length; j++) this.pool.claims.refresh(j, kind)
        }
    }
}
