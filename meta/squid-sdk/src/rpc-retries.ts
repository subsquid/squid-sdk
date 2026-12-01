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

/** Whether `proto` (or a class it inherits from, with `inherited`) defines `isTimeoutError`. */
export function definesTimeoutCheck(proto: object, inherited: boolean): boolean {
    return inherited ? 'isTimeoutError' in proto : Object.prototype.hasOwnProperty.call(proto, 'isTimeoutError')
}
