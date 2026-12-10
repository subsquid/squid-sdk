import type {BlockBatch, BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {safeReturn} from './async'
import {classifyError} from './diagnostics'
import {FallbackDataSource} from './fallback'
import {type TestBlock, MockSource, batch, blk, fallback, hang, wait, healthOf} from './fallback.test-util'

/**
 * A `FallbackDataSource` reads one stream at a time, and a stream ends explicitly: `return()` on
 * its iterator (or `break` out of its `for await` loop) before the next one is read.
 */
describe('FallbackDataSource — ending a stream before reading another', () => {
    it('reads a new stream once the previous one was ended with return()', async () => {
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        let first = fb.getStream({from: 1})[Symbol.asyncIterator]()
        await first.next()
        await first.return!()
        let second = fb.getStream({from: 50})[Symbol.asyncIterator]()
        expect((await second.next()).value!.blocks[0].header.number).toBe(50)
        await second.return!()
    })

    it('reads a new stream after break', async () => {
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        for await (let _ of fb.getStream({from: 1})) break
        for await (let b of fb.getStream({from: 9})) {
            expect(b.blocks[0].header.number).toBe(9)
            break
        }
    })

    it('refuses a new stream while the previous one has not been ended, and says how to end it', async () => {
        // A dropped iterator is never ended: the instance stays taken. The error names the fix.
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        let first = fb.getStream({from: 1})[Symbol.asyncIterator]()
        await first.next()
        // `first` is dropped here, without return()
        await expect(fb.getStream({from: 2})[Symbol.asyncIterator]().next()).rejects.toThrow(
            /previous stream has not been ended: break out of its for-await loop, or call return\(\)/,
        )
    })

    it('ends a stream at once on return(), even while a next() waits on a stalled source', async () => {
        // This package's own way of abandoning a stalled stream: return() without awaiting the
        // pending next(). With an async generator the return() would queue behind it.
        let calls = 0
        let s0 = new MockSource(async function* (req): AsyncGenerator<BlockBatch<TestBlock>> {
            calls++
            if (calls === 1) await hang()
            yield batch([blk(req.from)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        let first = fb.getStream({from: 1})[Symbol.asyncIterator]()
        void first.next() // pending on the stalled source
        await wait(10)
        safeReturn(first)
        let second = fb.getStream({from: 7})[Symbol.asyncIterator]()
        expect((await second.next()).value!.blocks[0].header.number).toBe(7)
        await second.return!()
    })

    it("leaves the shared state alone when an ended stream's pending wait ends", async () => {
        // The first stream waits on source 0; it is ended, and a second stream reads source 1. When
        // source 0 finally fails, that is not held against it, and nothing moves the second stream.
        let fail!: (e: Error) => void
        let s0 = new MockSource(async function* (): AsyncGenerator<BlockBatch<TestBlock>> {
            await new Promise<void>((_, reject) => (fail = reject))
        })
        let s1 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0, s1], {maxLagBlocks: null, maxStalenessMs: null, preferPrimary: 'onFailureOnly'})
        let first = fb.getStream({from: 1})[Symbol.asyncIterator]()
        let pending = first.next()
        await wait(10)
        await first.return!()
        expect(await pending).toEqual({done: true, value: undefined})

        // Source 0 is still the preferred one; make the second stream read source 1.
        let s0Calls = s0.calls.length
        fail(new Error('connection reset'))
        await wait(10)
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy') // the ended stream did not condemn it
        expect(s0.calls).toHaveLength(s0Calls)
    })

    it('does not act on a boundary verdict that comes after the stream was ended', async () => {
        // At the boundary after block 5, the stream waits for s1's head (the lag reference). It is
        // ended meanwhile. s1 then claims 1000, which would fail s0 over for lag (s0 claims 5): the
        // ended stream must not condemn s0 or switch sources under the next stream.
        let answer!: (h: BlockRef) => void
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 5, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {
            head: () => new Promise<BlockRef>((resolve) => (answer = resolve)),
        })
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            headPollTimeoutMs: null,
            switchUpProbationMs: 0,
        })
        let it = fb.getStream({from: 5})[Symbol.asyncIterator]()
        await it.next() // block 5
        let pending = it.next() // the boundary waits for s1's head
        await wait(10)
        await it.return!()
        expect(await pending).toEqual({done: true, value: undefined})
        answer({number: 1000, hash: '0x'})
        await wait(10)

        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
        expect(fb.metrics().switchCount).toBe(0)
        expect(fb.metrics().lag).toBe(0) // the gauges are not the ended stream's to write
    })

    it('sends no further request once it has ended at a boundary', async () => {
        // As above: the boundary waits for s1's head when the stream is ended. Once s1 answers 1000,
        // a stream that went on would ask s0 for its own head (its lag would decide on it).
        let answer!: (h: BlockRef) => void
        let s0Heads = 0
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {
                head: async () => {
                    s0Heads++
                    return {number: 5, hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {
            head: () =>
                new Promise<BlockRef>((resolve) => {
                    answer = resolve
                }),
        })
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, headPollTimeoutMs: null})
        let it = fb.getStream({from: 5})[Symbol.asyncIterator]()
        await it.next() // block 5
        let pending = it.next() // the boundary waits for s1's head
        await wait(10)
        await it.return!()
        await pending
        answer({number: 1000, hash: '0x'})
        await wait(10)
        expect(s0Heads).toBe(0)
    })

    it.each([
        ['without', null],
        ['with', 60_000],
    ] as const)(
        'asks a source without return() for nothing more once ended at a boundary that waits on nothing (%s the staleness clock)',
        async (_n, maxStalenessMs) => {
            // No lag check and no eager switch-up: the boundary finishes at once. A `return()` right
            // after the consumer's `next()` lands while it is finishing; the stream must not then ask
            // the source for another batch. This source's iterator has no `return()`, so closing it
            // on release does not stop a request.
            let calls = 0
            let source = {
                getStream: () => ({
                    [Symbol.asyncIterator]: () => ({
                        next: async (): Promise<IteratorResult<BlockBatch<TestBlock>>> => {
                            calls++
                            return {done: false, value: batch([blk(calls)])}
                        },
                    }),
                }),
                getFinalizedStream: () => {
                    throw new Error('not used')
                },
                getHead: async () => ({number: 1000, hash: '0x'}),
                getFinalizedHead: async () => ({number: 1000, hash: '0x'}),
            } as any
            let fb = fallback([source], {maxLagBlocks: null, maxStalenessMs, preferPrimary: 'onFailureOnly'})
            let it = fb.getStream({from: 1})[Symbol.asyncIterator]()
            await it.next() // block 1
            let pending = it.next() // the boundary after block 1
            await it.return!()
            expect(await pending).toEqual({done: true, value: undefined})
            await wait(10)
            expect(calls).toBe(1)
        },
    )

    it('aims no capability probe at the frontier of a stream that has ended', async () => {
        // The boundary polls the standby s1, whose capability is unconfirmed. The stream ends while
        // the poll is out; when s1 answers, the ended stream must not start s1's probe.
        let answer!: (h: BlockRef) => void
        let probes = 0
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let s1 = new MockSource(async function* () {}, {
            head: () => new Promise<BlockRef>((resolve) => (answer = resolve)),
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                {name: 's0', source: s0},
                {name: 's1', source: s1, probeCapability: async () => (probes++, {ok: true})},
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, headPollTimeoutMs: null},
        })
        let it = fb.getStream({from: 5})[Symbol.asyncIterator]()
        await it.next()
        let pending = it.next() // the boundary waits for s1's head
        await wait(10)
        await it.return!()
        await pending
        answer({number: 6, hash: '0x'})
        await wait(10)
        expect(probes).toBe(0)
    })

    it("records no switch-up probation from a boundary still waiting when the stream ended", async () => {
        // s0 fails the first stream, s1 takes over. Once s0's cooldown is over, a boundary polls it (it
        // becomes healthy) and, since its claim reads far below the frontier, asks it afresh. The
        // stream ends while that request is out; s0's answer would let it continue the stream, but the
        // ended stream must not start its probation.
        let heads = 0
        let answer!: (h: BlockRef) => void
        let s0 = new MockSource(
            async function* () {
                throw new Error('s0 down')
            },
            {
                head: () => {
                    // The first answer takes a moment, so the fresh re-check (requested at or after
                    // the boundary's clock) cannot reuse it.
                    if (heads++ === 0) return wait(5).then(() => ({number: 0, hash: '0x'}))
                    return new Promise<BlockRef>((resolve) => {
                        answer = resolve
                    })
                },
            },
        )
        let s1 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0, s1], {
            preferPrimary: 'eager',
            maxLagBlocks: null,
            maxStalenessMs: null,
            headTtlMs: 0,
            headPollTimeoutMs: null,
            cooldownMs: 30,
            livenessRecoverThreshold: 1,
            switchUpProbationMs: 0,
        })
        let it = fb.getStream({from: 5})[Symbol.asyncIterator]()
        await it.next() // block 5, from s1
        expect(fb.metrics().activeIndex).toBe(1)
        await wait(40) // s0's cooldown is over
        let pending = it.next() // the boundary asks s0 afresh, and waits
        await wait(10)
        expect(heads).toBe(2)
        await it.return!()
        await pending
        answer({number: 1000, hash: '0x'})
        await wait(10)
        let probation = (fb as any).pool.slots[0].probation
        expect(probation.served(Date.now(), 0)).toBe(false)
    })

    it('is its own iterator, with next(), return() and throw(), like the generator it replaced', async () => {
        let s0 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        let stream = fb.getStream({from: 1}) as AsyncIterableIterator<BlockBatch<TestBlock>>
        expect(stream[Symbol.asyncIterator]()).toBe(stream)
        expect((await stream.next()).value!.blocks[0].header.number).toBe(1)
        await expect(stream.throw!(new Error('consumer failed'))).rejects.toThrow('consumer failed')
        expect(await stream.next()).toEqual({done: true, value: undefined})
        // throw() ended it: the next stream can be read.
        let next = fb.getStream({from: 9})[Symbol.asyncIterator]()
        expect((await next.next()).value!.blocks[0].header.number).toBe(9)
        await next.return!()
    })

    it("does not clear the next stream's active source from an ended stream's all-down wait", async () => {
        // Stream A waits with every source down and is ended. Stream B then reads s0; while B's
        // consumer holds a batch, both sources go down again. A's wait must not wake up and clear
        // the active source under B.
        let now = 0
        let s0 = new MockSource(async function* (req, call): AsyncGenerator<BlockBatch<TestBlock>> {
            if (call === 0) throw new Error('s0 down')
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let s1 = new MockSource(async function* (): AsyncGenerator<BlockBatch<TestBlock>> {
            throw new Error('s1 down')
        })
        let fb = fallback([s0, s1], {
            maxLagBlocks: null,
            maxStalenessMs: null,
            cooldownMs: 10_000,
            allDownPollMs: 200,
            clock: () => now,
        })
        let a = fb.getStream({from: 1})[Symbol.asyncIterator]()
        let aPending = a.next() // both sources fail: A waits out the all-down poll
        await wait(20)
        await a.return!()
        await aPending

        now = 10_000 // both recover
        let b = fb.getStream({from: 1})[Symbol.asyncIterator]()
        expect((await b.next()).value!.blocks[0].header.number).toBe(1)
        expect(fb.metrics().activeIndex).toBe(0)
        healthOf(fb, 0).onFailure(classifyError('stream', new Error('down')))
        healthOf(fb, 1).onFailure(classifyError('stream', new Error('down')))
        await wait(400) // past A's poll
        expect(fb.metrics().activeIndex).toBe(0) // still B's
        await b.return!()
    })

    it("starts a new stream without the last stream's freshness gauges", async () => {
        // The first stream is far behind s1's claim: the lag gauge reads it. The next stream
        // starts at the tip and must not report that lag before its own first boundary.
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 1000, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 1000, hash: '0x'})})
        let fb = fallback([s0, s1], {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0})
        let first = fb.getStream({from: 1})[Symbol.asyncIterator]()
        await first.next()
        await first.next() // a boundary: the lag gauge is set
        expect(fb.metrics().lag).toBeGreaterThan(900)
        await first.return!()

        let second = fb.getStream({from: 1000})[Symbol.asyncIterator]()
        await second.next()
        expect(fb.metrics().lag).toBe(0)
        await second.return!()
    })

    it('ends a nested fallback at once when the outer stream is returned while stalled on it', async () => {
        // inner: a leaf that stalls on its first stream. outer: [inner], staleness off, so only the
        // consumer's return() ends the outer stream. The inner fallback must be ended with it, or
        // reading it again throws "the previous stream has not been ended".
        let leaf = new MockSource(async function* (req, call): AsyncGenerator<BlockBatch<TestBlock>> {
            if (call === 0) await hang()
            for (let n = req.from; ; n++) yield batch([blk(n)])
        })
        let inner = fallback([leaf], {maxLagBlocks: null, maxStalenessMs: null})
        let outer = fallback([inner], {maxLagBlocks: null, maxStalenessMs: null})
        let it = outer.getStream({from: 1})[Symbol.asyncIterator]()
        let pending = it.next() // stalled inside the leaf
        await wait(10)
        await it.return!()
        expect(await pending).toEqual({done: true, value: undefined})

        let again = inner.getStream({from: 3})[Symbol.asyncIterator]()
        expect((await again.next()).value!.blocks[0].header.number).toBe(3)
        await again.return!()
    })

    it("ends an ended stream's all-down wait at once, not after allDownPollMs", async () => {
        let s0 = new MockSource(async function* (): AsyncGenerator<BlockBatch<TestBlock>> {
            throw new Error('s0 down')
        })
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null, cooldownMs: 600_000, allDownPollMs: 60_000})
        let waits: Promise<boolean>[] = []
        let pool = (fb as any).pool
        let original = pool.waitAllDown.bind(pool)
        pool.waitAllDown = (...args: unknown[]) => {
            let w = original(...args)
            waits.push(w)
            return w
        }
        let it = fb.getStream({from: 1})[Symbol.asyncIterator]()
        let pending = it.next()
        await wait(20)
        expect(waits).toHaveLength(1) // waiting out a 60 s all-down poll
        await it.return!()
        await pending
        let ended = await Promise.race([waits[0].then(() => 'ended'), wait(500).then(() => 'still waiting')])
        expect(ended).toBe('ended')
    })

    it('lets a fallback nested in a fallback recover after the outer one abandons it', async () => {
        // inner: one source that stalls. outer: [inner, backup]. The outer fails the inner over
        // for staleness and abandons its stream (safeReturn); once the leaf recovers and the backup
        // goes away, the outer comes back to the inner, which must read again.
        let stall = true
        let leaf = new MockSource(
            async function* (req): AsyncGenerator<BlockBatch<TestBlock>> {
                yield batch([blk(req.from)])
                if (stall) await hang()
                for (let n = req.from + 1; n < req.from + 5; n++) yield batch([blk(n)])
            },
            {head: async (): Promise<BlockRef> => ({number: 1000, hash: '0x'})},
        )
        let inner = fallback([leaf], {maxLagBlocks: null, maxStalenessMs: null})
        let backup = new MockSource(
            async function* (req): AsyncGenerator<BlockBatch<TestBlock>> {
                yield batch([blk(req.from)])
                throw new Error('backup went away')
            },
            {head: async () => ({number: 1000, hash: '0x'})},
        )
        let outer = fallback([inner, backup], {
            maxLagBlocks: null,
            maxStalenessMs: 100,
            freshnessTickMs: 20,
            cooldownMs: 50,
            preferPrimary: 'onFailureOnly',
            allDownTimeoutMs: 2000,
            allDownPollMs: 20,
        })
        let seen: number[] = []
        for await (let b of outer.getStream({from: 1})) {
            seen.push(...b.blocks.map((x) => x.header.number))
            if (seen.length >= 2) stall = false // the leaf has recovered before the outer comes back
            if (seen.length >= 6) break
        }
        expect(seen.length).toBeGreaterThanOrEqual(6)
        expect(leaf.calls.length).toBeGreaterThanOrEqual(2) // the inner fallback reached its source again
    })
})
