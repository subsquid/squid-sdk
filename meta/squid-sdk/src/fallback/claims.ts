import type {BlockRef} from '@subsquid/util-internal-data-source'

import {withTimeout} from './async'
import type {ResolvedPolicy} from './policy'

/** A request to a source's head that has not settled, see `Claims.#inFlight`. */
interface Unsettled {
    promise: Promise<BlockRef>
    /** When it was sent. */
    at: number
    /** Its {@link Claim.seq}. */
    seq: number
}

/** Which of a source's claimed heights: its head, or its finalized head. */
export type HeightKind = 'latest' | 'finalized'

/**
 * What a source said it can serve (`getHead()` / `getFinalizedHead()`), and when. `height` is
 * `undefined` when the request failed. Two stamps, for two questions:
 * - `at`, when the request *started*: a claim recorded at or after an instant was answered after
 *   it, which is what comparing claims of the same moment needs (see {@link Claims});
 * - `answeredAt`, when the answer or the failure came: what the cache goes by. Stamped with the
 *   start, a head slower than `headTtlMs` would be stale the moment it is recorded.
 * A failure says nothing about the chain at any instant, so both stamps are its arrival.
 */
export interface Claim {
    height: number | undefined
    at: number
    answeredAt: number
    /** Order in which the request started; a later-started request's result is never overwritten. */
    seq: number
}

/**
 * How fresh a read has to be: `'cached'` for a claim answered within `headTtlMs`, or an instant,
 * `since`, for a claim requested at or after it (coeval with another read that used it).
 */
export type Freshness = 'cached' | number

/**
 * Who asks, which decides the timeout and what a result means for the source's health:
 *
 * | role        | timeout               | liveness signal | failure                    |
 * |-------------|-----------------------|-----------------|----------------------------|
 * | `standby`   | `headPollTimeoutMs`   | yes             | recorded, read as unknown  |
 * | `active`    | `activeHeadTimeoutMs` | no              | recorded, read as unknown  |
 * | `delegated` | `activeHeadTimeoutMs` | yes             | not recorded, thrown       |
 *
 * A recorded failure is reused like an answer until the read's `since` passes it, so a failing
 * head is not asked again at every read: for the active source that read sits on the stream's
 * batch path, and a request that times out holds the stream for `activeHeadTimeoutMs`.
 *
 * The active source's head request queues behind its own batch requests, hence its longer bound;
 * its stream is its liveness signal, so its claim requests are not. A delegated head request is
 * the processor asking: it reports liveness like a standby poll, and its caller fails over. Head
 * delegation asks a source whose stream is delivering as `active` instead, see
 * `FallbackDataSource.headOfDelivering`.
 */
export type ClaimRole = 'standby' | 'active' | 'delegated'

export interface ClaimHooks {
    /** Ask source `i` for its claimed height of the given kind. */
    request(i: number, kind: HeightKind): Promise<BlockRef>
    /** A request that is a liveness signal succeeded. */
    passed(i: number): void
    /** A request that is a liveness signal failed. */
    failed(i: number, error: unknown): void
}

type ClaimPolicy = Pick<ResolvedPolicy, 'headTtlMs' | 'headPollTimeoutMs' | 'activeHeadTimeoutMs' | 'clock'>

const TIMEOUT_LABEL: Record<ClaimRole, string> = {
    standby: 'head poll',
    active: 'head request',
    delegated: 'head delegation',
}

/**
 * How many requests to one source's head may be unsettled at once, whoever sent them. The head API
 * has no cancellation, so a request that times out is only abandoned, not stopped; without a
 * bound, a head that never settles would collect one more request every time a caller asks again
 * (a standby poll every `headTtlMs`, say). At the bound a caller that waits for an answer fails at
 * once, without sending anything, and `Claims.refresh` sends nothing. Three leaves room for a
 * background refresh to find a recovered head after head delegation's retries (two by default)
 * hung.
 */
export const MAX_UNSETTLED = 3

/**
 * Every source's claimed heights, and the one way to request them.
 *
 * Reads take a {@link Freshness}, and anything recorded that is not fresh enough is requested
 * again:
 * - `'cached'`: a claim answered within `headTtlMs`;
 * - `since = now`: a request now;
 * - coeval with an earlier read: the `since` that read used. Two claims read with the same `since`
 *   were both answered after that instant, so comparing them compares the chain at the same moment,
 *   give or take the requests' own duration. Claims of different ages would differ by what the chain
 *   made in between.
 * A recorded failure is reused the same way, so a failing source is not asked again before it
 * expires.
 */
export class Claims {
    #claims: Record<HeightKind, Claim | undefined>[]
    /** The last head each source answered with, kept when a later request fails. */
    #known: Record<HeightKind, BlockRef | undefined>[]
    /**
     * Requests to a source's head that have not settled, by `source:kind`, oldest first. A request
     * that timed out still counts until it settles, since the timeout does not cancel it. A caller
     * joins the newest one if it is younger than the caller's own timeout, instead of sending
     * another; at most {@link MAX_UNSETTLED} are unsettled.
     */
    #inFlight = new Map<string, Unsettled[]>()
    /** Started requests, for {@link Claim.seq}. */
    #seq = 0
    /** The highest head each source has ever answered with. */
    #highest: Record<HeightKind, BlockRef | undefined>[]
    /** The `seq` of the request behind each source's `#known` head. */
    #knownSeq: Record<HeightKind, number>[]

    constructor(
        count: number,
        private policy: ClaimPolicy,
        private hooks: ClaimHooks,
    ) {
        this.#claims = Array.from({length: count}, () => ({latest: undefined, finalized: undefined}))
        this.#known = Array.from({length: count}, () => ({latest: undefined, finalized: undefined}))
        this.#highest = Array.from({length: count}, () => ({latest: undefined, finalized: undefined}))
        this.#knownSeq = Array.from({length: count}, () => ({latest: 0, finalized: 0}))
    }

    /** The last recorded claim of source `i`, without a request. */
    last(i: number, kind: HeightKind): Claim | undefined {
        return this.#claims[i][kind]
    }

    /**
     * The last height source `i` answered with, however old, without a request; `undefined` if it
     * never answered. Kept when a later request fails. A source's head does not go back by more
     * than a reorganisation, so this is a lower bound on what it can serve now.
     */
    known(i: number, kind: HeightKind): number | undefined {
        return this.#known[i][kind]?.number
    }

    /**
     * The highest head source `i` has ever answered with, however old. Unlike {@link known} it is
     * not lowered by a later, lower answer (a rollback), so it stays a bound on how high the chain
     * has been seen; the lag check needs the last answer instead.
     */
    highestHead(i: number, kind: HeightKind): BlockRef | undefined {
        return this.#highest[i][kind]
    }

    /** The head behind {@link known}, with its hash. */
    knownHead(i: number, kind: HeightKind): BlockRef | undefined {
        return this.#known[i][kind]
    }

    /** Whether source `i`'s recorded claim (or failure) is as fresh as `freshness` asks. */
    fresh(i: number, kind: HeightKind, freshness: Freshness): boolean {
        let claim = this.#claims[i][kind]
        if (claim == null) return false
        if (freshness === 'cached') {
            // `now - answeredAt < headTtlMs` for the millisecond clock (`0` caches nothing).
            return claim.answeredAt > this.policy.clock() - this.policy.headTtlMs
        }
        return claim.at >= freshness
    }

    /**
     * Source `i`'s claimed height, requested unless the recorded one (or a recorded failure) is as
     * fresh as `freshness` asks. `undefined` when unknown (the request failed).
     */
    async get(i: number, kind: HeightKind, role: 'standby' | 'active', freshness: Freshness): Promise<number | undefined> {
        if (this.fresh(i, kind, freshness)) return this.#claims[i][kind]!.height
        try {
            // A read coeval with an earlier one may join only a request sent since that one.
            return (await this.#ask(i, kind, role, freshness === 'cached' ? undefined : freshness)).number
        } catch {
            return undefined // reported through the hooks where it is a liveness signal
        }
    }

    /**
     * Ask source `i` for its claim as `active` in the background, unless its recorded claim (or
     * failure) is still cached or a request for it is already in flight. The result is recorded;
     * later reads find it there.
     */
    refresh(i: number, kind: HeightKind): void {
        if (this.fresh(i, kind, 'cached')) return
        let unsettled = this.#inFlight.get(`${i}:${kind}`) ?? []
        // Someone is asking already, and has not given up on it: the answer will be recorded.
        if (this.#joinable(unsettled, this.policy.activeHeadTimeoutMs) != null) return
        if (unsettled.length >= MAX_UNSETTLED) return
        void this.request(i, kind, 'active').catch(() => {})
    }

    /**
     * The newest unsettled request younger than `timeoutMs` (with no timeout, any), and sent at or
     * after `since` if given, to join.
     */
    #joinable(unsettled: Unsettled[], timeoutMs: number | null, since?: number): Unsettled | undefined {
        let newest = unsettled[unsettled.length - 1]
        if (newest == null) return undefined
        if (timeoutMs != null && this.policy.clock() - newest.at >= timeoutMs) return undefined
        if (since != null && newest.at < since) return undefined
        return newest
    }

    /** Send a request to source `i`'s head, or join one in flight; `undefined` at the bound. */
    #start(i: number, kind: HeightKind, timeoutMs: number | null, since?: number): Unsettled | undefined {
        let key = `${i}:${kind}`
        let unsettled = this.#inFlight.get(key) ?? []
        let joined = this.#joinable(unsettled, timeoutMs, since)
        if (joined != null) return joined
        if (unsettled.length >= MAX_UNSETTLED) return undefined
        let promise: Promise<BlockRef>
        try {
            promise = this.hooks.request(i, kind)
        } catch (e) {
            promise = Promise.reject(e) // a source that throws instead of rejecting
        }
        let started: Unsettled = {promise, at: this.policy.clock(), seq: ++this.#seq}
        this.#inFlight.set(key, [...unsettled, started])
        // Held until the request itself settles, not until a caller's timeout fires.
        let settled = () => {
            let rest = (this.#inFlight.get(key) ?? []).filter((u) => u !== started)
            if (rest.length > 0) this.#inFlight.set(key, rest)
            else this.#inFlight.delete(key)
        }
        promise.then(settled, settled)
        return started
    }

    /**
     * Request source `i`'s claim now and record it. Throws when the request fails. Results can
     * arrive out of order (a background refresh and a delegated request may overlap): a result is
     * recorded only if no request started after it has been recorded already, so an older answer
     * never replaces a newer one (a rollback the newer one saw, say).
     */
    async request(i: number, kind: HeightKind, role: ClaimRole): Promise<BlockRef> {
        return this.#ask(i, kind, role, undefined)
    }

    async #ask(i: number, kind: HeightKind, role: ClaimRole, since: number | undefined): Promise<BlockRef> {
        let timeoutMs = role === 'standby' ? this.policy.headPollTimeoutMs : this.policy.activeHeadTimeoutMs
        let req = this.#start(i, kind, timeoutMs, since)
        // At the bound: fail as if the request had, without sending another.
        let pending =
            req?.promise ??
            Promise.reject(new Error(`${TIMEOUT_LABEL[role]} not sent: ${MAX_UNSETTLED} earlier requests are still outstanding`))
        let seq = req?.seq ?? ++this.#seq
        let at = req?.at ?? this.policy.clock()
        let newest = () => seq > (this.#claims[i][kind]?.seq ?? 0)
        try {
            let head = await withTimeout(
                pending,
                timeoutMs,
                () => new Error(`${TIMEOUT_LABEL[role]} timed out after ${timeoutMs}ms`),
            )
            if (newest()) this.#claims[i][kind] = {height: head.number, at, answeredAt: this.policy.clock(), seq}
            let top = this.#highest[i][kind]
            if (top == null || head.number > top.number) this.#highest[i][kind] = head
            if (seq > this.#knownSeq[i][kind]) {
                this.#known[i][kind] = head
                this.#knownSeq[i][kind] = seq
            }
            if (role !== 'active') this.hooks.passed(i)
            return head
        } catch (e) {
            if (role !== 'delegated' && newest()) {
                let now = this.policy.clock()
                this.#claims[i][kind] = {height: undefined, at: now, answeredAt: now, seq}
            }
            if (role !== 'active') this.hooks.failed(i, e)
            throw e
        }
    }
}
