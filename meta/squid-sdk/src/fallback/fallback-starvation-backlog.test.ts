import {describe, expect, it} from 'vitest'

import {setup, drive} from './starvation.test-util'
import {type TestBlock, blk, batch} from './fallback.test-util'

describe('FallbackDataSource — a source that claims the tip but does not deliver it: backlogs and spells', () => {
    it('keeps a primary that is working through a backlog and getting closer to the tip', async () => {
        // The stream arms at the tip, then the chain jumps 6000 blocks ahead. The source is the
        // bottleneck (the consumer is instant), but each batch brings the stream closer.
        let t = setup(async function* (req, env) {
            yield batch([blk(req.from)])
            env.advanceChain(6000)
            for (let n = req.from + 1; n <= 6100; n += 20) {
                env.wait(5000)
                env.advanceChain(2)
                yield batch(Array.from({length: 20}, (_, i) => blk(n + i)))
            }
        })
        let last = await drive(t, t.fb.getStream({from: 100, to: 6100}))

        expect(last).toBe(6100)
        expect(t.fb.metrics().activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    for (let behind of [50, 100_000]) {
        it(`fails over a primary slower than the chain when the stream starts ${behind} blocks behind`, async () => {
            // The lag trigger never arms: the stream never gets within maxLagBlocks of the tip. That
            // is what a restart after a minute of downtime looks like, and a source that is slower
            // than the chain will never finish this backfill.
            let t = setup(
                async function* (req, env) {
                    for (let n = req.from; n < req.from + 100; n++) {
                        env.wait(5000)
                        env.advanceChain(5)
                        yield batch([blk(n)])
                    }
                },
                {},
                {tip: 100 + behind},
            )
            await drive(t, t.fb.getStream({from: 100}))

            expect(t.fb.metrics().activeIndex).toBe(1)
            expect(t.fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
            expect(t.now()).toBeGreaterThan(180_000)
            expect(t.now()).toBeLessThan(200_000)
        })
    }

    it('keeps a primary in a historical backfill that gets closer to the tip', async () => {
        // 100_000 blocks behind and never armed. The consumer waits on the source all the time, but
        // each batch brings 20 blocks while the chain makes 5.
        let t = setup(
            async function* (req, env) {
                for (let n = req.from; n < req.from + 2000; n += 20) {
                    env.wait(5000)
                    env.advanceChain(5)
                    yield batch(Array.from({length: 20}, (_, i) => blk(n + i)))
                }
            },
            {},
            {tip: 100_000},
        )
        expect(await drive(t, t.fb.getStream({from: 100, to: 2099}))).toBe(2099)
        expect(t.fb.metrics().activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('reports the pace while the stream is behind, and nothing once it is back near the tip', async () => {
        // 10_000 blocks behind; 200 blocks per 5 s against the chain's 5: judged as keeping up after
        // 180 s of waiting, near the tip after about 250 s.
        let t = setup(
            async function* (req, env) {
                let n = req.from
                while (true) {
                    env.wait(5000)
                    env.advanceChain(5)
                    let blocks: TestBlock[] = []
                    while (blocks.length < 200 && n <= t.tip()) blocks.push(blk(n++))
                    yield batch(blocks)
                }
            },
            {},
            {tip: 10_100},
        )
        let seen: (string | undefined)[] = ['before']
        for await (let _ of t.fb.getStream({from: 100})) {
            let v = t.fb.metrics().pace?.verdict
            if (seen[seen.length - 1] !== v) seen.push(v)
            if (t.now() > 400_000) break
        }
        expect(seen).toEqual(['before', undefined, 'keeping_up', undefined])
    })

    it('fails over a primary that stops delivering in the middle of a backfill while claiming more', async () => {
        // Never armed, and not idle at its own claim (it claims the tip), so neither the lag trigger
        // nor the idle check applies; the empty batches keep the staleness clock quiet.
        let t = setup(
            async function* (req, env) {
                yield batch([blk(req.from)])
                for (let i = 0; i < 100; i++) {
                    env.wait(5000)
                    yield batch([])
                }
            },
            {},
            {tip: 100_000},
        )
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
    })

    it('starts over when the stream gets back within maxLagBlocks of the tip', async () => {
        // Two spells behind the tip, 150 s of waiting each, with a batch that catches up in between:
        // neither spell reaches `maxStalenessMs`, and they do not add up.
        let t = setup(async function* (req, env) {
            let n = req.from
            yield batch([blk(n)])
            for (let spell = 0; spell < 2; spell++) {
                env.advanceChain(50)
                for (let i = 0; i < 30; i++) {
                    env.wait(5000)
                    yield batch([])
                }
                let blocks: TestBlock[] = []
                while (n < t.tip()) blocks.push(blk(++n))
                yield batch(blocks) // caught up
            }
        })
        expect(await drive(t, t.fb.getStream({from: 100, to: 200}))).toBe(200)
        expect(t.fb.metrics().activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('also covers a primary whose claim is unknown', async () => {
        // Its head request fails, so the lag trigger decides nothing; the stream still falls behind
        // while it waits on this source.
        let t = setup(
            async function* (req, env) {
                yield batch([blk(req.from)])
                for (let i = 0; i < 100; i++) {
                    env.wait(5000)
                    env.advanceChain(5)
                    yield batch([])
                }
            },
            {},
            {
                primaryHead: async () => {
                    throw new Error('head unavailable')
                },
            },
        )
        await drive(t, t.fb.getStream({from: 100}))
        expect(t.fb.metrics().activeIndex).toBe(1)
    })
})
