/**
 * The `retryAttempts` to give an RPC client so that `retryTimeouts: false` holds. The option is new
 * in `@subsquid/rpc-client` 4.19, and an older client, which an install can still resolve (it comes
 * with the optional RPC peer packages), ignores it and would retry timeouts too: each attempt can
 * cost the whole request timeout, so a fallback would wait that much longer before failing over.
 * With such a client, nothing is retried, which is how fallback RPC sources behaved before.
 */
export function retryAttemptsFor(
    client: {prototype: object},
    retryAttempts: number | undefined,
    retryTimeouts: boolean | undefined,
): number | undefined {
    if (retryTimeouts === false && !('isTimeoutError' in client.prototype)) return 0
    return retryAttempts
}
