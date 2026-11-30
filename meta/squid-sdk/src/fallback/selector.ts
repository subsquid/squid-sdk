import {SourceHealth} from './health'

/**
 * Picks the active source from the ranked list using the trinary health asymmetrically:
 *  - **failover / cold start** tries the lowest-index `healthy` *or* `unknown` source —
 *    `unknown` optimistically, because the stream itself is the fastest health test;
 *  - **switch-up** (in `FallbackDataSource`, which also needs the candidates' heads) only ever
 *    promotes to a capability-confirmed `healthy` source of *higher* preference (lower index) than
 *    the active one — never to an unproven `unknown`.
 */
export class Selector {
    constructor(private health: SourceHealth[]) {}

    /**
     * `skip` excludes sources already exhausted in the current failover sweep, so a source whose
     * cooldown expires while a later one is still timing out can't restart the sweep from the top.
     */
    pickForFailover(skip?: ReadonlySet<number>): number | undefined {
        for (let i = 0; i < this.health.length; i++) {
            if (skip?.has(i)) continue
            let s = this.health[i].state
            if (s === 'healthy' || s === 'unknown') return i
        }

        return undefined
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
