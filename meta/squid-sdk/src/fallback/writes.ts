import type {HeightKind} from './claims'
import type {SourcePool} from './pool'

/**
 * What a stream changes in the source pool at one step (a batch boundary, a poll in the staleness
 * hold), recorded while it reads and waits, and applied together by `FallbackStream.commit`, which
 * applies nothing once the stream is released. The deciders (`PaceMonitor`, `SwitchUp`) and the
 * standby polls record here: they read the pool through a `PoolView`, and write nothing themselves.
 *
 * Recording first and writing once means a step's writes land together or not at all: a release
 * that comes while the step waits on a source (a `return()` does not queue behind a stalled `next()`)
 * leaves nothing half-written for the next stream.
 */
export class PoolWrites<B> {
    #writes: ((pool: SourcePool<B>) => void)[] = []

    /** What switch-up saw of candidate `i` at this boundary, see `SwitchUpProbation.observe`. */
    observeProbation(i: number, canContinue: boolean, now: number): void {
        this.#writes.push((pool) => pool.slots[i].probation.observe(canContinue, now))
    }

    /** Source `i` was found too slow over a window that opened at `since`, see `ReclaimBackoff.foundSlow`. */
    foundSlow(i: number, since: number, now: number): void {
        this.#writes.push((pool) => pool.slots[i].reclaim.foundSlow(since, now))
    }

    /** Source `i` may be preferred again at once, see `ReclaimBackoff.release`. */
    releaseReclaim(i: number, now: number): void {
        this.#writes.push((pool) => pool.slots[i].reclaim.release(now))
    }

    /** Standby `i` answered a poll: give it its capability probe, aimed at `frontier`, see `SourcePool.maybeProbeCapability`. */
    probeCapability(i: number, kind: HeightKind, frontier: number): void {
        this.#writes.push((pool) => pool.maybeProbeCapability(i, kind, frontier))
    }

    /** Ask source `i` for its claim in the background, see `Claims.refresh`. */
    refresh(i: number, kind: HeightKind): void {
        this.#writes.push((pool) => pool.claims.refresh(i, kind))
    }

    /** Something to report (a log line, a gauge) about what was decided, made with the writes. */
    report(report: () => void): void {
        this.#writes.push(() => report())
    }

    /** Make the recorded writes, in the order they were recorded. */
    apply(pool: SourcePool<B>): void {
        let writes = this.#writes
        this.#writes = []
        for (let write of writes) write(pool)
    }
}
