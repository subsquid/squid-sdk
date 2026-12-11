# Change Log - @subsquid/hyperliquid-archive-recovery

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.3.0
Fri, 11 Dec 2026 16:52:57 GMT

### Minor changes

- `LayeredReader` option `skip`: a gap lying entirely inside a range declared lost is passed over instead of failing (raw bucket still read first); `parseBlockRange`

## 0.2.0
Fri, 04 Dec 2026 17:01:24 GMT

### Minor changes

- `GatewayRangeStream` is replaced by `RawGateway`, a bounded reader over @subsquid/hyperliquid-gateway-client with raw text from rpc-client; no direct `ws` dependency

## 0.1.0
Fri, 04 Dec 2026 12:09:43 GMT

### Minor changes

- new: rescues blocks missing from Hyperliquid's upstream bucket from the gateway into our raw bucket in upstream layout, with byte-level validation against upstream

