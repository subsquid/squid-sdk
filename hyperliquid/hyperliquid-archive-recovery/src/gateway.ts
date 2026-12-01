import type {Logger} from '@subsquid/logger'
import WebSocket from 'ws'


/**
 * One block as the gateway sent it: `raw` is the notification's `result` text, byte for byte
 * (the proxy forwards the gateway's JSON untouched), so it can be stored in upstream layout.
 */
export interface RawBlock {
    number: number
    raw: string
}


export interface GatewayRangeStreamOptions {
    /**
     * JSON-RPC over WebSocket endpoint of `hyperliquid-gateway-proxy`
     */
    url: string
    /**
     * e.g. `gateway_blockFillsSubscribe`
     */
    subscribe: string
    /**
     * e.g. `gateway_blockFillsNotification`
     */
    notification: string
    /**
     * Block number of a parsed `result`
     */
    blockNumber: (result: any) => number
    /**
     * A subscription that delivers nothing for this long while the reader waits is reopened.
     * A subscription can go silent without closing.
     */
    silenceTimeoutMs?: number
    /**
     * Consecutive attempts without a new block before the stream fails
     */
    maxFailures?: number
    retryDelayMs?: number
    /**
     * Blocks buffered before the socket is paused
     */
    highWaterMark?: number
    log?: Logger
}


export class GatewayError extends Error {
    get name(): string {
        return 'GatewayError'
    }
}


/**
 * Lossless, bounded reader of a gateway block subscription.
 *
 * Unlike the hotblocks client it never drops a block: a slow reader pauses the socket. A
 * subscription that fails or goes silent is reopened after the last block delivered.
 */
export class GatewayRangeStream {
    private silenceTimeoutMs: number
    private maxFailures: number
    private retryDelayMs: number
    private highWaterMark: number

    constructor(private options: GatewayRangeStreamOptions) {
        this.silenceTimeoutMs = options.silenceTimeoutMs ?? 120_000
        this.maxFailures = options.maxFailures ?? 5
        this.retryDelayMs = options.retryDelayMs ?? 5_000
        this.highWaterMark = options.highWaterMark ?? 1000
    }

    /**
     * Blocks `from..to` in order, each exactly once. Without `to` the stream follows the head
     * until the reader stops.
     */
    async *stream(from: number, to?: number, signal?: AbortSignal): AsyncIterable<RawBlock[]> {
        let next = from
        let failures = 0
        while (to == null || next <= to) {
            signal?.throwIfAborted()
            try {
                for await (let batch of this.subscribeOnce(next, to, signal)) {
                    next = batch[batch.length - 1].number + 1
                    failures = 0
                    yield batch
                }
                if (to != null && next > to) return
                throw new GatewayError('subscription ended before the requested range')
            } catch (err: any) {
                if (signal?.aborted) throw err
                failures += 1
                if (failures >= this.maxFailures) throw err
                this.options.log?.warn(
                    {err, next, failures},
                    `gateway subscription failed, reopening from ${next}`
                )
                await sleep(this.retryDelayMs, signal)
            }
        }
    }

    private async *subscribeOnce(from: number, to: number | undefined, signal?: AbortSignal): AsyncIterable<RawBlock[]> {
        let ws = new WebSocket(this.options.url)
        let queue: RawBlock[] = []
        let error: Error | undefined
        let done = false
        let paused = false
        let next = from
        let notify: (() => void) | undefined
        let timer: any

        let wake = () => {
            let cb = notify
            notify = undefined
            cb?.()
        }

        let fail = (err: Error) => {
            if (error == null && !done) error = err
            wake()
        }

        let onAbort = () => fail(signal!.reason ?? new Error('aborted'))
        signal?.addEventListener('abort', onAbort)

        ws.on('open', () => {
            ws.send(JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: this.options.subscribe,
                params: [from]
            }))
        })

        ws.on('message', (data: WebSocket.RawData) => {
            if (done || error) return
            let text = data.toString()
            let msg: any
            try {
                msg = JSON.parse(text)
            } catch (err: any) {
                return fail(new GatewayError(`invalid JSON-RPC message: ${err.message}`))
            }
            if (msg.method !== this.options.notification) {
                if (msg.error != null) {
                    return fail(new GatewayError(`subscription rejected: ${JSON.stringify(msg.error)}`))
                }
                return // subscription id
            }
            let result = msg.params?.result
            let raw = extractResult(text)
            if (result == null || raw == null) {
                return fail(new GatewayError('notification without a result'))
            }
            let number = this.options.blockNumber(result)
            if (!Number.isSafeInteger(number)) {
                return fail(new GatewayError(`notification without a block number: ${JSON.stringify(number)}`))
            }
            if (number < next) return // replayed after a reopen
            if (number > next) {
                return fail(new GatewayError(`gateway skipped blocks ${next}..${number - 1}`))
            }
            queue.push({number, raw})
            next += 1
            if (to != null && number >= to) {
                done = true
            } else if (queue.length >= this.highWaterMark && !paused) {
                paused = true
                ws.pause()
            }
            wake()
        })

        ws.on('error', err => fail(err))
        ws.on('close', () => fail(new GatewayError('connection closed')))

        try {
            while (true) {
                if (queue.length > 0) {
                    let batch = queue
                    queue = []
                    if (paused) {
                        paused = false
                        ws.resume()
                    }
                    yield batch
                    continue
                }
                if (done) return
                if (error) throw error
                await new Promise<void>(resolve => {
                    notify = resolve
                    timer = setTimeout(() => {
                        fail(new GatewayError(`no block for ${this.silenceTimeoutMs} ms`))
                    }, this.silenceTimeoutMs)
                })
                clearTimeout(timer)
            }
        } finally {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            done = true
            ws.removeAllListeners('message')
            ws.on('error', () => {})
            ws.terminate()
        }
    }
}


/**
 * The `result` of a jsonrpsee notification
 * `{"jsonrpc":"2.0","method":...,"params":{"subscription":...,"result":<RAW>}}`, as text.
 */
export function extractResult(text: string): string | undefined {
    let start = text.indexOf('"result":')
    let end = text.lastIndexOf('}')
    end = text.lastIndexOf('}', end - 1)
    if (start < 0 || end <= start) return
    let raw = text.slice(start + '"result":'.length, end).trim()
    if (!raw.startsWith('{') || !raw.endsWith('}')) return
    return raw
}


function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        let timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        let onAbort = () => {
            clearTimeout(timer)
            reject(signal!.reason)
        }
        signal?.addEventListener('abort', onAbort, {once: true})
    })
}
