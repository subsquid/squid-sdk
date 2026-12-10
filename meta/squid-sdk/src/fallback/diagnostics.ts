/**
 * Turning whatever a source throws into something usable by both logs and metrics. We rely on
 * sources *throwing* to detect incapability/unreachability, so the supervisor never knows the error
 * type up front — this normalizer duck-types the conventional fields the SDK already stamps on its
 * errors (`@subsquid/util-internal`'s `addErrorContext` puts `rpcUrl`/`rpcMethod`/`rpcParams` on a
 * thrown `RpcError`; `HttpError` carries `.response.{status,url,body}`; transport errors carry a
 * `name`) rather than importing every error class. The result splits cleanly:
 *
 *  - `reason` + `code` + `check` are bounded enums/numbers → safe as Prometheus labels.
 *  - `detail` (and the embedded, possibly large request) is for logs only — never a metric label.
 */

import {redactUrl} from '../redact'
import type {PaceShortfall} from './pace'

/** Which health check tripped — the leading "<…> failed" in the message. */
export type FailedCheck = 'stream' | 'liveness' | 'capability'

/**
 * Coarse, bounded failure category. Kept small so it is safe as a metric label. A source failed
 * over for supplying blocks too slowly carries the {@link PaceShortfall} that showed it.
 */
export type FailureReason =
    | 'http'
    | 'rpc'
    | 'timeout'
    | 'connection'
    | 'stale'
    | 'lag'
    | PaceShortfall
    | 'fork'
    | 'unknown'

export interface SourceErrorInfo {
    /** Which check failed. */
    check: FailedCheck
    /** Bounded error category — metric label. */
    reason: FailureReason
    /** HTTP status or JSON-RPC error code, when known — metric label. */
    code?: number
    /** Endpoint URL with credentials redacted — logs only, never a metric label. */
    endpoint?: string
    /** Full human-readable cause, incl. the request when available — logs only. */
    detail: string
}

/**
 * Redact every URL embedded in free text — error messages routinely quote the failing URL. Matches
 * both HTTP(S) and WebSocket (`ws://` / `wss://`) endpoints, since JSON-RPC providers quote either.
 */
export function redactText(s: string): string {
    return s.replace(/(?:https?|wss?):\/\/[^\s)'"]+/g, (m) => redactUrl(m) ?? '***')
}

function pickEndpoint(e: any): string | undefined {
    return redactUrl(e?.rpcUrl ?? e?.response?.url ?? e?.url)
}

function requestText(e: any): string | undefined {
    // RpcError is stamped with the offending call by `addErrorContext` (rpc-client).
    if (e?.rpcMethod) {
        let params = e.rpcParams === undefined ? '' : ` ${safeJson(e.rpcParams)}`
        return `${e.rpcMethod}${params}`
    }
    // HttpError carries only the server's *response* body, which still localizes the failure.
    let body = e?.response?.body
    if (body != null) return `response body: ${typeof body === 'string' ? body : safeJson(body)}`
    return undefined
}

function safeJson(v: unknown): string {
    try {
        let s = JSON.stringify(v)
        return s.length > 1000 ? s.slice(0, 1000) + '…' : s
    } catch {
        return String(v)
    }
}

/**
 * Classify an arbitrary thrown value into a {@link SourceErrorInfo}. `check` is supplied by the call
 * site (the error itself doesn't know which probe ran it).
 */
export function classifyError(check: FailedCheck, err: unknown): SourceErrorInfo {
    let e = err as any
    let endpoint = pickEndpoint(e)
    let request = requestText(e)
    let message = typeof e?.message === 'string' ? e.message : String(e)

    let reason: FailureReason = 'unknown'
    let code: number | undefined

    if (e?.name === 'HttpError' && typeof e?.response?.status === 'number') {
        // A gateway timeout (408, 504, 524) is a timeout, by the one definition; it keeps its status.
        reason = isTimeoutError(e) ? 'timeout' : 'http'
        code = e.response.status
    } else if (isTimeoutError(e) || /timed out/i.test(message)) {
        // `isTimeoutError` is the one definition, the fallback's own timeouts included; the message
        // test also catches other errors that say they timed out.
        reason = 'timeout'
    } else if (e?.name === 'RpcConnectionError') {
        reason = 'connection'
    } else if ((e?.name === 'RpcError' || e?.name === 'RpcProtocolError') && typeof e?.code === 'number') {
        // A JSON-RPC error inside an HTTP 200 body surfaces here (e.g. trace/`debug_` disabled).
        reason = 'rpc'
        code = e.code
    } else if (e?.isSqdForkException) {
        reason = 'fork'
    }

    let head = `${check} check failed: ${reason}${code != null ? ` ${code}` : ''}`
    let detail = [head, endpoint && `from ${endpoint}`, message && `(${message})`, request && `request: ${request}`]
        .filter(Boolean)
        .join(', ')

    // Final safety net: the message (and, rarely, the request) can quote the failing URL verbatim,
    // so scrub credentials from the whole detail before it reaches a log line.
    return {check, reason, code, endpoint, detail: redactText(detail)}
}

/** HTTP statuses that say the endpoint is overloaded or briefly unreachable, not that the request is wrong. */
const TRANSIENT_HTTP_STATUS = new Set([429, 502, 503, 520, 521, 522, 523, 529])

/** Node socket errors that mean the connection, not the request, failed. */
const TRANSIENT_SOCKET_CODES = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ERR_STREAM_PREMATURE_CLOSE',
])

/** HTTP statuses that report a timeout (a gateway gave up waiting on the node). */
const TIMEOUT_HTTP_STATUS = new Set([408, 504, 524])

/**
 * Whether `err` is a timeout: the request timed out on the client, the connection did, the node
 * or a gateway reported one, or the fallback gave up waiting (`FallbackTimeout`). As in the RPC client's fallback setting (`retryTimeouts: false`), a
 * timeout is not retried: it has already cost the whole wait. It agrees with
 * `RpcClient.isTimeoutError()` on the errors both see (`diagnostics.parity.test.ts`), plus a socket
 * that timed out (`ETIMEDOUT`), which the client files as a connection error.
 */
export function isTimeoutError(err: unknown): boolean {
    let e = err as any
    if (e == null) return false
    if (e.name === 'HttpError' && typeof e.response?.status === 'number') {
        return TIMEOUT_HTTP_STATUS.has(e.response.status)
    }
    if (e.name === 'HttpTimeoutError' || e.name === 'FallbackTimeout' || e.code === 'ETIMEDOUT') return true
    if (typeof e.message !== 'string') return false
    if (e.name === 'RpcConnectionError') return /timed out/i.test(e.message)
    if (e.name === 'RpcError') return /execution timeout|request.*timed out/i.test(e.message)
    return false
}

/**
 * Whether `err` says the endpoint was struggling (rate limited, overloaded, a gateway failing, a
 * dropped connection) rather than unable to serve the request. Such an error is worth retrying, and
 * it is evidence about the source's liveness, not its capability. A timeout is not one of them
 * ({@link isTimeoutError}). Recognised by name and shape, like {@link classifyError}, so this module
 * stays free of client dependencies; the list follows the RPC client's own retryable errors.
 */
export function isTransientError(err: unknown): boolean {
    let e = err as any
    if (e == null || isTimeoutError(e)) return false
    if (e.name === 'HttpError' && typeof e.response?.status === 'number') {
        // A 500 with a JSON-RPC body is the node answering; any other 500 is a proxy failing.
        if (e.response.status === 500) return !isJsonRpcBody(e.response.body)
        return TRANSIENT_HTTP_STATUS.has(e.response.status)
    }
    if (e.name === 'RpcConnectionError') return true
    // A result validator asked the client to try again. Recognised by its `name`; an older
    // rpc-client's `RetryError` sets none, and is recognised by its class name instead.
    if (e.name === 'RetryError' || e.constructor?.name === 'RetryError') return true
    // node-fetch: a request that failed below HTTP ("request to … failed, reason: socket hang up").
    if (e.name === 'FetchError' && e.type === 'system') return true
    if (typeof e.code === 'string' && TRANSIENT_SOCKET_CODES.has(e.code)) return true
    // A JSON-RPC error some providers use for the same condition.
    if (e.name === 'RpcError' && typeof e.message === 'string') return /rate limit/i.test(e.message)
    return false
}

/** Whether an HTTP body is a JSON-RPC response (or a batch of them), as the RPC client judges it. */
function isJsonRpcBody(body: unknown): boolean {
    let json = body
    if (typeof body === 'string' || (typeof Buffer !== 'undefined' && Buffer.isBuffer(body))) {
        try {
            json = JSON.parse(body.toString())
        } catch {
            return false
        }
    }
    let responses = Array.isArray(json) ? json : [json]
    return responses.some(
        (r) => r != null && typeof r === 'object' && ('jsonrpc' in r || 'id' in r) && ('result' in r || 'error' in r),
    )
}

/** Build a {@link SourceErrorInfo} for an internal freshness trip that has no thrown error. */
export function freshnessFailure(
    check: FailedCheck,
    reason: FreshnessReason,
    detail: string,
): SourceErrorInfo {
    return {check, reason, detail: `${check} check failed: ${detail}`}
}

/** The reasons a stream fails for freshness: it stalled, lagged or supplied blocks too slowly. */
export type FreshnessReason = 'stale' | 'lag' | PaceShortfall

/**
 * Build a {@link SourceErrorInfo} for a capability probe that reported not-capable without a thrown,
 * classifiable error. The reason is never a freshness one: a probe fails for non-freshness reasons —
 * pruned state, disabled `trace_`/`debug_` APIs (`unknown`), or a slice that outran the probe
 * timeout (`timeout`) — so a `stale` label would misreport it in logs and metrics.
 */
export function capabilityFailure(
    detail: string,
    reason: Exclude<FailureReason, FreshnessReason> = 'unknown',
): SourceErrorInfo {
    return {check: 'capability', reason, detail: `capability check failed: ${detail}`}
}
