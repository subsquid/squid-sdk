import {SourceHealth} from './health'
import type {SwitchUpProbation} from './probation'
import type {ReclaimBackoff} from './reclaim'

/**
 * Picks the active source from the ranked list using the trinary health asymmetrically:
 *  - **failover / cold start** tries the lowest-index `healthy` *or* `unknown` source —
 *    `unknown` optimistically, because the stream itself is the fastest health test;
 *  - **switch-up** ({@link Selector.switchUpTarget}; the stream checks the candidates' claims) only
 *    ever promotes to a capability-confirmed `healthy` source of *higher* preference (lower index)
 *    than the active one — never to an unproven `unknown`.
 */
export class Selector {
    constructor(private health: SourceHealth[]) {}

    /**
     * `skip` excludes sources already exhausted in the current failover sweep, so a source whose
     * cooldown expires while a later one is still timing out can't restart the sweep from the top.
     */
    pickForFailover(skip?: ReadonlySet<number>): number | undefined {
        for (let i = 0; i < this.health.length; i++) {
            if (!skip?.has(i) && this.eligible(i)) return i
        }

        return undefined
    }

    /** Whether source `i` may be driven: `healthy`, or `unknown` (optimistically). */
    eligible(i: number): boolean {
        let s = this.health[i].state
        return s === 'healthy' || s === 'unknown'
    }

    /**
     * The source to drive next, skipping `skip`: by preference one that is not in `keptAway` (failed
     * over for not delivering, see `ReclaimBackoff`), otherwise any eligible one. A kept-away source
     * still claims the tip, so it would otherwise be the first choice of every new stream as soon
     * as its cooldown ends.
     */
    pick(skip: ReadonlySet<number>, keptAway: ReadonlySet<number>): number | undefined {
        if (keptAway.size > 0) {
            let preferred = this.pickForFailover(new Set([...skip, ...keptAway]))
            if (preferred != null) return preferred
        }
        return this.pickForFailover(skip)
    }

    /**
     * The most-preferred `healthy` source above `active` (lower index) that is not in `keptAway` and
     * that `canContinue` accepts (the supervisor checks its claim against the stream's frontier).
     */
    switchUpTarget(
        active: number,
        keptAway: ReadonlySet<number>,
        canContinue: (i: number) => boolean,
    ): number | undefined {
        for (let i = 0; i < active; i++) {
            if (this.health[i].state !== 'healthy' || keptAway.has(i)) continue
            if (canContinue(i)) return i
        }
        return undefined
    }
}

/**
 * One failover sweep: the sources to skip while picking the next one to drive. Eager switch-up
 * steers the pick to its target by passing over every source more preferred than it.
 */
export class Sweep {
    /** Sources condemned during this sweep: skipped until every other candidate has been tried. */
    readonly exhausted = new Set<number>()
    /**
     * Sources eager switch-up passed over to reach its target: more preferred, but behind the
     * frontier or not proven. They stay out of the sweep too, so a target that fails at once does
     * not hand the stream to one of them.
     */
    readonly passedOver = new Set<number>()
    /**
     * Eager switch-up chose `target`: pass over every source more preferred than it, so the next
     * pick in failover order lands on it.
     */
    switchUpTo(target: number): void {
        for (let i = 0; i < target; i++) this.passedOver.add(i)
    }

    /** The sources to skip: those condemned or passed over in this sweep. */
    skip(): Set<number> {
        return new Set([...this.exhausted, ...this.passedOver])
    }

    /** Whether anything is skipped, so starting the sweep over could find more candidates. */
    get skipping(): boolean {
        return this.exhausted.size > 0 || this.passedOver.size > 0
    }

    /** A delivered batch, or every candidate tried: the sweep starts over. */
    end(): void {
        this.exhausted.clear()
        this.passedOver.clear()
    }
}

/** What {@link passedOver} reads of a source's slot (`SourceSlot` in `fallback.ts`). */
interface SelectionSlot {
    reclaim: ReclaimBackoff
    probation: SwitchUpProbation
}

/**
 * The sources selection passes over while another one is eligible: those kept away after failing
 * to deliver (`reclaimBackoffMs`) and, with eager switch-up, those more preferred than `last` (the
 * last source driven) that are still on probation (`switchUpProbationMs`). Without the latter,
 * every new stream would move up to a source switch-up is still watching.
 *
 * Probation applies only while `last` can still be taken (eligible, and not failed in this sweep:
 * not in `skip`), i.e. never to a failover: a stream whose source failed moves on at once, and
 * keeps the preference order among the rest.
 */
export function passedOver(
    slots: readonly SelectionSlot[],
    selector: Selector,
    o: {last: number | undefined; skip: ReadonlySet<number>; eager: boolean; probationMs: number; now: number},
): Set<number> {
    let out = new Set<number>()
    slots.forEach((slot, i) => {
        if (slot.reclaim.keptAway(o.now)) out.add(i)
    })
    let last = o.last
    if (!o.eager || last == null || o.skip.has(last) || !selector.eligible(last) || o.probationMs <= 0) return out
    for (let i = 0; i < last && i < slots.length; i++) {
        if (!slots[i].probation.served(o.now, o.probationMs)) out.add(i)
    }
    return out
}
