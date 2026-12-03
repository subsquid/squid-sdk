import type {PortalClientOptions} from '@subsquid/portal-client'
import {type Block, DataSourceBuilder, type DataRequest, type EVMDataSource, type FieldSelection} from '@subsquid/evm-stream'
import type {BlockRef} from '@subsquid/util-internal-data-source'
import type {RangeRequestList} from '@subsquid/util-internal-range'
import assert from 'assert'

import {EvmQueryBuilder} from '../query-builder'
import type {EvmRpcOptions} from '../rpc'
import {type CapabilityProbeOptions, makeCapabilityProbe} from '../../fallback/capability'
import {FallbackDataSource, type RankedSource} from '../../fallback/fallback'
import type {FallbackPolicy} from '../../fallback/policy'
import {loadRpcStream} from './load-rpc-stream'
import {DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE, withFallbackPortalRetries} from '../../rpc-retries'

/**
 * Default per-request timeout for `rpc` fallback members (the legacy `EvmBatchProcessor` default).
 * Stays below the fallback's `activeHeadTimeoutMs` default, so the client's own error fires first.
 */
const DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS = 30_000
/**
 * Default retries for `rpc` fallback members: a dropped connection, a rate limit or a failing
 * gateway is retried twice (1 s, then 3 s later: DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE) before the source is
 * failed over, while a timeout is not retried (`retryTimeouts: false`). A single dropped connection
 * would otherwise mark the source unhealthy for the whole cooldown.
 */
const DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS = 2

const evmBlockRef = (b: Block<any>): BlockRef => ({number: b.header.number, hash: b.header.hash})

/** A SQD Network Portal source — the same options as `DataSourceBuilder#setPortal` (`url`, …). */
export type EvmPortalSourceConfig = {type: 'portal'; name?: string} & PortalClientOptions

/** A JSON-RPC source (with an optional per-network preset and overrides). */
export type EvmRpcSourceConfig = {type: 'rpc'; name?: string} & EvmRpcOptions

/**
 * A custom source — the escape hatch. Its {@link buildSource} is handed the fallback's shared field
 * selection + requests, exactly like `portal`/`rpc` sources, so it can build a matching source. A
 * source that doesn't use them (e.g. wrapping an already-built one) may ignore its arguments — but
 * then it is on you to keep it consistent with the others, or output depends on which is active.
 */
export interface EvmCustomSourceConfig {
    type: 'custom'
    name?: string
    buildSource(fields: FieldSelection, requests: RangeRequestList<DataRequest>): EVMDataSource<any>
}

/**
 * A downstream source in an EVM fallback, given as a plain tagged config object. The field selection
 * and query are defined **once** on the {@link EvmFallbackDataSourceBuilder} and applied to every
 * source, so they all fetch the same data (and produce identical output no matter which one is
 * active). `name` is optional — sources default to `` `${type}-${index}` `` in metrics/logs.
 */
export type EvmFallbackSourceConfig = EvmPortalSourceConfig | EvmRpcSourceConfig | EvmCustomSourceConfig

/**
 * Fluent builder for an EVM fallback data source, shaped like `@subsquid/evm-stream`'s
 * `DataSourceBuilder`: define the field selection + query **once** here (`setFields`, `addLog`, …),
 * list the ordered downstream sources via {@link setDownstreamSources}, and `build()` a
 * `FallbackDataSource<Block<F>>` — a drop-in for a single `EVMDataSource<F>`. `setFields` infers the
 * block type `F`, so field access is fully typed.
 *
 * @example
 * const source = new EvmFallbackDataSourceBuilder()
 *     .setDownstreamSources([
 *         {type: 'portal', url: 'https://portal.sqd.dev/datasets/ethereum-mainnet'},
 *         {type: 'rpc', url: RPC_URL, network: 'ethereum-mainnet'},
 *     ])
 *     .setFields({log: {topics: true, data: true}})
 *     .addLog({where: {address: [CONTRACT], topic0: [TRANSFER]}, range: {from: 10_000_000}})
 *     .build()
 */
export class EvmFallbackDataSourceBuilder<F extends FieldSelection = {}> extends EvmQueryBuilder {
    private downstream: EvmFallbackSourceConfig[] = []
    private policy?: FallbackPolicy
    private capabilityProbe: boolean | CapabilityProbeOptions = true

    /**
     * The ordered list of downstream sources, most-preferred first — the fallback drives the first
     * healthy one and fails over (and back up) as health changes. Each entry is a plain tagged config
     * object; the shared field selection + query (`setFields`/`addLog`/…) is applied to every source,
     * so they all fetch identical data.
     *
     * - `{type: 'portal', url}` — a SQD Network Portal dataset (same options as `DataSourceBuilder#setPortal`).
     * - `{type: 'rpc', url, network?}` — a JSON-RPC endpoint; set `network` to a known slug/chainId to
     *   enable block validation + trace/debug method tuning ({@link EvmRpcSourceConfig}). Requests
     *   time out after 30 s by default (`requestTimeout`; `0` disables), so a hung endpoint errors and
     *   fails over instead of stalling.
     *
     *   **An `rpc` source needs headroom:** it must serve the indexer's full request rate on its own,
     *   with room to catch up after a failover. An endpoint that rate-limits the stream's requests
     *   (as free public endpoints do) or refuses a method the query needs keeps being failed over
     *   instead of carrying the stream; such a source is reported in a warning and in the
     *   `sqd_fallback_source_refusals` gauge.
     * - `{type: 'custom', buildSource}` — the escape hatch ({@link EvmCustomSourceConfig}).
     *
     * `name` is optional on each entry and defaults to `` `${type}-${index}` `` in metrics/logs.
     *
     * @example
     * .setDownstreamSources([
     *     {type: 'portal', url: 'https://portal.sqd.dev/datasets/ethereum-mainnet'},
     *     {type: 'rpc', url: process.env.RPC_URL!, network: 'ethereum-mainnet'},
     * ])
     */
    setDownstreamSources(sources: EvmFallbackSourceConfig[]): this {
        this.downstream = sources
        return this
    }

    /** Failover/switch-up policy (lag/staleness thresholds, cooldowns, …). Defaults are sensible. */
    setPolicy(policy: FallbackPolicy): this {
        this.policy = policy
        return this
    }

    /**
     * Attach a generic capability probe to every source (default `true`): a source counts as
     * `healthy` only once it confirms it can serve the configured data at the indexing frontier —
     * catching a reachable-but-incapable node (trace/`debug_` disabled, pruned state) before a
     * switch-up promotes it. Pass `false` to govern health by liveness alone, or `{timeoutMs}` to
     * tune the probe.
     */
    setCapabilityProbe(probe: boolean | CapabilityProbeOptions): this {
        this.capabilityProbe = probe
        return this
    }

    /** Configure the set of fetched fields — infers the block type `F` for `build()`. */
    setFields<T extends FieldSelection>(fields: T): EvmFallbackDataSourceBuilder<T> {
        this.fields = fields
        return this as unknown as EvmFallbackDataSourceBuilder<T>
    }

    /** Build one downstream source from its config, applying the shared field selection + query. */
    private buildDownstream(cfg: EvmFallbackSourceConfig, fields: F, requests: RangeRequestList<DataRequest>): EVMDataSource<F> {
        switch (cfg.type) {
            case 'portal': {
                let {type, name, ...portal} = cfg
                assert(portal.url, "portal fallback source requires a 'url' (the portal dataset endpoint)")
                // Drive a fresh canonical Portal builder — never wrap it. The requests are already merged
                // (by getRequests()); re-adding them via addQuery is safe because DataSourceBuilder merges
                // again internally and the ranges are disjoint, so that re-merge is a no-op.
                // A fallback must hear of a lost Portal within seconds, not minutes: see
                // DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS.
                let builder = new DataSourceBuilder().setPortal(withFallbackPortalRetries(portal)).setFields(fields)
                for (let req of requests) builder.addQuery(req)
                return builder.build()
            }
            case 'rpc': {
                let {type, name, ...options} = cfg
                assert(options.url, "rpc fallback source requires a 'url' (the JSON-RPC endpoint)")
                // Lazy: this is the only point that touches the optional @subsquid/evm-rpc peer.
                // Unlike a standalone RPC source, a fallback member must never wait forever on a
                // request: a hung request would never error (so never fail over) and would hold one of
                // the client's capacity slots for good. Default a request timeout unless set explicitly.
                let requestTimeout = options.requestTimeout ?? DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS
                // Retry what fails fast, so a dropped connection does not cost a failover; never a
                // timeout, which already cost `requestTimeout` and would delay the failover as much again.
                let retryAttempts = options.retryAttempts ?? DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS
                let retryTimeouts = options.retryTimeouts ?? false
                // Pause long enough for a rate limit to clear: see DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE.
                let retrySchedule = options.retrySchedule ?? [...DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE]
                return loadRpcStream().evmRpcStream({
                    ...options,
                    requestTimeout,
                    retryAttempts,
                    retryTimeouts,
                    retrySchedule,
                    fields,
                    requests,
                })
            }
            case 'custom':
                return cfg.buildSource(fields, requests)
        }
    }

    /** Build the fallback data source. Requires at least one downstream source. */
    build(): FallbackDataSource<Block<F>> {
        assert(this.downstream.length > 0, 'No downstream sources — call setDownstreamSources([...])')

        let fields = this.fields as F
        let requests = this.getRequests()

        let ranked: RankedSource<Block<F>>[] = this.downstream.map((cfg, i) => {
            let source = this.buildDownstream(cfg, fields, requests)
            let probeCapability =
                this.capabilityProbe === false
                    ? undefined
                    : makeCapabilityProbe(source, this.capabilityProbe === true ? undefined : this.capabilityProbe)
            return {name: cfg.name ?? `${cfg.type}-${i}`, source, probeCapability}
        })

        return new FallbackDataSource<Block<F>>({sources: ranked, getBlockRef: evmBlockRef, policy: this.policy})
    }
}
