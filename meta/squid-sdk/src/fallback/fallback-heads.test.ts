import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import {batch, type StreamFn, MockSource, fallback, hang} from './test-util'

describe('FallbackDataSource — getHead delegation', () => {
    it('delegates to the active source and fails over on error', async () => {
        let noop: StreamFn = async function* () {}
        let s0 = new MockSource(noop, {
            head: async () => {
                throw new Error('down')
            },
        })
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1])

        expect(await fb.getHead()).toEqual({number: 7, hash: '0x7'})
    })

    it.each(['getHead', 'getFinalizedHead'] as const)(
        '%s times out an active RPC endpoint that accepts a connection but never responds',
        async (method) => {
            let noop: StreamFn = async function* () {}
            let s0 = new MockSource(noop, {
                // The RPC connection is accepted, but the endpoint never sends a response.
                head: () => new Promise<BlockRef>(() => {}),
            })
            let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
            let fb = fallback([s0, s1], {activeHeadTimeoutMs: 20, livenessFailThreshold: 1})

            expect(await fb[method]()).toEqual({number: 7, hash: '0x7'})
            expect(fb.metrics().sources[0].cause).toMatchObject({check: 'liveness', reason: 'timeout'})
        },
        1000,
    )

    it('fails a hung active head over only after livenessFailThreshold consecutive timeouts', async () => {
        let noop: StreamFn = async function* () {}
        let s0calls = 0
        let s0 = new MockSource(noop, {
            head: () => {
                s0calls++
                return new Promise<BlockRef>(() => {})
            },
        })
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1], {activeHeadTimeoutMs: 20, livenessFailThreshold: 2})

        expect(await fb.getHead()).toEqual({number: 7, hash: '0x7'})
        // The first timeout is retried on the same source (a blip); the second condemns it.
        expect(s0calls).toBe(2)
        expect(fb.metrics().sources[0]).toMatchObject({
            health: 'unhealthy',
            cause: {check: 'liveness', reason: 'timeout'},
        })
    }, 1000)

    it('a single active-head timeout followed by a response does not fail the source over', async () => {
        let noop: StreamFn = async function* () {}
        let s0calls = 0
        let s0 = new MockSource(noop, {
            head: () => (s0calls++ === 0 ? new Promise<BlockRef>(() => {}) : Promise.resolve({number: 5, hash: '0x5'})),
        })
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1], {activeHeadTimeoutMs: 20, livenessFailThreshold: 2})

        expect(await fb.getHead()).toEqual({number: 5, hash: '0x5'})
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
    }, 1000)

    // The active source's head request queues behind its own batch requests, so it may legitimately
    // take far longer than an idle standby's poll. The standby bound must not apply to it.
    it('a slow-but-alive active head is not bound by the standby headPollTimeoutMs', async () => {
        let noop: StreamFn = async function* () {}
        let s0 = new MockSource(noop, {
            head: () => new Promise<BlockRef>((resolve) => setTimeout(() => resolve({number: 5, hash: '0x5'}), 100)),
        })
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1], {headPollTimeoutMs: 20, livenessFailThreshold: 1})

        expect(await fb.getHead()).toEqual({number: 5, hash: '0x5'})
        expect(await fb.getFinalizedHead()).toEqual({number: 5, hash: '0x5'})
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
    }, 2000)

    // Copilot finding on #620: when a timeout lasts at least `cooldownMs`, the first condemned source
    // cools down while the second is still timing out, and selection restarted at index 0, so
    // A and B alternated forever and the healthy C was never tried.
    it('reaches a healthy third source past two hung ones even when the timeout outlasts the cooldown', async () => {
        let noop: StreamFn = async function* () {}
        let calls = [0, 0]
        let hang = (i: number) => () => {
            calls[i]++
            return new Promise<BlockRef>(() => {})
        }
        let s0 = new MockSource(noop, {head: hang(0)})
        let s1 = new MockSource(noop, {head: hang(1)})
        let s2 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1, s2], {activeHeadTimeoutMs: 30, cooldownMs: 10, livenessFailThreshold: 2})

        expect(await fb.getHead()).toEqual({number: 7, hash: '0x7'})
        expect(calls).toEqual([2, 2])
    }, 2000)

    it('activeHeadTimeoutMs: null disables the active-head guard', async () => {
        let noop: StreamFn = async function* () {}
        let s0 = new MockSource(noop, {head: () => new Promise<BlockRef>(() => {})})
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1], {activeHeadTimeoutMs: null, livenessFailThreshold: 1})

        let pending = Symbol('pending')
        let winner = await Promise.race([fb.getHead(), new Promise((r) => setTimeout(() => r(pending), 100))])
        expect(winner).toBe(pending)
    }, 1000)

    it('treats a head-fetch failure as liveness (a single blip does not condemn the source)', async () => {
        let noop: StreamFn = async function* () {}
        let calls = 0
        // Fails the first head fetch, then recovers — a transient blip below the liveness threshold.
        let s0 = new MockSource(noop, {
            head: async () => {
                if (++calls === 1) throw new Error('blip')
                return {number: 5, hash: '0x5'}
            },
        })
        let s1 = new MockSource(noop, {head: async () => ({number: 7, hash: '0x7'})})
        let fb = fallback([s0, s1])

        // Retried on s0 (still eligible below the threshold) rather than failed over to s1...
        expect(await fb.getHead()).toEqual({number: 5, hash: '0x5'})
        // ...and the blip left s0 usable for streaming, not unhealthy + in cooldown.
        expect(fb.health[0].state).not.toBe('unhealthy')
    })

    it('records a liveness pass on a successful head query, so non-consecutive blips do not condemn it', async () => {
        let noop: StreamFn = async function* () {}
        let seq = [
            () => {
                throw new Error('blip')
            },
            () => ({number: 5, hash: '0x5'}),
            () => {
                throw new Error('blip')
            },
            () => ({number: 6, hash: '0x6'}),
        ]
        let k = 0
        let s0 = new MockSource(noop, {head: async () => seq[Math.min(k++, seq.length - 1)]()})
        let s1 = new MockSource(noop, {head: async () => ({number: 99, hash: '0x99'})})
        let fb = fallback([s0, s1], {livenessFailThreshold: 2, cooldownMs: 60_000})

        expect(await fb.getHead()).toEqual({number: 5, hash: '0x5'}) // blip, then success on s0
        // The success must reset s0's consecutive-liveness-fail counter, so the later blip counts as
        // #1 again (not #2) — s0 stays eligible and serves the next head instead of being condemned
        // and forcing a failover to s1. Pre-fix (no pass recorded) the second blip trips the threshold.
        expect(await fb.getHead()).toEqual({number: 6, hash: '0x6'})
        expect(fb.health[0].state).not.toBe('unhealthy')
    })

    it('throws AllSourcesDown after the timeout when every source fails its head fetch', async () => {
        let noop: StreamFn = async function* () {}
        let down = () => {
            throw new Error('down')
        }
        let s0 = new MockSource(noop, {head: down})
        let s1 = new MockSource(noop, {head: down})
        // livenessFailThreshold 1 → the first head failure condemns each source, so after both fail
        // nothing is eligible and delegateHead hits the shared all-down path (via selectActive).
        let fb = fallback([s0, s1], {
            allDownTimeoutMs: 0,
            allDownPollMs: 1,
            livenessFailThreshold: 1,
            cooldownMs: 60_000,
        })

        await expect(fb.getHead()).rejects.toThrowError(/all fallback data sources/)
    })
})
