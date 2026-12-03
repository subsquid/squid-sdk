import {createLogger, Logger} from '@subsquid/logger'
import type {RpcClient, SubscriptionHandle} from '@subsquid/rpc-client'
import assert from 'assert'


export interface GatewayBlock<T> {
    number: number
    value: T
    /**
     * The notification's `result` exactly as received; with the `raw` option only
     */
    raw?: string
}


/**
 * Why a subscription was reopened:
 *
 * - `overflow`: the reader fell `blockBufferSize` blocks behind;
 * - `silence`: no notification for `subscriptionTimeout`;
 * - `stale`: blocks stayed older than the staleness threshold without catching up;
 * - `error`: the subscription failed, ended, or sent an invalid, skipped or out-of-order block.
 */
export type ResubscribeReason = 'overflow' | 'silence' | 'stale' | 'error'


export interface GatewayStreamOptions<T> {
    /**
     * WebSocket client of `hyperliquid-gateway-proxy`
     */
    client: RpcClient
    /**
     * e.g. `gateway_blockFillsSubscribe`, `gateway_blockFillsNotification`, `gateway_blockFillsUnsubscribe`
     */
    subscribe: string
    notification: string
    unsubscribe: string
    /**
     * Validates a notification `result` and returns the block; throws on an invalid one
     */
    parse: (result: unknown) => T
    /**
     * The block's own number (fills: `block_number`, replica: `height`)
     */
    blockNumber: (block: T) => number
    /**
     * Blocks buffered for a slow reader before the subscription is closed. It is reopened after
     * the last buffered block once the reader takes them; nothing is dropped. Default: 1000.
     */
    blockBufferSize?: number
    /**
     * A subscription that delivers no new block for this long is reopened; replays of blocks
     * already delivered do not count. Default: 10 s.
     */
    subscriptionTimeout?: number
    /**
     * Reopen a subscription whose blocks stay older than `threshold` ms for `timeout` ms without
     * catching up. Off by default.
     */
    staleness?: {
        threshold: number
        timeout: number
        blockTime: (block: T) => number
    }
    /**
     * Consecutive failed subscriptions, without a new block in between, before the stream fails.
     * A failure before the stream's first block always fails it. Default: no limit.
     */
    maxFailures?: number
    /**
     * Pause before reopening a failed subscription. Default: 2 s.
     */
    retryDelay?: number
    /**
     * Also deliver each block's `result` as the exact text received (`GatewayBlock.raw`)
     */
    raw?: boolean
    onResubscribe?: (reason: ResubscribeReason) => void
    log?: Logger
}


export class GatewayError extends Error {
    constructor(message: string, readonly reason: ResubscribeReason = 'error') {
        super(message)
    }

    get name(): string {
        return 'GatewaySubscriptionError'
    }
}


/**
 * Reader of a `hyperliquid-gateway-proxy` block subscription.
 *
 * Delivers every block exactly once and in order: blocks are numbered by their own number, a
 * replay after a reopen is skipped, and a skipped block is an error, never filled in. A slow
 * reader costs a resubscribe, not lost blocks.
 */
export class GatewayStream<T> {
    private blockBufferSize: number
    private subscriptionTimeout: number
    private maxFailures: number
    private retryDelay: number
    private log: Logger

    constructor(private options: GatewayStreamOptions<T>) {
        this.blockBufferSize = options.blockBufferSize ?? 1000
        assert(this.blockBufferSize > 0)
        this.subscriptionTimeout = options.subscriptionTimeout ?? 10_000
        assert(this.subscriptionTimeout > 0)
        this.maxFailures = options.maxFailures ?? Infinity
        assert(this.maxFailures > 0)
        this.retryDelay = options.retryDelay ?? 2000
        if (options.staleness) {
            assert(options.staleness.threshold > 0)
            assert(options.staleness.timeout > 0)
        }
        this.log = options.log ?? createLogger('sqd:hyperliquid-gateway-client')
    }

    /**
     * Blocks `from..to` in order, each exactly once. Without `from` the stream starts wherever
     * the gateway starts (its head); without `to` it goes on until the reader stops.
     */
    async *stream(from?: number, to?: number, signal?: AbortSignal): AsyncIterable<GatewayBlock<T>[]> {
        if (from != null && to != null && from > to) return
        let {client, parse, blockNumber, staleness, onResubscribe} = this.options
        let log = this.log

        let buffer: GatewayBlock<T>[] = []
        // the block expected next; unknown until the first one when following the head
        let next = from
        let received = false
        let failures = 0
        let failure: GatewayError | Error | undefined
        let overflow = false
        let done = false
        let current: {close(): void} | undefined
        let wake: (() => void) | undefined

        let notify = () => {
            let cb = wake
            wake = undefined
            cb?.()
        }

        let closeCurrent = () => {
            current?.close()
            current = undefined
        }

        let fail = (err: Error) => {
            if (failure == null && !done) failure = err
            closeCurrent()
            notify()
        }

        let open = () => {
            // an onResubscribe hook may have aborted
            signal?.throwIfAborted()
            let closed = false
            let handle: SubscriptionHandle | undefined
            let silence = new Timer(this.subscriptionTimeout, () => fail(new GatewayError(
                `no blocks were received during the last ${this.subscriptionTimeout} ms`,
                'silence'
            )))
            let bestAge = Infinity
            let stale = staleness && new Timer(staleness.timeout, () => fail(new GatewayError(
                `stream is stale: block age stayed above ${staleness!.threshold} ms ` +
                `for ${staleness!.timeout} ms without progress`,
                'stale'
            )))

            let sub = {
                close() {
                    if (closed) return
                    closed = true
                    silence.stop()
                    stale?.stop()
                    handle?.close()
                }
            }
            current = sub
            silence.start()

            let onMessage = (result: unknown, raw?: string) => {
                if (closed) return

                if (result == null) {
                    return fail(new GatewayError('unexpected end of subscription'))
                }
                if (this.options.raw && raw == null) {
                    return fail(new GatewayError('notification without its raw text'))
                }

                let value: T
                let number: number
                try {
                    value = parse(result)
                    number = blockNumber(value)
                } catch(err: any) {
                    return fail(new GatewayError(`received invalid block notification: ${err.message}`))
                }
                if (!Number.isSafeInteger(number)) {
                    return fail(new GatewayError(
                        `received invalid block notification: block number ${JSON.stringify(number)}`
                    ))
                }

                // Every notification counts, replays included: a subscription stuck replaying an old block
                // is stale. Reset only on a new low: a reopened subscription replays its backlog,
                // and that catch-up must not read as the stall it is curing.
                if (staleness) {
                    let blockAge = Date.now() - staleness.blockTime(value)
                    if (Number.isFinite(blockAge)) {
                        if (blockAge <= staleness.threshold) {
                            bestAge = Infinity
                            stale!.stop()
                        } else if (blockAge < bestAge) {
                            bestAge = blockAge
                            stale!.reset()
                        } else {
                            stale!.start()
                        }
                    }
                }

                // replayed after a reopen; only progress counts against silence
                if (next != null && number < next) return
                silence.reset()
                if (next != null && number > next) {
                    return fail(new GatewayError(`gateway skipped blocks ${next}..${number - 1}`))
                }

                if (log.isDebug()) {
                    log.debug({blockNumber: number}, 'received')
                }

                if (to != null && number > to) {
                    // following the head, which is already past the end
                    done = true
                    closeCurrent()
                    notify()
                    return
                }

                buffer.push(this.options.raw ? {number, value, raw} : {number, value})
                next = number + 1
                received = true
                failures = 0

                if (to != null && number >= to) {
                    done = true
                    closeCurrent()
                } else if (buffer.length >= this.blockBufferSize) {
                    overflow = true
                    closeCurrent()
                }
                notify()
            }

            handle = client.subscribe({
                method: this.options.subscribe,
                params: next == null ? [] : [next],
                notification: this.options.notification,
                unsubscribe: this.options.unsubscribe,
                raw: this.options.raw,
                onMessage,
                onError: err => {
                    if (closed) return
                    fail(err)
                }
            })
        }

        // the reader may be busy with a batch: stop receiving now, it fails on its next pull
        let onAbort = () => {
            closeCurrent()
            notify()
        }
        signal?.throwIfAborted()
        signal?.addEventListener('abort', onAbort)

        try {
            open()
            while (true) {
                signal?.throwIfAborted()

                if (buffer.length > 0) {
                    let batch = buffer
                    buffer = []
                    if (overflow) {
                        overflow = false
                        log.warn(
                            {next, blockBufferSize: this.blockBufferSize},
                            `reader fell ${this.blockBufferSize} blocks behind, resubscribing from ${next}`
                        )
                        onResubscribe?.('overflow')
                        open()
                    }
                    yield batch
                    continue
                }

                if (done) return

                if (failure) {
                    let err = failure
                    failure = undefined
                    failures += 1
                    if (!received || failures >= this.maxFailures) throw err
                    log.error({err, next, failures}, `gateway subscription failed, reopening from ${next}`)
                    onResubscribe?.(err instanceof GatewayError ? err.reason : 'error')
                    await sleep(this.retryDelay, signal)
                    open()
                    continue
                }

                await new Promise<void>(resolve => wake = resolve)
            }
        } finally {
            signal?.removeEventListener('abort', onAbort)
            done = true
            closeCurrent()
        }
    }
}


class Timer {
    private timeout?: any

    constructor(private ms: number, private cb: () => void) {}

    start(): void {
        if (this.timeout != null) return
        this.timeout = setTimeout(() => {
            this.timeout = undefined
            this.cb()
        }, this.ms)
    }

    stop(): void {
        if (this.timeout == null) return
        clearTimeout(this.timeout)
        this.timeout = undefined
    }

    reset(): void {
        this.stop()
        this.start()
    }
}


function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason)
        let onAbort = () => {
            clearTimeout(timer)
            reject(signal!.reason)
        }
        let timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        signal?.addEventListener('abort', onAbort, {once: true})
    })
}
