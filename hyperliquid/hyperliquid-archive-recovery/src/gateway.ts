import {GatewayStream} from '@subsquid/hyperliquid-gateway-client'
import type {Logger} from '@subsquid/logger'
import {RpcClient} from '@subsquid/rpc-client'


/**
 * One block as the gateway sent it: `raw` is the notification's `result` text, byte for byte
 * (the proxy forwards the gateway's JSON untouched), so it can be stored in upstream layout.
 */
export interface RawBlock {
    number: number
    raw: string
}


export interface RawGatewayOptions {
    /**
     * JSON-RPC over WebSocket endpoint of `hyperliquid-gateway-proxy`
     */
    url: string
    /**
     * e.g. `gateway_blockFillsSubscribe`, `gateway_blockFillsNotification`, `gateway_blockFillsUnsubscribe`
     */
    subscribe: string
    notification: string
    unsubscribe: string
    /**
     * Block number of a parsed `result`
     */
    blockNumber: (result: any) => number
    /**
     * A subscription that delivers nothing for this long is reopened
     */
    silenceTimeoutMs?: number
    /**
     * Consecutive failed subscriptions, without a new block in between, before a stream fails.
     * A failure before a stream's first block fails it at once.
     */
    maxFailures?: number
    retryDelayMs?: number
    /**
     * Blocks buffered for a slow reader before the subscription is reopened after them
     */
    bufferSize?: number
    log?: Logger
}


/**
 * The gateway's blocks with their raw text, for rescues: the shared lossless gateway stream,
 * bounded and with a limited number of retries.
 *
 * Each stream has its own connection, closed when the stream ends, so nothing of a failed
 * rescue (a subscribe call still waiting on an unreachable gateway) outlives it. Only the
 * number and the raw text of a block are kept.
 */
export class RawGateway {
    constructor(private options: RawGatewayOptions) {}

    /**
     * Blocks `from..to` in order, each exactly once. Without `to` the stream follows the head
     * until the reader stops.
     */
    async *stream(from: number, to?: number, signal?: AbortSignal): AsyncIterable<RawBlock[]> {
        let {options} = this
        let client = new RpcClient({
            url: options.url,
            requestTimeout: 30_000,
            retryAttempts: 3,
            log: options.log ?? null
        })
        let gateway = new GatewayStream<number>({
            client,
            subscribe: options.subscribe,
            notification: options.notification,
            unsubscribe: options.unsubscribe,
            parse: result => options.blockNumber(result),
            blockNumber: number => number,
            raw: true,
            subscriptionTimeout: options.silenceTimeoutMs ?? 120_000,
            maxFailures: options.maxFailures ?? 5,
            retryDelay: options.retryDelayMs ?? 5_000,
            blockBufferSize: options.bufferSize ?? 1000,
            log: options.log
        })
        try {
            for await (let batch of gateway.stream(from, to, signal)) {
                yield batch.map(b => ({number: b.number, raw: b.raw!}))
            }
        } finally {
            client.close()
        }
    }
}
