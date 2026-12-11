# Change Log - @subsquid/evm-rpc

This log was last generated on Fri, 11 Dec 2026 16:52:57 GMT and should not be manually modified.

## 0.6.0
Fri, 11 Dec 2026 16:52:57 GMT

### Minor changes

- Support the OP Stack post-execution transaction (type 0x7d, Lagoon upgrade): it enters the transactions root as 0x7d followed by its payload, has no signature to check, may come without a nonce, and its call frame, which records no execution, is dropped like an empty one

### Patches

- Head requests (`getHeight`, `getLatestBlockhash`) go ahead of queued data calls, so the processor's head check no longer waits for a rate-limited backlog to drain
- The HyperEVM system transaction check no longer expects a system transaction that eth_getSystemTxsByBlockHash lists with a gas limit of 0: it cannot run, the block does not have it, and HyperCore emits it again later with the same nonce
- Accept the Tempo configurable account signature (T14), which the node sends as RLP hex: as a 0x76 transaction signature, inside a keychain signature and as a key authorization signature. It enters the transaction hash as 0x05 followed by the RLP, and the account it names is the sender

## 0.5.1
Fri, 04 Dec 2026 17:01:24 GMT

### Patches

- A selfdestruct frame that repeats an earlier movement of its executing account is no longer suspected of being a stale tracer entry when that account was credited after the movement, so such blocks are accepted without an opcode trace (#681)

## 0.5.0
Tue, 01 Dec 2026 16:59:53 GMT

### Minor changes

- `EvmRpcClient.isTimeoutError()` also recognises timeouts a proxy reports in its own terms (a nested `ErrEndpointRequestTimeout` or `ErrFailsafeTimeoutExceeded` cause, a timeout message, including in an HTTP 500 batch answer), so `retryTimeouts: false` leaves them out of the retries too; and a batch that timed out is not retried in halves when the client does not retry timeouts
- Check that trace_replayBlockTransactions returned exactly one replay for every transaction (traceReplayCompleteness: off|observe|reject, off by default); an unmatchable replay entry now marks the block invalid instead of failing an assertion

### Patches

- Fixed debug trace transaction membership checks and restricted missing Polygon traces to state-sync transactions.

## 0.4.0
Fri, 20 Nov 2026 14:01:48 GMT

### Minor changes

- `stubCalldataFloorFailures`: trace a block per transaction when the node fails to trace it, and store a transaction the chain included below the EIP-7623 calldata floor, which nodes cannot trace, as a failed root frame once its receipt confirms that outcome
- `hyperliquidSystemTxOracle` takes a function that makes the client from the chain's official RPC URL; `requireHyperliquidSystemTxOracle` fetches a block again until the oracle answers for it
- `hyperliquidSystemTxOracle`: hold HyperEVM blocks to the system transactions of an `eth_getSystemTxsByBlockHash` endpoint, by sender and nonce

### Patches

- Accept PascalCase debug call-frame types (zkSync-era nodes) in frame verification
- recover selfdestruct frames misreported by revm-based tracers from built-in tracers (opcode logger and `prestateTracer`) first, so upstreams that refuse a custom JS tracer no longer leave such a block rejected; the JS tracer remains the fallback
- Count a batch retried in halves in the client's retried-errors metric
- HyperEVM: a body and receipts that disagree on a system transaction, or an answer without one an earlier answer for the block had, mark the block invalid and fetch it again; a receipt of a transaction missing from the body no longer throws from the logs bloom check

## 0.3.2
Wed, 11 Nov 2026 19:54:14 GMT

### Patches

- On a reorg, report up to 100 blocks of the new chain below the fork in `ForkException.previousBlocks`, as the Portal does, so the batch processor can roll back to the last shared block instead of failing with "Unable to process fork"

## 0.3.1
Wed, 11 Nov 2026 17:34:29 GMT

### Patches

- bind an opcode-traced selfdestruct to its own `SELFDESTRUCT` frame whichever the client reports first, so a genuine selfdestruct traced by newer reth is confirmed instead of rejected

## 0.3.0
Tue, 10 Nov 2026 07:49:45 GMT

### Minor changes

- Verify Amsterdam headers (blockAccessListHash, slotNumber) and optionally fetch and verify EIP-7928 block access lists; a block that stays invalid on the finalized polling path now fails the stream instead of stalling it
- export `ChainUtils` and the block checks of `Rpc` (`checkBlockHeader()`, `checkBlockLogs()`, `checkBlockReceipts()`, `checkStoredDebugFrame()`), make `Rpc.getChainUtils()` public. Add `ChainUtils.getRootTransactions()` and `ChainUtils.calculateTransactionHash()`
- Validate debug call frames and state diffs against receipt status, gasUsed and transaction fees (--consensus-anchor-validation, --consensus-anchor-rules)

### Patches

- Validate transaction nonce as a wide quantity so Tempo 0x76 uint64 nonces no longer crash the dumper
- consensus anchors: the `gas` rule skips a zero-priced transaction whose receipt reports no gas (HyperEVM HyperCore system transactions)
- disable cronos specific logic
- export `checkConsensusAnchors` and the system-address balance helpers, for checks of blocks that did not come through `Rpc`
- accept the empty call frame Scroll returns for an L1 message that fails before execution, rejecting empty frames everywhere else with a clear error; verify the transactions root of blocks with Scroll L1 messages
- Classify retried errors as rate_limit, transient, internal or no_result for metrics
- Retry transient provider and proxy errors: rate limits under code -32429, error text or null in place of a result, and upstream-unavailable or block-not-yet-available messages
- recover selfdestruct call frames misreported by revm-based tracers with an opcode-level trace, and reject the block when they cannot be recovered
- Retry transaction pre-check failures (insufficient funds, nonce too low or high, intrinsic gas too low) returned while tracing a mined block, under any code or proxy cause
- Accept a nonce above 2^53 in Tempo AA and Frontier EIP-7702 authorizations

## 0.2.0
Mon, 14 Sep 2026 10:05:38 GMT

### Minor changes

- Make the head poll interval configurable through `EvmRpcDataSourceOptions.headPollInterval`. Defaults to the previous hard-coded 100ms.
- expose Avalanche block header fields on GetBlock, verify block hashes and the extDataHash commitment

### Patches

- fall back to per-transaction debug tracing and receipts when a block response is too large

## 0.1.0
Thu, 30 Jul 2026 15:44:58 GMT

### Minor changes

- validate debug call-frame mapper safety and add off, observe, and reject modes for semantic consistency checks

### Patches

- encode Stable 0x3f transaction nonceKey as a quantity (uint) instead of a byte string

## 0.0.5
Wed, 15 Jul 2026 22:15:56 GMT

### Patches

- fix(data-source): decouple finalization from head ingestion — the finalizer no longer emits the finalized head as its own empty batch (which shared the output queue with head blocks and could stall ingestion). The latest finalized head is now attached to the next head batch instead; deferring it is safe because finality lags the head and the consumer max-guards it. Part of NET-408.

## 0.0.4
Wed, 15 Jul 2026 01:21:06 GMT

### Patches

- trace_block: pass block.number instead of block.hash, and fail early if traces are missing for any transaction

## 0.0.3
Tue, 14 Jul 2026 13:09:33 GMT

### Patches

- Release to npm via GitHub Actions trusted publishing (OIDC)
- Add pre-Byzantium post-state root to receipts verification (allows verifying receipts for Ethereum mainnet blocks 0 - 4,369,999)

## 0.0.2
Mon, 01 Jun 2026 19:32:22 GMT

### Patches

- The log ordering issue fix + support for debug_traceBlockByNumber

## 0.0.1
Mon, 11 May 2026 05:34:26 GMT

### Patches

- init EVM RPC data source

