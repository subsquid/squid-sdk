/**
 * The lag trigger's decision, pure: the supervisor fetches the claims, this says what they mean.
 *
 * It fails the active source over only when the *source* is behind, judged claim against claim:
 * the other sources' best claim exceeds the active source's own claim by more than `maxLagBlocks`.
 * A stream that is behind only because its consumer is slow (the active source claims the tip,
 * the handler has not caught up) never fails over. Two gates decide whether the check applies at
 * all, both against the served frontier:
 * - *delivery lag* (others' best claim − frontier) must exceed `maxLagBlocks`. Within that, the
 *   active source cannot be behind by more, so its claim is not needed;
 * - the trigger must be armed (latched per stream once the frontier first gets near the tip, see
 *   {@link nearTip}), so a historical backfill never fires, or the batch must be empty with the
 *   active source claiming no more than the frontier: *idle at its own claim*, with nothing left
 *   to serve (a Portal dataset without real-time data). That applies to this boundary only.
 */

/**
 * - `ok`: the source is not behind, or the check does not apply;
 * - `no_reference`: no other source's claim is known, so nothing can be said;
 * - `claim_unknown`: the check applies, but the active source's claim is not known;
 * - `behind`: the active source's claim trails the others' by more than `maxLagBlocks`.
 */
export type LagVerdict = 'ok' | 'no_reference' | 'claim_unknown' | 'behind'

export interface LagInput {
    /** The other eligible sources' best claim, if any is known. */
    others: number | undefined
    /** The stream's served frontier. */
    frontier: number
    /** The trigger is armed on this stream. */
    armed: boolean
    /** The boundary's batch was empty. */
    emptyBatch: boolean
    maxLag: number
}

/**
 * Whether the stream is near enough to the tip to arm the trigger: within `maxLag` of the
 * reference, and not ahead of it. A reference behind the frontier is itself stale or lagging;
 * arming on it would let a later-recovering source's claim trip a spurious failover while the
 * stream is still backfilling.
 */
export function nearTip(others: number, frontier: number, maxLag: number): boolean {
    return others >= frontier && others - frontier <= maxLag
}

/** Whether {@link judgeLag} needs the active source's claim for this input. */
export function needsActiveClaim(s: LagInput): boolean {
    return s.others != null && s.others - s.frontier > s.maxLag && (s.armed || s.emptyBatch)
}

/** The verdict, with the active source's claim (`undefined` when unknown or not fetched). */
export function judgeLag(s: LagInput & {activeClaim: number | undefined}): LagVerdict {
    if (s.others == null) return 'no_reference'
    // Claimed vs served, on purpose: delivery lag gates the check; it never fires it.
    if (s.others - s.frontier <= s.maxLag) return 'ok'
    if (!s.armed && !s.emptyBatch) return 'ok' // backfilling below the tip, and delivering
    if (s.activeClaim == null) return 'claim_unknown'
    // Served vs claimed of the same source: idle means it has served all it claims. An empty batch
    // from a source still catching up (finality-only batches) is not idleness.
    let idle = s.emptyBatch && s.activeClaim <= s.frontier
    if (!s.armed && !idle) return 'ok'
    // Claimed vs claimed: the decision itself. Within it, the consumer is what is slower.
    return s.others - s.activeClaim > s.maxLag ? 'behind' : 'ok'
}
