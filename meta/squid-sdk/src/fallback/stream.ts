import {
    type BlockBatch,
    type BlockRef,
    type StreamRequest,
    isForkException,
} from '@subsquid/util-internal-data-source'

import {delay, safeReturn} from './async'
import type {Freshness, HeightKind} from './claims'
import {type SourceErrorInfo, classifyError, freshnessFailure} from './diagnostics'
import {StreamGauges} from './gauges'
import {type LagVerdict, judgeLag, needsActiveClaim} from './lag'
import {PoolLease, RELEASED} from './lease'
import {type PaceJudgement, PaceMonitor} from './pace-monitor'
import type {PoolView, SourcePool} from './pool'
import {Sweep, eligibleOthers} from './selection'
import {SwitchUp} from './switch-up'
import {DeferredCalls} from './deferred-calls'

/** Returned by the staleness-aware fetch when the active source must be failed over. */
const STALE = Symbol('stale')

const DONE: IteratorReturnResult<undefined> = {done: true, value: undefined}

/** What a batch boundary reads of the other sources' claims, see `FallbackStream.readReference`. */
interface Reference {
    /** The other eligible sources' best claim, if any is known. */
    others: number | undefined
    /** The stream's delivery lag against it: `others` minus the frontier, if `others` is known. */
    deliveryLag: number | undefined
    /** When it was read: a later read coeval with it uses this as its `since`. */
    askedAt: number
}

/**
 * What a batch boundary decided, see `FallbackStream.judgeBoundary`; made by `FallbackStream.act`.
 */
interface BoundaryDecision {
    /** The lag trigger fails the active source over, with this cause; nothing else was judged. */
    lag?: SourceErrorInfo
    /** The pace check judged a window that did not pass, see `PaceMonitor.commit`. */
    pace?: PaceJudgement
    /** Eager switch-up asked its candidates, and chooses at commit, unless the source is failed over. */
    considerSwitchUp?: boolean
}

/**
 * What the fallback and head delegation see of a stream: they read its kind, position and delivery
 * state, which only the stream itself moves, and they report the time head requests took.
 */
export interface StreamView {
    readonly kind: HeightKind
    readonly frontier: number
    readonly frontierHash: string | undefined
    readonly deliveredHead: BlockRef | undefined
    readonly delivered: boolean
    readonly awaitingSince: number | undefined
    /** Per source, the highest block it delivered on this stream. */
    readonly served: readonly (number | undefined)[]
    readonly gauges: StreamGauges
    /** A head request made through the fallback took `ms`, see `FallbackStream.onHeadWait`. */
    onHeadWait(ms: number): void
    /** The source lag, for metrics, see `FallbackStream.sourceLag`. */
    sourceLag(): number
}

/**
 * A fallback's streams: the one being read, and the one started last. A fallback reads one stream
 * at a time: a stream takes the slot at its first `next()` and gives it back when it ends. The
 * fallback reports the last stream's state, and head delegation reads it.
 */
export class StreamSlot {
    #current: StreamView | undefined
    #last: StreamView | undefined

    /** The stream being read, until it ends, fails or its consumer calls `return()`. */
    get current(): StreamView | undefined {
        return this.#current
    }

    /**
     * The most recently started stream, ended or not. Read when it is needed, not captured: a head
     * that outlives its stream is judged against the stream that replaced it, since after a
     * reorganisation the old one's blocks may be orphaned.
     */
    get last(): StreamView | undefined {
        return this.#last
    }

    /** The stream's first `next()`: throws if another stream is still being read. */
    start(stream: StreamView): void {
        if (this.#current != null) {
            throw new Error(
                'FallbackDataSource reads one stream at a time, and the previous stream ' +
                    'has not been ended: break out of its for-await loop, or call return() ' +
                    'on its iterator, before reading another (see FallbackDataSource.getStream)',
            )
        }
        this.#current = stream
        this.#last = stream
    }

    /** The stream ended, failed or was returned. */
    end(stream: StreamView): void {
        if (this.#current === stream) this.#current = undefined
    }
}

/**
 * One stream of a `FallbackDataSource`: drives the active source, judges each batch boundary
 * (lag, starvation, switch-up), and fails over to the next source from its own served frontier.
 * A new one for every `getStream()` / `getFinalizedStream()`, so a reused fallback never carries
 * one stream's position or lag episode into the next.
 */
export class FallbackStream<B> implements AsyncIterableIterator<BlockBatch<B>>, StreamView {
    /** Which claimed heights this stream is measured against: finalized ones on a finalized stream. */
    readonly kind: HeightKind
    /**
     * The stream's served frontier: the last block it delivered, from whichever source (the resume
     * point `from - 1` before the first batch). Failover resumes after it.
     */
    get frontier(): number {
        return this.#frontier
    }
    #frontier: number
    /** The hash of the frontier block, the resume point's parent. */
    get frontierHash(): string | undefined {
        return this.#frontierHash
    }
    #frontierHash: string | undefined
    /**
     * The last block delivered to the consumer, set before it gets the batch. `frontier` moves only
     * when the consumer asks for more, so while it holds a batch this is the higher of the two.
     */
    get deliveredHead(): BlockRef | undefined {
        return this.#deliveredHead
    }
    #deliveredHead: BlockRef | undefined
    /** Whether the source being driven has delivered a batch, empty or not, since it was taken. */
    get delivered(): boolean {
        return this.#delivered
    }
    #delivered = false
    /** Since when the stream has been waiting on the source for a batch; unset while the consumer holds one. */
    get awaitingSince(): number | undefined {
        return this.#awaitingSince
    }
    #awaitingSince: number | undefined
    /**
     * Time spent in `getHead()` / `getFinalizedHead()` while the consumer held the current batch
     * (the batch processor asks for the head between batches). It is time waited on the sources,
     * so the pace check moves it from the consumer's side to the source's, see {@link onHeadWait}.
     */
    #headWaitMs = 0
    /** On a finalized stream: when the source lag was first seen above `maxLagBlocks`. */
    #lagExceededSince: number | undefined
    /**
     * The stream has ended: it finished, failed, or its consumer called `return()`. It may still be
     * waiting inside a source's `next()`, which a `return()` cannot interrupt; when that wait ends
     * it stops, without touching anything shared with the next stream (health, the active source):
     * its lease is revoked (see {@link PoolLease}), and it {@link commit}s nothing.
     */
    get released(): boolean {
        return this.#lease.revoked
    }

    /** Per source, the highest block it delivered on this stream (verified by the data). */
    get served(): readonly (number | undefined)[] {
        return this.#served
    }
    #served: (number | undefined)[]
    /** This stream's freshness gauges, see {@link StreamGauges}. */
    readonly gauges = new StreamGauges()
    /** Every wait and request of this stream goes through it, see {@link PoolLease}. */
    #lease: PoolLease<B>
    /** The pace check, see {@link PaceMonitor}. */
    #pace: PaceMonitor<B>
    /** Eager switch-up, see {@link SwitchUp}. */
    #switchUp: SwitchUp<B>

    /** What it reads of the source pool; it changes nothing there except in {@link commit}. */
    private pool: PoolView<B>
    /** The source pool, written only in {@link commit}. */
    #pool: SourcePool<B>

    constructor(
        pool: SourcePool<B>,
        private req: StreamRequest,
        kind: HeightKind,
        private slot: Pick<StreamSlot, 'start' | 'end'>,
    ) {
        this.pool = pool
        this.#pool = pool
        this.kind = kind
        this.#frontier = req.from - 1
        this.#frontierHash = req.parentHash
        this.#served = pool.slots.map(() => undefined)
        this.#lease = new PoolLease(pool, this)
        this.#pace = new PaceMonitor(this.#lease, this.gauges)
        this.#switchUp = new SwitchUp(this.#lease, kind)
    }

    [Symbol.asyncIterator](): this {
        return this
    }

    /**
     * The next batch. The stream starts with the first call, and is ended by `return()` at once,
     * even while a call is still waiting on a stalled source: that call then ends without a batch.
     * (An async generator's `return()` would queue behind it, so the fallback would stay taken
     * until that source answered, which a stalled one may never do.)
     */
    async next(): Promise<IteratorResult<BlockBatch<B>>> {
        if (this.released) return DONE
        if (this.#run == null) {
            try {
                this.slot.start(this)
            } catch (e) {
                this.release()
                throw e
            }
            this.#run = this.run()[Symbol.asyncIterator]()
        }
        let pending = this.#run.next()
        pending.catch(() => {}) // released meanwhile: its outcome belongs to nobody
        try {
            let r = await this.#lease.race(pending)
            if (r === RELEASED || r.done) {
                this.release()
                return DONE
            }
            return r
        } catch (e) {
            this.release()
            throw e
        }
    }

    async return(): Promise<IteratorResult<BlockBatch<B>>> {
        this.release()
        return DONE
    }

    // As on a generator that does not catch it: the stream ends, and the error comes back.
    async throw(e?: unknown): Promise<IteratorResult<BlockBatch<B>>> {
        this.release()
        throw e
    }

    /**
     * End the stream: its consumer is done with it (or it finished or failed). The fallback may
     * start the next stream at once; this one stops at its next step.
     */
    release(): void {
        if (this.released) return
        this.#lease.revoke()
        this.slot.end(this)
        this.gauges.close()
        // Close the source's stream now, without waiting: a `return()` on this stream's generator
        // queues behind a `next()` stalled inside that source, and a source that is itself a
        // fallback stays taken until its stream is ended.
        if (this.#source != null) safeReturn(this.#source)
        // Not awaited: it queues behind a pending next() on a stalled source.
        if (this.#run != null) safeReturn(this.#run)
    }

    /** {@link run}, once the stream has started. */
    #run: AsyncIterator<BlockBatch<B>> | undefined

    /** The stream of the source being driven, while it is. */
    #source: AsyncIterator<BlockBatch<B>> | undefined
    /**
     * The one way the stream changes what the next stream shares (the active source, source health
     * and refusals, capability probes, switch-up probation, reclaim backoff): synchronously, and only
     * while it has not been released. A released stream throws {@link RELEASED} here, which ends
     * {@link run}. Each step reads and waits first, and makes its changes at once when it commits: a
     * release that lands while it waits leaves nothing half-written.
     */
    private commit<T>(write: (pool: SourcePool<B>) => T): T {
        if (this.released) throw RELEASED
        return write(this.#pool)
    }

    /**
     * Commit a step: `write` makes its changes to the pool (see {@link commit}), then the requests,
     * probes and reports it recorded in `calls` are made. Those call out of the pool, and stop if
     * what they call releases the stream.
     */
    private commitStep<T>(calls: DeferredCalls<B>, write?: (pool: SourcePool<B>) => T): T | undefined {
        let result = this.commit((p) => write?.(p))
        calls.run(this.#pool, () => this.released)
        return result
    }

    /**
     * A head request made through the fallback took `ms`. Counted only while the consumer holds a
     * batch: that is the time the pace check would otherwise charge to the consumer.
     */
    onHeadWait(ms: number): void {
        if (this.#awaitingSince == null && !this.released) this.#headWaitMs += ms
    }

    private async *run(): AsyncGenerator<BlockBatch<B>> {
        let pool = this.pool
        let sweep = new Sweep()
        while (true) {
            let active = await this.nextSource(sweep)
            if (active == null || this.released) return
            if (this.commit((p) => p.activate(active))) this.gauges.clear() // they described the source it left
            this.#delivered = false // nothing from this source yet
            this.#awaitingSince = undefined
            this.#lagExceededSince = undefined // a switch ends the lag episode
            this.#pace.restart() // its pace is shown by the source it was shown on

            let streamReq: StreamRequest = {from: this.#frontier + 1, to: this.req.to, parentHash: this.#frontierHash}
            let src = pool.slots[active].ranked.source

            try {
                let iterator = (this.kind === 'finalized' ? src.getFinalizedStream(streamReq) : src.getStream(streamReq))[
                    Symbol.asyncIterator
                ]()
                this.#source = iterator
                try {
                    while (true) {
                        let asked = pool.policy.clock()
                        this.#awaitingSince = asked
                        let next = await this.nextWithStaleness(iterator, active)
                        this.#awaitingSince = undefined
                        // Released between the wait and here: the batch is nobody's business now.
                        if (this.released) return
                        // Time the stream waited on the source for this batch; time at `yield`
                        // below is the consumer's and is not counted.
                        let waitedMs = pool.policy.clock() - asked
                        if (next === STALE) {
                            // Source stopped delivering while a fresher source is ahead.
                            let detail = 'no batch progress while a fresher source was ahead'
                            this.commit((p) => p.condemn(active, freshnessFailure('stream', 'stale', detail), sweep))
                            break
                        }
                        if (next.done) return // bounded stream finished
                        let batch = next.value

                        this.commit((p) => p.delivered(active))
                        this.#delivered = true
                        sweep.end() // a delivered batch ends the failover sweep
                        let lastRef = batch.blocks.length
                            ? pool.getBlockRef(batch.blocks[batch.blocks.length - 1])
                            : undefined
                        // Served as soon as it is delivered, whatever the consumer does with it.
                        if (lastRef) {
                            this.#served[active] = lastRef.number
                            this.#deliveredHead = lastRef
                        }
                        let handedOver = pool.policy.clock()
                        this.#headWaitMs = 0
                        yield batch
                        // Time the consumer held the batch, as opposed to `waitedMs` above, less the
                        // time it spent waiting for a head from the sources, which is theirs.
                        let headWaitMs = Math.min(this.#headWaitMs, pool.policy.clock() - handedOver)
                        let consumerMs = pool.policy.clock() - handedOver - headWaitMs
                        waitedMs += headWaitMs

                        // The resume frontier moves once the consumer asks for more (it took the batch).
                        if (lastRef) {
                            this.#frontier = lastRef.number
                            this.#frontierHash = lastRef.hash
                        }

                        let calls = new DeferredCalls<B>()
                        let decision = await this.judgeBoundary(active, batch, waitedMs, consumerMs, calls)
                        if (this.commitStep(calls, (p) => this.act(p, decision, active, sweep))) break
                    }
                } finally {
                    // Fire-and-forget: a *stalled* source's `return()` can itself hang on the
                    // same unresolved fetch, and failover must not wait on it.
                    safeReturn(iterator)
                    if (this.#source === iterator) this.#source = undefined
                }
            } catch (e) {
                // Released (`RELEASED` from a wait, or an error that is likely the source's answer
                // to our own abandoning of its stream): no longer this stream's to act on.
                if (this.released) return
                if (isForkException(e)) throw e // propagate; do NOT switch
                this.commit((p) => p.condemn(active, classifyError('stream', e), sweep))
                // re-select and resume from the served frontier on the next iteration
            }
        }
    }

    /**
     * The source to drive next, see `SourcePool.nextEligible`. While none is eligible, none is
     * being driven, and the gauges, which described the source the stream left, are cleared. A
     * release ends the wait at once, and the result is `undefined`.
     */
    private async nextSource(sweep: Sweep): Promise<number | undefined> {
        if (this.released) return undefined
        let next = this.#pool.pick(sweep)
        if (next != null) return next
        this.commit((p) => p.deactivate())
        this.gauges.clear()
        return this.#lease.nextEligible(sweep)
    }

    /**
     * Everything judged at a batch boundary, in this order: the lag trigger, then starvation, then
     * eager switch-up; see {@link BoundaryDecision}. It changes nothing in the pool: {@link act}
     * does, when the boundary commits. What it asks of the sources meanwhile goes to `calls`.
     *
     * The other sources' claims (the reference) are read once, here, and handed to both checks.
     */
    private async judgeBoundary(
        active: number,
        batch: BlockBatch<B>,
        waitedMs: number,
        consumerMs: number,
        calls: DeferredCalls<B>,
    ): Promise<BoundaryDecision> {
        let maxLag = this.pool.policy.maxLagBlocks
        let pace: PaceJudgement | undefined
        if (maxLag == null) {
            // Both the lag trigger and the pace check need `maxLagBlocks`.
            this.#pace.stop()
        } else {
            let ref = await this.readReference(active, calls)
            let head = await this.activeClaim(active, ref, maxLag, batch.blocks.length === 0, calls)
            if (this.lagGrace(judgeLag({others: ref.others, frontier: this.#frontier, maxLag, activeClaim: head.claim}))) {
                let detail = `fell behind the chain head by more than ${maxLag} blocks`
                return {lag: freshnessFailure('stream', 'lag', detail)}
            }
            // The source may claim the tip and still not deliver it. The boundary's own wait for
            // the active source's head is time spent on that source: the stream reads nothing
            // meanwhile, so the pace check has to see it.
            pace = await this.#pace.boundary(
                {
                    active,
                    frontier: this.#frontier,
                    deliveryLag: ref.deliveryLag,
                    maxLag,
                    waitedMs: waitedMs + head.waitedMs,
                    consumerMs,
                    exactLag: () => this.exactDeliveryLag(active, calls),
                },
                calls,
            )
            if (pace?.failOver != null) return {pace}
        }

        // Eager switch-up: reclaim a recovered higher-preference source at the batch boundary
        // (never mid-batch), see `SwitchUp`.
        if (this.pool.policy.preferPrimary === 'eager') {
            // The candidates are asked now; the choice is made when the boundary commits.
            await this.#switchUp.poll(active, this.#frontier, calls)
            return {pace, considerSwitchUp: true}
        }
        return {pace}
    }

    /**
     * Make what the boundary decided, in `pool`, when it commits: the pace judgement's changes, then
     * either fail the active source over (for lag or pace) or let switch-up choose, which it does
     * here so that nothing changes what it saw of a candidate before its choice is made. Returns
     * whether the stream leaves the active source.
     */
    private act(pool: SourcePool<B>, d: BoundaryDecision, active: number, sweep: Sweep): boolean {
        let cause = d.lag ?? (d.pace && this.#pace.commit(pool, active, d.pace))
        if (cause != null) {
            pool.condemn(active, cause, sweep)
            return true
        }
        if (!d.considerSwitchUp) return false
        let up = this.#switchUp.choose(pool, active, this.#frontier)
        if (up == null) return false
        sweep.switchUpTo(up)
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
    sourceLag(): number {
        let active = this.#pool.activeIndex
        if (active == null) return 0
        let claims = this.pool.claims
        let claimed = claims.last(active, this.kind)?.height
        if (claimed == null) return 0
        let served = this.#served[active]
        let mine = served != null && served > claimed ? served : claimed
        let others: number | undefined
        for (let i of eligibleOthers(this.pool.slots, active)) {
            let h = claims.last(i, this.kind)?.height
            if (h != null && (others == null || h > others)) others = h
        }
        return others == null ? 0 : Math.max(0, others - mine)
    }

    /**
     * The best height the *other* eligible sources claim — an independent reference that avoids
     * the circular-lag trap (a source that stalls head and data together reads lag ≈ 0 against its
     * own claim). Excludes `unhealthy` sources so a flagged-bad one can't define the tip. Read with
     * `freshness` (see `Claims`): cached for `headTtlMs` by default to bound the probe rate. The
     * polls are standby polls, see `PoolLease.pollStandbys`; what they lead to goes to `calls`.
     */
    private async othersBestClaim(
        active: number,
        freshness: Freshness,
        calls: DeferredCalls<B>,
    ): Promise<number | undefined> {
        let heights = await this.#lease.pollStandbys(eligibleOthers(this.pool.slots, active), freshness, calls)
        let known = heights.filter((h): h is number => h != null)
        return known.length ? Math.max(...known) : undefined
    }

    /**
     * The boundary's reference: the other sources' best claim (cached) and the stream's delivery
     * lag against it (`undefined` without a reference), with the instant it was read, for a later
     * read that has to be coeval with it. The lag gauges follow it.
     */
    private async readReference(active: number, calls: DeferredCalls<B>): Promise<Reference> {
        let askedAt = this.pool.policy.clock()
        let others = await this.othersBestClaim(active, 'cached', calls)
        return {others, deliveryLag: this.publishReference(others), askedAt}
    }

    /**
     * The stream's delivery lag right now, against claims requested now rather than cached ones.
     * Used where two lags are compared over time: claims of different ages would distort that by
     * what the chain produced in the meantime (up to `headTtlMs`, plus the time the boundary's own
     * requests took; a whole finality step on a finalized stream).
     */
    private async exactDeliveryLag(active: number, calls: DeferredCalls<B>): Promise<number | undefined> {
        return this.publishReference(await this.othersBestClaim(active, {since: this.pool.policy.clock()}, calls))
    }

    /**
     * The one place the lag gauges are written: the delivery lag against `others` (the other
     * sources' best claim), which it returns. Claimed vs served: the chain height gauge is a lower
     * bound, the frontier was served, so the chain is at least that high whatever the other sources
     * claim. Without an independent reference the lag is not computable, and a stale value is not
     * reported.
     */
    private publishReference(others: number | undefined): number | undefined {
        let deliveryLag = others == null ? undefined : others - this.#frontier
        this.gauges.update({
            chainHead: others == null ? this.#frontier : Math.max(others, this.#frontier),
            lag: deliveryLag == null ? 0 : Math.max(0, deliveryLag),
        })
        return deliveryLag
    }

    /**
     * The active source's claim, as much as `judgeLag` needs (see `lag.ts`), and how long the
     * boundary waited for it. It is needed only when the stream is more than `maxLagBlocks` behind
     * the reference, and waited for only when the source's last answer leaves the stream no backlog.
     */
    private async activeClaim(
        active: number,
        ref: Reference,
        maxLag: number,
        emptyBatch: boolean,
        calls: DeferredCalls<B>,
    ): Promise<{claim: number | undefined; waitedMs: number}> {
        let frontier = this.#frontier
        let input = {others: ref.others, frontier, maxLag}
        if (!needsActiveClaim(input)) return {claim: undefined, waitedMs: 0}
        let claims = this.pool.claims

        // Served vs claimed of the same source, against its last answer however old. A head does
        // not go back by more than a reorganisation, so a backlog by that answer is a backlog now
        // and the verdict is `ok`, with no comparison that would need a fresh claim. That is the
        // whole of a backfill, which must not wait for the source's head at every boundary: the
        // request queues behind the source's own batch requests and can take up to
        // `activeHeadTimeoutMs`. An empty batch is no different, except that it may mean the source
        // went back below its last answer (a dataset rolled back): then ask in the background, and
        // a later boundary judges by the new answer.
        let known = claims.known(active, this.kind)
        if (known != null && known - frontier > maxLag) {
            if (emptyBatch) calls.refresh(active, this.kind)
            return {claim: known, waitedMs: 0}
        }
        // It has never answered and its last request failed: an unknown claim decides nothing,
        // after an empty batch too, so the boundary does not wait for another failure. Ask in the
        // background once the recorded failure has expired; a later boundary reads the answer.
        if (known == null && claims.lastFailed(active, this.kind)) {
            calls.refresh(active, this.kind)
            return {claim: undefined, waitedMs: 0}
        }
        // The stream has read the source to within `maxLagBlocks` of its last answer (or it never
        // answered): its current claim decides whether it is parked at its own head, and the
        // boundary waits for it. Cached like the others'; a failed request is not held against its
        // health (see `ClaimRole`): its stream is its liveness signal.
        let asked = this.pool.policy.clock()
        let claim = await this.#lease.claim(active, 'active', 'cached')
        // Claims expire independently: a freshly polled standby claim compared with an older cached
        // active claim can show a deficit that is only the age difference. Before failing the source
        // over on a cached claim, read it coeval with the reference (one requested since is reused).
        if (judgeLag({...input, activeClaim: claim}) === 'behind') {
            claim = await this.#lease.claim(active, 'active', {since: ref.askedAt})
        }
        return {claim, waitedMs: this.pool.policy.clock() - asked}
    }

    /**
     * The lag verdict, through the finalized stream's grace period: on a finalized stream the
     * source lag has to persist for `finalizedLagGraceMs`, because finality advances in steps that
     * another source may claim a few seconds before the active one. An unknown active claim decides
     * nothing and keeps the timer; any other verdict but `behind` ends the episode.
     */
    private lagGrace(verdict: LagVerdict): boolean {
        if (verdict === 'claim_unknown') return false
        if (verdict !== 'behind') {
            this.#lagExceededSince = undefined
            return false
        }
        if (this.kind === 'finalized' && this.pool.policy.finalizedLagGraceMs > 0) {
            let now = this.pool.policy.clock()
            this.#lagExceededSince ??= now
            if (now - this.#lagExceededSince < this.pool.policy.finalizedLagGraceMs) return false
        }
        this.#lagExceededSince = undefined
        return true
    }

    /**
     * `iterator.next()` with the source-pending staleness clock. While the request is
     * outstanding (and only then — never while parked at `yield`), a ticker checks how long it
     * has been pending; past `maxStalenessMs` it fails the source over **iff** a fresher source
     * is ahead. If every source sits at the same stale head, it is a global chain stall: there is
     * nothing fresher to switch to, so hold the active source and flag `chainStalled` rather than
     * churn pointlessly through sources that are all equally stuck. With `maxStalenessMs` unset
     * there is no ticker: it waits for the source.
     *
     * The hold is not passive: each time staleness re-trips, `othersBestClaim` re-polls the other
     * sources — which doubles as their liveness/capability probe — so the supervisor keeps watching
     * for recovery. It leaves the hold the moment any of: the active source delivers the next batch
     * (chain resumed where we are), the active source errors (ordinary failover), or another source
     * claims blocks past the served frontier (⇒ `STALE`, fail over to it).
     *
     * `staleness` and `chainStalled` describe the outstanding request, so they are set only here
     * and reset when it ends, however it ends.
     */
    private async nextWithStaleness(
        iterator: AsyncIterator<BlockBatch<B>>,
        active: number,
    ): Promise<IteratorResult<BlockBatch<B>> | typeof STALE> {
        let {policy} = this.pool
        let nextP = this.#lease.send(() => iterator.next())
        nextP.catch(() => {}) // a later abandon must not surface as an unhandled rejection
        let settled = nextP.then(
            (v) => ({type: 'next' as const, v}),
            (e) => ({type: 'error' as const, e}),
        )

        let start = policy.clock()
        try {
            while (true) {
                let tick = policy.maxStalenessMs == null ? undefined : delay(policy.freshnessTickMs)
                let ticked = tick?.promise.then(() => ({type: 'tick' as const}))
                let r: Awaited<typeof settled> | {type: 'tick'}
                try {
                    r = await this.#lease.wait(ticked == null ? settled : Promise.race([settled, ticked]))
                } finally {
                    tick?.cancel()
                }
                if (r.type === 'next') return r.v
                if (r.type === 'error') throw r.e

                let elapsed = policy.clock() - start
                this.gauges.update({staleness: elapsed})
                if (policy.maxStalenessMs != null && elapsed > policy.maxStalenessMs) {
                    // Re-polling the other sources both decides failover and (re)probes their
                    // liveness/capability, so a held source keeps noticing when the chain comes back.
                    let calls = new DeferredCalls<B>()
                    let others = await this.othersBestClaim(active, 'cached', calls)
                    this.commitStep(calls)
                    // Claimed vs served, on purpose: the active source has served nothing for
                    // `maxStalenessMs`, so what it claims says nothing about whether it is stuck; what
                    // matters is that another source claims blocks the stream does not have yet.
                    if (others != null && others > this.#frontier) return STALE
                    // Global stall: every source is equally stuck, so there is nowhere fresher to go.
                    // Hold the active source (re-arm and keep waiting + probing) rather than churn.
                    this.gauges.update({chainStalled: true})
                    start = policy.clock()
                }
            }
        } finally {
            // Nothing is outstanding any more: the request was answered or failed, or the stream
            // leaves the source; whichever, there is no stall to report.
            this.gauges.update({staleness: 0, chainStalled: false})
        }
    }
}
