import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it, vi} from 'vitest'

import {FallbackDataSource} from './fallback'
import {AllSourcesDownError} from './policy'
import {batch, blk, type StreamFn, MockSource, fallback, hang, wait} from './fallback.test-util'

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
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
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
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
    })

    it('throws AllSourcesDown after the timeout when every source fails its head fetch', async () => {
        let noop: StreamFn = async function* () {}
        let down = () => {
            throw new Error('down')
        }
        let s0 = new MockSource(noop, {head: down})
        let s1 = new MockSource(noop, {head: down})
        // livenessFailThreshold 1 → the first head failure condemns each source, so after both fail
        // nothing is eligible and delegateHead hits the shared all-down path (via nextEligible).
        let fb = fallback([s0, s1], {
            allDownTimeoutMs: 0,
            allDownPollMs: 1,
            livenessFailThreshold: 1,
            cooldownMs: 60_000,
        })

        await expect(fb.getHead()).rejects.toThrowError(/all fallback data sources/)
    })
})

describe("FallbackDataSource — head delegation while the stream's source delivers", () => {
    /**
     * The primary streams one block per batch, `supplyMs` of the clock each; its head takes `headMs`
     * of the clock and then answers or fails (`headOk`). The second source answers its head at once.
     */
    function world(o: {headMs: number; headOk: () => boolean; supplyMs?: number; quietAfter?: number}) {
        let now = 0
        let s0Heads = 0
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) {
                    if (o.quietAfter != null && n > o.quietAfter) await hang()
                    now += o.supplyMs ?? 100
                    yield batch([blk(n)])
                }
            },
            {
                head: async (): Promise<BlockRef> => {
                    s0Heads++
                    now += o.headMs
                    if (!o.headOk()) throw new Error('head request timed out')
                    return {number: 5000, hash: '0x0'}
                },
            },
        )
        let s1 = new MockSource(
            async function* (req) {
                yield batch([blk(req.from)])
            },
            {head: async () => ({number: 5001, hash: '0x1'})},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: 180_000,
            livenessFailThreshold: 2,
            cooldownMs: 600_000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        let advance = (ms: number) => {
            now += ms
        }
        return {fb, s1, now: () => now, advance, s0Heads: () => s0Heads}
    }

    it('keeps a source whose head fails healthy and active while its stream delivers', async () => {
        // The batch processor asks the fallback for its head between batches.
        let w = world({headMs: 60_000, headOk: () => false})
        let heads: number[] = []
        let n = 0
        for await (let _ of w.fb.getStream({from: 100})) {
            heads.push((await w.fb.getHead()).number)
            let m = w.fb.metrics().sources[0]
            expect(m.active).toBe(true)
            expect(m.health).not.toBe('unhealthy')
            if (++n >= 40) break
        }

        expect(w.s1.calls).toHaveLength(0) // the stream never left the primary
        expect(heads.every((h) => h === 5001)).toBe(true) // the second source answered for it
    })

    it('does not make the processor wait on a head it has given up on (real time)', async () => {
        // The primary's head fails after 200 ms; its stream delivers at once.
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n)])
            },
            {
                head: async () => {
                    await wait(200)
                    throw new Error('head request timed out')
                },
            },
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 5001, hash: '0x1'})})
        let fb = fallback([s0, s1], {livenessFailThreshold: 2, preferPrimary: 'onFailureOnly'})
        let waits: number[] = []
        let n = 0
        for await (let _ of fb.getStream({from: 100})) {
            let t = Date.now()
            expect((await fb.getHead()).number).toBe(5001)
            waits.push(Date.now() - t)
            if (++n >= 10) break
        }

        // The first call retries the head through livenessFailThreshold (2) failures; the later ones
        // answer from the second source and ask the primary in the background only.
        expect(waits[0]).toBeGreaterThanOrEqual(390)
        expect(Math.max(...waits.slice(1))).toBeLessThan(50)
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
    })

    it("asks the source again once a background request gets an answer from its head", async () => {
        let ok = false
        let w = world({headMs: 0, headOk: () => ok})
        let it = w.fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        expect((await w.fb.getHead()).number).toBe(5001) // given up: the second source answers
        ok = true
        expect((await w.fb.getHead()).number).toBe(5001) // its failure is still cached: not asked
        w.advance(5000) // headTtlMs
        expect((await w.fb.getHead()).number).toBe(5001) // still the second; the primary is asked in the background
        await wait(0)
        expect((await w.fb.getHead()).number).toBe(5000) // the background answer came: the primary again
        await it.return?.()
    })

    it('still condemns the source by its head once its stream has gone quiet', async () => {
        // The stream delivers 3 batches and then hangs; after maxStalenessMs without a batch the
        // source is no longer delivering, and its failing head counts against it as before.
        let w = world({headMs: 0, headOk: () => false, quietAfter: 102})
        let it = w.fb.getStream({from: 100})[Symbol.asyncIterator]()
        for (let i = 0; i < 3; i++) await it.next()
        void it.next() // pending on the quiet source
        await wait(0)
        w.advance(200_000) // longer than maxStalenessMs without a batch
        expect((await w.fb.getHead()).number).toBe(5001)
        expect(w.fb.metrics().sources[0].health).toBe('unhealthy')
    })

    it('keeps it while a slow consumer holds each batch for longer than maxStalenessMs', async () => {
        // 200 s per batch in the handler, a failing head: the time is the consumer's, not the source's.
        let w = world({headMs: 1000, headOk: () => false})
        let both = 0
        let n = 0
        for await (let _ of w.fb.getStream({from: 100})) {
            w.advance(200_000)
            await w.fb.getHead()
            let m = w.fb.metrics().sources[0]
            if (m.active && m.health === 'unhealthy') both++
            if (++n >= 20) break
        }

        expect(both).toBe(0)
        expect(w.fb.metrics().activeIndex).toBe(0)
        expect(w.s1.calls).toHaveLength(0)
    })

    /**
     * One or two sources; the primary streams blocks from 100 and its head fails after `answers`
     * successful answers of 5000; `standby` is the second source's head.
     */
    function alone(o: {answers?: number; standby?: () => Promise<BlockRef>}) {
        let answers = o.answers ?? 0
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n, `0x${n}`)])
            },
            {
                head: async () => {
                    if (answers-- > 0) return {number: 5000, hash: '0x5000'}
                    throw new Error('head request timed out')
                },
            },
        )
        let sources = [s0]
        if (o.standby) sources.push(new MockSource(async function* () {}, {head: o.standby}))
        return fallback(sources, {allDownTimeoutMs: 0, livenessFailThreshold: 2})
    }

    const standbyDown = async (): Promise<BlockRef> => {
        throw new Error('standby down')
    }

    it.each([
        ['the only source', undefined],
        ['the standby is down too', standbyDown],
    ] as const)('answers with the highest head ever answered when no source can (%s)', async (_, standby) => {
        // The batch processor asks for the head before it reads: that first answer is 5000.
        let fb = alone({answers: 1, standby})
        expect((await fb.getHead()).number).toBe(5000)
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        for (let i = 0; i < 3; i++) await it.next() // blocks 100..102
        // Its head fails now and nothing else answers: not the block just served, which would tell
        // the processor it is at the head (`isHead`) in the middle of a backfill.
        expect(await fb.getHead()).toEqual({number: 5000, hash: '0x5000'})
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
        expect(fb.metrics().activeIndex).toBe(0)
        await it.return?.()
    })

    it('waits as when all sources are down if no source has ever answered, without condemning it', async () => {
        let fb = alone({standby: standbyDown})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        for (let i = 0; i < 3; i++) await it.next()
        await expect(fb.getHead()).rejects.toThrow(AllSourcesDownError) // allDownTimeoutMs: 0
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
        expect(fb.metrics().activeIndex).toBe(0)
        await it.return?.()
    })

    it('passes over an answer below what the stream has served', async () => {
        // The standby is parked at block 50, below the stream: its head would describe a chain
        // behind the one the stream reads. The stream's frontier is the best lower bound then.
        let fb = alone({standby: async () => ({number: 50, hash: '0x50'})})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        for (let i = 0; i < 3; i++) await it.next()
        expect((await fb.getHead()).number).toBeGreaterThanOrEqual(101)
        await it.return?.()
    })

    it('says so when it starts waiting because no source has ever answered (default allDownTimeoutMs)', async () => {
        // The batch processor awaits getHead() between batches, so the stream is not read while it
        // waits: that must not be silent.
        let answer = false
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) yield batch([blk(n, `0x${n}`)])
            },
            {
                head: async () => {
                    if (answer) return {number: 5000, hash: '0x5000'}
                    throw new Error('head request timed out')
                },
            },
        )
        let fb = fallback([s0], {allDownPollMs: 10, headTtlMs: 20, livenessFailThreshold: 2})
        let warn = vi.fn()
        ;(fb as any).pool.logger.warn = warn
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        for (let i = 0; i < 3; i++) await it.next()

        let settled = false
        let head = fb.getHead().finally(() => (settled = true))
        await wait(50)
        expect(settled).toBe(false) // still waiting
        expect(warn).toHaveBeenCalledTimes(1) // once, when the wait started
        expect(String(warn.mock.calls[0][1])).toMatch(/no source has answered a head request yet/)
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')

        answer = true
        expect((await head).number).toBe(5000) // the background request found an answer
        await it.return?.()
    })

    it('names the real reason when that wait times out', async () => {
        let fb = alone({standby: standbyDown})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        await expect(fb.getHead()).rejects.toThrow(/has answered a latest head request, although the stream is delivering/)
        await it.return?.()
    })

    it('does not treat the source of a stream that has ended as delivering', async () => {
        // After the stream ends nothing is read from it: a failing head counts against it again.
        let fb = alone({})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        await it.return?.()
        await expect(fb.getHead()).rejects.toThrow(AllSourcesDownError)
        expect(fb.metrics().sources[0].health).toBe('unhealthy')
    })

    /**
     * The primary yields batches of 100 blocks from 100 (100..199, 200..299, ...); its head answers `heads` in
     * turn and then fails. `standby` is the second source's head (latest and finalized).
     */
    function held(o: {heads?: number[]; standby?: () => Promise<BlockRef>}) {
        let heads = [...(o.heads ?? [])]
        let s0 = new MockSource(
            async function* (req) {
                for (let from = req.from; ; from += 100) {
                    yield batch(Array.from({length: 100}, (_, k) => blk(from + k, `0x${from + k}`)))
                }
            },
            {
                head: async () => {
                    let h = heads.shift()
                    if (h == null) throw new Error('head request timed out')
                    return {number: h, hash: `0x${h}`}
                },
            },
        )
        let sources = [s0]
        if (o.standby) sources.push(new MockSource(async function* () {}, {head: o.standby, finalizedHead: o.standby}))
        return fallback(sources, {allDownTimeoutMs: 0, livenessFailThreshold: 2})
    }

    it('judges answers against the batch the processor holds, not the previous frontier', async () => {
        // The processor holds the batch 100..199 and asks for the head: the stream's frontier is
        // still 99. A standby at 150 is behind what was delivered and must not make it `isHead`.
        let fb = held({standby: async () => ({number: 150, hash: '0x150'})})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next() // holding 100..199
        expect((await fb.getHead()).number).toBeGreaterThanOrEqual(199)
        void it.return?.()
    })

    it('remembers the highest head ever answered, not the last one, when nobody answers', async () => {
        // The source answered 5000, then 105 after a rollback, and now fails; nothing else answers.
        let fb = held({heads: [5000, 105]})
        expect((await fb.getHead()).number).toBe(5000)
        expect((await fb.getHead()).number).toBe(105)
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        expect(await fb.getHead()).toEqual({number: 5000, hash: '0x5000'})
        void it.return?.()
    })

    it('does not take a live stream\'s blocks for finalized ones', async () => {
        // A live stream has delivered up to 299 (its frontier is 199); the only finalized head
        // known is 120.
        let fb = held({standby: async () => ({number: 120, hash: '0x120'})})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        await it.next()
        // The standby's finalized head is below the live stream, which is normal: it is the answer.
        expect((await fb.getFinalizedHead()).number).toBe(120)
        void it.return?.()

        // With the standby gone as well, the highest finalized head ever answered, not block 199.
        let lone = held({heads: [120]})
        expect((await lone.getFinalizedHead()).number).toBe(120)
        let it2 = lone.getStream({from: 100})[Symbol.asyncIterator]()
        await it2.next()
        await it2.next()
        expect((await lone.getFinalizedHead()).number).toBe(120)
        void it2.return?.()
    })

    it('finds out that a head which hung through its retries has recovered (real time)', async () => {
        // The primary's head hangs (never settles) through delegation's two retries; the standby
        // answers meanwhile. Once the endpoint recovers, a background refresh must still be able to
        // reach it, so delegation goes back to the streaming source.
        let recovered = false
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; ; n++) {
                    await wait(1)
                    yield batch([blk(n, `0x${n}`)])
                }
            },
            {head: () => (recovered ? Promise.resolve({number: 5000, hash: '0x5000'}) : new Promise<BlockRef>(() => {}))},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 4000, hash: '0x4000'})})
        let fb = fallback([s0, s1], {
            activeHeadTimeoutMs: 30,
            headTtlMs: 10,
            livenessFailThreshold: 2,
            preferPrimary: 'onFailureOnly',
        })
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        expect((await fb.getHead()).number).toBe(4000) // two hung retries, then the standby
        recovered = true
        let heads: number[] = []
        for (let k = 0; k < 10; k++) {
            await wait(40)
            await it.next()
            heads.push((await fb.getHead()).number)
        }
        expect(heads).toContain(5000)
        expect(fb.metrics().sources[0].health).not.toBe('unhealthy')
        void it.return?.()
    })

    it('judges a head that outlives its stream against the newest stream (a restart after a fork)', async () => {
        // Stream A delivers 100..199 (on a branch about to be orphaned); a head request is
        // outstanding when A ends and stream B starts from 150, the processor's rolled-back position.
        // The answer, 170, is below what A delivered but above B's resume point: B's position is the
        // floor, so 170 is the head (A's 199 would be on the orphaned branch).
        let answer!: (h: BlockRef) => void
        let s0 = new MockSource(
            async function* (req, call) {
                if (call === 0) yield batch(Array.from({length: 100}, (_, k) => blk(req.from + k, `0x${req.from + k}`)))
                await hang()
            },
            {
                head: () =>
                    new Promise<BlockRef>((resolve) => {
                        answer = resolve
                    }),
            },
        )
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        let a = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await a.next() // holding 100..199
        let head = fb.getHead()
        await wait(0) // the request to s0 is outstanding
        await a.return?.()
        let b = fb.getStream({from: 150, parentHash: '0x149'})[Symbol.asyncIterator]()
        void b.next() // B has started, and delivered nothing yet
        answer({number: 170, hash: '0x170'})
        expect(await head).toEqual({number: 170, hash: '0x170'})
        void b.return?.()
    })

    it("does not take the streaming source's own head when it is below what it delivered", async () => {
        // The source has delivered 100..199 (the processor holds it); its head answers 150, stale
        // or rolled back. That would make the held batch look like the tip.
        let s0 = new MockSource(
            async function* (req) {
                yield batch(Array.from({length: 100}, (_, k) => blk(req.from + k, `0x${req.from + k}`)))
                await hang()
            },
            {head: async () => ({number: 150, hash: '0x150'})},
        )
        let s1 = new MockSource(async function* () {}, {head: async () => ({number: 5000, hash: '0x5000'})})
        let fb = fallback([s0, s1], {preferPrimary: 'onFailureOnly'})
        let it = fb.getStream({from: 100})[Symbol.asyncIterator]()
        await it.next()
        expect((await fb.getHead()).number).toBe(5000) // the other source answers
        void it.return?.()
    })
    it('a head request that finds every source down leaves the stream being read its active source', async () => {
        // The stream drives s0, which has not delivered yet (so head delegation does not treat it as
        // delivering). Its head requests fail until it is unhealthy, and no other source is eligible:
        // getHead() waits out the all-down timeout. That is head delegation's business only; the
        // stream still reads s0, and once s0 delivers, the fallback reports s0 as active.
        let release!: () => void
        let gate = new Promise<void>((r) => {
            release = r
        })
        let s0 = new MockSource(
            async function* () {
                await gate
                yield batch([blk(1)])
                await hang()
            },
            {
                head: async () => {
                    throw new Error('down')
                },
            },
        )
        let fb = fallback([s0], {
            livenessFailThreshold: 1,
            allDownPollMs: 5,
            allDownTimeoutMs: 20,
            cooldownMs: 60_000,
            maxLagBlocks: null,
            maxStalenessMs: null,
        })

        let it = fb.getStream({from: 1})[Symbol.asyncIterator]()
        let first = it.next()
        await wait(5)
        expect(fb.metrics().activeIndex).toBe(0)
        await expect(fb.getHead()).rejects.toBeInstanceOf(AllSourcesDownError)
        expect(fb.metrics().sources[0].health).toBe('unhealthy')

        release()
        expect((await first).value.blocks.map((b: any) => b.header.number)).toEqual([1])
        expect(fb.metrics().activeIndex).toBe(0)
        expect(fb.metrics().sources[0].active).toBe(true)
        await it.return!()
    }, 2000)
    it('reports no active source once the stream ends while a head request waits for any source', async () => {
        // As above, but the stream ends while getHead() waits out the all-down poll: from then on no
        // stream owns the active source, and the next poll finds nothing eligible.
        let s0 = new MockSource(
            async function* () {
                await hang()
            },
            {
                head: async () => {
                    throw new Error('down')
                },
            },
        )
        let fb = fallback([s0], {
            livenessFailThreshold: 1,
            allDownPollMs: 5,
            allDownTimeoutMs: 60,
            cooldownMs: 60_000,
            maxLagBlocks: null,
            maxStalenessMs: null,
        })
        let it = fb.getStream({from: 1})[Symbol.asyncIterator]()
        void it.next()
        await wait(5)
        let head = fb.getHead()
        head.catch(() => {})
        await wait(15)
        expect(fb.metrics().activeIndex).toBe(0) // the stream is being read: its source stays active
        await it.return!()
        await wait(15)
        expect(fb.metrics().activeIndex).toBeUndefined()
        await expect(head).rejects.toBeInstanceOf(AllSourcesDownError)
    }, 2000)
})
