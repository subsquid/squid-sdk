/** Trinary health: `unknown` lets the first batch ship before any probe completes. */
export type Health = 'healthy' | 'unhealthy' | 'unknown'

export interface FallbackPolicy {
    /**
     * `eager` (default) proactively switches *up* to a recovered higher-preference source at a
     * batch boundary; `onFailureOnly` only ever switches on failure.
     */
    preferPrimary?: 'eager' | 'onFailureOnly'
    /**
     * How long a more-preferred source has to look able to continue the stream, without a break,
     * before eager switch-up moves to it: `healthy`, not kept away (`reclaimBackoffMs`), and its
     * last answered head within `maxLagBlocks` of the served frontier, at every batch boundary in
     * that time. A source that only just caught up (a dataset that advances in steps, an endpoint
     * that recovers and drops again) is watched first rather than taken at once, so a source that
     * falls back soon after costs no switch.
     *
     * A candidate's last answer is up to `headTtlMs` old, which on a fast chain can put it more than
     * `maxLagBlocks` below the frontier while the source keeps up. A candidate that fails on its
     * cached answer is therefore asked afresh, at most once per `headTtlMs`, and that verdict stands
     * until the next re-check.
     *
     * The same applies when a new stream starts (the batch processor opens one after every chain
     * reorganisation): a more-preferred source still on probation is avoided in favour of the
     * source the last stream drove, as long as that one is eligible. Failover is not delayed: a
     * stream whose source failed takes the next eligible source at once.
     *
     * `180_000` ms by default: more than `maxLagBlocks` (10) blocks of the slowest common block
     * time (12 s), so a dataset that lands a step at the chain head has fallen back out of reach
     * before it is reclaimed. `0` switches up as soon as a source qualifies.
     */
    switchUpProbationMs?: number
    /**
     * When every source is unavailable: `null` (default) polls indefinitely until one recovers
     * (the no-downtime goal); a finite value waits that long then throws `AllSourcesDownError`.
     */
    allDownTimeoutMs?: number | null
    /** Backoff between all-sources-down poll attempts. */
    allDownPollMs?: number
    /** Cooldown an `unhealthy` source waits before it returns to `unknown` and is re-probed. */
    cooldownMs?: number
    /**
     * `K` — consecutive failed liveness probes that flip a source `unhealthy`. Also how many times
     * `getHead()` asks the source the stream is reading before it asks the others: those requests
     * are not liveness probes (the source's batches are), but a head request that fails that many
     * times in a row is retried no further.
     */
    livenessFailThreshold?: number
    /** `M` — consecutive liveness passes (with capability confirmed) required to become `healthy`. */
    livenessRecoverThreshold?: number
    /**
     * Fail the active source over when the height it *claims* (its head endpoint) trails the best
     * height the other eligible sources claim by more than this many blocks (finalized heads on a
     * finalized stream). Claims are compared with claims: a stream that is behind only because its
     * consumer is slower than a healthy source never fails over.
     *
     * It applies only when the stream's *served* frontier (the last block it delivered) is itself
     * more than this many blocks below the others' best claim, so no extra request is made at the
     * tip, and only once the stream has read the active source to within this many blocks of its
     * own claim. A source that still has more than that to give keeps the stream: a historical
     * backfill reads it, a slow consumer works through it. A Portal dataset without real-time data,
     * or one that lags the chain head, is left as soon as the stream reaches its head. While the
     * stream is behind, the active source's claim is requested once per `headTtlMs`. When it is
     * unknown (its head request failed), no lag failover happens at that boundary; the staleness
     * trigger still applies.
     *
     * A claim is unverified, so this alone would keep a source that claims the tip but does not
     * deliver it. That case is covered by `paceWindowMs`.
     *
     * The same distance is the tolerance for eager switch-up: a candidate whose claim is more
     * than this below the served frontier is not reclaimed. `10` by default; `null` disables the
     * lag trigger and makes the switch-up tolerance 0.
     *
     * Known limits: it is checked at the batches the active source yields, so when that source's
     * head sits inside a gap between the configured query ranges (a source such as the Portal
     * drains the gap without yielding, and the head is then more than this beyond the last yielded
     * block), only the staleness trigger moves the stream, after `maxStalenessMs`; with that
     * disabled, the stream waits. It also needs a reference claim, so a standby whose head polls
     * keep exceeding `headPollTimeoutMs` cannot supply one.
     */
    maxLagBlocks?: number | null
    /**
     * On a finalized stream, how long the active source's claimed finalized height has to trail
     * the others' by more than `maxLagBlocks` before it is failed over. Finality advances in steps
     * (32-block epochs on Ethereum), and another source may claim a step a few seconds before the
     * active one; a source parked at its own finalized head stays behind. `60_000` ms by default; `0` fails over at once.
     * Unfinalized streams fail over at once.
     */
    finalizedLagGraceMs?: number
    /**
     * Fail the active source over when its next-batch request stays outstanding this long (the
     * source-pending clock — excludes time parked at `yield` awaiting the consumer), while another
     * source claims blocks the stream does not have yet. A source that keeps answering but does
     * not keep up is judged separately, see `paceWindowMs`.
     *
     * `180_000` ms by default; `null` disables the staleness trigger.
     */
    maxStalenessMs?: number | null
    /**
     * How much waiting on the active source makes one judged window of its pace. While the stream
     * stays more than `maxLagBlocks` behind the other sources' best claim, whatever height the
     * active source claims, the time the stream waits on it is added up, and each time it passes
     * this value the source's pace is judged. Source and consumer run one after the other, so the
     * source has to supply enough for the stream as a whole to outpace the chain: with an instant
     * consumer just over the chain's rate, with a consumer at twice the chain's rate twice that. A
     * consumer slower than `consumerHeadroom` times the chain's rate is not compensated for: the
     * source then only has to supply that multiple, and the consumer is reported as the
     * bottleneck. A slow consumer on its own therefore never fails a source over, and a historical
     * backfill that makes headway is left alone. A source found too slow is failed over, except
     * one that showed its pace earlier on the stream and is slower for a while
     * (`slowdownGraceMs`), and one with no better source to go to (`reclaimBackoffMs`). This also
     * needs `maxLagBlocks` to be set.
     *
     * Every judgement is logged with the rates it was made on (blocks per second: the source's
     * while waited on, the chain's, the consumer's, and what the source needed) and exported as
     * `metrics().pace` (the `_pace_verdict` and `_pace_blocks_per_second` gauges). A source failed
     * over this way carries the reason `no_delivery`, `slower_than_chain` or
     * `too_slow_for_pipeline`.
     *
     * The chain's growth is taken from freshly polled claims, so the standbys are polled on the
     * batch path when such a spell starts and when it is judged; these polls are bounded by
     * `headPollTimeoutMs` like any other, and count as liveness probes.
     *
     * Known limit: the waiting is added up per stream, and so is a source's shown pace. A consumer
     * that opens a new stream (the batch processor does after every chain reorganisation) starts
     * the count over, so on a chain that reorganises more often than this a source that delivers
     * too slowly can stay active.
     *
     * `180_000` ms by default; `null` turns the pace check off.
     */
    paceWindowMs?: number | null
    /**
     * How long a source that delivers blocks may be too slow before it is failed over for not
     * keeping up (see `paceWindowMs`), provided it was found fast enough earlier
     * on the stream: a stretch of heavy blocks can make it slower than the chain for a while with
     * nothing wrong with it, and the other sources are usually slower still. This holds with a
     * slow consumer too. A source that delivers nothing, or that has not shown its pace on this
     * stream (a stream that follows the tip, or starts behind on a source that cannot keep up),
     * gets no such allowance and is failed over after one `paceWindowMs` of waiting.
     *
     * `900_000` ms (15 minutes) by default; `0` fails a source over as soon as one
     * `paceWindowMs` of waiting finds it too slow.
     */
    slowdownGraceMs?: number
    /**
     * How fast the consumer is expected to be, as a multiple of the chain's block rate: the
     * headroom it needs to catch up after falling behind. Source and consumer run one after the
     * other, so the slower the consumer, the faster the source has to be for the stream to keep up
     * (see `paceWindowMs`). A consumer slower than this is not compensated for: the source then
     * only has to supply this multiple of the chain's rate, and the consumer is reported as the
     * stream's bottleneck (verdict `consumer_too_slow`, logged as a warning). Without such a floor,
     * a consumer close to the chain's rate would demand a source of any speed, and one slower than
     * the chain would fail every source over.
     *
     * Raise it to hold sources to a higher pace when the handler is known to be slow; a consumer
     * below it is worth fixing in any case. Must be greater than 1. `2` by default.
     */
    consumerHeadroom?: number
    /**
     * How long the fallback stays away from a source that was failed over for not delivering (see
     * `paceWindowMs`). Such a source still claims the tip, and a claim is all
     * eager switch-up can check, so without this it would be taken back as soon as its cooldown
     * ends and the stream would spend most of its time on it. The delay doubles each time the source fails
     * the same way again, up to `maxReclaimBackoffMs`, and starts over once the source, taken back,
     * has served for longer than it was kept away without being found too slow (in one spell,
     * which may span several streams). That holds in a backfill far behind the tip as much as
     * near it; time with no other source to compare against counts as such service.
     *
     * In that time the source is also avoided when a new stream starts or the stream fails
     * over, as long as another source is eligible. If no other source is, it is used at once.
     *
     * When every other source is being kept away like this, the active one is not failed over for
     * the same reason: the stream stays on whichever supplied blocks fastest instead of alternating
     * between sources that are all too slow.
     * `1_800_000` ms (30 minutes) by default; `0` takes the source back right after its cooldown.
     */
    reclaimBackoffMs?: number
    /**
     * The longest the fallback stays away from a source failed over for not delivering, however
     * often it failed that way (see `reclaimBackoffMs`, which doubles up to this). `28_800_000` ms
     * (8 hours, 16 times the default `reclaimBackoffMs`) by default.
     */
    maxReclaimBackoffMs?: number
    /** How often the staleness clock is checked while a request is outstanding. */
    freshnessTickMs?: number
    /** Max age of a cached per-source head before it is re-fetched for the lag reference. */
    headTtlMs?: number
    /**
     * Time-box each independent head poll. Because a head poll is `await`ed on the batch-critical
     * path (lag check, staleness hold, switch-up), an unbounded one lets a *sick standby* — TCP up
     * but not responding — stall an otherwise-healthy active source. A poll exceeding this counts as
     * a liveness failure for that source and returns no head. `500` ms by default; `null` disables
     * the guard and relies on the underlying client's own request timeout. The lag reference comes
     * from these polls, so raise it for a standby whose first request on a cold connection is
     * slower than that (public RPC endpoints often take 0.5 to 1 s).
     */
    headPollTimeoutMs?: number | null
    /**
     * Time-box the *active* source's `getHead()` / `getFinalizedHead()`, which the processor awaits
     * before every batch. Without it, a source that accepts the connection but never responds stalls
     * the processor forever and never fails over. A timeout counts as a liveness failure, so the
     * source is retried and failed over after `livenessFailThreshold` consecutive timeouts. Not
     * while its stream delivers (it has delivered on this stream and no request to it has been
     * outstanding for `maxStalenessMs`): then its batches are its liveness signal, a failing head
     * does not condemn it, and the other sources answer for it until a background request gets an
     * answer from its head again. If none of them can, the processor gets the highest head any
     * source has answered with; if none ever has, it waits as when every source is down.
     *
     * Deliberately separate from (and much larger than) `headPollTimeoutMs`: the active source's head
     * request queues behind its own in-flight batch requests, so a tight bound would fail over a
     * healthy-but-busy source. Keep it above the source client's own worst case so the client's
     * error normally fires first: for an RPC source built by a fallback builder, which does not
     * retry timeouts, a little over `requestTimeout`; with `retryTimeouts: true`,
     * `requestTimeout × (retryAttempts + 1)`.
     * This timeout does not cancel the request: one that never settles stays outstanding, and at
     * most three per source and head kind are (`MAX_UNSETTLED`); beyond that, head requests to the
     * source fail at once. Give a source's client a timeout of its own (`requestTimeout` above 0
     * for an RPC source).
     *
     * The lag trigger bounds its own requests for the active source's claim by this too. It waits
     * for one only when the source's last answer leaves the stream no backlog (or the source never
     * answered), so a backfill is not held up by a slow head, empty batches included; a claim is
     * cached for `headTtlMs` from when it was answered, and a failed answer is reused the same way.
     * `60_000` ms by default; `null` disables the guard.
     */
    activeHeadTimeoutMs?: number | null
    /**
     * Blocks ahead of the indexing frontier (last committed height) a capability probe targets, so
     * it verifies the source can serve the data it is *about* to read. `16` by default.
     */
    capabilityLookahead?: number
    /**
     * Blocks below the chain tip a capability probe is clamped to, so a caught-up source probes a
     * settled block rather than the reorg-prone/maybe-unpropagated tip. `16` by default.
     */
    capabilityTipMargin?: number
    /** Injectable clock (ms), for deterministic tests. Defaults to `Date.now`. */
    clock?: () => number
}

/** A policy with every option set, fixed once the fallback is built. */
export type ResolvedPolicy = Readonly<Required<FallbackPolicy>>

export const DEFAULT_POLICY: ResolvedPolicy = {
    preferPrimary: 'eager',
    switchUpProbationMs: 180_000,
    allDownTimeoutMs: null,
    allDownPollMs: 1000,
    cooldownMs: 30_000,
    livenessFailThreshold: 2,
    livenessRecoverThreshold: 3,
    maxLagBlocks: 10,
    finalizedLagGraceMs: 60_000,
    maxStalenessMs: 180_000,
    paceWindowMs: 180_000,
    slowdownGraceMs: 900_000,
    consumerHeadroom: 2,
    reclaimBackoffMs: 1_800_000,
    maxReclaimBackoffMs: 28_800_000,
    freshnessTickMs: 1000,
    headTtlMs: 5000,
    headPollTimeoutMs: 500,
    activeHeadTimeoutMs: 60_000,
    capabilityLookahead: 16,
    capabilityTipMargin: 16,
    clock: () => Date.now(),
}

/**
 * Whether each option's type admits `null` (there, `null` turns the guard off). Checked by the
 * compiler against `FallbackPolicy`: a new option has to be listed, and a wrong entry fails to
 * compile.
 */
const NULLABLE: {[K in keyof FallbackPolicy]-?: null extends FallbackPolicy[K] ? true : false} = {
    preferPrimary: false,
    switchUpProbationMs: false,
    allDownTimeoutMs: true,
    allDownPollMs: false,
    cooldownMs: false,
    livenessFailThreshold: false,
    livenessRecoverThreshold: false,
    maxLagBlocks: true,
    finalizedLagGraceMs: false,
    maxStalenessMs: true,
    paceWindowMs: true,
    slowdownGraceMs: false,
    consumerHeadroom: false,
    reclaimBackoffMs: false,
    maxReclaimBackoffMs: false,
    freshnessTickMs: false,
    headTtlMs: false,
    headPollTimeoutMs: true,
    activeHeadTimeoutMs: true,
    capabilityLookahead: false,
    capabilityTipMargin: false,
    clock: false,
}

/**
 * The policy with every option not given taken from {@link DEFAULT_POLICY}. An option left out or
 * `undefined` is not given; so is `null` (from an untyped caller) for an option whose type does
 * not admit it.
 */
export function resolvePolicy(p?: FallbackPolicy): ResolvedPolicy {
    let resolved: ResolvedPolicy = {...DEFAULT_POLICY}
    // Each known option by property access, so options defined on a prototype (getters) count too.
    for (let key of Object.keys(DEFAULT_POLICY) as (keyof FallbackPolicy)[]) {
        let value: unknown = p?.[key]
        if (value === undefined || (value === null && !NULLABLE[key])) continue
        ;(resolved as Record<string, unknown>)[key] = value
    }
    if (!(resolved.consumerHeadroom > 1)) {
        // At 1 or below, a consumer as slow as the chain would need an infinitely fast source.
        throw new RangeError(
            `fallback policy: consumerHeadroom must be greater than 1, got ${resolved.consumerHeadroom}`,
        )
    }
    return resolved
}

export class AllSourcesDownError extends Error {
    constructor(message = 'all fallback data sources are unavailable') {
        super(message)
        this.name = 'AllSourcesDownError'
    }
}
