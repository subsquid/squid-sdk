import {HttpTimeoutError} from '@subsquid/http-client'
import {RetryError, RpcClient, RpcConnectionError} from '@subsquid/rpc-client'
import {describe, expect, it, vi} from 'vitest'

import {redactUrl} from '../redact'
import {classifyError, isTransientError, redactText} from './diagnostics'

describe('redactUrl', () => {
    it('strips the fragment, which can also carry a token', () => {
        expect(redactUrl('https://rpc.example.com/v1#token=secret')).toBe('https://rpc.example.com/v1')
    })

    it('redacts credentials in a ws:// endpoint too', () => {
        expect(redactUrl('wss://user:pass@rpc.example.com/ws?apikey=secret123456')).toBe('wss://rpc.example.com/ws')
    })

    it('strips userinfo and query string', () => {
        expect(redactUrl('https://user:pass@rpc.example.com/v1?apikey=secret123456')).toBe(
            'https://rpc.example.com/v1',
        )
    })

    it('masks SQD key tokens and long opaque path segments', () => {
        expect(redactUrl('https://rpc.example.com/sqd_abc123DEF456')).toBe('https://rpc.example.com/sqd_***')
        expect(redactUrl('https://portal.example.com/datasets/0123456789abcdef0123456789abcdef')).toBe(
            'https://portal.example.com/datasets/***',
        )
    })

    it('returns undefined for an unparseable value rather than leak it', () => {
        expect(redactUrl('not a url')).toBeUndefined()
        expect(redactUrl(undefined)).toBeUndefined()
    })
})

describe('RpcClient endpoint redaction', () => {
    it('exposes a log-safe URL while retaining useful routing context', () => {
        let client = new RpcClient({
            url: 'wss://user:pass@rpc.example.com/v1/0123456789abcdef0123456789abcdef?apikey=secret#token',
            log: null,
        })

        expect(client.url).toBe('wss://rpc.example.com/v1/***')
        expect(client.getMetrics().url).toBe(client.url)
    })

    it('overrides unsafe endpoint context on a supplied logger', () => {
        let child = vi.fn(() => ({}))

        new RpcClient({
            url: 'https://user:pass@rpc.example.com/sqd_secret?apikey=secret',
            log: {child} as any,
        })

        expect(child).toHaveBeenCalledWith({rpcUrl: 'https://rpc.example.com/sqd_***'})
    })
})

describe('redactText', () => {
    it('redacts an embedded https URL, fragment and all', () => {
        expect(redactText('request to https://user:pass@rpc.example.com/v1?apikey=secret#t=x failed')).toBe(
            'request to https://rpc.example.com/v1 failed',
        )
    })

    it('redacts an embedded ws:// / wss:// endpoint (JSON-RPC providers quote these)', () => {
        expect(redactText('socket wss://k3y@node.example.com/rpc dropped')).toBe(
            'socket wss://node.example.com/rpc dropped',
        )
    })
})

describe('classifyError', () => {
    it('classifies an HttpError by status + redacted url', () => {
        let err = Object.assign(new Error('Got 400 from https://portal.example/q?key=secret123456789'), {
            name: 'HttpError',
            response: {status: 400, url: 'https://portal.example/q?key=secret123456789', body: 'bad request'},
        })
        let info = classifyError('capability', err)
        expect(info).toMatchObject({check: 'capability', reason: 'http', code: 400})
        expect(info.endpoint).toBe('https://portal.example/q')
        expect(info.detail).toContain('http 400')
        expect(info.detail).not.toContain('key=secret') // credentials redacted everywhere
    })

    it('classifies a JSON-RPC error (HTTP 200 with error body) with its code, and includes the request', () => {
        let err = Object.assign(new Error('the method debug_traceBlockByNumber does not exist'), {
            name: 'RpcError',
            code: -32601,
            rpcUrl: 'https://rpc.example/sqd_keyTOKEN1234567',
            rpcMethod: 'debug_traceBlockByNumber',
            rpcParams: ['0x1', {tracer: 'callTracer'}],
        })
        let info = classifyError('stream', err)
        expect(info).toMatchObject({check: 'stream', reason: 'rpc', code: -32601})
        expect(info.endpoint).toBe('https://rpc.example/sqd_***')
        expect(info.detail).toContain('debug_traceBlockByNumber') // request method in the log detail
        expect(info.detail).toContain('callTracer')
    })

    it('classifies transport timeouts and connection errors', () => {
        expect(classifyError('liveness', Object.assign(new Error('x'), {name: 'HttpTimeoutError'})).reason).toBe(
            'timeout',
        )
        expect(classifyError('liveness', Object.assign(new Error('x'), {name: 'RpcConnectionError'})).reason).toBe(
            'connection',
        )
    })

    it('falls back to unknown for an unrecognised error, keeping the message in detail', () => {
        let info = classifyError('stream', new Error('something odd'))
        expect(info.reason).toBe('unknown')
        expect(info.code).toBeUndefined()
        expect(info.detail).toContain('something odd')
    })
})

describe('isTransientError', () => {
    const http = (status: number, body: unknown = '') =>
        Object.assign(new Error(`Got ${status}`), {name: 'HttpError', response: {status, body}})

    it.each([
        ['a 500 from a proxy (no JSON-RPC body)', http(500, '<html>Internal Server Error</html>')],
        ['a 500 with an empty body', http(500)],
        ['a RetryError (a validator asked to try again)', new RetryError('no result')],
        [
            'a RetryError whose class was renamed (minified)',
            new (class R extends Error {
                get name(): string {
                    return 'RetryError'
                }
            })('no result'),
        ],
        ['a rate limit', http(429)],
    ])('counts %s, as the RPC client does', (_, err) => {
        expect(isTransientError(err)).toBe(true)
    })

    it.each([
        ['a 500 carrying a JSON-RPC error', http(500, {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'x'}})],
        ['the same, sent as text', http(500, '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"x"}}')],
        ['a 403', http(403)],
        ['a client-side timeout', new HttpTimeoutError(30_000)],
        ['a WebSocket request timeout', new RpcConnectionError('Request timed out after 30000 ms')],
        ['a gateway timeout (504)', http(504)],
    ])('does not count %s', (_, err) => {
        expect(isTransientError(err)).toBe(false)
    })

    it('counts a dropped WebSocket connection', () => {
        expect(isTransientError(new RpcConnectionError('connection closed'))).toBe(true)
    })
})
