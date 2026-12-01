import {RpcClient} from '@subsquid/rpc-client'
import {describe, expect, it} from 'vitest'

import {retryAttemptsFor} from './rpc-retries'

describe('retryAttemptsFor', () => {
    class OldClient {} // an rpc-client from before `retryTimeouts`: no isTimeoutError()

    it('keeps the retries with a client that can leave timeouts out', () => {
        expect(retryAttemptsFor(RpcClient, 2, false)).toBe(2)
    })

    it('retries nothing with an older client that would retry timeouts too', () => {
        expect(retryAttemptsFor(OldClient, 2, false)).toBe(0)
    })

    it('leaves the retries alone when timeouts may be retried', () => {
        expect(retryAttemptsFor(OldClient, 2, true)).toBe(2)
        expect(retryAttemptsFor(OldClient, 2, undefined)).toBe(2)
        expect(retryAttemptsFor(OldClient, undefined, false)).toBe(0)
    })
})
