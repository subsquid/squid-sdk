# @subsquid/squid-sdk

Umbrella package for the Squid SDK. It bundles the SDK's data sources and utilities and exposes
them through **subpaths**, so a squid can depend on a single package:

```ts
import {EvmFallbackDataSourceBuilder} from '@subsquid/squid-sdk/evm/fallback'
import {EvmRpcDataSourceBuilder}       from '@subsquid/squid-sdk/evm/rpc'
import {FallbackDataSource}            from '@subsquid/squid-sdk/fallback'
import {PortalClient}                  from '@subsquid/squid-sdk/client/portal'
import {def}                           from '@subsquid/squid-sdk/util'
```

The root import (`@subsquid/squid-sdk`) is intentionally empty — use the subpaths.

## Where to start

| I want to… | Import |
| --- | --- |
| Build an EVM fallback data source | `import {EvmFallbackDataSourceBuilder} from '@subsquid/squid-sdk/evm/fallback'` |
| Build a single RPC EVM source | `import {EvmRpcDataSourceBuilder} from '@subsquid/squid-sdk/evm/rpc'` |
| Build a single Portal EVM source | `import {DataSourceBuilder} from '@subsquid/squid-sdk/evm'` |
| Catch all-sources-down / type a policy | `import {AllSourcesDownError, FallbackPolicy} from '@subsquid/squid-sdk/evm/fallback'` |
| Export fallback metrics onto a custom registry | `import {fallbackMetricsSink} from '@subsquid/squid-sdk/fallback'` |
| Run a processor over a source | `import {run} from '@subsquid/squid-sdk/processor'` |
| Store to a TypeORM database | `import {TypeormDatabase} from '@subsquid/squid-sdk/store/typeorm'` |

Editor autocomplete lists the subpaths: type `@subsquid/squid-sdk/` and, one level down,
`@subsquid/squid-sdk/evm/` — see [TypeScript resolution](#typescript-resolution) for how that works.

## Subpaths

| Subpath | Contents | Source |
| --- | --- | --- |
| `evm` | EVM stream types & data-request model | re-export of `@subsquid/evm-stream` |
| `evm/rpc` | RPC-backed EVM data source (`EvmRpcDataSourceBuilder`, Portal-compatible output) | **owned** (folded in) |
| `evm/fallback` | `EvmFallbackDataSourceBuilder` — the EVM binding of the fallback supervisor | **owned** (folded in) |
| `evm/objects` | augmented EVM data model | re-export of `@subsquid/evm-objects` |
| `fallback` | VM-agnostic fallback supervisor: drives the lowest-index healthy source of N | **owned** (folded in) |
| `solana` | Solana stream | re-export of `@subsquid/solana-stream` |
| `fuel` | Fuel stream | re-export of `@subsquid/fuel-stream` |
| `util` | general SDK utilities | re-export of `@subsquid/util-internal` |
| `util/data-source` | data-source interfaces | re-export of `@subsquid/util-internal-data-source` |
| `util/range` | block-range helpers | re-export of `@subsquid/util-internal-range` |
| `util/hex` | hex helpers | re-export of `@subsquid/util-internal-hex` |
| `util/json` | JSON helpers | re-export of `@subsquid/util-internal-json` |
| `util/validation` | schema validation | re-export of `@subsquid/util-internal-validation` |
| `util/processor-tools` | processor building blocks | re-export of `@subsquid/util-internal-processor-tools` |
| `util/timeout` | timeout helpers | re-export of `@subsquid/util-timeout` |
| `client/portal` | Portal client | re-export of `@subsquid/portal-client` |
| `client/rpc` | JSON-RPC client | re-export of `@subsquid/rpc-client` |
| `client/http` | HTTP client | re-export of `@subsquid/http-client` |
| `logger` | logging | re-export of `@subsquid/logger` |
| `processor` | batch-processor runner (`run`, `PrometheusServer`, `Database`) | re-export of `@subsquid/batch-processor` |
| `store/typeorm` | TypeORM storage for mappings | re-export of `@subsquid/typeorm-store` |

The `evm/rpc`, `evm/fallback`, and `fallback` subpaths are owned by this package (their standalone
packages were folded in and removed). Everything else is a re-export of a package that is still
published standalone — import it either way. `store/typeorm` re-exports `@subsquid/typeorm-store`,
which needs `typeorm` and `@subsquid/big-decimal` as peers — install them in a squid that stores to a
database.

## EVM fallback source

`EvmFallbackDataSourceBuilder` mirrors `@subsquid/evm-stream`'s `DataSourceBuilder`: define the field
selection and query **once**, list the ordered downstream sources as plain config objects, and
`build()` a `FallbackDataSource<Block<F>>` — a drop-in for a single Portal source (the processor needs
no changes). `setFields` infers the block type `F`, so downstream field access is fully typed.

```ts
import {EvmFallbackDataSourceBuilder} from '@subsquid/squid-sdk/evm/fallback'

const source = new EvmFallbackDataSourceBuilder()
    .setDownstreamSources([
        {type: 'portal', url: 'https://portal.sqd.dev/datasets/ethereum-mainnet'},
        {type: 'rpc', url: RPC_URL, network: 'ethereum-mainnet'},
    ])
    .setFields({log: {topics: true, data: true}})
    .addLog({where: {address: [CONTRACT], topic0: [TRANSFER]}, range: {from: 10_000_000}})
    .build()
```

Each source is a tagged config object. `portal` takes the same options as `DataSourceBuilder#setPortal`
(`{url, …}`); `rpc` takes a JSON-RPC endpoint plus an optional per-network preset and overrides
(`{url, network, …}`). `name` is optional — sources default to `${type}-${index}` in metrics/logs. The
shared query is applied to **every** source, so they all fetch identical data.

**One stream at a time, ended explicitly.** A `FallbackDataSource` reads one stream at a time: the
active source, the metrics and the heads it reports all describe that stream. Before reading another
stream from the same instance, end the previous one with `return()` on its iterator, or `break` out of
its `for await` loop (which calls `return()`). The batch processor does this for you. Reading a new
stream while the previous one has not been ended throws, and an iterator dropped without `return()` is
never ended. `return()` ends the stream at once, even while a `next()` is waiting on a stalled source.
To read two streams at the same time, build one fallback source per stream.

```ts
const it = source.getStream({from: 10_000_000})[Symbol.asyncIterator]()
await it.next()
await it.return!() // required before the next getStream() / getFinalizedStream() on `source`
```

An `rpc` source uses its `network` preset (or explicit `rpc`/`method` overrides) to enable block
validation and pick the right trace/state-diff method. Without either — an unknown/omitted `network`
and no overrides — validation is off and dataset parity with the Portal is **not guaranteed**; the
source logs a warning in that case rather than failing silently.

**An `rpc` source needs headroom.** In a fallback, an RPC source is what carries the stream when the
Portal is down, so it must be able to serve the indexer's full request rate on its own, with room to
catch up from where the Portal stopped. An endpoint that rate-limits the stream's requests, as free
public endpoints do, or refuses a method the query needs (some refuse `eth_getLogs`) cannot carry the
stream: it is failed over again after every refusal, and the stream makes little or no progress until
the Portal is back. A source that refuses the stream's requests 3 times in a row without delivering a
block is reported in a warning and in the `sqd_fallback_source_refusals` gauge. Use an endpoint with a
rate limit well above what the indexer needs, and set `rateLimit` below it.

Hung endpoints (connection accepted, no response) are bounded at two layers, so they fail over instead
of stalling the processor:

- **Per request:** `rpc` sources in a fallback default to `requestTimeout: 30_000` (ms; `0` disables).
  A timed-out request errors and frees its client `capacity` slot.
- **Retries:** `rpc` sources in a fallback default to `retryAttempts: 2` with `retryTimeouts: false`
  and `retrySchedule: [1000, 3000]`. A dropped connection, a rate limit (429) or a failing gateway (such
  as 502 or 503) is retried 1 s and then 3 s later before the source is failed over, so one dropped
  connection or a brief burst over a rate limit does not cost a failover. A 429 or 503 with a
  `Retry-After` header waits that long instead, up to the schedule's longest step. A timeout is not
  retried: it already cost `requestTimeout` (408, 504 and 524 count as timeouts too). Keep
  `retryAttempts` small: a large value turns a failing endpoint into a long wait inside the client.
  Standalone RPC sources accept the same options but default to no timeout, no retries and the
  client's schedule (from 10 ms). `SolanaFallbackDataSourceBuilder` gives its `rpc` sources the same
  defaults.
- **Portal retries:** `portal` sources in a fallback default to `http: {retryAttempts: 5}` (the Portal
  client's own default is 20, on a schedule that grows to 20 s). A Portal whose connections fail, or
  whose gateway does, reports the error after about 13 s and is failed over, instead of only after
  `maxStalenessMs`. A rate limit that sends `Retry-After` is waited out on each retry. An explicit
  `http.retryAttempts`, or an `HttpClient` passed as `http`, is used as given; note that the Portal
  client reads a client-wide `retryAttempts: 0` as its own default of 20, so the fewest retries a
  fallback's Portal source can be given this way is 1.
- **Active head:** the policy's `activeHeadTimeoutMs` (default `60_000`; `null` disables) bounds the
  active source's `getHead()`/`getFinalizedHead()`, which the processor awaits before every batch. It
  also covers `portal` and `custom` sources. A timeout counts as a liveness failure, so the source fails
  over after `livenessFailThreshold` consecutive timeouts, unless its stream is still delivering batches:
  then the other sources answer the processor's head requests for it (or, if none can, the highest head
  any source has answered with), and it keeps the stream. Keep it above `requestTimeout`
  (`requestTimeout × (retryAttempts + 1)` with `retryTimeouts: true`) so the client's own error fires
  first. It is separate from `headPollTimeoutMs` (default `500`), which only bounds head polls of the
  standby sources.

**Switching back up.** With `preferPrimary: 'eager'` (the default) the stream moves back to a
more-preferred source once it has recovered, at a batch boundary. A candidate must be `healthy` and its
last answered head must be within `maxLagBlocks` of the last delivered block, and it must stay so for
`switchUpProbationMs` (default `180_000`; `0` switches at once). A candidate whose cached head (up to
`headTtlMs` old) reads too far behind is asked for its head afresh, at most once per `headTtlMs`, so a
source that keeps up on a fast chain (Base makes about 25 blocks in the default 5 s) still qualifies. A
source that only just caught up, such as a dataset that advances in steps or an endpoint that recovers
and fails again, is watched first, so one that falls back soon after costs no switch. A new stream (the
processor opens one after every chain reorganisation) also stays on the source the last stream drove
while the more-preferred one is on probation. Failover is never delayed.

**Capability probe.** A standby with a capability probe (`setCapabilityProbe`, on by default) is
`healthy` only once a one-block query at the stream's position succeeds on it. A probe that is rate
limited, meets an overloaded endpoint or loses its connection is retried after 1 s and 5 s (the probe's
`retrySchedule`). If it still fails that way, it counts as a liveness failure: the source stays
eligible until `livenessFailThreshold` such failures in a row, and is probed again after `cooldownMs`.
A probe that times out (its own timeout, a request timeout, or a gateway's 408, 504 or 524) is not
retried, like any timeout in a fallback, and marks the source `unhealthy` at once, as does a probe that
gets an answer saying the source cannot serve the query (a JSON-RPC error, a missing method).

Semantic debug call-frame validation is controlled by `rpc.callFrameValidation`: `off` skips the
heuristic, `observe` logs violations while accepting the block, and `reject` retries/rejects a
violating block. Standard-validation presets use `observe` so network-specific tracer behavior can
be measured before enforcement. Observe mode emits at most one warning per block, with the affected
transaction count and up to three sample violations. `reject` requires both `verifyTxRoot` and
`verifyTxSender`; these anchor the root frame to checked transaction data. Structural requirements
needed by normalization (supported frame types, complete call targets/inputs, and valid addresses)
are always enforced, because accepting them would only move the same failure into archive
normalization.

To catch an all-sources-down failure or type a policy, `AllSourcesDownError` and `FallbackPolicy` are
re-exported from this subpath (also available from `@subsquid/squid-sdk/fallback`).

For a custom source, use `{type: 'custom', buildSource(fields, requests)}`: it is handed the same
shared field selection + query as the other sources and returns an `EVMDataSource`. Ignore the
arguments to wrap an already-built source — but then keeping it consistent with the others is on you.

For a single, non-fallback source use the standalone builders directly — they share the same fluent
query surface, differing only in the endpoint call:

```ts
import {DataSourceBuilder}       from '@subsquid/squid-sdk/evm'      // Portal — .setPortal(...)
import {EvmRpcDataSourceBuilder} from '@subsquid/squid-sdk/evm/rpc'  // RPC    — .setRpc(...)

const rpcSource = new EvmRpcDataSourceBuilder()
    .setRpc({url: RPC_URL, network: 'ethereum-mainnet'})
    .setFields({log: {topics: true, data: true}})
    .addLog({where: {address: [CONTRACT], topic0: [TRANSFER]}, range: {from: 10_000_000}})
    .build()
```

## Fallback metrics

When a fallback source is run through the processor (`run(src, db, handler, {prometheus})` from
`@subsquid/batch-processor`), its `sqd_fallback_*` gauges are registered on the processor's `/metrics`
**automatically** — no manual wiring. The exported series:

- `sqd_fallback_active{source}` — 1 for the active source, 0 for standbys.
- `sqd_fallback_source_health{source,state,check,reason,code}` — trinary per-source health; the
  `unhealthy` row carries the cause as `check`/`reason`/`code` labels.
- `sqd_fallback_lag_blocks` — delivery lag: the best height another source claims, minus the last
  block the stream served (so it includes a slow consumer).
- `sqd_fallback_source_lag_blocks` — source lag: the best height another source claims, minus the
  height the active source claims or, if higher, the last block it delivered. It is for observation
  only: the lag failover compares the claims themselves (see `maxLagBlocks`).
- `sqd_fallback_source_refusals{source}` — requests each source refused in a row (rate limit,
  authorisation, JSON-RPC limit or missing method) since it last delivered a batch. A source that keeps
  refusing may not be able to serve this indexer at all; see "An `rpc` source needs headroom" above.
- `sqd_fallback_source_served_height{source}` — the highest block each source delivered on the
  current stream (verified by the data), and `sqd_fallback_source_claimed_height{source}` — the
  height each source last claimed it can serve, for the current stream kind (its latest head on an
  unfinalized stream, its finalized head on a finalized one; unverified).
- `sqd_fallback_staleness_ms`, `sqd_fallback_chain_stalled`, `sqd_fallback_switches` — fallback-wide
  gauges.
- `sqd_fallback_pace_verdict{verdict,shortfall}` and `sqd_fallback_pace_blocks_per_second{rate}` —
  while the stream is behind the tip: the last judgement of whether the active source supplies
  blocks fast enough (`keeping_up`, `consumer_too_slow`, `slowdown_allowed`, `no_better_source`,
  `failed_over`; shortfall `no_delivery`, `slower_than_chain` or `too_slow_for_pipeline`), and the
  source, chain, consumer and needed rates it was made on. The same shortfall is the `reason` of a
  source failed over for it.

`run()` picks these up because the built source exposes `getMetricsSink()`. To export them onto a
different registry, or under a custom prefix, the sink is also available directly:
`fallbackMetricsSink(source, prefix?)` from `@subsquid/squid-sdk/fallback` (idempotent per registry,
so adding it manually alongside the automatic registration is safe).

## Optional EVM peers

The `fallback` supervisor is VM-agnostic and pulls no EVM code. The EVM RPC source (`evm/rpc`) and
the EVM fallback binding (`evm/fallback`) need `@subsquid/evm-rpc` and `@subsquid/evm-normalization`,
which are declared as **optional peer dependencies**:

- A Portal-only or non-EVM squid does not install them and never loads the RPC stack — the EVM
  fallback binding `require`s `evm/rpc` lazily, only when an `rpc` source is actually configured.
- A squid using `evm/rpc` (directly or via an `rpc` fallback source) installs the two peers.

## TypeScript resolution

Subpaths are declared in **both** the package's `exports` map and its `typesVersions` map. This is
deliberate:

- Squids on a modern `tsconfig.json` (`moduleResolution` `node16` / `nodenext` / `bundler`) resolve
  subpath types via `exports`.
- Squids on the classic setting (`"module": "commonjs"` with no explicit `moduleResolution`, i.e.
  `node`/node10 — the default in the standard squid template) **ignore `exports`** for type
  resolution and rely on `typesVersions` instead.

Shipping both means `@subsquid/squid-sdk/<subpath>` type-checks regardless of a squid's
`moduleResolution`. At runtime Node always honors `exports`.

### Subpath autocomplete

For nested subpaths (`evm/rpc`, `util/range`, …), classic resolution only surfaces a subpath's
children in editor autocomplete when the parent is a real directory on disk — otherwise typing
`@subsquid/squid-sdk/evm/` completes to nothing. So the build emits a small **directory redirect**
per subpath: `evm/rpc/package.json` with `types`/`main` pointing back into `lib/`
(`scripts/gen-subpath-stubs.cjs`, run after `tsc`). These are generated, git-ignored, and shipped via
`files`; Node never consults them (it resolves via `exports`) — they exist only so editors can
enumerate and complete the subpaths.
