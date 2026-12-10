import type {BlockBatch, BlockRef, BlockStream, DataSource} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import {type TestBlock, blk, batch, MockSource, ranked, fallback, collect, numbers, hang, wait} from './fallback.test-util'

describe('FallbackDataSource — freshness (M1)', () => {
    it('(a) lag: fails over once it falls behind the independent head (after arming at the tip)', async () => {
        let s1heads = [95, 110] // first read arms (lag 5), second trips (lag 19)
        // s0's own claim stops at 91: the source itself is behind, not just the stream.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(90)])
                yield batch([blk(91)])
                yield batch([blk(92)]) // not reached
            },
            {head: async () => ({number: 91, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(92)
                yield batch([blk(92), blk(93)])
            },
            {head: async () => ({number: s1heads.shift() ?? 110, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 90, to: 93})))).toEqual([90, 91, 92, 93])
        expect(fb.metrics().activeIndex).toBe(1)
    })

    it('(b) historical sync: a huge lag during backfill never fails over (never armed)', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2)])
            yield batch([blk(3)])
        })
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 1_000_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0})

        expect(numbers(await collect(fb.getStream({from: 1, to: 3})))).toEqual([1, 2, 3])
        expect(fb.metrics().activeIndex).toBe(0)
    })

    it('(c) staleness: fails over a stalled source when a fresher source is ahead', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            await hang()
        })
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(2)
                yield batch([blk(2)])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let fb = fallback([s0, s1], {
            maxStalenessMs: 30,
            freshnessTickMs: 5,
            headTtlMs: 0,
            maxLagBlocks: null,
            cooldownMs: 60_000,
        })

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(1)
    }, 5000)

    it('(c2) staleness: reads 0 as soon as the stream leaves a stale source, before the next one starts', async () => {
        let fb!: FallbackDataSource<TestBlock>
        let atReturn: number[] = []
        // s0 delivers one batch, then never answers. Its stream's return() runs when the stream leaves
        // it, before the next source is activated (which would clear the gauges anyway).
        let s0Stream = (): BlockStream<TestBlock> => {
            let calls = 0
            let it: AsyncIterableIterator<BlockBatch<TestBlock>> = {
                [Symbol.asyncIterator]: () => it,
                next: () => (calls++ === 0 ? Promise.resolve({done: false, value: batch([blk(1)])}) : (hang() as never)),
                return: async () => {
                    atReturn.push(fb.metrics().staleness)
                    return {done: true, value: undefined}
                },
            }
            return it
        }
        let s0: DataSource<TestBlock> = {
            getStream: s0Stream,
            getFinalizedStream: s0Stream,
            getHead: async () => ({number: 1, hash: '0x1'}),
            getFinalizedHead: async () => ({number: 1, hash: '0x1'}),
        }
        let s1 = new MockSource(
            async function* () {
                yield batch([blk(2)])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        fb = new FallbackDataSource<TestBlock>({
            sources: [ranked(s0, 's0'), ranked(s1, 's1')],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {maxStalenessMs: 30, freshnessTickMs: 5, headTtlMs: 0, maxLagBlocks: null, cooldownMs: 60_000},
        })

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(1)
        expect(atReturn[0]).toBe(0)
    }, 5000)

    it('(d) global stall: no fresher source → holds + flags chainStalled, no churn', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(50)])
            await wait(120)
            throw new Error('client timeout') // eventually errors, like a real client
        })
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(51)
                yield batch([blk(51)])
            },
            {head: async () => ({number: 50, hash: '0x'})}, // same head → global stall
        )
        let fb = fallback([s0, s1], {
            maxStalenessMs: 30,
            freshnessTickMs: 5,
            headTtlMs: 0,
            maxLagBlocks: null,
            cooldownMs: 60_000,
        })

        let it = fb.getStream({from: 50, to: 100})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([50])

        let pending = it.next() // hangs; staleness climbs but no fresher source exists
        await wait(80)
        expect(fb.metrics().chainStalled).toBe(true)
        expect(fb.metrics().activeIndex).toBe(0) // held — did NOT churn

        // s0 finally errors → ordinary failover to s1
        expect(numbers((await pending).value.blocks)).toEqual([51])
        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().chainStalled).toBe(false) // cleared once progress resumed on the new source
    }, 5000)

    it('(d2) global stall: keeps probing the held source, and recovers when one becomes fresher', async () => {
        // The active hangs forever; recovery must come from continued probing of the other source.
        let s0 = new MockSource(async function* () {
            yield batch([blk(50)])
            await hang()
        })

        let s1heads = [50, 50, 50] // global stall (same head) for a while...
        let probedCapability = 0
        let s1 = new MockSource(
            async function* (req) {
                expect(req.from).toBe(51)
                yield batch([blk(51)])
            },
            {head: async () => ({number: s1heads.shift() ?? 51, hash: '0x'})}, // ...then it advances to 51
        )
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                ranked(s0, 's0'),
                {name: 's1', source: s1, probeCapability: async () => (probedCapability++, {ok: true})},
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {maxStalenessMs: 30, freshnessTickMs: 5, headTtlMs: 0, maxLagBlocks: null, cooldownMs: 60_000},
        })

        let it = fb.getStream({from: 50, to: 100})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([50])

        // While held, the supervisor keeps polling the other source — liveness *and* capability —
        // so it is positioned to notice recovery.
        let next = it.next()
        await wait(60)
        expect(fb.metrics().chainStalled).toBe(true)
        expect(s1heads.length).toBeLessThan(3) // s1's head was (re)polled during the hold (liveness)
        expect(probedCapability).toBeGreaterThan(0) // capability probe fired during the hold

        // s1's head advances past us → fail over to it, recovering without the active ever resolving.
        expect(numbers((await next).value.blocks)).toEqual([51])
        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().chainStalled).toBe(false)
    }, 5000)

    it('(d3) global stall: the hold ends when the held source delivers, and its gauges reset', async () => {
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(50)])
                await wait(100) // stalls past maxStalenessMs, then the chain resumes where we are
                yield batch([blk(51)])
                await hang()
            },
            {head: async () => ({number: 50, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 50, hash: '0x'})}) // same head
        let fb = fallback([s0, s1], {
            maxStalenessMs: 30,
            freshnessTickMs: 5,
            headTtlMs: 0,
            maxLagBlocks: null,
            cooldownMs: 60_000,
        })

        let it = fb.getStream({from: 50, to: 100})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([50])
        expect(fb.metrics().staleness).toBe(0) // nothing outstanding while the consumer holds the batch

        let pending = it.next()
        await wait(60)
        expect(fb.metrics().chainStalled).toBe(true)
        expect(fb.metrics().staleness).toBeGreaterThan(0) // a request is outstanding

        expect(numbers((await pending).value.blocks)).toEqual([51])
        expect(fb.metrics().activeIndex).toBe(0) // held, then resumed on the same source
        expect(fb.metrics().chainStalled).toBe(false)
        expect(fb.metrics().staleness).toBe(0)
        await it.return!()
    }, 5000)

    it('(d4) with the staleness trigger disabled, a long wait reports no staleness and no stall', async () => {
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(50)])
                await wait(60)
                yield batch([blk(51)])
            },
            {head: async () => ({number: 50, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 50, hash: '0x'})})
        let fb = fallback([s0, s1], {maxStalenessMs: null, freshnessTickMs: 5, headTtlMs: 0, maxLagBlocks: null})

        let it = fb.getStream({from: 50, to: 51})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([50])
        let pending = it.next()
        await wait(30)
        expect(fb.metrics().staleness).toBe(0)
        expect(fb.metrics().chainStalled).toBe(false)
        expect(numbers((await pending).value.blocks)).toEqual([51])
        expect((await it.next()).done).toBe(true)
    }, 5000)

    it('(e) slow-handler immunity: a slow downstream consumer does not mark the source stale', async () => {
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                yield batch([blk(2)])
                yield batch([blk(3)])
            },
            {head: async () => ({number: 3, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 100, hash: '0x'})})
        let fb = fallback([s0, s1], {maxStalenessMs: 30, freshnessTickMs: 5, headTtlMs: 0, maxLagBlocks: null})

        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        let got: number[] = []
        for (let n = await it.next(); !n.done; n = await it.next()) {
            got.push(...numbers(n.value.blocks))
            await wait(50) // slow handler > maxStalenessMs, but parked at yield (clock not running)
        }
        expect(got).toEqual([1, 2, 3]) // never failed over
        expect(fb.metrics().activeIndex).toBe(0)
    }, 5000)

    it('(f) thresholds disabled: neither lag nor staleness fires', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2)])
        })
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 1_000_000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: null, maxStalenessMs: null, headTtlMs: 0})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(0)
    })

    it('(g) resets freshness gauges on a switch (no stale lag from the old source)', async () => {
        let s1heads = [95, 110] // arm at lag 5, then trip at lag 19
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(90)])
                yield batch([blk(91)])
            },
            {head: async () => ({number: 91, hash: '0x'})}, // the source's own claim lags too
        )
        // Empty standby: after failover the stream ends immediately, so no boundary recomputes
        // freshness — exposing whether the switch itself cleared the old source's lag.
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: s1heads.shift() ?? 110, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 90, to: 93})))).toEqual([90, 91])
        expect(fb.metrics().activeIndex).toBe(1)
        // The switch (SourcePool.activate) must clear ALL freshness gauges the old source populated, not just
        // lag: the lag trigger also recorded chainHead (~110). None may survive onto the new source.
        expect(fb.metrics().lag).toBe(0) // not the stale 19 the lag trigger recorded against s0
        expect(fb.metrics().sourceLag).toBe(0)
        expect(fb.metrics().staleness).toBe(0)
        expect(fb.metrics().chainStalled).toBe(false)
        expect(fb.metrics().chainHead).toBeUndefined()
    })

    it('(h) re-arms lag per stream: a reused instance does not inherit "at tip" for a backfill', async () => {
        let phase = 1
        let s0 = new MockSource(async function* () {
            if (phase === 1) {
                yield batch([blk(100)])
            } else {
                yield batch([blk(1)])
                yield batch([blk(2)])
            }
        })
        // Phase 1: head sits at s0 (arms the lag trigger). Phase 2: head is far ahead (backfill).
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: phase === 1 ? 100 : 1_000_000, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        // Stream 1 reaches the tip → arms the lag trigger on the instance.
        expect(numbers(await collect(fb.getStream({from: 100, to: 100})))).toEqual([100])

        // Stream 2 on the SAME instance backfills far behind head. If the armed state leaked, the
        // first boundary would trip (lag ~1e6 > 10) and fail over; a per-stream reset prevents that.
        phase = 2
        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect(fb.metrics().activeIndex).toBe(0) // stayed on s0 — no spurious failover
    })

    it('(i) does not arm lag while the reference is behind us (stale standby) — no spurious failover', async () => {
        // The standby is first *behind* the active (negative lag), then jumps to the real tip while
        // the active is still backfilling. Arming on the negative lag would let that jump trip a
        // spurious failover; gating arming on `lag >= 0` keeps us on the active.
        let s1heads = [40, 1_000] // behind us at 50 (lag -10), then far ahead
        let s0 = new MockSource(async function* () {
            yield batch([blk(50)])
            yield batch([blk(51)])
            yield batch([blk(52)])
        })
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: s1heads.shift() ?? 1_000, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 50, to: 52})))).toEqual([50, 51, 52])
        expect(fb.metrics().activeIndex).toBe(0) // never armed (was ahead of the reference) ⇒ no lag failover
    })
})

describe('FallbackDataSource — head-poll timeout (robustness)', () => {
    // A hanging head never resolves — models a sick standby: TCP up, no response.
    const hangHead = () => new Promise<BlockRef>(() => {})

    it('a sick standby whose getHead hangs does not stall the healthy active source', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2)])
            yield batch([blk(3)])
        })
        // Its head poll hangs; without the timeout, the per-batch lag check would block s0 forever.
        let s1 = new MockSource(async function* () {}, {head: hangHead})
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            headPollTimeoutMs: 20,
            livenessFailThreshold: 1, // one timed-out poll condemns the sick standby
            cooldownMs: 60_000,
        })

        expect(numbers(await collect(fb.getStream({from: 1, to: 3})))).toEqual([1, 2, 3])
        expect(fb.metrics().activeIndex).toBe(0) // the healthy primary streamed to completion, never blocked
        let s1health = fb.metrics().sources[1]
        expect(s1health.health).toBe('unhealthy')
        expect(s1health.cause).toMatchObject({check: 'liveness', reason: 'timeout'})
    }, 5000)
})
