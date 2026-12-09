/**
 * What the chain-specific fallback builders (`evm/fallback`, `solana/fallback`) share: the settings
 * they collect ({@link FallbackSourcesConfig}), dispatching each downstream source config to the
 * chain's Portal or RPC constructor (or the config's own `buildSource`), ranking the sources, and
 * building the fallback over them. Each chain keeps only what is chain-specific: its config types,
 * how a Portal and an RPC source are built from the shared query ({@link ChainSources}), and its
 * optional RPC peers.
 */
import type {BlockRef, DataSource} from '@subsquid/util-internal-data-source'
import type {RangeRequestList} from '@subsquid/util-internal-range'
import assert from 'assert'

import {withFallbackPortalRetries, withFallbackRpcDefaults} from '../rpc-retries'
import {type CapabilityProbeOptions, makeCapabilityProbe} from './capability'
import {FallbackDataSource} from './fallback'
import type {FallbackPolicy} from './policy'
import type {RankedSource} from './pool'

/** The tags every downstream source config carries next to its own options. */
export interface DownstreamTag {
    type: string
    /** Defaults to `` `${type}-${index}` `` in metrics and logs. */
    name?: string
}

/**
 * A `portal` config's client options, without its tags and with the fallback's retry budget (see
 * `withFallbackPortalRetries`). Checked at runtime too: a config can come from untyped code.
 */
export function portalOptions<T extends {url: string; http?: unknown}>(config: DownstreamTag & T): T {
    let {type, name, ...options} = config
    assert(options.url, "portal fallback source requires a 'url' (the portal dataset endpoint)")
    return withFallbackPortalRetries(options as unknown as T)
}

/** The client options a `portal` config carries next to its tags. */
type PortalOptionsLike = {url: string; http?: unknown}

/** The client options an `rpc` config carries next to its tags. */
type RpcOptionsLike = {
    url: string
    requestTimeout?: number
    retryAttempts?: number
    retryTimeouts?: boolean
    retrySchedule?: number[]
}

/** An `rpc` config's client options, without its tags and with the fallback's defaults (see `withFallbackRpcDefaults`). */
export function rpcOptions<T extends RpcOptionsLike>(config: DownstreamTag & T): T {
    let {type, name, ...options} = config
    assert(options.url, "rpc fallback source requires a 'url' (the JSON-RPC endpoint)")
    return withFallbackRpcDefaults(options as unknown as T)
}

/**
 * The fallback's ranked sources, in the order of `configs`: each built by `build`, named, and given
 * the generic capability probe unless `capabilityProbe` is `false`.
 */
export function rankSources<C extends DownstreamTag, B>(
    configs: readonly C[],
    build: (config: C) => DataSource<B>,
    capabilityProbe: boolean | CapabilityProbeOptions,
): RankedSource<B>[] {
    assert(configs.length > 0, 'No downstream sources — call setDownstreamSources([...])')
    return configs.map((config, i) => {
        let source = build(config)
        let probeCapability =
            capabilityProbe === false
                ? undefined
                : makeCapabilityProbe(source, capabilityProbe === true ? undefined : capabilityProbe)
        return {name: config.name ?? `${config.type}-${i}`, source, probeCapability}
    })
}

/** A block with a header, as both chains' streams deliver it. */
interface HeaderBlock {
    header: {number: number; hash: string}
}

/**
 * The fallback data source over `configs`, each built by `build` and ranked as {@link rankSources}
 * says, its blocks located by their header.
 */
export function buildFallback<C extends DownstreamTag, B extends HeaderBlock>(o: {
    configs: readonly C[]
    build: (config: C) => DataSource<B>
    capabilityProbe: boolean | CapabilityProbeOptions
    policy: FallbackPolicy | undefined
}): FallbackDataSource<B> {
    return new FallbackDataSource<B>({
        sources: rankSources(o.configs, o.build, o.capabilityProbe),
        getBlockRef: (b): BlockRef => ({number: b.header.number, hash: b.header.hash}),
        policy: o.policy,
    })
}

/**
 * A downstream source config as every chain accepts it: a Portal dataset, a JSON-RPC endpoint (each
 * with the chain's client options `P` / `R`), or a custom source built from the shared query by its
 * own `buildSource`. The chains export their own, documented, names for these.
 */
export type DownstreamConfig<P, R, Fields, Request> =
    | ({type: 'portal'; name?: string} & P)
    | ({type: 'rpc'; name?: string} & R)
    | {
          type: 'custom'
          name?: string
          buildSource(fields: Fields, requests: RangeRequestList<Request>): DataSource<any>
      }

/**
 * How one chain builds its Portal and RPC sources from the fallback's shared field selection and
 * (already merged) requests. The options come without the `type`/`name` tags and with the
 * fallback's retry and timeout defaults applied.
 */
export interface ChainSources<P, R, Fields, Request, B> {
    portal(options: P, fields: Fields, requests: RangeRequestList<Request>): DataSource<B>
    rpc(options: R, fields: Fields, requests: RangeRequestList<Request>): DataSource<B>
}

/** Build one downstream source from its config, applying the shared field selection + query. */
function buildDownstream<P extends PortalOptionsLike, R extends RpcOptionsLike, Fields, Request, B>(
    config: DownstreamConfig<P, R, Fields, Request>,
    chain: ChainSources<P, R, Fields, Request, B>,
    fields: Fields,
    requests: RangeRequestList<Request>,
): DataSource<B> {
    switch (config.type) {
        case 'portal':
            return chain.portal(portalOptions<P>(config), fields, requests)
        case 'rpc':
            return chain.rpc(rpcOptions<R>(config), fields, requests)
        case 'custom':
            return config.buildSource(fields, requests)
    }
}

/**
 * The settings a chain's fallback builder collects next to its query: the downstream sources, the
 * policy and the capability probe. A builder holds one and delegates its setters to it, as it has
 * to extend its chain's query builder.
 */
export class FallbackSourcesConfig<P extends PortalOptionsLike, R extends RpcOptionsLike, Fields, Request> {
    sources: readonly DownstreamConfig<P, R, Fields, Request>[] = []
    policy?: FallbackPolicy
    capabilityProbe: boolean | CapabilityProbeOptions = true

    /**
     * The fallback over the configured sources, each built by `chain` from the shared query. `F` is
     * the builder's narrowed field selection, which types the blocks `B`.
     */
    build<F extends Fields, B extends HeaderBlock>(
        chain: ChainSources<P, R, F, Request, B>,
        fields: F,
        requests: RangeRequestList<Request>,
    ): FallbackDataSource<B> {
        return buildFallback({
            configs: this.sources,
            build: (config) => buildDownstream(config, chain, fields, requests),
            capabilityProbe: this.capabilityProbe,
            policy: this.policy,
        })
    }
}

/**
 * Require a chain's RPC stack through `load`, translating a missing optional peer named in `peers`
 * into an actionable error (see {@link translateMissingPeer}). `load` is the chain's own literal
 * `require`, so the path resolves relative to the chain's module.
 */
export function requireRpcStack<T>(load: () => T, peers: readonly string[]): T {
    try {
        return load()
    } catch (e) {
        throw translateMissingPeer(e, peers)
    }
}

/**
 * The error to throw when loading a chain's RPC stack failed: an actionable one when the cause is
 * a missing optional peer, named in `peers` (matched by its exact quoted name, so a `MODULE_NOT_FOUND`
 * for another module, or any other fault on load, passes through unchanged rather than being masked
 * as "peers missing").
 */
export function translateMissingPeer(e: unknown, peers: readonly string[]): unknown {
    let err = e as NodeJS.ErrnoException
    if (err?.code === 'MODULE_NOT_FOUND' && peers.some((p) => err.message.includes(`'${p}'`))) {
        let names = peers.map((p) => `'${p}'`).join(' and ')
        return new Error(
            `An 'rpc' fallback source requires the optional peer dependencies ${names}. ` +
                "Install them, or use only 'portal' sources.",
        )
    }
    return err
}
