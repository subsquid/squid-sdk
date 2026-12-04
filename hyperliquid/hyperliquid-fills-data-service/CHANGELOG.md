# Change Log - @subsquid/hyperliquid-fills-data-service

This log was last generated on Fri, 04 Dec 2026 17:01:24 GMT and should not be manually modified.

## 0.1.0
Fri, 04 Dec 2026 17:01:24 GMT

### Minor changes

- reads the gateway through @subsquid/hyperliquid-gateway-client: a lagging consumer costs a resubscribe instead of dropped blocks; --gateway-block-queue-size (default now 1000) is the lag before the resubscribe

### Patches

- a block missing from the gateway stream fails the stream, which then restarts from the head, instead of being served as an empty block timestamped 1970

## 0.0.4
Tue, 10 Nov 2026 07:49:45 GMT

### Patches

- Exit when data ingestion fails before the first block, instead of serving the initial block without ever restarting ingestion

## 0.0.3
Thu, 30 Jul 2026 15:44:58 GMT

### Patches

- reopen the gateway subscription when it keeps streaming stale blocks

## 0.0.2
Mon, 11 May 2026 05:34:26 GMT

### Patches

- init Hyperliquid fills data service

