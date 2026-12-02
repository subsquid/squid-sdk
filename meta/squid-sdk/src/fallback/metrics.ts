import type {MetricsSink} from '@subsquid/util-internal-processor-tools'
import {Gauge, Registry} from 'prom-client'

import type {FallbackMetrics} from './fallback'

export interface FallbackMetricsSource {
    metrics(): FallbackMetrics
}

// Re-export the processor's canonical `MetricsSink` (rather than a local duplicate that could drift):
// a `fallbackMetricsSink` plugs straight into the processor's `PrometheusServer` via `addMetricsSink`.
// Imported as a *type*, so the VM-agnostic fallback module gains no runtime dependency on
// processor-tools — the import is erased at build.
export type {MetricsSink}

const HEALTH_STATES = ['healthy', 'unhealthy', 'unknown'] as const

/**
 * A `MetricsSink` exporting a {@link FallbackDataSource}'s observable state as Prometheus gauges
 * (unhealthiness reflected in metrics): which source is active, per-source trinary health, the
 * per-source served and claimed heights, delivery and source lag, staleness, chain-stalled, and the
 * cumulative switch count. Each gauge reads `source.metrics()`
 * on scrape via prom-client's `collect`, so there is nothing to push.
 */
export function fallbackMetricsSink(source: FallbackMetricsSource, prefix = 'sqd_fallback'): MetricsSink {
    return {
        register(registry: Registry) {
            // Idempotent per (registry, prefix): if this gauge set is already registered, skip, so the
            // batch-processor's automatic registration coexists with a leftover manual
            // `addMetricsSink(fallbackMetricsSink(src))` without prom-client throwing on a duplicate gauge
            // name. Keyed on the *last*-registered gauge (`_switches`) so a registration that failed partway
            // (a name collision on a later gauge) is not mistaken for a complete one. Note it keys on the
            // prefix, not the source: two distinct fallback sources sharing one registry need different
            // prefixes (the fallback-wide gauges have no `source` label), else the second would no-op.
            if (registry.getSingleMetric(`${prefix}_switches`)) return

            new Gauge({
                name: `${prefix}_active`,
                help: 'Currently active fallback source (1 = active, 0 = standby)',
                labelNames: ['source'],
                registers: [registry],
                collect() {
                    for (let s of source.metrics().sources) this.set({source: s.name}, s.active ? 1 : 0)
                },
            })

            new Gauge({
                name: `${prefix}_source_health`,
                help:
                    'Per-source trinary health (1 for the current state, 0 otherwise). The unhealthy ' +
                    'row carries the cause as `check`/`reason`/`code` labels (empty otherwise); the ' +
                    'full detail incl. the request is in logs, never a label.',
                labelNames: ['source', 'state', 'check', 'reason', 'code'],
                registers: [registry],
                collect() {
                    // Reset so a previous scrape's cause labels (e.g. an old `code`) don't linger as
                    // stale series once the source recovers or fails for a different reason.
                    this.reset()
                    for (let s of source.metrics().sources) {
                        for (let state of HEALTH_STATES) {
                            // Only the current, unhealthy state row gets cause labels.
                            let c = state === 'unhealthy' ? s.cause : undefined
                            this.set(
                                {
                                    source: s.name,
                                    state,
                                    check: c?.check ?? '',
                                    reason: c?.reason ?? '',
                                    code: c?.code != null ? String(c.code) : '',
                                },
                                s.health === state ? 1 : 0,
                            )
                        }
                    }
                },
            })

            new Gauge({
                name: `${prefix}_lag_blocks`,
                help:
                    'Delivery lag: the best height another source claims, minus the last block the ' +
                    'stream served (includes a slow consumer)',
                registers: [registry],
                collect() {
                    this.set(source.metrics().lag)
                },
            })

            new Gauge({
                name: `${prefix}_source_lag_blocks`,
                help:
                    'Source lag: the best height another source claims, minus the height the active ' +
                    'source claims or, if higher, the last block it delivered. For observation only: the lag ' +
                    'failover compares the claims themselves',
                registers: [registry],
                collect() {
                    this.set(source.metrics().sourceLag)
                },
            })

            new Gauge({
                name: `${prefix}_source_refusals`,
                help:
                    'Requests each source refused in a row (rate limit, authorisation, JSON-RPC limit or ' +
                    'missing method) since it last delivered a batch; a source that keeps refusing may not ' +
                    'be able to serve this indexer at all',
                labelNames: ['source'],
                registers: [registry],
                collect() {
                    this.reset()
                    for (let s of source.metrics().sources) this.set({source: s.name}, s.refusals ?? 0)
                },
            })

            new Gauge({
                name: `${prefix}_source_served_height`,
                help: 'Highest block each source delivered on the current stream (verified by the data)',
                labelNames: ['source'],
                registers: [registry],
                collect() {
                    this.reset()
                    for (let s of source.metrics().sources) {
                        if (s.servedHeight != null) this.set({source: s.name}, s.servedHeight)
                    }
                },
            })

            new Gauge({
                name: `${prefix}_source_claimed_height`,
                help: 'Height each source last claimed it can serve, for the current stream kind (unverified)',
                labelNames: ['source'],
                registers: [registry],
                collect() {
                    this.reset()
                    for (let s of source.metrics().sources) {
                        if (s.claimedHeight != null) this.set({source: s.name}, s.claimedHeight)
                    }
                },
            })

            new Gauge({
                name: `${prefix}_staleness_ms`,
                help: 'Duration the active source has had a batch request outstanding (ms)',
                registers: [registry],
                collect() {
                    this.set(source.metrics().staleness)
                },
            })

            new Gauge({
                name: `${prefix}_chain_stalled`,
                help: 'Whether every source is stuck at the same head (1 = stalled)',
                registers: [registry],
                collect() {
                    this.set(source.metrics().chainStalled ? 1 : 0)
                },
            })

            new Gauge({
                name: `${prefix}_pace_verdict`,
                help:
                    'While the stream is behind: the verdict on the last judged span of waiting on the ' +
                    'active source (1), with the reason it was too slow, if it was. keeping_up, ' +
                    'consumer_too_slow, slowdown_allowed, no_better_source or failed_over; shortfall ' +
                    'no_delivery, slower_than_chain or too_slow_for_pipeline. No series while the ' +
                    'stream keeps near the tip.',
                labelNames: ['verdict', 'shortfall'],
                registers: [registry],
                collect() {
                    this.reset()
                    let p = source.metrics().pace
                    if (p) this.set({verdict: p.verdict, shortfall: p.shortfall ?? ''}, 1)
                },
            })

            new Gauge({
                name: `${prefix}_pace_blocks_per_second`,
                help:
                    'The rates behind the last pace verdict: source (blocks per second of waiting on it), ' +
                    'chain, consumer (blocks per second of its own time) and needed (what the source ' +
                    'has to supply for the stream to keep up).',
                labelNames: ['rate'],
                registers: [registry],
                collect() {
                    this.reset()
                    let r = source.metrics().pace?.rates
                    if (!r) return
                    this.set({rate: 'source'}, r.source)
                    this.set({rate: 'chain'}, r.chain)
                    if (r.consumer != null) this.set({rate: 'consumer'}, r.consumer)
                    this.set({rate: 'needed'}, r.needed)
                },
            })

            // Gauge, not Counter (set to an absolute snapshot on scrape), so it carries no
            // `_total` suffix — that suffix is reserved for Counters by Prometheus convention.
            new Gauge({
                name: `${prefix}_switches`,
                help: 'Cumulative number of fallback source switches',
                registers: [registry],
                collect() {
                    this.set(source.metrics().switchCount)
                },
            })
        },
    }
}
