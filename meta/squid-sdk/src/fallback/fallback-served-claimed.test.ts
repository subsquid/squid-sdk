import {describe, expect, it} from 'vitest'

import type {ProbeResult} from './capability'
import {FallbackDataSource} from './fallback'
import {type TestBlock, blk, batch, MockSource, ranked, fallback, collect, numbers} from './fallback.test-util'

describe('FallbackDataSource — served vs claimed heights', () => {
    // A healthy primary whose claim keeps up with the reference, while the consumer is slow: the
    // stream's served frontier falls ever further behind both claims.
    function slowConsumer(finalized: boolean) {
        let tip = 100
        let s0 = new MockSource(
            async function* () {
                for (let n = 90; n <= 100; n++) {
                    yield batch([blk(n)])
                    tip += 10 // the chain moves faster than the handler consumes it
                }
            },
            {
                head: async () => ({number: tip, hash: '0x'}),
                finalizedHead: async () => ({number: tip, hash: '0x'}),
            },
        )
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: tip, hash: '0x'}),
            finalizedHead: async () => ({number: tip, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 60_000,
            finalizedLagGraceMs: 0,
        })
        return {
            fb,
            s1,
            stream: finalized ? fb.getFinalizedStream({from: 90, to: 100}) : fb.getStream({from: 90, to: 100}),
        }
    }

    for (let finalized of [false, true]) {
        it(`keeps a healthy primary when only the consumer is slow (${finalized ? 'finalized' : 'unfinalized'} stream)`, async () => {
            let {fb, s1, stream} = slowConsumer(finalized)
            let got = numbers(await collect(stream))
            expect(got).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100])
            expect(fb.metrics().activeIndex).toBe(0)
            expect(s1.calls).toHaveLength(0)
            expect(fb.metrics().lag).toBeGreaterThan(10) // the stream is behind...
            expect(fb.metrics().sourceLag).toBe(0) // ...but the source is not
        })
    }

    it("does not fail over on lag while the active source's claim is unknown", async () => {
        // The stream is behind the reference, but the active source's head request fails: nothing
        // shows that the source (rather than the consumer) is behind, so the boundary decides nothing.
        let s0 = new MockSource(async function* () {
            yield batch([blk(90)])
            yield batch([blk(91)])
            yield batch([blk(92)])
        })
        let s1heads = [95, 110, 120]
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: s1heads.shift() ?? 130, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        expect(numbers(await collect(fb.getStream({from: 90, to: 92})))).toEqual([90, 91, 92])
        expect(fb.metrics().activeIndex).toBe(0)
    })

    it('refreshes a cached active claim before acting on a deficit against a fresher standby claim', async () => {
        // Both sources always claim the same tip. With a 5 s TTL, the standby's claim is refreshed at
        // t=11.5 s (160) while the active claim cached at t=8 s (140) is still valid: a 20-block
        // "deficit" that is only the age difference. The consumer is slow; nothing should fail over.
        let now = 0
        let tip = 115
        let fb: FallbackDataSource<TestBlock>
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(110)]) // t=0: delivery lag 5, arms the trigger
                now = 6000
                tip = 130
                yield batch([blk(111)])
                now = 8000
                tip = 140
                await fb.getHead() // records the active claim (140) at t=8 s
                yield batch([blk(112)])
                now = 11_500
                tip = 160
                yield batch([blk(113)])
            },
            {head: async () => ({number: tip, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: tip, hash: '0x'})})
        fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 5000,
            cooldownMs: 60_000,
            clock: () => now,
        })

        expect(numbers(await collect(fb.getStream({from: 110, to: 113})))).toEqual([110, 111, 112, 113])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(s1.calls).toHaveLength(0)
    })

    it('requests the active claim once per boundary when it is not cached', async () => {
        let activeCalls = 0
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(90)])
                yield batch([blk(91)])
                yield batch([blk(92)])
            },
            {
                head: async () => {
                    activeCalls++
                    return {number: 91, hash: '0x'}
                },
            },
        )
        // Arms at 95 (delivery lag 5), then shows a real deficit (110 vs the active claim 91).
        let s1heads = [95, 110]
        let s1 = new MockSource(async function* () {}, {
            head: async () => ({number: s1heads.shift() ?? 110, hash: '0x'}),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        await collect(fb.getStream({from: 90, to: 92}))
        expect(fb.metrics().activeIndex).toBe(1)
        expect(activeCalls).toBe(1) // one boundary needed the claim, and asked once
    })

    it('reads one stream at a time', async () => {
        // A second stream is refused while the first is being read, without disturbing it; once the
        // first has ended, the next one starts from its own position.
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})

        let first = fb.getStream({from: 10, to: 12})[Symbol.asyncIterator]()
        expect(numbers((await first.next()).value.blocks)).toEqual([10])
        let second = fb.getFinalizedStream({from: 50, to: 50})[Symbol.asyncIterator]()
        await expect(second.next()).rejects.toThrow('one stream at a time')
        expect(numbers((await first.next()).value.blocks)).toEqual([11]) // undisturbed
        await first.return?.(undefined)

        expect(numbers(await collect(fb.getFinalizedStream({from: 50, to: 51})))).toEqual([50, 51])
        // a stream that ends by itself frees the instance too
        expect(numbers(await collect(fb.getStream({from: 60, to: 60})))).toEqual([60])
    })

    it('records the served height when a batch is delivered, before the consumer asks for more', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(90)])
            yield batch([blk(91)])
        })
        let fb = fallback([s0], {maxLagBlocks: 10, maxStalenessMs: null})
        let it = fb.getStream({from: 90, to: 91})[Symbol.asyncIterator]()
        await it.next()
        expect(fb.metrics().sources[0].servedHeight).toBe(90) // the handler is still on block 90
        await it.return?.()
    })

    it('derives the reported source lag from the known claims, independently of the failover gates', async () => {
        // At the tip, no lag check needs the active claim, but once it is known (head delegation),
        // the reported source lag is the plain claim difference: 105 − 100 = 5.
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(100)])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 105, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 60_000, cooldownMs: 60_000})

        await collect(fb.getStream({from: 100, to: 100}))
        await fb.getHead()
        expect(fb.metrics().sourceLag).toBe(5)
    })

    it('bounds the active claim in the reported source lag by what the source served', async () => {
        // The active source's cached claim (100) is older than the blocks it went on to deliver
        // (up to 130): at the tip the fallback does not refresh it. A source that delivered 130 can
        // serve at least 130, so the reported source lag is 131 − 130 = 1, not 131 − 100 = 31. The
        // chain tip (s1's claim) stays one block ahead of the stream, as when following the head.
        let tip = 100
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= req.to!; n++) {
                    tip = n + 1
                    yield batch([blk(n)])
                }
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: tip, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        await collect(fb.getStream({from: 100, to: 130}))
        await fb.getHead()
        expect(fb.metrics().sources[0].servedHeight).toBe(130)
        expect(fb.metrics().sources[0].claimedHeight).toBe(100)
        expect(fb.metrics().sourceLag).toBe(1)
    })

    it('reports served and claimed heights per source in metrics()', async () => {
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(90)])
                yield batch([blk(91)])
            },
            {head: async () => ({number: 120, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 130, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 60_000})

        await collect(fb.getStream({from: 90, to: 91}))
        // Backfilling, so the lag check never needed s0's claim; head delegation records it.
        expect((await fb.getHead()).number).toBe(120)
        let m = fb.metrics()
        expect(m.sources[0]).toMatchObject({servedHeight: 91, claimedHeight: 120})
        expect(m.sources[1]).toMatchObject({claimedHeight: 130})
        expect(m.sources[1].servedHeight).toBeUndefined()
        expect(m.lag).toBe(39) // others' best claim (130) − served frontier (91)
    })

    it('reports no served height on a new stream until it delivers', async () => {
        let release!: () => void
        let gate = new Promise<void>((r) => {
            release = r
        })
        let s0 = new MockSource(async function* (req, call) {
            if (call === 1) await gate
            for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})

        await collect(fb.getStream({from: 90, to: 91}))
        expect(fb.metrics().sources[0].servedHeight).toBe(91)

        let second = fb.getStream({from: 92, to: 92})[Symbol.asyncIterator]()
        let next = second.next()
        await new Promise((r) => setTimeout(r, 10))
        expect(fb.metrics().sources[0].servedHeight).toBeUndefined() // nothing served on this stream yet
        release()
        expect(numbers((await next).value.blocks)).toEqual([92])
        expect(fb.metrics().sources[0].servedHeight).toBe(92)
        await second.return?.(undefined)
    })

    it('fires no second capability probe for a source while one is in flight', async () => {
        // The standby's probe never answers; its head is polled at every boundary.
        let probes = 0
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
        })
        let headPolls = 0
        let s1 = new MockSource(async function* () {}, {
            head: async () => {
                headPolls++
                return {number: 100, hash: '0x'}
            },
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                ranked(s0, 's0'),
                {
                    name: 's1',
                    source: s1,
                    probeCapability: () => {
                        probes++
                        return new Promise<ProbeResult>(() => {})
                    },
                },
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0},
        })

        await collect(fb.getStream({from: 90, to: 99}))
        expect(headPolls).toBeGreaterThan(5)
        expect(probes).toBe(1)
    })
})
