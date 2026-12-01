import {HttpError, HttpResponse, HttpTimeoutError} from '@subsquid/http-client'
import {RetryError, RpcClient, RpcConnectionError, RpcError, RpcProtocolError} from '@subsquid/rpc-client'
import {describe, expect, it} from 'vitest'

import {classifyError, isTimeoutError, isTransientError} from './diagnostics'

// The fallback recognises errors by name and shape (no client dependency), with its own lists.
// These tests keep them in step with the RPC client's: what the client retries, the fallback
// counts as transient, unless it is a timeout, which neither retries in a fallback.

const client = new RpcClient({url: 'http://localhost:1', log: null})

function http(status: number, body: unknown = ''): HttpError {
    return new HttpError(new HttpResponse(1, 'http://localhost', status, new Headers() as any, body, false))
}

const CORPUS: [string, Error][] = [
    ...[400, 401, 403, 404, 408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].map(
        (status) => [`HTTP ${status}`, http(status)] as [string, Error],
    ),
    ['HTTP 500 with a JSON-RPC error', http(500, {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'x'}})],
    ['HTTP 500 with a proxy page', http(500, '<html>Internal Server Error</html>')],
    ['a client-side HTTP timeout', new HttpTimeoutError(30_000)],
    ['a WebSocket request timeout', new RpcConnectionError('Request timed out after 30000 ms')],
    ['a dropped WebSocket', new RpcConnectionError('connection closed')],
    ['a RetryError', new RetryError('no result')],
    ['a JSON-RPC rate limit', new RpcError({code: -32005, message: 'rate limit exceeded'})],
    ['a JSON-RPC execution timeout', new RpcError({code: -32000, message: 'execution timeout'})],
    ['a JSON-RPC request timeout', new RpcError({code: -32000, message: 'request timed out'})],
    ['a JSON-RPC error', new RpcError({code: -32601, message: 'method not found'})],
    ['a protocol error', new RpcProtocolError(-32700, 'bad response')],
    ['an error it cannot place', new Error('missing receipts')],
]

describe('the fallback’s error predicates against the RPC client’s', () => {
    it.each(CORPUS)('agree on timeouts: %s', (_, err) => {
        expect(isTimeoutError(err)).toBe(client.isTimeoutError(err))
    })

    it.each(CORPUS)('agree on what is retried: %s', (_, err) => {
        let retried = client.isConnectionError(err) && !client.isTimeoutError(err)
        expect(isTransientError(err)).toBe(retried)
    })

    it.each(CORPUS)('file a timeout as one in health causes and metrics: %s', (_, err) => {
        expect(classifyError('stream', err).reason === 'timeout').toBe(isTimeoutError(err))
    })

    it('keeps the status of a gateway timeout', () => {
        expect(classifyError('stream', http(504))).toMatchObject({reason: 'timeout', code: 504})
    })

    it('differ only where the fallback knows more: a Portal 529', () => {
        // The Portal answers 529 when overloaded; the RPC client never sees one.
        expect(isTransientError(http(529))).toBe(true)
        expect(client.isConnectionError(http(529))).toBe(false)
    })
})
