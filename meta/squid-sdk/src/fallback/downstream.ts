/**
 * What the chain-specific fallback builders (`evm/fallback`, `solana/fallback`) share: turning the
 * downstream source configs into ranked sources, and those into the fallback. Each builder keeps
 * only what is chain-specific: how a Portal, an RPC and a custom source are built from the shared
 * query.
 */
import type {BlockRef, DataSource} from '@subsquid/util-internal-data-source'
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

/** An `rpc` config's client options, without its tags and with the fallback's defaults (see `withFallbackRpcDefaults`). */
export function rpcOptions<T extends {url: string; requestTimeout?: number; retryAttempts?: number; retryTimeouts?: boolean; retrySchedule?: number[]}>(
    config: DownstreamTag & T,
): T {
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
