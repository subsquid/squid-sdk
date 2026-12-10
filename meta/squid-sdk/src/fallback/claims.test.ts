import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {type ClaimRole, Claims, type HeightKind, MAX_UNSETTLED} from './claims'
import {wait} from './fallback.test-util'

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
        expect(await t.claims.get(0, 'latest', 'standby', {since: t.now()})).toBe(100)
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 100, at: 1000, answeredAt: 1000})

        t.heads[0] = 101
        t.advance(10)
        expect(await t.claims.get(0, 'latest', 'standby', {since: 1000})).toBe(100) // recorded at 1000: reused
        expect(await t.claims.get(0, 'latest', 'standby', {since: 1001})).toBe(101) // older than that: asked
        expect(t.requests).toHaveLength(2)
    })

    it('says whether the last request got no answer, while the last answer is kept', async () => {
        let t = setup()
        expect(t.claims.lastFailed(0, 'latest')).toBe(false) // never asked
        await t.claims.get(0, 'latest', 'standby', {since: t.now()})
        expect(t.claims.lastFailed(0, 'latest')).toBe(false)
        t.heads[0] = new Error('down')
        t.advance(10)
        expect(await t.claims.get(0, 'latest', 'standby', {since: t.now()})).toBeUndefined()
        expect(t.claims.lastFailed(0, 'latest')).toBe(true)
        expect(t.claims.known(0, 'latest')).toBe(100)
        expect(t.claims.lastFailed(0, 'finalized')).toBe(false)
    })

    it('keeps the two kinds apart', async () => {
        let t = setup()
        await t.claims.get(0, 'latest', 'standby', {since: t.now()})
        expect(t.claims.last(0, 'finalized')).toBeUndefined()
        await t.claims.get(0, 'finalized', 'standby', {since: t.now()})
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
        await t.claims.get(0, 'latest', 'standby', {since: t.now()})
        t.advance(3000)
        let since = t.now()
        t.heads[0] = 150
        t.heads[1] = 250
        expect(await t.claims.get(1, 'latest', 'standby', {since})).toBe(250)
        expect(await t.claims.get(0, 'latest', 'active', {since})).toBe(150) // asked again, not the old 100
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
        expect(await t.claims.get(0, 'latest', role, {since})).toBeUndefined()
        expect(await t.claims.get(0, 'latest', role, {since})).toBeUndefined() // not asked again
        expect(t.requests).toHaveLength(1)
        t.heads[0] = 100
        t.advance(1)
        expect(await t.claims.get(0, 'latest', role, {since: t.now()})).toBe(100)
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
        expect(await t.claims.get(0, 'latest', 'active', {since: t.now()})).toBeUndefined()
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
        expect(await t.claims.get(0, 'latest', 'standby', {since: t.now()})).toBe(100)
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
        let coeval = t.claims.get(0, 'latest', 'active', {since})
        expect(answers).toHaveLength(2) // a request of its own, sent at `since`
        answers[1]({number: 150, hash: '0x'})
        expect(await coeval).toBe(150)
    })


    // The tests below use real timers for the timeouts: a request is abandoned when a caller's
    // timeout fires on it.

    it('never lets an older request overwrite a newer one that settled first', async () => {
        // A standby poll joins the active request A and gives up on it, so a delegated request sent
        // next does not join A but sends B. B sees the rollback to 105 and answers first; A answers
        // the old 5000 later, to its still waiting active caller, and must not be recorded.
        let t = setup({headPollTimeoutMs: 20, activeHeadTimeoutMs: 1000})
        let answers: ((ref: BlockRef) => void)[] = []
        ;(t.claims as any).hooks.request = () => new Promise<BlockRef>((r) => answers.push(r))
        let older = t.claims.request(0, 'latest', 'active')
        expect(await t.claims.get(0, 'latest', 'standby', 'cached')).toBeUndefined() // joined A, timed out
        t.advance(1)
        let newer = t.claims.request(0, 'latest', 'delegated')
        expect(answers).toHaveLength(2)
        answers[1]({number: 105, hash: '0x105'})
        await newer
        answers[0]({number: 5000, hash: '0x5000'})
        await older
        expect(t.claims.last(0, 'latest')?.height).toBe(105)
        expect(t.claims.known(0, 'latest')).toBe(105)
        expect(t.claims.highestHead(0, 'latest')).toEqual({number: 5000, hash: '0x5000'}) // still seen
    })

    it('records the answer of a request a caller with a shorter timeout joined and gave up on', async () => {
        // A standby poll (100 ms) joins a delegated request (1 s) that answers after 300 ms: the
        // poll records a failure first, and the answer of that same request must replace it.
        let t = setup({headTtlMs: 5000, headPollTimeoutMs: 100, activeHeadTimeoutMs: 1000})
        let calls = 0
        ;(t.claims as any).hooks.request = async () => {
            calls++
            await wait(300)
            return {number: 42, hash: '0x'}
        }
        let delegated = t.claims.request(0, 'latest', 'delegated')
        expect(await t.claims.get(0, 'latest', 'standby', 'cached')).toBeUndefined()
        expect(t.claims.last(0, 'latest')).toMatchObject({height: undefined, at: 1000, answeredAt: 1000})
        t.advance(50)
        expect((await delegated).number).toBe(42)
        // The request's start, and the answer's arrival.
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 42, at: 1000, answeredAt: 1050})
        expect(t.claims.lastFailed(0, 'latest')).toBe(false)
        expect(t.claims.known(0, 'latest')).toBe(42)
        expect(await t.claims.get(0, 'latest', 'active', 'cached')).toBe(42) // cached, not asked again
        expect(calls).toBe(1)
    })

    it('does not let a caller that gave up on a request join it again when it retries', async () => {
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 20})
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>(() => {})
        }
        await t.claims.request(0, 'latest', 'delegated').catch(() => {})
        await t.claims.request(0, 'latest', 'delegated').catch(() => {}) // a retry: a request of its own
        expect(calls).toBe(2)
    })

    it('keeps at most MAX_UNSETTLED requests a caller gave up on, until one of them settles', async () => {
        // Every request hangs and every caller times out: each retry sends anew, up to the bound;
        // past it nothing is sent, and the caller fails at once. One settling makes room again.
        let t = setup({headTtlMs: 0, headPollTimeoutMs: 20, activeHeadTimeoutMs: 20})
        let settles: (() => void)[] = []
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return new Promise<BlockRef>((_, reject) => settles.push(() => reject(new Error('gone'))))
        }
        let errors: string[] = []
        for (let k = 0; k < 6; k++) {
            errors.push(String(await t.claims.request(0, 'latest', 'standby').catch((e) => e)))
        }
        expect(calls).toBe(MAX_UNSETTLED)
        expect(errors.slice(MAX_UNSETTLED).every((e) => /not sent/.test(e))).toBe(true)
        expect(t.failed).toHaveLength(6) // each one a liveness failure: the standby turns unhealthy
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(MAX_UNSETTLED) // the background refresh sends nothing at the bound either
        settles[0]()
        await wait(0)
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(MAX_UNSETTLED + 1)
    })

    it('keeps the highest answer through a lower answer and a failure, unlike the last answer', async () => {
        let t = setup()
        expect(t.claims.highestHead(0, 'latest')).toBeUndefined()
        await t.claims.request(0, 'latest', 'active')
        t.heads[0] = 90 // a rollback
        t.advance(1)
        await t.claims.request(0, 'latest', 'active')
        expect(t.claims.known(0, 'latest')).toBe(90)
        expect(t.claims.highestHead(0, 'latest')).toEqual({number: 100, hash: '0x'})
        t.heads[0] = new Error('down')
        t.advance(1)
        await t.claims.request(0, 'latest', 'active').catch(() => {})
        expect(t.claims.known(0, 'latest')).toBe(90)
        expect(t.claims.highestHead(0, 'latest')).toEqual({number: 100, hash: '0x'})
        expect(t.claims.highestHead(0, 'finalized')).toBeUndefined()
    })

    it("keeps room for a refresh after head delegation's two retries hang", async () => {
        let t = setup({headTtlMs: 0, activeHeadTimeoutMs: 20})
        let recovered = false
        let calls = 0
        ;(t.claims as any).hooks.request = () => {
            calls++
            return recovered ? Promise.resolve({number: 100, hash: '0x'}) : new Promise<BlockRef>(() => {})
        }
        await t.claims.request(0, 'latest', 'active').catch(() => {})
        await t.claims.request(0, 'latest', 'active').catch(() => {})
        recovered = true
        t.claims.refresh(0, 'latest')
        expect(calls).toBe(3)
        await wait(0)
        expect(t.claims.known(0, 'latest')).toBe(100)
    })
})

describe('Claims — joining and the bound, with requests the test settles', () => {
    // Every request returns a promise the test settles by hand; the clock is the test's.
    function manual(opts: {headPollTimeoutMs?: number; activeHeadTimeoutMs?: number} = {}) {
        let now = 1000
        let pending: {resolve: (h: BlockRef) => void; reject: (e: Error) => void}[] = []
        let claims = new Claims(
            1,
            {
                headTtlMs: 0,
                headPollTimeoutMs: opts.headPollTimeoutMs ?? 500,
                activeHeadTimeoutMs: opts.activeHeadTimeoutMs ?? 60_000,
                clock: () => now,
            },
            {
                request: () => new Promise<BlockRef>((resolve, reject) => pending.push({resolve, reject})),
                passed: () => {},
                failed: () => {},
            },
        )
        return {claims, pending, advance: (ms: number) => (now += ms)}
    }

    it('joins an older live request when the newest was given up on', async () => {
        let t = manual({headPollTimeoutMs: 20})
        let first = t.claims.request(0, 'latest', 'active') // live, 60 s timeout
        // A coeval standby read may not join `first` (sent before it): it sends its own and gives up.
        t.advance(1)
        await t.claims.get(0, 'latest', 'standby', {since: 1001}) // times out after 20 ms of real time
        expect(t.pending).toHaveLength(2)
        let joiner = t.claims.request(0, 'latest', 'active')
        expect(t.pending).toHaveLength(2) // joined `first`, no third request
        t.pending[0].resolve({number: 7, hash: '0x'})
        expect((await joiner).number).toBe(7)
        await first
    })

    it('does not join a request older than the caller’s own timeout', async () => {
        let t = manual({headPollTimeoutMs: 500})
        let active = t.claims.request(0, 'latest', 'active')
        t.advance(600) // out for longer than a standby poll may wait
        let poll = t.claims.get(0, 'latest', 'standby', 'cached')
        expect(t.pending).toHaveLength(2) // a request of its own
        t.pending[1].resolve({number: 9, hash: '0x'})
        expect(await poll).toBe(9)
        t.pending[0].resolve({number: 8, hash: '0x'})
        await active
    })

    it('does not let a request refused at the bound hide a later answer of one still out', async () => {
        let t = manual({headPollTimeoutMs: 10})
        // Two requests given up on, and a live one from a caller that waits longer.
        t.advance(1)
        await t.claims.get(0, 'latest', 'standby', {since: 1001})
        t.advance(1)
        await t.claims.get(0, 'latest', 'standby', {since: 1002})
        let live = t.claims.request(0, 'latest', 'active')
        expect(t.pending).toHaveLength(MAX_UNSETTLED)
        // A read coeval with a later one may not join the live request (sent before it), and may
        // not send another: it fails without a request.
        let since = t.advance(100)
        expect(await t.claims.get(0, 'latest', 'standby', {since})).toBeUndefined()
        expect(t.pending).toHaveLength(MAX_UNSETTLED)
        // The live request answers: that is the source's claim now.
        t.pending[MAX_UNSETTLED - 1].resolve({number: 42, hash: '0x'})
        await live
        expect(t.claims.last(0, 'latest')?.height).toBe(42)
    })
})

describe('Claims — results that arrive out of order', () => {
    // Two requests: `older`, sent at 1000, and `newer`, sent at 1010 by a read coeval with that
    // instant (so it may not join `older`). The newer one settles first; the clock is the test's.
    function twoRequests() {
        let now = 1000
        let pending: {resolve: (h: BlockRef) => void; reject: (e: Error) => void}[] = []
        let claims = new Claims(
            1,
            {headTtlMs: 0, headPollTimeoutMs: 60_000, activeHeadTimeoutMs: 60_000, clock: () => now},
            {
                request: () => new Promise<BlockRef>((resolve, reject) => pending.push({resolve, reject})),
                passed: () => {},
                failed: () => {},
            },
        )
        let older = claims.request(0, 'latest', 'active').catch(() => undefined)
        now += 10
        let newer = claims.get(0, 'latest', 'active', {since: now})
        expect(pending).toHaveLength(2)
        let advance = (ms: number) => {
            now += ms
        }
        return {claims, older, newer, pending, advance}
    }

    it('keeps a newer failure over an older answer, which still counts as the last answer', async () => {
        let t = twoRequests()
        t.pending[1].reject(new Error('down'))
        expect(await t.newer).toBeUndefined()
        t.advance(5)
        t.pending[0].resolve({number: 7, hash: '0x7'})
        await t.older
        expect(t.claims.last(0, 'latest')).toMatchObject({height: undefined, at: 1010, answeredAt: 1010})
        expect(t.claims.lastFailed(0, 'latest')).toBe(true)
        expect(t.claims.known(0, 'latest')).toBe(7)
        expect(t.claims.highestHead(0, 'latest')).toEqual({number: 7, hash: '0x7'})
        expect(t.claims.fresh(0, 'latest', {since: 1010})).toBe(true) // the failure, requested at 1010
        expect(t.claims.fresh(0, 'latest', {since: 1011})).toBe(false)
    })

    it('keeps a newer answer over an older failure', async () => {
        let t = twoRequests()
        t.pending[1].resolve({number: 9, hash: '0x9'})
        expect(await t.newer).toBe(9)
        t.advance(5)
        t.pending[0].reject(new Error('down'))
        await t.older
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 9, at: 1010, answeredAt: 1010})
        expect(t.claims.lastFailed(0, 'latest')).toBe(false)
        expect(t.claims.known(0, 'latest')).toBe(9)
    })

    it('keeps a newer failure over an older one', async () => {
        let t = twoRequests()
        t.pending[1].reject(new Error('down'))
        await t.newer
        t.advance(5)
        t.pending[0].reject(new Error('down'))
        await t.older
        expect(t.claims.last(0, 'latest')).toMatchObject({height: undefined, at: 1010, answeredAt: 1010})
        expect(t.claims.known(0, 'latest')).toBeUndefined()
    })

    it('keeps a newer answer over an older one, also as the last answer and the highest', async () => {
        let t = twoRequests()
        t.pending[1].resolve({number: 9, hash: '0x9'})
        await t.newer
        t.advance(5)
        t.pending[0].resolve({number: 8, hash: '0x8'})
        await t.older
        expect(t.claims.last(0, 'latest')).toMatchObject({height: 9, at: 1010, answeredAt: 1010})
        expect(t.claims.known(0, 'latest')).toBe(9)
        expect(t.claims.highestHead(0, 'latest')).toEqual({number: 9, hash: '0x9'})
    })
})

describe('Claims — an answer that comes after every caller gave up', () => {
    it('records it as the source’s claim, without counting it for liveness', async () => {
        let resolve!: (h: BlockRef) => void
        let passed = 0
        let failed = 0
        let claims = new Claims(
            1,
            {headTtlMs: 60_000, headPollTimeoutMs: 10, activeHeadTimeoutMs: 60_000, clock: () => 1000},
            {
                request: () => new Promise<BlockRef>((r) => (resolve = r)),
                passed: () => passed++,
                failed: () => failed++,
            },
        )
        expect(await claims.get(0, 'latest', 'standby', 'cached')).toBeUndefined() // timed out
        expect(failed).toBe(1)
        resolve({number: 42, hash: '0x'})
        await wait(0)
        expect(claims.known(0, 'latest')).toBe(42)
        expect(claims.last(0, 'latest')?.height).toBe(42)
        // Cached now: the next read needs no request.
        expect(await claims.get(0, 'latest', 'standby', 'cached')).toBe(42)
        expect(passed).toBe(0)
    })
})
