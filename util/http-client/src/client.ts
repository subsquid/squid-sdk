import type {Logger} from '@subsquid/logger'
import {createLogger} from '@subsquid/logger'
import {addErrorContext, ensureError, wait} from '@subsquid/util-internal'
import type {Headers, RequestInit, Response} from 'node-fetch'
import {AgentProvider, defaultAgentProvider} from './agent'
import {HttpBody} from './body'
import {nodeFetch} from './request'


export {HttpBody}


export interface HttpClientOptions {
    agent?: AgentProvider
    baseUrl?: string
    headers?: Record<string, string | number | bigint>
    /**
     * Default request timeout in milliseconds.
     *
     * This timeout is only related to individual http requests.
     * Overall request processing time might be much larger due to retries.
     */
    httpTimeout?: number
    retryAttempts?: number
    retrySchedule?: number[]
    log?: Logger | null
}


export interface RequestOptions {
    query?: Record<string, string | number | bigint>
    headers?: HeadersInit
    retryAttempts?: number
    retrySchedule?: number[]
    httpTimeout?: number
    abort?: AbortSignal
    stream?: boolean
    /**
     * Largest response body, in bytes after decompression, to read. A larger
     * body fails the request with {@link HttpResponseTooLargeError}.
     *
     * Applies to bodies the client reads itself. With `stream: true`, a
     * successful response's body is handed over unread, and the caller that
     * consumes it is responsible for its size.
     */
    maxResponseSize?: number
}


export interface GraphqlRequestOptions extends RequestOptions {
    variables?: Record<string, any>
    url?: string
    method?: 'GET' | 'POST'
    stream?: false
}


export interface FetchRequest extends RequestInit {
    id: number
    url: string
    headers: Headers
    timeout?: number
    signal?: AbortSignal
    stream?: boolean
}


export type FetchResponse = Response


export class HttpClient {
    protected log?: Logger
    protected headers?: Record<string, string | number | bigint>
    private baseUrl?: string
    private agent: AgentProvider
    /**
     * Backoff pauses (in milliseconds) between retries. The final entry repeats for
     * every attempt beyond its length.
     *
     * Readable together with {@link retryAttempts} so that wrappers can work out how
     * long a retry budget actually spans. Exposed for observation only, hence the
     * readonly element type: mutating it would silently change retry behaviour.
     */
    readonly retrySchedule: readonly number[]
    /**
     * Retry budget configured for this client, `0` when none was configured.
     *
     * Readable so that wrappers can defer to a caller's configuration instead of
     * overriding it. Note that the constructor maps an unset option and an explicit
     * `0` onto the same value, so this cannot distinguish the two.
     */
    readonly retryAttempts: number
    private httpTimeout: number
    private requestCounter = 0

    constructor(options: HttpClientOptions = {}) {
        this.log = options.log === null ? undefined : options.log || createLogger('sqd:http-client')
        this.headers = options.headers
        this.setBaseUrl(options.baseUrl)
        this.agent = options.agent || defaultAgentProvider
        // Copied, not aliased: the property is exposed readonly, so the caller must not
        // be able to retune a live client by mutating the array it passed in.
        this.retrySchedule = options.retrySchedule ? [...options.retrySchedule] : [10, 100, 500, 2000, 10000, 20000]
        this.retryAttempts = options.retryAttempts || 0
        this.httpTimeout = options.httpTimeout ?? 20000
    }

    get<T=any>(url: string, options?: RequestOptions): Promise<T> {
        return this.request('GET', url, options).then(res => res.body)
    }

    post<T=any>(url: string, options?: RequestOptions & HttpBody): Promise<T> {
        return this.request('POST', url, options).then(res => res.body)
    }

    async request<T=any>(
        method: string,
        url: string,
        options: RequestOptions & HttpBody = {},
    ): Promise<HttpResponse<T>> {
        let req = await this.prepareRequest(method, url, options)

        this.beforeRequest(req)

        let retryAttempts = options.retryAttempts ?? this.retryAttempts
        let retrySchedule = options.retrySchedule ?? this.retrySchedule
        let retries = 0

        while (true) {
            let res: HttpResponse | Error = await this.performRequestWithTimeout(req).catch(ensureError)
            if (res instanceof Error || !res.ok) {
                if (retryAttempts > retries && this.isRetryableError(res, req)) {
                    let pause = asRetryAfterPause(res)
                    if (pause == null) {
                        pause = retrySchedule.length
                        ? retrySchedule[Math.min(retries, retrySchedule.length - 1)]
                        : 1000
                    }
                    retries += 1
                    this.beforeRetryPause(req, res, pause)
                    await wait(pause, req.signal)
                } else if (res instanceof Error) {
                    throw addErrorContext(res, {httpRequestId: req.id})
                } else {
                    throw new HttpError(res)
                }
            } else {
                return res
            }
        }
    }

    protected beforeRequest(req: FetchRequest): void {
        if (this.log?.isDebug()) {
            this.log.debug({
                httpRequestId: req.id,
                httpRequestUrl: req.url,
                httpRequestMethod: req.method,
                httpRequestHeaders: Array.from(req.headers, maskCredentials),
                httpRequestBody: req.body
            }, 'http request')
        }
    }

    protected beforeRetryPause(req: FetchRequest, reason: Error | HttpResponse, pause: number): void {
        if (this.log?.isWarn()) {
            let info: any = {
                httpRequestId: req.id,
                httpRequestUrl: req.url,
                httpRequestMethod: req.method
            }
            if (reason instanceof Error) {
                info.reason = reason.toString()
            } else {
                info.reason = `got ${reason.status}`
                info.httpResponseUrl = reason.url
                info.httpResponseStatus = reason.status
                info.httpResponseHeaders = Array.from(reason.headers, maskCredentials)
                info.httpResponseBody = reason.body
            }
            this.log.warn(info, `request will be retried in ${pause} ms`)
        }
    }

    protected afterResponseHeaders(req: FetchRequest, url: string, status: number, headers: Headers): void {
        if (this.log?.isDebug()) {
            this.log.debug({
                httpRequestId: req.id,
                httpResponseUrl: url,
                httpResponseStatus: status,
                httpResponseHeaders: Array.from(headers, maskCredentials)
            }, 'http headers')
        }
    }

    protected afterResponse(req: FetchRequest, res: HttpResponse): void {
        if (!res.stream && this.log?.isDebug()) {
            let httpResponseBody: any = res.body
            if (typeof res.body == 'string' || res.body instanceof Uint8Array) {
                if (res.body.length > 1024 * 1024) {
                    httpResponseBody = '...body is too long to be logged'
                }
            }
            this.log.debug({
                httpRequestId: req.id,
                httpResponseBody
            }, 'http body')
        }
    }

    protected async prepareRequest(
        method: string,
        url: string,
        options: RequestOptions & HttpBody
    ): Promise<FetchRequest> {
        await nodeFetch.load()

        let req: FetchRequest = {
            id: this.requestCounter++,
            method,
            headers: new nodeFetch.Headers(options.headers),
            url: this.getAbsUrl(url),
            signal: options.abort,
            compress: true,
            timeout: options.httpTimeout ?? this.httpTimeout,
            stream: options.stream,
            size: options.maxResponseSize ?? 0
        }

        this.handleBasicAuth(req)

        if (options.query) {
            let qs = new URLSearchParams(options.query as any).toString()
            if (req.url.includes('?')) {
                req.url += '&' + qs
            } else {
                req.url += '?' + qs
            }
        }

        req.agent = this.agent.getNativeAgent(req.url)

        if (options.content !== undefined) {
            if (typeof options.content == 'string') {
                req.body = options.content
                if (!req.headers.has('content-type')) {
                    req.headers.set('content-type', 'text/plain')
                }
            } else if (Buffer.isBuffer(options.content)) {
                req.body = options.content
            } else {
                req.body = Buffer.from(options.content.buffer, options.content.byteOffset, options.content.byteLength)
            }
        }

        if (options.json !== undefined) {
            req.body = JSON.stringify(options.json)
            if (!req.headers.has('content-type')) {
                req.headers.set('content-type', 'application/json')
            }
        }

        for (let name in this.headers) {
            if (!req.headers.has(name)) {
                req.headers.set(name, ''+this.headers[name])
            }
        }

        return req
    }

    private handleBasicAuth(req: FetchRequest): void {
        let u = new URL(req.url)
        if (u.username || u.password) {
            req.headers.set('Authorization', `Basic ${btoa(u.username + ':' + u.password)}`)
            u.username = ''
            u.password = ''
            req.url = u.toString()
        }
    }

    private async performRequestWithTimeout(req: FetchRequest): Promise<HttpResponse> {
        if (!req.timeout) return this.performRequest(req)

        let ac = new AbortController()

        function abort() {
            ac.abort()
        }

        req.signal?.addEventListener('abort', abort)

        let timer: any | null = setTimeout(() => {
            timer = null
            abort()
        }, req.timeout)

        let res: HttpResponse | undefined
        try {
            return res = await this.performRequest({...req, signal: ac.signal})
        } catch(err: any) {
            if (timer == null) {
                throw new HttpTimeoutError(req.timeout)
            } else {
                throw err
            }
        } finally {
            if (timer != null) {
                clearTimeout(timer)
            }
            req.signal?.removeEventListener('abort', abort)
        }
    }

    private async performRequest(req: FetchRequest): Promise<HttpResponse> {
        let res = await nodeFetch.request(req.url, req).catch((err) => {
            throw nameEmptyConnectFailure(err)
        })
        this.afterResponseHeaders(req, res.url, res.status, res.headers)
        let httpResponse
        if (req.stream && res.ok) {
           httpResponse = new HttpResponse(req.id, res.url, res.status, res.headers, res.body, res.body != null)
        } else {
            let body
            try {
                body = await this.handleResponseBody(req, res)
            } catch(err: any) {
                if (err instanceof nodeFetch.FetchError && err.type == 'max-size' && req.size) {
                    throw new HttpResponseTooLargeError(req.size)
                }
                throw err
            }
            httpResponse = new HttpResponse(req.id, res.url, res.status, res.headers, body, false)
        }
        this.afterResponse(req, httpResponse)
        return httpResponse
    }

    protected async handleResponseBody(req: FetchRequest, res: FetchResponse): Promise<any> {
        let contentType = (res.headers.get('content-type') || '').split(';')[0]

        if (contentType == 'application/json') {
            return res.json()
        }

        if (contentType.startsWith('text/')) {
            return res.text()
        }

        let arrayBuffer = await res.arrayBuffer()
        if (arrayBuffer.byteLength == 0) return undefined
        return Buffer.from(arrayBuffer)
    }

    isRetryableError(error: HttpResponse | Error, req?: FetchRequest): boolean {
        if (isHttpConnectionError(error)) return true
        if (error instanceof HttpTimeoutError) return true
        if (error instanceof HttpError) {
            error = error.response
        }
        if (error instanceof HttpResponse) {
            switch(error.status) {
                case 408:
                case 429:
                case 502:
                case 503:
                case 504:
                case 521:
                case 522:
                case 523:
                case 524:
                    return true
                default:
                    return error.headers.has('retry-after')
            }
        }
        return false
    }

    private getRequestUrlAndAuth(url: string): {url: string, basic?: string} {
        let u = new URL(this.getAbsUrl(url))
        if (u.username || u.password) {
            let basic = btoa(u.username + ':' + u.password)
            u.username = ''
            u.password = ''
            return {url: u.toString(), basic}
        } else {
            return {url: u.toString()}
        }
    }

    getAbsUrl(url: string): string {
        if (!this.baseUrl) return url
        if (url.includes('://')) return url
        if (url == '/') return this.baseUrl
        if (url[0] == '/') return this.baseUrl + url
        return this.baseUrl + '/' + url
    }

    private setBaseUrl(url?: string): void {
        if (url) {
            let u = new URL(url)
            u.hash = ''
            u.search = ''
            url = u.toString()
            if (url.endsWith('/')) {
                url = url.slice(0, url.length - 1)
            }
            this.baseUrl = url
        } else {
            this.baseUrl = undefined
        }
    }

    async graphqlRequest<T=any>(gql: string, options: GraphqlRequestOptions = {}): Promise<T> {
        let {method = 'POST', url = '/', variables, ...reqOptions} = options
        let req: RequestOptions & {json?: any} = reqOptions
        if (method == 'GET') {
            req.query = {
                ...req.query,
                query: gql,
            }
            if (variables) {
                req.query.variables = JSON.stringify(variables)
            }
        } else {
            req.json = {
                query: gql,
                variables
            }
        }
        let res = await this.request<{data: T, errors?: GraphqlMessage[]}>(method, url, req)
        if (res.body.errors?.length) {
            throw new GraphqlError(res.body.errors)
        } else {
            return res.body.data
        }
    }
}


// Not a field of the response, so that nothing that prints its fields, such as console.table(), shows
// the credentials. A private field would make the type nominal.
const responseHeaders = new WeakMap<HttpResponse, Headers>()


export class HttpResponse<T=any> {
    constructor(
        public readonly requestId: number,
        public readonly url: string,
        public readonly status: number,
        headers: Headers,
        public readonly body: T,
        public readonly stream: boolean
    ) {
        responseHeaders.set(this, headers)
    }

    get headers(): Headers {
        return responseHeaders.get(this)!
    }

    get ok(): boolean {
        return this.status >= 200 && this.status < 300
    }

    assert(): void {
        if (this.ok) return
        throw new HttpError(this)
    }

    toJSON() {
        return {
            status: this.status,
            headers: Array.from(this.headers, maskCredentials),
            body: this.stream ? undefined : this.body,
            url: this.url
        }
    }

    // console.log() and util.inspect() don't call toJSON()
    [Symbol.for('nodejs.util.inspect.custom')]() {
        return {...this, headers: Object.fromEntries(Array.from(this.headers, maskCredentials))}
    }
}


export class HttpError<T=any> extends Error {
    constructor(public readonly response: HttpResponse<T>) {
        super(`Got ${response.status} from ${response.url}`)
    }

    get name(): string {
        return 'HttpError'
    }
}


export class HttpTimeoutError extends Error {
    constructor(public readonly ms: number) {
        super(`request timed out after ${ms} ms`)
    }

    get name(): string {
        return 'HttpTimeoutError'
    }
}


export interface GraphqlMessage {
    message: string
    path?: (string | number)[]
}


export class GraphqlError extends Error {
    constructor(public readonly messages: GraphqlMessage[]) {
        super(`GraphQL error: ${messages[0].message}`)
    }

    get name(): string {
        return 'GraphqlError'
    }
}


/**
 * The response body exceeded {@link RequestOptions.maxResponseSize}. Asking again
 * gets the same body, so this is not a connection error.
 */
export class HttpResponseTooLargeError extends Error {
    constructor(public readonly limit: number) {
        super(`response body exceeds ${limit} bytes`)
    }

    get name(): string {
        return 'HttpResponseTooLargeError'
    }
}


export function isHttpConnectionError(err: unknown): boolean {
    return nodeFetch.isLoaded
        && err instanceof nodeFetch.FetchError
        && err.type == 'system'
        && (
            err.message.startsWith('request to') ||
            err.code == 'ERR_STREAM_PREMATURE_CLOSE' ||
            err.code == 'ECONNRESET'
        )
}


export function asRetryAfterPause(res: HttpResponse | Error): number | undefined {
    if (res instanceof HttpError) {
        res = res.response
    }
    if (res instanceof HttpResponse) {
        let retryAfter = res.headers.get('retry-after')
        if (retryAfter == null) return undefined
        if (/^\d+$/.test(retryAfter)) return parseInt(retryAfter, 10) * 1000
        if (HTTP_DATE_REGEX.test(retryAfter)) return Math.max(0, new Date(retryAfter).getTime() - Date.now())
    }

    return undefined
}

const CREDENTIAL_HEADERS = new Set([
    'authorization',
    'cookie',
    'proxy-authorization',
    'set-cookie',
    'token',
    'x-api-key'
])


function maskCredentials([name, value]: [string, string]): [string, string] {
    return [name, CREDENTIAL_HEADERS.has(name.toLowerCase()) ? '***' : value]
}


const HTTP_DATE_REGEX = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;


/**
 * Fill in the reason of a connection that failed on every address the host resolves to.
 *
 * With `autoSelectFamily` (Node's default since 20), such a failure is an `AggregateError` with an
 * empty message; node-fetch keeps only its code and builds `request to <url> failed, reason: `
 * from that empty message, so the log says nothing about what happened. The code (`ETIMEDOUT`,
 * `ECONNREFUSED`, …) is still on the error: name it in the message.
 */
function nameEmptyConnectFailure(err: unknown): unknown {
    if (
        nodeFetch.isLoaded &&
        err instanceof nodeFetch.FetchError &&
        err.type == 'system' &&
        err.message.endsWith('reason: ')
    ) {
        let code = err.code ?? 'error'
        err.message += `connect ${code} on every address the host resolves to`
    }
    return err
}
