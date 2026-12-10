import type {StreamRequest} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {setup, drive, type Env} from './starvation.test-util'
import {blk, batch} from './fallback.test-util'

describe('FallbackDataSource — a source that claims the tip but does not deliver it: who is slow', () => {
    it('fails over a primary that claims the tip but only yields empty batches', async () => {
        // Its head keeps up with the chain, so claim against claim it is never behind; every empty
        // batch also resets the staleness clock. Only the time spent waiting on it shows the problem.
        let t = setup(async function* (req, env) {
            yield batch([blk(req.from)]) // at the tip: arms the lag trigger
            for (let i = 0; i < 100; i++) {
                env.wait(5000) // a long poll that returns nothing
                env.advanceChain(5)
                yield batch([])
            }
        })
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
        // not before `maxStalenessMs` of waiting on the source has passed
        expect(t.now()).toBeGreaterThan(180_000)
        expect(t.now()).toBeLessThan(240_000)
    })

    it('fails over a primary that claims the tip but delivers slower than the chain grows', async () => {
        let t = setup(async function* (req, env) {
            yield batch([blk(req.from)])
            for (let n = req.from + 1; n < req.from + 200; n++) {
                env.wait(5000)
                env.advanceChain(5) // 5 blocks produced for each one delivered
                yield batch([blk(n)])
            }
        })
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
    })

    for (let finalized of [false, true]) {
        let kind = finalized ? 'finalized' : 'unfinalized'
        it(`keeps a healthy primary when only the consumer is slow (${kind} stream, clocked)`, async () => {
            // The source has every batch ready at once; the handler takes 10 s per batch while the
            // chain moves on. All the time is the consumer's, however long it lasts.
            let t = setup(async function* (req, env) {
                for (let n = req.from; n < req.from + 200; n++) {
                    env.advanceChain(5)
                    yield batch([blk(n)])
                }
            })
            let req = {from: 100, to: 299}
            let stream = finalized ? t.fb.getFinalizedStream(req) : t.fb.getStream(req)
            expect(await drive(t, stream, 10_000)).toBe(299)

            expect(t.fb.metrics().activeIndex).toBe(0)
            expect(t.s1.calls).toHaveLength(0)
            expect(t.now()).toBeGreaterThan(1_800_000) // half an hour behind, never failed over
        })
    }

    it('keeps a primary that the consumer waits on a little, when the consumer takes most of the time', async () => {
        // 1 s of source time and 9 s of handler time per block, while the chain makes 4 blocks in
        // those 10 s. The wait on the source adds up to more than `maxStalenessMs`, but the source
        // supplies 2.5 times the chain's rate: the consumer is what holds the stream back, and the
        // judgement says so.
        let t = setup(async function* (req, env) {
            for (let n = req.from; n < req.from + 400; n++) {
                env.wait(1000)
                env.advanceChain(4)
                yield batch([blk(n)])
            }
        })
        let verdicts = new Set<string>()
        let last: number | undefined
        for await (let b of t.fb.getStream({from: 100, to: 499})) {
            last = b.blocks[b.blocks.length - 1].header.number
            let p = t.fb.metrics().pace
            if (p) verdicts.add(`${p.verdict}/${p.shortfall ?? ''}`)
            t.consume(9000)
        }
        expect(last).toBe(499)
        expect(t.fb.metrics().activeIndex).toBe(0)
        expect([...verdicts]).toEqual(['consumer_too_slow/'])
    })

    // The chain makes 10 blocks/s here: 40 blocks during each 4 s wait on the source, which then
    // delivers 60 (15 blocks/s, 1.5 times the chain's rate), and as many during the consumer's time.
    function pipeline(env: Env, consumerMs: number) {
        return async function* (req: StreamRequest) {
            let n = req.from
            yield batch([blk(n++)])
            for (let i = 0; i < 300; i++) {
                env.wait(4000)
                env.advanceChain(40)
                yield batch(Array.from({length: 60}, () => blk(n++)))
                env.advanceChain(consumerMs / 100) // the chain went on while the consumer worked
            }
        }
    }

    it('fails over a source that is faster than the chain but too slow for the consumer', async () => {
        // The consumer handles the 60 blocks in 2.8 s, about 2.1 times the chain's rate. Source and
        // consumer together manage under 10 blocks/s, so the stream falls behind for good; this
        // consumer would keep up with a source at 19 blocks/s or more.
        let t: ReturnType<typeof setup> = setup((req, env) => pipeline(env, 2800)(req))
        await drive(t, t.fb.getStream({from: 100}), 2800)

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('too_slow_for_pipeline')
        expect(t.fb.metrics().sources[0].cause?.detail).toContain('too slow for the consumer: needs 19 blocks/s')
    })

    it("fails over a source below twice the chain's rate when the consumer is slower than that", async () => {
        // The consumer handles the 60 blocks in 4 s, 1.5 times the chain's rate: under the 2x
        // headroom, so it is not compensated for, and the source has to supply 2x itself.
        let t: ReturnType<typeof setup> = setup((req, env) => pipeline(env, 4000)(req))
        await drive(t, t.fb.getStream({from: 100}), 4000)

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('too_slow_for_pipeline')
        expect(t.fb.metrics().sources[0].cause?.detail).toContain('needs with a slow consumer')
    })

    for (let [consumerHeadroom, kept] of [
        [undefined, true],
        [3, false],
    ] as const) {
        let name = `${kept ? 'keeps' : 'fails over'} a source at twice the chain's rate with a slow consumer`
        it(`${name} (consumerHeadroom ${consumerHeadroom ?? 'default'})`, async () => {
            // The source delivers 81 blocks per 4 s wait, just over 2x the chain's 10 blocks/s; the
            // consumer handles about the chain's rate. With the default headroom of 2 the source
            // supplies enough and the consumer is reported as the bottleneck; with 3 it does not.
            let t = setup(
                async function* (req, env) {
                    let n = req.from
                    yield batch([blk(n++)])
                    for (let i = 0; i < 120; i++) {
                        env.wait(4000)
                        env.advanceChain(40)
                        yield batch(Array.from({length: 81}, () => blk(n++)))
                        env.advanceChain(80)
                    }
                },
                consumerHeadroom == null ? {} : {consumerHeadroom},
            )
            let verdicts = new Set<string>()
            for await (let _ of t.fb.getStream({from: 100})) {
                let p = t.fb.metrics().pace
                if (p) verdicts.add(p.verdict)
                if (t.fb.metrics().activeIndex !== 0) break
                t.consume(8000) // 81 blocks in 8 s: about the chain's rate
            }
            if (kept) {
                expect(t.fb.metrics().activeIndex).toBe(0)
                expect([...verdicts]).toEqual(['consumer_too_slow'])
            } else {
                expect(t.fb.metrics().activeIndex).toBe(1)
                expect(t.fb.metrics().sources[0].cause?.reason).toBe('too_slow_for_pipeline')
                expect(t.fb.metrics().sources[0].cause?.detail).toContain('it needs with a slow consumer, 3x the chain')
            }
        })
    }


    // A primary that claims the tip and yields only empty batches, one per 5 s of waiting.
    const emptyBatches = async function* (req: StreamRequest, env: Env) {
        yield batch([blk(req.from)])
        for (let i = 0; i < 300; i++) {
            env.wait(5000)
            env.advanceChain(5)
            yield batch([])
        }
    }

    it('judges the pace every paceWindowMs of waiting, whatever maxStalenessMs is', async () => {
        let t = setup(emptyBatches, {maxStalenessMs: 600_000, paceWindowMs: 60_000})
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
        expect(t.fb.metrics().sources[0].cause?.detail).toContain('over 60000ms of waiting on it')
        // The window opens once the stream is more than 10 blocks behind (t=15 s); 60 s later it is
        // judged. With maxStalenessMs as the window it would take ten times as long.
        expect(t.now()).toBeGreaterThanOrEqual(75_000)
        expect(t.now()).toBeLessThanOrEqual(85_000)
    })

    it('is off with paceWindowMs: null', async () => {
        let t = setup(emptyBatches, {paceWindowMs: null})
        await drive(t, t.fb.getStream({from: 100}))
        expect(t.fb.metrics().activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('stays on with the staleness trigger disabled', async () => {
        let t = setup(emptyBatches, {maxStalenessMs: null})
        await drive(t, t.fb.getStream({from: 100}))
        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
    })
})
