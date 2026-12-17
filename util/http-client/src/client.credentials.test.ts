import {Logger, LogLevel, setLogLevelCallback, type LogRecord} from '@subsquid/logger'
import {Console} from 'node:console'
import {once} from 'node:events'
import {createServer} from 'node:http'
import type {AddressInfo} from 'node:net'
import {Writable} from 'node:stream'
import {inspect} from 'node:util'
import {describe, expect, it, onTestFinished} from 'vitest'
import {HttpClient, HttpError} from './client'

describe('HttpClient log', () => {
    it('masks the credentials in the headers of requests, responses and retries', async () => {
        setLogLevelCallback(() => LogLevel.DEBUG)
        onTestFinished(() => setLogLevelCallback())

        let received: Record<string, unknown>[] = []
        let server = createServer((req, res) => {
            received.push(req.headers)
            res.writeHead(received.length == 1 ? 503 : 200, {'Set-Cookie': 'session=secret-6', 'x-request-id': 'id-1'})
            res.end()
        }).listen(0, '127.0.0.1')
        onTestFinished(() => void server.close())
        await once(server, 'listening')
        let {port} = server.address() as AddressInfo

        let records: any[] = []
        let client = new HttpClient({
            log: new Logger((rec: LogRecord) => records.push(rec), 'test:http-log'),
            headers: {'x-api-key': 'secret-1', Token: 'secret-2'},
            retryAttempts: 1,
            retrySchedule: [0],
        })
        await client.get(`http://127.0.0.1:${port}`, {
            headers: {
                Authorization: 'Bearer secret-3',
                Cookie: 'session=secret-4',
                'Proxy-Authorization': 'Basic secret-5',
                'x-squid-id': 'my-squid',
            },
        })

        let request = records.find((rec) => rec.msg === 'http request')
        expect(Object.fromEntries(request.httpRequestHeaders)).toMatchObject({
            authorization: '***',
            cookie: '***',
            'proxy-authorization': '***',
            token: '***',
            'x-api-key': '***',
            'x-squid-id': 'my-squid',
        })
        let responses = records.filter((rec) => rec.httpResponseHeaders)
        expect(responses.map((rec) => rec.msg)).toEqual([
            'http headers',
            'request will be retried in 0 ms',
            'http headers',
        ])
        for (let rec of responses) {
            expect(Object.fromEntries(rec.httpResponseHeaders)).toMatchObject({
                'set-cookie': '***',
                'x-request-id': 'id-1',
            })
        }
        expect(JSON.stringify(records)).not.toContain('secret-')
        expect(received[1]).toMatchObject({
            authorization: 'Bearer secret-3',
            cookie: 'session=secret-4',
            token: 'secret-2',
            'x-api-key': 'secret-1',
        })
    })

    it('masks the credentials in an error that the caller logs', async () => {
        let server = createServer((_req, res) => {
            res.writeHead(403, {'Set-Cookie': 'session=secret-1', 'x-request-id': 'id-1'}).end()
        }).listen(0, '127.0.0.1')
        onTestFinished(() => void server.close())
        await once(server, 'listening')
        let {port} = server.address() as AddressInfo

        let error = await new HttpClient({log: null}).get(`http://127.0.0.1:${port}`).catch((err) => err)

        expect(error).toBeInstanceOf(HttpError)
        expect(Object.fromEntries(JSON.parse(JSON.stringify(error)).response.headers)).toMatchObject({
            'set-cookie': '***',
            'x-request-id': 'id-1',
        })
        for (let printed of [inspect(error), inspect(error.response)]) {
            expect(printed).toContain('id-1')
            expect(printed).not.toContain('secret-')
        }
        let table = ''
        let console = new Console(new Writable({write: (chunk, _, done) => void ((table += chunk), done())}))
        console.table(error)
        console.table([error.response], ['status', 'headers'])
        expect(table.match(/403/g)).toHaveLength(2)
        expect(table).not.toContain('secret-')
        expect(error.response.headers.get('set-cookie')).toBe('session=secret-1')
    })
})
