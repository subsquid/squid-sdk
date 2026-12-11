# Change Log - @subsquid/solana-rpc

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 1.1.5
Fri, 11 Dec 2026 16:52:57 GMT

### Patches

- Head requests (`getLatestBlockhash`) go ahead of queued data calls, so the processor's head check no longer waits for a rate-limited backlog to drain

## 1.1.4
Tue, 01 Dec 2026 16:59:53 GMT

### Patches

- a batch that timed out is not retried in halves when the client does not retry timeouts (`retryTimeouts: false`)

## 1.1.3
Fri, 20 Nov 2026 14:01:48 GMT

### Patches

- `RemoteRpcPool.getRpcMetrics()` reports the metrics of its worker threads' RPC clients; batch retries in halves and bounded `Internal error` retries (kind `internal`) are counted in the retried-errors metric

## 1.1.2
Wed, 11 Nov 2026 19:54:14 GMT

### Patches

- On a reorg, report up to 100 blocks of the new chain below the fork in `ForkException.previousBlocks`, as the Portal does, so the batch processor can roll back to the last shared block instead of failing with "Unable to process fork"

## 1.1.1
Wed, 11 Nov 2026 17:34:29 GMT

### Patches

- retry transient `-32603 Service overloaded` getBlock responses through the RPC backoff instead of terminating ingestion; retry `-32603 Internal error` a bounded number of times, with a warning per retry, before failing

## 1.1.0
Mon, 14 Sep 2026 10:05:38 GMT

### Minor changes

- request Solana v1 transactions (maxSupportedTransactionVersion: 1) in getBlock batches and blockSubscribe, so block fetching no longer fails with -32015 once the v1 transaction format is active

## 1.0.0
Mon, 11 May 2026 05:34:26 GMT

### Breaking changes

- hide all data fetching tools under new `DataSource` interface

### Minor changes

- add fork-aware finalized and unfinalized RPC streams

### Patches

- Handle empty batches while applying the upper boundary limit

## 0.1.3
Sat, 09 Aug 2025 06:10:24 GMT

_Version update only_

## 0.1.2
Fri, 04 Jul 2025 17:08:54 GMT

_Version update only_

## 0.1.1
Mon, 09 Jun 2025 12:15:37 GMT

_Version update only_

## 0.1.0
Wed, 14 May 2025 19:46:11 GMT

### Minor changes

- allow to configure max number of confirmation attempts

## 0.0.4
Wed, 15 Jan 2025 18:59:13 GMT

### Patches

- fixed the polling logic error that led to processor crashes at chain head

## 0.0.3
Tue, 03 Dec 2024 11:47:42 GMT

_Version update only_

## 0.0.2
Wed, 21 Aug 2024 09:10:53 GMT

_Version update only_

## 0.0.1
Tue, 07 May 2024 07:40:43 GMT

_Version update only_

## 0.0.0
Wed, 17 Apr 2024 12:46:35 GMT

_Initial release_

