import {afterEach, describe, expect, it} from 'vitest'
import {WebSocket, WebSocketServer} from 'ws'
import {RawBlock, RawGateway} from './gateway'


const SUBSCRIBE = 'gateway_blockFillsSubscribe'
const NOTIFICATION = 'gateway_blockFillsNotification'
const UNSUBSCRIBE = 'gateway_blockFillsUnsubscribe'


function line(n: number) {
    // key order and spacing a re-serialisation would not keep
    return `{"local_time":"t","block_time":"t","block_number":${n},"events":[ ],"big":123456789012345678901}`
}


let cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
    for (let c of cleanup) await c()
    cleanup = []
})


/**
 * A WebSocket JSON-RPC gateway; `behave(from, ws, attempt)` drives each subscription
 */
async function fakeGateway(behave: (from: number, ws: WebSocket, attempt: number) => void) {
    let server = new WebSocketServer({port: 0})
    await new Promise(resolve => server.once('listening', resolve))
    let subscriptions: number[] = []
    let unsubscribed = 0
    let connections = 0
    server.on('connection', ws => {
        connections += 1
        ws.on('close', () => connections -= 1)
    })
    server.on('connection', ws => ws.on('message', data => {
        let req = JSON.parse(data.toString())
        if (req.method === UNSUBSCRIBE) {
            unsubscribed += 1
            ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, result: true}))
            return
        }
        expect(req.method).toBe(SUBSCRIBE)
        let from = req.params[0]
        subscriptions.push(from)
        let id = `s${subscriptions.length}`
        ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, result: id}))
        behave(from, {
            send: (raw: string) => ws.send(
                `{"jsonrpc":"2.0","method":"${NOTIFICATION}", "params":{"result":${raw},"subscription":"${id}"}}`
            ),
            close: () => ws.close()
        } as any, subscriptions.length)
    }))
    cleanup.push(() => new Promise<void>(resolve => {
        for (let c of server.clients) c.terminate()
        server.close(() => resolve())
    }))
    return {
        url: `ws://127.0.0.1:${(server.address() as any).port}`,
        subscriptions,
        unsubscribed: () => unsubscribed,
        connections: () => connections
    }
}


function gateway(url: string) {
    let g = new RawGateway({
        url,
        subscribe: SUBSCRIBE,
        notification: NOTIFICATION,
        unsubscribe: UNSUBSCRIBE,
        blockNumber: r => r.block_number,
        retryDelayMs: 10,
        silenceTimeoutMs: 500
    })
    return g
}


async function collect(it: AsyncIterable<RawBlock[]>): Promise<RawBlock[]> {
    let out: RawBlock[] = []
    for await (let batch of it) out.push(...batch)
    return out
}


describe('RawGateway', () => {
    it('returns a bounded range with the raw text of each block', async () => {
        let g = await fakeGateway((from, ws) => {
            for (let n = from; n < from + 100; n++) ws.send(line(n))
        })
        let blocks = await collect(gateway(g.url).stream(10, 19))
        expect(blocks.map(b => b.number)).toEqual(Array.from({length: 10}, (_, i) => 10 + i))
        expect(blocks.map(b => b.raw)).toEqual(blocks.map(b => line(b.number)))
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(g.unsubscribed()).toBe(1)
    })

    it('reopens a lost connection after the last block', async () => {
        let g = await fakeGateway((from, ws, attempt) => {
            if (attempt === 1) {
                for (let n = from; n < from + 5; n++) ws.send(line(n))
                setTimeout(() => ws.close(), 20)
            } else {
                for (let n = from - 2; n < from + 10; n++) ws.send(line(n))
            }
        })
        let blocks = await collect(gateway(g.url).stream(0, 11))
        expect(blocks.map(b => b.number)).toEqual(Array.from({length: 12}, (_, i) => i))
        expect(g.subscriptions).toEqual([0, 5])
    })

    it('follows the head without an end block until the reader stops', async () => {
        let g = await fakeGateway((from, ws) => {
            for (let n = from; n < from + 50; n++) ws.send(line(n))
        })
        let out: number[] = []
        for await (let batch of gateway(g.url).stream(100)) {
            out.push(...batch.map(b => b.number))
            if (out.length >= 20) break
        }
        expect(out.slice(0, 20)).toEqual(Array.from({length: 20}, (_, i) => 100 + i))
    })

    it('leaves no connection open after a stream ends', async () => {
        let g = await fakeGateway((from, ws) => {
            for (let n = from; n < from + 5; n++) ws.send(line(n))
        })
        expect(await collect(gateway(g.url).stream(0, 4))).toHaveLength(5)
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(g.connections()).toBe(0)
    })

    it('fails when the gateway rejects the subscription', async () => {
        let server = new WebSocketServer({port: 0})
        await new Promise(resolve => server.once('listening', resolve))
        server.on('connection', ws => ws.on('message', data => {
            let req = JSON.parse(data.toString())
            ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, error: {code: -32000, message: 'pruned'}}))
        }))
        cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
        let url = `ws://127.0.0.1:${(server.address() as any).port}`
        await expect(collect(gateway(url).stream(0, 5))).rejects.toThrow('pruned')
    })
})
