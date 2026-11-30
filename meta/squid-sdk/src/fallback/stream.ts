import type {Logger} from '@subsquid/logger'
import {
    type BlockBatch,
    type BlockRef,
    type BlockStream,
    type StreamRequest,
    isForkException,
} from '@subsquid/util-internal-data-source'

import {delay, safeReturn} from './async'
import type {Claims, Freshness, HeightKind} from './claims'
import {type SourceErrorInfo, classifyError, freshnessFailure} from './diagnostics'
import type {PaceReport, SourceSlot} from './fallback'
import {type LagVerdict, judgeLag, needsActiveClaim} from './lag'
import {type PaceAssessment, type PaceVerdict, describePace} from './pace'
import type {ResolvedPolicy} from './policy'
import {afterTooSlow} from './reclaim'
import {type Selector, Sweep} from './selector'
import {StarvationWindow} from './starvation'

/** Returned by the staleness-aware fetch when the active source must be failed over. */
const STALE = Symbol('stale')

/** The fallback-wide gauges the stream being read keeps up to date, see `FallbackMetrics`. */
export interface StreamGauges {
    /** Delivery lag: the best height another source claims, minus the served frontier. */
    lag: number
    /** How long the active source has had a batch request outstanding (ms). */
    staleness: number
    /** Best known chain height: the larger of the other sources' best claim and the frontier. */
    chainHead: number | undefined
    /** Every source is stuck at the same head (no fresher alternative to switch to). */
    chainStalled: boolean
    /** The last judged starvation window, while the stream is behind. */
    pace: PaceReport | undefined
}

/** What a stream needs from the supervisor that owns it. */
export interface StreamHost<B> {
    readonly policy: ResolvedPolicy
    readonly slots: readonly SourceSlot<B>[]
    readonly claims: Claims
    readonly selector: Selector
    readonly gauges: StreamGauges
    readonly logger: Logger
    getBlockRef(block: B): BlockRef
    /** The sources to drive in turn, see `FallbackDataSource.selectActive`. */
    selectActive(sweep: Sweep): AsyncGenerator<number>
    /** Source `i` becomes the active one. */
    activate(i: number): void
    /** Fail source `i` over for `cause` and end its part in the failover sweep. */
    condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void
    /** The sources other than `active` that are not `unhealthy`. */
    eligibleOthers(active: number): number[]
    /** The sources switch-up and selection currently stay away from. */
    keptAway(): Set<number>
    /** Give source `i` its capability probe if it still needs one, aimed near `frontier`. */
    maybeProbeCapability(i: number, kind: HeightKind, frontier: number): void
}

/**
 * One stream of a `FallbackDataSource`: drives the active source, judges each batch boundary
 * (lag, starvation, switch-up), and fails over to the next source from its own served frontier.
 * A new one for every `getStream()` / `getFinalizedStream()`, so a reused fallback never carries
 * one stream's position or lag episode into the next.
 */
export class FallbackStream<B> {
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
    /** On a finalized stream: when the source lag was first seen above `maxLagBlocks`. */
    lagExceededSince?: number
    /**
     * Delivery lag at the last batch boundary: the other sources' best claim minus the frontier.
     * `undefined` when there is no reference (or the lag trigger is disabled).
     */
    deliveryLag?: number
    /** Open while the stream stays more than `maxLagBlocks` behind, see {@link StarvationWindow}. */
    starvation?: StarvationWindow
    /** A starvation window on this stream found the active source fast enough: it showed its pace. */
    paceShown = false

    constructor(
        private host: StreamHost<B>,
        private req: StreamRequest,
        private finalized: boolean,
    ) {
        this.kind = finalized ? 'finalized' : 'latest'
        this.frontier = req.from - 1
        this.frontierHash = req.parentHash
    }

    async *run(): BlockStream<B> {
        let host = this.host
        let sweep = new Sweep()
        for await (let active of host.selectActive(sweep)) {
            host.activate(active)
            this.delivered = false // nothing from this source yet
            this.awaitingSince = undefined
            this.lagExceededSince = undefined // a switch ends the lag episode
            this.starvation = undefined
            this.paceShown = false // shown by the source it was shown on

            let streamReq: StreamRequest = {from: this.frontier + 1, to: this.req.to, parentHash: this.frontierHash}
            let slot = host.slots[active]
            let src = slot.ranked.source

            try {
                let iterator = (this.finalized ? src.getFinalizedStream(streamReq) : src.getStream(streamReq))[
                    Symbol.asyncIterator
                ]()
                try {
                    while (true) {
                        let asked = host.policy.clock()
                        this.awaitingSince = asked
                        let next = await this.nextWithStaleness(iterator, active)
                        this.awaitingSince = undefined
                        // Time the stream waited on the source for this batch; time at `yield`
                        // below is the consumer's and is not counted.
                        let waitedMs = host.policy.clock() - asked
                        if (next === STALE) {
                            // Source stopped delivering while a fresher source is ahead.
                            let detail = 'no batch progress while a fresher source was ahead'
                            host.condemn(active, freshnessFailure('stream', 'stale', detail), sweep)
                            break
                        }
                        if (next.done) return // bounded stream finished
                        let batch = next.value

                        // A delivered batch proves both liveness *and* capability: the active source
                        // just served exactly the configured query (an incapable source throws rather
                        // than yields). Confirm capability here — the standby capability probe never
                        // runs for the active source, so without this a cold-start primary would serve
                        // forever yet never leave `unknown` for `healthy`.
                        slot.health.onBatch()
                        this.delivered = true
                        slot.health.onCapability(true)
                        sweep.end() // a delivered batch ends the failover sweep
                        let lastRef = batch.blocks.length
                            ? host.getBlockRef(batch.blocks[batch.blocks.length - 1])
                            : undefined
                        // Served as soon as it is delivered, whatever the consumer does with it.
                        if (lastRef) {
                            slot.served = lastRef.number
                            this.deliveredHead = lastRef
                        }
                        let handedOver = host.policy.clock()
                        yield batch
                        // Time the consumer held the batch, as opposed to `waitedMs` above.
                        let consumerMs = host.policy.clock() - handedOver

                        // The resume frontier moves once the consumer asks for more (it took the batch).
                        if (lastRef) {
                            this.frontier = lastRef.number
                            this.frontierHash = lastRef.hash
                        }

                        let verdict = await this.judgeBoundary(active, batch, waitedMs, consumerMs)
                        if (verdict?.kind === 'fail') {
                            host.condemn(active, verdict.cause, sweep)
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
                }
            } catch (e) {
                if (isForkException(e)) throw e // propagate; do NOT switch
                host.condemn(active, classifyError('stream', e), sweep)
                // re-select and resume from the served frontier on the next iteration
            }
        }
    }

    /**
     * Everything decided at a batch boundary, in this order: the lag trigger, then starvation, then
     * eager switch-up. Returns the first verdict that ends the stream on this source, or nothing.
     */
    private async judgeBoundary(
        active: number,
        batch: BlockBatch<B>,
        waitedMs: number,
        consumerMs: number,
    ): Promise<{kind: 'fail'; cause: SourceErrorInfo} | {kind: 'switch_up'; to: number} | undefined> {
        let lag = await this.laggingTooFar(active, batch.blocks.length === 0)
        if (lag.fail) {
            let detail = `fell behind the chain head by more than ${this.host.policy.maxLagBlocks} blocks`
            return {kind: 'fail', cause: freshnessFailure('stream', 'lag', detail)}
        }

        // The source may claim the tip and still not deliver it. Reads the lag `laggingTooFar` left.
        // The boundary's own wait for the active source's head is time spent on that source: the
        // stream reads nothing meanwhile, so the pace check has to see it.
        let starved = await this.starvedBySource(active, waitedMs + lag.activeHeadMs, consumerMs)
        if (starved != null) return {kind: 'fail', cause: starved}

        // Eager switch-up: reclaim a recovered higher-preference source at the batch boundary
        // (never mid-batch). Probe those candidates first so their liveness/capability can recover
        // them to `healthy` even when the freshness head-polls are disabled — switch-up must not
        // depend on that machinery.
        if (this.host.policy.preferPrimary === 'eager') {
            await this.probeHigherPreference(active)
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
        let heights = await this.pollStandbys(this.host.eligibleOthers(active), freshness)
        let known = heights.filter((h): h is number => h != null)
        return known.length ? Math.max(...known) : undefined
    }

    /**
     * The stream's delivery lag right now, against claims requested now rather than cached ones.
     * Used where two lags are compared over time: claims of different ages would distort that by
     * what the chain produced in the meantime (up to `headTtlMs`, plus the time the boundary's own
     * requests took; a whole finality step on a finalized stream).
     */
    private async exactDeliveryLag(active: number): Promise<number | undefined> {
        let others = await this.othersBestClaim(active, this.host.policy.clock())
        this.deliveryLag = others == null ? undefined : others - this.frontier
        // The gauges follow, as in `laggingTooFar`: they have to show the lag that is acted on.
        this.host.gauges.chainHead = others == null ? this.frontier : Math.max(others, this.frontier)
        this.host.gauges.lag = this.deliveryLag == null ? 0 : Math.max(0, this.deliveryLag)
        return this.deliveryLag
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
        let heights = await Promise.all(which.map((i) => this.host.claims.get(i, this.kind, 'standby', freshness)))
        which.forEach((i, k) => {
            if (heights[k] != null) this.host.maybeProbeCapability(i, this.kind, this.frontier)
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
        let higher = this.host.eligibleOthers(active).filter((i) => i < active)
        if (higher.length > 0) await this.pollStandbys(higher, 'cached')
    }

    /**
     * The most-preferred `healthy` source above `active` that can continue the stream.
     *
     * Claimed vs served, on purpose: the question is whether the candidate can serve the block
     * after the served frontier, so its claim is compared with the frontier, not with the active
     * source's claim. A candidate claiming more than `maxLagBlocks` below the frontier would park
     * the stream on a source with nothing to deliver (e.g. a Portal dataset that does not follow
     * the chain head); within that distance the lag trigger would leave it alone too, so a real-time
     * source that trails by a block or two is still reclaimed. An unknown claim does not block it.
     */
    private pickSwitchUpTarget(active: number): number | undefined {
        let tolerance = this.host.policy.maxLagBlocks ?? 0
        // Kept away: failed over for not delivering what it claims, so its claim says nothing new yet.
        return this.host.selector.switchUpTarget(active, this.host.keptAway(), (i) => {
            let claimed = this.host.claims.last(i, this.kind)?.height
            return claimed == null || claimed + tolerance >= this.frontier
        })
    }

    /**
     * Boundary-evaluated lag trigger: fetches what `judgeLag` needs (see `lag.ts`), sets the lag
     * gauges and the stream's delivery lag, and applies the finalized grace period. The active
     * source's claim is needed only when the stream is more than `maxLagBlocks` behind, and the
     * boundary waits for it only when the source's last answer leaves the stream no backlog (see
     * below). Returns whether to fail the source over, and how long the boundary waited for the
     * active source's head.
     */
    private async laggingTooFar(active: number, emptyBatch: boolean): Promise<{fail: boolean; activeHeadMs: number}> {
        this.deliveryLag = undefined
        let activeHeadMs = 0
        if (this.host.policy.maxLagBlocks == null) return {fail: false, activeHeadMs}
        let maxLag = this.host.policy.maxLagBlocks
        let frontier = this.frontier

        let askedAt = this.host.policy.clock()
        let others = await this.othersBestClaim(active)
        // Claimed vs served: a lower bound on the chain height — the frontier was served, so the
        // chain is at least that high whatever the other sources claim.
        this.host.gauges.chainHead = others != null ? Math.max(others, frontier) : frontier
        // Without an independent reference the lag is not computable: don't report a stale value.
        this.deliveryLag = others == null ? undefined : others - frontier
        this.host.gauges.lag = this.deliveryLag == null ? 0 : Math.max(0, this.deliveryLag)

        let input = {others, frontier, maxLag}
        let activeClaim: number | undefined
        if (needsActiveClaim(input)) {
            // Served vs claimed of the same source, against its last answer however old. A head
            // does not go back by more than a reorganisation, so a backlog by that answer is a
            // backlog now and the verdict is `ok`, with no comparison that would need a fresh claim.
            // That is the whole of a backfill, which must not wait for the source's head at every
            // boundary: the request queues behind the source's own batch requests and can take up to
            // `activeHeadTimeoutMs`. An empty batch is no different, except that it may mean the
            // source went back below its last answer (a dataset rolled back): then ask in the
            // background, and a later boundary judges by the new answer.
            let known = this.host.claims.known(active, this.kind)
            let last = this.host.claims.last(active, this.kind)
            if (known != null && known - frontier > maxLag) {
                activeClaim = known
                if (emptyBatch) this.host.claims.refresh(active, this.kind)
            } else if (known == null && last != null && last.height == null) {
                // It has never answered and its last request failed: an unknown claim decides
                // nothing, after an empty batch too, so the boundary does not wait for another
                // failure. Ask in the background once the recorded failure has expired; a later
                // boundary reads the answer.
                this.host.claims.refresh(active, this.kind)
            } else {
                // The stream has read the source to within `maxLagBlocks` of its last answer (or it
                // never answered): its current claim decides whether it is parked at its own head,
                // and the boundary waits for it.
                let headAsked = this.host.policy.clock()
                // The active source's own claim, cached like the others'. A failed request is not
                // held against its health (see `ClaimRole`): its stream is its liveness signal.
                activeClaim = await this.host.claims.get(active, this.kind, 'active', 'cached')
                // Claims expire independently: a freshly polled standby claim compared with an
                // older cached active claim can show a deficit that is only the age difference.
                // Before failing the source over on a cached claim, read it with this boundary's
                // bound (one requested at it is reused).
                if (judgeLag({...input, activeClaim}) === 'behind') {
                    activeClaim = await this.host.claims.get(active, this.kind, 'active', askedAt)
                }
                activeHeadMs = this.host.policy.clock() - headAsked
            }
        }
        return {fail: this.lagGrace(judgeLag({...input, activeClaim})), activeHeadMs}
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
        if (this.kind === 'finalized' && this.host.policy.finalizedLagGraceMs > 0) {
            let now = this.host.policy.clock()
            this.lagExceededSince ??= now
            if (now - this.lagExceededSince < this.host.policy.finalizedLagGraceMs) return false
        }
        this.lagExceededSince = undefined
        this.host.gauges.chainStalled = false
        return true
    }

    /**
     * Whether the stream is being held back by the active source, judged without its claim. The
     * lag trigger trusts what a source claims, and a claim is unverified: a source can report the
     * tip while its stream returns nothing, or delivers slower than the chain grows. The staleness
     * clock does not see that either, because every batch, even an empty one, restarts it.
     *
     * Served heights and time only: while the stream stays more than `maxLagBlocks` behind the
     * other sources' best claim (the delivery lag of the last boundary), the time it waits on the
     * source and the time the consumer holds the batches are added up. Each time the waiting
     * exceeds `paceWindowMs`, the window is judged by `assessPace`: is the source fast
     * enough for the stream to keep up, given how fast the chain grows and how slow the consumer
     * is (up to `consumerHeadroom` times the chain)? Both references are claims polled at that
     * moment, not cached ones (see {@link exactDeliveryLag}); that costs one round of standby polls
     * when a window opens and one when it is judged.
     *
     * A source found too slow is failed over unless:
     * - it is a slowdown: it delivered blocks, an earlier window on this stream found it fast
     *   enough, and such windows in a row add up to no more than `slowdownGraceMs`. A stretch of
     *   heavy blocks makes a source slower than the chain for a while without anything being wrong
     *   with it. A stream following the tip has no earlier window, so a source that slows down
     *   there gets no allowance;
     * - there is nothing better to go to, see {@link afterTooSlow}.
     *
     * A consumer slower than the headroom never fails a source over that supplies the headroom; a
     * stream that starts behind (after a restart, say) on a source that cannot keep up is failed
     * over after the first window, since it has not shown its pace on this stream.
     *
     * Every judgement is logged and reported in `metrics().pace` with the rates it was made on. A
     * new window follows each one that does not fail the source. Getting back within
     * `maxLagBlocks`, losing the reference and switching sources all end the spell. Getting back is
     * confirmed against freshly polled claims too: against a cached claim a stream that keeps a
     * steady distance looks as if it caught up shortly before every new poll. Needs both
     * `maxLagBlocks` and `paceWindowMs`.
     *
     * Returns the failure cause when the source is to be failed over; it is then kept away from as
     * {@link ReclaimBackoff} says.
     */
    private async starvedBySource(
        active: number,
        waitedMs: number,
        consumerMs: number,
    ): Promise<SourceErrorInfo | undefined> {
        let maxLag = this.host.policy.maxLagBlocks
        let maxWaitMs = this.host.policy.paceWindowMs
        if (maxLag == null || maxWaitMs == null) {
            this.starvation = undefined
            return undefined
        }

        // Against cached claims the lag can only be understated (an older claim is a lower one), so
        // "behind" needs no confirmation, while "caught up" does.
        let behind = this.deliveryLag != null && this.deliveryLag > maxLag
        let w = this.starvation
        if (w == null && !behind) return undefined
        w?.add(waitedMs, consumerMs)
        let due = w?.due(maxWaitMs) ?? false
        if (w != null && behind && !due) return undefined
        // A window opens, is judged, or looks caught up: each needs the exact lag.
        let lag = await this.exactDeliveryLag(active)
        if (lag == null || lag <= maxLag) {
            this.starvation = undefined
            this.host.gauges.pace = undefined
            return undefined
        }
        if (w != null && !due) return undefined // only the cached claim said it had caught up

        // The next window of the same spell starts now; the wait for this batch is not counted in it.
        let now = this.host.policy.clock()
        let reference = this.frontier + lag
        let open = (slowMs: number) => {
            this.starvation = new StarvationWindow(now, this.frontier, reference, slowMs)
        }
        if (w == null) {
            open(0)
            return undefined
        }

        let j = w.judge(now, this.frontier, reference, {
            headroom: this.host.policy.consumerHeadroom,
            slowdownGraceMs: this.host.policy.slowdownGraceMs,
            paceShown: this.paceShown ?? false,
        })
        if (j.outcome === 'passed') {
            this.paceShown = true
            open(0)
            this.reportPace(active, j.pace, j.pace.consumerTooSlow ? 'consumer_too_slow' : 'keeping_up')
            return undefined
        }
        this.host.slots[active].reclaim.foundSlow(w.since, now)
        if (j.outcome === 'slowdown') {
            open(j.slowMs)
            this.reportPace(active, j.pace, 'slowdown_allowed')
            return undefined
        }
        let others = this.host.eligibleOthers(active).map((index) => ({index, backoff: this.host.slots[index].reclaim}))
        let next = afterTooSlow(others, j.supplyRate, now)
        if (next.kind === 'no_better_source') {
            open(j.slowMs)
            this.reportPace(active, j.pace, 'no_better_source')
            return undefined
        }
        if (next.kind === 'back_to') this.host.slots[next.index].reclaim.release(now)

        this.starvation = undefined
        this.host.gauges.chainStalled = false
        this.reportPace(active, j.pace, 'failed_over')
        let keptAwayMs = this.host.slots[active].reclaim.fail(j.supplyRate, now)
        let detail = [
            `stayed more than ${maxLag} blocks behind the chain head, and over`,
            `${maxWaitMs}ms of waiting on it ${describePace(j.pace)}`,
        ]
        if (keptAwayMs > 0) detail.push(`(not preferred again for ${keptAwayMs}ms)`)
        return freshnessFailure('stream', j.pace.shortfall!, detail.join(' '))
    }

    /**
     * Record a judged window for {@link metrics} and log it. A source that keeps up is logged at
     * debug level; one that is failed over is logged by {@link failSource}.
     */
    private reportPace(active: number, pace: PaceAssessment, verdict: PaceVerdict): void {
        this.host.gauges.pace = {verdict, shortfall: pace.shortfall, rates: pace.rates}
        let name = this.host.slots[active].ranked.name
        let fields = {source: name, verdict, shortfall: pace.shortfall, rates: pace.rates}
        let what = describePace(pace)
        switch (verdict) {
            case 'keeping_up':
                this.host.logger.debug(fields, `fallback source "${name}": ${what}`)
                break
            case 'consumer_too_slow':
                this.host.logger.warn(fields, `fallback source "${name}" kept: ${what}`)
                break
            case 'slowdown_allowed':
                this.host.logger.info(fields, `fallback source "${name}" kept within slowdownGraceMs: ${what}`)
                break
            case 'no_better_source':
                this.host.logger.warn(fields, `fallback source "${name}" kept, every other source was slower: ${what}`)
                break
        }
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
        if (this.host.policy.maxStalenessMs == null) {
            this.host.gauges.staleness = 0
            return iterator.next()
        }

        let start = this.host.policy.clock()
        let nextP = iterator.next()
        nextP.catch(() => {}) // a later abandon must not surface as an unhandled rejection
        let settled = nextP.then(
            (v) => ({type: 'next' as const, v}),
            (e) => ({type: 'error' as const, e}),
        )

        while (true) {
            let tick = delay(this.host.policy.freshnessTickMs)
            let r = await Promise.race([settled, tick.promise.then(() => ({type: 'tick' as const}))])
            tick.cancel()

            if (r.type === 'next') {
                this.host.gauges.staleness = 0
                this.host.gauges.chainStalled = false // progress resumed — clear any prior global-stall flag
                return r.v
            }
            if (r.type === 'error') {
                this.host.gauges.staleness = 0
                this.host.gauges.chainStalled = false // moving off this source — the stall flag must not persist
                throw r.e
            }

            let elapsed = this.host.policy.clock() - start
            this.host.gauges.staleness = elapsed
            if (elapsed > this.host.policy.maxStalenessMs) {
                // Re-polling the other sources both decides failover and (re)probes their
                // liveness/capability, so a held source keeps noticing when the chain comes back.
                let others = await this.othersBestClaim(active)
                // Claimed vs served, on purpose: the active source has served nothing for
                // `maxStalenessMs`, so what it claims says nothing about whether it is stuck; what
                // matters is that another source claims blocks the stream does not have yet.
                if (others != null && others > this.frontier) {
                    this.host.gauges.chainStalled = false
                    return STALE
                }
                // Global stall: every source is equally stuck, so there is nowhere fresher to go.
                // Hold the active source (re-arm and keep waiting + probing) rather than churn.
                this.host.gauges.chainStalled = true
                start = this.host.policy.clock()
            }
        }
    }
}
