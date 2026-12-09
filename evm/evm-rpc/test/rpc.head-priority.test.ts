import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {Rpc} from '../src/rpc'
import {EvmRpcClient} from '../src/rpc-client'

const HASH = '0x' + 'ab'.repeat(32)

const BLOCK = {
    number: '0x10',
    hash: HASH,
    parentHash: HASH,
    extraData: '0x',
    gasLimit: '0x1',
    gasUsed: '0x0',
    sha3Uncles: HASH,
    logsBloom: '0x' + '00'.repeat(256),
    transactionsRoot: HASH,
    receiptsRoot: HASH,
    stateRoot: HASH,
    miner: '0x' + '00'.repeat(20),
    size: '0x1',
    timestamp: '0x1',
    transactions: [],
    uncles: [],
}

/**
 * A head request does not wait for the data calls queued before it, only for a free request slot:
 * the processor awaits the head before every batch, and behind a rate-limited backlog it would
 * wait for the whole backlog.
 */
describe('Rpc head requests jump the queue', () => {
    let server: http.Server
    let url: string
    /** Methods in the order the server received them. */
    let received: string[]
    /** Holds the first request until called. */
    let release: () => void

    beforeEach(async () => {
        received = []
        let held = new Promise<void>((resolve) => (release = resolve))
        server = http.createServer((req, res) => {
            let body = ''
            req.on('data', (c) => (body += c))
            req.on('end', async () => {
                let call = JSON.parse(body)
                received.push(call.method)
                if (received.length == 1) await held
                let result = call.method == 'eth_blockNumber' ? '0x10' : call.method == 'eth_getBlockByNumber' ? BLOCK : null
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({jsonrpc: '2.0', id: call.id, result}))
            })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    async function order(head: (rpc: Rpc) => Promise<unknown>): Promise<string[]> {
        // One request slot: the first data call holds it, the rest queue.
        let client = new EvmRpcClient({url, capacity: 1, log: null})
        let rpc = new Rpc({client})
        try {
            let first = rpc.call('data_first')
            await until(() => received.length == 1)
            let queued = [rpc.call('data_a'), rpc.call('data_b'), head(rpc)]
            release()
            await Promise.all([first, ...queued])
            return received
        } finally {
            client.close()
        }
    }

    it('getLatestBlockhash', async () => {
        expect(await order((rpc) => rpc.getLatestBlockhash('latest'))).toEqual([
            'data_first',
            'eth_getBlockByNumber',
            'data_a',
            'data_b',
        ])
    })

    it('getHeight', async () => {
        expect(await order((rpc) => rpc.getHeight())).toEqual(['data_first', 'eth_blockNumber', 'data_a', 'data_b'])
    })
})

async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(cond()).toBe(true)
}
