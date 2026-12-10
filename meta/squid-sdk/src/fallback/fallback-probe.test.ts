import {describe, expect, it} from 'vitest'

import type {ProbeResult} from './capability'
import {capabilityFailure, classifyError} from './diagnostics'
import {FallbackDataSource} from './fallback'
import {type TestBlock, MockSource, batch, blk, ranked, wait} from './fallback.test-util'

/**
 * A standby's capability probe that could not get an answer (rate limited, overloaded) against one
 * that got "cannot serve this": only the second condemns the standby.
 */
describe('FallbackDataSource — a standby whose capability probe fails', () => {
    function scenario(probe: () => Promise<ProbeResult>) {
        let now = 0
        let probes: number[] = []
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= req.to!; n++) {
                    now += 1000
                    yield batch([blk(n)])
                }
            },
            {head: async () => ({number: 1000, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 1000, hash: '0x'})})
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                ranked(s0, 's0'),
                {name: 's1', source: s1, probeCapability: () => (probes.push(now), probe())},
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {cooldownMs: 5000, headTtlMs: 0, maxStalenessMs: null, clock: () => now},
        })
        let run = async (blocks: number) => {
            let states: string[] = []
            for await (let _ of fb.getStream({from: 1, to: blocks})) {
                await wait(0) // let the fire-and-forget probe settle
                states.push(fb.metrics().sources[1].health)
            }
            return states
        }
        return {fb, probes, run}
    }

    it('keeps a rate-limited standby eligible, and probes it again only after cooldownMs', async () => {
        let rateLimited = Object.assign(new Error('Got 429'), {name: 'HttpError', response: {status: 429}})
        let {probes, run} = scenario(async () => ({ok: false, cause: classifyError('liveness', rateLimited)}))
        let states = await run(20)

        expect(states).not.toContain('unhealthy')
        // Probed at the first boundary, then once per cooldown, not at every standby poll.
        expect(probes.length).toBeGreaterThanOrEqual(3)
        for (let k = 1; k < probes.length; k++) expect(probes[k] - probes[k - 1]).toBeGreaterThanOrEqual(5000)
    })

    it("counts a rate-limited probe as a refusal of the stream's requests, unlike a head poll", async () => {
        let rateLimited = Object.assign(new Error('Got 429'), {name: 'HttpError', response: {status: 429}})
        let {fb, probes, run} = scenario(async () => ({ok: false, cause: classifyError('liveness', rateLimited)}))
        await run(20)

        expect(probes.length).toBeGreaterThanOrEqual(3)
        expect(fb.metrics().sources[1].refusals).toBe(probes.length)
    })

    it('condemns a standby whose probe says it cannot serve the query', async () => {
        let {probes, run} = scenario(async () => ({ok: false, cause: capabilityFailure('trace_block not supported')}))
        let states = await run(3)

        expect(probes).toHaveLength(1)
        expect(states[states.length - 1]).toBe('unhealthy')
    })

    it('treats a custom probe that throws a transient error as a liveness failure', async () => {
        let {run} = scenario(async () => {
            throw Object.assign(new Error('Got 503'), {name: 'HttpError', response: {status: 503}})
        })
        expect(await run(10)).not.toContain('unhealthy')
    })
})
