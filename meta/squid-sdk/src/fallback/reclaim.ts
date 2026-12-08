/**
 * Staying away from a source that was failed over for not delivering (`FallbackPolicy.reclaimBackoffMs`).
 * Pure and timer-free, like `SourceHealth`: fed signals with the time they happened, read for state.
 */

/**
 * One source's record. A source failed over for not delivering still claims the tip, and its
 * claim is all eager switch-up can check, so switch-up (and selection, while another source is
 * eligible) stays away from it for a delay that doubles with each repeat failure.
 *
 * A failure counts as a repeat unless the source, since it was taken back after the last one,
 * served for longer than it was kept away without being found too slow: one unbroken spell of
 * good service. Spells are kept per source, not per stream, because the batch processor opens a
 * new stream after every chain reorganisation and no single one may last as long as the delay.
 */
export class ReclaimBackoff {
    /** Failures in a row, without a long enough spell of good service in between. */
    #failures = 0
    /** The delay applied after the last one. */
    #delayMs = 0
    #notBefore = 0
    /** The start of the current spell of good service. */
    #clearSince = 0
    /** The longest such spell since the last failure. */
    #clearMs = 0
    #supplyRate: number | undefined

    /**
     * `baseMs` is the delay after a first failure (`reclaimBackoffMs`); it doubles with each
     * repeat, up to `maxMs` (`maxReclaimBackoffMs`).
     */
    constructor(
        private baseMs: number,
        private maxMs: number,
    ) {}

    /** Whether switch-up and selection stay away from the source at `now`. */
    keptAway(now: number): boolean {
        return now < this.#notBefore
    }

    /**
     * How fast the source supplied blocks when it last failed this way (blocks per millisecond of
     * waiting on it), or `undefined` if it never did.
     */
    get supplyRate(): number | undefined {
        return this.#supplyRate
    }

    /** The source starts being driven at `now`: a spell of good service starts. */
    takenBack(now: number): void {
        this.#clearSince = now
    }

    /** A span of waiting on the source that began at `since` found it too slow, at `now`. */
    foundSlow(since: number, now: number): void {
        this.#clearMs = Math.max(this.#clearMs, since - this.#clearSince)
        this.#clearSince = now
    }

    /** The source was failed over for not delivering, at `now`. Returns how long it is kept away. */
    fail(supplyRate: number, now: number): number {
        if (this.#clearMs > this.#delayMs) this.#failures = 0 // kept up for long enough: not a repeat
        // Double the last delay rather than compute a power: that never overflows, however often
        // the source fails (a power of 2 does, and times a zero base it is not a number).
        let delayMs = this.#failures === 0 ? this.baseMs : this.#delayMs * 2
        this.#delayMs = Math.min(delayMs, this.maxMs)
        this.#failures += 1
        this.#notBefore = now + this.#delayMs
        this.#clearMs = 0
        this.#supplyRate = supplyRate
        return this.#delayMs
    }

    /** Stop staying away from the source, at `now`. */
    release(now: number): void {
        this.#notBefore = now
    }
}

/** What to do with an active source found too slow, see {@link afterTooSlow}. */
export type AfterTooSlow =
    /** Fail it over: some other source is worth trying. */
    | {kind: 'fail_over'}
    /** Fail it over to `index`, a kept-away source that supplied blocks faster: release it first. */
    | {kind: 'back_to'; index: number}
    /** Keep it: every other source was found slower recently. */
    | {kind: 'no_better_source'}

/**
 * The active source supplies blocks at `supplyRate` (per millisecond waited) and is too slow.
 * `others` are the other eligible sources. If one of them is not kept away, it is worth trying.
 * If they all are, every source has recently been found too slow (a stretch of heavy blocks, say),
 * and failing over would only alternate between them: go back to the one that supplied blocks
 * fastest, if it was faster than the active one, and keep the active one otherwise. A source whose
 * keep-away ends is tried again at the next judgement, so the hold is re-examined once per delay.
 */
export function afterTooSlow(
    others: {index: number; backoff: Readonly<Pick<ReclaimBackoff, 'keptAway' | 'supplyRate'>>}[],
    supplyRate: number,
    now: number,
): AfterTooSlow {
    let better: {index: number; rate: number} | undefined
    for (let {index, backoff} of others) {
        if (!backoff.keptAway(now)) return {kind: 'fail_over'}
        let rate = backoff.supplyRate
        if (rate == null || rate <= supplyRate) continue
        if (better == null || rate > better.rate) better = {index, rate}
    }
    return better == null ? {kind: 'no_better_source'} : {kind: 'back_to', index: better.index}
}
