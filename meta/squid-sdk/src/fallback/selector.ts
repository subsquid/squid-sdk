import {SourceHealth} from './health'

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
