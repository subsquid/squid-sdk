import {type KeepingPace, type TooSlowPace, assessPace} from './pace'

/** How a judged window came out, see {@link StarvationWindow.judge}. */
export type WindowJudgement =
    /** The source is fast enough. */
    | {outcome: 'passed'; pace: KeepingPace; slowMs: 0; supplyRate: number}
    /**
     * Too slow: within `slowdownGraceMs` (`slowdown`), or to be failed over unless there is no
     * better source (`too_slow`).
     */
    | {outcome: 'slowdown' | 'too_slow'; pace: TooSlowPace; slowMs: number; supplyRate: number}

/*
 * In both: `slowMs` is the waiting time of the windows in a row found too slow, this one included,
 * for the next one; `supplyRate` is blocks per millisecond of waiting on the source.
 */

/**
 * A span of waiting on the active source while the stream stays more than `maxLagBlocks` behind
 * the other sources' best claim. It adds up the time spent waiting on the source and the time the
 * consumer held the batches; once the waiting is past `paceWindowMs` it is judged by
 * {@link assessPace}, and the next window starts. Time the supervisor itself spends (head polls
 * between batches) counts for neither side. Pure and timer-free: the stream feeds it.
 */
export class StarvationWindow {
    #waitMs = 0
    #consumerMs = 0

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

    /** Time spent waiting on the source for batches. */
    get waitMs(): number {
        return this.#waitMs
    }

    /** Time the consumer held the delivered batches (including its own requests for the head). */
    get consumerMs(): number {
        return this.#consumerMs
    }

    /** One batch: the stream waited `waitMs` on the source for it, the consumer held it `consumerMs`. */
    add(waitMs: number, consumerMs: number): void {
        this.#waitMs += waitMs
        this.#consumerMs += consumerMs
    }

    /** Whether the waiting has added up to more than `maxWaitMs`: time to judge. */
    due(maxWaitMs: number): boolean {
        return this.#waitMs > maxWaitMs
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
            waitMs: this.#waitMs,
            consumerMs: this.#consumerMs,
            wallMs: now - this.since,
            headroom: rules.headroom,
        })
        let supplyRate = advance / this.#waitMs
        if (pace.shortfall == null) return {pace, outcome: 'passed', slowMs: 0, supplyRate}
        let slowMs = this.slowMs + this.#waitMs
        let slowdown = advance > 0 && rules.paceShown && slowMs <= rules.slowdownGraceMs
        return {pace, outcome: slowdown ? 'slowdown' : 'too_slow', slowMs, supplyRate}
    }
}
