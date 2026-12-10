import type {PaceReport} from './pace'

/** The values of {@link StreamGauges}. */
export interface GaugeValues {
    /** Delivery lag: the best height another source claims, minus the served frontier. */
    lag: number
    /** How long the active source has had a batch request outstanding (ms). */
    staleness: number
    /** Best known chain height: the larger of the other sources' best claim and the frontier. */
    chainHead: number | undefined
    /** Every source is stuck at the same head (no fresher alternative to switch to). */
    chainStalled: boolean
    /** The last judged starvation window, while the stream is behind. */
    pace: PaceReport | undefined
}

const CLEAR: Readonly<GaugeValues> = {lag: 0, staleness: 0, chainHead: undefined, chainStalled: false, pace: undefined}

/**
 * The freshness gauges of one stream, see `FallbackMetrics`; the fallback reports those of the
 * stream it started last. They describe the source the stream drives, so a switch and an all-down
 * gap {@link clear} them until the stream's next batch or head poll repopulates them.
 *
 * Once its stream is released, a stream may still finish the step it was in (see
 * `FallbackStream.released`); what it writes then describes nothing, and is dropped.
 */
export class StreamGauges implements Readonly<GaugeValues> {
    #values: GaugeValues = {...CLEAR}
    #closed = false

    get lag(): number {
        return this.#values.lag
    }

    get staleness(): number {
        return this.#values.staleness
    }

    get chainHead(): number | undefined {
        return this.#values.chainHead
    }

    get chainStalled(): boolean {
        return this.#values.chainStalled
    }

    get pace(): PaceReport | undefined {
        return this.#values.pace
    }

    /** Set some of the values, unless the stream has been released. */
    update(values: Partial<GaugeValues>): void {
        if (!this.#closed) Object.assign(this.#values, values)
    }

    /** No reading to report: the previous source's values are stale (a switch, an all-down gap). */
    clear(): void {
        this.#values = {...CLEAR}
    }

    /** The stream has been released: later {@link update}s are dropped. */
    close(): void {
        this.#closed = true
    }
}
