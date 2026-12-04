# Change Log - @subsquid/hyperliquid-replica-cmds-data-service

This log was last generated on Fri, 04 Dec 2026 17:01:24 GMT and should not be manually modified.

## 0.1.0
Fri, 04 Dec 2026 17:01:24 GMT

### Minor changes

- reads the gateway through @subsquid/hyperliquid-gateway-client: blocks are numbered by their height, a replay or a skipped height no longer misnumbers blocks, and a lagging consumer costs a resubscribe instead of dropped blocks; --gateway-block-queue-size (default now 1000) is the lag before the resubscribe

## 0.0.3
Tue, 10 Nov 2026 07:49:45 GMT

### Patches

- Exit when data ingestion fails before the first block, instead of serving the initial block without ever restarting ingestion

## 0.0.2
Mon, 11 May 2026 05:34:26 GMT

### Patches

- init Hyperliquid replica command data service

