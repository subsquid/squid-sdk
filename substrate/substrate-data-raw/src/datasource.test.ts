import type {RpcClient} from '@subsquid/rpc-client'
import type {ChainHeads} from '@subsquid/util-internal-ingest-tools'
import assert from 'assert'
import {describe, it} from 'node:test'
import {RpcDataSource} from './datasource'


function hashAt(height: number): string {
    return '0x' + height.toString(16).padStart(8, '0')
}


function header(height: number) {
    return {number: '0x' + height.toString(16), parentHash: hashAt(height - 1)}
}


describe('RpcDataSource subscription', () => {
    it('passes the hash of the finalized block along with its height', async () => {
        let notifications: Record<string, (head: any) => void> = {}
        let client = {
            supportsNotifications: () => true,
            subscribe(options: {notification: string, onMessage: (head: any) => void}) {
                notifications[options.notification] = options.onMessage
                return {close() {}}
            },
            async call(method: string, params?: any[]) {
                if (method == 'chain_getBlockHash') return hashAt(parseInt(params![0], 16))
                throw new Error(`unexpected call ${method}`)
            }
        } as unknown as RpcClient

        let source = new RpcDataSource({rpc: client})
        let received: ChainHeads | undefined
        let done = (source as any).subscription(
            async (heads: ChainHeads) => { received = heads },
            () => received != null
        )

        notifications['chain_finalizedHead'](header(10))
        notifications['chain_newHead'](header(12))
        await done

        assert.deepStrictEqual(received, {
            best: {height: 12, hash: hashAt(12)},
            finalized: {height: 10, hash: hashAt(10)}
        })
    })
})
