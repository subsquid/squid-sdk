import {EndSignal} from './async'
import type {Freshness} from './claims'
import type {SourceErrorInfo} from './diagnostics'
import type {PoolView, SourcePool} from './pool'
import type {Sweep} from './selection'
import type {StreamView} from './stream'

/**
 * Thrown by the waits of a revoked {@link PoolLease}: it unwinds whatever the stream was doing, up to
 * `FallbackStream.run()`, which returns.
 */
export const RELEASED = Symbol('released')

/**
 * What one stream holds of the source pool while it is being read. The stream and its per-stream
 * collaborators (`PaceMonitor`, `SwitchUp`) wait, send requests and change what the next stream
 * shares (the active source, source health and refusals, capability probes, switch-up probation,
 * reclaim backoff) through it, and through nothing else. What they read (the policy, the slots, known
 * claims) they read through {@link pool}, a view of the pool that the compiler keeps read-only.
 *
 * The lease is revoked when its stream is released, which can happen while the stream waits at any
 * point, since `return()` does not queue behind a stalled `next()`. From then on:
 * - every wait throws {@link RELEASED} at once, even if what it waits for never settles; so does a
 *   request, which is not sent;
 * - every write is dropped.
 *
 * Writes check at the moment they are made, not before the wait that precedes them: a release can
 * land between a wait ending and its caller resuming (a microtask later), and nothing written then
 * may reach the next stream.
 *
 * What a request finds out about a source stands even if the lease is revoked before the answer: the
 * liveness signal of a head poll (see `Claims`) is a fact about the source, whoever asked. Only what
 * the stream would do with it (a capability probe aimed at its frontier, say) is dropped.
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
        return this.#pool.nextEligible(sweep, this)
    }

    /** The eligible source to drive next, if any, without waiting, see `SourcePool.pick`. */
    pick(sweep: Sweep): number | undefined {
        return this.#revoked ? undefined : this.#pool.pick(sweep)
    }

    /** No source is being driven, see `SourcePool.deactivate`. */
    deactivate(): void {
        if (!this.#revoked) this.#pool.deactivate()
    }

    /** Source `i` becomes the active one, see `SourcePool.activate`. Returns whether that was a switch. */
    activate(i: number): boolean {
        return !this.#revoked && this.#pool.activate(i)
    }

    /** Source `i` delivered a batch: its health and refusals record it. */
    delivered(i: number): void {
        if (this.#revoked) return
        let slot = this.#pool.slots[i]
        slot.health.onDelivered()
        slot.refusals.onDelivered()
    }

    /** Fail source `i` over, see `SourcePool.condemn`. */
    condemn(i: number, cause: SourceErrorInfo, sweep: Sweep): void {
        if (!this.#revoked) this.#pool.condemn(i, cause, sweep)
    }

    /**
     * Source `i`'s claim for the stream's kind, in `role` and with `freshness` (see `Claims.get`),
     * waited for as {@link wait} does.
     */
    claim(i: number, role: 'active' | 'standby', freshness: Freshness): Promise<number | undefined> {
        if (this.#revoked) return Promise.reject(RELEASED)
        return this.wait(this.#pool.claims.get(i, this.stream.kind, role, freshness))
    }

    /** Ask source `i` for its claim in the background, see `Claims.refresh`. */
    refresh(i: number): void {
        if (!this.#revoked) this.#pool.claims.refresh(i, this.stream.kind)
    }

    /**
     * Standby claims of the sources `which`, read with `freshness` and time-boxed by
     * `headPollTimeoutMs`. A poll doubles as the liveness probe: a success counts toward the passes
     * that promote a standby to `healthy` (without which it could never be switched up to); a
     * failure counts as a liveness failure. A standby with a known claim (it is reachable) is also
     * given its capability probe, if it still needs one, aimed at the stream's frontier. `null`
     * timeout defers to the underlying client's own request timeout.
     */
    async pollStandbys(which: number[], freshness: Freshness): Promise<(number | undefined)[]> {
        if (this.#revoked) throw RELEASED
        let kind = this.stream.kind
        let heights = await this.wait(Promise.all(which.map((i) => this.#pool.claims.get(i, kind, 'standby', freshness))))
        which.forEach((i, k) => {
            // Not redundant with `wait`'s own check: this resumes a microtask after `wait` returns,
            // and a revocation can land in between (`lease.test.ts` sweeps it).
            if (heights[k] != null && !this.#revoked) this.#pool.maybeProbeCapability(i, kind, this.stream.frontier)
        })
        return heights
    }

    /** What switch-up saw of candidate `i` at this boundary, see `SwitchUpProbation.observe`. */
    observeProbation(i: number, canContinue: boolean, now: number): void {
        if (!this.#revoked) this.#pool.slots[i].probation.observe(canContinue, now)
    }

    /** Source `i` was found too slow over a window that opened at `since`, see `ReclaimBackoff.foundSlow`. */
    foundSlow(i: number, since: number, now: number): void {
        if (!this.#revoked) this.#pool.slots[i].reclaim.foundSlow(since, now)
    }

    /** Source `i` may be preferred again at once, see `ReclaimBackoff.release`. */
    releaseReclaim(i: number, now: number): void {
        if (!this.#revoked) this.#pool.slots[i].reclaim.release(now)
    }

    /**
     * Source `i` is failed over for not delivering at `supplyRate`, see `ReclaimBackoff.fail`. Returns
     * how long it is kept away (0 once the lease is revoked: nothing was recorded).
     */
    failReclaim(i: number, supplyRate: number, now: number): number {
        return this.#revoked ? 0 : this.#pool.slots[i].reclaim.fail(supplyRate, now)
    }
}

// The view stays read-only. Every member it may have is listed here, so one more (a pool write, a
// slot record's, or anything else) fails the build until it is added to this list on purpose; so does
// typing `PoolLease.pool` as the pool again. Each member listed reads, or is the stream's own source,
// and none can be assigned: a `Pick` of a class would leave a method replaceable.
type Only<T, K extends keyof T> = Exclude<keyof T, K> extends never ? true : false
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false
type Sealed<T> = Equals<T, Readonly<T>>
type Holds<T extends true> = T
type View = PoolLease<unknown>['pool']
type Slot = View['slots'][number]
type PoolViewIsReadOnly = [
    Holds<Only<View, 'policy' | 'logger' | 'getBlockRef' | 'slots' | 'claims'>>,
    Holds<Only<View['claims'], 'known' | 'lastFailed'>>,
    Holds<Only<Slot, 'ranked' | 'health' | 'reclaim' | 'probation'>>,
    Holds<Only<Slot['ranked'], 'name' | 'source'>>,
    Holds<Only<Slot['health'], 'state'>>,
    Holds<Only<Slot['reclaim'], 'keptAway' | 'supplyRate'>>,
    Holds<Only<Slot['probation'], 'served'>>,
    Holds<Sealed<View>>,
    Holds<Sealed<View['claims']>>,
    Holds<Sealed<Slot>>,
    Holds<Sealed<Slot['ranked']>>,
    Holds<Sealed<Slot['health']>>,
    Holds<Sealed<Slot['reclaim']>>,
    Holds<Sealed<Slot['probation']>>,
]
