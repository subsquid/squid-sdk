import type {BlockBatch, BlockRef, StreamRequest} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import type {FallbackPolicy} from './policy'
import {type TestBlock, MockSource, batch, blk, fallback, wait} from './fallback.test-util'

/**
 * The active source's own head request is on the stream's batch path: the boundary waits for it.
 * It queues behind the source's batch requests and may take up to `activeHeadTimeoutMs`, so a
 * backfill must not ask it at every boundary.
 */
describe("FallbackDataSource — the active source's head request on the batch path", () => {
    /**
     * A clocked world: the chain makes one block per second, starting at block 1000. The primary
     * supplies one block per batch after `supplyMs`; its head takes `headMs` of the clock and
     * answers with the tip. The second source claims the tip at once.
     */
    function world(o: {headMs: number; supplyMs: number; policy?: FallbackPolicy}) {
        let now = 0
        let tip = () => 1000 + Math.floor(now / 1000)
        let headCalls = 0
        let s0 = new MockSource(
            async function* (req: StreamRequest): AsyncGenerator<BlockBatch<TestBlock>> {
                for (let n = req.from; ; n++) {
                    now += o.supplyMs
                    yield batch([blk(n)])
                }
            },
            {
                head: async (): Promise<BlockRef> => {
                    headCalls++
                    now += o.headMs
                    return {number: tip(), hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(
            async function* (req) {
                yield batch([blk(req.from)])
            },
            {head: async () => ({number: tip(), hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            paceWindowMs: 5000,
            maxStalenessMs: 180_000,
            cooldownMs: 600_000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
            ...o.policy,
        })
        return {fb, s1, now: () => now, tip, headCalls: () => headCalls}
    }

    async function read(w: ReturnType<typeof world>, from: number, batches: number) {
        let frontier = 0
        let n = 0
        for await (let b of w.fb.getStream({from})) {
            if (b.blocks.length) frontier = b.blocks[b.blocks.length - 1].header.number
            if (w.fb.metrics().activeIndex !== 0) break
            if (++n >= batches) break
        }
        return {frontier, lag: w.tip() - frontier}
    }

    it('asks it once in a backfill, however slow its head', async () => {
        // 900 blocks behind, the source supplies 10 blocks/s. Each head request takes 20 s, more
        // than `headTtlMs`: asked at every boundary, the stream would fall ever further behind.
        let w = world({headMs: 20_000, supplyMs: 100})
        let r = await read(w, 100, 300)

        expect(w.headCalls()).toBe(1) // its first answer shows the backlog; nothing more is needed
        expect(r.lag).toBeLessThan(900) // catching up
        expect(w.now()).toBeLessThan(60_000)
        expect(w.fb.metrics().activeIndex).toBe(0)
    })

    it('does not hold a backfill for a head that keeps failing (real time)', async () => {
        // The head never answers: it fails after 300 ms. The stream must not wait for it at every
        // boundary, nor once per `headTtlMs`.
        let headCalls = 0
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {
                head: async () => {
                    headCalls++
                    await wait(300)
                    throw new Error('head request timed out')
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 100_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, headTtlMs: 100, preferPrimary: 'onFailureOnly'})
        let t0 = Date.now()
        let n = 0
        for await (let _ of fb.getStream({from: 1})) if (++n >= 50) break
        let ms = Date.now() - t0

        expect(ms).toBeLessThan(400) // one awaited failure at most, not one per boundary
        expect(headCalls).toBeLessThanOrEqual(2)
        expect(fb.metrics().activeIndex).toBe(0)
    })

    it('does not hold a backfill for a slow head that answers (real time)', async () => {
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {
                head: async () => {
                    await wait(300)
                    return {number: 100_000, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 100_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, headTtlMs: 100, preferPrimary: 'onFailureOnly'})
        let t0 = Date.now()
        let n = 0
        for await (let _ of fb.getStream({from: 1})) if (++n >= 50) break

        expect(Date.now() - t0).toBeLessThan(600) // the first answer only
    })

    it('still asks it once the stream has read the source to within maxLagBlocks of its last answer', async () => {
        // The source claims 20 blocks it has and stops there; the others claim far more. Once the
        // stream is within `maxLagBlocks` of the source's last answer, the source has run dry for
        // the lag trigger: the boundary asks for its current claim, which says it is behind.
        let now = 0
        let headCalls = 0
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= 120; n++) {
                    now += 100
                    yield batch([blk(n)])
                }
                while (true) {
                    now += 1000
                    yield batch([])
                }
            },
            {
                head: async () => {
                    headCalls++
                    return {number: 120, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 5000, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {maxLagBlocks: 10, clock: () => now, preferPrimary: 'onFailureOnly'})
        let seen: number[] = []
        for await (let b of fb.getStream({from: 100})) {
            seen.push(...b.blocks.map((x) => x.header.number))
            if (fb.metrics().activeIndex === 1 || seen.length > 200) break
        }

        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().sources[0].cause?.reason).toBe('lag')
        expect(seen.slice(0, 11)).toEqual(Array.from({length: 11}, (_, i) => 100 + i)) // to 110
        expect(headCalls).toBeGreaterThanOrEqual(2) // the first answer, and the current one near it
    })

    it("counts the boundary's wait for the source's head as time waited on the source", async () => {
        // The stream is at block 899. The source claims 905 and returns only empty batches, each
        // after 1 s; its head takes 20 s. The other source claims 912: the stream is more than
        // maxLagBlocks behind it, the source's claim is within maxLagBlocks of the stream (no
        // backlog), so its current claim decides and the boundary waits for it once per headTtlMs.
        // Those waits are the source's: the pace window (60 s) fills with them, and the source is
        // failed over long before 60 empty batches.
        let now = 0
        let s0 = new MockSource(
            async function* () {
                while (true) {
                    now += 1000
                    yield batch([])
                }
            },
            {
                head: async () => {
                    now += 20_000
                    return {number: 905, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 912, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            paceWindowMs: 60_000,
            maxStalenessMs: 180_000,
            cooldownMs: 600_000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        let batches = 0
        for await (let _ of fb.getStream({from: 900})) {
            if (fb.metrics().activeIndex === 1 || ++batches > 200) break
        }

        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
        expect(batches).toBeLessThan(30) // waits on the head counted; 60 batches without them
    })

    /** Real time: a source whose batches take 2 ms, every `emptyEvery`-th one empty. */
    function realtime(o: {headMs: number; headOk: boolean; emptyEvery?: number; headTtlMs: number}) {
        let headCalls = 0
        let s0 = new MockSource(
            async function* (req) {
                let k = 0
                for (let n = req.from; ; ) {
                    await wait(2)
                    if (o.emptyEvery && ++k % o.emptyEvery === 0) yield batch([])
                    else yield batch([blk(n++)])
                }
            },
            {
                head: async () => {
                    headCalls++
                    await wait(o.headMs)
                    if (!o.headOk) throw new Error('head request timed out')
                    return {number: 100_000, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 100_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, headTtlMs: o.headTtlMs, preferPrimary: 'onFailureOnly'})
        return {fb, headCalls: () => headCalls}
    }

    async function time(w: ReturnType<typeof realtime>, batches = 60) {
        let t0 = Date.now()
        let n = 0
        for await (let _ of w.fb.getStream({from: 1})) if (++n >= batches) break
        return Date.now() - t0
    }

    it('does not wait for a slow head after empty batches while its last answer shows a backlog (real time)', async () => {
        // Every other batch is empty, so the boundary waits for the head; it answers in 300 ms,
        // longer than headTtlMs. Stamped with its request start, it would be stale on arrival and
        // asked again at the next empty batch: 30 requests, about 9 s.
        let w = realtime({headMs: 300, headOk: true, headTtlMs: 100, emptyEvery: 2})
        let ms = await time(w, 600)
        // The empty batches do not wait for it while its last answer shows a backlog: about as
        // fast as without empty batches (one 300 ms wait), not held 300 ms out of every 400.
        expect(ms).toBeLessThan(2500)
    })

    it('does not ask a head that fails at once at batch rate (real time)', async () => {
        // The background request reuses the recorded failure until headTtlMs passes it.
        let w = realtime({headMs: 0, headOk: false, headTtlMs: 60_000})
        await time(w)
        expect(w.headCalls()).toBeLessThanOrEqual(2)
    })

    it('notices a source rolled back below its last answer, from the background request', async () => {
        // The source first answers 5000, then is rolled back to 105 and returns only empty batches.
        // The empty batches use the old answer (a backlog) but ask in the background; once the new
        // answer is in, the stream has run it dry and the source is failed over.
        let now = 0
        let head = 5000
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= 105; n++) {
                    now += 100
                    yield batch([blk(n)])
                }
                head = 105 // rolled back
                while (true) {
                    now += 1000
                    yield batch([])
                }
            },
            {head: async () => ({number: head, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 5000, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {maxLagBlocks: 10, clock: () => now, preferPrimary: 'onFailureOnly'})
        let batches = 0
        for await (let _ of fb.getStream({from: 100})) {
            if (fb.metrics().activeIndex === 1 || ++batches > 100) break
        }

        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().sources[0].cause?.reason).toBe('lag')
        expect(batches).toBeLessThan(20)
    })

    it('does not hold empty batches for a slow head that has never answered (real time)', async () => {
        // Every other batch is empty and the head fails after 300 ms: an unknown claim decides
        // nothing, so after the first failure the boundary does not wait for the next one.
        let w = realtime({headMs: 300, headOk: false, headTtlMs: 100, emptyEvery: 2})
        let ms = await time(w, 600)
        expect(ms).toBeLessThan(2500) // was 5.6 s
        expect(w.fb.metrics().activeIndex).toBe(0)
    })
})
