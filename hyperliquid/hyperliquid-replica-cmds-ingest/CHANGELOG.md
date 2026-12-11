# Change Log - @subsquid/hyperliquid-replica-cmds-ingest

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.3.0
Fri, 11 Dec 2026 16:52:57 GMT

### Minor changes

- `--skip-blocks <from-to>` (repeatable): a block range lost for good is passed over instead of failing every request; the parent_round chain is checked everywhere except across it

### Patches

- The upstream and raw-bucket S3 clients bound every network wait (connect 10 s, 120 s of silence), so a stalled read or HEAD fails and is retried instead of hanging the request

## 0.2.1
Fri, 04 Dec 2026 17:01:24 GMT

### Patches

- gateway rescues read through the shared gateway client

## 0.2.0
Fri, 04 Dec 2026 12:09:43 GMT

### Minor changes

- opt-in fallback (--fallback persist|serve): blocks upstream lacks are read from our raw bucket and, when it lacks them too, rescued from the gateway into it in 1,000-block files; a request that starts inside a hole no longer downloads the file before it again

## 0.1.0
Fri, 20 Nov 2026 14:01:48 GMT

### Minor changes

- download each archive file as concurrent byte ranges (`--download-concurrency`, default 8), retrying a range that fails or stalls

### Patches

- log a positive block count per chunk

## 0.0.3
Tue, 10 Nov 2026 07:49:45 GMT

### Patches

- Update dependency ranges: @aws-sdk/client-s3 ^3.1136.0, lz4 ^0.6.5

## 0.0.2
Mon, 11 May 2026 05:34:26 GMT

### Patches

- init Hyperliquid replica command ingest CLI

