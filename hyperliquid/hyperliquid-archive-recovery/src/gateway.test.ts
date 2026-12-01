import {afterEach, describe, expect, it} from 'vitest'
import {WebSocketServer, WebSocket} from 'ws'
import {extractResult, GatewayError, GatewayRangeStream, RawBlock} from './gateway'


const SUBSCRIBE = 'gateway_blockFillsSubscribe'
const NOTIFICATION = 'gateway_blockFillsNotification'


function line(n: number) {
    // key order and spacing a re-serialisation would not keep
    return `{"local_time":"t","block_time":"t","block_number":${n},"events":[ ]}`
}


function notification(raw: string) {
    return `{"jsonrpc":"2.0","method":"${NOTIFICATION}","params":{"subscription":"abc","result":${raw}}}`
}


interface FakeGateway {
    url: string
    subscriptions: number[]
    close(): Promise<void>
}


/**
 * `behave(from, socket)` drives one subscription
 */
async function fakeGateway(behave: (from: number, ws: WebSocket, attempt: number) => void): Promise<FakeGateway> {
    let server = new WebSocketServer({port: 0})
    await new Promise(resolve => server.once('listening', resolve))
    let subscriptions: number[] = []
    server.on('connection', ws => {
        ws.on('message', data => {
            let req = JSON.parse(data.toString())
            expect(req.method).toBe(SUBSCRIBE)
            let from = req.params[0]
            subscriptions.push(from)
            ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, result: 'abc'}))
            behave(from, ws, subscriptions.length)
        })
    })
    let port = (server.address() as any).port
    return {
        url: `ws://127.0.0.1:${port}`,
        subscriptions,
        close: () => new Promise(resolve => {
            for (let c of server.clients) c.terminate()
            server.close(() => resolve())
        })
    }
}


function stream(url: string, opts: Partial<ConstructorParameters<typeof GatewayRangeStream>[0]> = {}) {
    return new GatewayRangeStream({
        url,
        subscribe: SUBSCRIBE,
        notification: NOTIFICATION,
        blockNumber: r => r.block_number,
        retryDelayMs: 10,
        ...opts
    })
}


async function collect(it: AsyncIterable<RawBlock[]>): Promise<RawBlock[]> {
    let out: RawBlock[] = []
    for await (let batch of it) out.push(...batch)
    return out
}


let gateways: FakeGateway[] = []
afterEach(async () => {
    await Promise.all(gateways.map(g => g.close()))
    gateways = []
})


async function gateway(behave: Parameters<typeof fakeGateway>[0]) {
    let g = await fakeGateway(behave)
    gateways.push(g)
    return g
}


describe('extractResult', () => {
    it('returns the result text byte for byte', () => {
        expect(extractResult(notification(line(7)))).toBe(line(7))
    })

    it('rejects a message without an object result', () => {
        expect(extractResult('{"jsonrpc":"2.0","id":1,"result":"abc"}')).toBeUndefined()
    })
})


describe('GatewayRangeStream', () => {
    it('returns a bounded range with the raw text of each block', async () => {
        let g = await gateway((from, ws) => {
            for (let n = from; n < from + 100; n++) ws.send(notification(line(n)))
        })
        let blocks = await collect(stream(g.url).stream(10, 19))
        expect(blocks.map(b => b.number)).toEqual(Array.from({length: 10}, (_, i) => 10 + i))
        expect(blocks[0].raw).toBe(line(10))
    })

    it('reopens a closed subscription after the last block and skips the replay', async () => {
        let g = await gateway((from, ws, attempt) => {
            if (attempt === 1) {
                for (let n = from; n < from + 5; n++) ws.send(notification(line(n)))
                ws.close()
            } else {
                // a reopened stream may start earlier than asked
                for (let n = from - 2; n < from + 10; n++) ws.send(notification(line(n)))
            }
        })
        let blocks = await collect(stream(g.url).stream(0, 11))
        expect(blocks.map(b => b.number)).toEqual(Array.from({length: 12}, (_, i) => i))
        expect(g.subscriptions).toEqual([0, 5])
    })

    it('reopens a subscription that goes silent without closing', async () => {
        let g = await gateway((from, ws, attempt) => {
            let count = attempt === 1 ? 3 : 10
            for (let n = from; n < from + count; n++) ws.send(notification(line(n)))
        })
        let blocks = await collect(stream(g.url, {silenceTimeoutMs: 100}).stream(0, 7))
        expect(blocks.map(b => b.number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
        expect(g.subscriptions).toEqual([0, 3])
    })

    it('fails when the gateway skips blocks every time', async () => {
        let g = await gateway((from, ws) => {
            ws.send(notification(line(from + 2)))
        })
        await expect(collect(stream(g.url, {maxFailures: 2}).stream(0, 5))).rejects.toThrow(GatewayError)
        expect(g.subscriptions).toEqual([0, 0])
    })

    it('fails on a notification without a block number', async () => {
        let g = await gateway((from, ws) => {
            ws.send(notification('{"block_time":"t","events":[]}'))
        })
        await expect(collect(stream(g.url, {maxFailures: 1}).stream(0, 5))).rejects.toThrow('without a block number')
    })

    it('fails on a rejected subscription', async () => {
        let server = new WebSocketServer({port: 0})
        await new Promise(resolve => server.once('listening', resolve))
        server.on('connection', ws => ws.on('message', () => {
            ws.send(JSON.stringify({jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'pruned'}}))
        }))
        let url = `ws://127.0.0.1:${(server.address() as any).port}`
        try {
            await expect(collect(stream(url, {maxFailures: 1}).stream(0, 5))).rejects.toThrow('pruned')
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })

    it('loses nothing when the reader is slower than the gateway', async () => {
        let g = await gateway((from, ws) => {
            for (let n = from; n < from + 500; n++) ws.send(notification(line(n)))
        })
        let out: number[] = []
        for await (let batch of stream(g.url, {highWaterMark: 10}).stream(0, 299)) {
            out.push(...batch.map(b => b.number))
            await new Promise(resolve => setTimeout(resolve, 1))
        }
        expect(out).toEqual(Array.from({length: 300}, (_, i) => i))
    })

    it('follows the head without an end block until the reader stops', async () => {
        let g = await gateway((from, ws) => {
            for (let n = from; n < from + 50; n++) ws.send(notification(line(n)))
        })
        let out: number[] = []
        for await (let batch of stream(g.url).stream(100)) {
            out.push(...batch.map(b => b.number))
            if (out.length >= 20) break
        }
        expect(out.slice(0, 20)).toEqual(Array.from({length: 20}, (_, i) => 100 + i))
    })

    it('stops on abort', async () => {
        let g = await gateway(() => {})
        let abort = new AbortController()
        setTimeout(() => abort.abort(new Error('stop')), 50)
        await expect(collect(stream(g.url).stream(0, 5, abort.signal))).rejects.toThrow('stop')
    })
})
