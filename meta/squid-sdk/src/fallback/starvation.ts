import {type PaceAssessment, assessPace} from './pace'

/** How a judged window came out, see {@link StarvationWindow.judge}. */
export interface WindowJudgement {
    pace: PaceAssessment
    /**
     * - `passed`: the source is fast enough;
     * - `slowdown`: too slow, within `slowdownGraceMs`;
     * - `too_slow`: too slow, to be failed over unless there is no better source.
     */
    outcome: 'passed' | 'slowdown' | 'too_slow'
    /** Waiting time of the windows in a row found too slow, this one included, for the next one. */
    slowMs: number
    /** Blocks per millisecond of waiting on the source. */
    supplyRate: number
}

/**
 * A span of waiting on the active source while the stream stays more than `maxLagBlocks` behind
 * the other sources' best claim. It adds up the time spent waiting on the source and the time the
 * consumer held the batches; once the waiting is past `maxStalenessMs` it is judged by
 * {@link assessPace}, and the next window starts. Time the supervisor itself spends (head polls
 * between batches) counts for neither side. Pure and timer-free: the stream feeds it.
 */
export class StarvationWindow {
    /** Time spent waiting on the source for batches. */
    waitMs = 0
    /** Time the consumer held the delivered batches (including its own requests for the head). */
    consumerMs = 0

    constructor(
        /** When the window opened. */
        readonly since: number,
        /** The served frontier then. */
        readonly startFrontier: number,
        /** The other sources' best claim then, requested at that moment. */
        readonly startReference: number,
        /** Waiting time of the windows right before this one that found the source too slow. */
        readonly slowMs = 0,
    ) {}

    /** One batch: the stream waited `waitMs` on the source for it, the consumer held it `consumerMs`. */
    add(waitMs: number, consumerMs: number): void {
        this.waitMs += waitMs
        this.consumerMs += consumerMs
    }

    /** Whether the waiting has added up to more than `maxWaitMs`: time to judge. */
    due(maxWaitMs: number): boolean {
        return this.waitMs > maxWaitMs
    }

    /**
     * Judge the window at `now`, with the stream at `frontier` and the reference (requested now)
     * at `reference`. A source found too slow is allowed a slowdown when it delivered blocks, it
     * showed its pace earlier on the stream (`paceShown`: an earlier window passed), and the
     * windows found too slow in a row add up to no more than `slowdownGraceMs`.
     */
    judge(
        now: number,
        frontier: number,
        reference: number,
        rules: {headroom: number; slowdownGraceMs: number; paceShown: boolean},
    ): WindowJudgement {
        let advance = frontier - this.startFrontier
        let pace = assessPace({
            advance,
            growth: reference - this.startReference,
            waitMs: this.waitMs,
            consumerMs: this.consumerMs,
            wallMs: now - this.since,
            headroom: rules.headroom,
        })
        let supplyRate = advance / this.waitMs
        if (pace.shortfall == null) return {pace, outcome: 'passed', slowMs: 0, supplyRate}
        let slowMs = this.slowMs + this.waitMs
        let slowdown = advance > 0 && rules.paceShown && slowMs <= rules.slowdownGraceMs
        return {pace, outcome: slowdown ? 'slowdown' : 'too_slow', slowMs, supplyRate}
    }
}
