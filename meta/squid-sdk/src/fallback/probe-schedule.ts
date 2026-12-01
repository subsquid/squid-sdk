/**
 * When a source's capability probe may run: never two at once, and not again for a while after
 * one could not get an answer (rate limited, overloaded), since probing at every standby poll
 * would only add to that load. Pure and timer-free, like `ReclaimBackoff`.
 */
export class ProbeSchedule {
    #inFlight = false
    #notBefore = 0

    /** Whether a probe may start at `now`. */
    canStart(now: number): boolean {
        return !this.#inFlight && now >= this.#notBefore
    }

    /** A probe started. */
    started(): void {
        this.#inFlight = true
    }

    /** The probe settled, however it ended. */
    settled(): void {
        this.#inFlight = false
    }

    /** The probe got no answer: none before `until`. */
    holdUntil(until: number): void {
        this.#notBefore = until
    }
}
