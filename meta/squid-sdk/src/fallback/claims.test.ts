import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {type ClaimRole, Claims, type HeightKind, MAX_UNSETTLED} from './claims'
import {wait} from './test-util'

// Two sources. `heads[i]` is what source `i` answers, a number or an error; `delayMs[i]` delays the
// answer in real time (for the timeouts). The clock is the test's.
function setup(
    opts: {headTtlMs?: number; headPollTimeoutMs?: number | null; activeHeadTimeoutMs?: number | null} = {},
) {
    let now = 1000
    let heads: (number | Error)[] = [100, 200]
    let delayMs = [0, 0]
    let requests: {i: number; kind: HeightKind}[] = []
    let passed: number[] = []
    let failed: number[] = []
    let claims = new Claims(
        2,
        {
            headTtlMs: opts.headTtlMs ?? 5000,
            headPollTimeoutMs: opts.headPollTimeoutMs === undefined ? 500 : opts.headPollTimeoutMs,
            activeHeadTimeoutMs: opts.activeHeadTimeoutMs === undefined ? 60_000 : opts.activeHeadTimeoutMs,
            clock: () => now,
        },
        {
            request: async (i, kind): Promise<BlockRef> => {
                requests.push({i, kind})
                let answer = heads[i]
                if (delayMs[i] > 0) await new Promise((r) => setTimeout(r, delayMs[i]))
                if (answer instanceof Error) throw answer
                return {number: answer, hash: '0x'}
            },
            passed: (i) => passed.push(i),
            failed: (i) => failed.push(i),
        },
    )
    return {
        claims,
        heads,
        delayMs,
        requests,
        passed,
        failed,
        advance: (ms: number) => {
            now += ms
        },
        now: () => now,
    }
}

describe('Claims', () => {
    it('reuses a claim recorded at or after `since`, and requests an older one again', async () => {
        let t = setup()
        expect(await t.claims.get(0, 'latest', 'standby', t.now())).toBe(100)
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 100, at: 1000, answeredAt: 1000})

        t.heads[0] = 101
        t.advance(10)
        expect(await t.claims.get(0, 'latest', 'standby', 1000)).toBe(100) // recorded at 1000: reused
        expect(await t.claims.get(0, 'latest', 'standby', 1001)).toBe(101) // older than that: asked
        expect(t.requests).toHaveLength(2)
    })

    it('keeps the two kinds apart', async () => {
        let t = setup()
        await t.claims.get(0, 'latest', 'standby', t.now())
        expect(t.claims.last(0, 'finalized')).toBeUndefined()
        await t.claims.get(0, 'finalized', 'standby', t.now())
        expect(t.requests.map((r) => r.kind)).toEqual(['latest', 'finalized'])
    })

    it("caches for headTtlMs with 'cached', and not at all with headTtlMs: 0", async () => {
        let t = setup({headTtlMs: 5000})
        await t.claims.get(0, 'latest', 'standby', 'cached')
        t.advance(4999)
        await t.claims.get(0, 'latest', 'standby', 'cached')
        expect(t.requests).toHaveLength(1)
        t.advance(1)
        await t.claims.get(0, 'latest', 'standby', 'cached')
        expect(t.requests).toHaveLength(2)

        let u = setup({headTtlMs: 0})
        await u.claims.get(0, 'latest', 'standby', 'cached')
        await u.claims.get(0, 'latest', 'standby', 'cached')
        expect(u.requests).toHaveLength(2)
    })

    it('caches a slow answer from when it came, not from when it was asked', async () => {
        // A head slower than headTtlMs would be stale the moment it is recorded otherwise.
        let t = setup({headTtlMs: 5000})
        let p = t.claims.request(0, 'latest', 'active')
        t.advance(20_000)
        await p
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 100, at: 1000, answeredAt: 21_000})
        t.advance(4000)
        expect(await t.claims.get(0, 'latest', 'active', 'cached')).toBe(100)
        expect(t.requests).toHaveLength(1) // reused, not asked again
    })

    it('refreshes in the background only when nothing cached or in flight', async () => {
        let t = setup({headTtlMs: 5000})
        t.heads[0] = new Error('down')
        t.claims.refresh(0, 'latest')
        t.claims.refresh(0, 'latest') // in flight: not a second request
        await wait(0)
        expect(t.requests).toHaveLength(1)
        t.claims.refresh(0, 'latest') // the failure is cached
        expect(t.requests).toHaveLength(1)
        t.advance(5000)
        t.heads[0] = 100
        t.claims.refresh(0, 'latest')
        await wait(0)
        expect(t.requests).toHaveLength(2)
        expect(t.claims.known(0, 'latest')).toBe(100)
        expect(t.failed).toEqual([]) // asked as `active`: not a liveness signal
    })

    it('returns claims coeval with an earlier read when read with the same `since`', async () => {
        // Source 0 was polled a while ago; with the bound of a later read, both are asked after it.
        let t = setup()
        await t.claims.get(0, 'latest', 'standby', t.now())
        t.advance(3000)
        let since = t.now()
        t.heads[0] = 150
        t.heads[1] = 250
        expect(await t.claims.get(1, 'latest', 'standby', since)).toBe(250)
        expect(await t.claims.get(0, 'latest', 'active', since)).toBe(150) // asked again, not the old 100
        expect(t.requests).toHaveLength(3)
        for (let i of [0, 1]) expect(t.claims.last(i, 'latest')!.at).toBeGreaterThanOrEqual(since)
    })

    it('records when the request started, not when it was answered', async () => {
        let t = setup()
        let p = t.claims.request(0, 'latest', 'delegated')
        t.advance(700)
        await p
        expect(t.claims.last(0, 'latest')!.at).toBe(1000)
    })

    describe.each([
        // role, liveness signal, failure recorded, failure thrown by request()
        ['standby', true, true],
        ['active', false, true],
        ['delegated', true, false],
    ] as [ClaimRole, boolean, boolean][])('role %s', (role, liveness, recordsFailure) => {
        it(`${liveness ? 'reports' : 'does not report'} liveness`, async () => {
            let t = setup()
            await t.claims.request(0, 'latest', role)
            t.heads[0] = new Error('down')
            await expect(t.claims.request(0, 'latest', role)).rejects.toThrow('down')
            expect(t.passed).toEqual(liveness ? [0] : [])
            expect(t.failed).toEqual(liveness ? [0] : [])
        })

        it(`${recordsFailure ? 'records' : 'does not record'} a failure`, async () => {
            let t = setup()
            await t.claims.request(0, 'latest', role)
            t.advance(1)
            t.heads[0] = new Error('down')
            await t.claims.request(0, 'latest', role).catch(() => {})
            expect(t.claims.last(0, 'latest')).toMatchObject(
                recordsFailure ? {height: undefined, at: 1001, answeredAt: 1001} : {height: 100, at: 1000, answeredAt: 1000},
            )
        })
    })

    it.each(['standby', 'active'] as const)('reuses a recorded %s failure until since passes it', async (role) => {
        let t = setup()
        t.heads[0] = new Error('down')
        let since = t.now()
        expect(await t.claims.get(0, 'latest', role, since)).toBeUndefined()
        expect(await t.claims.get(0, 'latest', role, since)).toBeUndefined() // not asked again
        expect(t.requests).toHaveLength(1)
        t.heads[0] = 100
        t.advance(1)
        expect(await t.claims.get(0, 'latest', role, t.now())).toBe(100)
        expect(t.requests).toHaveLength(2)
    })

    it('stamps a failure with when it came, so a timeout is not stale the moment it is recorded', async () => {
        let t = setup()
        t.heads[0] = new Error('down')
        let p = t.claims.request(0, 'latest', 'active').catch(() => {})
        t.advance(700)
        await p
        expect(t.claims.last(0, 'latest')).toMatchObject({height: undefined, at: 1700, answeredAt: 1700})
    })

    it('reads an active failure as unknown without reporting it', async () => {
        let t = setup()
        t.heads[0] = new Error('down')
        expect(await t.claims.get(0, 'latest', 'active', t.now())).toBeUndefined()
        expect(t.claims.last(0, 'latest')?.height).toBeUndefined()
        expect(t.failed).toEqual([])
    })

    it('keeps the last answered height when a later request fails', async () => {
        let t = setup()
        expect(t.claims.known(0, 'latest')).toBeUndefined()
        await t.claims.request(0, 'latest', 'active')
        t.heads[0] = new Error('down')
        t.advance(1)
        await t.claims.request(0, 'latest', 'active').catch(() => {})
        expect(t.claims.known(0, 'latest')).toBe(100)
        expect(t.claims.last(0, 'latest')?.height).toBeUndefined()
    })

    it('bounds standby polls by headPollTimeoutMs and the others by activeHeadTimeoutMs', async () => {
        let t = setup({headPollTimeoutMs: 20, activeHeadTimeoutMs: 500})
        t.delayMs[0] = 100
        await expect(t.claims.request(0, 'latest', 'standby')).rejects.toThrow('head poll timed out after 20ms')
        expect(await t.claims.request(0, 'latest', 'active')).toEqual({number: 100, hash: '0x'})
        expect(await t.claims.request(0, 'latest', 'delegated')).toEqual({number: 100, hash: '0x'})

        // Long enough that the delegated call, which joins the active one still in flight, times out
        // on its own bound too.
        let u = setup({headPollTimeoutMs: 20, activeHeadTimeoutMs: 50})
        u.delayMs[0] = 300
        await expect(u.claims.request(0, 'latest', 'active')).rejects.toThrow('head request timed out after 50ms')
        await expect(u.claims.request(0, 'latest', 'delegated')).rejects.toThrow('head delegation timed out after 50ms')
    })

    it('waits for the client with a null timeout', async () => {
        let t = setup({headPollTimeoutMs: null})
        t.delayMs[0] = 30
        expect(await t.claims.get(0, 'latest', 'standby', t.now())).toBe(100)
    })

    it('never lets an older request overwrite a newer one that settled first', async () => {
        // A background refresh asked first and answers last, with the old 5000; a request started
        // after it already saw the rollback to 105.
        let t = setup()
        let answers: ((ref: BlockRef) => void)[] = []
        ;(t.claims as any).hooks.request = () => new Promise<BlockRef>((r) => answers.push(r))
        let older = t.claims.request(0, 'latest', 'active')
        t.advance(60_000) // older than activeHeadTimeoutMs: abandoned, so the next call sends anew
        let newer = t.claims.request(0, 'latest', 'delegated')
        answers[1]({number: 105, hash: '0x105'})
        await newer
        answers[0]({number: 5000, hash: '0x5000'})
        await older
        expect(t.claims.last(0, 'latest')?.height).toBe(105)
        expect(t.claims.known(0, 'latest')).toBe(105)
    })

    it('keeps a timed-out request in flight until it settles, so refresh does not pile up', async () => {
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 20})
        let settle!: (ref: BlockRef) => void
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>((r) => (settle = r))
        }
        t.claims.refresh(0, 'latest')
        await wait(40) // timed out; the request itself is still running
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(1)
        settle({number: 100, hash: '0x'})
        await wait(0)
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(2)
    })

    it('replaces a request that hangs for good, at most once per activeHeadTimeoutMs', async () => {
        // The first request never settles. It blocks refreshes until it is older than the timeout;
        // then one replacement is sent, and that one answers.
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 1000})
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return calls === 1 ? new Promise<BlockRef>(() => {}) : Promise.resolve({number: 100, hash: '0x'})
        }
        t.claims.refresh(0, 'latest')
        t.advance(999)
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(1) // not yet abandoned
        t.advance(1)
        t.claims.refresh(0, 'latest')
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(2) // one replacement, not one per call
        await wait(0)
        expect(t.claims.known(0, 'latest')).toBe(100)
    })

    it('keeps at most MAX_UNSETTLED hung requests outstanding however long they hang', async () => {
        // Every request hangs, and the clock keeps moving past the timeout: the original and two
        // replacements, then nothing until one of them settles.
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 1000})
        let settles: (() => void)[] = []
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>((_, reject) => settles.push(() => reject(new Error('gone'))))
        }
        for (let k = 0; k < 20; k++) {
            t.claims.refresh(0, 'latest')
            t.advance(2000)
            await wait(0)
        }
        expect(calls).toBe(MAX_UNSETTLED)
        settles[0]() // one of them settles: room for another
        await wait(0)
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(MAX_UNSETTLED + 1)
    })

    it('keeps room for a refresh after awaited requests hang', async () => {
        // Two awaited requests (head delegation's retries) hang; they must not use up the refresh's
        // budget, or nothing could ever find out that the endpoint has recovered.
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 1000})
        let recovered = false
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return recovered ? Promise.resolve({number: 100, hash: '0x'}) : new Promise<BlockRef>(() => {})
        }
        void t.claims.request(0, 'latest', 'active').catch(() => {})
        t.advance(1000) // the first is abandoned: the retry sends anew
        void t.claims.request(0, 'latest', 'active').catch(() => {})
        t.advance(1000)
        recovered = true
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(3)
        await wait(0)
        expect(t.claims.known(0, 'latest')).toBe(100)
    })

    it('lets callers join a request in flight instead of sending another', async () => {
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 1000})
        let answer!: (ref: BlockRef) => void
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>((r) => (answer = r))
        }
        let a = t.claims.request(0, 'latest', 'active')
        let b = t.claims.request(0, 'latest', 'delegated')
        let c = t.claims.get(0, 'latest', 'standby', 'cached')
        expect(calls).toBe(1)
        answer({number: 100, hash: '0x'})
        expect([(await a).number, (await b).number, await c]).toEqual([100, 100, 100])
        expect(t.passed).toEqual([0, 0]) // the delegated and the standby caller report liveness
    })

    it('does not let a read coeval with an earlier one join a request sent before it', async () => {
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 1000})
        let answers: ((ref: BlockRef) => void)[] = []
        ;(t.claims as any).hooks.request = () => new Promise<BlockRef>((r) => answers.push(r))
        void t.claims.request(0, 'latest', 'active').catch(() => {})
        t.advance(10)
        let since = t.now()
        let coeval = t.claims.get(0, 'latest', 'active', since)
        expect(answers).toHaveLength(2) // a request of its own, sent at `since`
        answers[1]({number: 150, hash: '0x'})
        expect(await coeval).toBe(150)
    })

    it('fails an awaited request at the bound without sending it, and counts it as a failure', async () => {
        // A standby whose head never settles: polls stop adding requests at the bound, and each
        // one beyond it is a liveness failure, so the standby turns unhealthy as it should.
        let t = setup({headTtlMs: 0, headPollTimeoutMs: 100})
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>(() => {})
        }
        for (let k = 0; k < 10; k++) {
            let p = t.claims.request(0, 'latest', 'standby').catch((e) => e)
            t.advance(200)
            await wait(0)
            if (k >= MAX_UNSETTLED) expect(String(await p)).toMatch(/not sent/)
        }
        expect(calls).toBe(MAX_UNSETTLED)
        expect(t.failed.length).toBeGreaterThanOrEqual(10 - MAX_UNSETTLED)
    })
})
