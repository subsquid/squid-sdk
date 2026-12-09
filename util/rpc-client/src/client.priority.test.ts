import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {RpcClient} from './client'

/**
 * Calls wait in a queue for a free request slot. The queue serves the lowest `priority` first and,
 * among equal priorities, the calls in the order they were made.
 */
describe('RpcClient queue order', () => {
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
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({jsonrpc: '2.0', id: call.id, result: call.method}))
            })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    it('serves a lower priority value first, then the calls in order', async () => {
        // One request slot: the first call holds it, the rest queue.
        let client = new RpcClient({url, capacity: 1, log: null})
        try {
            let first = client.call('first')
            await until(() => received.length == 1)
            let queued = [
                client.call('a'),
                client.call('b', [], {priority: 1}),
                client.call('c'),
                client.call('urgent', [], {priority: -1}),
            ]
            release()
            await Promise.all([first, ...queued])
            expect(received).toEqual(['first', 'urgent', 'a', 'c', 'b'])
        } finally {
            client.close()
        }
    })
})

async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(cond()).toBe(true)
}
