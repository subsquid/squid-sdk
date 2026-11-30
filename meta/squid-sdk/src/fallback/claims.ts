import type {BlockRef} from '@subsquid/util-internal-data-source'

import {withTimeout} from './async'
import type {ResolvedPolicy} from './policy'

/** Which of a source's claimed heights: its head, or its finalized head. */
export type HeightKind = 'latest' | 'finalized'

/**
 * What a source said it can serve (`getHead()` / `getFinalizedHead()`), and when it was asked.
 * `height` is `undefined` when the request failed. For an answer, `at` is when the request
 * *started*, so a claim recorded at or after an instant was answered after it. For a failure, `at`
 * is when the failure came: a failure says nothing about the chain at any instant, so there is
 * nothing to compare, and stamping it with the start would make a request that timed out look
 * older than the cache bound the moment it is recorded.
 */
export interface Claim {
    height: number | undefined
    at: number
}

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
 * the processor asking: it reports liveness like a standby poll, and its caller fails over.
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
 * Every source's claimed heights, and the one way to request them.
 *
 * Reads take a freshness bound, `since`: a recorded claim requested at or after it is used, and
 * anything older is requested again. Two claims read with the same `since` were both answered
 * after that instant, so comparing them compares the chain at the same moment, give or take the
 * requests' own duration. Claims of different ages would differ by what the chain made in between.
 * - cached: `since = cacheBound()`, claims younger than `headTtlMs`;
 * - fresh: `since = now`, a request now;
 * - coeval with an earlier read: the `since` that read used.
 */
export class Claims {
    #claims: Record<HeightKind, Claim | undefined>[]
    /** The last *answered* claim of each source, kept when a later request fails. */
    #known: Record<HeightKind, Claim | undefined>[]

    constructor(
        count: number,
        private policy: ClaimPolicy,
        private hooks: ClaimHooks,
    ) {
        this.#claims = Array.from({length: count}, () => ({latest: undefined, finalized: undefined}))
        this.#known = Array.from({length: count}, () => ({latest: undefined, finalized: undefined}))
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
        return this.#known[i][kind]?.height
    }

    /** The `since` that reads claims cached for `headTtlMs` (`0` caches nothing). */
    cacheBound(): number {
        // `now - at < headTtlMs` for the millisecond clock; `+ 1` turns it into `at >= bound`.
        return this.policy.clock() - this.policy.headTtlMs + 1
    }

    /**
     * Source `i`'s claimed height, requested unless one was recorded at or after `since`. A
     * recorded failure is reused the same way, so a failing source is not asked again before
     * `since` moves past it. `undefined` when unknown (the request failed).
     */
    async get(i: number, kind: HeightKind, role: 'standby' | 'active', since: number): Promise<number | undefined> {
        let claim = this.#claims[i][kind]
        if (claim != null && claim.at >= since) return claim.height
        try {
            return (await this.request(i, kind, role)).number
        } catch {
            return undefined // reported through the hooks where it is a liveness signal
        }
    }

    /**
     * The best height the sources for which `eligible(i)` holds claim, each read with `since`;
     * `undefined` when none is known. Their requests run in parallel.
     */
    async best(kind: HeightKind, since: number, eligible: (i: number) => boolean): Promise<number | undefined> {
        let heights = await Promise.all(
            this.#claims.map((_, i) => (eligible(i) ? this.get(i, kind, 'standby', since) : undefined)),
        )
        let known = heights.filter((h): h is number => h != null)
        return known.length ? Math.max(...known) : undefined
    }

    /** Request source `i`'s claim now and record it. Throws when the request fails. */
    async request(i: number, kind: HeightKind, role: ClaimRole): Promise<BlockRef> {
        let at = this.policy.clock()
        let timeoutMs = role === 'standby' ? this.policy.headPollTimeoutMs : this.policy.activeHeadTimeoutMs
        try {
            let head = await withTimeout(
                this.hooks.request(i, kind),
                timeoutMs,
                () => new Error(`${TIMEOUT_LABEL[role]} timed out after ${timeoutMs}ms`),
            )
            this.#claims[i][kind] = {height: head.number, at}
            this.#known[i][kind] = {height: head.number, at}
            if (role !== 'active') this.hooks.passed(i)
            return head
        } catch (e) {
            if (role !== 'delegated') this.#claims[i][kind] = {height: undefined, at: this.policy.clock()}
            if (role !== 'active') this.hooks.failed(i, e)
            throw e
        }
    }
}
