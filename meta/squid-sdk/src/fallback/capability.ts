import {DataSource, isForkException} from '@subsquid/util-internal-data-source'

import {delay, safeReturn, withTimeout} from './async'
import {SourceErrorInfo, capabilityFailure, classifyError, isTransientError} from './diagnostics'

export interface CapabilityProbeOptions {
    /** Report not-capable if a single-block slice stays outstanding longer than this. Default 30s. */
    timeoutMs?: number
    /**
     * Pauses (ms) before each retry of a slice that failed with a transient error (rate limited,
     * overloaded, a dropped connection; see `isTransientError`). Once they are used up, the probe
     * reports a liveness failure, not a capability one. A timeout is not retried. `[1000, 5000]` by
     * default; `[]` does not retry.
     */
    retrySchedule?: number[]
}

/** A capability probe's verdict: `ok`, plus *why* it failed (for logs + metrics) when it didn't. */
export interface ProbeResult {
    ok: boolean
    cause?: SourceErrorInfo
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_RETRY_SCHEDULE = [1000, 5000]

/**
 * Build a generic `probeCapability` for any `DataSource<B>`. It fetches a one-block slice of
 * *exactly the data the source is configured to serve* — the query (fields + requests) is baked
 * into the source, so a bounded `getStream({from: atBlock, to: atBlock})` re-exercises the whole
 * pipeline — at the block the supervisor asks for, and reports whether the source could serve it.
 *
 * This catches the reachable-but-incapable failures liveness alone misses: an RPC node with the
 * trace/`debug_` API disabled, pruned state at that depth, or missing receipts fails the slice.
 * Because the supervisor anchors `atBlock` to the indexing frontier (not the chain tip), the probe
 * verifies capability *at the depth the source is about to read in bulk* during a backfill.
 *
 * Capable iff the slice yields a batch or completes without a non-fork error. A `ForkException`
 * counts as capable — the source served data and detected a reorg, a chain event rather than an
 * inability to serve. Any other error, or exceeding `timeoutMs`, reports not-capable, with the
 * cause (classified for logs + metrics) attached.
 *
 * Except a transient error (`isTransientError`: rate limited, overloaded, a dropped connection):
 * the endpoint did not get to answer whether it can serve the slice. The slice is retried after
 * each pause of `retrySchedule`; if it still fails that way, the result is a *liveness* failure
 * (`cause.check === 'liveness'`), which the supervisor counts towards `livenessFailThreshold`
 * instead of condemning the source at once.
 *
 * A timeout, the probe's own `timeoutMs` or a request's, is not retried: it has already cost the
 * whole wait, and a source that cannot serve the slice in that time is not capable of it for the
 * stream either. It reports not-capable, as before.
 */
export function makeCapabilityProbe<B>(
    source: DataSource<B>,
    options: CapabilityProbeOptions = {},
): (atBlock: number) => Promise<ProbeResult> {
    let timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let retrySchedule = options.retrySchedule ?? DEFAULT_RETRY_SCHEDULE

    let attempt = async (atBlock: number): Promise<ProbeResult | {transient: unknown}> => {
        let iterator = source.getStream({from: atBlock, to: atBlock})[Symbol.asyncIterator]()
        try {
            // One batch (or a clean stream end) is enough: it proves the source served the slice.
            // The timeout rejects with a ready-made cause (a `SourceErrorInfo`, not a bare Error).
            await withTimeout(iterator.next(), timeoutMs, () =>
                capabilityFailure(`probe timed out after ${timeoutMs}ms`, 'timeout'),
            )

            return {ok: true}
        } catch (e) {
            if (isForkException(e)) return {ok: true}
            // The timeout rejects with a ready-made cause; a thrown error gets classified.
            if (isErrorInfo(e)) return {ok: false, cause: e}
            if (isTransientError(e)) return {transient: e}
            return {ok: false, cause: classifyError('capability', e)}
        } finally {
            safeReturn(iterator)
        }
    }

    return async (atBlock: number): Promise<ProbeResult> => {
        for (let retry = 0; ; retry++) {
            let r = await attempt(atBlock)
            if (!('transient' in r)) return r
            if (retry >= retrySchedule.length) return {ok: false, cause: classifyError('liveness', r.transient)}
            await delay(retrySchedule[retry]).promise
        }
    }
}

function isErrorInfo(e: unknown): e is SourceErrorInfo {
    return typeof e === 'object' && e != null && 'reason' in e && 'check' in e
}
