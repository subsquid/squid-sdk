import {ForkException} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import type {ProbeResult} from './capability'
import {FallbackDataSource, type RankedSource} from './fallback'
import {AllSourcesDownError} from './policy'
import {
    type TestBlock,
    blk,
    batch,
    type StreamFn,
    MockSource,
    ranked,
    fallback,
    collect,
    numbers,
    wait,
    hang,
    healthOf,
} from './fallback.test-util'

describe('FallbackDataSource — selection', () => {
    it('drives the lowest-index source; standbys are untouched', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1), blk(2)])
            yield batch([blk(3)])
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
        })
        let fb = fallback([s0, s1])

        let blocks = await collect(fb.getStream({from: 1, to: 3}))
        expect(numbers(blocks)).toEqual([1, 2, 3])
        expect(s1.calls).toHaveLength(0)
    })

    it('skips a source that fails immediately and uses the next', async () => {
        let s0 = new MockSource(async function* () {
            throw new Error('down')
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(1), blk(2)])
        })
        let fb = fallback([s0, s1])

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
    })
})

describe('FallbackDataSource — failure-driven switching', () => {
    it('resumes the next source from lastCommitted with no gap or dup', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1), blk(2), blk(3)])
            throw new Error('boom')
        })
        let s1 = new MockSource(async function* (req) {
            // resume must start right after block 3, with its hash as parentHash
            expect(req.from).toBe(4)
            expect(req.parentHash).toBe('0x3')
            yield batch([blk(4), blk(5)])
        })
        let fb = fallback([s0, s1])

        expect(numbers(await collect(fb.getStream({from: 1, to: 5})))).toEqual([1, 2, 3, 4, 5])
        expect(s1.calls).toHaveLength(1)
    })

    it('cascades through multiple failing sources', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            throw new Error('e0')
        })
        let s1 = new MockSource(async function* () {
            throw new Error('e1')
        })
        let s2 = new MockSource(async function* (req) {
            expect(req.from).toBe(2)
            yield batch([blk(2), blk(3)])
        })
        let fb = fallback([s0, s1, s2])

        expect(numbers(await collect(fb.getStream({from: 1, to: 3})))).toEqual([1, 2, 3])
    })

    // A stream error that takes at least `cooldownMs` to surface (a request timeout) must not let the
    // first failed source cool down and restart the sweep at index 0 before the third is tried.
    it('reaches the third source when each failure takes longer than the cooldown', async () => {
        let slowFail = (tag: string): StreamFn =>
            async function* () {
                await new Promise((r) => setTimeout(r, 30))
                throw new Error(tag)
            }
        let s0 = new MockSource(slowFail('e0'))
        let s1 = new MockSource(slowFail('e1'))
        let s2 = new MockSource(async function* (req) {
            yield batch([blk(req.from), blk(req.from + 1)])
        })
        let fb = fallback([s0, s1, s2], {cooldownMs: 10, maxLagBlocks: null, maxStalenessMs: null})

        expect(numbers(await collect(fb.getStream({from: 1, to: 2})))).toEqual([1, 2])
        expect([s0.calls.length, s1.calls.length, s2.calls.length]).toEqual([1, 1, 1])
    }, 2000)
})

describe('FallbackDataSource — fork handling', () => {
    it('propagates ForkException instead of switching', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1), blk(2)])
            throw new ForkException(3, '0x2', [{number: 2, hash: '0x2'}])
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(99)])
        })
        let fb = fallback([s0, s1])

        let seen: number[] = []
        await expect(
            (async () => {
                for await (let b of fb.getStream({from: 1, to: 10})) seen.push(...numbers(b.blocks))
            })(),
        ).rejects.toBeInstanceOf(ForkException)
        expect(seen).toEqual([1, 2])
        expect(s1.calls).toHaveLength(0) // fork did NOT trigger a switch
    })

    it('propagates a fork that straddles a switch (new source disagrees at resume)', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1), blk(2)])
            throw new Error('non-fork error → switch')
        })
        let s1 = new MockSource(async function* (req) {
            expect(req.from).toBe(3)
            throw new ForkException(3, req.parentHash!, [{number: 2, hash: '0x2'}])
        })
        let fb = fallback([s0, s1])

        await expect(collect(fb.getStream({from: 1, to: 10}))).rejects.toBeInstanceOf(ForkException)
    })
})

describe('FallbackDataSource — finalized pass-through', () => {
    it('forwards finalizedHead unchanged across a switch (no clamp)', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)], {number: 100, hash: '0x100'})
            throw new Error('switch')
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(2)], {number: 80, hash: '0x80'}) // deeper finality → lower number
        })
        let fb = fallback([s0, s1])

        let heads: (number | undefined)[] = []
        for await (let b of fb.getStream({from: 1, to: 2})) heads.push(b.finalizedHead?.number)
        expect(heads).toEqual([100, 80]) // forwarded as-is; clamping is the target's job
    })
})

describe('FallbackDataSource — all sources down', () => {
    it('throws AllSourcesDown after a finite timeout', async () => {
        let down: StreamFn = async function* () {
            throw new Error('down')
        }
        let fb = fallback([new MockSource(down), new MockSource(down)], {
            allDownTimeoutMs: 0,
            allDownPollMs: 1,
        })

        await expect(collect(fb.getStream({from: 1, to: 5}))).rejects.toThrowError(/all fallback data sources/)
    })

    it('clears the active source while all sources are down (metrics report none active)', async () => {
        let s0 = new MockSource(async function* (_req, call) {
            if (call === 0) {
                yield batch([blk(1)])
            }
            throw new Error('s0 down')
        })
        let s1 = new MockSource(async function* () {
            throw new Error('s1 down')
        })
        let fb = fallback([s0, s1], {allDownTimeoutMs: 0, allDownPollMs: 1, cooldownMs: 60_000})

        let it = fb.getStream({from: 1, to: 5})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([1])
        expect(fb.metrics().activeIndex).toBe(0) // s0 serving

        // s0 then errors; s1 is down and s0 is now unhealthy → all-down → throws after the timeout.
        await expect(it.next()).rejects.toThrowError(/all fallback data sources/)
        expect(fb.metrics().activeIndex).toBeUndefined() // nothing driven ⇒ no active source reported
        expect(fb.metrics().sources.every((s) => !s.active)).toBe(true)
    })

    it('clears the freshness gauges during an all-down gap', async () => {
        // One source that global-stalls (no other source ⇒ nothing fresher) then errors. On the
        // error no eligible source remains, so the all-down path — not a switch — is the only thing
        // that can clear the freshness gauges it left set.
        let s0 = new MockSource(async function* () {
            yield batch([blk(50)])
            await wait(60)
            throw new Error('s0 down')
        })
        let fb = fallback([s0], {
            maxStalenessMs: 30,
            freshnessTickMs: 5,
            allDownTimeoutMs: 0,
            allDownPollMs: 1,
            cooldownMs: 60_000,
        })

        let it = fb.getStream({from: 50, to: 100})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([50])

        // Pull the next batch so the staleness clock runs: stalls past maxStalenessMs with no fresher
        // alternative → global stall flagged on the active.
        let pending = it.next()
        await wait(45)
        expect(fb.metrics().chainStalled).toBe(true)
        expect(fb.metrics().activeIndex).toBe(0)

        // s0 then errors; nothing eligible remains → all-down. The gauges must not keep reporting s0.
        await expect(pending).rejects.toThrowError(/all fallback data sources/)
        expect(fb.metrics().activeIndex).toBeUndefined()
        expect(fb.metrics().chainStalled).toBe(false)
        expect(fb.metrics().staleness).toBe(0)
        expect(fb.metrics().lag).toBe(0)
        expect(fb.metrics().chainHead).toBeUndefined()
    }, 5000)

    it("clears the last stream's freshness gauges when head delegation finds every source down", async () => {
        // The stream has ended, so getHead() selects a source itself, and finds none: the gauges the
        // fallback reports (the last stream's) must not keep describing the source it drove.
        let down = false
        let head = async () => {
            if (down) throw new Error('down')
            return {number: 100, hash: '0x100'}
        }
        let s0 = new MockSource(
            async function* () {
                yield batch([blk(1)])
                await hang()
            },
            {head},
        )
        let s1 = new MockSource(async function* () {}, {head})
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            allDownTimeoutMs: 0,
            livenessFailThreshold: 1,
            cooldownMs: 60_000,
        })
        let it = fb.getStream({from: 1})[Symbol.asyncIterator]()
        await it.next()
        void it.next() // the boundary reads s1's claim, then the stream waits on s0
        await wait(10)
        expect(fb.metrics().chainHead).toBe(100)
        expect(fb.metrics().lag).toBe(99)
        await it.return?.()

        down = true
        await expect(fb.getHead()).rejects.toThrowError(AllSourcesDownError)
        expect(fb.metrics().activeIndex).toBeUndefined()
        expect(fb.metrics().chainHead).toBeUndefined()
        expect(fb.metrics().lag).toBe(0)
    })
})

describe('FallbackDataSource — switch-up / recovery', () => {
    // S0 fails immediately (→ S1 active), then later recovers; we assert eager reclaim.
    function scenario(preferPrimary: 'eager' | 'onFailureOnly') {
        let now = 0
        let s0 = new MockSource(async function* (req, call) {
            if (call === 0) throw new Error('s0 down')
            expect(req.from).toBe(2) // switch-up resumes from lastCommitted
            yield batch([blk(2)])
            yield batch([blk(3)])
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2, '0x2-s1')])
            yield batch([blk(3, '0x3-s1')])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [ranked(s0, 's0'), ranked(s1, 's1')],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            // Pins immediate switch-up; probation has its own tests.
            policy: {preferPrimary, switchUpProbationMs: 0, cooldownMs: 1000, clock: () => now},
        })
        return {fb, s0, s1, recover: () => (now = 1000)}
    }

    it('eager: reclaims the recovered higher-preference source at the next batch boundary', async () => {
        let {fb, s0, recover} = scenario('eager')
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()

        let first = await it.next() // [1] from s1 (s0 failed internally)
        expect(numbers(first.value.blocks)).toEqual([1])

        recover()
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()
        expect(fb.metrics().sources[0].health).toBe('healthy')

        let rest: number[] = []
        for (let n = await it.next(); !n.done; n = await it.next()) rest.push(...numbers(n.value.blocks))
        expect(rest).toEqual([2, 3]) // served by the reclaimed s0
        expect(s0.calls).toHaveLength(2) // initial failure + reclaim
    })

    it('onFailureOnly: does not switch up; the active source keeps serving', async () => {
        let {fb, s0, recover} = scenario('onFailureOnly')
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()

        let first = await it.next()
        expect(numbers(first.value.blocks)).toEqual([1])

        recover()
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()
        healthOf(fb, 0).onLivenessPass()

        let rest: number[] = []
        for (let n = await it.next(); !n.done; n = await it.next()) rest.push(...numbers(n.value.blocks))
        expect(rest).toEqual([2, 3]) // still s1
        expect(s0.calls).toHaveLength(1) // never reclaimed
    })

    it('eager: reclaims a recovered primary on its own — driven by the head-poll liveness probe', async () => {
        // No manual health driving and freshness fully disabled: the only thing that can promote s0
        // back to `healthy` is the higher-preference probe feeding its head poll into liveness.
        let now = 0
        let up = false
        let s0 = new MockSource(
            async function* (req, call) {
                if (call === 0) throw new Error('s0 down')
                expect(req.from).toBe(2)
                yield batch([blk(2)])
                yield batch([blk(3)])
            },
            {head: async () => (up ? {number: 100, hash: '0x'} : Promise.reject(new Error('down')))},
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2, '0x2-s1')])
            yield batch([blk(3, '0x3-s1')])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [ranked(s0, 's0'), ranked(s1, 's1')],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {
                preferPrimary: 'eager',
                switchUpProbationMs: 0, // pins immediate switch-up; probation has its own tests
                cooldownMs: 1000,
                livenessRecoverThreshold: 1, // one good head poll is enough to recover
                headTtlMs: 0,
                maxLagBlocks: null, // freshness off — switch-up must stand on its own
                maxStalenessMs: null,
                clock: () => now,
            },
        })
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([1]) // s0 failed → s1 active

        up = true // s0's RPC answers again
        now = 1000 // and its cooldown elapses

        let rest: number[] = []
        for (let n = await it.next(); !n.done; n = await it.next()) rest.push(...numbers(n.value.blocks))
        expect(rest).toEqual([2, 3]) // reclaimed s0 served these
        expect(s0.calls).toHaveLength(2) // initial failure + reclaim
    })

    it('eager: invokes a recovered source capability probe and gates switch-up until it confirms', async () => {
        let now = 0
        let capable = false
        let probeCalls = 0
        let s0 = new MockSource(
            async function* (req, call) {
                if (call === 0) throw new Error('s0 down')
                yield batch([blk(2)])
            },
            {head: async () => ({number: 100, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2, '0x2-s1')])
            yield batch([blk(3, '0x3-s1')])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                {
                    name: 's0',
                    source: s0,
                    probeCapability: async () => {
                        probeCalls++
                        return {ok: capable}
                    },
                },
                ranked(s1, 's1'),
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {
                preferPrimary: 'eager',
                cooldownMs: 1000,
                livenessRecoverThreshold: 1,
                headTtlMs: 0,
                maxLagBlocks: null,
                maxStalenessMs: null,
                clock: () => now,
            },
        })
        let it = fb.getStream({from: 1, to: 3})[Symbol.asyncIterator]()
        expect(numbers((await it.next()).value.blocks)).toEqual([1]) // s0 failed → s1 active

        now = 1000 // s0's head answers (liveness recovers), but its capability probe still says no
        let n = await it.next()
        await wait(0) // let the fire-and-forget capability probe settle

        expect(probeCalls).toBeGreaterThan(0) // the fallback actually runs the capability probe
        expect(fb.metrics().activeIndex).toBe(1) // unconfirmed capability ⇒ no switch-up
        expect(numbers(n.value.blocks)).toEqual([2]) // still served by s1
    })

    // s0 fails (→ s1 active at block 200), then recovers and is probed as a switch-up candidate.
    // The probe records the block the supervisor asked it to check.
    function probeAnchorScenario(s0head: number) {
        let now = 0
        let probedAt: number[] = []
        let s0 = new MockSource(
            async function* (_req, call) {
                if (call === 0) throw new Error('s0 down')
                yield batch([blk(999)])
            },
            {head: async () => ({number: s0head, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(200)])
            yield batch([blk(201)])
            yield batch([blk(202)])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                {name: 's0', source: s0, probeCapability: async (at) => (probedAt.push(at), {ok: false})},
                ranked(s1, 's1'),
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {
                preferPrimary: 'eager',
                cooldownMs: 1000,
                headTtlMs: 0,
                maxLagBlocks: null,
                maxStalenessMs: null,
                clock: () => now,
            },
        })
        return {fb, probedAt, recover: () => (now = 1000)}
    }

    it('anchors the capability probe to the committed frontier during backfill (committed + lookahead)', async () => {
        let {fb, probedAt, recover} = probeAnchorScenario(1_000_000) // head far ahead ⇒ backfill
        let it = fb.getStream({from: 200, to: 202})[Symbol.asyncIterator]()
        await it.next() // [200] from s1; s0 failed → unhealthy, committed frontier = 200
        recover() // s0 cooldown elapses → eligible to be probed
        await it.next()
        await wait(0) // settle the fire-and-forget probe

        expect(probedAt[0]).toBe(216) // 200 (committed) + 16 (capabilityLookahead); nowhere near the tip
    })

    it('clamps the capability probe off the chain tip when caught up (head - tipMargin)', async () => {
        let {fb, probedAt, recover} = probeAnchorScenario(210) // head just ahead ⇒ tip clamp wins
        let it = fb.getStream({from: 200, to: 202})[Symbol.asyncIterator]()
        await it.next()
        recover()
        await it.next()
        await wait(0)

        expect(probedAt[0]).toBe(194) // min(200 + 16, 210 - 16) = 194
    })

    it('labels a probe {ok:false}-without-cause failure as capability/unknown, not stale', async () => {
        let {fb, recover} = probeAnchorScenario(1_000_000)
        let it = fb.getStream({from: 200, to: 202})[Symbol.asyncIterator]()
        await it.next() // s0 down → s1 serves [200]
        recover() // s0 cooldown elapses → probed as a switch-up candidate; probe returns {ok:false}
        await it.next()
        await wait(0) // settle the fire-and-forget probe → s0 failed with the fabricated cause

        let cause = fb.metrics().sources[0].cause
        // A not-capable probe is not a freshness failure: reason must not be mislabeled `stale`.
        expect(cause).toMatchObject({check: 'capability', reason: 'unknown'})
        expect(cause?.reason).not.toBe('stale')
    })

    it('survives a capability probe that throws synchronously (fails as capability, flag not stranded)', async () => {
        let now = 0
        let s0 = new MockSource(
            async function* (_req, call) {
                if (call === 0) throw new Error('s0 down')
                yield batch([blk(999)])
            },
            {head: async () => ({number: 1_000_000, hash: '0x'})},
        )
        let s1 = new MockSource(async function* () {
            yield batch([blk(200)])
            yield batch([blk(201)])
            yield batch([blk(202)])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [
                // A misbehaving custom probe that throws *synchronously*, before returning a Promise.
                {
                    name: 's0',
                    source: s0,
                    probeCapability: () => {
                        throw new Error('sync boom')
                    },
                },
                ranked(s1, 's1'),
            ],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {
                preferPrimary: 'eager',
                cooldownMs: 1000,
                headTtlMs: 0,
                maxLagBlocks: null,
                maxStalenessMs: null,
                clock: () => now,
            },
        })

        let it = fb.getStream({from: 200, to: 202})[Symbol.asyncIterator]()
        await it.next() // s0 down → s1 serves [200]
        now = 1000 // s0 cooldown elapses → probed as a switch-up candidate; the probe throws synchronously
        await it.next()
        await wait(0) // settle the fire-and-forget probe

        // The sync throw must be normalized into a rejection routed to failSource as a *capability*
        // failure — not escape #maybeProbeCapability (surfacing as a liveness error and stranding the
        // #capabilityProbing flag at true, which would block every future probe for s0). Reaching the
        // capability-labeled cause proves the `.finally` that clears the flag also ran.
        expect(fb.metrics().sources[0].cause).toMatchObject({check: 'capability'})
    })
})

describe('FallbackDataSource — metrics', () => {
    it('reports the active source, switch count, and per-source health', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            throw new Error('boom')
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(2)])
        })
        let fb = fallback([s0, s1])

        await collect(fb.getStream({from: 1, to: 2}))
        let m = fb.metrics()

        expect(m.activeIndex).toBe(1)
        expect(m.switchCount).toBe(1)
        expect(m.sources).toMatchObject([
            {name: 's0', health: 'unhealthy', active: false},
            {name: 's1', health: 'unknown', active: true},
        ])
        // The unhealthy source carries its classified cause; the healthy/unknown one does not.
        expect(m.sources[0].cause).toMatchObject({check: 'stream', reason: 'unknown'})
        expect(m.sources[0].cause?.detail).toContain('boom')
        expect(m.sources[1].cause).toBeUndefined()
    })

    it('keeps the deprecated getters and health field equal to metrics()', async () => {
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            throw new Error('boom')
        })
        let s1 = new MockSource(async function* () {
            yield batch([blk(2)])
        })
        let fb = fallback([s0, s1])
        // Reads every deprecated alias, so a change that drops one or lets it drift fails here.
        let aliases = () => ({
            activeIndex: fb.activeIndex,
            switchCount: fb.switchCount,
            lag: fb.lag,
            sourceLag: fb.sourceLag,
            staleness: fb.staleness,
            chainStalled: fb.chainStalled,
            chainHead: fb.chainHead,
            sources: fb.health.map((h) => h.status),
        })
        let fromMetrics = () => {
            let {activeIndex, switchCount, lag, sourceLag, staleness, chainStalled, chainHead, sources} = fb.metrics()
            let statuses = sources.map(({health, cause}) => (health === 'unhealthy' ? {health, cause} : {health}))
            return {activeIndex, switchCount, lag, sourceLag, staleness, chainStalled, chainHead, sources: statuses}
        }

        expect(aliases()).toEqual(fromMetrics()) // before any stream
        await collect(fb.getStream({from: 1, to: 2}))
        expect(aliases()).toEqual(fromMetrics())
        expect(fb.switchCount).toBe(1)
        expect(fb.health[0].state).toBe('unhealthy')
    })
})

describe('FallbackDataSource — active capability confirmation', () => {
    it('reaches healthy by serving batches, without the standby capability probe ever running', async () => {
        let probed = 0
        let s0 = new MockSource(async function* () {
            yield batch([blk(1)])
            yield batch([blk(2)])
            yield batch([blk(3)])
            yield batch([blk(4)])
        })
        let fb = new FallbackDataSource<TestBlock>({
            sources: [{name: 's0', source: s0, probeCapability: async () => (probed++, {ok: true})}],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {livenessRecoverThreshold: 3, maxLagBlocks: null, maxStalenessMs: null},
        })

        expect(numbers(await collect(fb.getStream({from: 1, to: 4})))).toEqual([1, 2, 3, 4])
        // The active source proved capability by actually serving the query — the standby probe (a
        // separate slice) never ran for it, yet it still left `unknown` for `healthy`.
        expect(probed).toBe(0)
        expect(fb.metrics().sources[0].health).toBe('healthy')
    })
})

describe('FallbackDataSource — per-stream state across a switch', () => {
    it('reports the claims of the kind the stream reads', async () => {
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 200, hash: '0x'}), finalizedHead: async () => ({number: 150, hash: '0x'})},
        )
        let fb = fallback([s0], {maxLagBlocks: null, maxStalenessMs: null})
        await fb.getHead()
        await fb.getFinalizedHead()

        await collect(fb.getFinalizedStream({from: 1, to: 2}))
        expect(fb.metrics().sources[0].claimedHeight).toBe(150)
        await collect(fb.getStream({from: 3, to: 4}))
        expect(fb.metrics().sources[0].claimedHeight).toBe(200)
    })

    it('gives the next source its own finalized grace period', async () => {
        // A finalized stream on s0, idle at its own head from t=10 s, so its grace period runs; at
        // t=50 s its stream fails. s1 is idle at its own head too: it gets a full 60 s of its own
        // from its first empty batch (t=60 s), not the 10 s left of s0's. s2 is the reference.
        let now = 0
        let idle = (fails: boolean) =>
            new MockSource(
                async function* (req) {
                    if (req.from === 1) yield batch([blk(1)])
                    for (let i = 0; i < 30; i++) {
                        now += 10_000
                        if (fails && now >= 50_000) throw new Error('s0 down')
                        yield batch([])
                    }
                },
                {finalizedHead: async () => ({number: 1, hash: '0x'})},
            )
        let s0 = idle(true)
        let s1 = idle(false)
        let s2 = new MockSource(
            async function* (req) {
                yield batch([blk(req.from)])
            },
            {finalizedHead: async () => ({number: 900, hash: '0x'})},
        )
        let fb = fallback([s0, s1, s2], {
            maxLagBlocks: 10,
            maxStalenessMs: null,
            headTtlMs: 0,
            cooldownMs: 1e9,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })

        let leftS1At: number | undefined
        for await (let _ of fb.getFinalizedStream({from: 1, to: 2})) {
            if (fb.metrics().activeIndex === 2) leftS1At ??= now
        }
        expect(s1.calls).toHaveLength(1)
        expect(leftS1At).toBeGreaterThanOrEqual(120_000)
    })

    it('opens a new starvation window, and reports no pace, after a switch', async () => {
        // The chain makes a block a second. s0 and s1 each deliver one block per 5 s of waiting.
        // s0 falls behind and fails with 150 s of its window used; s1 gets its own 180 s before it
        // is judged, and the pace s0 left behind is gone once s1 is driven. s2 keeps up.
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let slow = (failAt?: number) =>
            new MockSource(
                async function* (req) {
                    let n = req.from
                    while (true) {
                        now += 5000
                        if (failAt != null && now >= failAt) throw new Error('down')
                        yield batch([blk(n++)])
                    }
                },
                {head: claim},
            )
        let s0 = slow(200_000)
        let s1 = slow()
        let s2 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 1000
                    let blocks: TestBlock[] = []
                    while (n <= tip()) blocks.push(blk(n++))
                    yield batch(blocks)
                }
            },
            {head: claim},
        )
        let fb = fallback([s0, s1, s2], {
            maxLagBlocks: 10,
            maxStalenessMs: 180_000,
            slowdownGraceMs: 0,
            headTtlMs: 0,
            cooldownMs: 1e9,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })

        let onS1At: number | undefined
        let leftS1At: number | undefined
        let paceOnS1: (string | undefined)[] = []
        for await (let _ of fb.getStream({from: 100})) {
            if (fb.metrics().activeIndex === 1) {
                onS1At ??= now
                paceOnS1.push(fb.metrics().pace?.verdict)
            }
            if (fb.metrics().activeIndex === 2) {
                leftS1At ??= now
                break
            }
        }
        expect(onS1At).toBeGreaterThanOrEqual(200_000)
        expect(leftS1At! - onS1At!).toBeGreaterThanOrEqual(180_000)
        expect(paceOnS1[0]).toBeUndefined()
    })

    it('reports no pace for the next source until it is judged', async () => {
        // s0 is judged too slow and failed over; the verdict it left is not s1's.
        let now = 0
        let tip = () => 100 + Math.floor(now / 1000)
        let claim = async () => ({number: tip(), hash: '0x'})
        let s0 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 5000
                    yield batch([blk(n++)])
                }
            },
            {head: claim},
        )
        let s1 = new MockSource(
            async function* (req) {
                let n = req.from
                while (true) {
                    now += 1000
                    let blocks: TestBlock[] = []
                    while (n <= tip()) blocks.push(blk(n++))
                    yield batch(blocks)
                }
            },
            {head: claim},
        )
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            maxStalenessMs: 180_000,
            slowdownGraceMs: 0,
            headTtlMs: 0,
            cooldownMs: 1e9,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })

        let seen: (string | undefined)[] = []
        for await (let _ of fb.getStream({from: 100})) {
            if (fb.metrics().activeIndex === 1) {
                seen.push(fb.metrics().pace?.verdict)
                break
            }
        }
        expect(fb.metrics().sources[0].cause?.reason).toBe('slower_than_chain')
        expect(seen).toEqual([undefined])
    })
})

describe('FallbackDataSource — ranked sources given as classes', () => {
    it('reads the source, its name and its capability probe through getters and methods', async () => {
        let probed: number[] = []
        // s0 serves blocks 1-2 while s1 is a standby (polled, so probed), then fails over to s1.
        let s0 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= 2; n++) yield batch([blk(n)])
                throw new Error('s0 down')
            },
            {head: async () => ({number: 10, hash: '0x'})},
        )
        let s1 = new MockSource(
            async function* (req) {
                for (let n = req.from; n <= req.to!; n++) yield batch([blk(n)])
            },
            {head: async () => ({number: 10, hash: '0x'})},
        )
        class Ranked implements RankedSource<TestBlock> {
            constructor(
                private src: MockSource,
                private label: string,
            ) {}
            get source() {
                return this.src
            }
            get name() {
                return this.label
            }
            async probeCapability(atBlock: number): Promise<ProbeResult> {
                probed.push(atBlock)
                return {ok: true}
            }
        }
        let fb = new FallbackDataSource<TestBlock>({
            sources: [new Ranked(s0, 's0'), new Ranked(s1, 's1')],
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            policy: {maxLagBlocks: 10, maxStalenessMs: null, headTtlMs: 0, cooldownMs: 1e9},
        })

        expect(numbers(await collect(fb.getStream({from: 1, to: 3})))).toEqual([1, 2, 3])
        expect(fb.metrics().activeIndex).toBe(1) // s1's source, read through its getter
        expect((await fb.getHead()).number).toBe(10)
        expect(fb.metrics().sources.map((s) => s.name)).toEqual(['s0', 's1'])
        expect(probed.length).toBeGreaterThan(0) // s1's probe method ran while it was a standby
    })
})
