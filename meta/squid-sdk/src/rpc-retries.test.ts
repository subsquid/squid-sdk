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
    // A new EVM client on an old base client, which ignores `retryTimeouts`.
    class NewEvmOnOldBase extends OldClient {
        isTimeoutError(): boolean {
            return true
        }
    }

    it('finds the check on the clients in use', () => {
        expect(definesTimeoutCheck(RpcClient.prototype, false)).toBe(true)
        expect(definesTimeoutCheck(EvmRpcClient.prototype, true)).toBe(true)
    })

    it('does not find it on older clients', () => {
        expect(definesTimeoutCheck(OldClient.prototype, false)).toBe(false)
        expect(definesTimeoutCheck(OldEvmClient.prototype, true)).toBe(false)
    })

    it('does not find it on a new EVM client whose base client is older', () => {
        expect(definesTimeoutCheck(NewEvmOnOldBase.prototype, true)).toBe(false)
    })
})
