# Change Log - @subsquid/hyperliquid-fills-ingest

This log was last generated on Tue, 01 Dec 2026 16:59:53 GMT and should not be manually modified.

## 0.0.5
Tue, 01 Dec 2026 16:59:53 GMT

### Patches

- cold-start chunk search sorts the first and last date folders by hour, so a listing with `10.lz4` before `7.lz4` no longer hides the hour that holds the resume block

## 0.0.4
Wed, 11 Nov 2026 17:34:29 GMT

### Patches

- raise the data service socket timeout to 600 s so a cold start can finish its chunk search

## 0.0.3
Tue, 10 Nov 2026 07:49:45 GMT

### Patches

- Update dependency ranges: @aws-sdk/client-s3 ^3.1136.0, lz4 ^0.6.5

## 0.0.2
Mon, 11 May 2026 05:34:26 GMT

### Patches

- init Hyperliquid fills ingest CLI

