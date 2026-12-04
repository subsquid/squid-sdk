/**
 * Whether the source a stream waits on is fast enough, judged over a span of that stream (a
 * starvation window, see `PaceMonitor`). Pure: the caller measures, this decides.
 *
 * The stream runs source and consumer one after the other: a batch costs the time spent waiting on
 * the source plus the time the consumer holds it. With the source supplying S blocks per unit of
 * waiting, the consumer handling C per unit of its own time and the chain making X, the stream
 * keeps up when 1/S + 1/C < 1/X. So the rate a source needs depends on the consumer:
 *
 *     needed = 1 / (1/X - 1/C)      (X with an instant consumer, 2X with one at 2X)
 *
 * A consumer slower than `headroom` times the chain (`FallbackPolicy.consumerHeadroom`) is not
 * compensated for: the source then only needs that many times the chain's rate, and the consumer
 * is reported as the bottleneck. Without that floor, a consumer close to the chain's rate would
 * demand a source of any speed, and one slower than the chain would fail every source over.
 */

/**
 * Why a source is too slow. Bounded, so it doubles as the failure `reason` label:
 * - `no_delivery`: it delivered nothing;
 * - `slower_than_chain`: it supplies fewer blocks than the chain makes, whatever the consumer;
 * - `too_slow_for_pipeline`: faster than the chain, but not fast enough for the consumer (or, with
 *   a consumer slower than the headroom, for the headroom times the chain's rate).
 */
export type PaceShortfall = 'no_delivery' | 'slower_than_chain' | 'too_slow_for_pipeline'

/**
 * What a judged span came to, as reported in logs and metrics:
 * - `keeping_up`: the source is fast enough, and so is the consumer;
 * - `consumer_too_slow`: the source is fast enough; the consumer is slower than the headroom;
 * - `slowdown_allowed`: the source is too slow, within `slowdownGraceMs`;
 * - `no_better_source`: the source is too slow, and every other one was found slower;
 * - `failed_over`: the source is too slow and was failed over.
 */
export type PaceVerdict = KeptVerdict | TooSlowVerdict

/** A span of a stream: integer block counts and milliseconds. */
export interface PaceSpan {
    /** Blocks the stream's frontier advanced. */
    advance: number
    /** Blocks the reference (the other sources' best claim) advanced. */
    growth: number
    /** Time spent waiting on the source for batches. */
    waitMs: number
    /** Time the consumer held the batches. */
    consumerMs: number
    /** Wall time of the span. */
    wallMs: number
    /** `FallbackPolicy.consumerHeadroom`: a multiple of the chain's rate, greater than 1. */
    headroom: number
}

/** Rates in blocks per second. `consumer` is absent when the consumer took no measurable time. */
export interface PaceRates {
    /** Blocks the source supplied per second of waiting on it. */
    source: number
    /** Blocks the chain made per second. */
    chain: number
    /** Blocks the consumer handled per second of its own time. */
    consumer?: number
    /** What the source needs to supply for the stream to keep up, as limited by the headroom. */
    needed: number
}

interface PaceAssessmentBase {
    /** The consumer is slower than the headroom times the chain. */
    consumerTooSlow: boolean
    /** The headroom it was judged with. */
    headroom: number
    rates: PaceRates
}

/** A judged span in which the source was fast enough: no shortfall. */
export interface KeepingPace extends PaceAssessmentBase {
    shortfall?: undefined
}

/** A judged span in which the source was too slow, and why. */
export interface TooSlowPace extends PaceAssessmentBase {
    shortfall: PaceShortfall
}

/** A judged span: the source kept up, or it fell short with a {@link PaceShortfall}. */
export type PaceAssessment = KeepingPace | TooSlowPace

/**
 * Judge a span. The decision is made in integers (cross-multiplied rates), so a source exactly as
 * fast as needed is too slow, and a source that delivers nothing while the chain stands still is too.
 */
export function assessPace(span: PaceSpan): PaceAssessment {
    let {advance: a, waitMs: w, consumerMs: c, wallMs: wall, headroom: h} = span
    let g = Math.max(0, span.growth) // a reference that went down is a chain that did not grow
    // consumer rate a/c below H·g/wall
    let consumerTooSlow = g > 0 && a * wall < h * g * c
    // Too slow for a slow consumer: not above H·g/wall. Otherwise: the stream as a whole (source
    // and consumer time) not faster than the chain.
    let enough = consumerTooSlow ? a * wall > h * g * w : a * wall > g * (w + c)

    let shortfall: PaceShortfall | undefined
    if (!enough) {
        if (a === 0) shortfall = 'no_delivery'
        else if (a * wall <= g * w) shortfall = 'slower_than_chain'
        else shortfall = 'too_slow_for_pipeline'
    }

    let source = (1000 * a) / w
    let chain = (1000 * g) / wall
    let consumer = c > 0 ? (1000 * a) / c : undefined
    let needed: number
    if (consumerTooSlow) needed = h * chain
    else if (consumer == null || chain === 0) needed = chain
    else needed = (chain * consumer) / (consumer - chain) // consumer >= H·chain > chain here
    return {shortfall, consumerTooSlow, headroom: h, rates: {source, chain, consumer, needed}}
}

/** One line for the logs and for the failure detail. */
export function describePace(p: PaceAssessment): string {
    let r = p.rates
    let f = (x: number) => `${x < 10 ? Number(x.toPrecision(2)) : Math.round(x)} blocks/s`
    let consumer = r.consumer == null ? 'took no measurable time' : `handles ${f(r.consumer)}`
    let rates = `source ${f(r.source)} while waited on, chain ${f(r.chain)}, consumer ${consumer}`
    switch (p.shortfall) {
        case 'no_delivery':
            return `the source delivered no blocks while the chain made ${f(r.chain)}`
        case 'slower_than_chain':
            return `the source is slower than the chain (${rates})`
        case 'too_slow_for_pipeline':
            return p.consumerTooSlow
                ? `the source is slower than the ${f(r.needed)} it needs with a slow consumer, ${p.headroom}x the chain (${rates})`
                : `the source is faster than the chain but too slow for the consumer: needs ${f(r.needed)} (${rates})`
        default:
            return p.consumerTooSlow
                ? `the consumer is the bottleneck: slower than ${p.headroom}x the chain (consumerHeadroom); the source keeps up (${rates})`
                : `the source keeps up (${rates})`
    }
}

/** The verdicts on a span in which the source was fast enough. */
export type KeptVerdict = 'keeping_up' | 'consumer_too_slow'

/** The verdicts on a span in which the source was too slow. */
export type TooSlowVerdict = 'slowdown_allowed' | 'no_better_source' | 'failed_over'

/**
 * A judged starvation window, for logs and metrics (`FallbackMetrics.pace`): with why the source
 * was too slow exactly when it was.
 */
export type PaceReport =
    | {verdict: KeptVerdict; shortfall?: undefined; rates: PaceRates}
    | {verdict: TooSlowVerdict; shortfall: PaceShortfall; rates: PaceRates}
