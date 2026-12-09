import {HeadObjectCommand, S3Client} from '@aws-sdk/client-s3'
import {S3Fs} from '@subsquid/util-internal-fs'
import * as http from 'http'
import {AddressInfo} from 'net'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {rawS3Client, upstreamS3Client} from './ingest'


/**
 * Both clients bound every network wait: a response that stalls after its headers, or never
 * starts, fails within the socket timeout instead of hanging the request for good.
 */
describe('S3 clients', () => {
    let server: http.Server
    let requests: string[]
    let env: Record<string, string | undefined>

    beforeEach(async () => {
        requests = []
        server = http.createServer((req, res) => {
            requests.push(req.url!)
            if (req.url?.includes('stall-body')) {
                res.writeHead(200, {'content-length': '100'})
                res.write(Buffer.alloc(10))
            }
            // anything else: no response at all
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        let url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        env = {...process.env}
        Object.assign(process.env, {
            AWS_S3_ENDPOINT: url,
            AWS_REGION: 'auto',
            AWS_ACCESS_KEY_ID: 'a',
            AWS_SECRET_ACCESS_KEY: 'b',
            AWS_MAX_ATTEMPTS: '1',
            RAW_S3_ENDPOINT: url,
            RAW_S3_ACCESS_KEY_ID: 'a',
            RAW_S3_SECRET_ACCESS_KEY: 'b'
        })
    })

    afterEach(async () => {
        process.env = env
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    })

    async function timeToReject(promise: Promise<unknown>): Promise<number> {
        let start = Date.now()
        await expect(promise).rejects.toThrow()
        let elapsed = Date.now() - start
        // it is the timeout that ends the request, not some other failure
        expect(elapsed).toBeGreaterThanOrEqual(250)
        return elapsed
    }

    for (let [name, create] of [['upstream', upstreamS3Client], ['raw', rawS3Client]] as const) {
        it(`${name}: a read whose body stalls fails`, async () => {
            let client: S3Client = create({socketTimeout: 300})
            let fs = new S3Fs({root: 'bucket', client})
            expect(await timeToReject(fs.readFile('stall-body'))).toBeLessThan(2_000)
            expect(requests).toEqual(['/bucket/stall-body?x-id=GetObject'])
        })

        it(`${name}: a HEAD that gets no response fails`, async () => {
            let client: S3Client = create({socketTimeout: 300})
            expect(
                await timeToReject(client.send(new HeadObjectCommand({Bucket: 'bucket', Key: 'k'})))
            ).toBeLessThan(2_000)
        })
    }
})
