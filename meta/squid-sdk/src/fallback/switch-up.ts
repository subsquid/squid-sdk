import type {HeightKind} from './claims'
import type {SourcePool} from './pool'
import type {PoolLease} from './lease'
import {eligibleOthers, switchUpCandidates} from './selection'
import type {DeferredCalls} from './deferred-calls'

/**
 * Eager switch-up for one stream: which more-preferred source the stream should move to at a batch
 * boundary: it asks the sources through the stream's lease ({@link poll}), then chooses when the
 * boundary commits ({@link choose}).
 *
 * A candidate qualifies when it can continue the stream (see {@link #canContinue}) and has been
 * seen able to for `switchUpProbationMs` without a break (its `SwitchUpProbation`).
 */
export class SwitchUp<B> {
    /**
     * Per switch-up candidate, the last fresh re-check of its claim (see {@link #dueRechecks}): when
     * it was made and whether the candidate could continue the stream then. It stands for `headTtlMs`.
     */
    #rechecks = new Map<number, {at: number; ok: boolean}>()

    constructor(
        private lease: PoolLease<B>,
        private kind: HeightKind,
    ) {}

    /**
     * What eager switch-up needs to know at this boundary, asked of the sources; {@link choose} then
     * decides, when the boundary commits.
     *
     * First the not-yet-active *higher-preference* sources are polled, so a recovered one can reach
     * `healthy` (liveness, capability) and be reclaimed even when the freshness head polls are
     * disabled: switch-up must not depend on that machinery. When the active source is the primary
     * (index 0) there are none, so this costs nothing on the hot path; it only does work after a
     * failover, which is exactly when a recovered primary needs to be noticed. Then the candidates
     * whose cached claim rules them out are asked afresh ({@link #dueRechecks}).
     */
    async poll(active: number, frontier: number, calls: DeferredCalls<B>): Promise<void> {
        let {pool} = this.lease
        let higher = eligibleOthers(pool.slots, active).filter((i) => i < active)
        if (higher.length > 0) await this.lease.pollStandbys(higher, 'cached', calls)
        let now = pool.policy.clock()
        let due = this.#dueRechecks(active, frontier, now)
        if (due.length > 0) {
            // A claim requested at or after `now`: fresh, not the cached one.
            let heights = await this.lease.pollStandbys(due, {since: now}, calls)
            this.#recordRechecks(due, heights, now, frontier)
        }
    }

    /**
     * The most-preferred `healthy` source above `active` that can continue the stream from
     * `frontier`, and has been seen able to for `switchUpProbationMs` without a break, if any.
     * Records what this boundary saw of each candidate in its probation first, in `pool`: called
     * when the boundary commits (`FallbackStream.commit`), so nothing changes the probation between
     * what is seen and what is chosen.
     *
     * Claimed vs served, on purpose: the question is whether the candidate can serve the block
     * after the served frontier, so its claim is compared with the frontier, not with the active
     * source's claim. A candidate claiming more than `maxLagBlocks` below the frontier would park
     * the stream on a source with nothing to deliver (e.g. a Portal dataset that does not follow
     * the chain head); within that distance the lag trigger would leave it alone too, so a real-time
     * source that trails by a block or two is still reclaimed.
     *
     * The claim is the candidate's last *answer*, however old (`Claims.known`), not the outcome of
     * its last request: a head poll that failed or timed out says nothing about how far the source
     * got, and taking it as "unknown" let a source parked far below the frontier be reclaimed. A
     * source that never answered is not blocked by its claim.
     */
    choose(pool: SourcePool<B>, active: number, frontier: number): number | undefined {
        let {slots, policy} = pool
        let now = policy.clock()
        let candidates = switchUpCandidates(slots, active, now).map((i) => ({i, ok: this.#canContinue(i, frontier)}))
        // First what this boundary saw of each candidate, then the choice, which only reads it.
        for (let c of candidates) slots[c.i].probation.observe(c.ok, now)
        return candidates.find((c) => c.ok && slots[c.i].probation.served(now, policy.switchUpProbationMs))?.i
    }

    /**
     * The candidates to ask for their head afresh at `now`: those whose cached claim alone says they
     * cannot continue the stream, at most once per `headTtlMs` per candidate. Their answers go to
     * {@link #recordRechecks}.
     *
     * A cached claim is up to `headTtlMs` old, and on a chain that makes more than `maxLagBlocks`
     * blocks in that time (Base makes about 25 in the default 5 s) it reads further below the served
     * frontier than the source really is, so a source that keeps up would never qualify. The verdict
     * stands until the next re-check is due, so a candidate that qualified then is not taken for one
     * that fell back at every boundary in between: probation can run through. One that is really
     * behind (a dataset without real-time data) costs one head request per `headTtlMs`, as a cached
     * poll does.
     */
    #dueRechecks(active: number, frontier: number, now: number): number[] {
        let ttl = this.lease.pool.policy.headTtlMs
        return switchUpCandidates(this.lease.pool.slots, active, now).filter((i) => {
            if (this.#claimCanContinue(i, frontier)) return false
            let last = this.#rechecks.get(i)
            return last == null || now - last.at >= ttl
        })
    }

    /** The fresh claims of the candidates {@link #dueRechecks} named, requested at `at`. */
    #recordRechecks(due: number[], heights: (number | undefined)[], at: number, frontier: number): void {
        due.forEach((i, k) => {
            let h = heights[k]
            this.#rechecks.set(i, {at, ok: h != null && this.#withinReach(h, frontier)})
        })
    }

    /**
     * Whether source `i` can continue the stream from `frontier`: its last answered claim is within
     * `maxLagBlocks` of it, or it never answered (see {@link choose}), or its last re-check, still
     * standing, found it could.
     */
    #canContinue(i: number, frontier: number): boolean {
        if (this.#claimCanContinue(i, frontier)) return true
        let {policy} = this.lease.pool
        let recheck = this.#rechecks.get(i)
        return recheck != null && recheck.ok && policy.clock() - recheck.at < policy.headTtlMs
    }

    /** Whether source `i`'s last answered claim alone says it can continue the stream. */
    #claimCanContinue(i: number, frontier: number): boolean {
        let claimed = this.lease.pool.claims.known(i, this.kind)
        return claimed == null || this.#withinReach(claimed, frontier)
    }

    /** Whether a source claiming `height` can continue the stream from `frontier`: within `maxLagBlocks`. */
    #withinReach(height: number, frontier: number): boolean {
        return height + (this.lease.pool.policy.maxLagBlocks ?? 0) >= frontier
    }
}
