import type {ListeningServer} from '@subsquid/util-internal-http-server'
import type {Range} from '@subsquid/util-internal-range'
import * as http from 'http'
import {afterEach, describe, expect, it} from 'vitest'
import {Ingest, IngestOptions} from './ingest'


type Source = (range: Range, signal?: AbortSignal) => AsyncIterable<object[]>


class TestIngest extends Ingest {
    constructor(private source: Source) {
        super()
    }

    protected hasRpc() {
        return false
    }

    protected options(): IngestOptions {
        return {service: 0, firstBlock: 0}
    }

    protected getBlocks(range: Range, signal?: AbortSignal): AsyncIterable<object[]> {
        return this.source(range, signal)
    }

    start(): Promise<ListeningServer> {
        return (this as any).startService()
    }
}


function post(port: number, body: unknown): http.ClientRequest {
    let req = http.request({port, method: 'POST', path: '/', headers: {'content-type': 'application/json'}})
    req.end(JSON.stringify(body))
    return req
}


function response(req: http.ClientRequest): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
        req.on('response', resolve)
        req.on('error', reject)
    })
}


async function readText(res: http.IncomingMessage): Promise<string> {
    let text = ''
    for await (let chunk of res) text += chunk
    return text
}


/**
 * Resolves on the first line of the response body
 */
function firstLine(res: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        let text = ''
        res.on('data', chunk => {
            text += chunk
            let end = text.indexOf('\n')
            if (end >= 0) resolve(text.slice(0, end))
        })
        res.on('error', reject)
    })
}


function deferred<T = void>() {
    let resolve!: (value: T) => void
    let promise = new Promise<T>(r => resolve = r)
    return {promise, resolve}
}


function until(cond: () => boolean, timeout = 2_000): Promise<void> {
    let start = Date.now()
    return new Promise((resolve, reject) => {
        let check = () => {
            if (cond()) return resolve()
            if (Date.now() - start > timeout) return reject(new Error('condition not met'))
            setTimeout(check, 5)
        }
        check()
    })
}


describe('Ingest service', () => {
    let servers: ListeningServer[] = []

    async function start(source: Source): Promise<number> {
        let server = await new TestIngest(source).start()
        servers.push(server)
        return server.port
    }

    afterEach(async () => {
        await Promise.all(servers.map(s => s.close()))
        servers = []
    })

    it('streams the blocks of the requested range as JSON lines', async () => {
        let ranges: Range[] = []
        let port = await start(async function* (range) {
            ranges.push(range)
            yield [{n: 1}, {n: 2}]
            yield []
            yield [{n: 3}]
        })
        let res = await response(post(port, {from: 1, to: 3}))
        expect(res.statusCode).toBe(200)
        expect(await readText(res)).toBe('{"n":1}\n{"n":2}\n{"n":3}\n')
        expect(ranges).toEqual([{from: 1, to: 3}])
    })

    it('rejects an invalid range', async () => {
        let port = await start(async function* () {})
        let res = await response(post(port, {from: 3, to: 1}))
        expect(res.statusCode).toBe(400)
    })

    it('closes a source that ignores the signal at its next step once the client is gone', async () => {
        let gate = deferred()
        let closed = false
        let port = await start(async function* () {
            try {
                yield [{n: 1}]
                await gate.promise
                yield [{n: 2}]
                yield [{n: 3}]
            } finally {
                closed = true
            }
        })
        let req = post(port, {from: 1})
        expect(await firstLine(await response(req))).toBe('{"n":1}')
        req.destroy()
        await new Promise(r => setTimeout(r, 100))
        expect(closed).toBe(false)
        gate.resolve()
        await until(() => closed)
    })

    it('aborts the signal when the client goes away, so a source waiting on it stops at once', async () => {
        let signals: AbortSignal[] = []
        let closed = false
        let port = await start(async function* (_range, signal) {
            signals.push(signal!)
            try {
                yield [{n: 1}]
                // waits for something that never comes, unless aborted
                await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))
                yield [{n: 2}]
            } finally {
                closed = true
            }
        })
        let req = post(port, {from: 1})
        expect(await firstLine(await response(req))).toBe('{"n":1}')
        expect(signals[0].aborted).toBe(false)
        req.destroy()
        await until(() => closed)
        expect(signals[0].aborted).toBe(true)
    })

    it('does not abort the signal of a request that completed', async () => {
        let signals: AbortSignal[] = []
        let port = await start(async function* (_range, signal) {
            signals.push(signal!)
            yield [{n: 1}]
        })
        let res = await response(post(port, {from: 1, to: 1}))
        expect(await readText(res)).toBe('{"n":1}\n')
        await new Promise(r => setTimeout(r, 50))
        expect(signals[0].aborted).toBe(false)
    })
})
