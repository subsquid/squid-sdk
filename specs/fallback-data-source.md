---
id: FB
title: Fallback data source
status: descriptive
code: meta/squid-sdk/src/fallback, meta/squid-sdk/src/evm/fallback, meta/squid-sdk/src/solana/fallback
tests: meta/squid-sdk/src/fallback
verified-at: 7540e653
---

# Fallback data source: behavioural specification

`FallbackDataSource` (`@subsquid/squid-sdk/fallback`) is a `DataSource` made of an ordered list of
other data sources. It reads one of them at a time, moves to another when the one it reads fails,
falls behind or is too slow, and moves back when a more-preferred one has recovered. To its
consumer it is a single source.

This document records what the implementation does (`status: descriptive`, see
[`specs/README.md`](README.md) for what that means and for the conventions used here). Values that
the code also holds (policy defaults, metric names, constants) are compared with the code by
`meta/squid-sdk/src/fallback/spec.test.ts`.

Contents: [1 Scope](#1-scope) · [2 Terms](#2-terms) · [3 Interfaces](#3-interfaces) ·
[4 Policy](#4-policy) · [5 Streams](#5-streams) · [6 Driving a source](#6-driving-a-source) ·
[7 Selection](#7-selection) · [8 Health](#8-health) · [9 Capability probe](#9-capability-probe) ·
[10 Claims](#10-claims) · [11 The batch boundary](#11-the-batch-boundary) ·
[12 Lag trigger](#12-lag-trigger) · [13 Staleness trigger](#13-staleness-trigger) ·
[14 Pace check](#14-pace-check) · [15 Reclaim backoff](#15-reclaim-backoff) ·
[16 Switch-up](#16-switch-up) · [17 Head delegation](#17-head-delegation) ·
[18 A released stream](#18-a-released-stream) · [19 Failure causes](#19-failure-causes) ·
[20 Metrics](#20-metrics) · [21 Logs](#21-logs) · [22 Builders](#22-builders) ·
[23 Default timings](#23-default-timings) · [24 Documented limits](#24-documented-limits)

## 1 Scope

Covered: the `FallbackDataSource` class and everything it does at run time; the Prometheus sink;
the generic capability probe; the EVM and Solana fallback builders, as far as they decide how the
member sources are built.

Not covered: the member sources themselves (the Portal source, the RPC sources and their network
presets, validation and retries are specified only as what the builders pass to them); the batch
processor, beyond the calls it makes.

What the fallback does not do, by design:

- It does not compare the data of its sources. It detects a source that fails, stalls, lags or is
  slow; it cannot detect one that serves wrong content.
- It does not read two sources at once, and does not merge or deduplicate their output.
- It keeps no state between processes: health, claims and backoffs start over at construction.
- It runs no timer of its own except while a request to the active source is outstanding
  ([13](#13-staleness-trigger)) and while every source is down ([7](#7-selection)). Everything else
  happens at a batch boundary or inside a call from the consumer.

## 2 Terms

| Term | Meaning |
| --- | --- |
| **source**, **member** | One of the ranked data sources. Its **index** is its position in the list; a lower index is **more preferred**. Index 0 is the **primary**. |
| **consumer** | Whoever reads the fallback's stream and calls its head methods; usually the batch processor. |
| **kind** | `latest` or `finalized`: which of a source's two heads and two streams is meant. A stream from `getStream()` is of kind `latest`, one from `getFinalizedStream()` of kind `finalized`. |
| **stream** | One call of `getStream()` or `getFinalizedStream()` and the batches read from it. The **current** stream is the one being read; the **last** stream is the one started most recently, ended or not. |
| **active source** | The source the pool records as being driven. A source that is not active is a **standby**. |
| **served** | Delivered by a source as blocks of a batch. Verified by the data itself. |
| **claim**, **claimed height** | What a source answered to `getHead()` or `getFinalizedHead()`. Not verified. |
| **frontier** | The number (and hash) of the last block of the last non-empty batch the consumer has finished with; `from - 1` (and `parentHash`) before that. The stream resumes after it. |
| **delivered head** | The last block of the last non-empty batch handed to the consumer. It is ahead of the frontier while the consumer holds a batch. |
| **reference** | The highest claim, of the stream's kind, among the eligible sources other than the active one. |
| **delivery lag** | Reference minus frontier. |
| **health** | `unknown`, `healthy` or `unhealthy`, per source ([8](#8-health)). **Eligible** means not `unhealthy`. |
| **condemn** | Record a `stream` failure of the active source (which makes it `unhealthy`) and leave it. |
| **sweep** | One round of trying sources, from a failure until the next delivered batch ([7](#7-selection)). |
| **batch boundary** | The moment the consumer asks for the next batch after receiving one. |
| **kept away** | In reclaim backoff after a pace failure ([15](#15-reclaim-backoff)). |
| **probation** | The time a more-preferred source has to look able to continue the stream before it is switched up to ([16](#16-switch-up)). |
| **clock** | The policy's `clock` (milliseconds); every duration in this document is measured with it, except timers, which use the runtime's. |

## 3 Interfaces

### 3.1 What the fallback expects of a member source

**FB-SRC-1.** A member source is any implementation of `DataSource<B>`: `getHead()`,
`getFinalizedHead()`, `getStream(req)`, `getFinalizedStream(req)` and optionally
`getBlocksCountInRange(range)`. The fallback uses nothing else of it, and reads `source`, `name` and
`probeCapability` from the ranked entry each time it needs them, so they may be getters or methods
defined on a prototype.

Tests: `fallback.test.ts` › "reads the source, its name and its capability probe through getters and methods"

**FB-SRC-2.** The fallback relies on every member serving the same blocks for the same request, and
on a member honouring `parentHash`: a stream asked to start at `from` with a `parentHash` that is
not the hash of block `from - 1` on the member's chain fails with a `ForkException`. Neither is
checked.

Tests: `fallback.test.ts` › "propagates a fork that straddles a switch (new source disagrees at resume)"

**FB-SRC-3.** A member reports that it cannot serve by rejecting: a stream's `next()`, or a head
method, that rejects with anything but a `ForkException` is a failure of that member. A member that
neither answers nor rejects is handled by the fallback's own timeouts ([10](#10-claims),
[13](#13-staleness-trigger), [14](#14-pace-check)).

Tests: `fallback.test.ts` › "skips a source that fails immediately and uses the next";
`fallback-heads.test.ts` › "treats a head-fetch failure as liveness (a single blip does not condemn the source)"

**FB-SRC-4.** The fallback ends a member's stream by calling `return()` on its iterator, if it has
one, without waiting for the result and ignoring a rejection. A member's head request cannot be
cancelled: one that timed out stays outstanding until the member settles it.

Tests: `async.test.ts` › "swallows a rejecting return() without throwing";
`async.test.ts` › "tolerates an iterator without a return() method"

### 3.2 What the fallback offers its consumer

**FB-API-1.** Construction takes `sources` (at least one, else it throws), `getBlockRef` (the number
and hash of a block) and an optional `policy`. The order of `sources` is the order of preference.

Tests: `fallback.test.ts` › "drives the lowest-index source; standbys are untouched"

**FB-API-2.** `getStream(req)` and `getFinalizedStream(req)` return a stream of kind `latest` and
`finalized`. Creating one has no effect; it starts at its first `next()` ([5](#5-streams)).

Tests: `fallback-served-claimed.test.ts` › "reads one stream at a time"

**FB-API-3.** `getHead()` and `getFinalizedHead()` return a head as [17](#17-head-delegation) says.

Tests: `fallback-heads.test.ts` › "delegates to the active source and fails over on error"

**FB-API-4.** `getBlocksCountInRange(range)` returns the answer of the most-preferred member that
implements it, whatever its health, and `0` when none does.

Tests: none

**FB-API-5.** `metrics()` returns a snapshot ([20](#20-metrics)); `getMetricsSink()` returns a
Prometheus sink over it, which the batch processor registers by itself when it is given the
fallback.

Tests: `fallback.test.ts` › "reports the active source, switch count, and per-source health";
`../evm/fallback/builder.test.ts` › "exposes a metrics sink so the batch-processor auto-registers sqd_fallback_* gauges"

**FB-API-6.** `policy` holds the resolved policy. The deprecated members `health`, `activeIndex`,
`switchCount`, `lag`, `sourceLag`, `staleness`, `chainHead` and `chainStalled` read the same values
as `metrics()`.

Tests: `fallback.test.ts` › "keeps the deprecated getters and health field equal to metrics()"

**FB-API-7.** The fallback never changes a batch: the blocks and the `finalizedHead` a member yields
are what the consumer gets, in the same order. The `finalizedHead` of consecutive batches may
decrease across a switch.

Tests: `fallback.test.ts` › "forwards finalizedHead unchanged across a switch (no clamp)"

**FB-API-8.** The only errors a stream surfaces to its consumer are a member's `ForkException`, an
`AllSourcesDownError`, the one-stream-at-a-time error of [FB-STR-2], and whatever the consumer
passes to `throw()`. Head methods surface only `AllSourcesDownError`. Every other failure of a
member is absorbed.

Tests: `fallback.test.ts` › "propagates ForkException instead of switching";
`fallback.test.ts` › "throws AllSourcesDown after a finite timeout";
`fallback-heads.test.ts` › "throws AllSourcesDown after the timeout when every source fails its head fetch"

## 4 Policy

**FB-POL-1.** An option that is left out, or `undefined`, takes its default. `null` takes the
default too, except for the options whose type admits `null` (marked *nullable* below), where it
turns that guard off. Options are read by property access, so inherited ones count; unknown options
are ignored. The resolved policy is fixed at construction.

Tests: `policy.test.ts` › "undefined to the default, null as its type says, a value to itself";
`policy.test.ts` › "reads options defined on the prototype";
`policy.test.ts` › "ignores options it does not know";
`policy.test.ts` › "resolves a missing policy to the defaults, as a copy"

**FB-POL-2.** `consumerHeadroom` must be greater than 1; anything else (`NaN` included) throws a
`RangeError` at construction. No other option is validated.

Tests: `policy.test.ts` › "rejects consumerHeadroom %s"

<!-- spec:policy-defaults -->

| Option | Default | Nullable | Used in |
| --- | --- | --- | --- |
| `preferPrimary` | `'eager'` | no | [7](#7-selection), [16](#16-switch-up) |
| `switchUpProbationMs` | `180_000` | no | [7](#7-selection), [16](#16-switch-up) |
| `allDownTimeoutMs` | `null` | yes | [7](#7-selection), [17](#17-head-delegation) |
| `allDownPollMs` | `1000` | no | [7](#7-selection), [17](#17-head-delegation) |
| `cooldownMs` | `30_000` | no | [8](#8-health), [9](#9-capability-probe) |
| `livenessFailThreshold` | `2` | no | [8](#8-health), [17](#17-head-delegation) |
| `livenessRecoverThreshold` | `3` | no | [8](#8-health) |
| `maxLagBlocks` | `10` | yes | [12](#12-lag-trigger), [14](#14-pace-check), [16](#16-switch-up) |
| `finalizedLagGraceMs` | `60_000` | no | [12](#12-lag-trigger) |
| `maxStalenessMs` | `180_000` | yes | [13](#13-staleness-trigger), [17](#17-head-delegation) |
| `paceWindowMs` | `180_000` | yes | [14](#14-pace-check) |
| `slowdownGraceMs` | `900_000` | no | [14](#14-pace-check) |
| `consumerHeadroom` | `2` | no | [14](#14-pace-check) |
| `reclaimBackoffMs` | `1_800_000` | no | [15](#15-reclaim-backoff) |
| `maxReclaimBackoffMs` | `28_800_000` | no | [15](#15-reclaim-backoff) |
| `freshnessTickMs` | `1000` | no | [13](#13-staleness-trigger) |
| `headTtlMs` | `5000` | no | [10](#10-claims), [16](#16-switch-up) |
| `headPollTimeoutMs` | `500` | yes | [10](#10-claims) |
| `activeHeadTimeoutMs` | `60_000` | yes | [10](#10-claims), [17](#17-head-delegation) |
| `capabilityLookahead` | `16` | no | [9](#9-capability-probe) |
| `capabilityTipMargin` | `16` | no | [9](#9-capability-probe) |
| `clock` | `Date.now` | no | everywhere |

<!-- /spec:policy-defaults -->

Constants that are not options:

<!-- spec:constants -->

| Constant | Value | Meaning |
| --- | --- | --- |
| `MAX_UNSETTLED` | `3` | Head requests to one source and kind that may be unsettled at once ([FB-CLM-9]) |
| `REFUSAL_WARN_AFTER` | `3` | Refusals in a row after which a source is reported ([FB-DIA-6]) |
| `DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS` | `30_000` | `requestTimeout` of an `rpc` member built by a builder ([FB-BLD-5]) |
| `DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS` | `2` | `retryAttempts` of such a member |
| `DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE` | `[1000, 3000]` | `retrySchedule` of such a member |
| `DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS` | `5` | `http.retryAttempts` of a `portal` member built by a builder ([FB-BLD-6]) |

<!-- /spec:constants -->

## 5 Streams

**FB-STR-1.** A stream is its own async iterator, with `next()`, `return()` and `throw()`. Its
frontier starts at `req.from - 1` with hash `req.parentHash`.

Tests: `fallback-stream-release.test.ts` › "is its own iterator, with next(), return() and throw(), like the generator it replaced"

**FB-STR-2.** A fallback reads one stream at a time. A stream becomes the current stream at its
first `next()`. If another stream is current then, that `next()` rejects with an `Error` that says
how to end the previous stream, and the new stream is ended.

Tests: `fallback-stream-release.test.ts` › "refuses a new stream while the previous one has not been ended, and says how to end it";
`fallback-served-claimed.test.ts` › "reads one stream at a time"

**FB-STR-3.** A stream ends, and stops being current, when the active member's stream completes
([FB-DRV-9]), when it rejects ([FB-API-8]), or when the consumer calls `return()` or `throw(e)`
(`throw(e)` rejects with `e`). Leaving a `for await` loop calls `return()`. A stream whose iterator
is dropped without any of these stays current for good.

Tests: `fallback-stream-release.test.ts` › "reads a new stream once the previous one was ended with return()";
`fallback-stream-release.test.ts` › "reads a new stream after break"

**FB-STR-4.** `return()` ends the stream at once, also while a `next()` is waiting on a member that
does not answer: that `next()` then resolves with `done: true`, without waiting for the member. So
does a wait for any source to become eligible ([FB-SEL-9]). After a stream has ended, `next()`
resolves with `done: true`.

Tests: `fallback-stream-release.test.ts` › "ends a stream at once on return(), even while a next() waits on a stalled source";
`fallback-stream-release.test.ts` › "ends an ended stream's all-down wait at once, not after allDownPollMs"

**FB-STR-5.** When a stream ends, the fallback ends the stream of the member it was reading
([FB-SRC-4]) at once. A fallback used as a member of another fallback is therefore free for its
next stream as soon as the outer stream ends.

Tests: `fallback-stream-release.test.ts` › "ends a nested fallback at once when the outer stream is returned while stalled on it";
`fallback-stream-release.test.ts` › "lets a fallback nested in a fallback recover after the outer one abandons it"

**FB-STR-6.** These belong to one stream and start over with the next: the frontier, the served
height of each source, whether the driven source has delivered, the finalized lag timer
([FB-LAG-4]), the pace window and whether the source has shown its pace ([14](#14-pace-check)), the
standing re-checks of switch-up ([FB-SWU-4]), and the freshness gauges ([FB-MET-3]).

Tests: `fallback-freshness.test.ts` › "(h) re-arms lag per stream: a reused instance does not inherit";
`fallback-stream-release.test.ts` › "starts a new stream without the last stream's freshness gauges";
`fallback-served-claimed.test.ts` › "reports no served height on a new stream until it delivers"

**FB-STR-7.** These belong to the fallback and outlive a stream: each source's health, claims,
capability-probe schedule, probation, reclaim backoff and refusal count; which source is active and
which was driven last; the switch count.

Tests: `fallback-switch-up.test.ts` › "keeps a new stream on the source the last one drove while the more-preferred one is on probation";
`fallback-reclaim.test.ts` › "does not start a new stream on it while another source is available"

## 6 Driving a source

**FB-DRV-1.** When a stream starts, and each time it leaves a source, it picks a source
([7](#7-selection)), makes it the active one and opens that member's stream of the stream's kind
with `{from: frontier + 1, to: req.to, parentHash: <hash of the frontier block>}`.

Tests: `fallback.test.ts` › "resumes the next source from lastCommitted with no gap or dup"

**FB-DRV-2.** Making a source active that is not the one driven last increments the switch count,
starts a spell of good service for it ([FB-RCL-3]) and clears the stream's freshness gauges. The
first source ever driven is not a switch, and neither is returning to the source driven last after
a time with no active source. Becoming active resets the source's probation, and ends the finalized
lag timer and the pace state of the stream.

Tests: `fallback-freshness.test.ts` › "(g) resets freshness gauges on a switch (no stale lag from the old source)";
`fallback.test.ts` › "gives the next source its own finalized grace period";
`fallback.test.ts` › "opens a new starvation window, and reports no pace, after a switch"

**FB-DRV-3.** Each batch the active member yields is delivered to the consumer unchanged. On
delivery, before the consumer gets the batch: the member's health records a delivered batch
([FB-HLT-6]), its refusal count is reset, the sweep ends ([FB-SEL-5]), the stream counts the source
as having delivered, and, if the batch has blocks, its last block becomes the source's served
height and the stream's delivered head.

Tests: `fallback-served-claimed.test.ts` › "records the served height when a batch is delivered, before the consumer asks for more";
`fallback.test.ts` › "reaches healthy by serving batches, without the standby capability probe ever running"

**FB-DRV-4.** The frontier moves to the last block of a batch when the consumer asks for the next
one. A batch without blocks is delivered like any other and moves nothing.

Tests: `fallback-served-claimed.test.ts` › "records the served height when a batch is delivered, before the consumer asks for more";
`fallback-own-head.test.ts` › "does not treat a finality-only batch during catch-up as idle"

**FB-DRV-5.** At each batch boundary the stream judges whether to leave the active source
([11](#11-the-batch-boundary)); it never leaves one in the middle of a batch.

Tests: `fallback.test.ts` › "eager: reclaims the recovered higher-preference source at the next batch boundary"

**FB-DRV-6.** If opening the member's stream, or its `next()`, fails with anything but a
`ForkException`, the stream condemns the source with the classified error ([19](#19-failure-causes))
and continues with [FB-DRV-1]. The consumer sees no error, and no block twice or missing, given
[FB-SRC-2].

Tests: `fallback.test.ts` › "resumes the next source from lastCommitted with no gap or dup";
`fallback.test.ts` › "cascades through multiple failing sources"

**FB-DRV-7.** A `ForkException` from the active member rejects the consumer's `next()` unchanged
and ends the stream. The member's health is not affected, and the active source stays as it was.

Tests: `fallback.test.ts` › "propagates ForkException instead of switching"

**FB-DRV-8.** A member that disagrees with the frontier's hash when the stream resumes on it throws
a `ForkException` like any other ([FB-SRC-2]), which is handled by [FB-DRV-7]: the consumer rolls
back as for a reorganisation.

Tests: `fallback.test.ts` › "propagates a fork that straddles a switch (new source disagrees at resume)"

**FB-DRV-9.** When the active member's stream completes, the fallback's stream completes, whether
or not `req.to` was reached.

Tests: `fallback.test.ts` › "drives the lowest-index source; standbys are untouched"

**FB-DRV-10.** The stream does not look at the active source's health between batches. A source
that became `unhealthy` by another route (a head request, [FB-HED-3]) stays active, and is reported
as both, for as long as its stream delivers or until a trigger condemns it.

Tests: `fallback-heads.test.ts` › "still condemns the source by its head once its stream has gone quiet"

## 7 Selection

**FB-SEL-1.** A pick takes the most-preferred eligible source that is neither *skipped*
([FB-SEL-4]) nor *avoided* ([FB-SEL-2], [FB-SEL-3]); if there is none, the most-preferred eligible
source that is not skipped. A pick reads health only: no claim is consulted, so a pick can land on a
source whose head is far below the frontier.

Tests: `selection.test.ts` › "pick, nothing to avoid";
`fallback.test.ts` › "drives the lowest-index source; standbys are untouched"

**FB-SEL-2.** A source that is kept away ([15](#15-reclaim-backoff)) is avoided.

Tests: `selection.test.ts` › "always avoids a kept-away source";
`fallback-reclaim.test.ts` › "does not start a new stream on it while another source is available";
`fallback-reclaim.test.ts` › "still uses it when the other source fails"

**FB-SEL-3.** With `preferPrimary: 'eager'` and `switchUpProbationMs` above 0, while the source
driven last is eligible and not skipped, every source more preferred than it that has not served
its probation ([FB-SWU-6]) is avoided. In every other case (a failover from the source driven last,
no source driven yet, `preferPrimary: 'onFailureOnly'`, a probation of 0) none is avoided for
probation, and a pick takes the most-preferred eligible source. In particular, with
`'onFailureOnly'` a new stream starts on the most-preferred eligible source, which may differ from
the source the last stream drove.

Tests: `selection.test.ts` › "avoids the more-preferred sources still on probation while the last one is eligible";
`selection.test.ts` › "avoids none for probation in a failover, or without eager switch-up";
`fallback-switch-up.test.ts` › "keeps a new stream on the source the last one drove while the more-preferred one is on probation";
`fallback-switch-up.test.ts` › "does not delay a failover: a stream whose source failed takes a candidate on probation"

**FB-SEL-4.** A sweep is a set of skipped sources. A source the stream condemns is skipped for the
rest of the sweep. When switch-up chooses a target ([FB-SWU-7]), every source more preferred than
the target is skipped for the rest of the sweep.

Tests: `selection.test.ts` › "skips the condemned and the passed-over sources";
`fallback-own-head.test.ts` › "does not fall back to a source switch-up passed over when its target fails at once"

**FB-SEL-5.** A sweep ends, and nothing is skipped any more, when a batch is delivered, or when a
pick finds no source while something is skipped; in the latter case the pick is made once more.
Each stream starts with an empty sweep.

Tests: `selection.test.ts` › "forgets everything when it ends";
`fallback.test.ts` › "reaches the third source when each failure takes longer than the cooldown";
`fallback-reclaim.test.ts` › "still passes it over when a failover sweep starts again"

**FB-SEL-6.** At a cold start every source is `unknown`, so the first pick is the primary.

Tests: `fallback.test.ts` › "drives the lowest-index source; standbys are untouched"

**FB-SEL-7.** When a pick finds no source, the stream has no active source, its freshness gauges
are cleared, and it picks again every `allDownPollMs` until a source is eligible.

Tests: `fallback.test.ts` › "clears the active source while all sources are down (metrics report none active)";
`fallback.test.ts` › "clears the freshness gauges during an all-down gap"

**FB-SEL-8.** With `allDownTimeoutMs` set, a pick that has found no source for that long, counted
from the first failed pick of that wait, rejects with `AllSourcesDownError`. With `null` it waits
without limit.

Tests: `fallback.test.ts` › "throws AllSourcesDown after a finite timeout"

**FB-SEL-9.** A stream that ends while it waits for a source stops waiting at once and changes
nothing; in particular it does not clear the active source of the stream that follows.

Tests: `fallback-stream-release.test.ts` › "does not clear the next stream's active source from an ended stream's all-down wait";
`fallback-stream-release.test.ts` › "ends an ended stream's all-down wait at once, not after allDownPollMs"

## 8 Health

Each source has one health state, shared by both kinds and by every stream.

```mermaid
stateDiagram-v2
    [*] --> unknown
    unknown --> healthy: capability confirmed and\nlivenessRecoverThreshold passes in a row
    unknown --> unhealthy: stream failure, capability failure,\nor livenessFailThreshold liveness failures in a row
    healthy --> unhealthy: the same
    unhealthy --> unknown: cooldownMs after it became unhealthy\n(or after its last stream failure)
```

**FB-HLT-1.** A source starts `unknown`. Its capability counts as confirmed from the start if it has
no capability probe.

Tests: `health.test.ts` › "starts unknown";
`health.test.ts` › "promotes unknown → healthy after M liveness passes (no capability probe)"

**FB-HLT-2.** A source becomes `healthy` when its capability is confirmed and it has
`livenessRecoverThreshold` liveness passes in a row. The run of passes is broken by a liveness
failure and by becoming `unhealthy` or `unknown`.

Tests: `health.test.ts` › "promotes unknown → healthy after M liveness passes (no capability probe)";
`health.test.ts` › "with a capability probe, liveness alone is not enough"

**FB-HLT-3.** Liveness passes are: a delivered batch, and an answered head request made as a
standby poll or as a delegated head request ([FB-CLM-6]). A claim read from the cache is not a
pass.

Tests: `fallback.test.ts` › "eager: reclaims a recovered primary on its own — driven by the head-poll liveness probe";
`fallback-heads.test.ts` › "records a liveness pass on a successful head query, so non-consecutive blips do not condemn it"

**FB-HLT-4.** A `stream` failure makes the source `unhealthy` at once, and restarts the cooldown if
it already was `unhealthy`. A `capability` failure makes it `unhealthy` at once. A `liveness`
failure counts towards `livenessFailThreshold` failures in a row, which make it `unhealthy`; a
liveness pass ends the run. A `liveness` or `capability` failure of a source that is already
`unhealthy` changes nothing.

Tests: `health.test.ts` › "a stream error flips it unhealthy, and cooldown returns it to unknown";
`health.test.ts` › "K consecutive liveness fails flip it unhealthy";
`health.test.ts` › "a failed capability probe flips it unhealthy";
`health.test.ts` › "a stream error restarts the cooldown of an unhealthy source; liveness and capability failures do not"

**FB-HLT-5.** An `unhealthy` source becomes `unknown` once `cooldownMs` has passed since it became
`unhealthy` (or since its last `stream` failure). The change is made when the state is next read;
no timer runs. Passes and confirmations received while `unhealthy` are ignored.

Tests: `health.test.ts` › "a stream error flips it unhealthy, and cooldown returns it to unknown";
`health.test.ts` › "a single liveness pass does not reset the unhealthy cooldown";
`health.test.ts` › "a delivered batch does not revive an unhealthy source"

**FB-HLT-6.** A delivered batch confirms the source's capability and is a liveness pass. The
capability probe never runs for the active source, so the active source becomes `healthy` by
delivering `livenessRecoverThreshold` batches.

Tests: `health.test.ts` › "a delivered batch confirms capability as well as liveness";
`fallback.test.ts` › "reaches healthy by serving batches, without the standby capability probe ever running"

**FB-HLT-7.** A source with a capability probe loses its confirmation whenever it becomes
`unhealthy`: it becomes `healthy` again only after a new confirmation (a passed probe or a
delivered batch) and the passes of [FB-HLT-2].

Tests: `health.test.ts` › "a probed source cannot recover on liveness alone after going unhealthy — capability must be re-proved";
`health.test.ts` › "a probe-less source still recovers on liveness alone after cooldown"

**FB-HLT-8.** An `unhealthy` source carries the cause of the failure that made it so, or of its
last `stream` failure since; a source in any other state carries none.

Tests: `health.test.ts` › "keeps the cause of the failure that made it unhealthy"

**FB-HLT-9.** An `unhealthy` source is not asked for anything: it is not picked, not polled, not
probed, and its claims are left out of the reference. The exceptions are the active source
([FB-DRV-10]) and the last resort of head delegation ([FB-HED-8]).

Tests: none

## 9 Capability probe

**FB-CAP-1.** A source may have a capability probe: a function from a block height to a result that
is `ok` or carries a cause. The builders attach the generic probe of [FB-CAP-7] to every source
unless told otherwise ([FB-BLD-4]).

Tests: `builders.test.ts` › "attaches the capability probe to every source by default, with default options"

**FB-CAP-2.** A probe is started for a standby when all of these hold: a standby poll of it
([FB-CLM-6]) just returned a height (from the cache or from an answer); it has a probe; its
capability is not confirmed; no probe of it is running; it is not held back ([FB-CAP-5]); and its
last recorded claim of the stream's kind is an answer. The probe runs in the background; the stream
does not wait for it.

Tests: `fallback.test.ts` › "eager: invokes a recovered source capability probe and gates switch-up until it confirms";
`fallback-served-claimed.test.ts` › "fires no second capability probe for a source while one is in flight"

**FB-CAP-3.** The probed height is `min(frontier + capabilityLookahead, claim - capabilityTipMargin)`,
not below 0, where `claim` is the source's last claim of the stream's kind.

Tests: `fallback.test.ts` › "anchors the capability probe to the committed frontier during backfill (committed + lookahead)";
`fallback.test.ts` › "clamps the capability probe off the chain tip when caught up (head - tipMargin)"

**FB-CAP-4.** An `ok` result confirms the source's capability ([FB-HLT-2]). A result that is not
`ok` is a failure with the result's cause, or a `capability` failure of reason `unknown` if it has
none. A probe that throws, also synchronously, is a `liveness` failure if the error is transient
([FB-DIA-3]) and a `capability` failure otherwise. In every case the probe counts as finished.

Tests: `fallback.test.ts` › "labels a probe {ok:false}-without-cause failure as capability/unknown, not stale";
`fallback.test.ts` › "survives a capability probe that throws synchronously (fails as capability, flag not stranded)";
`fallback-probe.test.ts` › "treats a custom probe that throws a transient error as a liveness failure"

**FB-CAP-5.** After a probe failure whose cause is a `liveness` one, the source is not probed again
for `cooldownMs`; the failure counts towards `livenessFailThreshold` like a failed poll. Any other
probe failure makes the source `unhealthy` at once. A probe failure is a failure of a data request
for the refusal count ([FB-DIA-6]).

Tests: `fallback-probe.test.ts` › "keeps a rate-limited standby eligible, and probes it again only after cooldownMs";
`fallback-probe.test.ts` › "condemns a standby whose probe says it cannot serve the query";
`fallback-probe.test.ts` › "counts a rate-limited probe as a refusal of the stream's requests, unlike a head poll"

**FB-CAP-6.** A confirmed capability is not probed again until the source has been `unhealthy`.

Tests: none

**FB-CAP-7.** The generic probe (`makeCapabilityProbe`) reads one batch of the member's
`getStream({from: h, to: h})` (the `latest` stream, whatever the kind of the fallback's stream) and
ends that stream. The result is `ok` if a batch arrives, the stream completes, or it throws a
`ForkException`. If nothing arrives within `timeoutMs` (30 000 by default) the result is a
`capability` failure of reason `timeout`. A transient error ([FB-DIA-3]) is retried after each
pause of `retrySchedule` (`[1000, 5000]` by default); when the pauses are used up the result is a
`liveness` failure. Any other error, a timeout of a request included, is a `capability` failure and
is not retried.

Tests: `capability.test.ts` › "requests a one-block slice at the asked-for block and reports capable when it serves";
`capability.test.ts` › "reports capable when the slice is empty (served the query, nothing matched)";
`capability.test.ts` › "treats a ForkException as capable (served + reorg, not an inability to serve)";
`capability.test.ts` › "reports not-capable when the slice exceeds the probe timeout";
`capability.test.ts` › "retries a rate-limited slice and reports capable once it is served";
`capability.test.ts` › "reports a liveness failure, not a capability one, when the retries are used up";
`capability.test.ts` › "does not retry a request timeout: it is a capability failure, as before"

## 10 Claims

For each source and each kind the fallback keeps: the **last answer** (of the latest-started request
that was answered), the **last failure** (of the latest-started request that failed and records
failures), the **highest answer** ever, and the requests not yet settled. The **last claim** is
whichever of the last answer and the last failure belongs to the later-started request; a failure
is a claim of unknown height.

**FB-CLM-1.** A claim has two times: when its request started, and when its answer (or failure)
came. A failure has only the second.

Tests: `claims.test.ts` › "records when the request started, not when it was answered";
`claims.test.ts` › "stamps a failure with when it came, so a timeout is not stale the moment it is recorded"

**FB-CLM-2.** A *cached* read returns the last claim if it came less than `headTtlMs` ago, and makes
a request otherwise. With `headTtlMs: 0` every cached read makes a request.

Tests: `claims.test.ts` › "caches for headTtlMs with 'cached', and not at all with headTtlMs: 0";
`claims.test.ts` › "caches a slow answer from when it came, not from when it was asked"

**FB-CLM-3.** A read *since t* returns the last claim if its request started at or after `t`, and
makes a request otherwise. Two claims read since the same `t` describe the chain at about the same
moment; this is what the fallback uses wherever it compares claims of different sources and acts on
the difference.

Tests: `claims.test.ts` › "reuses a claim recorded at or after `since`, and requests an older one again";
`claims.test.ts` › "returns claims coeval with an earlier read when read with the same `since`"

**FB-CLM-4.** A recorded failure is returned by a read (as an unknown height) on the same terms as
an answer, so a failing head is not asked again before the failure has expired.

Tests: `claims.test.ts` › "failure until since passes it"

**FB-CLM-5.** The last answer is kept when a later request fails, and is replaced only by the
answer of a later-started request. The highest answer is never lowered. Results that arrive out of
order never replace the result of a later-started request; an answer replaces a failure of the same
request.

Tests: `claims.test.ts` › "keeps the last answered height when a later request fails";
`claims.test.ts` › "never lets an older request overwrite a newer one that settled first";
`claims.test.ts` › "keeps the highest answer through a lower answer and a failure, unlike the last answer";
`claims.test.ts` › "keeps a newer failure over an older answer, which still counts as the last answer"

**FB-CLM-6.** A request is made in one of three roles:

| Role | Who asks | Time limit | Liveness signal ([FB-HLT-3], [FB-HLT-4]) | A failure is |
| --- | --- | --- | --- | --- |
| standby poll | a stream, of a source it is not driving | `headPollTimeoutMs` | yes | recorded |
| active | a stream, of the source it drives; head delegation, of a delivering source; a background refresh | `activeHeadTimeoutMs` | no | recorded |
| delegated | head delegation, in every other case | `activeHeadTimeoutMs` | yes | not recorded; rethrown to head delegation |

A `null` time limit means the request is waited for as long as the member takes.

Tests: `claims.test.ts` › "liveness";
`claims.test.ts` › "a failure";
`claims.test.ts` › "bounds standby polls by headPollTimeoutMs and the others by activeHeadTimeoutMs";
`claims.test.ts` › "waits for the client with a null timeout";
`claims.test.ts` › "reads an active failure as unknown without reporting it"

**FB-CLM-7.** A request that exceeds its time limit fails for its caller with a timeout
([FB-DIA-2]); the request itself stays outstanding. If it is answered later, the answer is recorded
as the source's claim, with the time it came, and is not a liveness pass.

Tests: `claims.test.ts` › "records it as the source’s claim, without counting it for liveness";
`claims.test.ts` › "records the answer of a request a caller with a shorter timeout joined and gave up on"

**FB-CLM-8.** A caller does not send a request while it can join one: the newest unsettled request
that no caller has timed out on, that started at or after the caller's `t` (for a read since `t`),
and that has been outstanding for less than the caller's own time limit.

Tests: `claims.test.ts` › "lets callers join a request in flight instead of sending another";
`claims.test.ts` › "does not let a read coeval with an earlier one join a request sent before it";
`claims.test.ts` › "does not let a caller that gave up on a request join it again when it retries";
`claims.test.ts` › "joins an older live request when the newest was given up on";
`claims.test.ts` › "does not join a request older than the caller’s own timeout"

**FB-CLM-9.** At most `MAX_UNSETTLED` requests to one source and kind are unsettled at once. A
caller that would send another fails at once without sending; this is a liveness failure in the
roles that report liveness, and is not recorded as the source's last failure.

Tests: `claims.test.ts` › "keeps at most MAX_UNSETTLED requests a caller gave up on, until one of them settles";
`claims.test.ts` › "does not let a request refused at the bound hide a later answer of one still out"

**FB-CLM-10.** A *background refresh* sends a request in the active role and does not wait for it.
It sends nothing if the last claim is still cached, if there is a request to join, or at the bound
of [FB-CLM-9].

Tests: `claims.test.ts` › "refreshes in the background only when nothing cached or in flight";
`claims.test.ts` › "keeps room for a refresh after head delegation's two retries hang"

**FB-CLM-11.** The claims of the two kinds are separate; health is not ([8](#8-health)).

Tests: `claims.test.ts` › "keeps the two kinds apart"

**FB-CLM-12.** A *standby poll of a set of sources* reads the claim of each, in the standby role,
all at once, and waits for all of them. Each source that returned a height is then considered for
its capability probe ([FB-CAP-2]).

Tests: `lease.test.ts` › "records a probe for a standby that answered a poll, made when the calls are run";
`fallback-freshness.test.ts` › "a sick standby whose getHead hangs does not stall the healthy active source"

## 11 The batch boundary

**FB-BND-1.** At a batch boundary the stream does the following, in this order, and stops at the
first step that condemns the active source:

1. If `maxLagBlocks` is set: read the reference from cached standby polls of every eligible source
   other than the active one ([FB-CLM-12]); the reference is the highest height returned, and
   unknown if none is. Update the lag and chain-head gauges ([FB-MET-3]).
2. If `maxLagBlocks` is set: the lag trigger ([12](#12-lag-trigger)).
3. If `maxLagBlocks` is set: the pace check ([14](#14-pace-check)).
4. With `preferPrimary: 'eager'`: switch-up ([16](#16-switch-up)).

With `maxLagBlocks: null` steps 1 to 3 are skipped and an open pace window is closed.

Tests: `fallback-freshness.test.ts` › "(f) thresholds disabled: neither lag nor staleness fires";
`fallback-own-head.test.ts` › "does not ask the active source for its head when the lag trigger is disabled"

**FB-BND-2.** Everything a boundary changes in the fallback's shared state (health, the active
source, probation, reclaim backoff) it changes in one step, after all its requests have been
answered. Capability probes, background refreshes, pace reports and log lines of the boundary are
made right after that step.

Tests: `fallback-stream-release.test.ts` › "does not act on a boundary verdict that comes after the stream was ended";
`deferred-calls.test.ts` › "records calls, and makes them in order when run"

**FB-BND-3.** The time a boundary takes is not the consumer's time ([FB-PAC-2]). Of that time, only
the wait for the active source's own claim ([FB-LAG-6]) is counted as waiting on the source.

Tests: `fallback-active-head.test.ts` › "counts the boundary's wait for the source's head as time waited on the source"

## 12 Lag trigger

**FB-LAG-1.** The lag trigger condemns the active source, with reason `lag`, when all of these hold
at a boundary, with `L = maxLagBlocks`:

- the reference is known and `reference - frontier > L`;
- the active source's claim is known and `claim - frontier <= L` (the stream has read what the
  source claims);
- `reference - claim > L`.

Tests: `lag.test.ts` › "judgeLag";
`fallback-freshness.test.ts` › "(a) lag: fails over once it falls behind the independent head (after arming at the tip)";
`fallback-own-head.test.ts` › "fails over once the stream has read a lagging primary to within maxLagBlocks of its head";
`fallback-own-head.test.ts` › "fails over on lag as soon as the stream has read a source that lags but keeps advancing"

**FB-LAG-2.** It follows that the lag trigger never fires: in a backfill, while the source claims
more than `L` blocks beyond the frontier; when only the consumer is slow (the source claims the
tip); with a single source, or while every other source is `unhealthy` or has no known claim.

Tests: `fallback-freshness.test.ts` › "(b) historical sync: a huge lag during backfill never fails over (never armed)";
`fallback-served-claimed.test.ts` › "keeps a healthy primary when only the consumer is slow";
`fallback-own-head.test.ts` › "keeps a lagging source while the stream works through a backlog on it";
`fallback-own-head.test.ts` › "does not ask the only source for its head: there is nothing to fail over to"

**FB-LAG-3.** While the active source's claim is unknown, the lag trigger does not fire.

Tests: `fallback-served-claimed.test.ts` › "does not fail over on lag while the active source's claim is unknown"

**FB-LAG-4.** On a `finalized` stream with `finalizedLagGraceMs` above 0, the conditions of
[FB-LAG-1] have to hold at boundaries for `finalizedLagGraceMs`: the timer starts at the first
boundary where they hold and the source is condemned at the first boundary, at least that long
after, where they still hold. A boundary where the active claim is unknown leaves the timer running;
a boundary with any other outcome (the conditions do not hold, or there is no reference) stops it.
On a `latest` stream, and with `finalizedLagGraceMs: 0`, the source is condemned at the first
boundary.

Tests: `fallback-own-head.test.ts` › "fails a parked finalized stream over only once the lag outlasts finalizedLagGraceMs";
`fallback-own-head.test.ts` › "keeps a finalized primary through a finality step another source reported first";
`fallback-own-head.test.ts` › "keeps the grace timer through transient failures of the idle confirmation";
`fallback-own-head.test.ts` › "starts a new grace period after the lag reference was unavailable"

**FB-LAG-5.** The active source's claim is read only when `reference - frontier > L`. Within that
distance no request is made to the active source's head.

Tests: `fallback-own-head.test.ts` › "does not ask the active source for its head once the lag trigger is armed";
`fallback-own-head.test.ts` › "does not ask the only source for its head: there is nothing to fail over to"

**FB-LAG-6.** When the active source's claim is needed, it is obtained as follows, with `A` the
source's last answer of the stream's kind, however old:

1. `A` is known and `A - frontier > L` (a backlog): the claim is `A`, and nothing is waited for. If
   the batch just consumed had no blocks, a background refresh is made ([FB-CLM-10]).
2. The source has never answered and its last request failed: the claim is unknown, nothing is
   waited for, and a background refresh is made.
3. Otherwise the boundary waits for a cached read in the active role ([FB-CLM-2], [FB-CLM-6]). If
   the conditions of [FB-LAG-1] hold with that claim, it reads the claim again since the instant
   the boundary began reading the reference ([FB-CLM-3]) and judges by that.

Tests: `fallback-active-head.test.ts` › "asks it once in a backfill, however slow its head";
`fallback-active-head.test.ts` › "does not hold a backfill for a head that keeps failing (real time)";
`fallback-active-head.test.ts` › "still asks it once the stream has read the source to within maxLagBlocks of its last answer";
`fallback-active-head.test.ts` › "notices a source rolled back below its last answer, from the background request";
`fallback-active-head.test.ts` › "does not hold empty batches for a slow head that has never answered (real time)";
`fallback-served-claimed.test.ts` › "refreshes a cached active claim before acting on a deficit against a fresher standby claim";
`fallback-own-head.test.ts` › "asks the active source for its head once per headTtlMs while the stream works through it"

**FB-LAG-7.** The lag trigger keeps no state from one boundary to the next, other than the timer of
[FB-LAG-4]: a source that was left for lag can be backfilled from again by the same stream.

Tests: `fallback-own-head.test.ts` › "lets the next source backfill after leaving an idle one (the idle signal is not latched)"

## 13 Staleness trigger

**FB-STL-1.** While a `next()` to the active member is outstanding and `maxStalenessMs` is set, the
stream checks every `freshnessTickMs` how long it has waited, and reports that time as the
staleness gauge. The time the consumer holds a batch is not counted: the clock starts when the
request is sent.

Tests: `fallback-freshness.test.ts` › "(e) slow-handler immunity: a slow downstream consumer does not mark the source stale"

**FB-STL-2.** When the wait exceeds `maxStalenessMs`, the stream makes a cached standby poll of
every eligible source other than the active one ([FB-CLM-12]). If the highest height returned is
above the frontier, the stream condemns the active source with reason `stale` and abandons the
request. There is no tolerance: one block above the frontier is enough, and `maxLagBlocks` plays no
part.

Tests: `fallback-freshness.test.ts` › "(c) staleness: fails over a stalled source when a fresher source is ahead"

**FB-STL-3.** Otherwise (no other source claims a block above the frontier, or none has a known
claim) the stream keeps waiting on the active source, sets the chain-stalled gauge, and starts the
count of [FB-STL-1] over: the next check comes `maxStalenessMs` later. This repeats for as long as
the request is outstanding.

Tests: `fallback-freshness.test.ts` › "(d) global stall: no fresher source → holds + flags chainStalled, no churn";
`fallback-freshness.test.ts` › "(d2) global stall: keeps probing the held source, and recovers when one becomes fresher"

**FB-STL-4.** When the request ends, however it ends, the staleness gauge is 0 and the chain-stalled
gauge is off.

Tests: `fallback-freshness.test.ts` › "(c2) staleness: reads 0 as soon as the stream leaves a stale source, before the next one starts";
`fallback-freshness.test.ts` › "(d3) global stall: the hold ends when the held source delivers, and its gauges reset"

**FB-STL-5.** With `maxStalenessMs: null` the stream waits for the member without checking, and
both gauges stay off.

Tests: `fallback-freshness.test.ts` › "(d4) with the staleness trigger disabled, a long wait reports no staleness and no stall"

**FB-STL-6.** The staleness trigger does not depend on `maxLagBlocks`, and applies to both kinds of
stream alike.

Tests: `fallback-freshness.test.ts` › "(c) staleness: fails over a stalled source when a fresher source is ahead"

Note: every batch, an empty one included, ends the outstanding request, so a member that keeps
yielding without making progress is not seen by this trigger; the pace check covers it.

## 14 Pace check

The pace check decides whether the active source supplies blocks fast enough for the stream to
keep up with the chain, from served heights and time alone. It needs `maxLagBlocks` and
`paceWindowMs`; with `paceWindowMs: null` it is off.

**FB-PAC-1.** A *window* is open while the stream stays more than `maxLagBlocks` behind the
reference. It records when it opened, the frontier and the reference then, the time since spent
waiting on the source, and the time since spent in the consumer.

Tests: `starvation.test.ts` › "adds up waiting and consumer time, and is due past the limit"

**FB-PAC-2.** For each batch, the time *waiting on the source* is the time from the request to the
member until the batch arrived, plus the time head requests through the fallback took while the
consumer held the batch ([FB-HED-9]), plus the boundary's wait for the active source's claim
([FB-BND-3]). The *consumer's time* is the time from handing the batch over until the consumer
asked for the next one, less those head requests.

Tests: `fallback-head-wait.test.ts` › "charges a slow head to the source, not to an instant consumer";
`fallback-starvation-claims.test.ts` › "does not count the time of its own head requests as the consumer's";
`fallback-active-head.test.ts` › "counts the boundary's wait for the source's head as time waited on the source"

**FB-PAC-3.** At a boundary, with the delivery lag `d` computed from the cached reference
([FB-BND-1]):

- no window is open and `d` is unknown or at most `maxLagBlocks`: nothing happens;
- no window is open and `d > maxLagBlocks`: the *exact lag* is read (below); if it is above
  `maxLagBlocks` a window opens, with no time counted yet;
- a window is open: the batch's times are added to it. Then, if `d > maxLagBlocks` and the waiting
  time in the window is at most `paceWindowMs`, nothing more happens. Otherwise the exact lag is
  read; if it is unknown or at most `maxLagBlocks` the window closes and the pace report is
  cleared; else, if the waiting time exceeds `paceWindowMs`, the window is judged ([FB-PAC-5]).

The *exact lag* is the delivery lag against a standby poll made since now ([FB-CLM-3]) of every
eligible source other than the active one; it also updates the lag and chain-head gauges.

Tests: `fallback-starvation-backlog.test.ts` › "starts over when the stream gets back within maxLagBlocks of the tip";
`fallback-starvation-claims.test.ts` › "does not let a cached claim close the window while the stream is still behind";
`fallback-starvation-claims.test.ts` › "opens the window on the lag as it is after its own head request, not before";
`fallback-starvation-claims.test.ts` › "reports the lag it acts on, not the one a cached claim suggests";
`fallback-starvation.test.ts` › "judges the pace every paceWindowMs of waiting, whatever maxStalenessMs is"

**FB-PAC-4.** A judgement compares, over the window: `a`, the blocks the frontier advanced; `g`, the
blocks the reference advanced (0 if it went down); `w`, the waiting time; `c`, the consumer's time;
`T`, the time since the window opened; `H = consumerHeadroom`. All comparisons are exact (in
integers):

- the consumer is *too slow* when `g > 0` and `a / c < H * g / T`;
- the source is *fast enough* when, with a consumer that is too slow, `a / w > H * g / T`, and
  otherwise `a / (w + c) > g / T`;
- a source that is not fast enough has a *shortfall*: `no_delivery` if `a = 0`; else
  `slower_than_chain` if `a / w <= g / T`; else `too_slow_for_pipeline`.

A source exactly as fast as needed is not fast enough. When the chain did not grow (`g = 0`), a
source that delivered at least one block is fast enough and one that delivered none is not.

Tests: `pace.test.ts` › "assessPace";
`starvation.test.ts` › "judges with the consumer time and the headroom";
`fallback-starvation.test.ts` › "fails over a source that is faster than the chain but too slow for the consumer";
`fallback-starvation.test.ts` › "fails over a source below twice the chain's rate when the consumer is slower than that"

**FB-PAC-5.** A judged window has one of five verdicts:

| Verdict | When | What follows |
| --- | --- | --- |
| `keeping_up` | fast enough, consumer not too slow | the source has *shown its pace* on this stream; a new window opens |
| `consumer_too_slow` | fast enough, consumer too slow | the same |
| `slowdown_allowed` | not fast enough; `a > 0`; the source has shown its pace on this stream; and the waiting time of this window and of the windows right before it that were not fast enough is at most `slowdownGraceMs` | a new window opens, carrying that waiting time |
| `no_better_source` | not fast enough, no allowance, and [FB-PAC-7] finds nothing better | a new window opens, carrying that waiting time |
| `failed_over` | not fast enough, no allowance, and [FB-PAC-7] finds something to go to | the source is condemned with its shortfall as the reason, and is kept away ([15](#15-reclaim-backoff)) |

A new window opens at the frontier and the exact lag of the judging boundary.

Tests: `fallback-starvation.test.ts` › "fails over a primary that claims the tip but only yields empty batches";
`fallback-starvation.test.ts` › "fails over a primary that claims the tip but delivers slower than the chain grows";
`fallback-starvation-backlog.test.ts` › "keeps a primary that is working through a backlog and getting closer to the tip";
`fallback-slow.test.ts` › "stays on a source that crosses a short stretch where it is slower than the chain";
`fallback-slow.test.ts` › "fails over a source that made headway and then stays slow, once the allowance is used up";
`fallback-slow.test.ts` › "gives no allowance to a source that delivers nothing"

**FB-PAC-6.** A slow consumer alone never condemns a source: with a consumer slower than
`consumerHeadroom` times the chain's rate, a source that supplies more than that multiple of the
chain's rate is fast enough, and the verdict is `consumer_too_slow`.

Tests: `fallback-starvation.test.ts` › "keeps a primary that the consumer waits on a little, when the consumer takes most of the time";
`fallback-starvation-claims.test.ts` › "fails over a source slower than the chain even when the consumer is slower still";
`fallback-slow.test.ts` › "allows a slowdown also while a slow consumer keeps the stream falling behind"

**FB-PAC-7.** For a source found not fast enough, without an allowance, the other eligible sources
are examined:

- if any of them is not kept away: `failed_over`;
- if all are kept away (or there is none), and some supplied blocks faster, when they last failed
  the pace check, than the active source did in this window: `failed_over`, and the fastest of them
  stops being kept away at once;
- otherwise: `no_better_source`.

The rate compared is `a / w`.

Tests: `reclaim.test.ts` › "afterTooSlow";
`fallback-slow.test.ts` › "does not alternate through a long stretch where every source is slower than the chain";
`fallback-slow.test.ts` › "goes back to the best of three sources when none keeps up, wherever it is ranked";
`fallback-slow.test.ts` › "stays on the source that loses ground more slowly when none keeps up"

**FB-PAC-8.** Every window that finds the source not fast enough, whatever its verdict, ends the
source's spell of good service ([FB-RCL-3]).

Tests: `fallback-reclaim.test.ts` › "counts short spells behind the tip as good service when none is judged too slow"

**FB-PAC-9.** The window closes, and the pace the source has shown is forgotten, when the stream
moves to another source. The window closes when the stream is found within `maxLagBlocks` of the
exact reference, or without one. A new stream starts without a window and with no pace shown.

Tests: `fallback.test.ts` › "opens a new starvation window, and reports no pace, after a switch";
`fallback-starvation-backlog.test.ts` › "reports the pace while the stream is behind, and nothing once it is back near the tip"

**FB-PAC-10.** The pace check does not use the active source's claim, and works while that claim is
unknown; it does not depend on `maxStalenessMs`.

Tests: `fallback-starvation-backlog.test.ts` › "also covers a primary whose claim is unknown";
`fallback-starvation.test.ts` › "stays on with the staleness trigger disabled";
`fallback-starvation.test.ts` › "is off with paceWindowMs: null"

## 15 Reclaim backoff

A source condemned by the pace check still claims the tip, so its claim cannot tell when it is
worth returning to. The fallback stays away from it for a time instead.

**FB-RCL-1.** When the pace check condemns a source, the source is kept away for a delay:
`reclaimBackoffMs` after a first failure, and twice the previous delay after a repeat, up to
`maxReclaimBackoffMs`. With `reclaimBackoffMs: 0` it is not kept away.

Tests: `reclaim.test.ts` › "keeps the source away for the base delay after a first failure";
`reclaim.test.ts` › "doubles the delay on repeats, up to the cap";
`reclaim.test.ts` › "takes the source back at once with a base delay of 0";
`fallback-reclaim.test.ts` › "stops doubling the delay at maxReclaimBackoffMs"

**FB-RCL-2.** A failure is a first failure if the source has never failed this way, or if, since
its previous such failure, it had one unbroken spell of good service longer than the delay then
applied. Otherwise it is a repeat.

Tests: `fallback-reclaim.test.ts` › "doubles the delay each time the source fails the same way again";
`fallback-reclaim.test.ts` › "starts from the base delay again after the source has kept up for as long as it was kept away";
`reclaim.test.ts` › "does not carry a spell over a failure"

**FB-RCL-3.** A spell of good service starts when the source becomes active and was not the source
driven last ([FB-DRV-2]), and at the judgement of each window that finds it not fast enough
([FB-PAC-8]); it runs until the opening of the next window that finds it not fast enough. It continues across streams on
the same source, and time without a reference, or within `maxLagBlocks` of it, counts.

Tests: `fallback-reclaim.test.ts` › "adds up good service across streams of";
`fallback-reclaim.test.ts` › "counts time without a reference as good service";
`reclaim.test.ts` › "starts the spell again when taken back"

**FB-RCL-4.** While a source is kept away: it is avoided by picks ([FB-SEL-2]); it is not a
switch-up candidate ([FB-SWU-1]); head delegation asks it after the sources that are not kept away
([FB-HED-6]); and it counts as "nothing better" for [FB-PAC-7]. Being kept away is independent of
health: the source is also `unhealthy` for `cooldownMs` after it was condemned.

Tests: `fallback-reclaim.test.ts` › "does not go back to it as soon as its cooldown ends (default policy)";
`fallback-reclaim.test.ts` › "takes it back right after the cooldown with reclaimBackoffMs: 0"

**FB-RCL-5.** Only the pace check keeps a source away. A source condemned for an error, for lag or
for staleness is not kept away.

Tests: none

## 16 Switch-up

Switch-up moves a stream from the active source to a more-preferred one at a batch boundary. It
exists only with `preferPrimary: 'eager'`.

**FB-SWU-1.** The *candidates* at a boundary are the sources more preferred than the active one that
are `healthy` and not kept away. An `unknown` source is never a candidate.

Tests: `selection.test.ts` › "switchUpCandidates";
`fallback.test.ts` › "eager: invokes a recovered source capability probe and gates switch-up until it confirms"

**FB-SWU-2.** At each boundary the stream first makes a cached standby poll of every eligible source
more preferred than the active one ([FB-CLM-12]). This is what lets a recovered source collect the
liveness passes and the capability confirmation it needs to become `healthy`, also with
`maxLagBlocks: null`. With the primary active there is nothing to poll.

Tests: `fallback.test.ts` › "eager: reclaims a recovered primary on its own — driven by the head-poll liveness probe"

**FB-SWU-3.** A candidate *can continue the stream* when one of these holds, with `L = maxLagBlocks`
(0 if `null`):

- it has never answered a head request of the stream's kind;
- its last answer `A`, however old, satisfies `A + L >= frontier`;
- its last re-check ([FB-SWU-4]) found that it could, less than `headTtlMs` ago.

The outcome of the candidate's last request is not what counts: a failed poll does not hide an
older answer that is too low.

Tests: `fallback-switch-up.test.ts` › "judges a candidate by its last answered head when its latest head request failed";
`fallback-own-head.test.ts` › "does not switch back up to a recovered primary whose head is behind the frontier";
`fallback-own-head.test.ts` › "reclaims a recovered primary that trails the frontier by less than maxLagBlocks"

**FB-SWU-4.** A candidate whose last answer alone says it cannot continue is *re-checked*: polled
since now ([FB-CLM-3]) in the standby role, at most once per `headTtlMs` per candidate and stream.
The re-check finds that it can continue if the poll returns a height `h` with `h + L >= frontier`.
The finding stands for `headTtlMs`.

Tests: `fallback-switch-up.test.ts` › "re-checks a candidate whose cached claim is too old to qualify, and reclaims it";
`fallback-switch-up.test.ts` › "keeps a re-check verdict until the next one is due, so probation runs through";
`fallback-switch-up.test.ts` › "re-checks at most once per headTtlMs"

**FB-SWU-5.** At each boundary, each candidate's probation records whether it can continue the
stream. Probation starts at the first boundary that finds it can, and starts over when a boundary
finds it cannot, when the source becomes `unhealthy`, and when it becomes the active source.

Tests: `probation.test.ts` › "starts over when a boundary finds it unable, or on reset";
`fallback-switch-up.test.ts` › "starts the probation over when the candidate falls back during it"

**FB-SWU-6.** A source has *served its probation* when its probation started at least
`switchUpProbationMs` ago and has not started over since. Probation is measured in time since it
started, not in boundaries: it is not interrupted by a time without boundaries, nor by the source
ceasing to be a candidate without becoming `unhealthy`.

Tests: `probation.test.ts` › "is served once the source has been seen able for the whole probation";
`fallback-switch-up.test.ts` › "reclaims a candidate only once it has qualified for switchUpProbationMs without a break"

**FB-SWU-7.** The stream switches up to the most-preferred candidate that can continue the stream
and has served its probation: every source more preferred than that target is skipped for the rest
of the sweep ([FB-SEL-4]), the stream leaves the active source without condemning it, and the next
pick lands on the target. With `switchUpProbationMs: 0` a candidate qualifies at the first boundary
that finds it able.

Tests: `fallback-switch-up.test.ts` › "switches up at once with switchUpProbationMs: 0";
`fallback-own-head.test.ts` › "switches up to a caught-up source even when a more-preferred one is behind";
`fallback.test.ts` › "eager: reclaims the recovered higher-preference source at the next batch boundary"

**FB-SWU-8.** If the target fails before delivering, the stream moves on in the same sweep: the
sources passed over for the target stay skipped, so the stream returns to a less-preferred source,
normally the one it left.

Tests: `fallback-own-head.test.ts` › "does not fall back to a source switch-up passed over when its target fails at once"

**FB-SWU-9.** With `preferPrimary: 'onFailureOnly'` a stream never leaves its source at a boundary
for a more-preferred one, and makes none of the polls of [FB-SWU-2] and [FB-SWU-4]. The choice of
the source a new stream starts on is not affected by this ([FB-SEL-3]).

Tests: `fallback.test.ts` › "onFailureOnly: does not switch up; the active source keeps serving"

**FB-SWU-10.** A boundary that condemns the active source (for lag or pace) does not consider
switch-up.

Tests: none

## 17 Head delegation

**FB-HED-1.** A head request asks a source for its claim of the requested kind and returns the
answer; the answer is recorded as that source's claim ([10](#10-claims)). Which source is asked
depends on whether a stream is *delivering*.

Tests: `fallback-heads.test.ts` › "delegates to the active source and fails over on error"

**FB-HED-2.** A stream is *delivering* when it is the current stream, the source it drives has
delivered a batch since the stream took it, and either `maxStalenessMs` is `null`, or no request to
that source is outstanding, or the outstanding one has been so for less than `maxStalenessMs`. The
time the consumer holds a batch does not end it.

Tests: `fallback-heads.test.ts` › "keeps it while a slow consumer holds each batch for longer than maxStalenessMs";
`fallback-heads.test.ts` › "does not treat the source of a stream that has ended as delivering";
`fallback-heads.test.ts` › "still condemns the source by its head once its stream has gone quiet"

**FB-HED-3.** *Not delivering.* The active source, if there is one and while it is eligible, is
asked in the delegated role ([FB-CLM-6]) and its answer returned. A failure is a liveness failure
of it, and it is asked again until an answer comes or it is `unhealthy`. From then on, and when
there is no active source, the request picks sources as [7](#7-selection) does, with a sweep of its
own in which a source is skipped once it is `unhealthy`, and asks each in the delegated role in the
same way. A head request never changes which source is active.

Tests: `fallback-heads.test.ts` › "fails a hung active head over only after livenessFailThreshold consecutive timeouts";
`fallback-heads.test.ts` › "a single active-head timeout followed by a response does not fail the source over";
`fallback-heads.test.ts` › "reaches a healthy third source past two hung ones even when the timeout outlasts the cooldown";
`fallback-own-head.test.ts` › "reports the head of the source the stream is driving, not of a recovered parked primary";
`fallback-own-head.test.ts` › "retries the streaming source through a head blip instead of reporting the parked primary"

**FB-HED-4.** In the case of [FB-HED-3], when no source is eligible the request waits as
[FB-SEL-7] and [FB-SEL-8] say, and rejects with `AllSourcesDownError` after `allDownTimeoutMs`.
While it waits and no stream is current, the fallback has no active source and the last stream's
freshness gauges are cleared; while a stream is current, neither is touched.

Tests: `fallback-heads.test.ts` › "throws AllSourcesDown after the timeout when every source fails its head fetch";
`fallback-heads.test.ts` › "a head request that finds every source down leaves the stream being read its active source";
`fallback-heads.test.ts` › "reports no active source once the stream ends while a head request waits for any source";
`fallback.test.ts` › "clears the last stream's freshness gauges when head delegation finds every source down"

**FB-HED-5.** *Delivering.* The driven source is asked first, in the active role, so its failures
are not liveness failures: up to `livenessFailThreshold` times, until it answers. If its last
request of that kind failed, it is not asked at all; a background refresh is made instead
([FB-CLM-10]). Its answer is returned if it is not below the *served floor* ([FB-HED-7]).

Tests: `fallback-heads.test.ts` › "keeps a source whose head fails healthy and active while its stream delivers";
`fallback-heads.test.ts` › "does not make the processor wait on a head it has given up on (real time)";
`fallback-heads.test.ts` › "asks the source again once a background request gets an answer from its head";
`fallback-heads.test.ts` › "does not take the streaming source's own head when it is below what it delivered"

**FB-HED-6.** *Delivering*, and the driven source gave no acceptable answer: the other eligible
sources are asked in the delegated role, those not kept away first and otherwise in order of
preference, and the first answer that is not below the served floor is returned. Their failures
are liveness failures of theirs.

Tests: `fallback-heads.test.ts` › "passes over an answer below what the stream has served"

**FB-HED-7.** The *served floor* for a requested kind is the last stream's delivered head, or its
frontier if it has delivered nothing and the frontier's hash is known. There is no floor when no
stream has started, when the frontier's hash is not known, or when a `finalized` head is requested
and the last stream is of kind `latest`.

Tests: `fallback-heads.test.ts` › "judges answers against the batch the processor holds, not the previous frontier";
`fallback-heads.test.ts` › "blocks for finalized ones";
`fallback-heads.test.ts` › "judges a head that outlives its stream against the newest stream (a restart after a fork)"

**FB-HED-8.** *Delivering*, and no source gave an acceptable answer: the request returns the highest
head any source has ever answered with for that kind, whatever its health now, or the served floor
if that is higher. If no source has ever answered, it logs a warning once, and every `allDownPollMs`
makes a background refresh of every source and looks again; it rejects with `AllSourcesDownError`
(with a message of its own) after `allDownTimeoutMs`. The delivering source is not failed for it.

Tests: `fallback-heads.test.ts` › "remembers the highest head ever answered, not the last one, when nobody answers";
`fallback-heads.test.ts` › "waits as when all sources are down if no source has ever answered, without condemning it";
`fallback-heads.test.ts` › "says so when it starts waiting because no source has ever answered (default allDownTimeoutMs)";
`fallback-heads.test.ts` › "names the real reason when that wait times out"

**FB-HED-9.** The time a head request takes is reported to the stream that was current when it
began, and is counted as waiting on the source if that stream's consumer was holding a batch then
([FB-PAC-2]).

Tests: `fallback-head-wait.test.ts` › "charges a slow head to the source, not to an instant consumer"

**FB-HED-10.** In the case of [FB-HED-3] no served floor applies: the answer is returned as given.

Tests: none

## 18 A released stream

A stream that has ended may still be inside a wait it cannot interrupt (a member's `next()`, a head
request).

**FB-REL-1.** From the moment a stream ends it changes nothing that the next stream shares: no
health, no active source, no probation, no reclaim backoff, no refusal count, no gauge. It sends no
further request to any source and starts no capability probe.

Tests: `fallback-stream-release.test.ts` › "leaves the shared state alone when an ended stream's pending wait ends";
`fallback-stream-release.test.ts` › "does not act on a boundary verdict that comes after the stream was ended";
`fallback-stream-release.test.ts` › "sends no further request once it has ended at a boundary";
`fallback-stream-release.test.ts` › "aims no capability probe at the frontier of a stream that has ended";
`fallback-stream-release.test.ts` › "records no switch-up probation from a boundary still waiting when the stream ended";
`stream-release-effects.test.ts` › "writes no gauge"

**FB-REL-2.** What a request already sent finds out about a source still counts after the stream
has ended: the liveness result of a head poll is recorded, and so is its answer.

Tests: `lease.test.ts` › "keeps a standby poll's liveness result, but aims no probe, when revoked while it is out"

**FB-REL-3.** An error of the member that arrives after the stream has ended is dropped: it is not
a failure of that member.

Tests: `fallback-stream-release.test.ts` › "leaves the shared state alone when an ended stream's pending wait ends"

## 19 Failure causes

Every failure the fallback records has a cause with a `check` (which signal found it: `stream`,
`liveness` or `capability`), a `reason`, an optional numeric `code`, an optional `endpoint` and a
`detail` text.

**FB-DIA-1.** A thrown value is classified by its shape, in this order:

| Shape | `reason` | `code` |
| --- | --- | --- |
| named `HttpError` with a numeric `response.status` | `timeout` if the status is 408, 504 or 524, else `http` | the status |
| a timeout by [FB-DIA-2], or a message containing "timed out" | `timeout` | none |
| named `RpcConnectionError` | `connection` | none |
| named `RpcError` or `RpcProtocolError` with a numeric `code` | `rpc` | the code |
| a `ForkException` | `fork` | none |
| anything else | `unknown` | none |

Causes the fallback makes itself have the reasons `stale` ([FB-STL-2]), `lag` ([FB-LAG-1]),
`no_delivery`, `slower_than_chain` and `too_slow_for_pipeline` ([FB-PAC-5]), all with check
`stream`.

Tests: `diagnostics.test.ts` › "classifies an HttpError by status + redacted url";
`diagnostics.test.ts` › "classifies a JSON-RPC error (HTTP 200 with error body) with its code, and includes the request";
`diagnostics.test.ts` › "classifies transport timeouts and connection errors";
`diagnostics.test.ts` › "falls back to unknown for an unrecognised error, keeping the message in detail";
`diagnostics.parity.test.ts` › "keeps the status of a gateway timeout"

**FB-DIA-2.** A *timeout* is: an `HttpError` with status 408, 504 or 524; an error named
`HttpTimeoutError` or `FallbackTimeout` (the fallback's own time limits), or with code `ETIMEDOUT`;
an `RpcConnectionError` whose message contains "timed out"; an `RpcError` whose message contains
"execution timeout" or matches "request … timed out".

Tests: `diagnostics.parity.test.ts` › "agree on timeouts";
`async.test.ts` › "is a timeout by its name, whatever its message says"

**FB-DIA-3.** A *transient* error is one that is not a timeout and is: an `HttpError` with status
429, 502, 503, 520, 521, 522, 523 or 529, or with status 500 and a body that is not a JSON-RPC
response; an `RpcConnectionError`; a `RetryError`; a `FetchError` of type `system`; an error with
code `ECONNRESET`, `ECONNREFUSED`, `EPIPE` or `ERR_STREAM_PREMATURE_CLOSE`; an `RpcError` whose
message contains "rate limit".

Tests: `diagnostics.test.ts` › "isTransientError";
`diagnostics.parity.test.ts` › "agree on what is retried";
`diagnostics.parity.test.ts` › "differ only where the fallback knows more: a Portal 529"

**FB-DIA-4.** The `detail` has the form
`<check> check failed: <reason>[ <code>][, from <endpoint>][, (<message>)][, request: <request>]`,
where the request is the JSON-RPC method and parameters, or the HTTP response body, cut to 1000
characters. `detail` and `endpoint` are for logs only and are never metric labels.

Tests: `diagnostics.test.ts` › "classifies a JSON-RPC error (HTTP 200 with error body) with its code, and includes the request"

**FB-DIA-5.** Every URL in `endpoint` and `detail` (`http`, `https`, `ws`, `wss`) is redacted:
user info, query string and fragment are removed, and key-like path segments are masked. A value
that cannot be parsed as a URL is replaced, not passed on.

Tests: `diagnostics.test.ts` › "strips userinfo and query string";
`diagnostics.test.ts` › "strips the fragment, which can also carry a token";
`diagnostics.test.ts` › "masks SQD key tokens and long opaque path segments";
`diagnostics.test.ts` › "redacts an embedded ws:// / wss:// endpoint (JSON-RPC providers quote these)";
`diagnostics.test.ts` › "returns undefined for an unparseable value rather than leak it"

**FB-DIA-6.** A *refusal* is a failure of a data request (the stream's, or a capability probe's)
with reason `http` and code 401, 403 or 429, or reason `rpc` and code -32005 or -32601. A failed
head request is never a refusal. Each source counts its refusals in a row; other failures neither
count nor end the run; a delivered batch resets the count. When the count reaches
`REFUSAL_WARN_AFTER` the source is reported in a warning, once per run.

Tests: `refusals.test.ts` › "isRefusal";
`refusals.test.ts` › "does not count a rate-limited head poll (head requests are not what the stream needs)";
`refusals.test.ts` › "ignores other failures without breaking the streak";
`refusals.test.ts` › "starts over after a delivered batch, and warns again on a new streak";
`refusals.test.ts` › "reports a source that keeps refusing the data requests, and clears it once it delivers"

## 20 Metrics

**FB-MET-1.** `metrics()` returns, without making any request:

| Field | Value |
| --- | --- |
| `activeIndex` | The index of the active source, or `undefined` while there is none ([FB-SEL-7], [FB-HED-4]). It keeps its value after a stream ends. |
| `switchCount` | [FB-DRV-2] |
| `lag` | The delivery-lag gauge of the last stream ([FB-MET-3]) |
| `sourceLag` | [FB-MET-4] |
| `staleness`, `chainStalled` | [13](#13-staleness-trigger), of the last stream |
| `chainHead` | The chain-head gauge of the last stream ([FB-MET-3]) |
| `pace` | The last pace verdict of the last stream, with its shortfall and rates, or `undefined` ([FB-MET-5]) |
| `sources[i].name` | The source's name |
| `sources[i].active` | Whether it is the active source |
| `sources[i].health`, `.cause` | [8](#8-health); the cause only while `unhealthy` |
| `sources[i].servedHeight` | The highest block it delivered on the last stream, if any |
| `sources[i].claimedHeight` | The height of its last claim, of the last stream's kind (`latest` before any stream); `undefined` if it has none or its last request failed |
| `sources[i].refusals` | [FB-DIA-6] |

Tests: `fallback.test.ts` › "reports the active source, switch count, and per-source health";
`fallback-served-claimed.test.ts` › "reports served and claimed heights per source in metrics()";
`fallback.test.ts` › "reports the claims of the kind the stream reads"

**FB-MET-2.** Before any stream has started, the gauges read `lag: 0`, `staleness: 0`,
`chainStalled: false`, `chainHead: undefined`, `pace: undefined`.

Tests: none

**FB-MET-3.** The delivery-lag gauge is `max(0, reference - frontier)`, and 0 while the reference is
unknown. The chain-head gauge is `max(reference, frontier)`, or the frontier while the reference is
unknown. Both are written when a boundary reads the reference and when the pace check reads the
exact lag; they are not updated while the stream waits for a batch. A switch, and a time with no
active source, clear every freshness gauge (`lag`, `staleness`, `chainHead`, `chainStalled`,
`pace`) until they are next written.

Tests: `fallback-freshness.test.ts` › "(g) resets freshness gauges on a switch (no stale lag from the old source)";
`fallback.test.ts` › "clears the freshness gauges during an all-down gap"

**FB-MET-4.** `sourceLag` is computed from recorded claims of the last stream's kind:
`max(0, R - max(C, S))`, where `R` is the highest last claim among the eligible sources other than
the active one, `C` the active source's last claim and `S` what it has served on the last stream.
It is 0 when there is no active source, when `C` is unknown or when `R` is unknown. It is for
observation; no trigger reads it.

Tests: `fallback-served-claimed.test.ts` › "derives the reported source lag from the known claims, independently of the failover gates";
`fallback-served-claimed.test.ts` › "bounds the active claim in the reported source lag by what the source served"

**FB-MET-5.** `pace` holds the verdict of the last judged window ([FB-PAC-5]), with the shortfall
exactly when the source was not fast enough, and the rates in blocks per second: `source` (`a / w`),
`chain` (`g / T`), `consumer` (`a / c`, absent when `c` is 0) and `needed` (`H` times the chain's
rate with a consumer that is too slow; else the chain's rate with no measurable consumer time or a
chain that did not grow; else `chain * consumer / (consumer - chain)`). It is cleared when the
window closes ([FB-PAC-3]) and on a switch.

Tests: `pace.test.ts` › "reports the rates in blocks per second, with what the source needs";
`fallback-starvation-backlog.test.ts` › "reports the pace while the stream is behind, and nothing once it is back near the tip";
`fallback.test.ts` › "reports no pace for the next source until it is judged"

**FB-MET-6.** The Prometheus sink exports these gauges, each computed from `metrics()` at scrape
time, with the prefix `sqd_fallback` unless another is given:

<!-- spec:gauges -->

| Gauge | Labels | Value |
| --- | --- | --- |
| `active` | `source` | 1 for the active source, 0 for the others |
| `source_health` | `source`, `state`, `check`, `reason`, `code` | For each source, one series per state (`healthy`, `unhealthy`, `unknown`): 1 for its current state, 0 otherwise. The `unhealthy` series carries the cause's `check`, `reason` and `code`; these labels are empty elsewhere |
| `lag_blocks` | | `lag` |
| `source_lag_blocks` | | `sourceLag` |
| `source_refusals` | `source` | `refusals` |
| `source_served_height` | `source` | `servedHeight`; no series while it is undefined |
| `source_claimed_height` | `source` | `claimedHeight`; no series while it is undefined |
| `staleness_ms` | | `staleness` |
| `chain_stalled` | | 1 or 0 |
| `pace_verdict` | `verdict`, `shortfall` | 1 for the current verdict; no series while `pace` is undefined |
| `pace_blocks_per_second` | `rate` | One series per rate of `pace` (`source`, `chain`, `consumer`, `needed`) |
| `switches` | | `switchCount` |

<!-- /spec:gauges -->

Tests: `metrics.test.ts` › "exposes the fallback state as Prometheus gauges";
`metrics.test.ts` › "exports no pace series while the stream keeps near the tip";
`metrics.test.ts` › "honours a custom prefix"

**FB-MET-7.** Every gauge is reset before it is filled, so a series whose labels no longer apply
disappears. Registering the sink on a registry that already has the gauges of the same prefix does
nothing.

Tests: `metrics.test.ts` › "is idempotent on a registry — registering the same source twice does not throw or duplicate"

## 21 Logs

The fallback logs under the namespace `sqd:fallback`.

**FB-LOG-1.** A warning is logged when a failure turns a source `unhealthy`, with the source's
name, the cause's `check`, `reason` and `code` as fields and its `detail` in the message. A failure
that does not change the state (a liveness failure below the threshold, any failure of a source
already `unhealthy`) is not logged.

Tests: none

**FB-LOG-2.** A warning is logged when a source's refusals reach `REFUSAL_WARN_AFTER` ([FB-DIA-6]).

Tests: `refusals.test.ts` › "reports a source that keeps refusing the data requests, and clears it once it delivers"

**FB-LOG-3.** A judged pace window is logged with its verdict, shortfall and rates: `keeping_up` at
debug level, `slowdown_allowed` at info, `consumer_too_slow` and `no_better_source` as warnings.
`failed_over` is logged by [FB-LOG-1].

Tests: none

**FB-LOG-4.** A warning is logged when a head request starts waiting because no source has ever
answered ([FB-HED-8]).

Tests: `fallback-heads.test.ts` › "says so when it starts waiting because no source has ever answered (default allDownTimeoutMs)"

## 22 Builders

`EvmFallbackDataSourceBuilder` (`@subsquid/squid-sdk/evm/fallback`) and
`SolanaFallbackDataSourceBuilder` (`@subsquid/squid-sdk/solana/fallback`) build a
`FallbackDataSource` over sources that share one query.

**FB-BLD-1.** The field selection and the requests set on the builder are given to every source
alike; the requests are merged first, and `setBlockRange` applies to all of them.

Tests: `../evm/fallback/builder.test.ts` › "defines the query once and applies identical fields + merged requests to every source";
`../evm/fallback/builder.test.ts` › "applies setBlockRange across the whole shared query";
`../solana/fallback/builder.test.ts` › "defines the query once and applies identical fields + merged requests to every source"

**FB-BLD-2.** `setDownstreamSources` takes the sources in order of preference, each a config object
with a `type`: `portal` (the Portal client's options), `rpc` (the chain's RPC source options) or
`custom` (a `buildSource(fields, requests)` function, whose result is used as it is). A source's
name is its `name`, or `<type>-<index>`.

Tests: `builders.test.ts` › "builds each source with its type's constructor, in order, naming them";
`../evm/fallback/builder.test.ts` › "hands the shared query to a `custom` source and uses what it returns";
`../evm/fallback/builder.test.ts` › "passes per-source connection options through, stripping the type/name tags"

**FB-BLD-3.** `build()` throws if there is no source, and if a `portal` or `rpc` source has no
`url`.

Tests: `builders.test.ts` › "throws actionable errors for no sources and for a portal/rpc source without a url"

**FB-BLD-4.** Every source gets the generic capability probe ([FB-CAP-7]) with its default options.
`setCapabilityProbe(false)` attaches none; `setCapabilityProbe(options)` passes the options on.
`setPolicy` passes a policy to the fallback.

Tests: `builders.test.ts` › "attaches the capability probe to every source by default, with default options";
`builders.test.ts` › "passes capability probe options through, and attaches none when the probe is off";
`builders.test.ts` › "uses the default policy unless one is set, and hands a set one to the fallback"

**FB-BLD-5.** An `rpc` source gets these client options unless its config sets them:
`requestTimeout: DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS`,
`retryAttempts: DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS`, `retryTimeouts: false`,
`retrySchedule: DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE`. An explicit value is kept, `0` included. If
the installed RPC client cannot leave timeouts out of its retries, `retryTimeouts: false` is
honoured by not retrying at all.

Tests: `../evm/fallback/builder.test.ts` › "defaults a 30 s request timeout on rpc sources, keeping an explicit value (incl. 0)";
`../evm/fallback/builder.test.ts` › "retries rpc sources twice by default, but never a timeout, keeping explicit values";
`../evm/fallback/builder.test.ts` › "waits 1 s, then 3 s, before retrying an rpc source, keeping an explicit schedule";
`../solana/fallback/builder.test.ts` › "retries rpc sources twice by default, but never a timeout, keeping explicit values";
`../rpc-retries.test.ts` › "retries nothing with an older client that would retry timeouts too"

**FB-BLD-6.** A `portal` source gets `http.retryAttempts: DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS`
unless its config sets `http.retryAttempts` or passes a ready HTTP client as `http`.

Tests: `../evm/fallback/builder.test.ts` › "retries a portal source 5 times by default, keeping explicit http options and clients";
`../solana/fallback/builder.test.ts` › "retries a portal source 5 times by default, keeping explicit http options and clients"

**FB-BLD-7.** The chain's RPC packages are loaded only when an `rpc` source is built. If one of them
is not installed, `build()` throws an error that names the packages to install; any other error on
loading is passed on unchanged.

Tests: `../evm/fallback/load-rpc-stream.test.ts` › "translates a missing @subsquid/evm-rpc peer into an actionable error";
`../evm/fallback/load-rpc-stream.test.ts` › "passes a MODULE_NOT_FOUND for an unrelated module through unchanged";
`../solana/fallback/load-rpc-stream.test.ts` › "translates a missing @subsquid/solana-rpc peer into an actionable error"

**FB-BLD-8.** The built fallback locates a block by its header's `number` and `hash`.

Tests: none

## 23 Default timings

Not requirements: arithmetic on the defaults of [4](#4-policy), for orientation.

| Event | Earliest the fallback reacts |
| --- | --- |
| The active member's stream rejects | At once: the next source is opened from the frontier ([FB-DRV-6]). With the builders' defaults an `rpc` member rejects after its client's retries (1 s and 3 s) or after a 30 s request timeout, a `portal` member after 5 retries ([FB-BLD-5], [FB-BLD-6]) |
| The active member stops answering while another source claims a block above the frontier | `maxStalenessMs` (180 s), plus up to one `freshnessTickMs` (1 s) and one round of standby polls ([FB-STL-2]) |
| The active source's head falls more than 10 blocks behind another's, at the tip | The next batch boundary on a `latest` stream; 60 s of boundaries on a `finalized` one ([FB-LAG-4]) |
| The active source keeps answering but supplies blocks too slowly | 180 s of waiting on it per judged window; up to 900 s more for a source that had shown its pace ([FB-PAC-5]) |
| A condemned source is eligible again | `cooldownMs` (30 s) after it was condemned ([FB-HLT-5]) |
| A condemned, more-preferred source is switched back to | 30 s of cooldown; then 3 answered polls, at most one per `headTtlMs` (5 s) and only at batch boundaries, and a passed capability probe; then 180 s of probation ([FB-HLT-2], [FB-SWU-6]): about 220 s at the least. 30 minutes or more if it was condemned by the pace check ([FB-RCL-1]) |
| Every source is down | Picks again every second, without limit ([FB-SEL-7], [FB-SEL-8]) |

## 24 Documented limits

These follow from the requirements above and are stated in the code's own documentation; they are
collected here for whoever reviews a change against this document.

- **Claims are trusted.** The lag trigger, the staleness trigger and the pace check all measure the
  stream against what the other sources claim ([FB-LAG-1], [FB-STL-2], [FB-PAC-3]). A source that
  claims blocks it cannot deliver is handled when it is the active one (the pace check), not when
  it is the reference.
- **The lag trigger needs batches and a reference.** It is evaluated only at batch boundaries
  ([FB-BND-1]), so while the active member yields nothing only the staleness trigger can move the
  stream; and it needs another eligible source with a known claim ([FB-LAG-2]), which a standby
  whose head polls keep exceeding `headPollTimeoutMs` does not supply.
- **Pace state is per stream.** The waiting time and the pace a source has shown start over with
  each stream ([FB-STR-6]), so a consumer that opens streams more often than `paceWindowMs` of
  waiting accumulates does not get a judgement.
- **Capability is confirmed once.** A confirmed source is not probed again until it has been
  `unhealthy` ([FB-CAP-6]).
- **A timed-out head request is not cancelled** ([FB-SRC-4], [FB-CLM-9]). A member whose head never
  settles holds `MAX_UNSETTLED` requests; give its client a timeout of its own.
- **One registry, one prefix.** Two fallbacks exporting to one registry need different prefixes
  ([FB-MET-7]).
- **A `portal` source's `http.retryAttempts: 0`** is passed on as given ([FB-BLD-6]), and the
  Portal client reads it as its own default.
