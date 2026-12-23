# @subsquid/hyperliquid-archive-recovery

Shared parts of the Hyperliquid archive ingests' fallback for blocks that Hyperliquid's
upstream bucket lacks (it has lost block ranges across node restarts).

Source order for every block: **upstream → our raw bucket → the gateway**. Blocks taken from the
gateway are written to the raw bucket, in upstream layout, before they are served, so a later
resync from upstream finds them there.

- `LayeredReader`: the source order above over two buckets in upstream layout, with the modes
  `off` (upstream only: a gap fails the request), `persist` (also rescue into the raw bucket in
  the background) and `serve` (also serve from the raw bucket). Option `skip` declares block
  ranges lost for good (`parseBlockRange('<from>-<to>')`): a gap lying entirely inside one is
  passed over in every mode, after the raw bucket was tried; any other gap still fails. The
  replica-cmds ingest exposes it as `--skip-blocks`.
  The gateway's history is short, and per stream: hours for replica-cmds, days for fills. A
  rescue must start within that window, so run `serve` with a short `--fallback-delay` where
  upstream publishes often (replica-cmds files arrive about every 12 minutes).
- `RawGateway`: blocks `from..to` of a `hyperliquid-gateway-proxy` subscription (options:
  `subscribe`, `notification`, `unsubscribe` method names and `blockNumber`), each with its JSON
  text byte for byte. Built on `GatewayStream` of `@subsquid/hyperliquid-gateway-client`, so it
  is lossless: a slow reader costs a resubscribe after the last buffered block, and a failed or
  silent subscription is reopened after the last block delivered, up to `maxFailures` in a row.
  A failure before a stream's first block fails it at once. Each stream has its own connection,
  closed when it ends.
- `Recovery`: runs at most one rescue job in the background and decides when one may start: a
  proven gap at once, a missing next file only after upstream has delivered nothing new for a
  delay. Requests never wait for a job. A job whose data failed validation keeps failing the
  requests for its range.
- `PatchStore`: uploads to the raw bucket, reads each object back and checks its SHA-256, and
  logs path, size and hash of every upload (what a record of the rescue needs).
- `RecoveryMetrics`:
  - `sqd_hl_fallback_blocks_total{source="raw"|"gateway"}`: blocks served from the raw bucket,
    blocks rescued into it;
  - `sqd_hl_fallback_jobs_total{trigger="gap"|"end", result="started"|"succeeded"|"failed"|"invalid"}`;
  - `sqd_hl_fallback_job_running`.

The dataset-specific parts (file layout, unit building, validation rules) live in
`@subsquid/hyperliquid-fills-ingest` and `@subsquid/hyperliquid-replica-cmds-ingest`.
