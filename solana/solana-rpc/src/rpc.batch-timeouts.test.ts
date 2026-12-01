import {type AddressInfo, createServer, type Server, type Socket} from 'node:net'
import {RpcClient} from '@subsquid/rpc-client'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {Rpc} from './rpc'

// A batch that fails as a whole is retried by Rpc in halves. A timeout the client is told not to
// retry (`retryTimeouts: false`) must not be retried that way either.

/** Reads requests and never answers. */
class Hung {
    requests = 0
    private sockets = new Set<Socket>()
    private server: Server = createServer((socket) => {
        this.sockets.add(socket)
        socket.on('close', () => this.sockets.delete(socket))
        socket.on('data', (chunk) => {
            this.requests += chunk.toString('latin1').match(/^POST /gm)?.length ?? 0
        })
        socket.on('error', () => {})
    })

    async listen(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    }

    async close(): Promise<void> {
        for (let s of this.sockets) s.destroy()
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
    }
}

const quiet = {warn: () => {}} as any

describe('Rpc batch retries in halves, on a timeout', () => {
    let hung: Hung
    let url: string
    let client: RpcClient | undefined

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
        client = new RpcClient({url, log: null, requestTimeout: 50, retryAttempts: 2, retryTimeouts: false})
        let rpc = new Rpc(client, quiet)
        await expect(rpc.getBlockBatch([1, 2, 3, 4])).rejects.toThrow()
        expect(hung.requests).toBe(1)
    })

    it('splits it by default', async () => {
        client = new RpcClient({url, log: null, requestTimeout: 50})
        let rpc = new Rpc(client, quiet)
        await expect(rpc.getBlockBatch([1, 2, 3, 4])).rejects.toThrow()
        expect(hung.requests).toBeGreaterThan(1)
    })
})
