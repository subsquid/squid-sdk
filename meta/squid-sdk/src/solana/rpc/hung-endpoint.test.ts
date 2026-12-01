import {type AddressInfo, createServer, type Server, type Socket} from 'net'

import {LogLevel, setLogLevelCallback} from '@subsquid/logger'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {solanaRpcStream} from './builder'

setLogLevelCallback((ns) => (ns.startsWith('sqd:') ? LogLevel.ERROR : undefined))

/** A TCP endpoint that reads requests and never answers; it can drop the first `drop` instead. */
class HungEndpoint {
    requests = 0
    drop = 0
    private sockets = new Set<Socket>()
    private server: Server = createServer((socket) => {
        this.sockets.add(socket)
        socket.on('close', () => this.sockets.delete(socket))
        socket.on('data', (chunk) => {
            this.requests += chunk.toString('latin1').match(/^POST /gm)?.length ?? 0
            if (this.requests <= this.drop) socket.destroy()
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

const PENDING = Symbol('pending')

function settleWithin<T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING | {error: unknown}> {
    let settled = p.then(
        (v) => v,
        (error) => ({error}),
    )
    return Promise.race([settled, new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), ms))])
}

function rpcSource(url: string, opts: {requestTimeout?: number; retryAttempts?: number; retryTimeouts?: boolean}) {
    return solanaRpcStream({url, fields: {}, requests: [{range: {from: 0}, request: {}}], ...opts})
}

describe('Solana RPC source against an endpoint that never responds', () => {
    let endpoint: HungEndpoint
    let url: string

    beforeEach(async () => {
        endpoint = new HungEndpoint()
        url = await endpoint.listen()
    })

    afterEach(async () => {
        await endpoint.close()
    })

    it('requestTimeout turns a hung head request into an error', async () => {
        let src = rpcSource(url, {requestTimeout: 100})
        expect(await settleWithin(src.getHead(), 2000)).toMatchObject({error: expect.anything()})
    })

    it('retries a dropped connection, and then does not retry the timeout that follows', async () => {
        endpoint.drop = 1
        let src = rpcSource(url, {requestTimeout: 100, retryAttempts: 2, retryTimeouts: false})
        expect(await settleWithin(src.getHead(), 2000)).toMatchObject({error: expect.anything()})
        expect(endpoint.requests).toBe(2) // the dropped one, and its retry, which timed out
    })

    it('waits on a hung request without requestTimeout (a standalone source)', async () => {
        let src = rpcSource(url, {})
        expect(await settleWithin(src.getHead(), 300)).toBe(PENDING)
    })
})
