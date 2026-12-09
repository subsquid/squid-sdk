import {describe, expect, it} from 'vitest'

import type {SourceErrorInfo} from './diagnostics'
import {isRefusal, REFUSAL_WARN_AFTER, Refusals} from './refusals'

function cause(check: SourceErrorInfo['check'], reason: SourceErrorInfo['reason'], code?: number): SourceErrorInfo {
    return {check, reason, code, detail: 'x'}
}

describe('isRefusal', () => {
    it.each([
        ['a rate limit on a data request', cause('stream', 'http', 429)],
        ['a forbidden data request', cause('stream', 'http', 403)],
        ['an unauthorised data request', cause('stream', 'http', 401)],
        ['a JSON-RPC limit on a data request', cause('stream', 'rpc', -32005)],
        ['a missing method in a capability probe', cause('capability', 'rpc', -32601)],
        ['a rate-limited capability probe', cause('capability', 'http', 429)],
        ['a capability probe given up on as a liveness failure', cause('liveness', 'http', 429)],
    ])('counts %s', (_, c) => {
        expect(isRefusal(c, 'data')).toBe(true)
    })

    it.each([
        ['a failing gateway', cause('stream', 'http', 502)],
        ['a timeout', cause('stream', 'timeout')],
        ['a dropped connection', cause('stream', 'connection')],
        ['a stalled stream', cause('stream', 'stale')],
    ])('does not count %s', (_, c) => {
        expect(isRefusal(c, 'data')).toBe(false)
    })

    it('does not count a rate-limited head poll (head requests are not what the stream needs)', () => {
        expect(isRefusal(cause('liveness', 'http', 429), 'head')).toBe(false)
    })
})

describe('Refusals', () => {
    it(`warns once, at the ${REFUSAL_WARN_AFTER}th refusal in a row`, () => {
        let r = new Refusals()
        let warnings = Array.from({length: REFUSAL_WARN_AFTER + 3}, () => r.onFailure(cause('stream', 'http', 429), 'data'))
        expect(warnings.filter(Boolean)).toHaveLength(1)
        expect(warnings[REFUSAL_WARN_AFTER - 1]).toBe(true)
        expect(r.count).toBe(REFUSAL_WARN_AFTER + 3)
    })

    it('starts over after a delivered batch, and warns again on a new streak', () => {
        let r = new Refusals()
        for (let k = 0; k < REFUSAL_WARN_AFTER; k++) r.onFailure(cause('stream', 'http', 429), 'data')
        r.onDelivered()
        expect(r.count).toBe(0)
        let warnings = Array.from({length: REFUSAL_WARN_AFTER}, () => r.onFailure(cause('stream', 'http', 429), 'data'))
        expect(warnings.filter(Boolean)).toHaveLength(1)
    })

    it('ignores other failures without breaking the streak', () => {
        let r = new Refusals()
        r.onFailure(cause('stream', 'http', 429), 'data')
        r.onFailure(cause('liveness', 'timeout'), 'head')
        r.onFailure(cause('stream', 'connection'), 'data')
        r.onFailure(cause('stream', 'http', 429), 'data')
        expect(r.count).toBe(2)
    })
})

describe('FallbackDataSource — refusals', () => {
    it('reports a source that keeps refusing the data requests, and clears it once it delivers', async () => {
        let {MockSource, batch, blk, collect, fallback, numbers} = await import('./fallback.test-util')
        let rateLimited = () => Object.assign(new Error('Got 429'), {name: 'HttpError', response: {status: 429}})
        let s0 = new MockSource(async function* (): AsyncGenerator<any> {
            throw new Error('portal down')
        })
        let refusalsSeen: number[] = []
        let fb: any
        let s1 = new MockSource(async function* (req, call): AsyncGenerator<any> {
            refusalsSeen.push(fb.metrics().sources[1].refusals)
            if (call < 4) throw rateLimited()
            yield batch([blk(req.from)])
        })
        fb = fallback([s0, s1], {cooldownMs: 1, allDownPollMs: 1, livenessRecoverThreshold: 1, maxStalenessMs: null})
        let warnings: string[] = []
        fb.pool.logger.warn = (...args: any[]) => warnings.push(String(args[args.length - 1]))

        expect(numbers(await collect(fb.getStream({from: 5, to: 5})))).toEqual([5])
        let reported = warnings.filter((w) => w.includes('refused'))
        expect(reported).toHaveLength(1)
        expect(reported[0]).toContain('"s1"')
        expect(reported[0]).toContain('headroom')
        expect(refusalsSeen).toEqual([0, 1, 2, 3, 4])
        expect(fb.metrics().sources[1].refusals).toBe(0)
    })
})
