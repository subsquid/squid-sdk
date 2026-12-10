import {EndSignal} from './async'
import type {Freshness} from './claims'
import type {PoolView, SourcePool} from './pool'
import type {Sweep} from './selection'
import type {StreamView} from './stream'
import type {DeferredCalls} from './deferred-calls'

/**
 * Thrown by the waits of a revoked {@link PoolLease}: it unwinds whatever the stream was doing, up to
 * `FallbackStream.run()`, which returns.
 */
export const RELEASED = Symbol('released')

/**
 * How one stream waits on the sources and sends them requests while it is being read. What it reads
 * of the pool (the policy, the slots, known claims) it reads through {@link pool}, a read-only view;
 * what it changes there it changes when a step commits (`FallbackStream.commit`).
 *
 * The lease is revoked when its stream is released, which can happen while the stream waits at any
 * point, since `return()` does not queue behind a stalled `next()`. From then on every wait throws
 * {@link RELEASED} at once, even if what it waits for never settles; so does a request, which is not
 * sent.
 *
 * What a request finds out about a source stands even if the lease is revoked before the answer: the
 * liveness signal of a head poll (see `Claims`) is a fact about the source, whoever asked. Only what
 * the stream would do with it (a capability probe aimed at its frontier, say) is dropped, with the
 * rest of what it does at that step.
 */
export class PoolLease<B> {
    #revoked = false
    #signal = new EndSignal<typeof RELEASED>()
    /** What the stream reads of the pool, see {@link PoolView}. */
    readonly pool: PoolView<B>
    #pool: SourcePool<B>

    constructor(
        pool: SourcePool<B>,
        private stream: Pick<StreamView, 'kind' | 'frontier'>,
    ) {
        this.pool = pool
        this.#pool = pool
    }

    /** The stream has been released: see {@link PoolLease}. */
    get revoked(): boolean {
        return this.#revoked
    }

    /** The stream has been released. Idempotent. */
    revoke(): void {
        this.#revoked = true
        this.#signal.end(RELEASED)
    }

    /** `promise`, or {@link RELEASED} once the lease is revoked, whichever comes first. Does not throw it. */
    race<T>(promise: Promise<T>): Promise<T | typeof RELEASED> {
        return this.#signal.race(promise)
    }

    /**
     * Wait for `promise`; throws {@link RELEASED} instead once the lease is revoked (at once, even if
     * `promise` never settles), including when the revocation came after `promise` settled but before
     * this resumed.
     */
    async wait<T>(promise: Promise<T>): Promise<T> {
        let r = await this.#signal.race(promise)
        if (r === RELEASED || this.#revoked) throw RELEASED
        return r as T
    }

    /**
     * Send a request (`send()`, a source's `next()`, say) unless the lease is revoked; then it is not
     * sent, and the result rejects with {@link RELEASED}. Not waited for: see {@link wait}.
     */
    send<T>(send: () => Promise<T>): Promise<T> {
        if (this.#revoked) return Promise.reject(RELEASED)
        return send()
    }

    /**
     * The source to drive next, see `SourcePool.nextEligible`; `undefined` once the lease is revoked,
     * which also ends an all-down wait at once.
     */
    nextEligible(sweep: Sweep): Promise<number | undefined> {
        return this.#pool.nextEligible(sweep, {lease: this})
    }

    /**
     * Source `i`'s claim for the stream's kind, in `role` and with `freshness` (see `Claims.get`),
     * waited for as {@link wait} does.
     */
    claim(i: number, role: 'active' | 'standby', freshness: Freshness): Promise<number | undefined> {
        if (this.#revoked) return Promise.reject(RELEASED)
        return this.wait(this.#pool.claims.get(i, this.stream.kind, role, freshness))
    }

    /**
     * Standby claims of the sources `which`, read with `freshness` and time-boxed by
     * `headPollTimeoutMs`. A poll doubles as the liveness probe: a success counts toward the passes
     * that promote a standby to `healthy` (without which it could never be switched up to); a
     * failure counts as a liveness failure. A standby with a known claim (it is reachable) is also
     * given its capability probe, if it still needs one, aimed at the stream's frontier: recorded in
     * `calls`. `null` timeout defers to the underlying client's own request timeout.
     */
    async pollStandbys(which: number[], freshness: Freshness, calls: DeferredCalls<B>): Promise<(number | undefined)[]> {
        if (this.#revoked) throw RELEASED
        let kind = this.stream.kind
        let heights = await this.wait(Promise.all(which.map((i) => this.#pool.claims.get(i, kind, 'standby', freshness))))
        which.forEach((i, k) => {
            if (heights[k] != null) calls.probeCapability(i, kind, this.stream.frontier)
        })
        return heights
    }
}
