import {S3Client, S3ClientConfig} from '@aws-sdk/client-s3'
import * as http from 'http'
import * as https from 'https'
import type {Duplex} from 'stream'


export interface S3ClientTimeouts {
    /**
     * Milliseconds to establish a connection. Default 10 s.
     */
    connectionTimeout?: number
    /**
     * Milliseconds a connection may stay silent, waiting for response headers, in the middle of a
     * response body, or idle in the pool. A silent connection is destroyed, so the request or the
     * body stream fails with a retryable error. A slow but steady transfer is never cut off,
     * however long it takes. Default 120 s.
     */
    socketTimeout?: number
}


export const DEFAULT_S3_CONNECTION_TIMEOUT = 10_000
export const DEFAULT_S3_SOCKET_TIMEOUT = 120_000


/**
 * An `S3Client` whose every network wait is bounded, so a lost response becomes a retryable
 * error instead of a request that never settles.
 *
 * The bound on silence lives on the connection itself (see {@link IdleTimeoutHttpsAgent}). The
 * handler's own `socketTimeout` is set too, but in `@smithy/node-http-handler` 4.x it does not
 * cover the response body: for values of 6 s and more the handler arms it 3 s after the request
 * starts and cancels it when the headers arrive, so a body that stalls after quick headers would
 * wait forever. `requestTimeout` stays unset: it bounds the whole request, which would cut off
 * a long streamed read.
 *
 * `requestHandler` is passed as an options object, so the client builds the handler from its
 * own `@smithy/node-http-handler` version.
 */
export function createS3Client(config: S3ClientConfig = {}, timeouts: S3ClientTimeouts = {}): S3Client {
    let connectionTimeout = timeouts.connectionTimeout ?? DEFAULT_S3_CONNECTION_TIMEOUT
    let socketTimeout = timeouts.socketTimeout ?? DEFAULT_S3_SOCKET_TIMEOUT
    return new S3Client({
        ...config,
        requestHandler: {
            connectionTimeout,
            socketTimeout,
            httpAgent: new IdleTimeoutHttpAgent(socketTimeout),
            httpsAgent: new IdleTimeoutHttpsAgent(socketTimeout)
        }
    })
}


// the SDK's own agent settings, which an explicit agent replaces
const AGENT_OPTIONS = {keepAlive: true, maxSockets: 50}


/**
 * Destroys a connection that stays silent for `idleTimeout` ms, in use or pooled. The agent's
 * `timeout` keeps the bound on a pooled connection when it is reused (Node resets a pooled
 * socket's timeout to it).
 */
class IdleTimeoutHttpsAgent extends https.Agent {
    constructor(private idleTimeout: number) {
        super({...AGENT_OPTIONS, timeout: idleTimeout})
    }

    createConnection(...args: Parameters<https.Agent['createConnection']>): Duplex | null | undefined {
        return watchIdle(super.createConnection(...args), this.idleTimeout)
    }
}


/**
 * {@link IdleTimeoutHttpsAgent} for plain http endpoints
 */
class IdleTimeoutHttpAgent extends http.Agent {
    constructor(private idleTimeout: number) {
        super({...AGENT_OPTIONS, timeout: idleTimeout})
    }

    createConnection(...args: Parameters<http.Agent['createConnection']>): Duplex | null | undefined {
        return watchIdle(super.createConnection(...args), this.idleTimeout)
    }
}


function watchIdle<S extends Duplex | null | undefined>(socket: S, idleTimeout: number): S {
    if (socket == null || !('setTimeout' in socket)) return socket
    let s = socket as unknown as Duplex & {setTimeout(ms: number): void}
    s.setTimeout(idleTimeout)
    s.on('timeout', () => {
        let err = new Error(`S3 connection was silent for ${idleTimeout} ms`)
        err.name = 'TimeoutError'
        s.destroy(err)
    })
    return socket
}
