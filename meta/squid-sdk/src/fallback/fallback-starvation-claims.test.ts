import {describe, expect, it} from 'vitest'

import {classifyError} from './diagnostics'
import {setup, drive} from './starvation.test-util'
import {type TestBlock, blk, batch, MockSource, fallback, healthOf} from './fallback.test-util'

describe('FallbackDataSource — a source that claims the tip but does not deliver it: head requests and cached claims', () => {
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

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('no_delivery')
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
            if (t.fb.metrics().activeIndex !== 0) break
            await t.fb.getHead()
        }

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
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

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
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
        expect(t.fb.metrics().activeIndex).toBe(0)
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
        expect(t.fb.metrics().activeIndex).toBe(0)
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
        expect(t.fb.metrics().activeIndex).toBe(0)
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

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
        // the window is neither closed nor judged early when the cached claim is corrected
        expect(t.now()).toBeGreaterThan(180_000)
        expect(t.now()).toBeLessThan(200_000)
    })

    it('fails over a source that keeps a steady distance behind the tip once the stream has read it', async () => {
        // Chain and source both move 5 blocks/s, 20 apart from the start, and the source reports
        // its own head truthfully: it lags the chain by more than maxLagBlocks, and the stream has
        // read everything it claims. (The pace check is off here, so this is the lag trigger.)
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
        await drive(t, t.fb.getStream({from: 100, to: 2099}))

        expect(t.fb.metrics().activeIndex).toBe(1)
        expect(t.fb.metrics().sources[0].cause?.reason).toBe('lag')
        expect(t.now()).toBeLessThan(10_000)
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
        healthOf(fb, 2).onFailure(classifyError('stream', new Error('down')))

        for await (let _ of fb.getStream({from: 100})) {
            if (fb.metrics().activeIndex !== 0) break
        }
        expect(fb.metrics().activeIndex).toBe(1)
        expect(fb.metrics().sources[0].cause?.reason).toBe('lag')
    })
})
