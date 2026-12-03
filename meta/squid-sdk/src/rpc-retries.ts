/**
 * The `retryAttempts` to give an RPC client so that `retryTimeouts: false` holds. The option is new
 * in `@subsquid/rpc-client` 4.19 (with proxied timeouts recognised by `@subsquid/evm-rpc` 0.5), and
 * an older client, which an install can still resolve (it comes with the optional RPC peer
 * packages), would retry timeouts too: each attempt can cost the whole request timeout, so a
 * fallback would wait that much longer before failing over. `knowsTimeouts` says whether the client
 * class in use recognises them; if not, nothing is retried, which is how fallback RPC sources
 * behaved before.
 */
export function retryAttemptsFor(
    knowsTimeouts: boolean,
    retryAttempts: number | undefined,
    retryTimeouts: boolean | undefined,
): number | undefined {
    if (retryTimeouts === false && !knowsTimeouts) return 0
    return retryAttempts
}

/**
 * Whether the client class with prototype `proto` honours `retryTimeouts: false`: its base client
 * has `isTimeoutError` (it is what reads the option). With `own`, the class must also define the
 * check itself, as `EvmRpcClient` does to add the timeouts a proxy reports.
 */
export function definesTimeoutCheck(proto: object, own: boolean): boolean {
    if (!own) return 'isTimeoutError' in proto
    let base = Object.getPrototypeOf(proto)
    return Object.prototype.hasOwnProperty.call(proto, 'isTimeoutError') && base != null && 'isTimeoutError' in base
}

/**
 * Default retry pauses for `rpc` fallback members: 1 s, then 3 s. The RPC client's own schedule
 * starts at 10 ms, which suits a dropped connection but not a rate limit: an endpoint that allows
 * a few requests a second answers a retry 10 ms or 100 ms later with the same 429, and the source is
 * failed over at once. A 429 or 503 with a `Retry-After` header waits that long instead, up to the
 * schedule's longest step.
 */
export const DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE: readonly number[] = [1000, 3000]

/**
 * Default retries for `portal` fallback members. The Portal client retries a request 20 times by
 * default, on a schedule that grows to 20 s: about 5 minutes before a Portal whose connections fail
 * reports an error, so only `maxStalenessMs` would move the stream. Five retries give up after
 * about 13 s on a lost connection or a failing gateway; a rate limit that sends `Retry-After` is
 * waited out on each of them.
 */
export const DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS = 5

/**
 * A `portal` fallback member's options with the fallback's default retry budget, unless the caller
 * set one or passed a ready HTTP client (which is used as given). An explicit `retryAttempts: 0` is
 * passed on too, and the Portal client reads it as its own default (20).
 */
export function withFallbackPortalRetries<T extends {http?: unknown}>(portal: T): T {
    let http = portal.http as Record<string, unknown> | undefined
    if (http != null && typeof (http as {request?: unknown}).request == 'function') return portal
    if (http?.retryAttempts != null) return portal
    return {...portal, http: {...http, retryAttempts: DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS}}
}
