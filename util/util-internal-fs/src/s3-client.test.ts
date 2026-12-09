import {GetObjectCommand, HeadObjectCommand, S3Client, S3ClientConfig} from '@aws-sdk/client-s3'
import * as http from 'http'
import {AddressInfo} from 'net'
import {afterEach, describe, expect, it} from 'vitest'
import {createS3Client, S3ClientTimeouts} from './s3-client'
import {S3Fs} from './s3'


/**
 * A local S3 endpoint. `respond` gets each request and writes the response, or part of it, or
 * nothing at all.
 */
async function fakeEndpoint(
    respond: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{url: string, close: () => Promise<void>}> {
    let server = http.createServer(respond)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    let port = (server.address() as AddressInfo).port
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(resolve => {
            server.closeAllConnections()
            server.close(() => resolve())
        })
    }
}


function clientConfig(endpoint: string): S3ClientConfig {
    return {
        endpoint,
        region: 'auto',
        forcePathStyle: true,
        credentials: {accessKeyId: 'a', secretAccessKey: 'b'},
        // one attempt, so a test measures a single request
        maxAttempts: 1
    }
}


async function readBody(client: S3Client, key = 'k'): Promise<Buffer> {
    let res = await client.send(new GetObjectCommand({Bucket: 'b', Key: key}))
    let chunks: Buffer[] = []
    for await (let chunk of res.Body as AsyncIterable<Buffer>) chunks.push(chunk)
    return Buffer.concat(chunks)
}


/**
 * Rejects with the time it took, or fails when `promise` resolves
 */
async function timeToReject(promise: Promise<unknown>): Promise<number> {
    let start = Date.now()
    try {
        await promise
    } catch {
        return Date.now() - start
    }
    throw new Error('expected a rejection')
}


const SIZE = 100


function sendHead(res: http.ServerResponse) {
    res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(SIZE)})
}


/**
 * Headers, the first 10 bytes, then silence
 */
function stallMidBody(_req: http.IncomingMessage, res: http.ServerResponse) {
    sendHead(res)
    res.write(Buffer.alloc(10))
}


/**
 * One byte every `interval` ms
 */
function trickle(interval: number) {
    return (_req: http.IncomingMessage, res: http.ServerResponse) => {
        sendHead(res)
        let sent = 0
        let timer = setInterval(() => {
            res.write(Buffer.alloc(1))
            sent += 1
            if (sent == SIZE) {
                clearInterval(timer)
                res.end()
            }
        }, interval)
        res.on('close', () => clearInterval(timer))
    }
}


describe('createS3Client', () => {
    let endpoints: {close: () => Promise<void>}[] = []

    async function endpoint(respond: Parameters<typeof fakeEndpoint>[0]) {
        let e = await fakeEndpoint(respond)
        endpoints.push(e)
        return e.url
    }

    afterEach(async () => {
        await Promise.all(endpoints.map(e => e.close()))
        endpoints = []
    })

    function client(url: string, timeouts: S3ClientTimeouts) {
        return createS3Client(clientConfig(url), timeouts)
    }

    it('fails a GET whose body stalls, within the socket timeout', async () => {
        let url = await endpoint(stallMidBody)
        let elapsed = await timeToReject(readBody(client(url, {socketTimeout: 300})))
        expect(elapsed).toBeGreaterThanOrEqual(250)
        expect(elapsed).toBeLessThan(2_000)
    })

    // The handler's own socketTimeout is armed late for values of 6 s and more, and dropped when
    // the headers arrive (@smithy/node-http-handler 4.x); the bound must not depend on that.
    it('fails a GET whose body stalls after quick headers, with a socket timeout of 6 s or more', async () => {
        let url = await endpoint(stallMidBody)
        let elapsed = await timeToReject(readBody(client(url, {socketTimeout: 6_500})))
        expect(elapsed).toBeGreaterThanOrEqual(6_000)
        expect(elapsed).toBeLessThan(9_000)
    }, 20_000)

    // After headers slower than 3 s, the handler re-arms the socket's timeout to its own
    // socketTimeout minus 3 s (@smithy/node-http-handler 4.x); the bound must stay as configured.
    it('completes a GET with headers after 3 s and body gaps below the socket timeout', async () => {
        let url = await endpoint((_req, res) => {
            let timers = [
                setTimeout(() => {
                    sendHead(res)
                    res.write(Buffer.alloc(10))
                }, 3_200),
                setTimeout(() => res.write(Buffer.alloc(10)), 3_200 + 4_000),
                setTimeout(() => res.end(Buffer.alloc(SIZE - 20)), 3_200 + 8_000)
            ]
            res.on('close', () => timers.forEach(clearTimeout))
        })
        let body = await readBody(client(url, {socketTimeout: 6_500}))
        expect(body.length).toBe(SIZE)
    }, 30_000)

    it('fails a request whose response never starts, within the socket timeout', async () => {
        let url = await endpoint(() => {})
        let c = client(url, {socketTimeout: 300})
        expect(await timeToReject(readBody(c))).toBeLessThan(2_000)
        expect(
            await timeToReject(c.send(new HeadObjectCommand({Bucket: 'b', Key: 'k'})))
        ).toBeLessThan(2_000)
    })

    it('fails a stalled GET on a reused connection', async () => {
        let n = 0
        let url = await endpoint((req, res) => {
            n += 1
            if (n == 1) {
                sendHead(res)
                res.end(Buffer.alloc(SIZE))
            } else {
                stallMidBody(req, res)
            }
        })
        let c = client(url, {socketTimeout: 300})
        expect((await readBody(c)).length).toBe(SIZE)
        expect(await timeToReject(readBody(c))).toBeLessThan(2_000)
    })

    it('completes a slow but steady GET that takes longer than the socket timeout', async () => {
        let url = await endpoint(trickle(10))
        let start = Date.now()
        let body = await readBody(client(url, {socketTimeout: 300}))
        expect(body.length).toBe(SIZE)
        expect(Date.now() - start).toBeGreaterThan(600)
    })

    it('bounds reads through S3Fs', async () => {
        let url = await endpoint(stallMidBody)
        let fs = new S3Fs({root: 'b', client: client(url, {socketTimeout: 300})})
        expect(await timeToReject(fs.readFile('k'))).toBeLessThan(2_000)
    })
})
