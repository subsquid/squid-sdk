import type {SourceHealth} from './health'
import type {ReclaimBackoff} from './reclaim'
import type {Sweep} from './selector'

/** What these helpers read of a source's slot (`SourceSlot` in `fallback.ts`). */
interface Slot {
    health: SourceHealth
    reclaim: ReclaimBackoff
}

/** The sources other than `active` that are not `unhealthy`, in preference order. */
export function eligibleOthers(slots: readonly Slot[], active: number): number[] {
    let out: number[] = []
    slots.forEach((slot, i) => {
        if (i !== active && slot.health.state !== 'unhealthy') out.push(i)
    })
    return out
}

/** The sources switch-up and selection stay away from at `now`, see `ReclaimBackoff`. */
export function keptAway(slots: readonly Slot[], now: number): Set<number> {
    let out = new Set<number>()
    slots.forEach((slot, i) => {
        if (slot.reclaim.keptAway(now)) out.add(i)
    })
    return out
}

/**
 * Exclude `i` from the rest of the current failover sweep once a failure has actually condemned
 * it. A below-threshold liveness fail leaves it eligible, so it is retried as before.
 */
export function exhaust(slots: readonly Slot[], i: number, sweep: Sweep): void {
    if (slots[i].health.state === 'unhealthy') sweep.exhausted.add(i)
}
