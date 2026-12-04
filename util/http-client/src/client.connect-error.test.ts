import {describe, expect, it} from 'vitest'
import {HttpAgent} from './agent'
import {HttpClient, isHttpConnectionError} from './client'

/**
 * A connection that fails on every address the host resolves to (Node's `autoSelectFamily`) is
 * an `AggregateError` with an empty message, and node-fetch reports it as `request to … failed,
 * reason: ` with nothing after the colon. The client names the failure instead.
 */
describe('HttpClient: a connection that fails on every address', () => {
    // Two closed ports, one per family, so the connect fails at once on both, deterministically.
    const lookup = (_host: string, opts: any, cb: any) => {
        let all = [
            {address: '127.0.0.1', family: 4},
            {address: '::1', family: 6},
        ]
        opts?.all ? cb(null, all) : cb(null, all[0].address, 4)
    }

    it('says what failed instead of an empty reason', async () => {
        let client = new HttpClient({
            baseUrl: 'http://closed.test:1',
            retryAttempts: 0,
            // Explicit: the option is off by default before Node 20, and the test needs it.
            agent: new HttpAgent({lookup, autoSelectFamily: true} as any),
            log: null,
        })
        let err: any = await client.get('/x').then(
            () => undefined,
            (e) => e,
        )
        expect(err).toBeDefined()
        expect(err.message).toMatch(/^request to http:\/\/closed\.test:1\/x failed, reason: /)
        expect(err.message).not.toMatch(/reason: $/)
        expect(err.message).toContain('ECONNREFUSED')
        expect(err.message).toContain('every address')
        // Still a connection error, so it is retried as one.
        expect(isHttpConnectionError(err)).toBe(true)
    })
})
