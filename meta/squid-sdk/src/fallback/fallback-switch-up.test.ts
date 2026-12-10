import type {BlockBatch, BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {type TestBlock, MockSource, batch, blk, fallback, numbers, healthOf} from './fallback.test-util'

/**
 * Eager switch-up back to a more-preferred source: which claim it is judged by, and the probation
 * a candidate serves before it is taken (`switchUpProbationMs`).
 */
describe('FallbackDataSource — switch-up', () => {
    it('judges a candidate by its last answered head when its latest head request failed', async () => {
        // s0 is parked at block 0 (a dataset without real-time data). It answers once, then its head
        // requests start failing (timeouts, 529s). A failed request says nothing about how far it
        // got: it must not be reclaimed onto a frontier it cannot serve.
        let answering = true
        let s0 = new MockSource(
            async function* (_req, call): AsyncGenerator<BlockBatch<TestBlock>> {
                if (call === 0) throw new Error('s0 down')
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {
                head: async (): Promise<BlockRef> => {
                    if (answering) return {number: 0, hash: '0x'}
                    throw new Error('head request timed out')
                },
            },
        )
        let s1 = new MockSource(async function* (req) {
            yield batch(Array.from({length: 20}, (_, k) => blk(req.from + k)))
            for (let n = req.from + 20; n <= req.to!; n++) yield batch([blk(n)])
        })
        let now = 0
        let fb = fallback([s0, s1], {
            switchUpProbationMs: 0,
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            livenessFailThreshold: 100, // the failing polls must not condemn it: this is about its claim
            clock: () => now,
        })
        let it = fb.getStream({from: 1, to: 24})[Symbol.asyncIterator]()
        let got = numbers((await it.next()).value!.blocks) // 1..20 from s1; s0 failed internally
        now = 1000 // past the cooldown
        for (let k = 0; k < 3; k++) healthOf(fb, 0).onLivenessPass()
        got.push(...numbers((await it.next()).value!.blocks)) // the boundary records s0's claim: 0
        answering = false
        for (let n = await it.next(); !n.done; n = await it.next()) got.push(...numbers(n.value.blocks))

        expect(got).toEqual(Array.from({length: 24}, (_, k) => k + 1))
        expect(s0.calls).toHaveLength(1) // never reclaimed
        expect(fb.metrics().activeIndex).toBe(1)
    })

    describe('probation', () => {
        /**
         * s0 is a real-time source that failed and recovered; s1 serves meanwhile, one block per
         * batch, 2 s apart. `s0Head` is what s0 answers; `reclaimedAt` is when the stream moved back.
         */
        function setup(probationMs: number, s0Head: (now: number) => number) {
            let now = 0
            let reclaimedAt: number | undefined
            let s0 = new MockSource(
                async function* (req, call): AsyncGenerator<BlockBatch<TestBlock>> {
                    if (call === 0) throw new Error('s0 down')
                    reclaimedAt ??= now
                    for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
                },
                {head: async () => ({number: s0Head(now), hash: '0x'})},
            )
            let s1 = new MockSource(
                async function* (req) {
                    for (let n = req.from; n <= req.to!; n++) {
                        now += 2000
                        yield batch([blk(n)])
                    }
                },
                {head: async () => ({number: 1000, hash: '0x'})},
            )
            let fb = fallback([s0, s1], {
                switchUpProbationMs: probationMs,
                maxLagBlocks: 10,
                maxStalenessMs: null,
                paceWindowMs: null,
                headTtlMs: 0,
                cooldownMs: 1000,
                livenessRecoverThreshold: 1,
                clock: () => now,
            })
            return {fb, s0, s1, clock: () => now, reclaimedAt: () => reclaimedAt}
        }

        it('reclaims a candidate only once it has qualified for switchUpProbationMs without a break', async () => {
            let {fb, reclaimedAt} = setup(10_000, () => 1000)
            let got: number[] = []
            for await (let b of fb.getStream({from: 101, to: 130})) got.push(...numbers(b.blocks))

            expect(got).toEqual(Array.from({length: 30}, (_, k) => k + 101))
            // s0 is back (cooldown over, one good poll) and qualifies at the first boundary, at 2 s;
            // it is taken at the first boundary 10 s after that.
            expect(reclaimedAt()).toBe(12_000)
            expect(fb.metrics().activeIndex).toBe(0)
        })

        it('starts the probation over when the candidate falls back during it', async () => {
            // s0 drops more than maxLagBlocks below the frontier at 10 s (a step it had landed at the
            // tip, say), and is back at 12 s: its probation restarts from there.
            let {fb, reclaimedAt} = setup(10_000, (now) => (now === 10_000 ? 0 : 1000))
            for await (let _ of fb.getStream({from: 101, to: 130})) {
            }
            expect(reclaimedAt()).toBe(22_000)
        })

        it('switches up at once with switchUpProbationMs: 0', async () => {
            let {fb, reclaimedAt} = setup(0, () => 1000)
            for await (let _ of fb.getStream({from: 101, to: 130})) {
            }
            expect(reclaimedAt()).toBe(2000)
        })

        it('keeps a new stream on the source the last one drove while the more-preferred one is on probation', async () => {
            // The batch processor opens a new stream after every chain reorganisation: it must not
            // carry the stream up to a source switch-up is still watching.
            let {fb, s0, s1, reclaimedAt} = setup(60_000, () => 1000)
            for await (let b of fb.getStream({from: 1, to: 5})) {
            }
            expect(fb.metrics().activeIndex).toBe(1)
            let s1Calls = s1.calls.length

            let got: number[] = []
            for await (let b of fb.getStream({from: 6, to: 8})) got.push(...numbers(b.blocks))
            expect(got).toEqual([6, 7, 8])
            expect(s1.calls).toHaveLength(s1Calls + 1) // read from s1
            expect(s0.calls).toHaveLength(1)
            expect(reclaimedAt()).toBeUndefined()
        })

        it('does not delay a failover: a stream whose source failed takes a candidate on probation', async () => {
            let now = 0
            let s0 = new MockSource(
                async function* (req, call): AsyncGenerator<BlockBatch<TestBlock>> {
                    if (call === 0) throw new Error('s0 down')
                    for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
                },
                {head: async () => ({number: 1000, hash: '0x'})},
            )
            let s1 = new MockSource(
                async function* (req): AsyncGenerator<BlockBatch<TestBlock>> {
                    now += 2000
                    yield batch([blk(req.from)])
                    now += 2000
                    yield batch([blk(req.from + 1)])
                    throw new Error('s1 connection reset')
                },
                {head: async () => ({number: 1000, hash: '0x'})},
            )
            let fb = fallback([s0, s1], {
                switchUpProbationMs: 600_000,
                maxLagBlocks: 10,
                maxStalenessMs: null,
                headTtlMs: 0,
                cooldownMs: 1000,
                livenessRecoverThreshold: 1,
                allDownPollMs: 1,
                clock: () => now,
            })
            let got: number[] = []
            for await (let b of fb.getStream({from: 1, to: 6})) got.push(...numbers(b.blocks))
            expect(got).toEqual([1, 2, 3, 4, 5, 6])
            expect(s0.calls.length).toBeGreaterThanOrEqual(2) // taken over from s1 at block 3
            expect(s0.calls[1].from).toBe(3)
        })
    })

    describe('on a fast chain', () => {
        /**
         * Base-like: 5 blocks a second. s0 recovered and its head trails the chain by 3 blocks, but
         * a claim cached for `headTtlMs` (5 s) is ~25 blocks old, more than `maxLagBlocks` (10)
         * below the frontier. s1 serves one block per batch, 200 ms apart, at the chain tip.
         */
        function setup(probationMs: number) {
            let now = 0
            let tip = () => 1000 + Math.floor(now / 200)
            let reclaimedAt: number | undefined
            let s0Heads = 0
            let s0 = new MockSource(
                async function* (req, call): AsyncGenerator<BlockBatch<TestBlock>> {
                    if (call === 0) throw new Error('s0 down')
                    reclaimedAt ??= now
                    for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
                },
                {
                    head: async () => {
                        s0Heads += 1
                        return {number: tip() - 3, hash: '0x'}
                    },
                },
            )
            let s1 = new MockSource(
                async function* (req) {
                    for (let n = req.from; n <= req.to!; n++) {
                        now += 200
                        yield batch([blk(n)])
                    }
                },
                {head: async () => ({number: tip(), hash: '0x'})},
            )
            let fb = fallback([s0, s1], {
                switchUpProbationMs: probationMs,
                maxLagBlocks: 10,
                maxStalenessMs: null,
                paceWindowMs: null,
                headTtlMs: 5000,
                cooldownMs: 1000,
                livenessRecoverThreshold: 1,
                clock: () => now,
            })
            return {fb, reclaimedAt: () => reclaimedAt, s0Heads: () => s0Heads}
        }

        it('re-checks a candidate whose cached claim is too old to qualify, and reclaims it', async () => {
            let {fb, reclaimedAt} = setup(0)
            for await (let _ of fb.getStream({from: 1001, to: 1200})) {
            }
            expect(reclaimedAt()).toBeDefined()
            expect(reclaimedAt()!).toBeLessThan(10_000)
            expect(fb.metrics().activeIndex).toBe(0)
        })

        it('keeps a re-check verdict until the next one is due, so probation runs through', async () => {
            // 12 s of probation spans more than two re-check intervals (headTtlMs).
            let {fb, reclaimedAt} = setup(12_000)
            for await (let _ of fb.getStream({from: 1001, to: 1200})) {
            }
            expect(reclaimedAt()).toBeDefined()
            expect(reclaimedAt()!).toBeLessThan(25_000)
        })

        it('re-checks at most once per headTtlMs', async () => {
            let {fb, s0Heads} = setup(600_000) // never reclaimed in this run
            for await (let _ of fb.getStream({from: 1001, to: 1200})) {
            }
            // 200 boundaries in 40 s: cached polls and re-checks, each at most once per 5 s.
            expect(s0Heads()).toBeLessThanOrEqual(2 * (40_000 / 5000) + 2)
        })
    })
})
