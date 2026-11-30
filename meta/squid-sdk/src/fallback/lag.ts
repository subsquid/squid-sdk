/**
 * The lag trigger's decision, pure: the supervisor fetches the claims, this says what they mean.
 *
 * It fails the active source over when the *source* is behind and the stream has nothing more to
 * get from it, all three against the other sources' best claim and the served frontier:
 * - the stream is more than `maxLagBlocks` behind the others' best claim (*delivery lag*). Within
 *   that, the active source cannot be behind by more, so its claim is not needed;
 * - the stream has run the source dry: its frontier is within `maxLagBlocks` of the source's own
 *   claim. A source that still has more than that to give keeps the stream, whatever it lags the
 *   others by: a backfill reads it, and a slow consumer works through it;
 * - claim against claim, the source trails the others' best by more than `maxLagBlocks`. A stream
 *   that is behind only because its consumer is slow (the source claims the tip) never fails over.
 *
 * Stateless: nothing is latched per stream. A Portal dataset that stops at, or lags, the chain
 * head is left once the stream reaches its head; a historical backfill on any source never fires
 * before that.
 */

/**
 * - `ok`: the source is not behind, or still has blocks for the stream;
 * - `no_reference`: no other source's claim is known, so nothing can be said;
 * - `claim_unknown`: the stream is behind, but the active source's claim is not known;
 * - `behind`: the active source's claim trails the others' by more than `maxLagBlocks`, and the
 *   stream has read what it claims.
 */
export type LagVerdict = 'ok' | 'no_reference' | 'claim_unknown' | 'behind'

export interface LagInput {
    /** The other eligible sources' best claim, if any is known. */
    others: number | undefined
    /** The stream's served frontier. */
    frontier: number
    maxLag: number
}

/** Whether {@link judgeLag} needs the active source's claim for this input. */
export function needsActiveClaim(s: LagInput): boolean {
    return s.others != null && s.others - s.frontier > s.maxLag
}

/** The verdict, with the active source's claim (`undefined` when unknown or not fetched). */
export function judgeLag(s: LagInput & {activeClaim: number | undefined}): LagVerdict {
    if (s.others == null) return 'no_reference'
    // Claimed vs served, on purpose: delivery lag gates the check; it never fires it.
    if (s.others - s.frontier <= s.maxLag) return 'ok'
    if (s.activeClaim == null) return 'claim_unknown'
    // Served vs claimed of the same source: it still has blocks the stream has not read.
    if (s.activeClaim - s.frontier > s.maxLag) return 'ok'
    // Claimed vs claimed: the decision itself. Within it, the consumer is what is slower.
    return s.others - s.activeClaim > s.maxLag ? 'behind' : 'ok'
}
