import type {HeightKind} from './claims'
import type {SourcePool} from './pool'
import {switchUpCandidates} from './selection'

/**
 * Eager switch-up for one stream: which more-preferred source the stream should move to at a batch
 * boundary. Synchronous: the stream polls the candidates' claims, this decides.
 *
 * A candidate qualifies when it can continue the stream (see {@link canContinue}) and has been
 * seen able to for `switchUpProbationMs` without a break (its `SwitchUpProbation`).
 */
export class SwitchUp<B> {
    /**
     * Per switch-up candidate, the last fresh re-check of its claim (see {@link dueRechecks}): when
     * it was made and whether the candidate could continue the stream then. It stands for `headTtlMs`.
     */
    #rechecks = new Map<number, {at: number; ok: boolean}>()

    constructor(
        private pool: SourcePool<B>,
        private kind: HeightKind,
    ) {}

    /**
     * The most-preferred `healthy` source above `active` that can continue the stream from
     * `frontier`, and has been seen able to for `switchUpProbationMs` without a break. Records what
     * this boundary saw of each candidate in its probation first.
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
    target(active: number, frontier: number): number | undefined {
        let {slots, policy} = this.pool
        let now = policy.clock()
        let candidates = switchUpCandidates(slots, active, now)
        // First what this boundary saw of each candidate, then the choice, which only reads it.
        for (let i of candidates) slots[i].probation.observe(this.canContinue(i, frontier), now)
        return candidates.find(
            (i) => this.canContinue(i, frontier) && slots[i].probation.served(now, policy.switchUpProbationMs),
        )
    }

    /**
     * The candidates to ask for their head afresh at `now`: those whose cached claim alone says they
     * cannot continue the stream, at most once per `headTtlMs` per candidate. The stream polls them
     * and hands the answers to {@link recordRechecks}.
     *
     * A cached claim is up to `headTtlMs` old, and on a chain that makes more than `maxLagBlocks`
     * blocks in that time (Base makes about 25 in the default 5 s) it reads further below the served
     * frontier than the source really is, so a source that keeps up would never qualify. The verdict
     * stands until the next re-check is due, so a candidate that qualified then is not taken for one
     * that fell back at every boundary in between: probation can run through. One that is really
     * behind (a dataset without real-time data) costs one head request per `headTtlMs`, as a cached
     * poll does.
     */
    dueRechecks(active: number, frontier: number, now: number): number[] {
        let ttl = this.pool.policy.headTtlMs
        return switchUpCandidates(this.pool.slots, active, now).filter((i) => {
            if (this.#claimCanContinue(i, frontier)) return false
            let last = this.#rechecks.get(i)
            return last == null || now - last.at >= ttl
        })
    }

    /** The fresh claims of the candidates {@link dueRechecks} named, requested at `at`. */
    recordRechecks(due: number[], heights: (number | undefined)[], at: number, frontier: number): void {
        let maxLag = this.pool.policy.maxLagBlocks ?? 0
        due.forEach((i, k) => {
            let h = heights[k]
            this.#rechecks.set(i, {at, ok: h != null && h + maxLag >= frontier})
        })
    }

    /**
     * Whether source `i` can continue the stream from `frontier`: its last answered claim is within
     * `maxLagBlocks` of it, or it never answered (see {@link target}), or its last re-check, still
     * standing, found it could.
     */
    canContinue(i: number, frontier: number): boolean {
        if (this.#claimCanContinue(i, frontier)) return true
        let recheck = this.#rechecks.get(i)
        return recheck != null && recheck.ok && this.pool.policy.clock() - recheck.at < this.pool.policy.headTtlMs
    }

    /** Whether source `i`'s last answered claim alone says it can continue the stream. */
    #claimCanContinue(i: number, frontier: number): boolean {
        let claimed = this.pool.claims.known(i, this.kind)
        return claimed == null || claimed + (this.pool.policy.maxLagBlocks ?? 0) >= frontier
    }
}
