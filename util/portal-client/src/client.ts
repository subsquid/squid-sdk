import {HttpBody, HttpClient, HttpClientOptions, HttpError, HttpResponse, RequestOptions} from '@subsquid/http-client'
import {createLogger, type Logger} from '@subsquid/logger'
import {addErrorContext, last, unexpectedCase, wait, withErrorContext} from '@subsquid/util-internal'
import {fixUnsafeIntegers} from '@subsquid/util-internal-json-fix-unsafe-integers'
import {cast} from '@subsquid/util-internal-validation'
import {SlowdownNotice} from './slowdown-notice'
import {Semaphore, Timer} from './util'
import {getQuery, type AnyQuery, type GetQueryBlock} from './query'

export * from './query'

const {version} = require('../package.json')

const USER_AGENT = `@subsquid/portal-client:${version} (https://sqd.ai)`

/**
 * Retry budget applied to portal requests when the caller configured none.
 *
 * `HttpClient` performs no retries at all by default, which is a poor fit for portal
 * traffic, so portal requests opt into a budget.
 *
 * Sized to keep retrying for roughly five minutes, so that a stream rides out a portal
 * restart or a brief upstream outage instead of failing the processor.
 *
 * Note that the option counts *retries*, not total requests: `n` means one initial
 * request plus up to `n` more. Against `HttpClient`'s default `retrySchedule` —
 * `[10, 100, 500, 2000, 10000, 20000]` ms, whose last entry repeats — the first six
 * retries pause for 32.6 s in total and every further retry adds 20 s, so 20 retries
 * span 5 min 13 s of backoff across 21 requests. Time spent on the requests themselves
 * is on top of that, bounded by `httpTimeout` each. A different `retrySchedule` changes
 * the span; `default_retry_budget_is_about_five_minutes` in the tests guards the pairing.
 *
 * Precedence is per-request `retryAttempts` > the budget configured on the client
 * (through {@link PortalClientOptions.http}, or already set on a supplied `HttpClient`)
 * > this default. With one exception: `HttpClient` stores an unset option and an
 * explicit `0` as the same value, so a client configured with `retryAttempts: 0` cannot
 * be told apart from an unconfigured one and falls back here too. Turning retries off
 * therefore takes a per-request `retryAttempts: 0`.
 */
const DEFAULT_RETRY_ATTEMPTS = 20

export interface PortalClientOptions {
    /**
     * The URL of the portal dataset.
     */
    url: string

    /**
     * Optional custom HTTP client to use.
     *
     * Its `retryAttempts` — whether given as options or already set on a supplied
     * `HttpClient` — becomes the *default* retry budget for portal requests; a
     * per-request `retryAttempts` still overrides it. Leaving it unset falls back to 20
     * retries — one request plus 20 more, roughly five minutes of backoff — since
     * `HttpClient` itself would otherwise perform none. Note that `0` is
     * indistinguishable from unset once `HttpClient` has stored it, so it falls back as
     * well — to turn retries off, pass `retryAttempts: 0` per request.
     */
    http?: HttpClient | HttpClientOptions

    /**
     * Gets a warning while the portal slows the streams of an organization that used up its data
     * allowance: once, then every 10 minutes. `null` turns it off.
     * @default createLogger('sqd:portal-client')
     */
    log?: Logger | null

    /**
     * Minimum number of bytes to return.
     * @deprecated not used
     */
    minBytes?: number

    /**
     * Maximum number of bytes to return.
     * @default 52_428_800 (50MB)
     */
    maxBytes?: number

    /**
     * Maximum time between stream data in milliseconds for return.
     * @default 500
     */
    maxIdleTime?: number

    /**
     * Maximum wait time in milliseconds for return.
     * @default 5_000
     */
    maxWaitTime?: number

    /**
     * Interval for polling the head in milliseconds.
     * @default 0
     */
    headPollInterval?: number

    /**
     * Backoff schedule (in milliseconds) for retrying `getHead` / `getFinalizedHead`
     * when the portal answers with a transient `null` head.
     *
     * A `null` head is a successful `200` whose body is JSON `null`, which the portal
     * returns for a short window while a dataset's (finalized) head is not yet established —
     * e.g. right after a store restart/cold-start. The schedule length bounds the number
     * of retries; once exhausted the call resolves to `undefined`. An empty array disables
     * retrying.
     *
     * @default [100, 500, 1000, 2000]
     */
    headRetrySchedule?: number[]
}

export interface PortalRequestOptions {
    headers?: HeadersInit
    retryAttempts?: number
    retrySchedule?: number[]
    httpTimeout?: number
    bodyTimeout?: number
    abort?: AbortSignal

    /**
     * Per-request override for {@link PortalClientOptions.headRetrySchedule}.
     */
    headRetrySchedule?: number[]
}

export interface PortalStreamOptions {
    request?: Omit<PortalRequestOptions, 'abort'>

    maxBytes?: number
    maxIdleTime?: number
    maxWaitTime?: number

    headPollInterval?: number
}

export interface PortalStreamBaseResponse {
    headNumber?: number
    finalizedHeadNumber?: number
    finalizedHeadHash?: string
}

export interface PortalStreamDataResponse extends PortalStreamBaseResponse {
    type: 'data'
    data: AsyncIterable<Uint8Array> | null
}

export interface PortalStreamNoDataResponse extends PortalStreamBaseResponse {
    type: 'no-data'
}

export interface PortalStreamForkResponse extends PortalStreamBaseResponse {
    type: 'fork'
    previousBlocks: BlockRef[]
}

export type PortalStreamResponse = PortalStreamDataResponse | PortalStreamNoDataResponse | PortalStreamForkResponse

export type PortalStreamData<B> = {
    blocks: B[]
    meta: {
        finalizedHeadNumber?: number
        finalizedHeadHash?: string
        headNumber?: number
        bytes: number
    }
}

export interface PortalStream<B> extends AsyncIterable<PortalStreamData<B>> {}

export type BlockRef = {
    hash: string
    number: number
}

export class PortalClient {
    private url: URL
    private client: HttpClient
    private headPollInterval: number
    private maxBytes: number
    private maxIdleTime: number
    private maxWaitTime: number
    private headRetrySchedule: number[]
    private defaultRetryAttempts: number
    private slowdownNotice: SlowdownNotice

    constructor(options: PortalClientOptions) {
        this.url = new URL(options.url)
        this.client = options.http instanceof HttpClient ? options.http : new HttpClient(options.http)
        // `HttpClient` collapses "unset" and an explicit `0` into `0`, so both fall back
        // to our default. A caller wanting no retries at all passes `retryAttempts: 0`
        // per request, which outranks this.
        this.defaultRetryAttempts = this.client.retryAttempts || DEFAULT_RETRY_ATTEMPTS
        this.headPollInterval = options.headPollInterval ?? 0
        this.maxBytes = options.maxBytes ?? 50 * 1024 * 1024
        this.maxIdleTime = options.maxIdleTime ?? 500
        this.maxWaitTime = options.maxWaitTime ?? 5_000
        this.headRetrySchedule = options.headRetrySchedule ?? [100, 500, 1000, 2000]
        this.slowdownNotice = new SlowdownNotice(
            options.log === null ? undefined : options.log || createLogger('sqd:portal-client')
        )
    }

    private getDatasetUrl(path: string): string {
        let u = new URL(this.url)
        if (this.url.pathname.endsWith('/')) {
            u.pathname += path
        } else {
            u.pathname += '/' + path
        }
        return u.toString()
    }

    async getHead(options?: PortalRequestOptions, finalized?: boolean): Promise<BlockRef | undefined> {
        let url = this.getDatasetUrl(!finalized ? 'head' : 'finalized-head')
        let schedule = options?.headRetrySchedule ?? this.headRetrySchedule

        // The portal signals "no head yet" with a JSON `null` body — a transient
        // response while the (finalized) head is not yet established (e.g. store
        // cold-start). Retry only that case with a short, finite backoff to ride out
        // the window; a real head (or any other body) returns immediately, and
        // transport errors are already retried by the underlying HttpClient. Once the
        // schedule is exhausted we resolve to `undefined`, so persistently head-less
        // datasets don't hang.
        for (let attempt = 0; ; attempt++) {
            options?.abort?.throwIfAborted()
            let res = await this.request('GET', url, options)
            if (res.body !== null || attempt >= schedule.length) return res.body ?? undefined
            await wait(schedule[attempt], options?.abort)
        }
    }

    getFinalizedHead(options?: PortalRequestOptions): Promise<BlockRef | undefined> {
        return this.getHead(options, true)
    }

    /**
     * Waits until the finalized head reaches or exceeds the specified block number.
     * @param blockNumber - The block number to wait for finalization
     * @param options - Request options including abort signal and poll interval
     * @returns The finalized head once it reaches the target block number
     */
    async waitForFinalization(
        blockNumber: number,
        options?: PortalRequestOptions & {pollInterval?: number}
    ): Promise<BlockRef> {
        let {pollInterval = this.headPollInterval || 1000, ...requestOptions} = options ?? {}

        while (true) {
            options?.abort?.throwIfAborted()

            let head = await this.getFinalizedHead(requestOptions)
            if (head && head.number >= blockNumber) {
                return head
            }

            await wait(pollInterval, options?.abort)
        }
    }

    getStream<Q extends AnyQuery>(
        query: Q,
        options?: PortalStreamOptions,
        finalized?: boolean
    ): PortalStream<GetQueryBlock<Q>> {
        let retry: StreamRetryPolicy = {
            attempts: options?.request?.retryAttempts ?? this.defaultRetryAttempts,
            schedule: options?.request?.retrySchedule ?? this.client.retrySchedule,
        }
        return createPortalStream(query, this.getStreamOptions(options), retry, async (q, o) =>
            this.getStreamRequest(!finalized ? 'stream' : 'finalized-stream', q, o)
        )
    }

    getFinalizedStream<Q extends AnyQuery>(query: Q, options?: PortalStreamOptions): PortalStream<GetQueryBlock<Q>> {
        return this.getStream(query, options, true)
    }

    private getStreamOptions(options?: PortalStreamOptions) {
        let {
            headPollInterval = this.headPollInterval,
            maxBytes = this.maxBytes,
            maxIdleTime = this.maxIdleTime,
            maxWaitTime = this.maxWaitTime,
            request = {},
        } = options ?? {}

        return {
            headPollInterval,
            maxBytes,
            maxIdleTime,
            maxWaitTime,
            request,
        }
    }

    private async getStreamRequest(
        path: string,
        query: AnyQuery,
        options?: PortalRequestOptions
    ): Promise<PortalStreamResponse> {
        try {
            let res = await this.request<AsyncIterable<Uint8Array> | undefined>('POST', this.getDatasetUrl(path), {
                ...options,
                json: query,
                stream: true,
            }).catch(
                withErrorContext({
                    query: query,
                })
            )

            this.slowdownNotice.observe(res.headers)
            let headers = getPortalStreamHeaders(res.headers)

            switch (res.status) {
                case 200:
                    return {
                        ...headers,
                        type: 'data',
                        data: res.body ?? null,
                    }
                case 204:
                    return {
                        ...headers,
                        type: 'no-data',
                    }
                default:
                    throw unexpectedCase(res.status)
            }
        } catch (e: any) {
            if (isForkHttpError(e)) {
                return {
                    type: 'fork',
                    previousBlocks: e.response.body.previousBlocks,
                }
            }

            throw addErrorContext(e, {
                query,
            })
        }
    }

    private request<T = any>(method: string, url: string, options: RequestOptions & HttpBody = {}) {
        return this.client.request<T>(method, url, {
            ...options,
            retryAttempts: options.retryAttempts ?? this.defaultRetryAttempts,
            headers: {
                'User-Agent': USER_AGENT,
                ...options?.headers,
            },
        })
    }
}

function isForkHttpError(err: unknown): err is HttpError<{previousBlocks: BlockRef[]}> {
    if (!(err instanceof HttpError)) return false
    if (err.response.status !== 409) return false
    if (!Array.isArray(err.response.body.previousBlocks)) return false
    return true
}

/**
 * Retry budget and backoff applied to response bodies that fail before delivering a block,
 * the same as the HTTP client applies to failed requests.
 */
interface StreamRetryPolicy {
    attempts: number
    schedule: readonly number[]
}

function createPortalStream<Q extends AnyQuery>(
    query: Q,
    options: Required<PortalStreamOptions>,
    retry: StreamRetryPolicy,
    requestStream: (query: Q, options?: PortalRequestOptions) => Promise<PortalStreamResponse>
): PortalStream<GetQueryBlock<Q>> {
    let {headPollInterval, request, ...bufferOptions} = options

    let buffer = new PortalStreamBuffer<GetQueryBlock<Q>>(bufferOptions)

    let [normalizedQuery, schema] = getQuery(query)
    let {fromBlock = 0, toBlock, parentBlockHash} = normalizedQuery
    let parseBlock = getBlockParser(normalizedQuery.type)

    // consecutive response bodies that failed without delivering a block
    let bodyFailures = 0

    const ingest = async () => {
        while (!buffer.signal.aborted) {
            if (toBlock != null && fromBlock > toBlock) break

            let res = await requestStream(
                {
                    ...normalizedQuery,
                    fromBlock,
                    parentBlockHash,
                },
                {
                    ...request,
                    abort: buffer.signal,
                }
            )

            if (res.type === 'fork') {
                throw new ForkException(fromBlock, parentBlockHash!, res.previousBlocks)
            }

            buffer.updateHead(res)

            if (res.type === 'no-data') {
                buffer.flush()
                if (headPollInterval > 0) {
                    await wait(headPollInterval, buffer.signal)
                }
                continue
            }

            if (!res.data) break

            let responseFrom = fromBlock
            try {
                for await (let data of splitLines(res.data)) {
                    buffer.signal.throwIfAborted()

                    let blocks: GetQueryBlock<Q>[] = []
                    let bytes = 0

                    for (let line of data) {
                        let block = cast(schema, parseBlock(line)) as GetQueryBlock<Q>
                        blocks.push(block)
                        bytes += line.length

                        fromBlock = block.header.number + 1
                        parentBlockHash = block.header.hash
                    }

                    await buffer.put(blocks, bytes)
                }

                buffer.flush()
                bodyFailures = 0
            } catch (err) {
                if (buffer.signal.aborted) return
                if (!isStreamAbortedError(err)) {
                    throw err
                }
                if (fromBlock > responseFrom) {
                    // the response made progress before failing, reconnect from where it stopped
                    bodyFailures = 0
                    continue
                }
                if (bodyFailures >= retry.attempts) {
                    throw err
                }
                let pause = retry.schedule.length
                    ? retry.schedule[Math.min(bodyFailures, retry.schedule.length - 1)]
                    : 0
                bodyFailures += 1
                await wait(pause, buffer.signal)
            }
        }

        buffer.flush()
    }

    ingest().then(
        () => buffer.close(),
        (err) => buffer.fail(err)
    )

    return buffer
}

/**
 * TRON blocks carry int64 values (e.g. sender-set transaction timestamps) that the portal serves
 * as JSON numbers above 2^53. Such numbers are turned into strings before parsing, so they keep
 * their exact value instead of being rounded by `JSON.parse`.
 */
function getBlockParser(type: AnyQuery['type']): (line: string) => unknown {
    if (type === 'tron') {
        return (line) => JSON.parse(fixUnsafeIntegers(line))
    }
    return (line) => JSON.parse(line)
}

class PortalStreamBuffer<B> {
    private blocks: B[] = []
    private bytes = 0

    private headNumber?: number
    private finalizedHeadNumber?: number
    private finalizedHeadHash?: string
    private headUpdated = false

    private state: 'open' | 'failed' | 'closed' = 'open'
    private error: unknown

    private waitTimeouted = false
    private putMutex = new Semaphore(false)
    private takeMutex = new Semaphore(true)

    private maxBytes: number
    private idleTimer: Timer
    private waitTimer: Timer
    private abortController = new AbortController()

    get signal() {
        return this.abortController.signal
    }

    constructor(options: {maxWaitTime: number; maxBytes: number; maxIdleTime: number}) {
        this.maxBytes = options.maxBytes
        this.idleTimer = new Timer(options.maxIdleTime, () => this.flush())
        this.waitTimer = new Timer(options.maxWaitTime, () => (this.waitTimeouted = true))
    }

    async take(): Promise<PortalStreamData<B> | undefined> {
        if (this.isTerminated()) {
            return this.collect()
        }

        this.waitTimer.start()
        await this.putMutex.wait()
        this.waitTimer.stop()

        let result = this.collect()

        this.putMutex.unready()
        this.takeMutex.ready()
        this.waitTimeouted = false

        return result
    }

    updateHead(head: {headNumber?: number; finalizedHeadNumber?: number; finalizedHeadHash?: string}) {
        this.headNumber = head.headNumber
        this.headUpdated = true

        if (head.finalizedHeadNumber == null) return

        if (this.finalizedHeadNumber == null || head.finalizedHeadNumber > this.finalizedHeadNumber) {
            this.finalizedHeadNumber = head.finalizedHeadNumber
            this.finalizedHeadHash = head.finalizedHeadHash
        }
    }

    async put(blocks: B[], bytes: number) {
        if (this.isTerminated()) {
            throw new Error('Buffer is closed')
        }

        this.idleTimer.stop()

        this.blocks.push(...blocks)
        this.bytes += bytes

        if (this.waitTimeouted || this.bytes >= this.maxBytes) {
            this.flush()
        }

        if (this.bytes >= this.maxBytes) {
            this.takeMutex.unready()
            await this.takeMutex.wait()
        }

        this.idleTimer.start()
    }

    flush() {
        if (!this.hasData()) return
        this.stopTimers()
        this.putMutex.ready()
    }

    close() {
        if (this.isTerminated()) return
        this.state = 'closed'
        this.stopTimers()
        this.putMutex.ready()
        this.takeMutex.reject(new Error('Buffer closed'))
        this.abortController.abort()
    }

    fail(err: any) {
        if (this.isTerminated()) return
        this.state = 'failed'
        this.error = err
        this.stopTimers()
        this.putMutex.ready()
        this.takeMutex.reject(new Error('Buffer closed'))
        this.abortController.abort()
    }

    [Symbol.asyncIterator](): AsyncIterator<PortalStreamData<B>> {
        return {
            next: async () => {
                let value = await this.take()
                if (value == null) {
                    return {done: true, value: undefined}
                }
                return {done: false, value}
            },
            return: async () => {
                this.close()
                return {done: true, value: undefined}
            },
            throw: async (error?: unknown) => {
                this.fail(error)
                throw error
            },
        }
    }

    private hasData(): boolean {
        return this.blocks.length > 0 || this.headUpdated
    }

    private isTerminated(): boolean {
        return this.state !== 'open'
    }

    private isFailed(): boolean {
        return this.state === 'failed'
    }

    private collect(): PortalStreamData<B> | undefined {
        // A failed stream delivers the blocks it buffered, then its error. Head updates alone are
        // not delivered: a consumer that stops on a batch without blocks would never see the error.
        if (this.isFailed() && this.blocks.length == 0) throw this.error
        if (!this.hasData()) {
            return undefined
        }

        let result: PortalStreamData<B> = {
            blocks: this.blocks,
            meta: {
                bytes: this.bytes,
                headNumber: this.headNumber,
                finalizedHeadNumber: this.finalizedHeadNumber,
                finalizedHeadHash: this.finalizedHeadHash,
            },
        }

        this.blocks = []
        this.bytes = 0
        this.headUpdated = false

        return result
    }

    private stopTimers() {
        this.idleTimer.stop()
        this.waitTimer.stop()
    }
}

async function* splitLines(chunks: AsyncIterable<Uint8Array>) {
    let splitter = new LineSplitter()
    for await (let chunk of chunks) {
        let lines = splitter.push(chunk)
        if (lines) yield lines
    }
    let lastLine = splitter.end()
    if (lastLine) yield [lastLine]
}

class LineSplitter {
    private decoder = new TextDecoder('utf8')
    private line = ''

    push(data: Uint8Array): string[] | undefined {
        let s = this.decoder.decode(data)
        if (!s) return
        let lines = s.split('\n')
        if (lines.length == 1) {
            this.line += lines[0]
        } else {
            let result: string[] = []
            lines[0] = this.line + lines[0]
            this.line = last(lines)
            for (let i = 0; i < lines.length - 1; i++) {
                let line = lines[i]
                if (line) {
                    result.push(line)
                }
            }
            if (result.length > 0) return result
        }
    }

    end(): string | undefined {
        if (this.line) return this.line
    }
}

export class ForkException extends Error {
    constructor(public blockNumber: number, public parentBlockHash: string, public previousBlocks: BlockRef[]) {
        let base = last(previousBlocks)
        super(
            `expected block ${blockNumber} to have parent ${base.number}#${parentBlockHash}, ` +
                `but got ${base.number}#${base.hash} as a parent instead`
        )
    }

    get name(): string {
        return 'ForkException'
    }

    get isSubsquidForkException(): true {
        return true
    }
}

export function isForkException(err: unknown): err is ForkException {
    if (err instanceof ForkException) return true
    if (err instanceof Error && err.name === 'ForkError') return true
    return false
}

function getPortalStreamHeaders(headers: HttpResponse['headers']) {
    let finalizedHeadHash = headers.get('x-sqd-finalized-head-hash')
    let finalizedHeadNumber = headers.get('x-sqd-finalized-head-number')
    let headNumber = headers.get('x-sqd-head-number')

    return {
        headNumber: headNumber ? parseInt(headNumber) : undefined,
        finalizedHeadNumber: finalizedHeadNumber ? parseInt(finalizedHeadNumber) : undefined,
        finalizedHeadHash: finalizedHeadHash ?? undefined,
    }
}

function isStreamAbortedError(err: unknown) {
    if (!(err instanceof Error)) return false
    if (!('code' in err)) return false
    switch (err.code) {
        case 'ABORT_ERR':
        case 'ERR_STREAM_PREMATURE_CLOSE':
        case 'ECONNRESET':
            return true
        default:
            return false
    }
}
