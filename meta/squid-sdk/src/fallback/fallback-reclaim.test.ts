import {describe, expect, it} from 'vitest'

import {FallbackDataSource} from './fallback'
import type {FallbackPolicy} from './policy'
import {type TestBlock, blk, batch, MockSource, fallback, collect, numbers} from './fallback.test-util'

describe('FallbackDataSource — taking back a source that was failed over for not delivering', () => {
    // Both sources follow a chain that makes one block per second and always claim its tip. The
    // second source delivers everything up to the tip once a second. The primary does the same
    // while `primaryKeepsUp(now)`, and otherwise delivers one block per 5 s. While `secondDown(now)`,
    // the second source fails its stream and its head requests. The consumer is instant.
    async function follow(
        policy: FallbackPolicy,
        durationMs: number,
        primaryKeepsUp: (now: number) => boolean = () => false,
        secondDown: (now: number) => boolean = () => false,
    ) {
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let upToTip = (from: number) => {
            let blocks: TestBlock[] = []
            for (let n = from; n <= tip(); n++) blocks.push(blk(n))
            return blocks
        }
        let s0 = new MockSource(
            async function* (req) {
                let next = req.from
                while (true) {
                    if (primaryKeepsUp(now)) {
                        now += 1000
                        let blocks = upToTip(next)
                        next += blocks.length
                        yield batch(blocks)
                    } else {
                        now += 5000
                        yield batch(next <= tip() ? [blk(next++)] : [])
                    }
                }
            },
            {head: claim, finalizedHead: claim},
        )
        let secondClaim = async () => {
            if (secondDown(now)) throw new Error('second source is down')
            return claim()
        }
        let s1 = new MockSource(
            async function* (req) {
                let next = req.from
                while (true) {
                    if (secondDown(now)) throw new Error('second source is down')
                    now += 1000
                    let blocks = upToTip(next)
                    next += blocks.length
                    yield batch(blocks)
                }
            },
            {head: secondClaim, finalizedHead: secondClaim},
        )
        let fb = fallback([s0, s1], {switchUpProbationMs: 0, clock: () => now, ...policy})

        let switches: {at: number; to: number}[] = []
        let onPrimaryMs = 0
        let maxLag = 0
        let last = 99
        let prevNow = 0
        let prevActive: number | undefined
        for await (let b of fb.getStream({from: 100})) {
            let active = fb.metrics().activeIndex!
            if (prevActive != null && active !== prevActive) switches.push({at: prevNow, to: active})
            if (active === 0) onPrimaryMs += now - prevNow
            if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
            maxLag = Math.max(maxLag, tip() - last)
            prevNow = now
            prevActive = active
            if (now >= durationMs) break
        }
        return {fb, switches, primaryShare: onPrimaryMs / now, maxLag}
    }

    const HOUR = 3_600_000

    it('does not go back to it as soon as its cooldown ends (default policy)', async () => {
        // The primary claims the tip the whole time, so a claim-based check would take it back after
        // every 30 s cooldown and the stream would spend most of the hour on it.
        let r = await follow({}, HOUR)

        expect(r.switches.map((s) => s.to)).toEqual([1, 0, 1]) // failed, tried once more, failed again
        expect(r.switches[1].at - r.switches[0].at).toBeGreaterThanOrEqual(1_800_000) // default delay
        expect(r.primaryShare).toBeLessThan(0.15)
        expect(r.fb.metrics().activeIndex).toBe(1)
    })

    it('stops doubling the delay at maxReclaimBackoffMs', async () => {
        let r = await follow(
            {reclaimBackoffMs: 60_000, maxReclaimBackoffMs: 120_000, paceWindowMs: 20_000, cooldownMs: 1000},
            HOUR,
        )

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        let delays = reclaimedAt.map((at, i) => at - failedAt[i])
        expect(delays.length).toBeGreaterThanOrEqual(4)
        for (let [i, d] of [60_000, 120_000, 120_000, 120_000].entries()) {
            expect(delays[i]).toBeGreaterThanOrEqual(d)
            expect(delays[i]).toBeLessThan(d + 30_000)
        }
    })

    it('doubles the delay each time the source fails the same way again', async () => {
        let r = await follow({reclaimBackoffMs: 60_000, paceWindowMs: 20_000, cooldownMs: 1000}, HOUR)

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        let delays = reclaimedAt.map((at, i) => at - failedAt[i])
        expect(delays.length).toBeGreaterThanOrEqual(4)
        for (let i = 0; i < 4; i++) {
            expect(delays[i]).toBeGreaterThanOrEqual(60_000 * 2 ** i)
            expect(delays[i]).toBeLessThan(60_000 * 2 ** i + 30_000)
        }
    })

    it('doubles the delay also when it is shorter than the time it takes to fail the source', async () => {
        // With the default 180 s limit the primary serves for more than 3 minutes before it fails,
        // longer than the 60 s it was kept away. Time spent behind the tip is not good service.
        let r = await follow({reclaimBackoffMs: 60_000, cooldownMs: 1000}, HOUR)

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        let delays = reclaimedAt.map((at, i) => at - failedAt[i])
        expect(delays.length).toBeGreaterThanOrEqual(3)
        for (let i = 0; i < 3; i++) {
            expect(delays[i]).toBeGreaterThanOrEqual(60_000 * 2 ** i)
            expect(delays[i]).toBeLessThan(60_000 * 2 ** i + 30_000)
        }
    })

    it('starts from the base delay again after the source has kept up for as long as it was kept away', async () => {
        // Slow until t=100 s (fails once), fine until t=1000 s, slow again after. The second failure
        // comes after more than the 60 s delay of good service, so it is treated as a first one.
        let r = await follow(
            {reclaimBackoffMs: 60_000, paceWindowMs: 20_000, cooldownMs: 1000},
            1_400_000,
            (now) => now >= 100_000 && now < 1_000_000,
        )

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        expect(failedAt.length).toBeGreaterThanOrEqual(2)
        expect(failedAt[1]).toBeGreaterThan(1_000_000)
        expect(reclaimedAt[1] - failedAt[1]).toBeLessThan(60_000 + 30_000) // not doubled
    })

    it('counts short spells behind the tip as good service when none is judged too slow', async () => {
        // Taken back at about t=100 s, the primary falls more than 10 blocks behind every 28 s and
        // catches up again before 20 s of waiting on it are judged, until t=400 s, and stays slow
        // after. Nothing found it too slow in those minutes: when it fails, it is a first failure.
        let r = await follow(
            {reclaimBackoffMs: 60_000, paceWindowMs: 20_000, cooldownMs: 1000},
            900_000,
            (now) => now >= 100_000 && now < 400_000 && (now - 100_000) % 28_000 >= 18_000,
        )

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        expect(failedAt[0]).toBeLessThan(100_000)
        expect(failedAt[1]).toBeGreaterThan(400_000) // the short spells did not fail it
        let retried = reclaimedAt.find((at) => at > failedAt[1])!
        expect(retried - failedAt[1]).toBeLessThan(90_000) // the base delay, not a doubled one
    })

    it('counts time without a reference as good service', async () => {
        // The primary fails, then the second source goes down for 6 minutes, so the primary is used
        // again with nothing to compare it against. Nothing shows it behind in those minutes, which
        // are longer than the 60 s delay: once the second source is back and the primary fails
        // again, that is a first failure with the base delay.
        let r = await follow(
            {reclaimBackoffMs: 60_000, paceWindowMs: 20_000, cooldownMs: 1000},
            900_000,
            () => false,
            (now) => now >= 50_000 && now < 410_000,
        )

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        expect(failedAt[0]).toBeLessThan(50_000) // failed over before the outage
        expect(failedAt[1]).toBeGreaterThan(410_000) // failed again after it
        let reclaimed = r.switches.find((s) => s.to === 0 && s.at > failedAt[1])!
        expect(reclaimed.at - failedAt[1]).toBeGreaterThanOrEqual(60_000)
        expect(reclaimed.at - failedAt[1]).toBeLessThan(90_000) // the base delay, not a doubled one
    })

    // The primary is slow until t=100 s (fails once, kept away for 60 s), keeps up until t=400 s and
    // is slow again after. While it keeps up, the consumer opens a new stream every `streamMs`, as
    // the batch processor does after a chain reorganisation. None of those streams lasts as long as
    // the delay, but together they are several minutes of good service: the second failure is a
    // first one again. In the second case no stream even lasts until the claims are polled again.
    for (let [streamMs, headTtlMs] of [
        [30_000, 5000],
        [3000, 40_000],
    ])
        it(`adds up good service across streams of ${streamMs} ms (claims cached for ${headTtlMs} ms)`, async () => {
            let now = 0
            let tip = () => 100 + Math.floor(now / 1000)
            let claim = async () => ({number: tip(), hash: '0x'})
            let upToTip = (from: number) => {
                let blocks: TestBlock[] = []
                for (let n = from; n <= tip(); n++) blocks.push(blk(n))
                return blocks
            }
            let keepsUp = () => now >= 100_000 && now < 400_000
            let s0 = new MockSource(
                async function* (req) {
                    let next = req.from
                    while (true) {
                        if (keepsUp()) {
                            now += 1000
                            let blocks = upToTip(next)
                            next += blocks.length
                            yield batch(blocks)
                        } else {
                            now += 5000
                            yield batch(next <= tip() ? [blk(next++)] : [])
                        }
                    }
                },
                {head: claim},
            )
            let s1 = new MockSource(
                async function* (req) {
                    let next = req.from
                    while (true) {
                        now += 1000
                        let blocks = upToTip(next)
                        next += blocks.length
                        yield batch(blocks)
                    }
                },
                {head: claim},
            )
            let fb = fallback([s0, s1], {
                switchUpProbationMs: 0,
                clock: () => now,
                reclaimBackoffMs: 60_000,
                paceWindowMs: 20_000,
                cooldownMs: 1000,
                headTtlMs,
            })

            let last = 99
            let prev: number | undefined
            let failedAt: number[] = []
            let reclaimedAt: number[] = []
            while (now < 700_000) {
                let startedAt = now
                for await (let b of fb.getStream({from: last + 1})) {
                    let active = fb.metrics().activeIndex!
                    if (prev === 0 && active === 1) failedAt.push(now)
                    if (prev === 1 && active === 0) reclaimedAt.push(now)
                    prev = active
                    if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
                    if (now >= 700_000) break
                    if (now - startedAt >= streamMs && keepsUp()) break
                }
            }

            expect(failedAt[0]).toBeLessThan(100_000)
            expect(failedAt[1]).toBeGreaterThan(400_000)
            expect(reclaimedAt[1] - failedAt[1]).toBeGreaterThanOrEqual(60_000)
            expect(reclaimedAt[1] - failedAt[1]).toBeLessThan(100_000) // the base delay, not a doubled one
        })

    it('takes it back right after the cooldown with reclaimBackoffMs: 0', async () => {
        let r = await follow({reclaimBackoffMs: 0, paceWindowMs: 20_000, cooldownMs: 1000}, 600_000)

        let failedAt = r.switches.filter((s) => s.to === 1).map((s) => s.at)
        let reclaimedAt = r.switches.filter((s) => s.to === 0).map((s) => s.at)
        expect(reclaimedAt.length).toBeGreaterThanOrEqual(3)
        expect(reclaimedAt[0] - failedAt[0]).toBeLessThan(30_000)
    })

    it('does not start a new stream on it while another source is available', async () => {
        // The batch processor opens a new stream after every chain reorganisation. Selection for a
        // new stream prefers the first eligible source, which would be the primary again as soon as
        // its cooldown ends, for another three minutes of falling behind each time.
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let s0 = new MockSource(
            async function* (req) {
                let next = req.from
                while (true) {
                    now += 5000
                    yield batch(next <= tip() ? [blk(next++)] : [])
                }
            },
            {head: claim},
        )
        let s1 = new MockSource(
            async function* (req) {
                let next = req.from
                while (true) {
                    now += 1000
                    let blocks: TestBlock[] = []
                    while (next <= tip()) blocks.push(blk(next++))
                    yield batch(blocks)
                }
            },
            {head: claim},
        )
        let fb = fallback([s0, s1], {switchUpProbationMs: 0, clock: () => now, paceWindowMs: 20_000, cooldownMs: 1000})

        let last = 99
        for await (let b of fb.getStream({from: 100})) {
            if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
            if (fb.metrics().activeIndex === 1 && b.blocks.length) break
        }
        expect(fb.metrics().activeIndex).toBe(1)
        let primaryStreams = s0.calls.length

        now += 10_000 // the primary's cooldown is long over
        for await (let b of fb.getStream({from: last + 1})) {
            if (b.blocks.length) break
        }
        expect(fb.metrics().activeIndex).toBe(1)
        expect(s0.calls).toHaveLength(primaryStreams)
    })

    it('still passes it over when a failover sweep starts again', async () => {
        // A is failed for not delivering. B fails at once, and C fails after a two-second timeout
        // without delivering anything. By then A's and B's cooldowns are over and every source has
        // been tried, so the sweep starts again: it has to go to B, not back to A.
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let upToTip = (from: number) => {
            let blocks: TestBlock[] = []
            for (let n = from; n <= tip(); n++) blocks.push(blk(n))
            return blocks
        }
        let a = new MockSource(
            async function* (req) {
                let next = req.from
                while (true) {
                    now += 5000
                    yield batch(next <= tip() ? [blk(next++)] : [])
                }
            },
            {head: claim},
        )
        let b = new MockSource(
            async function* (req, call) {
                if (call === 0) throw new Error('b is down')
                let next = req.from
                while (true) {
                    now += 1000
                    let blocks = upToTip(next)
                    next += blocks.length
                    yield batch(blocks)
                }
            },
            {head: claim},
        )
        let c = new MockSource(
            async function* (req) {
                now += 2000
                if (req.from >= 0) throw new Error('c timed out')
                yield batch([])
            },
            {head: claim},
        )
        let fb = fallback([a, b, c], {
            switchUpProbationMs: 0,
            clock: () => now,
            paceWindowMs: 20_000,
            cooldownMs: 1000,
            preferPrimary: 'onFailureOnly',
        })

        for await (let batch of fb.getStream({from: 100})) {
            if (c.calls.length > 0 && batch.blocks.length) break
        }
        expect(c.calls).toHaveLength(1)
        expect(fb.metrics().activeIndex).toBe(1)
        expect(a.calls).toHaveLength(1)
        expect(b.calls).toHaveLength(2)
    })

    it('still uses it when the other source fails', async () => {
        // The delay only applies to eager switch-up. A stream error on the second source right after
        // the failover leaves nothing else, so the primary is selected again.
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let s0 = new MockSource(
            async function* (req) {
                for (let next = req.from; next <= req.to!; next++) {
                    now += 5000
                    yield batch([blk(next)])
                }
            },
            {head: claim},
        )
        let s1 = new MockSource(
            async function* (req) {
                now += 2000 // by now the primary's cooldown is over
                if (req.from >= 0) throw new Error('down')
                yield batch([])
            },
            {head: claim},
        )
        let fb = fallback([s0, s1], {switchUpProbationMs: 0, clock: () => now, paceWindowMs: 20_000, cooldownMs: 1000})

        let got = numbers(await collect(fb.getStream({from: 100, to: 115})))
        expect(got[got.length - 1]).toBe(115)
        expect(s0.calls.length).toBeGreaterThanOrEqual(2) // served, failed over, selected again
        expect(s1.calls.length).toBeGreaterThanOrEqual(1)
    })
})
