import type {SourceErrorInfo} from './diagnostics'

/** HTTP statuses with which an endpoint refuses a request rather than failing at it. */
const REFUSING_HTTP = new Set([401, 403, 429])
/** JSON-RPC codes with which a node refuses a request: limit exceeded, method not found. */
const REFUSING_RPC = new Set([-32005, -32601])

/** Refusals in a row, without a delivered batch, after which the source is reported. */
export const REFUSAL_WARN_AFTER = 3

/**
 * Which request of a source failed: a data request (the stream's, or a capability probe's slice of
 * it) or a head request (a poll of its claimed height).
 */
export type FailedRequest = 'data' | 'head'

/**
 * Whether a failure is the source refusing a request the stream needs: a data request answered
 * with a rate limit, an authorisation refusal, a JSON-RPC limit or a missing method. Head requests
 * are left out: an endpoint can answer its head and still refuse every data request, which is the
 * case this is for. A capability probe's request is a data request, also when the probe gave up
 * on it after retries and filed it as a liveness failure.
 */
export function isRefusal(cause: SourceErrorInfo, request: FailedRequest): boolean {
    if (request === 'head' || cause.code == null) return false
    if (cause.reason === 'http') return REFUSING_HTTP.has(cause.code)
    if (cause.reason === 'rpc') return REFUSING_RPC.has(cause.code)
    return false
}

/**
 * Consecutive refusals of one source (see {@link isRefusal}), so that a source that cannot serve
 * this indexer at all (an RPC endpoint without the headroom for its request rate, one that refuses
 * `eth_getLogs`) is reported as such, instead of showing only as a source that keeps failing over.
 * Other failures neither count nor break the streak; a delivered batch ends it.
 */
export class Refusals {
    #count = 0

    /** Refusals in a row since the source last delivered a batch. */
    get count(): number {
        return this.#count
    }

    /** Record a failure; `true` exactly when this streak reaches {@link REFUSAL_WARN_AFTER}. */
    onFailure(cause: SourceErrorInfo, request: FailedRequest): boolean {
        if (!isRefusal(cause, request)) return false
        this.#count += 1
        return this.#count === REFUSAL_WARN_AFTER
    }

    /** The source delivered a batch: whatever it refused before, it can serve. */
    onDelivered(): void {
        this.#count = 0
    }
}
