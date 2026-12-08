/**
 * Which source to drive: pure functions over the sources' records, in preference order.
 *
 * The trinary health is used asymmetrically:
 *  - **failover / cold start** ({@link pick}) tries the lowest-index `healthy` *or* `unknown`
 *    source — `unknown` optimistically, because the stream itself is the fastest health test;
 *  - **switch-up** ({@link switchUpCandidates}; the stream checks the candidates' claims) only ever
 *    promotes to a capability-confirmed `healthy` source of *higher* preference (lower index) than
 *    the active one — never to an unproven `unknown`.
 */
import type {SourceHealth} from './health'
import type {SwitchUpProbation} from './probation'
import type {ReclaimBackoff} from './reclaim'

/**
 * What selection reads of a source's record (`SourceSlot` in `pool.ts`): nothing that changes it.
 * `Readonly`, because a `Pick` of a class leaves its methods assignable.
 */
export interface SelectionSlot {
    readonly health: Readonly<Pick<SourceHealth, 'state'>>
    readonly reclaim: Readonly<Pick<ReclaimBackoff, 'keptAway'>>
    readonly probation: Readonly<Pick<SwitchUpProbation, 'served'>>
}

/**
 * One failover sweep: the sources to skip while picking the next one to drive. Eager switch-up
 * steers the pick to its target by passing over every source more preferred than it.
 */
export class Sweep {
    #skip = new Set<number>()

    /**
     * Source `i` failed: if that condemned it (a below-threshold liveness failure leaves it
     * eligible, so the sweep retries it), skip it until every other candidate has been tried.
     */
    exhaust(i: number, slot: SelectionSlot): void {
        if (slot.health.state === 'unhealthy') this.condemned(i)
    }

    /** Source `i` was condemned: skip it for the rest of the sweep. */
    condemned(i: number): void {
        this.#skip.add(i)
    }

    /**
     * Eager switch-up chose `target`: pass over every source more preferred than it (behind the
     * frontier, or not proven), so the next pick in failover order lands on it. They stay out of the
     * sweep too, so a target that fails at once does not hand the stream to one of them.
     */
    switchUpTo(target: number): void {
        for (let i = 0; i < target; i++) this.#skip.add(i)
    }

    /** The sources to skip: those condemned or passed over in this sweep. */
    skip(): ReadonlySet<number> {
        return this.#skip
    }

    /** Whether anything is skipped, so starting the sweep over could find more candidates. */
    get skipping(): boolean {
        return this.#skip.size > 0
    }

    /** A delivered batch, or every candidate tried: the sweep starts over. */
    end(): void {
        this.#skip.clear()
    }
}

/** Whether a source may be driven: `healthy`, or `unknown` (optimistically). */
export function eligible(slot: SelectionSlot): boolean {
    let s = slot.health.state
    return s === 'healthy' || s === 'unknown'
}

/** The most-preferred eligible source in none of `skips`. */
function firstEligible(slots: readonly SelectionSlot[], ...skips: ReadonlySet<number>[]): number | undefined {
    for (let i = 0; i < slots.length; i++) {
        if (!skips.some((s) => s.has(i)) && eligible(slots[i])) return i
    }
    return undefined
}

/**
 * The source to drive next, skipping `skip` (the sources exhausted in the current sweep, so a
 * source whose cooldown expires while a later one is still timing out can't restart the sweep from
 * the top): by preference one that is not in `avoid` (see {@link sourcesToAvoid}), otherwise any
 * eligible one.
 */
export function pick(
    slots: readonly SelectionSlot[],
    skip: ReadonlySet<number>,
    avoid: ReadonlySet<number>,
): number | undefined {
    if (avoid.size > 0) {
        let preferred = firstEligible(slots, skip, avoid)
        if (preferred != null) return preferred
    }
    return firstEligible(slots, skip)
}

/** The sources other than `active` that are not `unhealthy`, in preference order. */
export function eligibleOthers(slots: readonly SelectionSlot[], active: number): number[] {
    let out: number[] = []
    slots.forEach((slot, i) => {
        if (i !== active && eligible(slot)) out.push(i)
    })
    return out
}

/** The sources switch-up and selection stay away from at `now`, see `ReclaimBackoff`. */
export function keptAway(slots: readonly SelectionSlot[], now: number): Set<number> {
    let out = new Set<number>()
    slots.forEach((slot, i) => {
        if (slot.reclaim.keptAway(now)) out.add(i)
    })
    return out
}

/**
 * The sources eager switch-up may move a stream driving `active` to, most preferred first: the
 * `healthy` ones above it that are not kept away at `now` (failed over for not delivering what they
 * claim, so their claims say nothing new yet). Whether one can continue the stream, and has been
 * able to for its whole probation, is the stream's to check.
 */
export function switchUpCandidates(slots: readonly SelectionSlot[], active: number, now: number): number[] {
    let out: number[] = []
    for (let i = 0; i < active; i++) {
        if (slots[i].health.state === 'healthy' && !slots[i].reclaim.keptAway(now)) out.push(i)
    }
    return out
}

/**
 * The sources selection avoids while another one is eligible: those kept away after failing
 * to deliver (`reclaimBackoffMs`) and, with eager switch-up, those more preferred than `last` (the
 * last source driven) that are still on probation (`switchUpProbationMs`). Without the latter,
 * every new stream would move up to a source switch-up is still watching.
 *
 * Probation applies only while `last` can still be taken (eligible, and not failed in this sweep:
 * not in `skip`), i.e. never to a failover: a stream whose source failed moves on at once, and
 * keeps the preference order among the rest.
 */
export function sourcesToAvoid(
    slots: readonly SelectionSlot[],
    o: {last: number | undefined; skip: ReadonlySet<number>; eager: boolean; probationMs: number; now: number},
): Set<number> {
    let out = keptAway(slots, o.now)
    let last = o.last
    if (!o.eager || last == null || o.skip.has(last) || !eligible(slots[last]) || o.probationMs <= 0) return out
    for (let i = 0; i < last && i < slots.length; i++) {
        if (!slots[i].probation.served(o.now, o.probationMs)) out.add(i)
    }
    return out
}
