import * as http from 'node:http'
import type {AddressInfo} from 'node:net'
import {server as WebSocketServer, connection as WsServerConnection} from 'websocket'
import {afterEach, describe, expect, it} from 'vitest'
import {RpcClient} from './client'
import {extractNotificationResult} from './raw'


describe('extractNotificationResult', () => {
    it.each([
        ['an object', '{"a": 1,  "b" :[ 2 ,3 ]}'],
        ['a string', '"x"'],
        ['a number', '-1.5e+3'],
        ['null', 'null'],
        ['an empty object', '{ }'],
        ['an array', '[{"result":1}, "]}"]'],
        ['quotes, escapes and brackets in strings', '{"s":"a\\"}]{[\\\\","t":"\\u0022"}'],
        ['an unsafe integer', '{"n":123456789012345678901234567890}'],
    ])('returns %s byte for byte', (_, result) => {
        let text = `{"jsonrpc":"2.0","method":"m","params":{"subscription":"abc","result":${result}}}`
        expect(extractNotificationResult(text)).toBe(result)
    })

    it('finds the result in any key order and spacing', () => {
        let result = '{ "result" : {"params": 1} }'
        let text = ` {\n "params" : { "result" :${result} ,\t"subscription": 7 } , "method":"m", "jsonrpc":"2.0"}`
        expect(extractNotificationResult(text)).toBe(result)
    })

    it('ignores a "result" outside params', () => {
        let text = '{"result":1,"method":"m","params":{"note":{"result":2},"subscription":"a","result":3}}'
        expect(extractNotificationResult(text)).toBe('3')
    })

    it('reads escaped keys', () => {
        let text = '{"method":"m","p\\u0061rams":{"subscription":"a","res\\u0075lt":{"x":1}}}'
        expect(extractNotificationResult(text)).toBe('{"x":1}')
    })

    it('takes the last of duplicate members, as JSON.parse does', () => {
        let text = '{"method":"m","params":{"result":1,"result":2}}'
        expect(extractNotificationResult(text)).toBe('2')
    })

    it.each([
        ['no params', '{"jsonrpc":"2.0","method":"m"}'],
        ['params without a result', '{"method":"m","params":{"subscription":"a","error":{"code":1}}}'],
        ['params that are not an object', '{"method":"m","params":["result",1]}'],
        ['a frame that is not an object', '[{"method":"m","params":{"result":1}}]'],
    ])('returns nothing for %s', (_, text) => {
        expect(extractNotificationResult(text)).toBeUndefined()
    })
})


interface FakeServer {
    url: string
    send(frame: string): void
    close(): Promise<void>
}


let servers: FakeServer[] = []
let clients: RpcClient[] = []


afterEach(async () => {
    for (let c of clients) c.close()
    clients = []
    await Promise.all(servers.map(s => s.close()))
    servers = []
})


/**
 * Accepts subscriptions (ids "a", "b", ...) and sends whatever frames a test gives it
 */
async function fakeServer(): Promise<FakeServer> {
    let httpServer = http.createServer()
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    let wss = new WebSocketServer({httpServer, autoAcceptConnections: true})
    let con: WsServerConnection | undefined
    let ids = 0
    wss.on('connect', c => {
        con = c
        c.on('message', msg => {
            let req = JSON.parse(msg.type === 'utf8' ? msg.utf8Data : '')
            let result = req.method == 'test_subscribe' ? String.fromCharCode(97 + ids++) : true
            c.sendUTF(JSON.stringify({jsonrpc: '2.0', id: req.id, result}))
        })
    })
    let server: FakeServer = {
        url: `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`,
        send: frame => con!.sendUTF(frame),
        close: () => {
            wss.shutDown()
            return new Promise(resolve => httpServer.close(() => resolve()))
        }
    }
    servers.push(server)
    return server
}


interface Received {
    msg: any
    raw?: string
    args: number
}


function subscribe(client: RpcClient, raw: boolean) {
    let messages: Received[] = []
    let errors: Error[] = []
    let ready = new Promise<void>(resolve => {
        // the subscription is registered once its id is back; one round trip settles it
        client.subscribe({
            method: 'test_subscribe',
            params: [],
            notification: 'test_notification',
            unsubscribe: 'test_unsubscribe',
            raw,
            onMessage: (...args: any[]) => messages.push({msg: args[0], raw: args[1], args: args.length}),
            onError: err => errors.push(err)
        })
        client.call('test_ping').then(() => resolve())
    })
    return {messages, errors, ready}
}


function notification(sub: string, result: string) {
    return `{"jsonrpc":"2.0","method":"test_notification","params":{"subscription":"${sub}","result":${result}}}`
}


async function until(cond: () => boolean) {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(cond()).toBe(true)
}


describe('raw subscription notifications', () => {
    it('hand a raw subscription the result text as received, before the integer fix', async () => {
        let server = await fakeServer()
        let client = new RpcClient({url: server.url, fixUnsafeIntegers: true, log: null})
        clients.push(client)
        let sub = subscribe(client, true)
        await sub.ready
        let result = '{ "n" : 123456789012345678901234567890,"s":"x" }'
        server.send(notification('a', result))
        await until(() => sub.messages.length == 1)
        expect(sub.messages[0].raw).toBe(result)
        expect(sub.messages[0].msg).toEqual({n: '123456789012345678901234567890', s: 'x'})
        expect(sub.errors).toEqual([])
    })

    it('leave other subscriptions as they were', async () => {
        let server = await fakeServer()
        let client = new RpcClient({url: server.url, log: null})
        clients.push(client)
        let sub = subscribe(client, false)
        await sub.ready
        server.send(notification('a', '{"x":1}'))
        await until(() => sub.messages.length == 1)
        expect(sub.messages[0]).toEqual({msg: {x: 1}, raw: undefined, args: 1})
    })

    it('fail a raw subscription on a notification inside a batch frame', async () => {
        let server = await fakeServer()
        let client = new RpcClient({url: server.url, log: null})
        clients.push(client)
        let raw = subscribe(client, true)
        await raw.ready
        let plain = subscribe(client, false)
        await plain.ready
        server.send(`[${notification('a', '{"x":1}')},${notification('b', '{"x":2}')}]`)
        await until(() => raw.errors.length == 1 && plain.messages.length == 1)
        expect(raw.messages).toEqual([])
        expect(raw.errors[0].message).toMatch('batch frame')
        expect(plain.messages[0].msg).toEqual({x: 2})
    })
})
