import type {HeightKind} from './claims'
import type {SourcePool} from './pool'

/**
 * What a stream asks of the sources and reports at one step (a batch boundary, a poll in the
 * staleness hold): capability probes, background claim requests, pace reports. Recorded while the
 * step reads and waits, and made after the step commits (`FallbackStream.commitStep`), in order, and
 * only while the stream has not been released. They call out of the pool (into a source, a logger),
 * which may release the stream; then the rest is dropped.
 *
 * The step's changes to the pool itself are not here: they are made when it commits, by the
 * stream, the pace check (`PaceMonitor.commit`) and switch-up (`SwitchUp.choose`).
 */
export class DeferredCalls<B> {
    #calls: ((pool: SourcePool<B>) => void)[] = []

    /** Standby `i` answered a poll: give it its capability probe, aimed at `frontier`, see `SourcePool.maybeProbeCapability`. */
    probeCapability(i: number, kind: HeightKind, frontier: number): void {
        this.#calls.push((pool) => pool.maybeProbeCapability(i, kind, frontier))
    }

    /** Ask source `i` for its claim in the background, see `Claims.refresh`. */
    refresh(i: number, kind: HeightKind): void {
        this.#calls.push((pool) => pool.claims.refresh(i, kind))
    }

    /** Something to report (a log line, a gauge) about what was decided. */
    report(report: () => void): void {
        this.#calls.push(() => report())
    }

    /** Make the recorded calls, in order, while `released()` is false. */
    run(pool: SourcePool<B>, released: () => boolean): void {
        let calls = this.#calls
        this.#calls = []
        for (let call of calls) {
            if (released()) return
            call(pool)
        }
    }
}
