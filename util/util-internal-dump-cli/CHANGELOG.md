# Change Log - @subsquid/util-internal-dump-cli

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 2.2.2
Fri, 11 Dec 2026 16:52:57 GMT

_Version update only_

## 2.2.1
Fri, 20 Nov 2026 14:01:48 GMT

### Patches

- Read the RPC metrics from an overridable `rpcMetrics()` source, so dumpers whose requests go through other clients report those

## 2.2.0
Tue, 10 Nov 2026 07:49:45 GMT

### Minor changes

- `Dumper.getArchivedBlock()`: read a block back from the destination archive
- pass the hash of the last archived block to `getBlocks()`, let a dumper register its own counters and check its options through `validateOptions()` before the dump starts

### Patches

- Report `sqd_dump_chain_height` from the head the ingest loop polls, so `/metrics` no longer waits on the RPC endpoint
- Export `sqd_chain_rpc_retried_errors_total` by kind

## 2.1.0
Mon, 14 Sep 2026 10:49:58 GMT

### Minor changes

- add `--compression` and `--compression-level` options

## 2.0.0
Mon, 11 May 2026 05:34:26 GMT

### Breaking changes

- implement new raw archive data conventions

## 1.1.1
Mon, 09 Jun 2025 13:01:23 GMT

### Patches

- adapt for the latest changes in rpc-client

## 1.1.0
Mon, 09 Jun 2025 12:15:37 GMT

### Minor changes

- Add block metrics tracking with timestamp caching and prometheus integration for dumper operations

## 1.0.0
Mon, 07 Oct 2024 08:48:33 GMT

### Breaking changes

- change data chunk naming pattern

## 0.4.0
Thu, 25 Jul 2024 11:48:18 GMT

### Minor changes

- add prometheus metrics for S3 file system handler

## 0.3.0
Wed, 15 May 2024 10:11:41 GMT

### Minor changes

- Write raw blocks in fix-sized batches to fix reproducilbility issues.

## 0.2.0
Tue, 07 May 2024 07:40:43 GMT

### Minor changes

- allow to disable chain continuity validation

## 0.1.0
Wed, 17 Apr 2024 12:46:35 GMT

### Minor changes

- allow less than 1 rps rate limits

## 0.0.1
Sun, 17 Mar 2024 23:20:20 GMT

_Initial release_

