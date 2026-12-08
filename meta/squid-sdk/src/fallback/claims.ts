import type {BlockRef} from '@subsquid/util-internal-data-source'

import {FallbackTimeout, withTimeout} from './async'
import type {ResolvedPolicy} from './policy'

/** A request to a source's head that has not settled, see {@link SourceClaims.unsettled}. */
interface Unsettled {
    promise: Promise<BlockRef>
    /** When it was sent. */
    at: number
    /** Its {@link Claim.seq}. */
    seq: number
    /** A caller's timeout fired on it: nobody joins it any more, though it may still settle. */
    abandoned: boolean
}

/** Everything `Claims` keeps for one source and one {@link HeightKind}. */
interface SourceClaims {
    /** The last recorded claim, an answer or a failure. */
    claim: Claim | undefined
    /** The last head the source answered with, kept when a later request fails. */
    known: BlockRef | undefined
    /** The `seq` of the request behind `known`. */
    knownSeq: number
    /** The highest head the source has ever answered with. */
    highest: BlockRef | undefined
    /**
     * Requests that have not settled, oldest first. A request that timed out still counts until it
     * settles, since the timeout does not cancel it. A caller joins the newest one nobody has given
     * up on and that is younger than the caller's own timeout, instead of sending another; at most
     * {@link MAX_UNSETTLED} are unsettled.
     */
    unsettled: Unsettled[]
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
    readonly height: number | undefined
    readonly at: number
    readonly answeredAt: number
    /** Order in which the request started; a later-started request's result is never overwritten. */
    readonly seq: number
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
 * `HeadDelegation.headOfDelivering`.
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

/** {@link ClaimRole}'s table, as the code reads it. */
const ROLES: Record<
    ClaimRole,
    {
        /** What its errors call the request. */
        label: string
        timeout: 'headPollTimeoutMs' | 'activeHeadTimeoutMs'
        /** Its success and failure are liveness signals (`ClaimHooks.passed` / `failed`). */
        liveness: boolean
        /** Its failure is recorded, and read as an unknown claim. */
        recordsFailure: boolean
    }
> = {
    standby: {label: 'head poll', timeout: 'headPollTimeoutMs', liveness: true, recordsFailure: true},
    active: {label: 'head request', timeout: 'activeHeadTimeoutMs', liveness: false, recordsFailure: true},
    delegated: {label: 'head delegation', timeout: 'activeHeadTimeoutMs', liveness: true, recordsFailure: false},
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
    /** One record per source and kind, see {@link SourceClaims}. */
    #records: Record<HeightKind, SourceClaims>[]
    /** Started requests, for {@link Claim.seq}. */
    #seq = 0

    constructor(
        count: number,
        private policy: ClaimPolicy,
        private hooks: ClaimHooks,
    ) {
        let empty = (): SourceClaims => ({
            claim: undefined,
            known: undefined,
            knownSeq: 0,
            highest: undefined,
            unsettled: [],
        })
        this.#records = Array.from({length: count}, () => ({latest: empty(), finalized: empty()}))
    }

    /** The last recorded claim of source `i`, without a request. */
    last(i: number, kind: HeightKind): Claim | undefined {
        return this.#records[i][kind].claim
    }

    /** Whether source `i`'s last recorded claim is a failure: its last request got no answer. */
    lastFailed(i: number, kind: HeightKind): boolean {
        let claim = this.#records[i][kind].claim
        return claim != null && claim.height == null
    }

    /**
     * The last height source `i` answered with, however old, without a request; `undefined` if it
     * never answered. Kept when a later request fails. A source's head does not go back by more
     * than a reorganisation, so this is a lower bound on what it can serve now.
     */
    known(i: number, kind: HeightKind): number | undefined {
        return this.#records[i][kind].known?.number
    }

    /**
     * The highest head source `i` has ever answered with, however old. Unlike {@link known} it is
     * not lowered by a later, lower answer (a rollback), so it stays a bound on how high the chain
     * has been seen; the lag check needs the last answer instead.
     */
    highestHead(i: number, kind: HeightKind): BlockRef | undefined {
        return this.#records[i][kind].highest
    }

    /** The head behind {@link known}, with its hash. */
    knownHead(i: number, kind: HeightKind): BlockRef | undefined {
        return this.#records[i][kind].known
    }

    /** Whether source `i`'s recorded claim (or failure) is as fresh as `freshness` asks. */
    fresh(i: number, kind: HeightKind, freshness: Freshness): boolean {
        let claim = this.#records[i][kind].claim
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
        if (this.fresh(i, kind, freshness)) return this.#records[i][kind].claim!.height
        try {
            // A read coeval with an earlier one may join only a request sent since that one.
            return (await this.#ask(i, kind, role, freshness === 'cached' ? undefined : freshness)).number
        } catch {
            return undefined // reported through the hooks where it is a liveness signal
        }
    }

    /**
     * Ask source `i` for its claim as `active` in the background, unless its recorded claim (or
     * failure) is still cached or a request for it is in flight that nobody has given up on. The
     * result is recorded; later reads find it there.
     */
    refresh(i: number, kind: HeightKind): void {
        if (this.fresh(i, kind, 'cached')) return
        let {unsettled} = this.#records[i][kind]
        // Someone is asking already, and has not given up on it: the answer will be recorded.
        if (this.#joinable(unsettled, undefined, this.#timeoutMs('active')) != null) return
        if (unsettled.length >= MAX_UNSETTLED) return
        void this.request(i, kind, 'active').catch(() => {})
    }

    /**
     * The newest unsettled request to join: nobody has given up on it, it was sent at or after
     * `since` if given, and it has been out for less than the joining caller's `timeoutMs` (one that
     * has already taken longer would most likely time the caller out, where a new request might
     * answer). A request a caller's timeout fired on is abandoned: a caller retrying after its
     * timeout must not join the very request it gave up on, but an older one still live may be.
     */
    #joinable(unsettled: Unsettled[], since: number | undefined, timeoutMs: number | null): Unsettled | undefined {
        let now = this.policy.clock()
        for (let k = unsettled.length - 1; k >= 0; k--) {
            let u = unsettled[k]
            if (since != null && u.at < since) return undefined // the older ones are older still
            if (u.abandoned) continue
            if (timeoutMs != null && now - u.at >= timeoutMs) return undefined
            return u
        }
        return undefined
    }

    #timeoutMs(role: ClaimRole): number | null {
        return this.policy[ROLES[role].timeout]
    }

    /** Send a request to source `i`'s head, or join one in flight; `undefined` at the bound. */
    #start(i: number, kind: HeightKind, since: number | undefined, timeoutMs: number | null): Unsettled | undefined {
        let record = this.#records[i][kind]
        let joined = this.#joinable(record.unsettled, since, timeoutMs)
        if (joined != null) return joined
        if (record.unsettled.length >= MAX_UNSETTLED) return undefined
        let promise: Promise<BlockRef>
        try {
            promise = this.hooks.request(i, kind)
        } catch (e) {
            promise = Promise.reject(e) // a source that throws instead of rejecting
        }
        let started: Unsettled = {promise, at: this.policy.clock(), seq: ++this.#seq, abandoned: false}
        record.unsettled = [...record.unsettled, started]
        // Held until the request itself settles, not until a caller's timeout fires.
        let settled = () => {
            record.unsettled = record.unsettled.filter((u) => u !== started)
        }
        promise.then((head) => {
            settled()
            // Every caller gave up before it came, but it is still what the source said: a source
            // slower than the standby timeout supplies a claim this way rather than none. It
            // counts for no caller's liveness: they have reported their timeouts.
            if (started.abandoned) this.#recordAnswer(record, started, head)
        }, settled)
        return started
    }

    /**
     * Record `head`, the answer of request `req`, unless a request started after it has been
     * recorded already (see {@link request}). Idempotent: the same answer recorded twice changes
     * nothing.
     */
    #recordAnswer(record: SourceClaims, req: {seq: number; at: number}, head: BlockRef): void {
        let recorded = record.claim
        if (recorded == null || req.seq > recorded.seq || (req.seq === recorded.seq && recorded.height == null)) {
            record.claim = {height: head.number, at: req.at, answeredAt: this.policy.clock(), seq: req.seq}
        }
        if (record.highest == null || head.number > record.highest.number) record.highest = head
        if (req.seq > record.knownSeq) {
            record.known = head
            record.knownSeq = req.seq
        }
    }

    /**
     * Request source `i`'s claim now and record it. Throws when the request fails. Results can
     * arrive out of order (a background refresh and a delegated request may overlap): a result is
     * recorded only if no request started after it has been recorded already, so an older answer
     * never replaces a newer one (a rollback the newer one saw, say). An answer does replace a
     * failure of the same request: a caller with a shorter timeout that joined it may have recorded
     * one before the answer came.
     */
    async request(i: number, kind: HeightKind, role: ClaimRole): Promise<BlockRef> {
        return this.#ask(i, kind, role, undefined)
    }

    async #ask(i: number, kind: HeightKind, role: ClaimRole, since: number | undefined): Promise<BlockRef> {
        let record = this.#records[i][kind]
        let {label, liveness, recordsFailure} = ROLES[role]
        let timeoutMs = this.#timeoutMs(role)
        let req = this.#start(i, kind, since, timeoutMs)
        if (req == null) {
            // At the bound: fail as if the request had, without sending another. That says nothing
            // new about the source, and must not outrank the answers of the ones still out: it is
            // not recorded.
            let e = new Error(`${label} not sent: ${MAX_UNSETTLED} earlier requests are still outstanding`)
            if (liveness) this.hooks.failed(i, e)
            throw e
        }
        try {
            let head = await withTimeout(
                req.promise,
                timeoutMs,
                () => new FallbackTimeout(`${label} timed out after ${timeoutMs}ms`),
                // At once: a caller retrying after its timeout must not join it (see `#joinable`).
                () => {
                    req.abandoned = true
                },
            )
            this.#recordAnswer(record, req, head)
            if (liveness) this.hooks.passed(i)
            return head
        } catch (e) {
            if (recordsFailure && req.seq > (record.claim?.seq ?? 0)) {
                let now = this.policy.clock()
                record.claim = {height: undefined, at: now, answeredAt: now, seq: req.seq}
            }
            if (liveness) this.hooks.failed(i, e)
            throw e
        }
    }
}
