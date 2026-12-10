import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import type {FallbackPolicy} from './policy'
import {type TestBlock, blk, batch, MockSource, ranked, fallback} from './fallback.test-util'

describe('FallbackDataSource — sources that are slower than the chain for a while', () => {
    // The chain makes 4 blocks/s and the stream starts 200_000 blocks behind. Each source delivers
    // `rate(block)` blocks per second, never past the tip, and always claims the tip. The consumer
    // takes `consumerMsPerBlock` (instant by default). Runs until the stream is within 10 blocks of
    // the tip, past `untilBlock`, or for `limitMs`. `failures` has the detail of each failover.
    async function backfill(
        rates: ((block: number) => number)[],
        policy: FallbackPolicy = {},
        limitMs = 40_000_000,
        opts: {consumerMsPerBlock?: number; untilBlock?: number} = {},
    ) {
        let now = 0
        let tip = () => 200_000 + 4 * Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let sources = rates.map(
            (rate) =>
                new MockSource(
                    async function* (req) {
                        let next = req.from
                        while (true) {
                            now += 1000
                            let blocks: TestBlock[] = []
                            let n = rate(next)
                            for (let i = 0; i < n && next <= tip(); i++) blocks.push(blk(next++))
                            yield batch(blocks)
                        }
                    },
                    {head: claim},
                ),
        )
        let fb = fallback(sources, {clock: () => now, ...policy})

        let switches: {at: number; to: number}[] = []
        let failures: string[] = []
        let activeMs = sources.map(() => 0)
        let prev: number | undefined
        let prevNow = 0
        let last = -1
        for await (let b of fb.getStream({from: 0})) {
            let active = fb.metrics().activeIndex!
            if (prev != null && active !== prev) {
                switches.push({at: prevNow, to: active})
                failures.push(fb.metrics().sources[prev].cause?.detail ?? '')
            }
            activeMs[active] += now - prevNow
            prev = active
            prevNow = now
            if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
            if (tip() - last <= 10 || now >= limitMs || last >= (opts.untilBlock ?? Number.POSITIVE_INFINITY)) break
            now += b.blocks.length * (opts.consumerMsPerBlock ?? 0)
        }
        return {fb, sources, switches, failures, activeMs, endedAt: now}
    }

    // Like a Portal: fast, except in a stretch of heavy blocks where it makes 3 blocks/s.
    const heavyFor = (blocks: number) => (block: number) => (block >= 100_000 && block < 100_000 + blocks ? 3 : 400)
    // Like an RPC endpoint in a backfill: 1 block/s throughout.
    const slow = () => 1

    it('stays on a source that crosses a short stretch where it is slower than the chain', async () => {
        // 1800 heavy blocks take the primary 10 minutes, during which the stream loses 600 blocks
        // of the 100_000 it had gained. Nothing is wrong with the source, and the other one is slower.
        let r = await backfill([heavyFor(1800), slow])

        expect(r.switches).toEqual([])
        expect(r.sources[1].calls).toHaveLength(0)
        expect(r.endedAt).toBeLessThan(1_200_000)
    })

    it('fails over after one staleness limit when slowdownGraceMs is 0, and comes back', async () => {
        // No allowance: the primary is failed over in the heavy stretch. The second source loses
        // ground faster, so the stream goes back to the primary and stays.
        let r = await backfill([heavyFor(1800), slow], {slowdownGraceMs: 0})

        expect(r.switches.map((s) => s.to)).toEqual([1, 0])
        expect(r.activeMs[1]).toBeLessThan(250_000)
    })

    it('does not alternate through a long stretch where every source is slower than the chain', async () => {
        // 9000 heavy blocks take the primary 50 minutes: longer than the 15-minute allowance. It is
        // failed over, the second source turns out to lose ground faster, and the stream goes back.
        // The second source is tried once more when its 30 minutes away are over.
        let r = await backfill([heavyFor(9000), slow])

        expect(r.switches.map((s) => s.to)).toEqual([1, 0, 1, 0])
        expect(r.switches[2].at - r.switches[0].at).toBeGreaterThanOrEqual(1_800_000)
        expect(r.activeMs[1]).toBeLessThan(500_000)
        expect(r.endedAt).toBeLessThan(4_000_000)
    })

    for (let [name, rates] of [
        ['the primary', [() => 3, () => 1]],
        ['the second source', [() => 1, () => 3]],
    ] as const) {
        it(`stays on the source that loses ground more slowly when none keeps up: ${name}`, async () => {
            // Neither source ever matches the chain's 4 blocks/s. Each is tried, and from then on the
            // stream spends its time on the better one; the other is only tried again, briefly, each
            // time its growing delay is over.
            let better = rates[0]() > rates[1]() ? 0 : 1
            let r = await backfill([...rates], {slowdownGraceMs: 0}, 3 * 3_600_000)

            expect(r.activeMs[1 - better] / r.endedAt).toBeLessThan(0.1)
            expect(r.switches.length).toBeLessThanOrEqual(6)
        })
    }

    it('goes back to the best of three sources when none keeps up, wherever it is ranked', async () => {
        // 1, 3 and 2 blocks/s against the chain's 4. Each is tried in turn; the middle one lost
        // ground most slowly, so that is where the stream goes back to and stays.
        let r = await backfill([() => 1, () => 3, () => 2], {slowdownGraceMs: 0}, 3 * 3_600_000)

        expect(r.switches.slice(0, 3).map((s) => s.to)).toEqual([1, 2, 1])
        expect(r.activeMs[1] / r.endedAt).toBeGreaterThan(0.85)
    })

    it('fails over a source that made headway and then stays slow, once the allowance is used up', async () => {
        // The primary gains 100_000 blocks quickly and is slower than the chain from there on. The
        // second source is fine. 15 minutes of that are allowed, not more.
        let r = await backfill([heavyFor(1_000_000), () => 400])
        let failed = r.switches[0]
        let enteredAt = 250_000 // the primary reaches block 100_000 after 100_000 / 400 = 250 s

        expect(failed.to).toBe(1)
        expect(failed.at - enteredAt).toBeGreaterThan(900_000)
        expect(failed.at - enteredAt).toBeLessThan(1_300_000)
        expect(r.fb.metrics().activeIndex).toBe(1)
        expect(r.switches).toHaveLength(1)
    })

    it('allows a slowdown also while a slow consumer keeps the stream falling behind', async () => {
        // The consumer handles 4 blocks/s, the chain's rate, so the stream loses ground all the time
        // and the source (40 blocks/s) is reported as kept with a slow consumer. Then 1800 heavy
        // blocks at 3 blocks/s: slower than the chain, but this source has shown its pace.
        let heavy = (block: number) => (block >= 2000 && block < 3800 ? 3 : 40)
        let r = await backfill([heavy, slow], {}, 40_000_000, {consumerMsPerBlock: 250, untilBlock: 4000})

        expect(r.switches).toEqual([])
        expect(r.sources[1].calls).toHaveLength(0)
    })

    // A first failure in a 1200-block heavy stretch at block 10_000 (with no allowance; kept away
    // for 5 minutes), then a second one in a 1800-block stretch `gapBlocks` later. The fast blocks
    // in between take the primary gapBlocks / 400 seconds, all of it far behind the tip, and none
    // of it is found too slow. Windows are 180 s of waiting, so a short gap disappears into one
    // that passes: what counts is the time until the first window found too slow.
    for (let [gapBlocks, delay] of [
        [160_000, 300_000],
        [8000, 600_000],
    ]) {
        let after = gapBlocks / 400
        it(`after ${after} s of fast blocks in a backfill, keeps the source away for ${delay / 1000} s`, async () => {
            let second = 11_200 + gapBlocks
            let heavy = (block: number) =>
                (block >= 10_000 && block < 11_200) || (block >= second && block < second + 1800) ? 3 : 400
            let r = await backfill([heavy, slow], {slowdownGraceMs: 0, reclaimBackoffMs: 300_000}, 40_000_000, {
                untilBlock: second + 1800,
            })

            let primaryFailures = r.failures.filter((_, i) => r.switches[i].to === 1)
            expect(primaryFailures.length).toBeGreaterThanOrEqual(2)
            expect(primaryFailures[0]).toContain('not preferred again for 300000ms')
            expect(primaryFailures[1]).toContain(`not preferred again for ${delay}ms`)
        })
    }

    it('gives no allowance to a source that delivers nothing', async () => {
        // Empty batches from block 100_000 on: gained ground does not excuse that.
        let r = await backfill([(block) => (block >= 100_000 ? 0 : 400), () => 400])
        let failed = r.switches[0]

        expect(failed.to).toBe(1)
        expect(failed.at - 250_000).toBeLessThan(400_000)
    })
})
