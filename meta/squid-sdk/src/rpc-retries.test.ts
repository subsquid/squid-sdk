import {RpcClient} from '@subsquid/rpc-client'
import {EvmRpcClient} from '@subsquid/evm-rpc'
import {describe, expect, it} from 'vitest'

import {definesTimeoutCheck, retryAttemptsFor} from './rpc-retries'

describe('retryAttemptsFor', () => {
    it('keeps the retries with a client that can leave timeouts out', () => {
        expect(retryAttemptsFor(true, 2, false)).toBe(2)
    })

    it('retries nothing with an older client that would retry timeouts too', () => {
        expect(retryAttemptsFor(false, 2, false)).toBe(0)
        expect(retryAttemptsFor(false, undefined, false)).toBe(0)
    })

    it('leaves the retries alone when timeouts may be retried', () => {
        expect(retryAttemptsFor(false, 2, true)).toBe(2)
        expect(retryAttemptsFor(false, 2, undefined)).toBe(2)
    })
})

describe('definesTimeoutCheck', () => {
    class OldClient {} // a client from before `retryTimeouts`
    class OldEvmClient extends RpcClient {} // an EVM client that does not know proxied timeouts

    it('finds the check on the clients in use', () => {
        expect(definesTimeoutCheck(RpcClient.prototype, true)).toBe(true)
        expect(definesTimeoutCheck(EvmRpcClient.prototype, false)).toBe(true)
    })

    it('does not find it on older clients', () => {
        expect(definesTimeoutCheck(OldClient.prototype, true)).toBe(false)
        expect(definesTimeoutCheck(OldEvmClient.prototype, false)).toBe(false)
    })
})
