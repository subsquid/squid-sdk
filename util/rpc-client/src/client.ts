import {HttpError, HttpTimeoutError, isHttpConnectionError} from '@subsquid/http-client'
import {createLogger, Logger} from '@subsquid/logger'
import {addErrorContext, def, last, removeArrayItem, splitParallelWork, wait} from '@subsquid/util-internal'
import {Heap} from '@subsquid/util-internal-binary-heap'
import assert from 'assert'
import {RetryError, RpcConnectionError, RpcError} from './errors'
import {Connection, HttpHeaders, RpcCall, RpcErrorInfo, RpcNotification, RpcRequest, RpcResponse} from './interfaces'
import {RateMeter} from './rate'
import {redactRpcUrl, redactRpcUrlsInText} from './redact'
import {Subscription, SubscriptionHandle, Subscriptions} from './subscriptions'
import {HttpConnection} from './transport/http'
import {WsConnection} from './transport/ws'


export type NotificationListener = (msg: RpcNotification, text?: string) => void


export interface RpcClientOptions {
    /**
     * RPC endpoint URL (either http(s) or ws(s))
     */
    url: string
    /**
     * Maximum number of ongoing concurrent requests
     *
     * Batch call is counted as a single request.
     */
    capacity?: number
    /**
     * Maximum number of calls per second
     *
     * Batch call items are counted towards the limit.
     */
    rateLimit?: number
    /**
     * Request timeout in `ms`
     */
    requestTimeout?: number
    /**
     * When set, every call (by default) will be retried specified number of times after connection error.
     */
    retryAttempts?: number
    /**
     * Retry pauses in `ms.
     *
     * First value will be used for a first retry pause,
     * second - for a second, etc.
     *
     * For all further retry attempts the last pause value will be used.
     *
     * Default is `[10, 100, 500, 2000, 10000, 20000]`
     */
    retrySchedule?: number[]
    /**
     * Whether a request that timed out is retried like the other connection errors (`true`, the
     * default). With `false` it is rejected at once, whatever `retryAttempts` says: a timeout has
     * already cost the whole request timeout, and each retry could cost as much again. That suits a
     * caller with somewhere else to go, such as a fallback that fails over to the next source.
     * See {@link RpcClient.isTimeoutError} for what counts as one.
     */
    retryTimeouts?: boolean
    /**
     * Maximum number of requests in a single batch call
     */
    maxBatchCallSize?: number
    /**
     * Convert unsafe integers to strings in incoming JSON messages
     */
    fixUnsafeIntegers?: boolean
    /**
     * HTTP headers
     */
    headers?: HttpHeaders
    log?: Logger | null
}

// Add interface for RPC metrics
export interface RpcMetrics {
    url: string
    requestsServed: number
    connectionErrors: number
    notificationsReceived: number
    avg_response_time: number
}


export interface RpcMetrics {
    url: string
    requestsServed: number
    connectionErrors: number
    notificationsReceived: number
    avgResponseTime: number
    /**
     * Retried errors by {@link RpcClient.getRetryKind}
     */
    retriedErrors: Record<string, number>
}


export interface CallOptions<R=any> {
    priority?: number
    retryAttempts?: number
    timeout?: number
    /**
     * Result validator/transformer
     *
     * This option is mainly a way to utilize built-in retry machinery by throwing {@link RetryError}.
     * Otherwise, `client.call(...).then(validateResult)` is a better option.
     */
    validateResult?: ResultValidator<R>
    validateError?: ErrorValidator<R>
    /**
     * Largest response, in bytes, to read. A larger one fails the call with
     * {@link RpcResponseTooLargeError} and is not retried. Enforced over HTTP only:
     * a WebSocket message has already been received whole.
     */
    maxResponseSize?: number
}


type ResultValidator<R=any> = (result: any, req: RpcRequest) => R
type ErrorValidator<R=any> = (info: RpcErrorInfo, req: RpcRequest) => R


interface Req {
    call: RpcRequest | RpcRequest[]
    priority: number
    timeout: number
    retryAttempts: number
    resolve(result: any): void
    reject(error: Error): void
    validateResult?: ResultValidator | undefined
    validateError?: ErrorValidator | undefined
    maxResponseSize?: number
}


export class RpcClient {
    private counter = 0
    private queue = new Heap<Req>(byPriority)
    /**
     * Log- and metric-safe endpoint identifier. The transport keeps using the
     * original URL supplied to the constructor.
     */
    public readonly url: string
    private con: Connection
    private maxBatchCallSize: number
    private requestTimeout: number
    private retrySchedule: number[]
    private retryAttempts: number
    private retryTimeouts: boolean
    private capacity: number
    private maxCapacity: number
    private log?: Logger
    private rate?: RateMeter
    private rateLimit: number = Number.MAX_SAFE_INTEGER
    private schedulingScheduled = false
    private connectionErrorsInRow = 0
    private connectionErrors = 0
    private retriedErrors: Record<string, number> = {}
    private requestsServed = 0
    private notificationsReceived = 0
    private totalResponseTime = 0
    private backoffEpoch = 0
    private backoffTime?: number
    private notificationListeners: NotificationListener[] = []
    private resetListeners: ((reason: Error) => void)[] = []
    private closed = false

    constructor(options: RpcClientOptions) {
        this.url = redactRpcUrl(options.url)
        this.con = this.createConnection(options.url, options.fixUnsafeIntegers || false, options.headers)
        this.maxBatchCallSize = options.maxBatchCallSize ?? Number.MAX_SAFE_INTEGER
        this.capacity = this.maxCapacity = options.capacity || 10
        this.requestTimeout = options.requestTimeout ?? 0
        this.retryAttempts = options.retryAttempts ?? 0
        this.retryTimeouts = options.retryTimeouts ?? true
        this.retrySchedule = options.retrySchedule ?? [10, 100, 500, 2000, 10000, 20000]

        this.log = options.log === null
            ? undefined
            : (options.log || createLogger('sqd:rpc-client')).child({rpcUrl: this.url})

        if (options.rateLimit) {
            assert(options.rateLimit > 0)
            let window = 10
            let slotTime = 100
            if (options.rateLimit < 1) {
                slotTime = Math.ceil(1000 / (options.rateLimit * window))
            }
            this.rate = new RateMeter(window, slotTime)
            this.rateLimit = options.rateLimit
            this.maxBatchCallSize = Math.min(this.maxBatchCallSize, Math.max(1, Math.floor(this.rateLimit / 5)))
        }
    }

    private createConnection(url: string, fixUnsafeIntegers: boolean, headers?: HttpHeaders): Connection {
        let protocol = new URL(url).protocol
        switch(protocol) {
            case 'ws:':
            case 'wss:':
                return new WsConnection({
                    url,
                    headers,
                    onNotificationMessage: (msg, text) => this.onNotification(msg, text),
                    onReset: reason => {
                        if (this.closed) return
                        for (let cb of this.resetListeners) {
                            this.safeCallback(cb, reason)
                        }
                    },
                    fixUnsafeIntegers
                })
            case 'http:':
            case 'https:':
                return new HttpConnection({
                    url,
                    headers,
                    log: this.log,
                    fixUnsafeIntegers
                })
            default:
                throw new TypeError(`unsupported protocol: ${protocol}`)
        }
    }

    getConcurrency(): number {
        return this.maxCapacity
    }

    getMetrics(): RpcMetrics {
        return {
            url: this.url,
            requestsServed: this.requestsServed,
            connectionErrors: this.connectionErrors,
            notificationsReceived: this.notificationsReceived,
            // FIXME: only one of these metrics should remain; decide which to keep
            avg_response_time: this.requestsServed > 0 ? this.totalResponseTime / this.requestsServed : 0,
            avgResponseTime: this.requestsServed > 0 ? this.totalResponseTime / this.requestsServed : 0,
            retriedErrors: {...this.retriedErrors},
        }
    }

    private onNotification(msg: RpcNotification, text?: string): void {
        this.notificationsReceived += 1
        this.log?.debug({rpcMsg: msg}, 'rpc notification')
        for (let cb of this.notificationListeners) {
            try {
                cb(msg, text)
            } catch(err: any) {
                this.log?.error(err, 'callback error')
            }
        }
    }

    private safeCallback<T>(cb: (arg: T) => void, arg: T): void {
        try {
            cb(arg)
        } catch(err: any) {
            this.log?.error(err, 'callback error')
        }
    }

    /**
     * `cb` gets the notification and, over WebSocket, the frame's text as received when the
     * notification came on its own (not in a batch)
     */
    addNotificationListener(cb: NotificationListener): void {
        this.notificationListeners.push(cb)
    }

    removeNotificationListener(cb: NotificationListener): void {
        removeArrayItem(this.notificationListeners, cb)
    }

    addResetListener(cb: (reason: Error) => void): void {
        this.resetListeners.push(cb)
    }

    removeResetListener(cb: (reason: Error) => void): void {
        removeArrayItem(this.resetListeners, cb)
    }

    subscribe<T>(sub: Subscription<T>): SubscriptionHandle {
        return this.subscriptions().add(sub)
    }

    @def
    private subscriptions(): Subscriptions {
        assert(this.supportsNotifications(), 'subscriptions are only supported by websocket connections')
        return new Subscriptions(this)
    }

    supportsNotifications(): boolean {
        return this.con instanceof WsConnection
    }

    call<T=any>(method: string, params?: any[], options?: CallOptions<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            let call: RpcRequest = {
                id: this.counter += 1,
                jsonrpc: '2.0',
                method,
                params
            }

            if (this.log?.isDebug()) {
                this.log.debug({
                    rpcId: call.id,
                    rpcMethod: call.method,
                    rpcParams: call.params
                }, 'rpc call')
            }

            this.enqueue({
                call,
                priority: options?.priority ?? 0,
                timeout: options?.timeout ?? this.requestTimeout,
                retryAttempts: options?.retryAttempts ?? this.retryAttempts,
                resolve,
                reject,
                validateResult: options?.validateResult,
                validateError: options?.validateError,
                maxResponseSize: options?.maxResponseSize,
            })
        })
    }

    batchCall<T=any>(batch: RpcCall[], options?: CallOptions<T>): Promise<T[]> {
        return splitParallelWork(
            this.maxBatchCallSize,
            batch,
            b => this.batchCallInternal(b, options)
        )
    }

    private batchCallInternal(batch: RpcCall[], options?: CallOptions): Promise<any[]> {
        if (batch.length == 0) return Promise.resolve([])
        if (batch.length == 1) return this.call(batch[0].method, batch[0].params, options).then(res => [res])
        return new Promise((resolve, reject) => {
            if (batch.length == 0) return resolve([])

            let calls: RpcRequest[] = batch.map(it => {
                return {
                    ...it,
                    id: this.counter += 1,
                    jsonrpc: '2.0'
                }
            })

            if (this.log?.isDebug()) {
                for (let call of calls) {
                    this.log.debug({
                        rpcId: call.id,
                        rpcMethod: call.method,
                        rpcParams: call.params
                    }, 'rpc call')
                }
            }

            this.enqueue({
                call: calls,
                priority: options?.priority ?? 0,
                timeout: options?.timeout ?? this.requestTimeout,
                retryAttempts: options?.retryAttempts ?? this.retryAttempts,
                resolve,
                reject,
                validateResult: options?.validateResult,
                validateError: options?.validateError,
                maxResponseSize: options?.maxResponseSize
            })
        })
    }

    private enqueue(req: Req): void {
        this.assertNotClosed()
        this.queue.push(req)
        this.schedule()
    }

    private schedule(): void {
        if (this.schedulingScheduled || this.closed) return
        if (this.queue.peek() == null || this.capacity <= 0) return
        this.schedulingScheduled = true
        Promise.resolve().then(() => this.performScheduling())
    }

    private performScheduling(): void {
        this.waitForConnection().then(() => {
            if (this.rate) {
                this.performRateLimitedScheduling(this.rate)
            } else {
                if (this.closed) return
                this.schedulingScheduled = false
                while (this.capacity > 0 && this.queue.peek()) {
                    this.send(this.queue.pop()!)
                }
            }
        }, err => {
            this.close(err)
        })
    }

    private performRateLimitedScheduling(rateMeter: RateMeter): void {
        if (this.closed) return
        this.schedulingScheduled = false

        let now = Date.now()
        let rate = rateMeter.getRate(now)
        let rateCapacity = this.rateLimit - rate

        while (this.capacity > 0 && this.queue.peek()) {
            if (rateCapacity <= 0) {
                this.schedulingScheduled = true
                setTimeout(() => this.performScheduling(), rateMeter.slotTime)
                return
            }
            let req = this.queue.pop()!
            let size = Array.isArray(req.call) ? req.call.length : 1
            rateCapacity -= size
            rateMeter.inc(size, now)
            this.send(req)
        }
    }

    private send(req: Req): void {
        this.capacity -= 1
        let backoffEpoch = this.backoffEpoch
        let promise: Promise<any>
        const startTime = Date.now()
        if (Array.isArray(req.call)) {
            let call = req.call
            this.log?.debug({rpcBatchId: [call[0].id, last(call).id]}, 'rpc send')
            promise = this.con.batchCall(call, req.timeout, {maxResponseSize: req.maxResponseSize}).then(res => {
                let result = new Array(res.length)
                for (let i = 0; i < res.length; i++) {
                    result[i] = this.receiveResult(call[i], res[i], req.validateResult, req.validateError)
                }
                return result
            })
        } else {
            let call = req.call
            this.log?.debug({rpcId: call.id}, 'rpc send')
            promise = this.con.call(call, req.timeout, {maxResponseSize: req.maxResponseSize}).then(res => {
                return this.receiveResult(call, res, req.validateResult, req.validateError)
            })
        }
        promise.then(result => {
            const responseTimeSeconds = (Date.now() - startTime) / 1000
            this.totalResponseTime += responseTimeSeconds
            this.requestsServed += 1
            if (this.backoffEpoch == backoffEpoch) {
                this.connectionErrorsInRow = 0
            }
            req.resolve(result)
        }, err => {
            if (this.closed) return req.reject(err)
            if (this.isConnectionError(err)) {
                if (req.retryAttempts > 0 && !this.isUnretriedTimeout(err)) {
                    req.retryAttempts -= 1
                    this.countRetriedError(err)
                    this.enqueue(req)
                } else {
                    req.reject(err)
                }
                if (this.backoffEpoch == backoffEpoch) {
                    this.backoff(err, req)
                }
            } else {
                req.reject(err)
            }
        }).finally(() => {
            this.capacity += 1
            this.schedule()
        })
    }

    private async waitForConnection(): Promise<void> {
        while (true) {
            if (this.backoffTime != null) {
                let pause = Math.max(this.backoffTime - Date.now(), 0)
                this.backoffTime = undefined
                if (pause > 0) {
                    await wait(pause)
                }
            }
            if (this.closed) return
            try {
                return await this.con.connect()
            } catch(err: any) {
                if (this.closed) return
                if (err instanceof RpcConnectionError) {
                    this.countRetriedError(err)
                    this.backoff(err)
                } else {
                    throw err
                }
            }
        }
    }

    private backoff(reason: Error, req?: Req): void {
        this.backoffEpoch += 1
        this.connectionErrorsInRow += 1
        this.connectionErrors += 1

        let backoffPause = this.retrySchedule[
            Math.min(this.connectionErrorsInRow, this.retrySchedule.length) - 1
        ]
        // A rate limit or an overloaded endpoint that says how long to wait is waited out, up to
        // the longest step of the schedule: retrying it sooner only meets the same answer.
        let retryAfter = retryAfterPause(reason)
        if (retryAfter != null && retryAfter > backoffPause) {
            backoffPause = Math.min(retryAfter, Math.max(...this.retrySchedule))
        }

        this.backoffTime = Date.now() + backoffPause

        if (this.log?.isWarn()) {
            let httpResponseBody = undefined
            if (reason instanceof HttpError &&
                reason.response.body &&
                !reason.response.headers.get('content-type')?.includes('text/html')
            ) {
                httpResponseBody = reason.response.body
            }
            this.log.warn({
                // The transport already scrubs its own errors, but `reason` can
                // originate outside it (e.g. subscription plumbing), so redact
                // here as well — this text quotes third-party error messages.
                reason: redactRpcUrlsInText(reason.toString()),
                httpResponseBody,
                rpcCall: req?.call
            }, 'connection failure')
            this.log.warn(`will pause new requests for ${backoffPause}ms`)
        }
    }

    private receiveResult(
        call: RpcRequest,
        res: RpcResponse,
        validateResult: ResultValidator | undefined,
        validateError: ErrorValidator | undefined
    ): any {
        if (this.log?.isDebug()) {
            this.log.debug({
                rpcId: call.id,
                rpcMethod: call.method,
                rpcParams: call.params,
                rpcResponse: res
            }, 'rpc response')
        }
        try {
            if (res.error) {
                if (validateError) {
                    return validateError(res.error, call)
                } else {
                    throw new RpcError(res.error)
                }
            } else if (validateResult) {
                return validateResult(res.result, call)
            } else {
                return res.result
            }
        } catch(err: any) {
            throw addErrorContext(err, {
                rpcUrl: this.url,
                rpcId: call.id,
                rpcMethod: call.method,
                rpcParams: call.params,
                rpcResponse: res
            })
        }
    }

    isConnectionError(err: Error): boolean {
        if (err instanceof RetryError) return true
        if (isRateLimitError(err)) return true
        if (isExecutionTimeoutError(err)) return true
        if (isRequestTimedOutError(err)) return true
        if (err instanceof RpcConnectionError) return true
        if (isHttpConnectionError(err)) return true
        if (err instanceof HttpTimeoutError) return true
        if (err instanceof HttpError) {
            switch(err.response.status) {
                case 408:
                case 429:
                case 502:
                case 503:
                case 504:
                // Cloudflare: the edge is up, the origin behind it failed or timed out
                case 520:
                case 521:
                case 522:
                case 523:
                case 524:
                    return true
                // Bitcoin Core and others answer ordinary JSON-RPC errors with a 500.
                // Any other body comes from a proxy in front of the node failing.
                case 500:
                    return !isJsonRpcResponseBody(err.response.body)
                default:
                    return false
            }
        }
        return false
    }

    /**
     * Whether a connection-class error is a timeout: the request timed out on the client (HTTP or
     * WebSocket), or the node or a gateway in front of it reported one (HTTP 408, 504, 524, or a
     * JSON-RPC "execution timeout" / "request timed out"). Not retried with `retryTimeouts: false`.
     *
     * Judged on its own, not through {@link getRetryKind}: a subclass may file a timeout under
     * another kind for its metrics. A subclass that knows more timeouts (ones a proxy reports in its
     * own terms, say) extends this.
     */
    isTimeoutError(err: Error): boolean {
        if (err instanceof RpcConnectionError && /timed out/i.test(err.message)) return true
        return baseRetryKind(err) == 'timeout'
    }

    /**
     * Whether `err` is a timeout this client does not retry (`retryTimeouts: false`). A layer that
     * retries on top of the client (by splitting a failed batch, say) should leave it alone too, or
     * it would spend the request timeout again on each attempt.
     */
    isUnretriedTimeout(err: Error): boolean {
        return !this.retryTimeouts && this.isTimeoutError(err)
    }

    /**
     * Coarse class of an error {@link isConnectionError} accepted, for metrics.
     */
    getRetryKind(err: Error): string {
        return baseRetryKind(err)
    }

    /**
     * Count a retry made on top of this client - by code that catches an error the client did not
     * retry itself and calls again - so that `retriedErrors` in {@link getMetrics} covers it too.
     * `kind` is the label it is counted under, as returned by {@link getRetryKind} for the client's
     * own retries.
     */
    recordRetriedError(kind: string): void {
        this.retriedErrors[kind] = (this.retriedErrors[kind] ?? 0) + 1
    }

    private countRetriedError(err: Error): void {
        this.recordRetriedError(this.getRetryKind(err))
    }

    reset(reason?: RpcConnectionError): void {
        if (this.closed) return
        if (this.con instanceof WsConnection) {
            this.con.close(reason || new RpcConnectionError('client was reset'))
        }
    }

    close(err?: Error) {
        if (this.closed) return
        this.closed = true
        this.con.close(err)
        while (this.queue.peek()) { // drain queue
            let req = this.queue.pop()!
            req.reject(err || new Error('RpcClient was closed'))
        }
    }

    private assertNotClosed(): void {
        if (this.closed) {
            throw new Error('RpcClient was closed')
        }
    }
}


function byPriority(a: Req, b: Req): number {
    let p = a.priority - b.priority
    if (p != 0) return p
    return getCallPriority(a) - getCallPriority(b)
}


function getCallPriority(req: Req): number {
    if (Array.isArray(req.call)) {
        return req.call[0].id
    } else {
        return req.call.id
    }
}



/** The kind {@link RpcClient.getRetryKind} reports for `err`, before any subclass refines it. */
function baseRetryKind(err: Error): string {
    if (err instanceof HttpError) {
        switch(err.response.status) {
            case 429:
                return 'rate_limit'
            case 408:
            case 504:
            case 524:
                return 'timeout'
            default:
                return 'http'
        }
    }
    if (isRateLimitError(err)) return 'rate_limit'
    if (err instanceof HttpTimeoutError) return 'timeout'
    if (isExecutionTimeoutError(err) || isRequestTimedOutError(err)) return 'timeout'
    if (err instanceof RpcConnectionError || isHttpConnectionError(err)) return 'connection'
    if (err instanceof RetryError) return 'retry'
    return 'other'
}

function isRateLimitError(err: unknown): boolean {
    return err instanceof RpcError && /rate limit/i.test(err.message)
}


function isExecutionTimeoutError(err: unknown): boolean {
    return err instanceof RpcError && /execution timeout/i.test(err.message)
}


function isRequestTimedOutError(err: unknown): boolean {
    return err instanceof RpcError && /request.*timed out/i.test(err.message)
}


function isJsonRpcResponseBody(body: unknown): boolean {
    let json = parseJson(body)
    let responses = Array.isArray(json) ? json : [json]
    return responses.some(isJsonRpcResponse)
}


// JSON-RPC 1.0 responses, Bitcoin Core's among them, have no `jsonrpc` member,
// only `id`. A bare `error` object, with neither, comes from a proxy.
function isJsonRpcResponse(value: unknown): boolean {
    if (value == null || typeof value != 'object') return false

    let hasEnvelope = 'jsonrpc' in value || 'id' in value
    let hasOutcome = 'result' in value || 'error' in value
    return hasEnvelope && hasOutcome
}


// JSON sent under a non-JSON content type arrives as text or bytes.
function parseJson(body: unknown): unknown {
    if (typeof body != 'string' && !Buffer.isBuffer(body)) return body
    try {
        return JSON.parse(body.toString())
    } catch {
        return undefined
    }
}



/**
 * The pause (ms) a 429 or 503 response asks for in its `Retry-After` header (seconds, or an
 * HTTP date), or `undefined` when there is none.
 */
function retryAfterPause(reason: Error): number | undefined {
    if (!(reason instanceof HttpError)) return undefined
    let res = reason.response
    if (res.status != 429 && res.status != 503) return undefined
    let header = res.headers.get('retry-after')
    if (header == null) return undefined
    header = header.trim()
    if (/^\d+$/.test(header)) return parseInt(header, 10) * 1000
    let at = Date.parse(header)
    return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}
