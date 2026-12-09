/**
 * What every chain's fallback builder must do alike: the same fluent surface, the same policy and
 * capability-probe defaults, the same per-type wiring of downstream sources. Run against each
 * chain's builder, so the chains cannot drift apart.
 *
 * The `expectTypeOf` assertions are no-ops at runtime: `npm run test:types` checks them.
 */
import type {Block as EvmBlock, EVMDataSource, FieldSelection as EvmFieldSelection} from '@subsquid/evm-stream'
import type {Block as SolanaBlock, FieldSelection as SolanaFieldSelection} from '@subsquid/solana-stream'
import {afterEach, beforeEach, describe, expect, expectTypeOf, it, vi} from 'vitest'

import {EvmFallbackDataSourceBuilder} from '../evm/fallback/builder'
import {SolanaFallbackDataSourceBuilder} from '../solana/fallback/builder'
import {type CapabilityProbeOptions, makeCapabilityProbe} from './capability'
import {FallbackDataSource} from './fallback'
import {DEFAULT_POLICY, type FallbackPolicy} from './policy'

/** The surface both chains' builders share, so one test body can drive either. */
interface AnyFallbackBuilder {
    setDownstreamSources(sources: any[]): this
    setPolicy(policy: FallbackPolicy): this
    setCapabilityProbe(probe: boolean | CapabilityProbeOptions): this
    setFields(fields: object): AnyFallbackBuilder
    build(): FallbackDataSource<any>
}

const {rpcCalls} = vi.hoisted(() => ({rpcCalls: [] as {chain: string; config: any}[]}))

function stubSource(): any {
    return {getFinalizedStream() {}, getFinalizedHead() {}, getStream() {}, getHead() {}}
}

// The real loaders `require` the chain's RPC stack, which vitest cannot resolve to the .ts source.
vi.mock('../evm/fallback/load-rpc-stream', () => ({
    loadRpcStream: () => ({
        evmRpcStream: (config: any) => {
            rpcCalls.push({chain: 'evm', config})
            return stubSource()
        },
    }),
}))
vi.mock('../solana/fallback/load-rpc-stream', () => ({
    loadRpcStream: () => ({
        solanaRpcStream: (config: any) => {
            rpcCalls.push({chain: 'solana', config})
            return stubSource()
        },
    }),
}))
vi.mock('./capability', async (importOriginal) => {
    let mod = await importOriginal<typeof import('./capability')>()
    return {...mod, makeCapabilityProbe: vi.fn(mod.makeCapabilityProbe)}
})

const chains: {chain: string; make: () => AnyFallbackBuilder; portalUrl: string}[] = [
    {
        chain: 'evm',
        make: () => new EvmFallbackDataSourceBuilder(),
        portalUrl: 'https://portal.sqd.dev/datasets/ethereum-mainnet',
    },
    {
        chain: 'solana',
        make: () => new SolanaFallbackDataSourceBuilder(),
        portalUrl: 'https://portal.sqd.dev/datasets/solana-mainnet',
    },
]

describe.each(chains)('$chain fallback builder', ({chain, make, portalUrl}) => {
    beforeEach(() => {
        rpcCalls.length = 0
        vi.mocked(makeCapabilityProbe).mockClear()
    })
    afterEach(() => vi.mocked(makeCapabilityProbe).mockClear())

    it('returns the same builder from every fluent setter', () => {
        let b = make()
        expect(b.setDownstreamSources([{type: 'rpc', url: 'https://a.example'}])).toBe(b)
        expect(b.setPolicy({cooldownMs: 1})).toBe(b)
        expect(b.setCapabilityProbe(false)).toBe(b)
        expect(b.setFields({})).toBe(b)
    })

    it('uses the default policy unless one is set, and hands a set one to the fallback', () => {
        let sources = [{type: 'rpc', url: 'https://a.example'}]
        expect(make().setDownstreamSources(sources).setCapabilityProbe(false).build().policy).toEqual(DEFAULT_POLICY)

        let fb = make()
            .setDownstreamSources(sources)
            .setPolicy({cooldownMs: 1234, maxLagBlocks: 7})
            .setCapabilityProbe(false)
            .build()
        expect(fb.policy).toEqual({...DEFAULT_POLICY, cooldownMs: 1234, maxLagBlocks: 7})
    })

    it('keeps the sources, policy and probe set before setFields', () => {
        let fb = make()
            .setDownstreamSources([{type: 'rpc', url: 'https://a.example', name: 'kept'}])
            .setPolicy({cooldownMs: 99})
            .setCapabilityProbe(false)
            .setFields({})
            .build()
        expect(fb.metrics().sources.map((s) => s.name)).toEqual(['kept'])
        expect(fb.policy.cooldownMs).toBe(99)
        expect(makeCapabilityProbe).not.toHaveBeenCalled()
    })

    it('attaches the capability probe to every source by default, with default options', () => {
        make()
            .setDownstreamSources([
                {type: 'rpc', url: 'https://a.example'},
                {type: 'rpc', url: 'https://b.example'},
            ])
            .build()
        expect(makeCapabilityProbe).toHaveBeenCalledTimes(2)
        expect(vi.mocked(makeCapabilityProbe).mock.calls.map((c) => c[1])).toEqual([undefined, undefined])
    })

    it('passes capability probe options through, and attaches none when the probe is off', () => {
        make()
            .setDownstreamSources([{type: 'rpc', url: 'https://a.example'}])
            .setCapabilityProbe({timeoutMs: 5})
            .build()
        expect(vi.mocked(makeCapabilityProbe).mock.calls.map((c) => c[1])).toEqual([{timeoutMs: 5}])

        vi.mocked(makeCapabilityProbe).mockClear()
        make()
            .setDownstreamSources([{type: 'rpc', url: 'https://a.example'}])
            .setCapabilityProbe(false)
            .build()
        expect(makeCapabilityProbe).not.toHaveBeenCalled()
    })

    it("builds each source with its type's constructor, in order, naming them `${type}-${index}`", () => {
        let customCalls = 0
        let fb = make()
            .setDownstreamSources([
                {type: 'portal', url: portalUrl},
                {type: 'rpc', url: 'https://a.example'},
                {
                    type: 'custom',
                    buildSource() {
                        customCalls += 1
                        return stubSource()
                    },
                },
            ])
            .setCapabilityProbe(false)
            .build()
        expect(fb).toBeInstanceOf(FallbackDataSource)
        expect(fb.metrics().sources.map((s) => s.name)).toEqual(['portal-0', 'rpc-1', 'custom-2'])
        expect(rpcCalls.map((c) => c.chain)).toEqual([chain])
        expect(customCalls).toBe(1)
    })

    it('throws actionable errors for no sources and for a portal/rpc source without a url', () => {
        expect(() => make().build()).toThrow('No downstream sources — call setDownstreamSources([...])')
        expect(() =>
            make()
                .setDownstreamSources([{type: 'portal'} as any])
                .build(),
        ).toThrow("portal fallback source requires a 'url' (the portal dataset endpoint)")
        expect(() =>
            make()
                .setDownstreamSources([{type: 'rpc'} as any])
                .build(),
        ).toThrow("rpc fallback source requires a 'url' (the JSON-RPC endpoint)")
    })
})

describe('fallback builder types', () => {
    it('keeps the fluent methods typed as the chain builder', () => {
        let evm = new EvmFallbackDataSourceBuilder()
        expectTypeOf(evm.setDownstreamSources([])).toEqualTypeOf<EvmFallbackDataSourceBuilder>()
        expectTypeOf(evm.setPolicy({})).toEqualTypeOf<EvmFallbackDataSourceBuilder>()
        expectTypeOf(evm.setCapabilityProbe(true)).toEqualTypeOf<EvmFallbackDataSourceBuilder>()
        let evmFields = {log: {topics: true}} satisfies EvmFieldSelection
        let evmTyped = evm.setFields(evmFields)
        expectTypeOf(evmTyped).toEqualTypeOf<EvmFallbackDataSourceBuilder<typeof evmFields>>()
        expectTypeOf(evmTyped.addLog({})).toEqualTypeOf<EvmFallbackDataSourceBuilder<typeof evmFields>>()
        expectTypeOf(evmTyped.build).returns.toEqualTypeOf<FallbackDataSource<EvmBlock<typeof evmFields>>>()
        expectTypeOf<Parameters<typeof evm.setDownstreamSources>[0][number]>()
            .extract<{type: 'custom'}>()
            .toHaveProperty('buildSource')
            .returns.toEqualTypeOf<EVMDataSource<any>>()

        let sol = new SolanaFallbackDataSourceBuilder()
        expectTypeOf(sol.setPolicy({})).toEqualTypeOf<SolanaFallbackDataSourceBuilder>()
        let solFields = {instruction: {data: true}} satisfies SolanaFieldSelection
        let solTyped = sol.setFields(solFields)
        expectTypeOf(solTyped).toEqualTypeOf<SolanaFallbackDataSourceBuilder<typeof solFields>>()
        expectTypeOf(solTyped.setCapabilityProbe(false)).toEqualTypeOf<
            SolanaFallbackDataSourceBuilder<typeof solFields>
        >()
        expectTypeOf(solTyped.build).returns.toEqualTypeOf<FallbackDataSource<SolanaBlock<typeof solFields>>>()
    })
})
