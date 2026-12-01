import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {RpcClient} from './client'

/**
 * A rate limit or an overloaded endpoint that says how long to wait (`Retry-After`) is retried after
 * that long, up to the longest step of `retrySchedule`; without the header, the schedule applies.
 */
describe('RpcClient retry pause on Retry-After', () => {
    let server: http.Server
    let url: string
    /** What the server does with each request, in order: `[status, retryAfter?]`, or 200. */
    let plan: ([number, string?] | 200)[]
    let times: number[]

    beforeEach(async () => {
        times = []
        server = http.createServer((req, res) => {
            let body = ''
            req.on('data', (chunk) => (body += chunk))
            req.on('end', () => {
                times.push(Date.now())
                let {id} = JSON.parse(body)
                let step = plan.shift() ?? 200
                if (step == 200) {
                    res.writeHead(200, {'content-type': 'application/json'})
                    res.end(JSON.stringify({jsonrpc: '2.0', id, result: '0x1'}))
                } else {
                    let [status, retryAfter] = step
                    res.writeHead(status, {
                        'content-type': 'text/plain',
                        ...(retryAfter == null ? {} : {'retry-after': retryAfter}),
                    })
                    res.end('slow down')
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

    function client(retrySchedule: number[]) {
        return new RpcClient({url, retryAttempts: 1, retrySchedule, log: null})
    }

    /** The pause between the failed request and its retry. */
    function pause(): number {
        expect(times).toHaveLength(2)
        return times[1] - times[0]
    }

    it.each([429, 503])('waits out the Retry-After of a %i', async (status) => {
        plan = [[status, '1']]
        await expect(client([10, 5000]).call('eth_chainId')).resolves.toBe('0x1')
        expect(pause()).toBeGreaterThanOrEqual(950)
        expect(pause()).toBeLessThan(2000)
    })

    it('caps the wait at the longest step of retrySchedule', async () => {
        plan = [[429, '60']]
        await expect(client([10, 300]).call('eth_chainId')).resolves.toBe('0x1')
        expect(pause()).toBeLessThan(1000)
    })

    it('reads an HTTP-date Retry-After', async () => {
        plan = [[429, new Date(Date.now() + 1500).toUTCString()]]
        await expect(client([10, 5000]).call('eth_chainId')).resolves.toBe('0x1')
        expect(pause()).toBeGreaterThanOrEqual(400)
    })

    it('follows the schedule without the header', async () => {
        plan = [[429]]
        await expect(client([10, 5000]).call('eth_chainId')).resolves.toBe('0x1')
        expect(pause()).toBeLessThan(500)
    })

    it('never shortens a schedule step that is longer than the Retry-After', async () => {
        plan = [[429, '0']]
        await expect(client([700, 5000]).call('eth_chainId')).resolves.toBe('0x1')
        expect(pause()).toBeGreaterThanOrEqual(650)
    })
})
