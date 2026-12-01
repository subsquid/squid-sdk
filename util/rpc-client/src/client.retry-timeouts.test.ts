import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import {HttpError, HttpResponse, HttpTimeoutError} from '@subsquid/http-client'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {RpcClient} from './client'
import {RpcConnectionError, RpcError} from './errors'

function httpError(status: number): HttpError {
    return new HttpError(new HttpResponse(1, 'http://localhost', status, new Headers() as any, '', false))
}

describe('RpcClient.isTimeoutError', () => {
    let client = new RpcClient({url: 'http://localhost:1', log: null})

    it.each([
        ['a client-side HTTP timeout', new HttpTimeoutError(1000)],
        ['a WebSocket request timeout', new RpcConnectionError('Request timed out after 1000 ms')],
        ['HTTP 408', httpError(408)],
        ['HTTP 504', httpError(504)],
        ['HTTP 524', httpError(524)],
        ['a JSON-RPC execution timeout', new RpcError({code: -32000, message: 'execution timeout'})],
    ])('counts %s', (_, err) => {
        expect(client.isTimeoutError(err)).toBe(true)
    })

    it('is not changed by a subclass that files timeouts under another kind', () => {
        class Relabeling extends RpcClient {
            getRetryKind(): string {
                return 'transient'
            }
        }
        let relabeling = new Relabeling({url: 'http://localhost:1', log: null})
        expect(relabeling.isTimeoutError(httpError(504))).toBe(true)
        expect(relabeling.isTimeoutError(httpError(429))).toBe(false)
    })

    it.each([
        ['HTTP 429', httpError(429)],
        ['HTTP 502', httpError(502)],
        ['a dropped connection', new RpcConnectionError('socket hang up')],
    ])('does not count %s', (_, err) => {
        expect(client.isTimeoutError(err)).toBe(false)
    })
})

describe('RpcClient with retryTimeouts: false', () => {
    let server: http.Server
    let url: string
    /** What the server does with each request, in order: a status, `hang`, or `drop`. */
    let plan: (number | 'hang' | 'drop')[]
    let requests: number

    beforeEach(async () => {
        requests = 0
        server = http.createServer((req, res) => {
            let body = ''
            req.on('data', (chunk) => (body += chunk))
            req.on('end', () => {
                requests += 1
                let {id} = JSON.parse(body)
                let step = plan.shift() ?? 200
                if (step == 'hang') return
                if (step == 'drop') return req.socket.destroy()
                if (step == 200) {
                    res.writeHead(200, {'content-type': 'application/json'})
                    res.end(JSON.stringify({jsonrpc: '2.0', id, result: '0x1'}))
                } else {
                    res.writeHead(step, {'content-type': 'text/plain'})
                    res.end('unavailable')
                }
            })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterEach(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    it('rejects a request that timed out at once, without retrying it', async () => {
        plan = ['hang', 'hang', 'hang']
        let client = new RpcClient({
            url,
            log: null,
            requestTimeout: 50,
            retryAttempts: 2,
            retrySchedule: [0],
            retryTimeouts: false,
        })
        await expect(client.call('eth_blockNumber')).rejects.toThrow()
        expect(requests).toBe(1)
        client.close()
    })

    it('rejects a gateway timeout at once', async () => {
        plan = [504, 504, 504]
        let client = new RpcClient({url, log: null, retryAttempts: 2, retrySchedule: [0], retryTimeouts: false})
        await expect(client.call('eth_blockNumber')).rejects.toThrow()
        expect(requests).toBe(1)
        client.close()
    })

    it('still retries a rate limit and a dropped connection', async () => {
        plan = [429, 'drop']
        let client = new RpcClient({url, log: null, retryAttempts: 2, retrySchedule: [0], retryTimeouts: false})
        await expect(client.call('eth_blockNumber')).resolves.toBe('0x1')
        expect(requests).toBe(3)
        client.close()
    })

    it('retries timeouts by default', async () => {
        plan = ['hang', 'hang']
        let client = new RpcClient({url, log: null, requestTimeout: 50, retryAttempts: 2, retrySchedule: [0]})
        await expect(client.call('eth_blockNumber')).resolves.toBe('0x1')
        expect(requests).toBe(3)
        client.close()
    })
})
