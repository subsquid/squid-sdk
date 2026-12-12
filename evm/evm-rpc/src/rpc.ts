import { Logger, createLogger } from '@subsquid/logger'
import { CallOptions, RetryError, RpcError, RpcProtocolError, RpcResponseTooLargeError } from '@subsquid/rpc-client'
import {
    array,
    BYTES,
    DataValidationError,
    GetSrcType,
    NAT,
    nullable,
    object,
    option,
    Validator
} from '@subsquid/util-internal-validation'
import { addErrorContext, assertNotNull, groupBy, last, wait } from '@subsquid/util-internal'
import {
    GetBlock,
    Receipt,
    TraceFrame,
    DebugFrame,
    DebugStateDiff,
    DebugStateDiffResult,
    DebugFrameResult,
    TraceReplayTraces,
    TraceTransactionReplay,
    getTraceTransactionReplayValidator,
    BlockAccessList,
    Transaction,
    Log
} from './rpc-data'
import { Block, DataRequest, Qty, Bytes, Bytes32 } from './types'
import { qty2Int, toQty, getTxHash } from './util'
import { BlockCheckOptions, checkBlockHeader, checkBlockLogs, checkBlockReceipts } from './block-checks'
import { ChainUtils } from './chain-utils'
import { EvmRpcClient } from './rpc-client'
import {
    calldataFloorGas,
    checkCallFrameTree,
    checkConsensusAnchors,
    checkDebugFrameStructure,
    CONSENSUS_ANCHOR_RULES,
    type ConsensusAnchorInput,
    type ConsensusAnchorRule,
    type ConsensusAnchorViolation,
    DefectiveSelfdestruct,
    findDefectiveSelfdestructs,
    isNoopCallFrame,
    isPostExecTransaction,
    repairDefectiveSelfdestruct,
    builtinSelfdestructEvents,
    type CallFrame,
    type OpcodeStep,
    type Prestate,
    SelfdestructEvent,
    selfdestructEvents,
    systemBalanceDeltaFromPrestate,
    systemBalanceDeltaFromReplay,
} from './verification'
import { SELFDESTRUCT_TRACER } from './selfdestruct-tracer'
import { RpcErrorInfo } from '@subsquid/rpc-client/lib/interfaces'


export type Commitment = 'finalized' | 'latest'
export const CALL_FRAME_VALIDATION_MODES = ['off', 'observe', 'reject'] as const
const CALL_FRAME_VIOLATION_SAMPLE_LIMIT = 3
const SELFDESTRUCT_TRACE_RETRY_ATTEMPTS = 2
/**
 * Largest opcode log the built-in selfdestruct recovery reads: about 450k steps at
 * the ~300 bytes a step with its stack takes. Parsed, a log takes ~1.6x its size in
 * a V8 heap and ~9x in the Rust verifier, so the same cap keeps a big transaction
 * well inside both. The `limit` option of the opcode logger cannot bound it: some
 * clients ignore it and others count something other than steps.
 */
export const SELFDESTRUCT_OPCODE_LOG_MAX_BYTES = 128 * 1024 * 1024

/**
 * Controls semantic call-frame consistency checks. Structural requirements needed
 * by normalization are enforced independently in every mode.
 */
export type CallFrameValidationMode = (typeof CALL_FRAME_VALIDATION_MODES)[number]


export const CONSENSUS_ANCHOR_VALIDATION_MODES = ['off', 'observe', 'reject'] as const

/**
 * Controls the checks of debug call frames and state diffs against receipt status,
 * receipt gasUsed and transaction fees: `off` skips them, `observe` logs one bounded
 * violation summary per block and accepts it, `reject` marks the block invalid so it
 * is fetched again.
 */
export type ConsensusAnchorValidationMode = (typeof CONSENSUS_ANCHOR_VALIDATION_MODES)[number]

export { CONSENSUS_ANCHOR_RULES, type ConsensusAnchorRule }

// For checks of blocks that did not come through `Rpc`, such as a dumper's streamed blocks
export {
    checkConsensusAnchors,
    type ConsensusAnchorInput,
    type ConsensusAnchorViolation,
    systemBalanceDeltaFromPrestate,
    systemBalanceDeltaFromReplay,
}

/**
 * Why the receipts of a block do not match its body transaction for transaction, or undefined when they do
 */
function findReceiptMismatch(block: Block, receipts: Receipt[], utils: ChainUtils): string | undefined {
    let bodyHashes = new Set(block.block.transactions.map(tx => getTxHash(tx).toLowerCase()))
    let foreign = receipts.find(receipt => !bodyHashes.has(receipt.transactionHash.toLowerCase()))
    if (foreign != null) {
        return utils.isHyperliquidSystemReceipt(foreign)
            ? `system transaction mismatch: eth_getBlockReceipts has system transaction ${foreign.transactionHash}, the block body does not`
            : `eth_getBlockReceipts has a receipt of transaction ${foreign.transactionHash}, which is not in the block body`
    }
    let receiptHashes = new Set(receipts.map(receipt => receipt.transactionHash.toLowerCase()))
    for (let tx of block.block.transactions) {
        if (receiptHashes.has(getTxHash(tx).toLowerCase())) continue
        return typeof tx !== 'string' && utils.isHyperliquidSystemTransaction(tx)
            ? `system transaction mismatch: the block body has system transaction ${tx.hash}, eth_getBlockReceipts does not`
            : `got invalid number of receipts from eth_getBlockReceipts`
    }
    if (utils.hasHyperliquidSystemTransactions) {
        // Log indices count the logs of every transaction, system ones included. Receipts whose logs do not
        // run 0, 1, 2, ... lost some transaction's logs: an answer that dropped a system transaction from
        // both the body and the receipts, without renumbering the rest.
        let indices = receipts.flatMap(receipt => receipt.logs.map(log => qty2Int(log.logIndex))).sort((a, b) => a - b)
        let gap = indices.findIndex((index, i) => index !== i)
        if (gap >= 0) {
            return `system transaction mismatch: the receipt logs skip log index ${gap}, an answer left out a transaction's logs`
        }
    }
    return undefined
}

/**
 * Why the logs of a block do not fit its body, or undefined when they do
 */
function findLogMismatch(block: Block, logs: Log[], utils: ChainUtils): string | undefined {
    let bodyHashes = new Set(block.block.transactions.map(tx => getTxHash(tx).toLowerCase()))
    let foreign = logs.find(log => !bodyHashes.has(log.transactionHash.toLowerCase()))
    if (foreign != null) {
        return utils.hasHyperliquidSystemTransactions
            ? `system transaction mismatch: eth_getLogs has a log of transaction ${foreign.transactionHash}, the block body does not`
            : `eth_getLogs has a log of transaction ${foreign.transactionHash}, which is not in the block body`
    }
    if (utils.hasHyperliquidSystemTransactions) {
        let indices = logs.map(log => qty2Int(log.logIndex)).sort((a, b) => a - b)
        let gap = indices.findIndex((index, i) => index !== i)
        if (gap >= 0) {
            return `system transaction mismatch: eth_getLogs skips log index ${gap}, an answer left out a transaction's logs`
        }
    }
    return undefined
}

function systemTxKey(from: string, nonce: Qty | number): string {
    return `${from.toLowerCase()}:${BigInt(nonce)}`
}

/**
 * An oracle answer as "sender:nonce" keys of the system transactions the block must have; undefined for
 * anything but a list of transactions.
 *
 * The oracle lists every system transaction HyperCore emitted for the block, also one with a gas limit of 0.
 * Such a transaction cannot run: the block does not have it, and HyperCore emits it again later with the same
 * nonce (block 53,007,776 of mainnet). It is left out of the keys.
 */
function parseSystemTxOracleAnswer(txs: unknown): Set<string> | undefined {
    if (!Array.isArray(txs)) return undefined
    try {
        let keys = new Set<string>()
        for (let tx of txs as any[]) {
            let key = systemTxKey(tx.from, tx.nonce)
            if (tx.gas == null || BigInt(tx.gas) !== 0n) keys.add(key)
        }
        return keys
    } catch {
        return undefined
    }
}

/** `promise`, or a rejection once `ms` have passed; the promise is left to settle unread. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('system transaction oracle deadline passed')), ms)
    })
    promise.catch(() => {})
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

const SYSTEM_TX_ORACLE_RETRY_ATTEMPTS = 1
const SYSTEM_TX_ORACLE_TIMEOUT_MS = 10_000
// queueing, connecting and every attempt together
const SYSTEM_TX_ORACLE_DEADLINE_MS = 25_000

// A required oracle that does not know a block is asked again this many times, this far apart
const SYSTEM_TX_ORACLE_REQUIRED_REASKS = 3
const SYSTEM_TX_ORACLE_REQUIRED_REASK_INTERVAL_MS = 1_000
// The longest pause between asks while a required oracle is unavailable
const SYSTEM_TX_ORACLE_MAX_WAIT_MS = 30_000
// An oracle error for one block, told apart from the null of a block the oracle does not know
const ORACLE_ITEM_ERROR = Symbol('oracle item error')

// A warning about the system transaction oracle giving no answer, at most this often
const SYSTEM_TX_ORACLE_WARNING_INTERVAL_MS = 10 * 60 * 1000

// How many blocks' worth of HyperEVM system transaction evidence Rpc keeps
const SYSTEM_TRANSACTION_EVIDENCE_BLOCKS = 10_000

export const DEFAULT_CONSENSUS_ANCHOR_RULES: readonly ConsensusAnchorRule[] = ['status', 'gas']

/** Parses a comma-separated rule list such as `status,gas,system-gas,system-fee`. */
export function parseConsensusAnchorRules(list: string): ConsensusAnchorRule[] {
    let rules = list.split(',').map(r => r.trim()).filter(r => r.length > 0)
    for (let rule of rules) {
        if (!(CONSENSUS_ANCHOR_RULES as readonly string[]).includes(rule)) {
            throw new Error(
                `unknown consensus anchor rule "${rule}", expected one of: ${CONSENSUS_ANCHOR_RULES.join(', ')}`
            )
        }
    }
    if (rules.length === 0) throw new Error('consensus anchor rule list is empty')
    return rules as ConsensusAnchorRule[]
}

const CONSENSUS_ANCHOR_VIOLATION_SAMPLE_LIMIT = 3

export const TRACE_REPLAY_COMPLETENESS_MODES = ['off', 'observe', 'reject'] as const
const MISSING_TRACE_REPLAY_SAMPLE_LIMIT = 3

/**
 * Controls the check that `trace_replayBlockTransactions` returned exactly one replay for
 * every transaction of the block: `off` skips it, `observe` logs the block's missing or
 * repeated replays and accepts it, `reject` marks the block invalid so it is fetched again.
 */
export type TraceReplayCompletenessMode = (typeof TRACE_REPLAY_COMPLETENESS_MODES)[number]


interface ConsensusAnchorViolationSample extends ConsensusAnchorViolation {
    transactionIndex: number
    transactionHash: Bytes32
}


interface CallFrameViolationSample {
    transactionIndex: number
    transactionHash: Bytes32
    violation: string
}


export interface RpcOptions extends BlockCheckOptions {
    client: EvmRpcClient,
    finalityConfirmation?: number
    /**
     * Check fetched block access lists against the `blockAccessListHash`
     * header field. Proves the list belongs to the block only together with
     * `verifyBlockHash`.
     */
    verifyBlockAccessListHash?: boolean
    /**
     * `off` skips semantic checks, `observe` logs one bounded violation summary
     * per block while accepting it, and `reject` marks violations invalid.
     * `reject` requires transaction root and sender verification.
     */
    callFrameValidation?: CallFrameValidationMode
    /**
     * Checks debug call frames and state diffs against receipts, see
     * {@link ConsensusAnchorValidationMode}. Needs receipts and debug call frames
     * in the data request; the `system-fee` rule also needs state diffs.
     */
    consensusAnchorValidation?: ConsensusAnchorValidationMode
    /** Rules to apply, {@link DEFAULT_CONSENSUS_ANCHOR_RULES} by default. */
    consensusAnchorRules?: readonly ConsensusAnchorRule[]
    /**
     * Checks that trace replays (trace API state diffs and traces) cover every
     * transaction, see {@link TraceReplayCompletenessMode}. `off` by default.
     */
    traceReplayCompleteness?: TraceReplayCompletenessMode
    useGasUsedForReceiptsRoot?: boolean
    /**
     * HyperEVM only: an endpoint that serves `eth_getSystemTxsByBlockHash` (the official RPC does).
     * Each block's system transactions are compared with its answer by sender and nonce (the official
     * node signs them differently, so hashes differ), and a block that disagrees is invalid and fetched
     * again. This catches a system transaction left out of the body and the receipts alike, which no
     * check of a single answer can. A function is called once, on HyperEVM only, with the chain's official
     * RPC URL, and gives the client to use. When the oracle fails or does not know a block, the block is
     * taken without this check and a warning is logged, unless {@link requireHyperliquidSystemTxOracle}.
     */
    hyperliquidSystemTxOracle?: EvmRpcClient | ((officialRpcUrl: string) => EvmRpcClient)
    /**
     * HyperEVM only: a block is taken only once the oracle has answered for it. While the oracle is
     * unavailable (its call fails, or errs for the block) getBlockBatch() waits for it, asking again with a
     * growing pause, so a dump stalls instead of taking blocks unchecked or spending their retries. A block
     * the oracle answers it does not know is asked about a few more times, a second apart, then marked
     * invalid and fetched again. Without an oracle, getBlockBatch() throws.
     */
    requireHyperliquidSystemTxOracle?: boolean
}


/**
 * Queue priority of head requests (`getHeight`, `getLatestBlockhash`). The client serves lower
 * values first and data calls use 0, so a head request waits only for a free request slot, not
 * for every data call queued before it: under `rateLimit` a backlog would otherwise hold the
 * processor's head check for as long as the backlog takes to drain.
 */
const HEAD_REQUEST_PRIORITY = -1


export class Rpc {
    private client: EvmRpcClient
    private finalityConfirmation?: number
    private checks: BlockCheckOptions
    private verifyBlockAccessListHash?: boolean
    private callFrameValidation: CallFrameValidationMode
    private consensusAnchorValidation: ConsensusAnchorValidationMode
    private consensusAnchorRules: ReadonlySet<ConsensusAnchorRule>
    private consensusAnchorInputsMissingLogged = false
    // HyperEVM: the system transactions any answer has shown for a block hash (see checkHyperliquidSystemTransactions)
    // by block hash: transaction hash -> "sender:nonce" where the answer gave it (a body), undefined otherwise (a receipt)
    private systemTransactionEvidence = new Map<string, Map<string, string | undefined>>()
    // made on HyperEVM, from the chain's official RPC URL, when the option is a function
    private makeSystemTxOracle?: (officialRpcUrl: string) => EvmRpcClient
    private systemTxOracle?: EvmRpcClient
    private requireSystemTxOracle: boolean
    // The oracle's system transactions of a block hash, as "sender:nonce"; a block's answer never changes
    private systemTxOracleAnswers = new Map<string, Set<string>>()
    private systemTxOracleUnavailable = {count: 0, sinceWarning: 0, lastWarning: 0}
    // The oracle call in flight, if any; settles without an error
    private systemTxOracleCall?: Promise<void>
    private traceReplayCompleteness: TraceReplayCompletenessMode
    private useGasUsedForReceiptsRoot?: boolean
    private log: Logger
    private receiptsMethod?: GetReceiptsMethod
    private chainUtils?: ChainUtils

    constructor(options: RpcOptions) {
        this.client = options.client
        let oracle = options.hyperliquidSystemTxOracle
        if (typeof oracle == 'function') this.makeSystemTxOracle = oracle
        else this.systemTxOracle = oracle
        this.requireSystemTxOracle = options.requireHyperliquidSystemTxOracle ?? false
        this.finalityConfirmation = options.finalityConfirmation
        this.checks = {
            verifyBlockHash: options.verifyBlockHash,
            verifyExtDataHash: options.verifyExtDataHash,
            verifyTxSender: options.verifyTxSender,
            verifyTxRoot: options.verifyTxRoot,
            verifyReceiptsRoot: options.verifyReceiptsRoot,
            verifyWithdrawalsRoot: options.verifyWithdrawalsRoot,
            verifyLogsBloom: options.verifyLogsBloom,
            checkLogIndex: options.checkLogIndex,
            checkCumulativeGasUsed: options.checkCumulativeGasUsed
        }
        this.verifyBlockAccessListHash = options.verifyBlockAccessListHash
        this.callFrameValidation = options.callFrameValidation ?? 'off'
        if (!CALL_FRAME_VALIDATION_MODES.includes(this.callFrameValidation)) {
            throw new Error(`unsupported callFrameValidation mode: ${this.callFrameValidation}`)
        }
        if (this.callFrameValidation === 'reject' && (!options.verifyTxRoot || !options.verifyTxSender)) {
            throw new Error(
                "callFrameValidation 'reject' requires verifyTxRoot and verifyTxSender"
            )
        }
        this.consensusAnchorValidation = options.consensusAnchorValidation ?? 'off'
        if (!CONSENSUS_ANCHOR_VALIDATION_MODES.includes(this.consensusAnchorValidation)) {
            throw new Error(`unsupported consensusAnchorValidation mode: ${this.consensusAnchorValidation}`)
        }
        let rules = options.consensusAnchorRules ?? DEFAULT_CONSENSUS_ANCHOR_RULES
        if (rules.length === 0) {
            // An empty rule set would let enabled validation accept every block.
            throw new Error('consensusAnchorRules is empty')
        }
        for (let rule of rules) {
            if (!CONSENSUS_ANCHOR_RULES.includes(rule)) {
                throw new Error(`unknown consensus anchor rule: ${rule}`)
            }
        }
        this.consensusAnchorRules = new Set(rules)
        // Receipts and transactions are only anchors once checked against what the block
        // commits to: the receipts root (gasUsed through cumulativeGasUsed, unless gasUsed
        // is what the root encodes), the transactions root and the senders.
        if (
            this.consensusAnchorValidation === 'reject' &&
            !(
                options.verifyReceiptsRoot &&
                (options.checkCumulativeGasUsed || options.useGasUsedForReceiptsRoot) &&
                options.verifyTxRoot &&
                options.verifyTxSender
            )
        ) {
            throw new Error(
                "consensusAnchorValidation 'reject' requires verifyReceiptsRoot, checkCumulativeGasUsed " +
                    '(or useGasUsedForReceiptsRoot), verifyTxRoot and verifyTxSender'
            )
        }
        this.traceReplayCompleteness = options.traceReplayCompleteness ?? 'off'
        if (!TRACE_REPLAY_COMPLETENESS_MODES.includes(this.traceReplayCompleteness)) {
            throw new Error(`unsupported traceReplayCompleteness mode: ${this.traceReplayCompleteness}`)
        }
        this.useGasUsedForReceiptsRoot = options.useGasUsedForReceiptsRoot
        this.log = createLogger('sqd:evm-rpc')
    }

    /** RPC endpoint URL — exposed so error paths outside this class can name
     * the failing provider in logs and error context. */
    get endpoint(): string {
        return this.client.url
    }

    getConcurrency(): number {
        return this.client.getConcurrency()
    }

    call<T = any>(method: string, params?: any[], options?: CallOptions<T>): Promise<T> {
        return this.client.call(method, params, options)
    }

    batchCall<T = any>(batch: { method: string, params?: any[] }[], options?: CallOptions<T>): Promise<T[]> {
        return this.client.batchCall(batch, options)
    }

    async getHeight(): Promise<number> {
        let height: Qty = await this.call('eth_blockNumber', undefined, {priority: HEAD_REQUEST_PRIORITY})
        return qty2Int(height)
    }

    async getLatestBlockhash(commitment: Commitment): Promise<LatestBlockhash> {
        let qtyOrCommitment: Qty | Commitment
        if (commitment == 'finalized' && this.finalityConfirmation != null) {
            let height = await this.getHeight()
            qtyOrCommitment = toQty(Math.max(0, height - this.finalityConfirmation))
        } else {
            qtyOrCommitment = commitment
        }
        let block = await this.call('eth_getBlockByNumber', [qtyOrCommitment, false], {
            priority: HEAD_REQUEST_PRIORITY,
            validateResult: getResultValidator(GetBlock)
        })
        return {
            number: qty2Int(block.number),
            hash: block.hash
        }
    }

    async getFinalizedBlockBatch(numbers: number[]): Promise<Block[]> {
        let blockhash = await this.getLatestBlockhash('finalized')
        let finalized = numbers.filter(n => n <= blockhash.number)
        return this.getBlockBatch(finalized)
    }

    async getBlockBatch(numbers: number[], req?: DataRequest): Promise<Block[]> {
        let transactionsRequested = req?.transactions ?? false
        // Semantic checks need the sender and target from full transaction
        // objects. Fetch those details internally even when the caller only
        // requested transaction hashes, then restore the requested shape.
        let needsTransactionsForCallFrameValidation =
            !!req?.traces &&
            !req.useTraceApi &&
            (this.callFrameValidation !== 'off' || this.consensusAnchorValidation !== 'off')
        // Whether an empty call frame is legitimate depends on the transaction type.
        let needsTransactionsForEmptyCallFrames =
            !!req?.traces && !req.useTraceApi && (await this.getChainUtils()).mayAnswerEmptyCallFrames
        // A stand-in call frame is built from the transaction's gas limit, input and target
        let needsTransactionsForCalldataFloorStubs =
            !!req?.traces && !req.useTraceApi && !!req.stubCalldataFloorFailures
        let utils = await this.getChainUtils()
        // The oracle comparison needs each system transaction's sender and nonce
        let askSystemTxOracle = utils.hasHyperliquidSystemTransactions && this.getSystemTxOracle(utils) != null
        let withTransactions =
            transactionsRequested ||
            needsTransactionsForCallFrameValidation ||
            needsTransactionsForEmptyCallFrames ||
            needsTransactionsForCalldataFloorStubs ||
            askSystemTxOracle
        let blocks = await this.getBlocks(numbers, withTransactions)

        let chain: Block[] = []

        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            if (block == null) break
            if (i > 0 && chain[i - 1].block.hash !== block.block.parentHash) break
            chain.push(block)
        }

        // asked while the rest of the block data is fetched, so it adds no latency of its own
        // A batch whose enrichment fails stops waiting for the oracle: the error is the batch's answer
        let oracleAbort = new AbortController()
        let oracleAnswers = askSystemTxOracle ? this.askSystemTxOracle(chain, oracleAbort.signal) : undefined
        oracleAnswers?.catch(() => {})

        try {
            await this.addRequestedData(chain, req)
        } catch (err) {
            oracleAbort.abort()
            throw err
        }

        if (utils.hasHyperliquidSystemTransactions) {
            let answers = oracleAnswers != null ? await oracleAnswers : undefined
            for (let block of chain) {
                let oracle = answers?.get(block.hash.toLowerCase())
                this.checkHyperliquidSystemTransactions(block, utils, oracle)
                if (answers != null) this.checkAgainstSystemTxOracle(block, oracle, utils)
            }
        }

        // Receipts, call frames and state diffs arrive from separate requests, so the
        // checks that compare them run once all of them are attached.
        if (req != null && this.consensusAnchorValidation !== 'off') {
            for (let block of chain) {
                this.validateConsensusAnchors(block, req)
            }
        }

        if (!transactionsRequested && withTransactions) {
            for (let block of chain) {
                block.block.transactions = block.block.transactions.map(getTxHash)
            }
        }

        return chain
    }

    /**
     * Block headers by number, one entry per requested number (`null` where the node has no block).
     * Unlike {@link getBlockBatch}, the result is not truncated at a parent-hash mismatch, so a caller
     * can link the blocks from the top instead (see `EvmRpcDataSource.ensureContinuity`).
     */
    getBlockHeaders(numbers: number[]): Promise<(Block | null)[]> {
        return this.getBlocks(numbers, false)
    }

    private async getBlocks(numbers: number[], withTransactions: boolean): Promise<(Block | null)[]> {
        let call = numbers.map(height => ({
            method: 'eth_getBlockByNumber',
            params: [toQty(height), withTransactions]
        }))

        let results = await this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(nullable(GetBlock)),
            validateError: info => {
                if (info.message.includes('cannot query unfinalized data')) return null // Avalanche
                if (info.message.includes('invalid block height')) throw new RetryError() // Hyperliquid
                throw new RpcError(info)
            }
        })

        let utils = await this.getChainUtils()
        let blocks = new Array(results.length)
        for (let i = 0; i < results.length; i++) {
            let block = results[i]
            if (block == null) {
                blocks[i] = null
            } else {
                try {
                    blocks[i] = await this.mapBlock(block, withTransactions, utils)
                } catch (err: any) {
                    throw addErrorContext(err, {
                        blockNumber: qty2Int(block.number),
                        blockHash: block.hash
                    })
                }
            }
        }

        return blocks
    }

    private async mapBlock(block: GetBlock, withTransactions: boolean, utils: ChainUtils): Promise<Block> {
        await checkBlockHeader(block, withTransactions, utils, this.checks)

        return {
            number: qty2Int(block.number),
            hash: block.hash,
            block
        }
    }

    private async addRequestedData(blocks: Block[], req?: DataRequest) {
        let subtasks = []

        if (req?.logs) {
            subtasks.push(this.addLogs(blocks))
        }

        if (req?.receipts) {
            subtasks.push(this.addReceipts(blocks))
        }

        if (req?.traces || req?.stateDiffs) {
            subtasks.push(this.addTraces(blocks, req))
        }

        if (req?.blockAccessLists) {
            subtasks.push(this.addBlockAccessLists(blocks))
        }

        await Promise.all(subtasks)
    }

    private async addBlockAccessLists(blocks: Block[]) {
        // Only blocks from Amsterdam on commit to an access list. Asking reth
        // for an earlier block makes it re-execute the block, which fails
        // outside its state history, so pre-fork blocks are never requested.
        blocks = blocks.filter(block => block.block.blockAccessListHash != null)
        if (blocks.length == 0) return

        let call = blocks.map(block => ({
            method: 'eth_getBlockAccessListByBlockHash',
            params: [block.hash]
        }))

        // A null (pruned, or an upstream that does not have the block yet)
        // marks the block invalid rather than retrying the call: the shared
        // client may retry without bound, while an invalid block is retried
        // a bounded number of times and then fails with this reason.
        let validateAccessList = getResultValidator(BlockAccessList)
        let results = await this.reduceBatchOnRetry<BlockAccessList | null>(call, {
            validateResult: result => result === null ? null : validateAccessList(result)
        })

        let utils = await this.getChainUtils()
        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let accessList = results[i]
            if (accessList == null) {
                block._isInvalid = true
                block._errorMessage = 'block access list is not available (pruned or not yet served by the provider)'
                continue
            }
            if (this.verifyBlockAccessListHash) {
                let hash = utils.calculateBlockAccessListHash(accessList)
                if (hash !== block.block.blockAccessListHash) {
                    block._isInvalid = true
                    block._errorMessage = 'block access list does not match blockAccessListHash'
                    continue
                }
            }
            block.blockAccessList = accessList
        }
    }

    private async addLogs(blocks: Block[]) {
        if (blocks.length == 0) return

        let results = await this.call('eth_getLogs', [{
            fromBlock: blocks[0].block.number,
            toBlock: last(blocks).block.number
        }], {
            validateResult: getResultValidator(array(Log)),
            validateError: info => {
                if (info.message.includes('after last accepted block')) {
                    // Regular EVM networks simply return an empty array in case
                    // of out of range request, but Avalanche returns an error.
                    return []
                }
                throw new RpcError(info)
            }
        })

        let utils = await this.getChainUtils()
        let logsByBlock = groupBy(results, log => log.blockHash)
        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let logs = logsByBlock.get(block.hash) || []

            if (utils.isStable) {
                this.fixLogIndexes(logs)
            }

            // As with receipts: a log of a transaction the body lacks fails an assertion in the logs bloom
            // check, so the answers disagree and the block is fetched again, unchecked
            let mismatch = findLogMismatch(block, logs, utils)
            if (mismatch != null) {
                block._isInvalid = true
                block._errorMessage = mismatch
                continue
            }

            try {
                checkBlockLogs(block.block, logs, utils, this.checks, 'unexpected log index in eth_getLogs response')
            } catch (err: any) {
                throw addErrorContext(err, {
                    blockNumber: block.number,
                    blockHash: block.hash,
                    rpcUrl: this.client.url,
                    rpcMethod: 'eth_getLogs'
                })
            }

            block.logs = logs
        }
    }

    private async getReceiptsMethod() {
        if (this.receiptsMethod) return this.receiptsMethod

        let utils = await this.getChainUtils()
        if (utils.isTac) {
            // tac network may fail on `eth_getBlockReceipts` request to early blocks
            return this.receiptsMethod = 'eth_getTransactionReceipt'
        }

        let eth = await this.client.call('eth_getBlockReceipts', ['latest']).then(
            res => Array.isArray(res),
            () => false
        )
        if (eth) return this.receiptsMethod = 'eth_getBlockReceipts'

        return this.receiptsMethod = 'eth_getTransactionReceipt'
    }

    private async addReceipts(blocks: Block[]) {
        let method = await this.getReceiptsMethod()
        switch (method) {
            case 'eth_getBlockReceipts':
                return this.addReceiptsByBlock(blocks)
            default:
                return this.addReceiptsByTx(blocks)
        }
    }

    private async addReceiptsByBlock(blocks: Block[]) {
        let call = blocks.map(block => ({
            method: 'eth_getBlockReceipts',
            params: [block.block.number]
        }))

        let results = await this.reduceBatchOnRetry<Receipt[] | null | typeof RESPONSE_TOO_BIG>(call, {
            validateResult: getResultValidator(nullable(array(Receipt))),
            validateError: info => {
                if (info.message.includes('invalid block height')) throw new RetryError() // Hyperliquid
                if (isResponseTooBig(info)) return RESPONSE_TOO_BIG
                throw new RpcError(info)
            }
        })

        let utils = await this.getChainUtils()
        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let receipts = results[i]
            if (receipts == RESPONSE_TOO_BIG) {
                this.log.warn({
                    blockNumber: block.number,
                    blockHash: block.hash,
                    transactionCount: block.block.transactions.length
                }, 'block receipts response too big, fetching receipts per transaction')
                receipts = await this.getReceiptsByTransaction(block)
            }
            if (receipts == null) {
                block._isInvalid = true
                block._errorMessage = 'eth_getBlockReceipts returned null'
                continue
            }

            if (utils.isHederaMainnet) {
                // eth_getBlockReceipts may return duplicated receipts for hedera
                // so we filter out those that do not match any transaction by its index
                let transactions = block.block.transactions as Transaction[]
                let txIndices = transactions.map(tx => tx.transactionIndex)
                receipts = receipts.filter(r => txIndices.includes(r.transactionIndex))
            }

            for (let receipt of receipts) {
                if (receipt.blockHash !== block.block.hash) {
                    block._isInvalid = true
                    block._errorMessage = 'eth_getBlockReceipts returned receipts for a different block'
                }
            }

            block.receipts = receipts
            if (block._isInvalid) continue

            // The body and the receipts must name the same transactions before the receipts are checked:
            // a receipt of a transaction the body lacks fails an assertion in the logs bloom check, and a
            // transaction without its receipt shifts the log indices, and either stops the process. The two
            // answers disagree, so the block is fetched again instead, unchecked. On HyperEVM this is a
            // system transaction one of the answers left out.
            let mismatch = findReceiptMismatch(block, receipts, utils)
            if (mismatch != null) {
                block._isInvalid = true
                block._errorMessage = mismatch
                continue
            }

            let logs = []
            for (let receipt of receipts) {
                logs.push(...receipt.logs)
            }

            if (utils.isStable) {
                this.fixLogIndexes(logs)
            }

            try {
                await checkBlockReceipts(
                    block.block,
                    receipts,
                    logs,
                    utils,
                    this.checks,
                    'unexpected log index in receipt logs'
                )
            } catch (err: any) {
                throw addErrorContext(err, {
                    blockNumber: block.number,
                    blockHash: block.hash,
                    rpcUrl: this.client.url,
                    rpcMethod: 'receipts validation (receipts-by-block path)'
                })
            }

            if (block.block.transactions.length !== receipts.length) {
                block._isInvalid = true
                block._errorMessage = `got invalid number of receipts from eth_getBlockReceipts`
            }
        }
    }

    private async getReceiptsByTransaction(block: Block): Promise<Receipt[]> {
        let call = block.block.transactions.map(tx => ({
            method: 'eth_getTransactionReceipt',
            params: [getTxHash(tx)]
        }))

        return this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(Receipt)
        })
    }

    /**
     * HyperEVM's system transactions are not committed to by the header, and RPC endpoints drop them
     * from some answers (the body, the receipts, or both), so no single answer proves one missing.
     * What this catches: a body and receipts that disagree on them, and an answer without one that an
     * earlier answer for the same block hash had. Such a block is marked invalid and fetched again;
     * once an answer has shown a system transaction, only answers that have it are taken. A block
     * whose every answer leaves one out is not caught here.
     */
    private checkHyperliquidSystemTransactions(block: Block, utils: ChainUtils, oracle?: Set<string>): void {
        // An answer already found invalid (a receipt of a transaction the body lacks, say) still counts as
        // evidence: what it showed is recorded, only the comparison is skipped.
        let key = block.hash.toLowerCase()
        // Every transaction the body names; a hash-only body names them without telling which are
        // system transactions, so it gives no new evidence but is still held to the earlier evidence.
        let bodyHashes = new Set(block.block.transactions.map(tx => getTxHash(tx).toLowerCase()))
        let body = new Map<string, string>()
        for (let tx of block.block.transactions) {
            if (typeof tx !== 'string' && utils.isHyperliquidSystemTransaction(tx)) body.set(tx.hash.toLowerCase(), systemTxKey(tx.from, assertNotNull(tx.nonce, 'tx.nonce is missing')))
        }
        let receipts: Set<string> | undefined
        let receiptHashes: Set<string> | undefined
        if (block.receipts != null) {
            receipts = new Set()
            receiptHashes = new Set()
            for (let receipt of block.receipts) {
                // A receipt of another block is no evidence about this one
                if (receipt.blockHash.toLowerCase() !== key) continue
                receiptHashes.add(receipt.transactionHash.toLowerCase())
                if (utils.isHyperliquidSystemReceipt(receipt)) receipts.add(receipt.transactionHash.toLowerCase())
            }
        }

        let earlier = this.systemTransactionEvidence.get(key)
        let seen = new Map<string, string | undefined>(earlier ?? [])
        for (let hash of receipts ?? []) if (!seen.has(hash)) seen.set(hash, undefined)
        for (let [hash, txKey] of body) seen.set(hash, txKey)
        if (oracle != null) {
            // The oracle is the authority where it answered: only the system transactions it confirms stay
            // evidence, or a corrected answer could never pass. Receipt-only evidence (no sender:nonce) goes
            // too; the body is held to the oracle and the receipts to the body, so nothing is lost.
            for (let [hash, txKey] of seen) {
                if (txKey == null || !oracle.has(txKey)) seen.delete(hash)
            }
        }
        this.systemTransactionEvidence.delete(key)
        this.systemTransactionEvidence.set(key, seen)
        if (this.systemTransactionEvidence.size > SYSTEM_TRANSACTION_EVIDENCE_BLOCKS) {
            let oldest = this.systemTransactionEvidence.keys().next().value
            if (oldest != null) this.systemTransactionEvidence.delete(oldest)
        }
        if (block._isInvalid) return

        for (let hash of seen.keys()) {
            let from = earlier?.has(hash) ? 'an earlier answer for this block' : body.has(hash) ? 'the block body' : 'eth_getBlockReceipts'
            let missingFrom = !bodyHashes.has(hash) ? 'the block body' : receiptHashes != null && !receiptHashes.has(hash) ? 'the receipts' : undefined
            if (missingFrom == null) continue
            block._isInvalid = true
            block._errorMessage = `system transaction mismatch: ${hash} is in ${from} but not in ${missingFrom}`
            this.log.warn(
                {rpcEndpoint: this.client.url, blockNumber: block.number, blockHash: block.hash, transactionHash: hash, from, missingFrom},
                'HyperEVM system transaction missing from an answer; block fetched again'
            )
            return
        }
    }

    private getSystemTxOracle(utils: ChainUtils): EvmRpcClient | undefined {
        let url = utils.hyperliquidOfficialRpcUrl
        if (this.systemTxOracle == null && this.makeSystemTxOracle != null && url != null) {
            this.systemTxOracle = this.makeSystemTxOracle(url)
        }
        if (this.systemTxOracle == null && this.requireSystemTxOracle) {
            throw new Error('HyperEVM: a system transaction oracle is required, and none is configured')
        }
        return this.systemTxOracle
    }

    /**
     * The system transactions of each block as the oracle has them, by lowercase block hash; a block the
     * oracle failed on, or does not know, has none. When the oracle is required, the blocks without an
     * answer are asked about again a few times, a second apart (a block the official node has not seen yet).
     */
    private async askSystemTxOracle(blocks: Block[], signal?: AbortSignal): Promise<Map<string, Set<string>>> {
        let {answers, unavailable} = await this.askSystemTxOracleOnce(blocks)
        if (!this.requireSystemTxOracle) return answers
        // A required oracle that is unavailable (its call failed, or erred for the block) is waited for, as
        // long as it takes: the block is not in question, so its retries are not spent. One that answers
        // that it does not know the block is asked a few more times, then the block is left without an
        // answer, invalid: the official node may be a moment behind, or the block not on its chain.
        let unknownAsks = 0
        let waits = 0
        while (true) {
            let pending = blocks.filter(b => !answers.has(b.hash.toLowerCase()))
            if (pending.length == 0) break
            let down = pending.some(b => unavailable.has(b.hash.toLowerCase()))
            if (down) {
                this.noteSystemTxOracleUnavailable(pending[0])
                waits += 1
            } else if (unknownAsks < SYSTEM_TX_ORACLE_REQUIRED_REASKS) {
                unknownAsks += 1
            } else {
                break
            }
            let pause = down
                ? Math.min(SYSTEM_TX_ORACLE_REQUIRED_REASK_INTERVAL_MS * 2 ** Math.min(waits - 1, 5), SYSTEM_TX_ORACLE_MAX_WAIT_MS)
                : SYSTEM_TX_ORACLE_REQUIRED_REASK_INTERVAL_MS
            try {
                await wait(pause, signal)
            } catch {
                break // the batch failed and no longer waits
            }
            let next = await this.askSystemTxOracleOnce(pending)
            for (let [key, set] of next.answers) answers.set(key, set)
            unavailable = next.unavailable
        }
        return answers
    }

    /**
     * The oracle's answers by lowercase block hash, and the blocks it was unavailable for: the call
     * failed, or erred for the block. A block in neither the oracle does not know (yet), or answered for
     * in a shape that is not a list of transactions.
     */
    private async askSystemTxOracleOnce(
        blocks: Block[]
    ): Promise<{answers: Map<string, Set<string>>, unavailable: Set<string>}> {
        let answers = new Map<string, Set<string>>()
        let unavailable = new Set<string>()
        let ask: string[] = []
        for (let block of blocks) {
            let key = block.hash.toLowerCase()
            let cached = this.systemTxOracleAnswers.get(key)
            if (cached) answers.set(key, cached)
            else ask.push(block.hash)
        }
        if (ask.length == 0 || this.systemTxOracle == null) return {answers, unavailable}
        // One call at a time: a call still queued past its deadline (a ws:// oracle reconnecting) is awaited
        // again rather than joined by another, which would pile up for the reconnection. What it brings back
        // is cached as it settles.
        // A loop, not a check: concurrent batches wait on the same call, and the first to resume may start
        // the next one.
        while (this.systemTxOracleCall != null) {
            let settled = await withDeadline(this.systemTxOracleCall.then(() => true), SYSTEM_TX_ORACLE_DEADLINE_MS).catch(() => false)
            if (!settled) {
                for (let hash of ask) unavailable.add(hash.toLowerCase())
                return {answers, unavailable}
            }
            ask = ask.filter(hash => {
                let cached = this.systemTxOracleAnswers.get(hash.toLowerCase())
                if (cached) answers.set(hash.toLowerCase(), cached)
                return cached == null
            })
            if (ask.length == 0) return {answers, unavailable}
        }
        // A bounded budget of its own: a slow or failing oracle must not hold the batch up. The request timeout
        // counts from dispatch only, so a deadline also covers queueing and connecting.
        let asked = ask
        let call = this.systemTxOracle.batchCall<{from: string, nonce: Qty}[] | null | typeof ORACLE_ITEM_ERROR>(
            asked.map(hash => ({method: 'eth_getSystemTxsByBlockHash', params: [hash]})),
            {
                retryAttempts: SYSTEM_TX_ORACLE_RETRY_ATTEMPTS,
                timeout: SYSTEM_TX_ORACLE_TIMEOUT_MS,
                // An error for one block is no answer for that block alone
                validateError: () => ORACLE_ITEM_ERROR,
            }
        ).then(results => {
            for (let i = 0; i < asked.length; i++) {
                let set = parseSystemTxOracleAnswer(results[i])
                if (set != null) this.cacheSystemTxOracleAnswer(asked[i].toLowerCase(), set)
            }
            return results
        })
        let pending: Promise<void> = call.then(() => {}, () => {}).finally(() => {
            if (this.systemTxOracleCall === pending) this.systemTxOracleCall = undefined
        })
        this.systemTxOracleCall = pending
        try {
            let results = await withDeadline(call, SYSTEM_TX_ORACLE_DEADLINE_MS)
            for (let i = 0; i < asked.length; i++) {
                let key = asked[i].toLowerCase()
                let txs = results[i]
                if (txs === ORACLE_ITEM_ERROR) {
                    unavailable.add(key)
                    continue
                }
                // null: the oracle does not know the block (yet); a malformed answer is no answer either
                let set = parseSystemTxOracleAnswer(txs)
                if (set != null) answers.set(key, set)
            }
        } catch (err: any) {
            for (let hash of asked) unavailable.add(hash.toLowerCase())
            this.log.debug({err, oracle: this.systemTxOracle.url}, 'system transaction oracle failed')
        }
        return {answers, unavailable}
    }

    private cacheSystemTxOracleAnswer(key: string, set: Set<string>): void {
        this.systemTxOracleAnswers.set(key, set)
        if (this.systemTxOracleAnswers.size > SYSTEM_TRANSACTION_EVIDENCE_BLOCKS) {
            let oldest = this.systemTxOracleAnswers.keys().next().value
            if (oldest != null) this.systemTxOracleAnswers.delete(oldest)
        }
    }

    private noteSystemTxOracleUnavailable(block: Block): void {
        let u = this.systemTxOracleUnavailable
        u.count += 1
        u.sinceWarning += 1
        let now = Date.now()
        if (u.lastWarning === 0 || now - u.lastWarning >= SYSTEM_TX_ORACLE_WARNING_INTERVAL_MS) {
            this.log.warn(
                {oracle: this.systemTxOracle?.url, blockNumber: block.number, blocksSinceLastWarning: u.sinceWarning, blocks: u.count},
                this.requireSystemTxOracle
                    ? 'system transaction oracle unavailable; waiting for it'
                    : 'system transaction oracle gave no answer; blocks taken without the oracle check'
            )
            u.sinceWarning = 0
            u.lastWarning = now
        }
    }

    private checkAgainstSystemTxOracle(block: Block, oracle: Set<string> | undefined, utils: ChainUtils): void {
        if (block._isInvalid) return
        if (oracle == null) {
            if (this.requireSystemTxOracle) {
                block._isInvalid = true
                block._errorMessage = 'system transaction oracle does not know the block hash'
                this.log.warn(
                    {rpcEndpoint: this.client.url, oracle: this.systemTxOracle?.url, blockNumber: block.number, blockHash: block.hash},
                    'system transaction oracle does not know the block hash; block fetched again'
                )
            } else {
                this.noteSystemTxOracleUnavailable(block)
            }
            return
        }
        let body = new Set<string>()
        for (let tx of block.block.transactions) {
            if (typeof tx !== 'string' && utils.isHyperliquidSystemTransaction(tx)) body.add(systemTxKey(tx.from, assertNotNull(tx.nonce, 'tx.nonce is missing')))
        }
        let missing = [...oracle].find(key => !body.has(key))
        let extra = [...body].find(key => !oracle.has(key))
        if (missing == null && extra == null) return
        // Asked again on the retry: a disagreeing answer could be the oracle's own (a block it has not fully
        // indexed yet), and a cached one would keep rejecting correct bodies
        this.systemTxOracleAnswers.delete(block.hash.toLowerCase())
        block._isInvalid = true
        block._errorMessage = missing != null
            ? `system transaction mismatch: the oracle has system transaction ${missing} (sender:nonce), the block body does not`
            : `system transaction mismatch: the block body has system transaction ${extra} (sender:nonce), the oracle does not`
        this.log.warn(
            {rpcEndpoint: this.client.url, oracle: this.systemTxOracle?.url, blockNumber: block.number, blockHash: block.hash, missing, extra},
            'HyperEVM system transactions differ from the oracle; block fetched again'
        )
    }

    private async addReceiptsByTx(blocks: Block[]) {
        let call = []
        for (let block of blocks) {
            for (let tx of block.block.transactions) {
                call.push({
                    method: 'eth_getTransactionReceipt',
                    params: [getTxHash(tx)]
                })
            }
        }

        let results = await this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(nullable(Receipt))
        })

        let receiptsByBlock = groupBy(
            results.filter(r => r != null) as Receipt[],
            r => r.blockHash
        )

        let utils = await this.getChainUtils()
        for (let block of blocks) {
            let receipts = receiptsByBlock.get(block.hash) || []
            let logs = receipts.flatMap(r => r.logs)
            // Attached even when the answer is rejected below: the receipts it did return are evidence of
            // the block's HyperEVM system transactions (see checkHyperliquidSystemTransactions)
            block.receipts = receipts

            if (receipts.length !== block.block.transactions.length) {
                block._isInvalid = true
                block._errorMessage = 'failed to get receipts for all transactions'
                continue
            }

            // As on the by-block path: an answer whose receipts and body disagree is fetched again, unchecked
            let mismatch = findReceiptMismatch(block, receipts, utils)
            if (mismatch != null) {
                block._isInvalid = true
                block._errorMessage = mismatch
                continue
            }

            if (utils.isStable) {
                this.fixLogIndexes(logs)
            }

            try {
                await checkBlockReceipts(block.block, receipts, logs, utils, this.checks)
            } catch (err: any) {
                throw addErrorContext(err, {
                    blockNumber: block.number,
                    blockHash: block.hash,
                    rpcUrl: this.client.url,
                    rpcMethod: 'receipts validation (eth_getTransactionReceipt path)'
                })
            }
        }
    }

    private async addTraces(blocks: Block[], req: DataRequest) {
        blocks = blocks.filter(block => block.number != 0) // genesis is not traceable
        let tasks = []
        let replayTraces: TraceReplayTraces = {}

        if (req.stateDiffs) {
            if (req.useDebugApiForStateDiffs) {
                tasks.push(this.addDebugStateDiffs(blocks, req))
            } else {
                replayTraces.stateDiff = true
            }
        }

        if (req.traces) {
            if (req.useTraceApi) {
                if (isEmpty(replayTraces)) {
                    tasks.push(this.addTraceBlockTraces(blocks))
                } else {
                    replayTraces.trace = true
                }
            } else {
                tasks.push(this.addDebugFrames(blocks, req))
            }
        }

        if (!isEmpty(replayTraces)) {
            tasks.push(this.addTraceTxReplays(blocks, replayTraces))
        }

        await Promise.all(tasks)
    }

    private async addTraceBlockTraces(blocks: Block[]) {
        // Pass the block number rather than the hash: the hash form is not
        // universally supported (e.g. Alchemy silently responds with just the
        // reward frame). Reorg consistency is ensured by the frame.blockHash
        // check below.
        let call = blocks.map(block => ({
            method: 'trace_block',
            params: [block.block.number]
        }))

        let results = await this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(array(TraceFrame))
        })

        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let frames = results[i]

            for (let frame of frames) {
                if (frame.blockHash !== block.block.hash) {
                    block._isInvalid = true
                    block._errorMessage = 'trace_block returned a trace of a different block'
                    break
                }
            }
            if (block._isInvalid) continue

            let byTx = groupBy(frames, f => f.transactionHash)

            // Providers may return traces for only a subset of transactions
            // (or reward frames alone)
            for (let tx of block.block.transactions) {
                if (!byTx.has(getTxHash(tx))) {
                    block._isInvalid = true
                    block._errorMessage = 'missing traces for some transactions'
                    break
                }
            }
            if (block._isInvalid) continue

            block.traceReplays = []
            for (let [transactionHash, txFrames] of byTx.entries()) {
                if (transactionHash) {
                    block.traceReplays.push({
                        transactionHash,
                        trace: txFrames
                    })
                }
            }
        }
    }

    private async addDebugStateDiffs(blocks: Block[], req: DataRequest) {
        let traceConfig = {
            tracer: 'prestateTracer',
            tracerConfig: {
                onlyTopCall: false, // passing this option is incorrect, but required by Alchemy endpoints
                diffMode: true,
            },
            timeout: req.debugTraceTimeout
        }

        let call = blocks.map(block => {
            if (req.useDebugTraceBlockByNumber) {
                return {
                    method: 'debug_traceBlockByNumber',
                    params: [block.block.number, traceConfig]
                }
            } else {
                return {
                    method: 'debug_traceBlockByHash',
                    params: [block.hash, traceConfig]
                }
            }
        })

        let results = await this.reduceBatchOnRetry<DebugStateDiffResult[] | null | typeof RESPONSE_TOO_BIG>(call, {
            validateResult: getResultValidator(array(DebugStateDiffResult)),
            validateError: info => {
                if (info.message.includes('not found')) return null
                if (info.message.includes('cannot query unfinalized data')) return null // Avalanche
                if (isResponseTooBig(info)) return RESPONSE_TOO_BIG
                throw new RpcError(info)
            }
        })

        let utils = await this.getChainUtils()
        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let diffs = results[i]

            if (diffs == RESPONSE_TOO_BIG) {
                this.log.warn({
                    blockNumber: block.number,
                    blockHash: block.hash,
                    transactionCount: block.block.transactions.length
                }, 'state diff response too big, tracing per transaction')
                diffs = await this.getDebugStateDiffsByTransaction(block, traceConfig)
            }

            if (diffs == null) {
                block._isInvalid = true
                block._errorMessage = "failed to get debug state diffs for a block"
            } else {
                block.debugStateDiffs = this.matchDebugTrace('debug state diff', block, diffs, utils)
            }
        }
    }

    private async getDebugStateDiffsByTransaction(block: Block, traceConfig: unknown): Promise<DebugStateDiffResult[]> {
        let txHashes = block.block.transactions.map(getTxHash)
        let call = txHashes.map(txHash => ({
            method: 'debug_traceTransaction',
            params: [txHash, traceConfig]
        }))

        let results = await this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(DebugStateDiff)
        })

        return results.map((result, i) => ({
            result,
            txHash: txHashes[i]
        }))
    }

    private async addDebugFrames(blocks: Block[], req: DataRequest): Promise<void> {
        let traceConfig = {
            tracer: 'callTracer',
            tracerConfig: {
                onlyTopCall: false,
                withLog: true,
            },
            timeout: req.debugTraceTimeout,
        }

        let utils = await this.getChainUtils()
        if (utils.isTac) {
            // tac network doesn't accept traceConfig parameter
            delete (traceConfig as any).tracerConfig
        }

        let call = blocks.map(block => {
            if (req.useDebugTraceBlockByNumber) {
                return {
                    method: 'debug_traceBlockByNumber',
                    params: [block.block.number, traceConfig]
                }
            } else {
                return {
                    method: 'debug_traceBlockByHash',
                    params: [block.hash, traceConfig]
                }
            }
        })

        let results = await this.reduceBatchOnRetry<
            MaybeEmptyDebugFrameResult[] | null | typeof RESPONSE_TOO_BIG | typeof TRACE_FAILED
        >(call, {
            validateResult: result => {
                if (Array.isArray(result)) {
                    // Moonbeam quirk
                    for (let i = 0; i < result.length; i++) {
                        if (!('result' in result[i])) {
                            result[i] = { result: result[i] }
                        }
                    }
                }
                return validateMaybeEmptyFrameResults(result)
            },
            validateError: info => {
                if (info.message.includes('not found')) return null
                if (info.message.includes('cannot query unfinalized data')) return null // Avalanche
                if (isResponseTooBig(info)) return RESPONSE_TOO_BIG
                // Traced again per transaction, which tells the transactions the node cannot trace
                // from the ones it can
                if (req.stubCalldataFloorFailures && isServerSideTraceError(info)) return TRACE_FAILED
                throw new RpcError(info)
            }
        })

        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let frames = results[i]

            if (frames == RESPONSE_TOO_BIG) {
                this.log.warn({
                    blockNumber: block.number,
                    blockHash: block.hash,
                    transactionCount: block.block.transactions.length
                }, 'call frame response too big, tracing per transaction')
                frames = await this.getDebugFramesByTransaction(block, traceConfig, req)
            } else if (frames == TRACE_FAILED) {
                this.log.warn({
                    blockNumber: block.number,
                    blockHash: block.hash,
                    transactionCount: block.block.transactions.length
                }, 'block trace failed on the server, tracing per transaction')
                frames = await this.getDebugFramesByTransaction(block, traceConfig, req)
            }

            if (frames == null) {
                block._isInvalid = true
                block._errorMessage = "failed to get debug call frames for a block"
            } else if (block.block.transactions.length === frames.length) {
                block.debugFrames = this.dropEmptyDebugFrames(block, frames, utils)
            } else {
                let matched = this.matchDebugTrace('debug call frame', block, frames, utils)
                block.debugFrames = this.dropEmptyDebugFrames(block, matched, utils)
            }
            let settled = await this.recoverSelfdestructFrames(block, req)
            this.validateDebugFrames(block, settled)
        }
    }

    /**
     * Puts what the opcode-level tracer saw into the frames the call tracer left
     * defective. Only a block that would otherwise be rejected pays for this, and
     * an upstream that will not run the tracer leaves the frames as they are, for
     * validation to reject.
     *
     * Returns the trace addresses an opcode trace settled, per transaction index:
     * a frame the trace confirms is left as it stands, so validation has to be
     * told not to suspect it again.
     */
    private async recoverSelfdestructFrames(block: Block, req: DataRequest): Promise<Map<number, Set<string>>> {
        let settled = new Map<number, Set<string>>()
        if (block._isInvalid || block.debugFrames == null) return settled

        // One block-bound prestate trace serves every suspect transaction of the
        // block, and a failed one is not repeated for each of them.
        let prestates: Promise<any[]> | undefined
        let blockPrestates = () => prestates ??= this.traceBlockPrestates(block, req)

        for (let i = 0; i < block.debugFrames.length; i++) {
            let frame = block.debugFrames[i]
            let tx = block.block.transactions[i]
            if (frame == null || tx == null) continue

            let defects = findDefectiveSelfdestructs(frame.result)
            if (defects.length === 0) continue

            let transactionHash = getTxHash(tx)
            let started = Date.now()
            let events: SelfdestructEvent[]
            // Built-in tracers first: every upstream serves them, while a custom
            // JS tracer is refused by more and more of them.
            let method: 'builtin' | 'js' = 'builtin'
            let builtinRefusal: string | undefined
            try {
                events = await this.traceSelfdestructsBuiltin(
                    block, i, transactionHash, frame.result, defects.map(d => d.traceAddress), blockPrestates, req
                )
            } catch (builtinErr: any) {
                builtinRefusal = String(builtinErr?.message ?? builtinErr)
                method = 'js'
                try {
                    events = await this.traceSelfdestructs(block, transactionHash, req)
                } catch (err: any) {
                    this.log.warn({
                        blockNumber: block.number,
                        blockHash: block.hash,
                        transactionHash,
                        suspectFrames: defects.length,
                        traceMs: Date.now() - started,
                        builtinReason: builtinRefusal,
                        reason: String(err?.message ?? err)
                    }, 'no opcode trace to recover selfdestruct frames from')
                    continue
                }
            }
            let traceMs = Date.now() - started

            let settledHere = new Set<string>()
            settled.set(i, settledHere)
            let recovered = 0
            let confirmed = 0
            let refused = 0

            for (let defect of defects) {
                let traceAddress = defect.traceAddress.join('/')
                let outcome = repairDefectiveSelfdestruct(frame.result, defect, events)

                if ('refused' in outcome) {
                    refused += 1
                    this.log.warn({
                        blockNumber: block.number,
                        transactionHash,
                        traceAddress,
                        reason: outcome.refused
                    }, 'cannot recover this selfdestruct frame')
                    continue
                }

                settledHere.add(traceAddress)
                if (outcome.repair === 'applied') {
                    recovered += 1
                } else {
                    confirmed += 1
                }
            }

            // One line per affected transaction: how often an upstream misreports
            // selfdestructs, and what asking the opcode tracer costs, are read from here.
            this.log.warn({
                rpcEndpoint: this.client.url,
                blockNumber: block.number,
                blockHash: block.hash,
                transactionHash,
                suspectFrames: defects.length,
                recovered,
                confirmed,
                refused,
                method,
                builtinReason: builtinRefusal,
                traceMs
            }, 'selfdestruct frames from a revm-based tracer settled by an opcode trace')
        }

        return settled
    }

    /**
     * Selfdestruct events from built-in tracers only: the opcode logger for the
     * beneficiary at each SELFDESTRUCT and `prestateTracer` for the balances the
     * call tree's movements start from (see {@link builtinSelfdestructEvents}).
     *
     * The balances are what a repair writes, so the prestate is traced by block
     * hash and is bound to this block. The opcode log only supplies the beneficiary,
     * which a repair accepts only when it is the executing account itself; built-in
     * tracers do not say which block they ran a single transaction in, so the
     * transaction is looked up before and after it, and a reorg that moved it out of
     * this block is refused.
     */
    private async traceSelfdestructsBuiltin(
        block: Block,
        transactionIndex: number,
        transactionHash: Bytes32,
        root: CallFrame,
        suspects: number[][],
        blockPrestates: () => Promise<any[]>,
        req: DataRequest
    ): Promise<SelfdestructEvent[]> {
        let options = {retryAttempts: SELFDESTRUCT_TRACE_RETRY_ATTEMPTS}
        // The block-bound prestate comes first: once it has failed for the block,
        // no transaction of it is worth an opcode trace.
        let prestates = await blockPrestates()
        let entry = prestates.find(p => typeof p?.txHash === 'string' && p.txHash.toLowerCase() === transactionHash.toLowerCase())
            ?? (prestates.every(p => p?.txHash == null) ? prestates[transactionIndex] : undefined)
        let prestate = entry?.result
        if (prestate == null || typeof prestate !== 'object' || Array.isArray(prestate)) {
            throw new Error(`prestateTracer answered without accounts for transaction ${transactionHash}`)
        }

        await this.expectTransactionInBlock(block, transactionHash)

        let log = await this.call(
            'debug_traceTransaction',
            [transactionHash, {
                disableStorage: true,
                enableMemory: false,
                disableStack: false,
                enableReturnData: false,
                timeout: req.debugTraceTimeout
            }],
            {...options, maxResponseSize: SELFDESTRUCT_OPCODE_LOG_MAX_BYTES}
        ).catch(err => {
            if (err instanceof RpcResponseTooLargeError) {
                throw new Error(`the opcode log exceeds ${err.limit} bytes`)
            }
            throw err
        })
        if (!Array.isArray(log?.structLogs)) {
            throw new Error('the opcode logger answered without steps')
        }
        let steps: OpcodeStep[] = log.structLogs
        // The lookups around the trace may reach another backend than the trace
        // itself, so the opcode log must also agree with the call tree, which is
        // bound to this block: an execution in another block spends other gas.
        let rootGas = root.gasUsed == null ? undefined : Number(root.gasUsed)
        if (rootGas == null || !Number.isSafeInteger(rootGas) || log.gas !== rootGas) {
            throw new Error(`the opcode log spends ${log.gas} gas, but the call tree reports ${root.gasUsed}`)
        }
        if (!!log.failed !== (root.error != null)) {
            throw new Error(`the opcode log ${log.failed ? 'fails' : 'succeeds'}, but the call tree ${root.error != null ? 'fails' : 'succeeds'}`)
        }

        await this.expectTransactionInBlock(block, transactionHash)

        return builtinSelfdestructEvents(root, steps, prestate as Prestate, suspects)
    }

    private async traceBlockPrestates(block: Block, req: DataRequest): Promise<any[]> {
        let prestates = await this.call(
            'debug_traceBlockByHash',
            // Only balances are read: code and storage would only make the answer
            // bigger than some upstreams are willing to send.
            [block.hash, {
                tracer: 'prestateTracer',
                tracerConfig: {disableCode: true, disableStorage: true},
                timeout: req.debugTraceTimeout
            }],
            {retryAttempts: SELFDESTRUCT_TRACE_RETRY_ATTEMPTS}
        )
        if (!Array.isArray(prestates) || prestates.length !== block.block.transactions.length) {
            throw new Error('prestateTracer answered without a result for each transaction of the block')
        }
        return prestates
    }

    private async expectTransactionInBlock(block: Block, transactionHash: Bytes32): Promise<void> {
        let tx = await this.call(
            'eth_getTransactionByHash',
            [transactionHash],
            {retryAttempts: SELFDESTRUCT_TRACE_RETRY_ATTEMPTS}
        )
        let included = tx?.blockHash
        if (typeof included !== 'string') {
            throw new Error(`transaction ${transactionHash} is not included in any block`)
        }
        if (included.toLowerCase() !== block.hash.toLowerCase()) {
            throw new Error(`transaction ${transactionHash} is included in block ${included}, not in ${block.hash}`)
        }
    }

    /**
     * One `debug_traceTransaction` with {@link SELFDESTRUCT_TRACER}.
     *
     * A transaction hash does not name a block: the same transaction can be
     * re-included by a reorg, where its balance at the opcode differs while its
     * call path does not. The tracer therefore reports the block and transaction
     * it actually ran, and an answer that does not name this block is refused
     * rather than copied into it.
     */
    private async traceSelfdestructs(
        block: Block,
        transactionHash: Bytes32,
        req: DataRequest
    ): Promise<SelfdestructEvent[]> {
        let answer = await this.call(
            'debug_traceTransaction',
            [transactionHash, {tracer: SELFDESTRUCT_TRACER, timeout: req.debugTraceTimeout}],
            // The client may retry without limit, and an upstream that times out on
            // this tracer does so every time: recovery must give up and let
            // validation reject the block.
            {retryAttempts: SELFDESTRUCT_TRACE_RETRY_ATTEMPTS}
        )

        let tracedBlock = answer?.blockHash
        if (typeof tracedBlock !== 'string') {
            throw new Error('the tracer answered without a block hash')
        }
        if (tracedBlock.toLowerCase() !== block.hash.toLowerCase()) {
            throw new Error(`the tracer ran the transaction in block ${tracedBlock}, not in ${block.hash}`)
        }

        let tracedTransaction = answer.txHash
        if (typeof tracedTransaction !== 'string') {
            throw new Error('the tracer answered without a transaction hash')
        }
        if (tracedTransaction.toLowerCase() !== transactionHash.toLowerCase()) {
            throw new Error(`the tracer ran transaction ${tracedTransaction}, not ${transactionHash}`)
        }

        if (!Array.isArray(answer.evs)) {
            throw new Error('the tracer answered without an event stream')
        }

        return selfdestructEvents(answer.evs)
    }

    private async getDebugFramesByTransaction(
        block: Block,
        traceConfig: unknown,
        req: DataRequest
    ): Promise<MaybeEmptyDebugFrameResult[]> {
        let txHashes = block.block.transactions.map(getTxHash)
        let call = txHashes.map(txHash => ({
            method: 'debug_traceTransaction',
            params: [txHash, traceConfig]
        }))

        let validateFrame = getResultValidator(DebugFrame)

        let results = await this.reduceBatchOnRetry<DebugFrame | null | UntracedTransaction>(call, {
            validateResult: result => (isEmptyFrame(result) ? null : validateFrame(result)),
            validateError: info => {
                if (req.stubCalldataFloorFailures && isServerSideTraceError(info)) return new UntracedTransaction(info)
                throw new RpcError(info)
            }
        })

        let frames: MaybeEmptyDebugFrameResult[] = []
        for (let i = 0; i < results.length; i++) {
            let result = results[i]
            if (result instanceof UntracedTransaction) {
                let stub = await this.stubCalldataFloorFailure(block, i, result.error)
                if (stub instanceof DebugFrameStubRefusal) {
                    this.log.warn({
                        blockNumber: block.number,
                        blockHash: block.hash,
                        transactionHash: txHashes[i],
                        traceError: result.error.message,
                        reason: stub.reason
                    }, 'transaction trace failed and is not a calldata floor failure, tracing it again')
                    // An ordinary call this time: a transient error gets the client's retries, and
                    // a lasting one fails the block as it did without the stub
                    result = await this.call(call[i].method, call[i].params, {
                        validateResult: result => (isEmptyFrame(result) ? null : validateFrame(result))
                    })
                } else {
                    result = stub
                }
            }
            frames.push({result, txHash: txHashes[i]})
        }
        return frames
    }

    /**
     * Stands in for the call frame of a transaction the chain included although its gas limit is
     * below the EIP-7623 calldata floor. Such a transaction is invalid under Prague rules, so it ran
     * no EVM code: a chain that includes it anyway (TAC does) only charges its whole gas limit and
     * marks it failed. Nodes then cannot replay it, and their tracers fail on it.
     *
     * The frame is a failed root call (or create) with no subcalls. It is used only when the receipt
     * confirms that outcome (status 0, all the gas used, no logs) and the node itself reports the floor
     * as the reason it cannot replay the transaction. Before Prague, a transaction below the floor may
     * well run code and fail the same way, so the floor alone is no evidence. Otherwise the trace error
     * stands.
     */
    private async stubCalldataFloorFailure(
        block: Block,
        index: number,
        error: RpcErrorInfo
    ): Promise<DebugFrame | DebugFrameStubRefusal> {
        let tx = block.block.transactions[index]
        let transactionHash = getTxHash(tx)
        let refuse = (reason: string) => new DebugFrameStubRefusal(reason)

        if (typeof tx === 'string') return refuse('full transaction details are missing')
        let gas = BigInt(tx.gas)
        let floor = calldataFloorGas(tx.input)
        if (gas >= floor) return refuse(`gas limit ${gas} is not below the calldata floor ${floor}`)

        let receipt: Receipt | null = await this.call('eth_getTransactionReceipt', [transactionHash], {
            validateResult: getResultValidator(nullable(Receipt))
        })
        if (receipt == null) return refuse('no receipt')
        if (receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase()) {
            return refuse(`receipt is for transaction ${receipt.transactionHash}`)
        }
        if (receipt.blockHash.toLowerCase() !== block.hash.toLowerCase()) {
            return refuse(`receipt is from block ${receipt.blockHash}`)
        }
        if (receipt.status == null || qty2Int(receipt.status) !== 0) return refuse(`receipt status is ${receipt.status}`)
        if (BigInt(receipt.gasUsed) !== gas) return refuse(`receipt gasUsed ${BigInt(receipt.gasUsed)} is not the gas limit ${gas}`)
        if (receipt.logs.length > 0) return refuse('receipt has logs')

        // The prestate tracer replays the transaction through the node's state transition, which
        // names the floor when that is what stops the transaction
        // Only the floor error is taken as an answer: any other error gets the client's retries
        let replay: unknown
        try {
            replay = await this.call<unknown>(
                'debug_traceTransaction',
                [transactionHash, {tracer: 'prestateTracer'}],
                {
                    validateError: info => {
                        if (CALLDATA_FLOOR_ERROR_PATTERN.test(info.message)) return new ReplayFailure(info.message)
                        throw new RpcError(info)
                    }
                }
            )
        } catch (err: any) {
            return refuse(`the replay failed: ${err?.message ?? err}`)
        }
        let floorError = replay instanceof ReplayFailure ? replay.message : undefined
        if (floorError == null) return refuse('the node does not report the calldata floor as the replay failure')

        this.log.warn({
            blockNumber: block.number,
            blockHash: block.hash,
            transactionHash,
            gas: gas.toString(),
            calldataFloor: floor.toString(),
            traceError: error.message,
            replayError: floorError
        }, 'transaction is below the EIP-7623 calldata floor and cannot be traced: stored as a failed root frame without subcalls')

        return {
            type: tx.to == null ? 'CREATE' : 'CALL',
            from: tx.from,
            to: tx.to ?? undefined,
            input: tx.input ?? '0x',
            value: tx.value ?? '0x0',
            gas: tx.gas,
            gasUsed: receipt.gasUsed,
            error: CALLDATA_FLOOR_ERROR
        }
    }

    /**
     * Turns the empty call frames of a block into missing ones where the chain is known to
     * answer `{}` for the transaction, and rejects the block on any other empty frame.
     *
     * The frame of an OP Stack post-execution transaction goes too, once it shows that nothing
     * ran: the transaction never enters the EVM, and op-reth answers a default frame for it
     * that no trace mapping takes.
     */
    private dropEmptyDebugFrames(
        block: Block,
        frames: (MaybeEmptyDebugFrameResult | undefined)[],
        utils: ChainUtils
    ): (DebugFrameResult | undefined)[] | undefined {
        let out: (DebugFrameResult | undefined)[] = new Array(frames.length)
        for (let i = 0; i < frames.length; i++) {
            let frame = frames[i]
            if (frame == null) continue
            let tx = block.block.transactions[i]
            let postExec = tx != null && typeof tx != 'string' && isPostExecTransaction(tx)
            if (frame.result != null && !postExec) {
                out[i] = frame as DebugFrameResult
                continue
            }
            let transactionHash = tx == null ? undefined : getTxHash(tx)
            // A frame labelled with another transaction must not vanish before validateDebugFrames() sees the label.
            if (
                transactionHash != null &&
                frame.txHash != null &&
                frame.txHash.toLowerCase() !== transactionHash.toLowerCase()
            ) {
                block._isInvalid = true
                block._errorMessage =
                    `invalid debug call frames for transaction ${transactionHash}: ` +
                    `response is labelled with transaction ${frame.txHash}`
                return undefined
            }
            if (frame.result != null && !isNoopCallFrame(frame.result)) {
                block._isInvalid = true
                block._errorMessage =
                    `invalid debug call frames for transaction ${transactionHash}: ` +
                    `a post-execution transaction never executes, but its call frame records execution`
                return undefined
            }
            if (tx != null && utils.allowsEmptyCallFrame(tx)) continue
            block._isInvalid = true
            block._errorMessage = `empty debug call frame for transaction ${transactionHash ?? i}`
            return undefined
        }
        return out
    }

    private validateDebugFrames(block: Block, settled: Map<number, Set<string>>): void {
        if (block._isInvalid || block.debugFrames == null) return

        let violatingTransactionCount = 0
        let violationSamples: CallFrameViolationSample[] = []

        for (let i = 0; i < block.debugFrames.length; i++) {
            let frame = block.debugFrames[i]
            let tx = block.block.transactions[i]
            if (frame == null || tx == null) continue

            let transactionHash = getTxHash(tx)

            if (frame.txHash != null && frame.txHash.toLowerCase() !== transactionHash.toLowerCase()) {
                block._isInvalid = true
                block._errorMessage =
                    `invalid debug call frames for transaction ${transactionHash}: ` +
                    `response is labelled with transaction ${frame.txHash}`
                return
            }

            // A selfdestruct frame that repeats an earlier transfer is structurally
            // sound, so it is judged here, in every semantic-validation mode.
            let settledHere = settled.get(i)
            let defective = findDefectiveSelfdestructs(frame.result).filter(
                defect => !settledHere?.has(defect.traceAddress.join('/'))
            )
            let structuralViolation = checkDebugFrameStructure(frame.result)
            if (structuralViolation || defective.length > 0) {
                this.warnDefectiveSelfdestructs(block, i, transactionHash, defective)

                let violation = structuralViolation ?? 'a selfdestruct frame does not match the opcode'
                block._isInvalid = true
                block._errorMessage =
                    `invalid debug call frames for transaction ${transactionHash}: ${violation}` +
                    describeDefectiveSelfdestructs(defective)
                return
            }

            if (this.callFrameValidation === 'off') continue

            if (typeof tx === 'string') {
                block._isInvalid = true
                let context = `cannot validate debug call frames for transaction ${transactionHash}`
                block._errorMessage = `${context}: full transaction details are missing`
                return
            }

            let violation = checkCallFrameTree(tx, frame.result)
            if (violation === undefined) continue

            if (this.callFrameValidation === 'observe') {
                violatingTransactionCount += 1
                if (violationSamples.length < CALL_FRAME_VIOLATION_SAMPLE_LIMIT) {
                    violationSamples.push({
                        transactionIndex: i,
                        transactionHash,
                        violation
                    })
                }
            } else {
                // Rejection keeps an unsafe response out of the archive and lets the
                // existing retry/fallback path ask another upstream.
                block._isInvalid = true
                block._errorMessage =
                    `invalid debug call frames for transaction ${transactionHash}: ${violation}`
                return
            }
        }

        if (violatingTransactionCount > 0) {
            let transactionLabel = violatingTransactionCount === 1 ? 'transaction' : 'transactions'
            let transactionSummary = `${violatingTransactionCount} ${transactionLabel}`
            this.log.warn(
                {
                    rpcEndpoint: this.client.url,
                    blockNumber: block.number,
                    blockHash: block.hash,
                    callFrameValidation: this.callFrameValidation,
                    violatingTransactionCount,
                    violationSamples,
                    omittedViolationCount: violatingTransactionCount - violationSamples.length
                },
                `debug call frame consistency violations observed in ${transactionSummary}; block accepted`
            )
        }
    }

    /**
     * Checks each transaction's debug call frames, and its state diff when one was
     * fetched, against the receipt (see {@link ConsensusAnchorValidationMode}).
     */
    private validateConsensusAnchors(block: Block, req: DataRequest): void {
        if (block._isInvalid || block.number === 0) return
        // The trace-API path has no debug call frames to check; the CLIs refuse to combine it
        // with consensus anchor validation. A request without traces falls through to the
        // missing-input handling below, so it is never accepted as checked.
        if (req.useTraceApi) return
        if (!req.traces || block.debugFrames == null || block.receipts == null) {
            if (this.consensusAnchorValidation === 'reject') {
                // A configuration that cannot be checked must not pass blocks as checked.
                throw new Error('consensus anchor validation needs receipts and debug call frames in the data request')
            }
            if (!this.consensusAnchorInputsMissingLogged) {
                this.consensusAnchorInputsMissingLogged = true
                this.log.warn(
                    {blockNumber: block.number},
                    'consensus anchor validation needs receipts and debug call frames; checks skipped'
                )
            }
            return
        }

        let receipts = new Map<string, Receipt>()
        for (let receipt of block.receipts) {
            receipts.set(receipt.transactionHash.toLowerCase(), receipt)
        }

        let replayDiffs: Map<string, TraceTransactionReplay> | undefined
        if (block.traceReplays != null && req.stateDiffs && !req.useDebugApiForStateDiffs) {
            replayDiffs = new Map()
            for (let replay of block.traceReplays) {
                if (replay.transactionHash) replayDiffs.set(replay.transactionHash.toLowerCase(), replay)
            }
        }
        let debugDiffs = req.stateDiffs && req.useDebugApiForStateDiffs ? block.debugStateDiffs : undefined

        let violatingTransactionCount = 0
        let samples: ConsensusAnchorViolationSample[] = []

        for (let i = 0; i < block.block.transactions.length; i++) {
            let tx = block.block.transactions[i]
            if (typeof tx === 'string') {
                throw new Error('consensus anchor validation needs full transaction objects')
            }
            let frame = block.debugFrames[i]
            let transactionHash = tx.hash
            let receipt = receipts.get(transactionHash.toLowerCase())
            if (receipt == null) {
                // The receipts checks reject a block whose receipts do not cover every
                // transaction, so this is not expected; never let it pass silently.
                block._isInvalid = true
                block._errorMessage = `consensus anchor validation found no receipt for transaction ${transactionHash}`
                return
            }

            // `null`: state diffs were requested, but there is none for this transaction.
            let systemBalanceDelta: bigint | null | undefined = req.stateDiffs ? null : undefined
            if (replayDiffs != null) {
                let replay = replayDiffs.get(transactionHash.toLowerCase())
                if (replay?.stateDiff != null) systemBalanceDelta = systemBalanceDeltaFromReplay(replay.stateDiff)
            } else if (debugDiffs != null) {
                let diff = debugDiffs[i]
                // A diff labelled with another transaction is not this transaction's diff.
                if (diff != null && (diff.txHash == null || diff.txHash.toLowerCase() === transactionHash.toLowerCase())) {
                    systemBalanceDelta = systemBalanceDeltaFromPrestate(diff.result)
                }
            }

            let violations = checkConsensusAnchors(
                {
                    miner: block.block.miner,
                    transaction: tx,
                    receipt: {
                        status: receipt.status != null ? qty2Int(receipt.status) : undefined,
                        gasUsed: receipt.gasUsed,
                        effectiveGasPrice: receipt.effectiveGasPrice,
                        blobGasUsed: receipt.blobGasUsed,
                        blobGasPrice: receipt.blobGasPrice
                    },
                    root: frame?.result,
                    systemBalanceDelta
                },
                this.consensusAnchorRules
            )
            if (violations.length === 0) continue

            if (this.consensusAnchorValidation === 'reject') {
                let v = violations[0]
                this.log.warn(
                    {
                        rpcEndpoint: this.client.url,
                        blockNumber: block.number,
                        blockHash: block.hash,
                        transactionIndex: i,
                        transactionHash,
                        violations
                    },
                    'consensus anchor violation; block rejected'
                )
                block._isInvalid = true
                block._errorMessage =
                    `consensus anchor violation (${v.rule}) for transaction ${transactionHash}: ` +
                    `expected ${v.expected}, got ${v.actual}`
                return
            }

            violatingTransactionCount += 1
            for (let v of violations) {
                if (samples.length < CONSENSUS_ANCHOR_VIOLATION_SAMPLE_LIMIT) {
                    samples.push({transactionIndex: i, transactionHash, ...v})
                }
            }
        }

        if (violatingTransactionCount > 0) {
            let label = violatingTransactionCount === 1 ? 'transaction' : 'transactions'
            this.log.warn(
                {
                    rpcEndpoint: this.client.url,
                    blockNumber: block.number,
                    blockHash: block.hash,
                    consensusAnchorValidation: this.consensusAnchorValidation,
                    violatingTransactionCount,
                    violationSamples: samples
                },
                `consensus anchor violations observed in ${violatingTransactionCount} ${label}; block accepted`
            )
        }
    }

    // An affected upstream answers the same way on every re-acquisition, so this
    // repeats until the block is served by a tracer without the defect.
    private warnDefectiveSelfdestructs(
        block: Block,
        transactionIndex: number,
        transactionHash: Bytes32,
        found: DefectiveSelfdestruct[]
    ): void {
        for (let frame of found) {
            let context = {
                rpcEndpoint: this.client.url,
                blockNumber: block.number,
                blockHash: block.hash,
                transactionIndex,
                transactionHash,
                traceAddress: frame.traceAddress.join('/'),
                executor: frame.executor ?? 'unknown'
            }

            if (frame.defect.kind === 'incomplete') {
                this.log.warn(
                    context,
                    'incomplete selfdestruct frame from a revm-based tracer: ' +
                        'beneficiary and balance are missing, block rejected'
                )
            } else {
                this.log.warn(
                    {
                        ...context,
                        reportedFrom: frame.defect.reportedFrom,
                        reportedTo: frame.defect.reportedTo
                    },
                    'selfdestruct frame from a revm-based tracer repeats an earlier transfer: ' +
                        'its parties and balance are unreliable, block rejected'
                )
            }
        }
    }

    private matchDebugTrace<T extends { txHash?: Bytes | null }>(
        type: string,
        block: Block,
        trace: T[],
        utils: ChainUtils
    ): (T | undefined)[] {
        let out = new Array(block.block.transactions.length)
        const invalid = (message: string): (T | undefined)[] => {
            block._isInvalid = true
            block._errorMessage = message
            return new Array(block.block.transactions.length)
        }
        if (trace.length === block.block.transactions.length) {
            for (let i = 0; i < trace.length; i++) {
                const label = trace[i].txHash
                if (label != null && label.toLowerCase() !== getTxHash(block.block.transactions[i]).toLowerCase()) {
                    return invalid(`${type} response is labelled with transaction ${label}, which is not at position ${i}`)
                }
            }
            return trace
        }
        const bodyHashes = new Set(block.block.transactions.map(tx => getTxHash(tx).toLowerCase()))
        const mapping = new Map<string, T>()
        for (const entry of trace) {
            if (typeof entry.txHash !== 'string') return invalid(`unlabelled ${type} entry`)
            const hash = entry.txHash.toLowerCase()
            if (!bodyHashes.has(hash)) return invalid(`${type} entry names transaction ${hash}, which is not in this block`)
            if (mapping.has(hash)) return invalid(`duplicate ${type} for transaction ${hash}`)
            mapping.set(hash, entry)
        }
        for (let i = 0; i < block.block.transactions.length; i++) {
            let txHash = getTxHash(block.block.transactions[i])
            let rec = mapping.get(txHash.toLowerCase())
            if (rec) {
                out[i] = rec
            } else {
                if (utils.isStateSyncTransaction(block.block, txHash)) continue
                return invalid(`no ${type} for transaction ${txHash}`)
            }
        }
        return out
    }

    private async addTraceTxReplays(blocks: Block[], traces: TraceReplayTraces) {
        let tracers: string[] = []

        if (traces.trace) {
            tracers.push('trace')
        }

        if (traces.stateDiff) {
            tracers.push('stateDiff')
        }

        if (tracers.length == 0) return

        let call = blocks.map(block => ({
            method: 'trace_replayBlockTransactions',
            params: [block.block.hash, tracers]
        }))

        let replaysByBlock = await this.reduceBatchOnRetry(call, {
            validateResult: getResultValidator(
                nullable(array(getTraceTransactionReplayValidator(traces)))
            )
        })

        let utils = this.traceReplayCompleteness === 'off' ? undefined : await this.getChainUtils()
        for (let i = 0; i < blocks.length; i++) {
            let block = blocks[i]
            let replays = replaysByBlock[i]
            // A provider can transiently return `null` for a freshly produced
            // (tip) block whose trace index isn't ready yet. Treat it like the
            // debug_trace* paths do — flag the block for retry instead of
            // crashing ingestion with a fatal "null is not an array" error.
            if (replays == null) {
                block._isInvalid = true
                block._errorMessage = 'failed to get trace replays for a block'
                continue
            }
            let txs = new Set(block.block.transactions.map(getTxHash))

            for (let rep of replays) {
                // A provider may return null for an individual tx's trace or
                // stateDiff. Flag the block for retry instead of crashing ingestion.
                if ((traces.trace && rep.trace == null) || (traces.stateDiff && rep.stateDiff == null)) {
                    block._isInvalid = true
                    block._errorMessage = 'missing trace or stateDiff for some transactions'
                    break
                }

                if (!rep.transactionHash) {
                    let txHash: Bytes32 | null | undefined = undefined
                    let ambiguous = false
                    for (let frame of rep.trace || []) {
                        if (txHash != null && txHash !== frame.transactionHash) ambiguous = true
                        txHash = txHash || frame.transactionHash
                    }
                    // A malformed answer: fetch the block again rather than crash the process
                    if (ambiguous || !txHash) {
                        block._isInvalid = true
                        block._errorMessage = "can't match a trace_replayBlockTransactions entry with its transaction"
                        break
                    }
                    rep.transactionHash = txHash
                }

                if (!txs.has(rep.transactionHash)) {
                    block._isInvalid = true
                    block._errorMessage = 'trace_replayBlockTransactions returned a trace of a different block'
                }
            }
            if (block._isInvalid) continue

            if (utils && !block._isInvalid) {
                this.checkTraceReplayCompleteness(block, replays, utils)
            }

            block.traceReplays = replays
        }
    }

    /**
     * Providers have answered `trace_replayBlockTransactions` with an empty or truncated
     * list for a block with transactions. Accepted, such a block is mapped without state
     * diffs (and traces) for the transactions left out (`toRawBlock` of evm-normalization
     * instead fails on it). A transaction replayed twice would have its traces and state
     * diffs mapped twice, so it is a defect too.
     */
    private checkTraceReplayCompleteness(block: Block, replays: TraceTransactionReplay[], utils: ChainUtils): void {
        let replayed = new Set<string>()
        let duplicated: Bytes32[] = []
        for (let rep of replays) {
            // set for every entry by addTraceTxReplays before the check
            let txHash = rep.transactionHash!.toLowerCase()
            if (replayed.has(txHash)) duplicated.push(txHash)
            replayed.add(txHash)
        }
        // Bor's derived state-sync transaction is not executed by the EVM and may have no replay
        let stateSyncTxHash = utils.getStateSyncTxHash(block.block)

        let missing: Bytes32[] = []
        for (let tx of block.block.transactions) {
            let txHash = getTxHash(tx).toLowerCase()
            if (!replayed.has(txHash) && txHash !== stateSyncTxHash) missing.push(txHash)
        }
        if (missing.length === 0 && duplicated.length === 0) return

        let transactionCount = block.block.transactions.length
        if (this.traceReplayCompleteness === 'reject') {
            block._isInvalid = true
            block._errorMessage = missing.length > 0
                ? `trace_replayBlockTransactions returned no replay for ${missing.length} of ${transactionCount} ` +
                    `transactions, e.g. ${missing[0]}`
                : `trace_replayBlockTransactions returned more than one replay for transaction ${duplicated[0]}`
        } else {
            this.log.warn({
                blockNumber: block.number,
                blockHash: block.hash,
                transactionCount,
                replayCount: replays.length,
                missingCount: missing.length,
                missingSample: missing.slice(0, MISSING_TRACE_REPLAY_SAMPLE_LIMIT),
                duplicatedCount: duplicated.length,
                duplicatedSample: duplicated.slice(0, MISSING_TRACE_REPLAY_SAMPLE_LIMIT)
            }, 'trace replays are missing or repeated for some transactions, block accepted as is')
        }
    }

    private async reduceBatchOnRetry<T = any>(batch: { method: string, params?: any[] }[], options: CallOptions<T>): Promise<T[]> {
        if (batch.length <= 1) return this.batchCall(batch, options)

        let result = await this.batchCall(batch, { ...options, retryAttempts: 0 }).catch(err => {
            // A timeout the client does not retry (`retryTimeouts: false`) is not retried in halves
            // either. Optional call: an older `@subsquid/rpc-client` has no such check.
            if (this.isBatchRetryableError(err) && !this.client.isUnretriedTimeout?.(err)) {
                // Retried here by splitting the batch, not by the client: count it for its metrics.
                this.client.recordRetriedError(this.client.getRetryKind(err))
                this.log.warn(err, 'will retry request with reduced batch')
            } else {
                throw err
            }
        })

        if (result != null) return result

        let pack = await Promise.all([
            this.reduceBatchOnRetry(batch.slice(0, Math.ceil(batch.length / 2)), options),
            this.reduceBatchOnRetry(batch.slice(Math.ceil(batch.length / 2)), options),
        ])

        return pack.flat()
    }

    async getChainUtils(): Promise<ChainUtils> {
        if (this.chainUtils) return this.chainUtils
        let chainId: Qty = await this.call('eth_chainId')
        return this.chainUtils = new ChainUtils(chainId, {
            useGasUsedForReceiptsRoot: this.useGasUsedForReceiptsRoot
        })
    }

    isBatchRetryableError(err: any): boolean {
        if (this.client.isConnectionError(err)) return true
        if (err instanceof RpcProtocolError) return true
        if (err instanceof RpcError && /response.*too large/i.test(err.message)) return true
        if (err instanceof RpcError && err.code == -32000) return true
        return false
    }

    private fixLogIndexes(logs: Log[]) {
        let logIndex = 0
        for (let log of logs) {
            log.logIndex = toQty(logIndex++)
        }
    }
}


const LatestBlockhash = object({
    number: NAT,
    hash: BYTES
})


export type LatestBlockhash = GetSrcType<typeof LatestBlockhash>


type GetReceiptsMethod = 'eth_getTransactionReceipt' | 'eth_getBlockReceipts'


function getResultValidator<V extends Validator>(validator: V): (result: unknown) => GetSrcType<V> {
    return function (result: unknown) {
        let err = validator.validate(result)
        if (err == null) return result as any

        let message = `server returned unexpected result: ${err.toString()}`

        // Not malformed data but no data: a null from a backend that lags the head,
        // or a proxy's error text put into `result` (no EVM value is a non-hex string).
        let noData = result === null || (typeof result == 'string' && !result.startsWith('0x'))
        if (noData) {
            // TODO: this draws on the client's shared retry budget, unbounded in evm-dump, so a node
            // that never has the data (pruned history) stalls instead of failing. Fine for now;
            // cap no-data retries per request if it bites.
            throw new RetryError(message)
        }

        throw new DataValidationError(message)
    }
}


// A call frame with no fields at all, `{}`, as opposed to a malformed one.
function isEmptyFrame(value: unknown): boolean {
    return value != null && typeof value == 'object' && !Array.isArray(value) && isEmpty(value)
}


// `result: null` stands for an empty call frame, see isEmptyFrame()
interface MaybeEmptyDebugFrameResult {
    result: DebugFrame | null
    txHash?: Bytes | null
}


const validateDebugFrameResults = getResultValidator(array(DebugFrameResult))
const validateEmptyDebugFrameLabels = getResultValidator(array(object({txHash: option(BYTES)})))


/**
 * Validates a block's call frames, keeping an empty one (`{}`) as `result: null`
 * for dropEmptyDebugFrames() to judge. Anything else, a JSON `null` included,
 * must pass the full frame schema.
 */
function validateMaybeEmptyFrameResults(result: unknown): MaybeEmptyDebugFrameResult[] {
    if (!Array.isArray(result) || !result.some(isEmptyFrameResult)) return validateDebugFrameResults(result)
    let frames = validateDebugFrameResults(result.filter(f => !isEmptyFrameResult(f)))
    validateEmptyDebugFrameLabels(result.filter(isEmptyFrameResult))
    let next = 0
    return result.map(f => (isEmptyFrameResult(f) ? {result: null, txHash: f.txHash} : frames[next++]))
}


function isEmptyFrameResult(item: any): boolean {
    return item != null && isEmptyFrame(item.result)
}


function isEmpty(obj: object): boolean {
    for (let _ in obj) {
        return false
    }
    return true
}


const RESPONSE_TOO_BIG = Symbol('RESPONSE_TOO_BIG')


const TRACE_FAILED = Symbol('TRACE_FAILED')


// A transaction whose trace the server failed to produce
class UntracedTransaction {
    constructor(readonly error: RpcErrorInfo) {}
}


// Why a transaction is not stood in for, see stubCalldataFloorFailure()
class DebugFrameStubRefusal {
    constructor(readonly reason: string) {}
}


// The error a node answers a replay with
class ReplayFailure {
    constructor(readonly message: string) {}
}


// What geth reports for a transaction below the EIP-7623 calldata floor (core.ErrFloorDataGas)
const CALLDATA_FLOOR_ERROR = 'insufficient gas for floor data gas cost'
const CALLDATA_FLOOR_ERROR_PATTERN = /insufficient gas for floor data gas cost/i


// A node that fails while tracing answers with the generic server error code
function isServerSideTraceError(info: RpcErrorInfo): boolean {
    return info.code === -32000
}


// Matches oversized responses from a single RPC call. Batch-level errors are
// handled by reduceBatchOnRetry(), which splits the batch before this check is used.
function isResponseTooBig(err: RpcErrorInfo): boolean {
    if (/response is too big/i.test(err.message)) return true
    if (/response is too large/i.test(err.message)) return true
    if (/response too large/i.test(err.message)) return true
    return false
}


function describeDefectiveSelfdestructs(found: DefectiveSelfdestruct[]): string {
    if (found.length === 0) return ''

    let frames = found.map(frame => {
        let path = frame.traceAddress.join('/')
        let executor = frame.executor ?? 'an unknown account'
        if (frame.defect.kind === 'incomplete') {
            return `frame ${path} is incomplete, executed by ${executor}`
        }
        let {reportedFrom, reportedTo} = frame.defect
        return `frame ${path} repeats the transfer ${reportedFrom} -> ${reportedTo}, executed by ${executor}`
    })

    return ` (selfdestruct from a revm-based tracer: ${frames.join('; ')})`
}
