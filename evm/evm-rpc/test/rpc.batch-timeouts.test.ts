import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import type {Socket} from 'node:net'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {Rpc} from '../src/rpc'
import {EvmRpcClient} from '../src/rpc-client'

// A batch that fails as a whole is retried by Rpc in halves. A timeout the client is told not to
// retry (`retryTimeouts: false`) must not be retried that way either: every half could take the
// whole request timeout again.

/** Answers `eth_chainId`; reads every batch request and never answers it. */
class Hung {
    requests = 0
    private sockets = new Set<Socket>()
    private server = http.createServer((req, res) => {
        let body = ''
        req.on('data', (c) => (body += c))
        req.on('end', () => {
            let parsed = JSON.parse(body)
            if (!Array.isArray(parsed) && parsed.method === 'eth_chainId') {
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({jsonrpc: '2.0', id: parsed.id, result: '0x1'}))
                return
            }
            this.requests += 1 // a block request: left unanswered
        })
    })

    constructor() {
        this.server.on('connection', (socket) => {
            this.sockets.add(socket)
            socket.on('close', () => this.sockets.delete(socket))
        })
    }

    async listen(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    }

    async close(): Promise<void> {
        for (let s of this.sockets) s.destroy()
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
    }
}

describe('Rpc batch retries in halves, on a timeout', () => {
    let hung: Hung
    let url: string
    let client: EvmRpcClient | undefined

    beforeEach(async () => {
        hung = new Hung()
        url = await hung.listen()
    })

    afterEach(async () => {
        client?.close()
        client = undefined
        await hung.close()
    })

    it('does not split a timed-out batch with retryTimeouts: false', async () => {
        client = new EvmRpcClient({url, log: null, requestTimeout: 50, retryAttempts: 2, retryTimeouts: false})
        let rpc = new Rpc({client})
        await expect(rpc.getBlockBatch([1, 2, 3, 4])).rejects.toThrow()
        expect(hung.requests).toBe(1)
    })

    it('splits it by default', async () => {
        client = new EvmRpcClient({url, log: null, requestTimeout: 50, retryAttempts: 0})
        let rpc = new Rpc({client})
        await expect(rpc.getBlockBatch([1, 2, 3, 4])).rejects.toThrow()
        expect(hung.requests).toBeGreaterThan(1)
    })
})
