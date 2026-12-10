/**
 * Switch-up probation (`FallbackPolicy.switchUpProbationMs`) for one source. Pure and timer-free,
 * like `ReclaimBackoff`: fed what was seen at each batch boundary, read for state.
 *
 * A more-preferred source is taken back only once it has been seen able to continue the stream at
 * every boundary for the whole probation, without a break. A boundary that finds it unable, its
 * falling `unhealthy`, or its becoming the active source starts the probation over.
 */
export class SwitchUpProbation {
    /** Since when the source has been seen able to continue the stream, without a break. */
    #since: number | undefined
    #resets = 0

    /**
     * How many times the probation was {@link reset}. An observation decided before a reset (and
     * recorded after it, see `PoolWrites.observeProbation`) must not restart the probation then.
     */
    get resets(): number {
        return this.#resets
    }

    /** At a batch boundary at `now`, the source was seen able (or not) to continue the stream. */
    observe(able: boolean, now: number): void {
        if (!able) this.#since = undefined
        else this.#since ??= now
    }

    /** The probation starts over: the source fell back, or it is the one being driven. */
    reset(): void {
        this.#resets++
        this.#since = undefined
    }

    /** Whether it has served `probationMs` of probation at `now`. */
    served(now: number, probationMs: number): boolean {
        return this.#since != null && now - this.#since >= probationMs
    }

    /**
     * Whether it would have served `probationMs` of probation at `now` once a boundary at `now`
     * saw it `able` (or not): {@link served} after {@link observe}, without recording the observation.
     */
    servedAfter(able: boolean, now: number, probationMs: number): boolean {
        return able && now - (this.#since ?? now) >= probationMs
    }
}
