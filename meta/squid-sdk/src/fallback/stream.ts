import type {Logger} from '@subsquid/logger'
import {
    type BlockBatch,
    type BlockRef,
    type BlockStream,
    type StreamRequest,
    isForkException,
} from '@subsquid/util-internal-data-source'

import {EndSignal, delay, safeReturn} from './async'
import type {Claims, Freshness, HeightKind} from './claims'
import {type SourceErrorInfo, classifyError, freshnessFailure} from './diagnostics'
import type {PaceReport, SourceSlot} from './fallback'
import {type LagVerdict, judgeLag, needsActiveClaim} from './lag'
import {type PaceAssessment, type PaceVerdict, describePace} from './pace'
import type {ResolvedPolicy} from './policy'
import {afterTooSlow} from './reclaim'
import {type Selector, Sweep} from './selector'
import {eligibleOthers, keptAway} from './slots'
import {StarvationWindow} from './starvation'

/** Returned by the staleness-aware fetch when the active source must be failed over. */
const STALE = Symbol('stale')

/**
 * Thrown by `FallbackStream.alive` once the stream has been released: it unwinds whatever the
 * stream was doing, up to `run()`, which returns.
 */
const RELEASED = Symbol('released')

/** What a batch boundary reads of the other sources' claims, see `FallbackStream.readReference`. */
interface Reference {
    /** The other eligible sources' best claim, if any is known. */
    others: number | undefined
    /** The stream's delivery lag against it: `others` minus the frontier, if `others` is known. */
    deliveryLag: number | undefined
    /** When it was read: a later read coeval with it uses this as its `since`. */
    askedAt: number
}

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

/** What source selection needs of the stream it selects for, see `StreamHost.selectActive`. */
export interface SelectingStream {
    readonly released: boolean
    /** `promise`, or earlier, once the stream is released. */
    untilReleased(promise: Promise<unknown>): Promise<unknown>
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
    /**
     * The sources to drive in turn, see `FallbackDataSource.selectActive`; it stops once `stream`
     * has been released, also in the middle of an all-down wait.
     */
    selectActive(sweep: Sweep, stream?: SelectingStream): AsyncGenerator<number>
    /** Source `i` becomes the active one. */
    activate(i: number): void
    /** Fail source `i` over for `cause` and end its part in the failover sweep. */
    condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void
    /** Give source `i` its capability probe if it still needs one, aimed near `frontier`. */
    maybeProbeCapability(i: number, kind: HeightKind, frontier: number): void
}

/**
 * One stream of a `FallbackDataSource`: drives the active source, judges each batch boundary
 * (lag, starvation, switch-up), and fails over to the next source from its own served frontier.
 * A new one for every `getStream()` / `getFinalizedStream()`, so a reused fallback never carries
 * one stream's position or lag episode into the next.
 */
export class FallbackStream<B> implements SelectingStream {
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
    /** Open while the stream stays more than `maxLagBlocks` behind, see {@link StarvationWindow}. */
    starvation?: StarvationWindow
    /** A starvation window on this stream found the active source fast enough: it showed its pace. */
    paceShown = false
    /**
     * Its consumer called `return()`. It may still be waiting inside a source's `next()`, which a
     * `return()` cannot interrupt; when that wait ends it stops, without touching anything shared
     * with the next stream (health, gauges, the active source), see {@link release}.
     */
    released = false

    constructor(
        private host: StreamHost<B>,
        private req: StreamRequest,
        kind: HeightKind,
    ) {
        this.kind = kind
        this.frontier = req.from - 1
        this.frontierHash = req.parentHash
    }

    /**
     * The consumer is done with this stream (`return()`). Called by the supervisor, which has
     * already let a new stream start; this one stops at its next step.
     */
    release(): void {
        this.released = true
        this.#releaseSignal.end(RELEASED)
        // Close the source's stream now, without waiting: a `return()` on this stream's generator
        // queues behind a `next()` stalled inside that source, and a source that is itself a
        // fallback stays taken until its stream is ended.
        if (this.#source != null) safeReturn(this.#source)
    }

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
     * too: the gauge setters, the supervisor calls ({@link condemn}, {@link probe}) and the
     * per-source records (health and served height in `run()`, probation in
     * {@link pickSwitchUpTarget}, reclaim backoff in {@link judgeWindow}).
     */
    private async alive<T>(promise: Promise<T>): Promise<T> {
        let r = await this.#releaseSignal.race(promise)
        // Released also when `promise` won the race but the release came before this resumed.
        if (r === RELEASED || this.released) throw RELEASED
        return r as T
    }

    /** Fail source `i` over, unless this stream has been released (see {@link alive}). */
    private condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        if (!this.released) this.host.condemn(i, cause, sweep)
    }

    /** Give source `i` its capability probe, unless this stream has been released. */
    private probe(i: number): void {
        if (!this.released) this.host.maybeProbeCapability(i, this.kind, this.frontier)
    }

    untilReleased(promise: Promise<unknown>): Promise<unknown> {
        return this.#releaseSignal.race(promise)
    }

    /** The stream of the source being driven, while it is. */
    #source: AsyncIterator<BlockBatch<B>> | undefined
    /**
     * Per switch-up candidate, the last fresh re-check of its claim (see
     * {@link recheckSwitchUpCandidates}): when it was made and whether the candidate could continue
     * the stream then. It stands for `headTtlMs`.
     */
    #rechecks = new Map<number, {at: number; ok: boolean}>()

    /**
     * A head request made through the fallback took `ms`. Counted only while the consumer holds a
     * batch: that is the time the pace check would otherwise charge to the consumer.
     */
    onHeadWait(ms: number): void {
        if (this.awaitingSince == null && !this.released) this.headWaitMs += ms
    }

    async *run(): BlockStream<B> {
        let host = this.host
        let sweep = new Sweep()
        for await (let active of host.selectActive(sweep, this)) {
            if (this.released) return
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
                let iterator = (this.kind === 'finalized' ? src.getFinalizedStream(streamReq) : src.getStream(streamReq))[
                    Symbol.asyncIterator
                ]()
                this.#source = iterator
                try {
                    while (true) {
                        let asked = host.policy.clock()
                        this.awaitingSince = asked
                        let next = await this.alive(this.nextWithStaleness(iterator, active))
                        this.awaitingSince = undefined
                        // Released between the wait and here: the batch, and the source's health, are
                        // nobody's business now (see `alive`).
                        if (this.released) return
                        // Time the stream waited on the source for this batch; time at `yield`
                        // below is the consumer's and is not counted.
                        let waitedMs = host.policy.clock() - asked
                        if (next === STALE) {
                            // Source stopped delivering while a fresher source is ahead.
                            let detail = 'no batch progress while a fresher source was ahead'
                            this.condemn(active, freshnessFailure('stream', 'stale', detail), sweep)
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
                        slot.refusals.onDelivered()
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
                        this.headWaitMs = 0
                        yield batch
                        // Time the consumer held the batch, as opposed to `waitedMs` above, less the
                        // time it spent waiting for a head from the sources, which is theirs.
                        let headWaitMs = Math.min(this.headWaitMs, host.policy.clock() - handedOver)
                        let consumerMs = host.policy.clock() - handedOver - headWaitMs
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
        let maxLag = this.host.policy.maxLagBlocks
        if (maxLag == null) {
            // Both the lag trigger and starvation need `maxLagBlocks`.
            this.starvation = undefined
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
        if (this.host.policy.preferPrimary === 'eager') {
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
        let heights = await this.alive(this.pollStandbys(eligibleOthers(this.host.slots, active), freshness))
        let known = heights.filter((h): h is number => h != null)
        return known.length ? Math.max(...known) : undefined
    }

    /**
     * The boundary's reference: the other sources' best claim (cached) and the stream's delivery
     * lag against it (`undefined` without a reference), with the instant it was read, for a later
     * read that has to be coeval with it. The lag gauges follow it.
     */
    private async readReference(active: number): Promise<Reference> {
        let askedAt = this.host.policy.clock()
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
        return this.publishReference(await this.alive(this.othersBestClaim(active, this.host.policy.clock())))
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
        if (this.released) return deliveryLag // the gauges are the next stream's, see `alive`
        this.host.gauges.chainHead = others == null ? this.frontier : Math.max(others, this.frontier)
        this.host.gauges.lag = deliveryLag == null ? 0 : Math.max(0, deliveryLag)
        return deliveryLag
    }

    /** The one place the pace gauge is written: the last judged window while the stream is behind. */
    private publishPace(report: PaceReport | undefined): void {
        if (this.released) return // the gauges are the next stream's, see `alive`
        this.host.gauges.pace = report
    }

    /** The one place the staleness gauge is written. */
    private publishStaleness(elapsedMs: number): void {
        if (this.released) return // the gauges are the next stream's, see `alive`
        this.host.gauges.staleness = elapsedMs
    }

    /**
     * The one place the stall flag is written: every source is stuck at the same head, so there
     * is no fresher one to go to. Cleared on progress and on every failover.
     */
    private publishStall(stalled: boolean): void {
        if (this.released) return // the gauges are the next stream's, see `alive`
        this.host.gauges.chainStalled = stalled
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
            Promise.all(which.map((i) => this.host.claims.get(i, this.kind, 'standby', freshness))),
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
        let higher = eligibleOthers(this.host.slots, active).filter((i) => i < active)
        if (higher.length > 0) await this.alive(this.pollStandbys(higher, 'cached'))
    }

    /**
     * The most-preferred `healthy` source above `active` that can continue the stream, and has
     * been seen able to for `switchUpProbationMs` without a break.
     *
     * Claimed vs served, on purpose: the question is whether the candidate can serve the block
     * after the served frontier, so its claim is compared with the frontier, not with the active
     * source's claim. A candidate claiming more than `maxLagBlocks` below the frontier would park
     * the stream on a source with nothing to deliver (e.g. a Portal dataset that does not follow
     * the chain head); within that distance the lag trigger would leave it alone too, so a real-time
     * source that trails by a block or two is still reclaimed.
     *
     * The claim is the candidate's last *answer*, however old (`Claims.known`), not the outcome of
     * its last request: a head poll that failed or timed out says nothing about how far the source
     * got, and taking it as "unknown" let a source parked far below the frontier be reclaimed. A
     * source that never answered is not blocked by its claim.
     */
    private pickSwitchUpTarget(active: number): number | undefined {
        if (this.released) return undefined // the probations are shared, see `alive`
        let host = this.host
        let now = host.policy.clock()
        // Kept away: failed over for not delivering what it claims, so its claim says nothing new yet.
        let away = keptAway(host.slots, now)
        // First what this boundary saw of each candidate, then the choice, which only reads it.
        for (let i = 0; i < active; i++) {
            if (host.slots[i].health.state !== 'healthy' || away.has(i)) continue
            host.slots[i].probation.observe(this.canContinue(i), now)
        }
        let probationMs = host.policy.switchUpProbationMs
        return host.selector.switchUpTarget(active, away, (i) => {
            return this.canContinue(i) && host.slots[i].probation.served(now, probationMs)
        })
    }

    /**
     * Whether source `i` can continue the stream: its last answered claim is within `maxLagBlocks`
     * of the frontier, or it never answered (see {@link pickSwitchUpTarget}).
     */
    private canContinue(i: number): boolean {
        if (this.claimCanContinue(i)) return true
        let recheck = this.#rechecks.get(i)
        return recheck != null && recheck.ok && this.host.policy.clock() - recheck.at < this.host.policy.headTtlMs
    }

    /** Whether source `i`'s last answered claim alone says it can continue the stream. */
    private claimCanContinue(i: number): boolean {
        let claimed = this.host.claims.known(i, this.kind)
        return claimed == null || claimed + (this.host.policy.maxLagBlocks ?? 0) >= this.frontier
    }

    /**
     * Ask a switch-up candidate for its head afresh when its cached claim alone says it cannot
     * continue the stream, at most once per `headTtlMs` per candidate, and record the verdict for
     * {@link canContinue}.
     *
     * A cached claim is up to `headTtlMs` old, and on a chain that makes more than `maxLagBlocks`
     * blocks in that time (Base makes about 25 in the default 5 s) it reads further below the served
     * frontier than the source really is, so a source that keeps up would never qualify. The verdict
     * stands until the next re-check is due, so a candidate that qualified then is not taken for one
     * that fell back at every boundary in between: probation can run through. One that is really
     * behind (a dataset without real-time data) costs one head request per `headTtlMs`, as a cached
     * poll does.
     */
    private async recheckSwitchUpCandidates(active: number): Promise<void> {
        let host = this.host
        let now = host.policy.clock()
        let away = keptAway(host.slots, now)
        let due: number[] = []
        for (let i = 0; i < active; i++) {
            if (host.slots[i].health.state !== 'healthy' || away.has(i)) continue
            if (this.claimCanContinue(i)) continue
            let last = this.#rechecks.get(i)
            if (last != null && now - last.at < host.policy.headTtlMs) continue
            due.push(i)
        }
        if (due.length === 0) return
        // A claim requested at or after `now`: fresh, not the cached one.
        let heights = await this.alive(this.pollStandbys(due, now))
        let maxLag = host.policy.maxLagBlocks ?? 0
        due.forEach((i, k) => {
            let h = heights[k]
            this.#rechecks.set(i, {at: now, ok: h != null && h + maxLag >= this.frontier})
        })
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
        let claims = this.host.claims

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
        let last = claims.last(active, this.kind)
        if (known == null && last != null && last.height == null) {
            claims.refresh(active, this.kind)
            return {claim: undefined, waitedMs: 0}
        }
        // The stream has read the source to within `maxLagBlocks` of its last answer (or it never
        // answered): its current claim decides whether it is parked at its own head, and the
        // boundary waits for it. Cached like the others'; a failed request is not held against its
        // health (see `ClaimRole`): its stream is its liveness signal.
        let asked = this.host.policy.clock()
        let claim = await this.alive(claims.get(active, this.kind, 'active', 'cached'))
        // Claims expire independently: a freshly polled standby claim compared with an older cached
        // active claim can show a deficit that is only the age difference. Before failing the source
        // over on a cached claim, read it coeval with the reference (one requested since is reused).
        if (judgeLag({...input, activeClaim: claim}) === 'behind') {
            claim = await this.alive(claims.get(active, this.kind, 'active', ref.askedAt))
        }
        return {claim, waitedMs: this.host.policy.clock() - asked}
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
        this.publishStall(false)
        return true
    }

    /**
     * Whether the stream is being held back by the active source, judged without its claim. The
     * lag trigger trusts what a source claims, and a claim is unverified: a source can report the
     * tip while its stream returns nothing, or delivers slower than the chain grows. The staleness
     * clock does not see that either, because every batch, even an empty one, restarts it.
     *
     * Served heights and time only: while the stream stays more than `maxLagBlocks` behind the
     * other sources' best claim (the delivery lag of this boundary), the time it waits on the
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
     * - there is nothing better to go to, see `afterTooSlow` (`reclaim.ts`).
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
     * Two steps: {@link advanceWindow} keeps the window and says when it is due, {@link judgeWindow}
     * acts on the judgement. Returns the failure cause when the source is to be failed over; it is
     * then kept away from as `ReclaimBackoff` says.
     */
    private async starvedBySource(
        active: number,
        deliveryLag: number | undefined,
        maxLag: number,
        waitedMs: number,
        consumerMs: number,
    ): Promise<SourceErrorInfo | undefined> {
        let due = await this.alive(this.advanceWindow(active, deliveryLag, maxLag, waitedMs, consumerMs))
        if (due == null) return undefined
        return this.judgeWindow(active, due.window, due.lag, maxLag)
    }

    /**
     * The window's lifecycle: opens it when the stream falls more than `maxLag` behind, adds this
     * batch's time to it, closes it when the stream is back within `maxLag` or has lost the
     * reference. Returns the window and the exact lag when it is due for judgement.
     */
    private async advanceWindow(
        active: number,
        deliveryLag: number | undefined,
        maxLag: number,
        waitedMs: number,
        consumerMs: number,
    ): Promise<{window: StarvationWindow; lag: number} | undefined> {
        let maxWaitMs = this.host.policy.paceWindowMs
        if (maxWaitMs == null) {
            this.starvation = undefined
            return undefined
        }
        // Against cached claims the lag can only be understated (an older claim is a lower one), so
        // "behind" needs no confirmation, while "caught up" does.
        let behind = deliveryLag != null && deliveryLag > maxLag
        let w = this.starvation
        if (w == null && !behind) return undefined
        w?.add(waitedMs, consumerMs)
        let due = w?.due(maxWaitMs) ?? false
        if (w != null && behind && !due) return undefined
        // A window opens, is judged, or looks caught up: each needs the exact lag.
        let lag = await this.alive(this.exactDeliveryLag(active))
        if (lag == null || lag <= maxLag) {
            this.starvation = undefined
            this.publishPace(undefined)
            return undefined
        }
        if (w == null) {
            this.openWindow(lag, 0)
            return undefined
        }
        if (!due) return undefined // only the cached claim said it had caught up
        return {window: w, lag}
    }

    /** The next window of the same spell, from now; the wait for this batch is not counted in it. */
    private openWindow(lag: number, slowMs: number): void {
        let now = this.host.policy.clock()
        this.starvation = new StarvationWindow(now, this.frontier, this.frontier + lag, slowMs)
    }

    /** Act on a due window's judgement: keep the source (and open the next window) or fail it over. */
    private judgeWindow(active: number, w: StarvationWindow, lag: number, maxLag: number): SourceErrorInfo | undefined {
        if (this.released) return undefined // the reclaim backoffs are shared, see `alive`
        let now = this.host.policy.clock()
        let slot = this.host.slots[active]
        let j = w.judge(now, this.frontier, this.frontier + lag, {
            headroom: this.host.policy.consumerHeadroom,
            slowdownGraceMs: this.host.policy.slowdownGraceMs,
            paceShown: this.paceShown,
        })
        if (j.outcome === 'passed') {
            this.paceShown = true
            this.openWindow(lag, 0)
            this.reportPace(active, j.pace, j.pace.consumerTooSlow ? 'consumer_too_slow' : 'keeping_up')
            return undefined
        }
        slot.reclaim.foundSlow(w.since, now)
        if (j.outcome === 'slowdown') {
            this.openWindow(lag, j.slowMs)
            this.reportPace(active, j.pace, 'slowdown_allowed')
            return undefined
        }
        let others = eligibleOthers(this.host.slots, active).map((index) => ({index, backoff: this.host.slots[index].reclaim}))
        let next = afterTooSlow(others, j.supplyRate, now)
        if (next.kind === 'no_better_source') {
            this.openWindow(lag, j.slowMs)
            this.reportPace(active, j.pace, 'no_better_source')
            return undefined
        }
        if (next.kind === 'back_to') this.host.slots[next.index].reclaim.release(now)

        this.starvation = undefined
        this.publishStall(false)
        this.reportPace(active, j.pace, 'failed_over')
        let keptAwayMs = slot.reclaim.fail(j.supplyRate, now)
        let detail = [
            `stayed more than ${maxLag} blocks behind the chain head, and over`,
            `${this.host.policy.paceWindowMs}ms of waiting on it ${describePace(j.pace)}`,
        ]
        if (keptAwayMs > 0) detail.push(`(not preferred again for ${keptAwayMs}ms)`)
        return freshnessFailure('stream', j.pace.shortfall!, detail.join(' '))
    }

    /**
     * Record a judged window in the `pace` gauge (`FallbackDataSource.metrics`) and log it. A
     * source that keeps up is logged at debug level; one that is failed over is logged by the
     * supervisor when it marks the source unhealthy.
     */
    private reportPace(active: number, pace: PaceAssessment, verdict: PaceVerdict): void {
        this.publishPace({verdict, shortfall: pace.shortfall, rates: pace.rates})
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
            this.publishStaleness(0)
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
            let r: Awaited<typeof settled> | {type: 'tick'}
            try {
                r = await this.alive(Promise.race([settled, tick.promise.then(() => ({type: 'tick' as const}))]))
            } finally {
                tick.cancel()
            }

            if (r.type === 'next') {
                this.publishStaleness(0)
                this.publishStall(false) // progress resumed — clear any prior global-stall flag
                return r.v
            }
            if (r.type === 'error') {
                this.publishStaleness(0)
                this.publishStall(false) // moving off this source — the stall flag must not persist
                throw r.e
            }

            let elapsed = this.host.policy.clock() - start
            this.publishStaleness(elapsed)
            if (elapsed > this.host.policy.maxStalenessMs) {
                // Re-polling the other sources both decides failover and (re)probes their
                // liveness/capability, so a held source keeps noticing when the chain comes back.
                let others = await this.alive(this.othersBestClaim(active))
                // Claimed vs served, on purpose: the active source has served nothing for
                // `maxStalenessMs`, so what it claims says nothing about whether it is stuck; what
                // matters is that another source claims blocks the stream does not have yet.
                if (others != null && others > this.frontier) {
                    this.publishStall(false)
                    return STALE
                }
                // Global stall: every source is equally stuck, so there is nowhere fresher to go.
                // Hold the active source (re-arm and keep waiting + probing) rather than churn.
                this.publishStall(true)
                start = this.host.policy.clock()
            }
        }
    }
}
