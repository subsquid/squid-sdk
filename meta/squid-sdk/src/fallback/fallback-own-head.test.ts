import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import {type TestBlock, blk, batch, MockSource, fallback, collect, numbers, healthOf} from './fallback.test-util'

describe('FallbackDataSource — a primary that stops at its own head (dataset without real-time data)', () => {
    it('fails over once the stream has read a lagging primary to within maxLagBlocks of its head', async () => {
        // s0 claims 2 while the chain is at 1000. Once the stream is within maxLagBlocks of s0's
        // head (at block 1 already), s0 has nothing more worth waiting for: s1 serves the rest.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([blk(2)])
                for (let i = 0; i < 20; i++) yield batch([])
            },
            {head: async () => ({number: 2, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(2)
                for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 1_000, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 1, to: 3})))).toEqual([1, 2, 3])
        expect(fb.metrics().activeIndex).toBe(1)
    })

    it('does not switch back up to a recovered primary whose head is behind the frontier', async () => {
        // s0 is healthy again but its head (0) is below what s1 already committed: reclaiming it
        // would park the stream on a source with nothing to serve. s1 keeps serving.
        let s0 = new MockSource(
            async function* (_req, call) {
                if (call === 0) throw new Error('s0 down')
                for (let i = 0; i < 20; i++) yield batch([])
            },
            {head: async () => ({number: 0, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2)])
            yield batch([blk(3)])
            yield batch([blk(4)])
        })
        let now = 0
        let fb = fallback([s0, s1], {
            maxLagBlocks: null,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            clock: () => now,
        })
        let it = fb.getStream({from: 1, to: 4})[Symbol.asyncIterator]()
        let got = numbers((await it.next()).value.blocks) // [1] from s1; s0 failed internally
        expect(got).toEqual([1])

        now = 1000 // past the cooldown
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()
        expect(fb.metrics().sources[0].health).toBe('healthy')

        for (let n = await it.next(); !n.done; n = await it.next()) got.push(...numbers(n.value.blocks))
        expect(got).toEqual([1, 2, 3, 4])
        expect(s0.calls).toHaveLength(1) // never reclaimed while behind
    })
})

describe('FallbackDataSource — a primary that stops at its own head: edge cases', () => {
    it('does not fail over a finalized stream idle at the finalized head', async () => {
        // Every source's latest head (1000) is ahead of the finalized head (936). An empty batch at
        // the finalized head must not count as lagging against those unfinalized heads.
        let heads = {
            head: async () => ({number: 1000, hash: '0x'}),
            finalizedHead: async () => ({number: 936, hash: '0x'}),
        }
        let s0 = new MockSource(async function* () {
            yield batch([blk(936)])
            for (let i = 0; i < 5; i++) yield batch([])
        }, heads)
        let s1 = new MockSource(async function* () {}, heads)
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getFinalizedStream({from: 936})))).toEqual([936])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s1.calls).toHaveLength(0)
    })

    it("fails a finalized stream over when the idle primary is behind the others' finalized heads", async () => {
        // The finalized-stream variant of the parked primary: s0 stops at finalized block 2, s1 is
        // finalized up to 100_000. Compared against finalized heads, s0 is lagging, and the stream
        // has read it to within maxLagBlocks of its head after block 1.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([blk(2)])
                for (let i = 0; i < 20; i++) yield batch([])
            },
            {head: async () => ({number: 2, hash: '0x'}), finalizedHead: async () => ({number: 2, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(2)
                for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
            },
            {
                head: async () => ({number: 100_100, hash: '0x'}),
                finalizedHead: async () => ({number: 100_000, hash: '0x'}),
            },
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 60_000,
            finalizedLagGraceMs: 0,
        })

        expect(numbers(await collect(fb.getFinalizedStream({from: 1, to: 3})))).toEqual([1, 2, 3])
        expect(fb.metrics().activeIndex).toBe(1)
    })

    it('fails a parked finalized stream over only once the lag outlasts finalizedLagGraceMs', async () => {
        let now = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                for (let i = 0; i < 20; i++) {
                    now += 10_000 // each empty long-poll takes 10 s
                    yield batch([])
                }
            },
            {head: async () => ({number: 1, hash: '0x'}), finalizedHead: async () => ({number: 1, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(2)
                expect(now).toBeGreaterThanOrEqual(60_000)
                yield batch([blk(2)])
            },
            {head: async () => ({number: 1000, hash: '0x'}), finalizedHead: async () => ({number: 900, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1e9,
            clock: () => now,
        })

        expect(numbers(await collect(fb.getFinalizedStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(1)
    })

    it('keeps a finalized primary through a finality step another source reported first', async () => {
        // Finality advances by 32 blocks; the standby reports the step one poll before the primary
        // delivers it. That is not a stuck primary, so it must keep serving.
        let standbyFinalized = 100
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)]) // at the finalized tip: the lag trigger arms
                standbyFinalized = 132 // the standby sees the next epoch first
                yield batch([])
                yield batch([blk(132)])
            },
            {head: async () => ({number: 140, hash: '0x'}), finalizedHead: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: 140, hash: '0x'}),
            finalizedHead: async () => ({number: standbyFinalized, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getFinalizedStream({from: 100, to: 132})))).toEqual([100, 132])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s1.calls).toHaveLength(0)
    })

    it('reports the head of the source the stream is driving, not of a recovered parked primary', async () => {
        // s0 is parked at 100 and fails over to s1 (head 30_000). Once s0's cooldown ends it is
        // eligible again, but its head would make the processor think it is at the tip.
        let now = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)])
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* () {
                yield batch([blk(101)])
                yield batch([blk(102)])
            },
            {head: async () => ({number: 30_000, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        let it = fb.getStream({from: 100, to: 102})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([100]) // s0 read to its head: failed over
        expect(numbers((await it.next()).value.blocks)).toEqual([101]) // from s1
        expect(fb.metrics().activeIndex).toBe(1)

        now = 1000 // s0's cooldown is over: eligible again
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
        expect((await fb.getHead()).number).toBe(30_000)
    })

    it('retries the streaming source through a head blip instead of reporting the parked primary', async () => {
        let now = 0
        let blips = 1
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)])
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* () {
                yield batch([blk(101)])
                yield batch([blk(102)])
            },
            {
                head: async () => {
                    if (blips-- > 0) throw new Error('transient')
                    return {number: 30_000, hash: '0x'}
                },
            },
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        let it = fb.getStream({from: 100, to: 102})[Symbol.asyncIterator]()
        await it.next() // [100] from s0
        await it.next() // empty: s0 idle, failed over
        expect(numbers((await it.next()).value.blocks)).toEqual([101]) // from s1

        now = 1000
        blips = 1 // one transient failure on the streaming source's head
        expect((await fb.getHead()).number).toBe(30_000)
    })

    it('keeps the grace timer through transient failures of the idle confirmation', async () => {
        // A finalized primary parked at its head from the start (never armed at the tip). Every other
        // own-head request fails; those boundaries must not restart the grace period.
        let now = 0
        let headCalls = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                for (let i = 0; i < 20; i++) {
                    now += 10_000
                    yield batch([])
                }
            },
            {
                head: async () => ({number: 1, hash: '0x'}),
                finalizedHead: async () => {
                    if (headCalls++ % 2 === 1) throw new Error('transient')
                    return {number: 1, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(2)
                yield batch([blk(2)])
            },
            {head: async () => ({number: 1000, hash: '0x'}), finalizedHead: async () => ({number: 900, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1e9,
            activeHeadTimeoutMs: null,
            clock: () => now,
        })

        expect(numbers(await collect(fb.getFinalizedStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(1)
        expect(now).toBeLessThanOrEqual(100_000)
    })

    it('starts a new grace period after the lag reference was unavailable', async () => {
        // Lag first exceeds the threshold at t=0, then the standby cannot be polled while the primary
        // catches up. A later step at t=70 s is a new episode and must get its own grace period.
        let now = 0
        let standby: () => Promise<BlockRef> = async () => ({number: 132, hash: '0x'})
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)])
                yield batch([]) // lag 32 seen at t=0: grace starts
                standby = async () => {
                    throw new Error('standby down')
                }
                now = 70_000
                yield batch([blk(132)]) // no reference here
                standby = async () => ({number: 164, hash: '0x'})
                yield batch([]) // new lag at t=70 s: must not fail over at once
                yield batch([blk(164)])
            },
            {head: async () => ({number: 200, hash: '0x'}), finalizedHead: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: 200, hash: '0x'}),
            finalizedHead: () => standby(),
        })
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 0,
            livenessFailThreshold: 100,
            clock: () => now,
        })

        expect(numbers(await collect(fb.getFinalizedStream({from: 100, to: 164})))).toEqual([100, 132, 164])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s1.calls).toHaveLength(0)
    })

    it('does not ask the active source for its head once the lag trigger is armed', async () => {
        // At the tip the trigger is armed already, so an empty batch cannot change the outcome.
        let headCalls = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                for (let i = 0; i < 20; i++) yield batch([])
                yield batch([blk(2)])
            },
            {
                head: async () => {
                    headCalls++
                    return {number: 2, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 2, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(headCalls).toBe(0)
    })

    it('lets the next source backfill after leaving an idle one (the idle signal is not latched)', async () => {
        // s0 stops at 100; s1 is a source with more history (head 10_000) that is still backfilling
        // far below the reference head of s2. Only s0 should be failed over.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)])
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(101)
                yield batch([blk(101)])
                yield batch([blk(102)])
                yield batch([blk(103)])
            },
            {head: async () => ({number: 10_000, hash: '0x'})},
        )
        let s2 = new MockSource(async function* () {}, {head: async () => ({number: 1_000_000, hash: '0x'})})
        let fb = fallback([s0, s1, s2], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 60_000,
            preferPrimary: 'onFailureOnly',
        })

        expect(numbers(await collect(fb.getStream({from: 100, to: 103})))).toEqual([100, 101, 102, 103])
        expect(fb.metrics().activeIndex).toBe(1)
        expect(s2.calls).toHaveLength(0)
    })

    it('does not treat a finality-only batch during catch-up as idle', async () => {
        // Some sources emit empty, finality-only batches while still backfilling. s0's own head
        // (500) is far above what it has delivered, so it is not idle and must keep serving.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([], {number: 1, hash: '0x1'})
                yield batch([blk(2)])
            },
            {head: async () => ({number: 500, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 1_000_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s1.calls).toHaveLength(0)
    })

    it('does not ask the active source for its head when the lag trigger is disabled', async () => {
        let headCalls = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([])
                yield batch([blk(2)])
            },
            {
                head: async () => {
                    headCalls++
                    return {number: 2, hash: '0x'}
                },
            },
        )
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null, headTtlMs: 0})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(headCalls).toBe(0)
    })

    it('does not ask the only source for its head: there is nothing to fail over to', async () => {
        // A single source never has an independent reference, so idleness cannot matter. A hung
        // head request must not hold up the blocks that follow the empty batch.
        let headCalls = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([])
                yield batch([blk(2)])
            },
            {
                head: () => {
                    headCalls++
                    return new Promise<BlockRef>(() => {}) // hangs
                },
            },
        )
        let fb = fallback([s0], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, activeHeadTimeoutMs: null})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(headCalls).toBe(0)
    }, 2000)

    it('reclaims a recovered primary that trails the frontier by less than maxLagBlocks', async () => {
        // A real-time primary whose polled head is one block behind the active source must still be
        // reclaimed: the lag trigger would not fail it over at that distance either.
        let s0 = new MockSource(
            async function* (req, call) {
                if (call === 0) throw new Error('s0 down')
                expect(req.from).toBe(2)
                yield batch([blk(2)])
                yield batch([blk(3)])
            },
            {head: async () => ({number: 0, hash: '0x'})}, // frontier is 1 when it is polled
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2, '0x2-s1')])
            yield batch([blk(3, '0x3-s1')])
        })
        let now = 0
        let fb = fallback([s0, s1], {
            switchUpProbationMs: 0,
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            clock: () => now,
        })
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        let hashes = (await it.next()).value.blocks.map((b: TestBlock) => b.header.hash) // [0x1] from s1

        now = 1000
        for (let k = 0; k < 3; k++) healthOf(fb, 0).onLivenessPass()

        for (let n = await it.next(); !n.done; n = await it.next())
            hashes.push(...n.value.blocks.map((b) => b.header.hash))
        expect(hashes).toEqual(['0x1', '0x2', '0x3']) // reclaimed s0 after block 1
        expect(s0.calls).toHaveLength(2)
    })

    it('switches up to a caught-up source even when a more-preferred one is behind', async () => {
        // s0 (head 0) and s1 (head 1000) both recover while s2 serves. s0 is behind the frontier,
        // so the switch-up must land on s1, not stall on s0 or skip recovery altogether.
        let s0 = new MockSource(
            async function* (_req, call) {
                if (call === 0) throw new Error('s0 down')
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {head: async () => ({number: 0, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req, call) {
                if (call === 0) throw new Error('s1 down')
                expect(req.from).toBe(2)
                yield batch([blk(2)])
                yield batch([blk(3)])
            },
            {head: async () => ({number: 1000, hash: '0x'})},
        )
        let s2 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2, '0x2-s2')])
            yield batch([blk(3, '0x3-s2')])
        })
        let now = 0
        let fb = fallback([s0, s1, s2], {
            switchUpProbationMs: 0,
            maxLagBlocks: null,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            clock: () => now,
        })
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        let got = numbers((await it.next()).value.blocks)
        expect(got).toEqual([1]) // from s2

        now = 1000
        for (let i of [0, 1]) for (let k = 0; k < 3; k++) healthOf(fb, i).onLivenessPass()

        let hashes: string[] = []
        for (let n = await it.next(); !n.done; n = await it.next())
            hashes.push(...n.value.blocks.map((b) => b.header.hash))
        expect(hashes).toEqual(['0x2', '0x3']) // served by s1
        expect(s0.calls).toHaveLength(1)
    })

    it('does not fall back to a source switch-up passed over when its target fails at once', async () => {
        // As above, but s1 fails again as soon as it is switched up to. s0, which the switch-up
        // passed over because it is behind the frontier, stays out of that failover sweep: the
        // stream goes back to s2. The next delivered batch ends the sweep.
        let s0 = new MockSource(
            async function* (_req, call) {
                if (call === 0) throw new Error('s0 down')
                for (let i = 0; i < 5; i++) yield batch([])
            },
            {head: async () => ({number: 0, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (_req, call) {
                if (call >= 0) throw new Error(`s1 down (${call})`)
                yield batch([])
            },
            {head: async () => ({number: 1000, hash: '0x'})},
        )
        let s2 = new MockSource(async function* (req) {
            for (let n = req.from; n <= 3; n++) yield batch([blk(n, `0x${n}-s2`)])
        })
        let now = 0
        let fb = fallback([s0, s1, s2], {
            switchUpProbationMs: 0,
            maxLagBlocks: null,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1000,
            livenessFailThreshold: 100,
            clock: () => now,
        })
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([1]) // from s2

        now = 1000
        for (let i of [0, 1]) for (let k = 0; k < 3; k++) healthOf(fb, i).onLivenessPass()

        let hashes: string[] = []
        for (let n = await it.next(); !n.done; n = await it.next())
            hashes.push(...n.value.blocks.map((b) => b.header.hash))
        expect(s1.calls).toHaveLength(2) // switched up to, and failed
        expect(s0.calls).toHaveLength(1) // never tried again
        expect(hashes).toEqual(['0x2-s2', '0x3-s2'])
    })
})

describe('FallbackDataSource — a primary whose head lags the chain', () => {
    // The chain makes a block a second. s1 follows it; s0 claims `lagBy` blocks less and delivers
    // up to its own claim, one batch per second. The consumer takes `consumerMs` per batch.
    async function lagging(opts: {lagBy: number; from: number; jumpAt?: number; jump?: number; consumerMs?: number}) {
        let now = 0
        let extra = 0
        let tip = () => 1000 + Math.floor(now / 1000) + extra
        let s0 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 1000
                    if (opts.jumpAt != null && now === opts.jumpAt) extra += opts.jump!
                    let blocks: TestBlock[] = []
                    while (n <= tip() - opts.lagBy && blocks.length < 100) blocks.push(blk(n++))
                    yield batch(blocks)
                }
            },
            {head: async () => ({number: tip() - opts.lagBy, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 1000
                    let blocks: TestBlock[] = []
                    while (n <= tip()) blocks.push(blk(n++))
                    yield batch(blocks)
                }
            },
            {head: async () => ({number: tip(), hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            headTtlMs: 0,
            cooldownMs: 1e9,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        let last = opts.from - 1
        let leftAt: {now: number; frontier: number} | undefined
        for await (let b of fb.getStream({from: opts.from})) {
            if (fb.metrics().activeIndex === 1) {
                leftAt = {now, frontier: last}
                break
            }
            if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
            now += opts.consumerMs ?? 0
            if (now > 3_600_000) break
        }
        return {fb, leftAt, tip}
    }

    it('fails over on lag as soon as the stream has read a source that lags but keeps advancing', async () => {
        // s0 lags by 100 blocks and keeps up with the chain at that distance: its batches are never
        // empty, and the stream is never near the tip. Once the stream has read it, it is left.
        let r = await lagging({lagBy: 100, from: 800})
        expect(r.fb.metrics().sources[0].cause?.reason).toBe('lag')
        expect(r.leftAt!.now).toBeLessThan(10_000)
    })

    it('keeps a lagging source while the stream works through a backlog on it', async () => {
        // At t=5 s the chain jumps 2000 blocks; s0 then lags it by 50. The consumer is slow (100
        // blocks per 4 s), so the stream falls far behind both. s0 is left only once the stream
        // has read it to within maxLagBlocks of its head, not as soon as it is behind.
        let r = await lagging({lagBy: 50, from: 1000, jumpAt: 5000, jump: 2000, consumerMs: 3000})
        expect(r.fb.metrics().sources[0].cause?.reason).toBe('lag')
        let s0Head = r.tip() - 50
        expect(r.leftAt!.frontier).toBeGreaterThanOrEqual(s0Head - 10 - 100) // within one batch of it
        expect(r.leftAt!.now).toBeGreaterThan(60_000)
    })
})

describe('FallbackDataSource — head requests to a lagging source with a backlog', () => {
    it('asks the active source for its head once per headTtlMs while the stream works through it', async () => {
        // s0 claims 50 blocks less than s1 (it lags), and the stream is 5000 blocks below s0's head:
        // a batch of 100 blocks a second. Nothing is decided on s0's claim while it has that much to
        // give, so the cached claim is enough: no fresh request at every batch.
        let now = 0
        let tip = () => 10_000 + Math.floor(now / 1000)
        let s0Heads = 0
        let s0 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 1000
                    yield batch(Array.from({length: 100}, () => blk(n++)))
                }
            },
            {
                head: async () => {
                    s0Heads++
                    return {number: tip() - 50, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: tip(), hash: '0x'})})
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            headTtlMs: 5000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })

        let batches = 0
        for await (let _ of fb.getStream({from: 4950})) {
            if (++batches >= 30) break
        }
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s0Heads).toBeLessThanOrEqual(30 / 5 + 1)
    })
})
