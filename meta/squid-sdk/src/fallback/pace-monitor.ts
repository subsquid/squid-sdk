import {type SourceErrorInfo, freshnessFailure} from './diagnostics'
import type {StreamGauges} from './gauges'
import type {PoolLease} from './lease'
import {type PaceAssessment, type PaceReport, type TooSlowPace, describePace} from './pace'
import type {SourcePool} from './pool'
import {afterTooSlow} from './reclaim'
import {eligibleOthers} from './selection'
import {StarvationWindow} from './starvation'
import type {PoolWrites} from './writes'

/** A batch boundary, as the pace check sees it, see {@link PaceMonitor.boundary}. */
export interface PaceBoundary {
    /** The source being driven. */
    active: number
    /** The stream's served frontier. */
    frontier: number
    /** The stream's delivery lag against the other sources' cached claims, if they claim anything. */
    deliveryLag: number | undefined
    maxLag: number
    /** How long the stream waited on the source for the batch. */
    waitedMs: number
    /** How long the consumer held it. */
    consumerMs: number
    /** The delivery lag against claims requested now, not cached ones (`FallbackStream.exactDeliveryLag`). */
    exactLag(): Promise<number | undefined>
}

/**
 * The active source is too slow and is failed over, see {@link PaceMonitor.boundary}: the judgement
 * {@link PaceMonitor.failOver} acts on when the boundary commits.
 */
export interface TooSlow {
    /** How fast it supplied blocks (per millisecond waited). */
    supplyRate: number
    /** When it was judged. */
    now: number
    pace: TooSlowPace
    maxLag: number
}

/**
 * The pace check for one stream: whether the stream is being held back by the active source, judged
 * without its claim. The lag trigger trusts what a source claims, and a claim is unverified: a
 * source can report the tip while its stream returns nothing, or delivers slower than the chain
 * grows. The staleness clock does not see that either, because every batch, even an empty one,
 * restarts it.
 *
 * Served heights and time only: while the stream stays more than `maxLagBlocks` behind the other
 * sources' best claim (the delivery lag of a boundary), the time it waits on the source and the
 * time the consumer holds the batches are added up (a {@link StarvationWindow}). Each time the
 * waiting exceeds `paceWindowMs`, the window is judged by `assessPace`: is the source fast enough
 * for the stream to keep up, given how fast the chain grows and how slow the consumer is (up to
 * `consumerHeadroom` times the chain)? Both references are claims polled at that moment, not
 * cached ones (`FallbackStream.exactDeliveryLag`); that costs one round of standby polls when a
 * window opens and one when it is judged.
 *
 * A source found too slow is failed over unless:
 * - it is a slowdown: it delivered blocks, an earlier window on this stream found it fast enough,
 *   and such windows in a row add up to no more than `slowdownGraceMs`. A stretch of heavy blocks
 *   makes a source slower than the chain for a while without anything being wrong with it. A
 *   stream following the tip has no earlier window, so a source that slows down there gets no
 *   allowance;
 * - there is nothing better to go to, see `afterTooSlow` (`reclaim.ts`).
 *
 * A consumer slower than the headroom never fails a source over that supplies the headroom; a
 * stream that starts behind (after a restart, say) on a source that cannot keep up is failed over
 * after the first window, since it has not shown its pace on this stream.
 *
 * Every judgement is logged and reported in `metrics().pace` with the rates it was made on. A new
 * window follows each one that does not fail the source. Getting back within `maxLagBlocks`,
 * losing the reference and switching sources all end the spell. Getting back is confirmed against
 * freshly polled claims too: against a cached claim a stream that keeps a steady distance looks as
 * if it caught up shortly before every new poll. Needs both `maxLagBlocks` and `paceWindowMs`.
 *
 * The stream calls {@link boundary} at each batch boundary. It decides, and records what it changes
 * in the pool in the boundary's `PoolWrites`; the stream makes those writes.
 */
export class PaceMonitor<B> {
    /** Open while the stream stays more than `maxLagBlocks` behind. */
    #window: StarvationWindow | undefined
    /** A window on this stream found the active source fast enough: it showed its pace. */
    #paceShown = false

    constructor(
        private lease: PoolLease<B>,
        private gauges: StreamGauges,
    ) {}

    /** The stream moved to another source: its spell, and the pace it showed, end. */
    restart(): void {
        this.#window = undefined
        this.#paceShown = false
    }

    /** The check is off at this boundary (`maxLagBlocks` unset): the spell ends. */
    stop(): void {
        this.#window = undefined
    }

    /**
     * A batch boundary (see {@link PaceBoundary}): adds the batch's time to the open window; opens,
     * closes or judges it against the exact delivery lag where needed. Returns what to fail the
     * active source over with, if it is too slow; what else it changes goes to `writes`.
     */
    async boundary(b: PaceBoundary, writes: PoolWrites<B>): Promise<TooSlow | undefined> {
        let {deliveryLag, maxLag} = b
        let maxWaitMs = this.lease.pool.policy.paceWindowMs
        if (maxWaitMs == null) {
            this.#window = undefined
            return undefined
        }
        // Against cached claims the lag can only be understated (an older claim is a lower one), so
        // "behind" needs no confirmation, while "caught up" does.
        let behind = deliveryLag != null && deliveryLag > maxLag
        let w = this.#window
        if (w == null && !behind) return undefined
        w?.add(b.waitedMs, b.consumerMs)
        let due = w?.due(maxWaitMs) ?? false
        if (w != null && behind && !due) return undefined

        // A window opens, is judged, or looks caught up: each needs the exact lag.
        let lag = await b.exactLag()
        if (lag == null || lag <= maxLag) {
            this.#window = undefined
            this.gauges.update({pace: undefined})
            return undefined
        }
        if (this.#window == null) {
            this.#open(b.frontier, lag, 0)
            return undefined
        }
        // Not due: only the cached claim said it had caught up.
        return due ? this.#judge(b.active, this.#window, b.frontier, lag, maxLag, writes) : undefined
    }

    /**
     * Act on due window `w`'s judgement, with the stream at `frontier` and `lag` behind: keep the
     * source (and open the next window) or return what to fail it over with. It is then kept away
     * from as `ReclaimBackoff` says.
     */
    #judge(
        active: number,
        w: StarvationWindow,
        frontier: number,
        lag: number,
        maxLag: number,
        writes: PoolWrites<B>,
    ): TooSlow | undefined {
        let {slots, policy} = this.lease.pool
        let now = policy.clock()
        let j = w.judge(now, frontier, frontier + lag, {
            headroom: policy.consumerHeadroom,
            slowdownGraceMs: policy.slowdownGraceMs,
            paceShown: this.#paceShown,
        })
        if (j.outcome === 'passed') {
            this.#paceShown = true
            this.#open(frontier, lag, 0)
            let verdict = j.pace.consumerTooSlow ? ('consumer_too_slow' as const) : ('keeping_up' as const)
            this.#report(writes, active, j.pace, {verdict, rates: j.pace.rates})
            return undefined
        }
        writes.foundSlow(active, w.since, now)
        if (j.outcome === 'slowdown') {
            this.#open(frontier, lag, j.slowMs)
            this.#report(writes, active, j.pace, {verdict: 'slowdown_allowed', shortfall: j.pace.shortfall, rates: j.pace.rates})
            return undefined
        }
        let others = eligibleOthers(slots, active).map((index) => ({index, backoff: slots[index].reclaim}))
        let next = afterTooSlow(others, j.supplyRate, now)
        if (next.kind === 'no_better_source') {
            this.#open(frontier, lag, j.slowMs)
            this.#report(writes, active, j.pace, {verdict: 'no_better_source', shortfall: j.pace.shortfall, rates: j.pace.rates})
            return undefined
        }
        if (next.kind === 'back_to') writes.releaseReclaim(next.index, now)

        this.#window = undefined
        this.#report(writes, active, j.pace, {verdict: 'failed_over', shortfall: j.pace.shortfall, rates: j.pace.rates})
        return {supplyRate: j.supplyRate, now, pace: j.pace, maxLag}
    }

    /**
     * Fail active source `i` over for being {@link TooSlow}, in `pool`: called when the boundary
     * commits (`FallbackStream.commit`). It is kept away as `ReclaimBackoff` says; returns the cause
     * to condemn it with, which says for how long.
     */
    failOver(pool: SourcePool<B>, i: number, tooSlow: TooSlow): SourceErrorInfo {
        let {pace, maxLag} = tooSlow
        let keptAwayMs = pool.slots[i].reclaim.fail(tooSlow.supplyRate, tooSlow.now)
        let detail = [
            `stayed more than ${maxLag} blocks behind the chain head, and over`,
            `${pool.policy.paceWindowMs}ms of waiting on it ${describePace(pace)}`,
        ]
        if (keptAwayMs > 0) detail.push(`(not preferred again for ${keptAwayMs}ms)`)
        return freshnessFailure('stream', pace.shortfall, detail.join(' '))
    }

    /** The next window of the same spell, from now; the wait for this batch is not counted in it. */
    #open(frontier: number, lag: number, slowMs: number): void {
        this.#window = new StarvationWindow(this.lease.pool.policy.clock(), frontier, frontier + lag, slowMs)
    }

    /**
     * Record a judged window in the `pace` gauge (`FallbackDataSource.metrics`) and log it, with the
     * boundary's writes: a judgement the stream does not act on (it was released) describes nothing.
     * A source that keeps up is logged at debug level; one that is failed over is logged by the pool
     * when it marks the source unhealthy.
     */
    #report(writes: PoolWrites<B>, active: number, pace: PaceAssessment, report: PaceReport): void {
        writes.report(() => this.#log(active, pace, report))
    }

    #log(active: number, pace: PaceAssessment, report: PaceReport): void {
        this.gauges.update({pace: report})
        let {logger, slots} = this.lease.pool
        let name = slots[active].ranked.name
        let {verdict} = report
        let fields = {source: name, verdict, shortfall: report.shortfall, rates: report.rates}
        let what = describePace(pace)
        switch (verdict) {
            case 'keeping_up':
                logger.debug(fields, `fallback source "${name}": ${what}`)
                break
            case 'consumer_too_slow':
                logger.warn(fields, `fallback source "${name}" kept: ${what}`)
                break
            case 'slowdown_allowed':
                logger.info(fields, `fallback source "${name}" kept within slowdownGraceMs: ${what}`)
                break
            case 'no_better_source':
                logger.warn(fields, `fallback source "${name}" kept, every other source was slower: ${what}`)
                break
        }
    }
}
