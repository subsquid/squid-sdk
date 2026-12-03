# @subsquid/hyperliquid-gateway-client

`GatewayStream`: reader of a `hyperliquid-gateway-proxy` block subscription over
`@subsquid/rpc-client`, shared by the Hyperliquid data services and archive ingests.

- Every block exactly once and in order, numbered by its own number (`blockNumber`). A replay
  after a reopen is skipped; a skipped block reopens the subscription at it, never filled in.
- A reader that falls `blockBufferSize` blocks behind closes the subscription; it is reopened
  after the last buffered block once the reader takes them. Nothing is dropped.
- Watchdogs: no new block for `subscriptionTimeout` (replays don't count), and optionally
  `staleness` (block age above a threshold without catching up).
- A failure before the stream's first block fails it; later ones reopen the subscription after
  `retryDelay`, up to `maxFailures` in a row (default: no limit).
- `stream(from?, to?, signal?)`: without `from` the stream starts at the gateway's head; without
  `to` it goes on until the reader stops.
- `raw`: each block also carries its notification's `result` as the exact text received.
- `onResubscribe(reason)`: `overflow`, `silence`, `stale` or `error`.
