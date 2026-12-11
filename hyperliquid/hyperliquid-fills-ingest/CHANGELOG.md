# Change Log - @subsquid/hyperliquid-fills-ingest

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.1.2
Fri, 11 Dec 2026 16:52:57 GMT

### Patches

- The upstream and raw-bucket S3 clients bound every network wait (connect 10 s, 120 s of silence), so a stalled read or HEAD fails and is retried instead of hanging the request

## 0.1.1
Fri, 04 Dec 2026 17:01:24 GMT

### Patches

- gateway rescues read through the shared gateway client

## 0.1.0
Fri, 04 Dec 2026 12:09:43 GMT

### Minor changes

- opt-in fallback (--fallback persist|serve): blocks upstream lacks are read from our raw bucket and, when it lacks them too, rescued from the gateway into it; the cold-start search uses real listings, so a middle date folder missing an hour no longer fails it with NoSuchKey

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

