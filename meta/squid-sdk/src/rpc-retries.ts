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
