import {
    type BlockBatch,
    type BlockRef,
    type StreamRequest,
    isForkException,
} from '@subsquid/util-internal-data-source'

import {EndSignal, delay, safeReturn} from './async'
import type {Freshness, HeightKind} from './claims'
import {type SourceErrorInfo, classifyError, freshnessFailure} from './diagnostics'
import {StreamGauges} from './gauges'
import {type LagVerdict, judgeLag, needsActiveClaim} from './lag'
import type {SelectingStream, SourcePool} from './pool'
import {PaceMonitor} from './pace-monitor'
import {Sweep, eligibleOthers} from './selection'
import {SwitchUp} from './switch-up'

/** Returned by the staleness-aware fetch when the active source must be failed over. */
const STALE = Symbol('stale')

/**
 * Ends `FallbackStream`'s waits once the stream has been released: a wait that gets it throws it
 * (see `FallbackStream.alive`), unwinding whatever the stream was doing, up to `run()`, which returns.
 */
const RELEASED = Symbol('released')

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
    readonly released: boolean
    /** Per source, the highest block it delivered on this stream. */
    readonly served: readonly (number | undefined)[]
    readonly gauges: StreamGauges
    /** A head request made through the fallback took `ms`, see `FallbackStream.onHeadWait`. */
    onHeadWait(ms: number): void
}

/** How a stream takes its fallback and gives it back: a fallback reads one stream at a time. */
export interface StreamOwner {
    /** The stream's first `next()`: throws if another stream is still being read. */
    start(stream: StreamView): void
    /** The stream ended, failed or was returned. */
    end(stream: StreamView): void
}

/**
 * One stream of a `FallbackDataSource`: drives the active source, judges each batch boundary
 * (lag, starvation, switch-up), and fails over to the next source from its own served frontier.
 * A new one for every `getStream()` / `getFinalizedStream()`, so a reused fallback never carries
 * one stream's position or lag episode into the next.
 */
export class FallbackStream<B> implements AsyncIterableIterator<BlockBatch<B>>, SelectingStream, StreamView {
    /** Which claimed heights this stream is measured against: finalized ones on a finalized stream. */
    readonly kind: HeightKind
    /**
     * The stream's served frontier: the last block it delivered, from whichever source (the resume
     * point `from - 1` before the first batch). Failover resumes after it.
     */
    frontier: number
    /** The hash of the frontier block, the resume point's parent. */
    frontierHash: string | undefined
    /**
     * The last block delivered to the consumer, set before it gets the batch. `frontier` moves only
     * when the consumer asks for more, so while it holds a batch this is the higher of the two.
     */
    deliveredHead: BlockRef | undefined
    /** Whether the source being driven has delivered a batch, empty or not, since it was taken. */
    delivered = false
    /** Since when the stream has been waiting on the source for a batch; unset while the consumer holds one. */
    awaitingSince: number | undefined
    /**
     * Time spent in `getHead()` / `getFinalizedHead()` while the consumer held the current batch
     * (the batch processor asks for the head between batches). It is time waited on the sources,
     * so the pace check moves it from the consumer's side to the source's, see {@link onHeadWait}.
     */
    headWaitMs = 0
    /** On a finalized stream: when the source lag was first seen above `maxLagBlocks`. */
    lagExceededSince?: number
    /**
     * The stream has ended: it finished, failed, or its consumer called `return()`. It may still be
     * waiting inside a source's `next()`, which a `return()` cannot interrupt; when that wait ends
     * it stops, without touching anything shared with the next stream (health, the active source),
     * see {@link release}.
     */
    get released(): boolean {
        return this.#released
    }
    #released = false

    /** Per source, the highest block it delivered on this stream (verified by the data). */
    get served(): readonly (number | undefined)[] {
        return this.#served
    }
    #served: (number | undefined)[]
    /** This stream's freshness gauges, see {@link StreamGauges}. */
    readonly gauges = new StreamGauges()
    /** The pace check, see {@link PaceMonitor}. */
    #pace: PaceMonitor<B>
    /** Eager switch-up, see {@link SwitchUp}. */
    #switchUp: SwitchUp<B>

    constructor(
        private pool: SourcePool<B>,
        private req: StreamRequest,
        kind: HeightKind,
        private owner: StreamOwner,
    ) {
        this.kind = kind
        this.frontier = req.from - 1
        this.frontierHash = req.parentHash
        this.#served = pool.slots.map(() => undefined)
        this.#pace = new PaceMonitor(pool, this.gauges)
        this.#switchUp = new SwitchUp(pool, kind)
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
                this.owner.start(this)
            } catch (e) {
                this.release()
                throw e
            }
            this.#run = this.run()[Symbol.asyncIterator]()
        }
        let pending = this.#run.next()
        pending.catch(() => {}) // released meanwhile: its outcome belongs to nobody
        try {
            let r = await this.#releaseSignal.race(pending)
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
        if (this.#released) return
        this.#released = true
        this.owner.end(this)
        this.gauges.close()
        this.#releaseSignal.end(RELEASED)
        // Close the source's stream now, without waiting: a `return()` on this stream's generator
        // queues behind a `next()` stalled inside that source, and a source that is itself a
        // fallback stays taken until its stream is ended.
        if (this.#source != null) safeReturn(this.#source)
        // Not awaited: it queues behind a pending next() on a stalled source.
        if (this.#run != null) safeReturn(this.#run)
    }

    /** {@link run}, once the stream has started. */
    #run: AsyncIterator<BlockBatch<B>> | undefined

    /** Ends on {@link release}, see {@link alive}. */
    #releaseSignal = new EndSignal<typeof RELEASED>()

    /**
     * Every `await` in this class goes through here (`fallback-stream-release.test.ts` checks
     * that it does). Once the stream is released, whatever it is waiting for belongs to nobody:
     * this throws `RELEASED` instead, at once, even if `promise` never settles, and `run()` returns.
     * So a released stream stops at its next wait, and sends no further request.
     *
     * A release can still land after this returns and before its caller resumes (a microtask
     * later). So the writes to state shared with the next stream are guarded where they happen,
     * too: the source pool calls ({@link condemn}, {@link probe}) and the per-source records
     * (health in `run()`, probation in {@link pickSwitchUpTarget}, reclaim backoff in
     * {@link starvedBySource}). The gauges are this stream's own, and closed on release.
     */
    private async alive<T>(promise: Promise<T>): Promise<T> {
        let r = await this.#releaseSignal.race(promise)
        // Released also when `promise` won the race but the release came before this resumed.
        if (r === RELEASED || this.released) throw RELEASED
        return r as T
    }

    /** Fail source `i` over, unless this stream has been released (see {@link alive}). */
    private condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        if (!this.released) this.pool.condemn(i, cause, sweep)
    }

    /** Give source `i` its capability probe, unless this stream has been released. */
    private probe(i: number): void {
        if (!this.released) this.pool.maybeProbeCapability(i, this.kind, this.frontier)
    }

    untilReleased(promise: Promise<unknown>): Promise<unknown> {
        return this.#releaseSignal.race(promise)
    }

    /** The stream of the source being driven, while it is. */
    #source: AsyncIterator<BlockBatch<B>> | undefined
    /**
     * A head request made through the fallback took `ms`. Counted only while the consumer holds a
     * batch: that is the time the pace check would otherwise charge to the consumer.
     */
    onHeadWait(ms: number): void {
        if (this.awaitingSince == null && !this.released) this.headWaitMs += ms
    }

    private async *run(): AsyncGenerator<BlockBatch<B>> {
        let pool = this.pool
        let sweep = new Sweep()
        while (true) {
            // Ends the all-down wait at once on a release, see `nextActive`.
            let active = await pool.nextActive(sweep, () => this.gauges.clear(), this)
            if (active == null || this.released) return
            if (pool.activate(active)) this.gauges.clear() // they described the source it left
            this.delivered = false // nothing from this source yet
            this.awaitingSince = undefined
            this.lagExceededSince = undefined // a switch ends the lag episode
            this.#pace.restart() // its pace is shown by the source it was shown on

            let streamReq: StreamRequest = {from: this.frontier + 1, to: this.req.to, parentHash: this.frontierHash}
            let slot = pool.slots[active]
            let src = slot.ranked.source

            try {
                let iterator = (this.kind === 'finalized' ? src.getFinalizedStream(streamReq) : src.getStream(streamReq))[
                    Symbol.asyncIterator
                ]()
                this.#source = iterator
                try {
                    while (true) {
                        let asked = pool.policy.clock()
                        this.awaitingSince = asked
                        let next = await this.alive(this.nextWithStaleness(iterator, active))
                        this.awaitingSince = undefined
                        // Released between the wait and here: the batch, and the source's health, are
                        // nobody's business now (see `alive`).
                        if (this.released) return
                        // Time the stream waited on the source for this batch; time at `yield`
                        // below is the consumer's and is not counted.
                        let waitedMs = pool.policy.clock() - asked
                        if (next === STALE) {
                            // Source stopped delivering while a fresher source is ahead.
                            let detail = 'no batch progress while a fresher source was ahead'
                            this.condemn(active, freshnessFailure('stream', 'stale', detail), sweep)
                            break
                        }
                        if (next.done) return // bounded stream finished
                        let batch = next.value

                        slot.health.onDelivered()
                        slot.refusals.onDelivered()
                        this.delivered = true
                        sweep.end() // a delivered batch ends the failover sweep
                        let lastRef = batch.blocks.length
                            ? pool.getBlockRef(batch.blocks[batch.blocks.length - 1])
                            : undefined
                        // Served as soon as it is delivered, whatever the consumer does with it.
                        if (lastRef) {
                            this.#served[active] = lastRef.number
                            this.deliveredHead = lastRef
                        }
                        let handedOver = pool.policy.clock()
                        this.headWaitMs = 0
                        yield batch
                        // Time the consumer held the batch, as opposed to `waitedMs` above, less the
                        // time it spent waiting for a head from the sources, which is theirs.
                        let headWaitMs = Math.min(this.headWaitMs, pool.policy.clock() - handedOver)
                        let consumerMs = pool.policy.clock() - handedOver - headWaitMs
                        waitedMs += headWaitMs

                        // The resume frontier moves once the consumer asks for more (it took the batch).
                        if (lastRef) {
                            this.frontier = lastRef.number
                            this.frontierHash = lastRef.hash
                        }

                        let verdict = await this.alive(this.judgeBoundary(active, batch, waitedMs, consumerMs))
                        if (verdict?.kind === 'fail') {
                            this.condemn(active, verdict.cause, sweep)
                            break
                        }
                        if (verdict?.kind === 'switch_up') {
                            sweep.switchUpTo(verdict.to)
                            break
                        }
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
                this.condemn(active, classifyError('stream', e), sweep)
                // re-select and resume from the served frontier on the next iteration
            }
        }
    }

    /**
     * Everything decided at a batch boundary, in this order: the lag trigger, then starvation, then
     * eager switch-up. Returns the first verdict that ends the stream on this source, or nothing.
     *
     * The other sources' claims (the reference) are read once, here, and handed to both checks.
     */
    private async judgeBoundary(
        active: number,
        batch: BlockBatch<B>,
        waitedMs: number,
        consumerMs: number,
    ): Promise<{kind: 'fail'; cause: SourceErrorInfo} | {kind: 'switch_up'; to: number} | undefined> {
        let maxLag = this.pool.policy.maxLagBlocks
        if (maxLag == null) {
            // Both the lag trigger and the pace check need `maxLagBlocks`.
            this.#pace.stop()
        } else {
            let ref = await this.alive(this.readReference(active))
            let head = await this.alive(this.activeClaim(active, ref, maxLag, batch.blocks.length === 0))
            if (this.lagGrace(judgeLag({others: ref.others, frontier: this.frontier, maxLag, activeClaim: head.claim}))) {
                let detail = `fell behind the chain head by more than ${maxLag} blocks`
                return {kind: 'fail', cause: freshnessFailure('stream', 'lag', detail)}
            }
            // The source may claim the tip and still not deliver it. The boundary's own wait for
            // the active source's head is time spent on that source: the stream reads nothing
            // meanwhile, so the pace check has to see it.
            let waited = waitedMs + head.waitedMs
            let starved = await this.alive(this.starvedBySource(active, ref.deliveryLag, maxLag, waited, consumerMs))
            if (starved != null) return {kind: 'fail', cause: starved}
        }

        // Eager switch-up: reclaim a recovered higher-preference source at the batch boundary
        // (never mid-batch). Probe those candidates first so their liveness/capability can recover
        // them to `healthy` even when the freshness head-polls are disabled — switch-up must not
        // depend on that machinery.
        if (this.pool.policy.preferPrimary === 'eager') {
            await this.alive(this.probeHigherPreference(active))
            await this.alive(this.recheckSwitchUpCandidates(active))
            let up = this.pickSwitchUpTarget(active)
            if (up != null) return {kind: 'switch_up', to: up}
        }
        return undefined
    }

    /**
     * The best height the *other* eligible sources claim — an independent reference that avoids
     * the circular-lag trap (a source that stalls head and data together reads lag ≈ 0 against its
     * own claim). Excludes `unhealthy` sources so a flagged-bad one can't define the tip. Read with
     * `freshness` (see {@link Claims}): cached for `headTtlMs` by default to bound the probe rate. The
     * polls are standby polls, see {@link pollStandbys}.
     */
    private async othersBestClaim(active: number, freshness: Freshness = 'cached'): Promise<number | undefined> {
        let heights = await this.alive(this.pollStandbys(eligibleOthers(this.pool.slots, active), freshness))
        let known = heights.filter((h): h is number => h != null)
        return known.length ? Math.max(...known) : undefined
    }

    /**
     * The boundary's reference: the other sources' best claim (cached) and the stream's delivery
     * lag against it (`undefined` without a reference), with the instant it was read, for a later
     * read that has to be coeval with it. The lag gauges follow it.
     */
    private async readReference(active: number): Promise<Reference> {
        let askedAt = this.pool.policy.clock()
        let others = await this.alive(this.othersBestClaim(active))
        return {others, deliveryLag: this.publishReference(others), askedAt}
    }

    /**
     * The stream's delivery lag right now, against claims requested now rather than cached ones.
     * Used where two lags are compared over time: claims of different ages would distort that by
     * what the chain produced in the meantime (up to `headTtlMs`, plus the time the boundary's own
     * requests took; a whole finality step on a finalized stream).
     */
    private async exactDeliveryLag(active: number): Promise<number | undefined> {
        return this.publishReference(await this.alive(this.othersBestClaim(active, this.pool.policy.clock())))
    }

    /**
     * The one place the lag gauges are written: the delivery lag against `others` (the other
     * sources' best claim), which it returns. Claimed vs served: the chain height gauge is a lower
     * bound, the frontier was served, so the chain is at least that high whatever the other sources
     * claim. Without an independent reference the lag is not computable, and a stale value is not
     * reported.
     */
    private publishReference(others: number | undefined): number | undefined {
        let deliveryLag = others == null ? undefined : others - this.frontier
        this.gauges.update({
            chainHead: others == null ? this.frontier : Math.max(others, this.frontier),
            lag: deliveryLag == null ? 0 : Math.max(0, deliveryLag),
        })
        return deliveryLag
    }

    /**
     * Standby claims for the current stream kind, read with `freshness` and time-boxed by
     * `headPollTimeoutMs`. A poll doubles as the liveness probe: a success counts toward the passes
     * that promote a standby to `healthy` (without which it could never be switched up to); a
     * failure counts as a liveness failure. A standby with a known claim (it is reachable) is also
     * given its capability probe, if it still needs one. `null` timeout defers to the underlying
     * client's own request timeout.
     */
    private async pollStandbys(which: number[], freshness: Freshness): Promise<(number | undefined)[]> {
        // A released stream stops here: the polls' liveness results stand (they are facts about the
        // sources, whoever asked), but it aims no capability probe at its frontier.
        let heights = await this.alive(
            Promise.all(which.map((i) => this.pool.claims.get(i, this.kind, 'standby', freshness))),
        )
        which.forEach((i, k) => {
            if (heights[k] != null) this.probe(i)
        })
        return heights
    }

    /**
     * Drive liveness/capability for the not-yet-active *higher-preference* sources, so a recovered
     * one can reach `healthy` and be reclaimed by eager switch-up. When the active source is the
     * primary (index 0) there are none, so this is a no-op on the hot path; it only does work after
     * a failover, which is exactly when a recovered primary needs to be noticed.
     */
    private async probeHigherPreference(active: number): Promise<void> {
        let higher = eligibleOthers(this.pool.slots, active).filter((i) => i < active)
        if (higher.length > 0) await this.alive(this.pollStandbys(higher, 'cached'))
    }

    /** Eager switch-up's choice at this boundary, unless this stream has been released (the probations are shared, see `alive`). */
    private pickSwitchUpTarget(active: number): number | undefined {
        return this.released ? undefined : this.#switchUp.target(active, this.frontier)
    }

    /** Ask the switch-up candidates whose cached claim rules them out for a fresh one, see {@link SwitchUp.dueRechecks}. */
    private async recheckSwitchUpCandidates(active: number): Promise<void> {
        let now = this.pool.policy.clock()
        let due = this.#switchUp.dueRechecks(active, this.frontier, now)
        if (due.length === 0) return
        // A claim requested at or after `now`: fresh, not the cached one.
        let heights = await this.alive(this.pollStandbys(due, now))
        this.#switchUp.recordRechecks(due, heights, now, this.frontier)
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
    ): Promise<{claim: number | undefined; waitedMs: number}> {
        let frontier = this.frontier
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
            if (emptyBatch) claims.refresh(active, this.kind)
            return {claim: known, waitedMs: 0}
        }
        // It has never answered and its last request failed: an unknown claim decides nothing,
        // after an empty batch too, so the boundary does not wait for another failure. Ask in the
        // background once the recorded failure has expired; a later boundary reads the answer.
        if (known == null && claims.lastFailed(active, this.kind)) {
            claims.refresh(active, this.kind)
            return {claim: undefined, waitedMs: 0}
        }
        // The stream has read the source to within `maxLagBlocks` of its last answer (or it never
        // answered): its current claim decides whether it is parked at its own head, and the
        // boundary waits for it. Cached like the others'; a failed request is not held against its
        // health (see `ClaimRole`): its stream is its liveness signal.
        let asked = this.pool.policy.clock()
        let claim = await this.alive(claims.get(active, this.kind, 'active', 'cached'))
        // Claims expire independently: a freshly polled standby claim compared with an older cached
        // active claim can show a deficit that is only the age difference. Before failing the source
        // over on a cached claim, read it coeval with the reference (one requested since is reused).
        if (judgeLag({...input, activeClaim: claim}) === 'behind') {
            claim = await this.alive(claims.get(active, this.kind, 'active', ref.askedAt))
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
            this.lagExceededSince = undefined
            return false
        }
        if (this.kind === 'finalized' && this.pool.policy.finalizedLagGraceMs > 0) {
            let now = this.pool.policy.clock()
            this.lagExceededSince ??= now
            if (now - this.lagExceededSince < this.pool.policy.finalizedLagGraceMs) return false
        }
        this.lagExceededSince = undefined
        this.gauges.update({chainStalled: false})
        return true
    }

    /**
     * The pace check at this boundary (see {@link PaceMonitor}): the cause to fail the active source
     * over with, if it is too slow.
     */
    private async starvedBySource(
        active: number,
        deliveryLag: number | undefined,
        maxLag: number,
        waitedMs: number,
        consumerMs: number,
    ): Promise<SourceErrorInfo | undefined> {
        let check = this.#pace.observe(deliveryLag, maxLag, waitedMs, consumerMs)
        if (check == null) return undefined
        let lag = await this.alive(this.exactDeliveryLag(active))
        let window = this.#pace.settle(lag, check, this.frontier, maxLag)
        // Released: the reclaim backoffs a judgement writes are shared, see `alive`.
        if (window == null || this.released) return undefined
        return this.#pace.judge(active, window, this.frontier, lag!, maxLag)
    }

    /**
     * `iterator.next()` with the source-pending staleness clock. While the request is
     * outstanding (and only then — never while parked at `yield`), a ticker checks how long it
     * has been pending; past `maxStalenessMs` it fails the source over **iff** a fresher source
     * is ahead. If every source sits at the same stale head, it is a global chain stall: there is
     * nothing fresher to switch to, so hold the active source and flag `chainStalled` rather than
     * churn pointlessly through sources that are all equally stuck.
     *
     * The hold is not passive: each time staleness re-trips, `othersBestClaim` re-polls the other
     * sources — which doubles as their liveness/capability probe — so the supervisor keeps watching
     * for recovery. It leaves the hold the moment any of: the active source delivers the next batch
     * (chain resumed where we are), the active source errors (ordinary failover), or another source
     * claims blocks past the served frontier (⇒ `STALE`, fail over to it).
     */
    private async nextWithStaleness(
        iterator: AsyncIterator<BlockBatch<B>>,
        active: number,
    ): Promise<IteratorResult<BlockBatch<B>> | typeof STALE> {
        if (this.pool.policy.maxStalenessMs == null) {
            this.gauges.update({staleness: 0})
            return iterator.next()
        }

        let start = this.pool.policy.clock()
        let nextP = iterator.next()
        nextP.catch(() => {}) // a later abandon must not surface as an unhandled rejection
        let settled = nextP.then(
            (v) => ({type: 'next' as const, v}),
            (e) => ({type: 'error' as const, e}),
        )

        while (true) {
            let tick = delay(this.pool.policy.freshnessTickMs)
            let r: Awaited<typeof settled> | {type: 'tick'}
            try {
                r = await this.alive(Promise.race([settled, tick.promise.then(() => ({type: 'tick' as const}))]))
            } finally {
                tick.cancel()
            }

            if (r.type === 'next') {
                this.gauges.update({staleness: 0})
                this.gauges.update({chainStalled: false}) // progress resumed — clear any prior global-stall flag
                return r.v
            }
            if (r.type === 'error') {
                this.gauges.update({staleness: 0})
                this.gauges.update({chainStalled: false}) // moving off this source — the stall flag must not persist
                throw r.e
            }

            let elapsed = this.pool.policy.clock() - start
            this.gauges.update({staleness: elapsed})
            if (elapsed > this.pool.policy.maxStalenessMs) {
                // Re-polling the other sources both decides failover and (re)probes their
                // liveness/capability, so a held source keeps noticing when the chain comes back.
                let others = await this.alive(this.othersBestClaim(active))
                // Claimed vs served, on purpose: the active source has served nothing for
                // `maxStalenessMs`, so what it claims says nothing about whether it is stuck; what
                // matters is that another source claims blocks the stream does not have yet.
                if (others != null && others > this.frontier) {
                    this.gauges.update({chainStalled: false})
                    return STALE
                }
                // Global stall: every source is equally stuck, so there is nowhere fresher to go.
                // Hold the active source (re-arm and keep waiting + probing) rather than churn.
                this.gauges.update({chainStalled: true})
                start = this.pool.policy.clock()
            }
        }
    }
}
