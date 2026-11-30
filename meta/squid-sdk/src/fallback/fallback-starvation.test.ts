import type {BlockBatch, BlockRef, BlockStream, StreamRequest} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import type {FallbackPolicy} from './policy'
import {type TestBlock, blk, batch, MockSource, fallback, wait} from './test-util'

describe('FallbackDataSource — a source that claims the tip but does not deliver it', () => {
    // The clock is the test's: time that passes inside a source's generator is time the stream
    // waited on that source; time that passes in the consumer loop is the consumer's.
    type Env = {wait: (ms: number) => void; advanceChain: (blocks: number) => void}

    function setup(
        primary: (req: StreamRequest, env: Env) => AsyncGenerator<BlockBatch<TestBlock>>,
        policy: FallbackPolicy = {},
        opts: {tip?: number; primaryHead?: (env: Env) => Promise<BlockRef>} = {},
    ) {
        let now = 0
        let tip = opts.tip ?? 100
        let env = {
            wait: (ms: number) => {
                now += ms
            },
            advanceChain: (blocks: number) => {
                tip += blocks
            },
        }
        let claim = async () => ({number: tip, hash: '0x'})
        let primaryHead = opts.primaryHead
        let primaryClaim = primaryHead ? () => primaryHead(env) : claim
        let s0 = new MockSource((req) => primary(req, env), {head: primaryClaim, finalizedHead: primaryClaim})
        let s1 = new MockSource(
            async function* (req) {
                let blocks: TestBlock[] = []
                for (let n = req.from; n <= tip; n++) blocks.push(blk(n))
                yield batch(blocks)
            },
            {head: claim, finalizedHead: claim},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: 180_000,
            headTtlMs: 0,
            cooldownMs: 600_000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
            ...policy,
        })
        let consume = (ms: number) => {
            now += ms
        }
        return {fb, s0, s1, consume, tip: () => tip, now: () => now}
    }

    // Reads until the stream leaves the primary or ends; the consumer takes `consumerMs` per batch.
    async function drive(t: ReturnType<typeof setup>, stream: BlockStream<TestBlock>, consumerMs = 0) {
        let last: number | undefined
        for await (let b of stream) {
            if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
            if (t.fb.activeIndex !== 0) break
            t.consume(consumerMs)
        }
        return last
    }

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

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('no_delivery')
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

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('slower_than_chain')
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

            expect(t.fb.activeIndex).toBe(0)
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
        expect(t.fb.activeIndex).toBe(0)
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

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('too_slow_for_pipeline')
        expect(t.fb.health[0].cause?.detail).toContain('too slow for the consumer: needs 19 blocks/s')
    })

    it("fails over a source below twice the chain's rate when the consumer is slower than that", async () => {
        // The consumer handles the 60 blocks in 4 s, 1.5 times the chain's rate: under the 2x
        // headroom, so it is not compensated for, and the source has to supply 2x itself.
        let t: ReturnType<typeof setup> = setup((req, env) => pipeline(env, 4000)(req))
        await drive(t, t.fb.getStream({from: 100}), 4000)

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('too_slow_for_pipeline')
        expect(t.fb.health[0].cause?.detail).toContain('needs with a slow consumer')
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
                if (t.fb.activeIndex !== 0) break
                t.consume(8000) // 81 blocks in 8 s: about the chain's rate
            }
            if (kept) {
                expect(t.fb.activeIndex).toBe(0)
                expect([...verdicts]).toEqual(['consumer_too_slow'])
            } else {
                expect(t.fb.activeIndex).toBe(1)
                expect(t.fb.health[0].cause?.reason).toBe('too_slow_for_pipeline')
                expect(t.fb.health[0].cause?.detail).toContain('it needs with a slow consumer, 3x the chain')
            }
        })
    }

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
        expect(t.fb.activeIndex).toBe(0)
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

            expect(t.fb.activeIndex).toBe(1)
            expect(t.fb.health[0].cause?.reason).toBe('slower_than_chain')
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
        expect(t.fb.activeIndex).toBe(0)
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

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('no_delivery')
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
        expect(t.fb.activeIndex).toBe(0)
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
        expect(t.fb.activeIndex).toBe(1)
    })

    it("does not count the time of its own head requests as the consumer's", async () => {
        // The primary's head request hangs for a minute and then fails, after every empty batch.
        // That minute is neither the consumer's time nor a wait for a batch: the consumer is instant,
        // so the 5 s waits on the source are what holds the stream back.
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
                primaryHead: async (env) => {
                    env.wait(60_000)
                    throw new Error('head request timed out')
                },
            },
        )
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('no_delivery')
    })

    it('does not let a slow head endpoint excuse a source slower than the chain', async () => {
        // The batch processor asks the fallback for the chain head between batches, and that request
        // goes to the active source. Here it takes 40 s every time, while the chain makes a block a
        // second. The source supplies a block per 5 s of waiting on it: slower than the chain, however
        // much of the stream's time goes to the head requests.
        let t: ReturnType<typeof setup> = setup(
            async function* (req, env) {
                yield batch([blk(req.from)])
                for (let n = req.from + 1; n < req.from + 200; n++) {
                    env.wait(5000)
                    env.advanceChain(5)
                    yield batch([blk(n)])
                }
            },
            {},
            {
                primaryHead: async (env) => {
                    env.wait(40_000)
                    env.advanceChain(40)
                    return {number: t.tip(), hash: '0x'}
                },
            },
        )
        for await (let _ of t.fb.getStream({from: 100})) {
            if (t.fb.activeIndex !== 0) break
            await t.fb.getHead()
        }

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('slower_than_chain')
    })

    it('fails over a source slower than the chain even when the consumer is slower still', async () => {
        // A block per second of waiting on the source while the chain makes two; the handler takes
        // 9 s per block. The consumer holds the stream back most, but the source would as soon as
        // the consumer sped up.
        let t = setup(async function* (req, env) {
            yield batch([blk(req.from)])
            for (let n = req.from + 1; n < req.from + 400; n++) {
                env.wait(1000)
                env.advanceChain(20)
                yield batch([blk(n)])
            }
        })
        await drive(t, t.fb.getStream({from: 100}), 9000)

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('slower_than_chain')
    })

    it('reports the lag it acts on, not the one a cached claim suggests', async () => {
        // The steady 20 blocks behind again, with claims cached for 5 s. When the cached lag reads
        // "caught up", the fallback polls and finds 20; the lag gauge has to say so too.
        let n = 100
        let t = setup(
            async function* (_req, env) {
                yield batch([blk(100)])
                env.advanceChain(15)
                for (let i = 0; i < 60; i++) {
                    env.wait(1000)
                    env.advanceChain(5)
                    yield batch(Array.from({length: 5}, () => blk(++n)))
                }
            },
            {headTtlMs: 5000},
            {tip: 105},
        )
        let lowest = Number.POSITIVE_INFINITY
        for await (let _ of t.fb.getStream({from: 100, to: 400})) {
            if (t.now() > 10_000) lowest = Math.min(lowest, t.fb.metrics().lag)
        }

        expect(lowest).toBeGreaterThan(10)
    })

    it('compares progress with the chain over the same time span when the claims are cached', async () => {
        // The chain grows 1 block/s and claims are cached for 5 s, so a cached claim can be up to
        // 4 blocks old. The second window opens on a claim that is 4 s old and is judged on a fresh
        // one: the measured lag goes up by 1 while the stream actually got 3 blocks closer.
        let n = 100
        let deliver = (count: number) => batch(Array.from({length: count}, () => blk(++n)))
        let t = setup(
            async function* (_req, env) {
                let tick = (seconds: number) => {
                    env.wait(seconds * 1000)
                    env.advanceChain(seconds)
                }
                yield batch([blk(100)]) // t=0: 5 behind, arms the trigger
                env.advanceChain(500)
                for (let i = 0; i < 5; i++) {
                    tick(1)
                    yield deliver(1) // t=5: the claim is polled again, the first window opens
                }
                for (let i = 0; i < 180; i++) {
                    tick(1)
                    yield deliver(2) // twice the chain's pace: clearly catching up
                }
                tick(4)
                yield deliver(8) // t=189: first window judged on a claim polled at t=185; the next opens
                for (let i = 0; i < 181; i++) {
                    tick(1)
                    yield deliver(i < 3 ? 2 : 1) // 184 blocks in 181 s: 3 blocks closer
                }
                // t=370: the second window is judged on a claim polled just now
            },
            {headTtlMs: 5000},
            {tip: 105},
        )
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.now()).toBe(370_000)
        expect(t.fb.activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('does not count a finality step from before the window as growth inside it', async () => {
        // Finalized stream, claims cached for 5 s. Finality steps 100 blocks ahead 2 s after a poll,
        // and the next window opens 2 s later, still on the cached claim. In that window there is no
        // step and the source serves 91 blocks: the stream gets 91 blocks closer.
        let n = 100
        let deliver = (count: number) => batch(Array.from({length: count}, () => blk(++n)))
        let t = setup(
            async function* (_req, env) {
                yield batch([blk(100)]) // t=0: 5 behind, arms the trigger
                env.advanceChain(1000)
                for (let i = 0; i < 5; i++) {
                    env.wait(1000)
                    yield deliver(1) // t=5: the claim is polled again, the first window opens
                }
                for (let i = 0; i < 180; i++) {
                    env.wait(1000)
                    yield deliver(4) // t=185: last poll before the step
                }
                env.wait(2000)
                env.advanceChain(100) // t=187: the finality step
                env.wait(2000)
                yield deliver(8) // t=189: the first window is judged and the next one opens
                for (let i = 0; i < 181; i++) {
                    env.wait(1000)
                    yield i % 2 === 0 ? deliver(1) : batch([])
                }
                // t=370: the second window is judged
            },
            {headTtlMs: 5000},
            {tip: 105},
        )
        await drive(t, t.fb.getFinalizedStream({from: 100}))

        expect(t.now()).toBe(370_000)
        expect(t.fb.activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('opens the window on the lag as it is after its own head request, not before', async () => {
        // The primary's first head request takes a minute, and the chain grows by 60 blocks in that
        // time. The window that opens right after it must start from the lag as it is then. The
        // source then serves 211 blocks while the chain grows by 181: the stream gets 30 closer.
        let n = 100
        let deliver = (count: number) => batch(Array.from({length: count}, () => blk(++n)))
        let headRequests = 0
        let t: ReturnType<typeof setup> = setup(
            async function* (_req, env) {
                yield batch([blk(100)]) // t=0: 5 behind, arms the trigger
                env.advanceChain(1000)
                for (let i = 0; i < 182; i++) {
                    env.wait(1000)
                    env.advanceChain(1)
                    yield deliver(i > 0 && i <= 30 ? 2 : 1)
                }
            },
            {},
            {
                tip: 105,
                primaryHead: async (env) => {
                    if (headRequests++ === 0) {
                        env.wait(60_000)
                        env.advanceChain(60)
                    }
                    return {number: t.tip(), hash: '0x'}
                },
            },
        )
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.now()).toBe(242_000)
        expect(t.fb.activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('does not let a cached claim close the window while the stream is still behind', async () => {
        // Chain and source both move 5 blocks/s and the stream stays 20 behind. With claims cached
        // for 5 s, the lag measured against a cached claim drops to 10 and below before every new
        // poll, which looks like catching up although the stream never does.
        let n = 100
        let t = setup(
            async function* (_req, env) {
                yield batch([blk(100)]) // t=0: 5 behind, arms the trigger
                env.advanceChain(15)
                for (let i = 0; i < 400; i++) {
                    env.wait(1000)
                    env.advanceChain(5)
                    yield batch(Array.from({length: 5}, () => blk(++n)))
                }
            },
            {headTtlMs: 5000},
            {tip: 105},
        )
        await drive(t, t.fb.getStream({from: 100}))

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('slower_than_chain')
        // the window is neither closed nor judged early when the cached claim is corrected
        expect(t.now()).toBeGreaterThan(180_000)
        expect(t.now()).toBeLessThan(200_000)
    })

    it('does not arm the lag trigger when only a cached claim makes the stream look near the tip', async () => {
        // Never within maxLagBlocks of the tip: chain and source both move 5 blocks/s, 20 apart from
        // the start, and the source reports its own head truthfully. Against a claim cached for 5 s
        // the lag reads 10 and less before every new poll; that must not arm the lag trigger, which
        // would then fail this source over for claiming less than the other one. (The pace check is
        // off here: on its own it would fail a source that keeps a steady distance.)
        let n = 99
        let t = setup(
            async function* (_req, env) {
                for (let i = 0; i < 400; i++) {
                    env.wait(1000)
                    env.advanceChain(5)
                    yield batch(Array.from({length: 5}, () => blk(++n)))
                }
            },
            {headTtlMs: 5000, paceWindowMs: null},
            {tip: 119, primaryHead: async () => ({number: n, hash: '0x'})},
        )
        expect(await drive(t, t.fb.getStream({from: 100, to: 2099}))).toBe(2099)

        expect(t.fb.activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('arms at the tip with three sources whose claims are never polled at the same time', async () => {
        // The third source starts in its cooldown, so its claim is first polled a second after the
        // second one's, and their 5 s caches expire at different batch boundaries from then on.
        // (With the staleness trigger on, its own polls would bring them back in step.) The stream
        // catches up and follows the tip for a minute. Then the chain speeds up to 5 blocks/s while
        // the primary still delivers one, and reports its own head truthfully.
        let now = 0
        let extra = 0
        let tip = () => 1100 + Math.floor(now / 1000) + extra
        let claim = async () => ({number: tip(), hash: '0x'})
        let served = 99
        let slow = false
        let s0 = new MockSource(
            async function* (req) {
                let next = req.from
                for (let i = 0; i < 3; i++) {
                    now += 1000
                    yield batch(Array.from({length: 300}, () => blk(next++))) // still in the backlog
                }
                for (let i = 0; i < 60; i++) {
                    now += 1000
                    let blocks: TestBlock[] = []
                    while (next <= tip()) blocks.push(blk(next++))
                    served = next - 1
                    yield batch(blocks)
                }
                slow = true
                for (let i = 0; i < 60; i++) {
                    now += 1000
                    extra += 4
                    served = next
                    yield batch([blk(next++)])
                }
            },
            {head: async () => ({number: slow ? served : tip(), hash: '0x'})},
        )
        let standby = () =>
            new MockSource(
                async function* (req) {
                    let blocks: TestBlock[] = []
                    for (let n = req.from; n <= tip(); n++) blocks.push(blk(n))
                    yield batch(blocks)
                },
                {head: claim},
            )
        let s1 = standby()
        let s2 = standby()
        let fb = fallback([s0, s1, s2], {
            maxStalenessMs: null,
            headTtlMs: 5000,
            cooldownMs: 2000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        fb.health[2].onStreamError()

        for await (let _ of fb.getStream({from: 100})) {
            if (fb.activeIndex !== 0) break
        }
        expect(fb.activeIndex).toBe(1)
        expect(fb.health[0].cause?.reason).toBe('lag')
    })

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

        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('no_delivery')
        expect(t.fb.health[0].cause?.detail).toContain('over 60000ms of waiting on it')
        // The window opens once the stream is more than 10 blocks behind (t=15 s); 60 s later it is
        // judged. With maxStalenessMs as the window it would take ten times as long.
        expect(t.now()).toBeGreaterThanOrEqual(75_000)
        expect(t.now()).toBeLessThanOrEqual(85_000)
    })

    it('is off with paceWindowMs: null', async () => {
        let t = setup(emptyBatches, {paceWindowMs: null})
        await drive(t, t.fb.getStream({from: 100}))
        expect(t.fb.activeIndex).toBe(0)
        expect(t.s1.calls).toHaveLength(0)
    })

    it('stays on with the staleness trigger disabled', async () => {
        let t = setup(emptyBatches, {maxStalenessMs: null})
        await drive(t, t.fb.getStream({from: 100}))
        expect(t.fb.activeIndex).toBe(1)
        expect(t.fb.health[0].cause?.reason).toBe('no_delivery')
    })
})
