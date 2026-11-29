import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {type ClaimRole, Claims, type HeightKind} from './claims'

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
        expect(t.claims.last(0, 'latest')).toEqual({height: 100, at: 1000})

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

    it('caches for headTtlMs with cacheBound(), and not at all with headTtlMs: 0', async () => {
        let t = setup({headTtlMs: 5000})
        await t.claims.get(0, 'latest', 'standby', t.claims.cacheBound())
        t.advance(4999)
        await t.claims.get(0, 'latest', 'standby', t.claims.cacheBound())
        expect(t.requests).toHaveLength(1)
        t.advance(1)
        await t.claims.get(0, 'latest', 'standby', t.claims.cacheBound())
        expect(t.requests).toHaveLength(2)

        let u = setup({headTtlMs: 0})
        await u.claims.get(0, 'latest', 'standby', u.claims.cacheBound())
        await u.claims.get(0, 'latest', 'standby', u.claims.cacheBound())
        expect(u.requests).toHaveLength(2)
    })

    it('returns claims coeval with an earlier read when read with the same `since`', async () => {
        // Source 0 was polled a while ago; with the bound of a later read, both are asked after it.
        let t = setup()
        await t.claims.get(0, 'latest', 'standby', t.now())
        t.advance(3000)
        let since = t.now()
        t.heads[0] = 150
        t.heads[1] = 250
        expect(await t.claims.best('latest', since, () => true)).toBe(250)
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

    it('takes the best known claim of the eligible sources only', async () => {
        let t = setup()
        expect(await t.claims.best('latest', t.now(), (i) => i === 0)).toBe(100)
        t.heads[0] = new Error('down')
        t.advance(1)
        expect(await t.claims.best('latest', t.now(), (i) => i === 0)).toBeUndefined()
        expect(t.requests.map((r) => r.i)).toEqual([0, 0])
    })

    describe.each([
        // role, liveness signal, failure recorded, failure thrown by request()
        ['standby', true, true],
        ['active', false, false],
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
            expect(t.claims.last(0, 'latest')).toEqual(
                recordsFailure ? {height: undefined, at: 1001} : {height: 100, at: 1000},
            )
        })
    })

    it('reuses a recorded failure for standby polls only', async () => {
        let t = setup()
        t.heads[0] = new Error('down')
        expect(await t.claims.get(0, 'latest', 'standby', t.now())).toBeUndefined()
        expect(await t.claims.get(0, 'latest', 'standby', t.now())).toBeUndefined() // not asked again
        expect(t.requests).toHaveLength(1)
        t.heads[0] = 100
        expect(await t.claims.get(0, 'latest', 'active', t.now())).toBe(100) // the active one is
        expect(t.requests).toHaveLength(2)
    })

    it('reads an active failure as unknown without recording or reporting it', async () => {
        let t = setup()
        t.heads[0] = new Error('down')
        expect(await t.claims.get(0, 'latest', 'active', t.now())).toBeUndefined()
        expect(t.claims.last(0, 'latest')).toBeUndefined()
        expect(t.failed).toEqual([])
    })

    it('bounds standby polls by headPollTimeoutMs and the others by activeHeadTimeoutMs', async () => {
        let t = setup({headPollTimeoutMs: 20, activeHeadTimeoutMs: 500})
        t.delayMs[0] = 100
        await expect(t.claims.request(0, 'latest', 'standby')).rejects.toThrow('head poll timed out after 20ms')
        expect(await t.claims.request(0, 'latest', 'active')).toEqual({number: 100, hash: '0x'})
        expect(await t.claims.request(0, 'latest', 'delegated')).toEqual({number: 100, hash: '0x'})

        let u = setup({headPollTimeoutMs: 20, activeHeadTimeoutMs: 50})
        u.delayMs[0] = 100
        await expect(u.claims.request(0, 'latest', 'active')).rejects.toThrow('head request timed out after 50ms')
        await expect(u.claims.request(0, 'latest', 'delegated')).rejects.toThrow('head delegation timed out after 50ms')
    })

    it('waits for the client with a null timeout', async () => {
        let t = setup({headPollTimeoutMs: null})
        t.delayMs[0] = 30
        expect(await t.claims.get(0, 'latest', 'standby', t.now())).toBe(100)
    })
})
