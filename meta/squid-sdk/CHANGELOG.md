# Change Log - @subsquid/squid-sdk

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.10.0
Fri, 11 Dec 2026 16:52:57 GMT

### Minor changes

- Fallback: deprecate `FallbackDataSource`'s `activeIndex`, `switchCount`, `lag`, `staleness`, `chainHead`, `chainStalled`, `sourceLag` getters and the `health` field in favour of `metrics()` (`metrics().activeIndex` etc.; per-source health and cause via `metrics().sources[i].health` / `.cause`). Remove the deprecated `SourceHealth` members `cooldownRemaining`, `onStreamError`, `onLivenessFail` and `onCapability`: use `onFailure(cause)` with a `stream`, `liveness` or `capability` cause, and `onCapabilityConfirmed()`.

### Patches

- fallback: internal rename with no behaviour change. The policy docs now call a source "avoided" when selection takes it only if no other source is eligible
- fallback: internal restructuring: a stream decides at a batch boundary first and makes the boundary's changes to the shared source state at once, so a stream ended mid-boundary changes nothing; capability probes of standbys a boundary polled start once the boundary is decided
- Share one core between the EVM and Solana fallback builders (internal refactor, public API unchanged)
- fallback: internal restructuring of the claims record, no behaviour change
- fallback: internal cleanups with no behaviour change. `SourceHealth` gets `onFailure(cause)` and `onCapabilityConfirmed()`; `onStreamError`, `onLivenessFail`, `onCapability` and `cooldownRemaining` are deprecated. The fallback's own timeouts are `FallbackTimeout` errors, with unchanged messages
- fallback: the `staleness` and `chainStalled` gauges are set and reset only while a batch request is outstanding, so `staleness` reads 0 once the stream leaves a source it found stale
- fallback: internal restructuring with no behaviour change: one record of the stream being read and the last one started, and the source lag computed by the stream with the other lag gauges
- fallback: internal restructuring with no behaviour change: the pace check changes the source pool only when a batch boundary commits
- fallback: internal typing change with no behaviour change: a stream reads the source pool through a read-only view, so its writes can only go through its lease
- fallback: internal restructuring with no behaviour change: source selection is a method instead of an endless async generator, a stream clears its own freshness gauges, and a stream waits, sends requests and changes state shared with the next stream only through a lease on the source pool that is revoked when the stream ends
- fallback: a `RetryError` is recognised as transient by its `name` too, so it still is in a minified build; the fallback's test helpers follow a `*.test-util.ts` naming rule that keeps them out of the package
- fallback: a head request (`getHead()` / `getFinalizedHead()`) that finds every source down while a stream is being read no longer clears the active source and the stream's gauges: the stream goes on reading its source, and `metrics()` keeps reporting it
- fallback: internal restructuring with no behaviour change: eager switch-up chooses when the batch boundary commits, and the all-down wait is one loop shared by streams and head requests

## 0.9.1
Mon, 07 Dec 2026 12:15:41 GMT

### Patches

- EVM RPC source: transactions and call traces carry the `sighash` that Portal derives from their input (its first four bytes), so `sighash` and `callSighash` filters match again instead of dropping every item (#701)
- fallback: internal restructuring with no behaviour change: the sources and everything that outlives a stream live in one source pool, each stream owns its state and is its own iterator, switch-up and the pace check are their own modules, and the EVM and Solana fallback builders share their source wiring. Documented invariants are now enforced by the types: `PaceReport` carries a `shortfall` exactly for the too-slow verdicts, a `FallbackMetrics` source carries a `cause` only when `unhealthy` (new `HealthStatus` type), `DEFAULT_POLICY`, `FallbackDataSource.health`, `activeIndex` and `switchCount` are read-only. The fallback's test helpers are no longer compiled into the package

## 0.9.0
Wed, 02 Dec 2026 11:59:07 GMT

### Minor changes

- fallback: `portal` sources default to `http: {retryAttempts: 5}`, so a Portal whose connections fail is failed over after about 13 s instead of after `maxStalenessMs`; `rpc` sources default to `retrySchedule: [1000, 3000]`, so a rate-limited standby is retried a second later rather than 10 ms later; EVM and Solana RPC sources take a `retrySchedule` option
- fallback: eager switch-up re-checks a candidate whose cached head reads more than `maxLagBlocks` behind, at most once per `headTtlMs`, so a recovered source that keeps up on a fast chain (Base) is reclaimed; a source that refuses the stream's requests (rate limit, authorisation, JSON-RPC limit, missing method) 3 times in a row without delivering is reported in a warning and the new `sqd_fallback_source_refusals` gauge (`metrics().sources[i].refusals`); an `rpc` source in a fallback is documented to need headroom

### Patches

- fallback: the reported source lag (`metrics().sourceLag`, `sqd_fallback_source_lag_blocks`) bounds the active source's claim by the last block it delivered, so a healthy source at the chain tip no longer reads as tens of blocks behind; failover decisions are unchanged

## 0.8.0
Tue, 01 Dec 2026 16:59:53 GMT

### Minor changes

- fallback: the longest a source failed over for not delivering is kept away is the new `maxReclaimBackoffMs` policy option (8 hours by default, as before with the default `reclaimBackoffMs`), instead of a fixed 16 times `reclaimBackoffMs`
- fallback: the waiting on a source over which its pace is judged is the new `paceWindowMs` policy option (180 s by default, `null` turns the pace check off), no longer the second meaning of `maxStalenessMs`, which now only bounds a single outstanding request
- fallback: `rpc` sources built by the EVM and Solana fallback builders retry a request twice by default (`retryAttempts: 2`) after a dropped connection, a rate limit or a failing gateway, but never after a timeout (`retryTimeouts: false`), so one dropped connection no longer costs a failover; standalone RPC sources keep their defaults; new `retryTimeouts` option on EVM and Solana RPC sources, and `requestTimeout` and `retryAttempts` on Solana ones; Solana `rpc` fallback sources default to a 30 s request timeout, like EVM ones, so a hung endpoint fails over instead of stalling; the optional `@subsquid/evm-rpc` and `@subsquid/solana-rpc` peers are now `^0.5.0` and `^1.1.4`, the releases that leave timeouts (proxied ones too, on EVM) out of their batch halving
- fallback: the lag trigger no longer latches per stream. A source whose head trails the others' by more than `maxLagBlocks` is failed over once the stream has read it to within `maxLagBlocks` of its head: a source that lags but keeps advancing is now left on `lag` at once, and a source with a backlog left keeps the stream until it is read
- fallback: fail over a source that claims the chain tip but does not deliver it fast enough: while the stream stays more than `maxLagBlocks` behind, each `maxStalenessMs` of waiting on the source is judged on the source's, the chain's and the consumer's rates (the source must let the stream outpace the chain, with a consumer slower than the new `consumerHeadroom` times the chain's rate, 2 by default, reported as the bottleneck instead); every judgement is logged with its rates and exported as the new `sqd_fallback_pace_*` gauges, and a source failed this way carries the reason `no_delivery`, `slower_than_chain` or `too_slow_for_pipeline`; a source that showed its pace may be too slow for the new `slowdownGraceMs` (15 minutes by default); the fallback stays away from a source failed this way for the new `reclaimBackoffMs` (30 minutes by default, doubling on repeats), and when every source has failed this way it stays on the fastest; a FallbackDataSource now reads one stream at a time and throws when a second is read while the first is open
- fallback: eager switch-up judges a candidate by its last answered head, so a failed head request no longer lets a source far below the stream be reclaimed; a candidate is reclaimed only after it has qualified for `switchUpProbationMs` (3 minutes by default) without a break, and a new stream stays on the last source while the preferred one is on probation; a capability probe that is rate limited, overloaded or disconnected is retried, then counts as a liveness failure instead of marking the source unhealthy; time the consumer spends in getHead() between batches counts as time waited on the source in the pace check

### Patches

- EVM RPC source: match `where` filters case-insensitively, as Portal and `@subsquid/evm-processor` do, so a checksummed address or upper-case topic no longer drops every matching item
- fallback: a backfill no longer waits for the active source's head at every batch boundary. The lag trigger reads the source's last answer as a lower bound and asks again only when that leaves the stream no backlog or after an empty batch; claims are cached from when they were answered, so a slow head is not stale on arrival; a failed answer is reused for `headTtlMs`; a source that has never answered is asked in the background, at most one request at a time; and a boundary's wait for the head counts as time waited on the source in the pace check
- fallback: a source whose head requests fail is no longer marked unhealthy by head delegation while its stream delivers (it has delivered on the stream and no request to it has been outstanding for `maxStalenessMs`); the other sources answer the processor's head requests for it, without waiting on its failing head, until a background request gets an answer from it again; if none can, the processor gets the highest head any source has answered with, and waits as when every source is down if none ever has
- fallback: callers of a source's head request join one already in flight instead of sending another, and at most three per source and head kind are unsettled; a head that never settles no longer collects a request every time it is polled
- fallback: fail over from a source that stops at its own head far behind the chain tip (e.g. a Portal dataset without real-time data) once a fresher source is more than `maxLagBlocks` ahead, on both the unfinalized and the finalized stream (the latter against the other sources' finalized heads, after a new `finalizedLagGraceMs` grace period, 60 s by default); eager switch-up skips a source whose head trails the committed frontier by more than `maxLagBlocks`; `getHead()`/`getFinalizedHead()` ask the source the stream is driving first
- fallback: tell served heights (blocks a source delivered) from claimed heights (its head endpoints) everywhere; the lag failover now compares the active source's claim with the other sources' claims, so a consumer slower than a healthy source no longer fails it over; new gauges `sqd_fallback_source_lag_blocks`, `sqd_fallback_source_served_height` and `sqd_fallback_source_claimed_height`
- fallback: return() on a stream's iterator ends it at once, even while a next() waits on a stalled source, so a new stream can be read from the same instance (and a fallback nested in another recovers after the outer one abandons it); a new stream before the previous one was ended still throws, with an error that says how to end it
- fallback: a head answer that arrives after every caller gave up on it is recorded, so a standby slower than headPollTimeoutMs still supplies a claim

## 0.7.2
Tue, 24 Nov 2026 13:12:47 GMT

_Version update only_

## 0.7.1
Fri, 20 Nov 2026 14:01:48 GMT

_Version update only_

## 0.7.0
Tue, 10 Nov 2026 07:49:45 GMT

### Minor changes

- fallback: time-box the active source's getHead()/getFinalizedHead() (new `activeHeadTimeoutMs` policy, 60 s default) so a hung source fails over instead of stalling the processor; `rpc` sources gain `requestTimeout`/`retryAttempts` options, and fallback `rpc` members default to a 30 s request timeout

## 0.6.2
Mon, 14 Sep 2026 10:05:38 GMT

_Version update only_

## 0.6.1
Thu, 27 Aug 2026 13:59:40 GMT

_Version update only_

## 0.6.0
Thu, 20 Aug 2026 12:45:29 GMT

### Minor changes

- add Solana RPC and fallback data sources: SolanaRpcDataSourceBuilder (solana/rpc) and SolanaFallbackDataSourceBuilder (solana/fallback), mirroring the EVM counterparts

## 0.5.0
Thu, 30 Jul 2026 15:44:58 GMT

### Minor changes

- expose call-frame validation modes and shadow-observe consistency violations in standard EVM network presets

## 0.4.0
Thu, 16 Jul 2026 19:47:53 GMT

### Minor changes

- evm/fallback: richer `setDownstreamSources` docstring (all `type` variants + a portal/rpc `@example`) so the empty-array call site is self-documenting. evm/rpc: `network` is now typed `EvmNetwork` — the known preset slugs autocomplete while any other slug/chainId is still accepted (`KnownNetwork` is derived from the shipped presets and test-guarded against drift). Editor discoverability: the build emits a directory redirect per subpath so nested paths like `@subsquid/squid-sdk/evm/` autocomplete their children under classic (node10) resolution. The `fallback` subpath now re-exports only its intended public surface — the supervisor, its options/metrics, the policy, the all-down error, the capability-probe API, and the metrics sink; internal helpers (redactUrl, redactText, classifyError, freshnessFailure, capabilityFailure, resolvePolicy, ResolvedPolicy, Selector, SourceHealth) that were previously reachable through it are no longer exported. New subpaths: `evm/objects` (@subsquid/evm-objects), `processor` (@subsquid/batch-processor), and `store/typeorm` (@subsquid/typeorm-store; needs `typeorm`/`@subsquid/big-decimal` peers).
- feat(fallback): FallbackDataSource now exposes `getMetricsSink()`, so a fallback source passed to the batch-processor's `run()` gets its `sqd_fallback_*` gauges registered on `/metrics` automatically — no manual `addMetricsSink(fallbackMetricsSink(src))` needed. `fallbackMetricsSink` is now idempotent per registry, so a leftover manual registration alongside the automatic one no longer throws on duplicate gauge names.

## 0.3.0
Wed, 15 Jul 2026 22:15:56 GMT

### Minor changes

- evm/fallback: downstream sources are now plain tagged config objects ({type: 'portal'|'rpc'|'custom', name?, ...}) instead of builder classes; the fallback applies the shared field selection + query to every source at build(). The 'custom' escape hatch takes a buildSource(fields, requests) that receives the shared query (nothing is exempt). evm/rpc: add a fluent EvmRpcDataSourceBuilder — the RPC counterpart of evm-stream's DataSourceBuilder (identical query surface, setRpc instead of setPortal) — for standalone single-source use. The low-level evmRpcStream function is no longer part of the public evm/rpc surface (use EvmRpcDataSourceBuilder). BREAKING: removes EvmPortalDataSourceBuilder/EvmRpcDataSourceBuilder/EvmDownstreamSourceBuilder from evm/fallback and evmRpcStream/EvmRpcStreamConfig from evm/rpc; adds EvmFallbackSourceConfig and (in evm/rpc) EvmRpcDataSourceBuilder + EvmRpcOptions. Ergonomics: an RPC source with no matching network preset and no explicit rpc/method overrides now logs a warning that validation is off and Portal parity is unverified (instead of silently disabling validation); and evm/fallback re-exports AllSourcesDownError + FallbackPolicy so consumers can catch/type them without also importing @subsquid/squid-sdk/fallback.

## 0.2.0
Wed, 15 Jul 2026 01:21:06 GMT

### Minor changes

- evm/fallback: new fluent EvmFallbackDataSourceBuilder (with EvmPortalDataSourceBuilder / EvmRpcDataSourceBuilder) mirroring @subsquid/evm-stream's DataSourceBuilder. BREAKING: removes the old createEvmFallbackSource / EvmFallbackOptions / EvmFallbackSourceConfig API.

## 0.1.1
Tue, 14 Jul 2026 13:09:33 GMT

### Patches

- Release to npm via GitHub Actions trusted publishing (OIDC)

## 0.1.0
Wed, 08 Jul 2026 22:11:26 GMT

### Minor changes

- New umbrella package exposing SDK data sources and utilities as subpaths; folds in @subsquid/evm-rpc-stream and @subsquid/evm-fallback-stream (standalone versions removed) and re-exports the core *-stream and util packages.

### Patches

- Drop the `starknet` subpath: @subsquid/starknet-stream is uninstallable from npm because its @subsquid/starknet-rpc@^0.0.2 dependency is docker-policy and unpublished (only 0.0.1 on npm), which broke `npm install @subsquid/squid-sdk`.
- Add the `./package.json` subpath export (an `exports` map is a hard allowlist, so `require('@subsquid/squid-sdk/package.json')` previously threw ERR_PACKAGE_PATH_NOT_EXPORTED) and an in-package guard test keeping the `exports`/`typesVersions`/barrel maps in sync. Internal fallback-supervisor and evm/rpc refactors (shared timeout/iterator-close helpers, a `selectActive` failover generator, aggregate logs/receipts de-duplication) with no public API change.

