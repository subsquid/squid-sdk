import {assertNotNull} from '@subsquid/util-internal'
import {BlockAccessList, GetBlock, Log, Receipt, Transaction, Withdrawal} from './rpc-data'
import {Bytes32, Qty} from './types'
import {
    avalancheBlockHash,
    blockAccessListHash,
    blockHash,
    extDataHash,
    isPostExecTransaction,
    tempoBlockHash,
    logsBloom,
    receiptsRoot,
    recoverTxSender,
    transactionsRoot,
    calculateStateSyncTxHash,
    transactionHash,
    withdrawalsRoot
} from './verification'
import {getTxHash, qty2Int} from './util'


/**
 * Chains that scheduled the OP Stack Lagoon upgrade, which brings the post-execution transaction:
 * OP Mainnet, OP Sepolia, Unichain, Unichain Sepolia, Ink, Ink Sepolia, Soneium, Soneium Minato.
 * https://github.com/ethereum-optimism/optimism/releases/tag/op-node%2Fv1.21.0
 */
const OP_LAGOON_CHAIN_IDS = new Set<Qty>([
    '0xa', '0xaa37dc', '0x82', '0x515', '0xdef1', '0xba5ed', '0x74c', '0x79a'
])


// Cronos (Ethermint) had a cluster of EVM-module bugs (phantom transactions,
// missing receipts, logs-bloom leakage) that were fixed well before block 20M.
// Our Cronos-specific RPC fixes are only enabled for blocks below this cutoff
// so they do not silently paper over new/unrelated bugs on recent data.
/** Hash of Bor's derived state-sync transaction of a block (Polygon and its derivatives). */
export {calculateStateSyncTxHash, isPostExecTransaction} from './verification'

export const CRONOS_ETHERMINT_BUG_LAST_BLOCK = 20_000_000


export interface ChainUtilsOptions {
    useGasUsedForReceiptsRoot?: boolean
}


export class ChainUtils {
    public readonly isPolygonMainnet: boolean
    public readonly isPolygonAmoy: boolean
    public readonly isHyperliquidMainnet: boolean
    public readonly isHyperliquidTestnet: boolean
    public readonly isStable: boolean
    public readonly isTac: boolean
    public readonly isTempo: boolean
    public readonly isCronosMainnet: boolean
    public readonly isShibariumMainnet: boolean
    public readonly isHederaMainnet: boolean
    public readonly isAvalancheMainnet: boolean
    public readonly isAvalancheTestnet: boolean
    public readonly isScroll: boolean
    /** The call tracer may answer `{}` or a no-op frame for some transactions, see {@link allowsEmptyCallFrame} */
    public readonly mayAnswerEmptyCallFrames: boolean
    public readonly isPolygonBased: boolean
    public readonly useGasUsedForReceiptsRoot: boolean

    /** Only Bor's derived state-sync transaction may be missing from debug traces. */
    isStateSyncTransaction(block: Pick<GetBlock, 'number' | 'hash'>, transactionHash: Bytes32): boolean {
        let stateSyncTxHash = this.getStateSyncTxHash(block)
        return stateSyncTxHash != null && transactionHash.toLowerCase() === stateSyncTxHash
    }

    /**
     * The lower-case hash of Bor's derived state-sync transaction of a block, undefined on other chains.
     * For checking every transaction of a block, compute it once here rather than per transaction.
     */
    getStateSyncTxHash(block: Pick<GetBlock, 'number' | 'hash'>): Bytes32 | undefined {
        if (!this.isPolygonBased) return undefined
        return calculateStateSyncTxHash(block.number, block.hash).toLowerCase()
    }

    constructor(chainId: Qty, options?: ChainUtilsOptions) {
        this.isPolygonMainnet = chainId == '0x89'
        this.isPolygonAmoy = chainId == '0x13882'
        this.isHyperliquidMainnet = chainId == '0x3e7'
        this.isHyperliquidTestnet = chainId == '0x3e6'
        this.isStable = chainId == '0x3dc' || chainId == '0x899' // Chain ID 988 (mainnet) or 2201 (testnet)
        this.isTac = chainId == '0xef'
        // Tempo mainnet (4217), Moderato testnet (42431), Andantino testnet (42429)
        // https://drpc.org/chainlist/tempo-mainnet-rpc
        // https://drpc.org/chainlist/tempo-moderato-testnet-rpc
        // https://drpc.org/chainlist/tempo-testnet-rpc
        this.isTempo = chainId == '0x1079' || chainId == '0xa5bf' || chainId == '0xa5bd'
        this.isCronosMainnet = chainId == '0x19' // Chain ID 25
        this.isShibariumMainnet = chainId == '0x6d'
        this.isHederaMainnet = chainId == '0x127'
        this.isAvalancheMainnet = chainId == '0xa86a'
        this.isAvalancheTestnet = chainId == '0xa869'
        this.isScroll = chainId == '0x82750' || chainId == '0x8274f' // Chain ID 534352 (mainnet) or 534351 (sepolia)
        this.isPolygonBased = this.isPolygonMainnet || this.isPolygonAmoy || this.isShibariumMainnet
        // Which transactions those are is known only from full transaction objects, so
        // Rpc fetches them on these chains even when the caller asked for hashes. Any
        // chain answers so for a post-execution transaction, but only these have scheduled
        // the OP Stack Lagoon upgrade that brings one; elsewhere a hash-only request
        // rejects the block instead of guessing.
        this.mayAnswerEmptyCallFrames = this.isScroll || OP_LAGOON_CHAIN_IDS.has(chainId)
        this.useGasUsedForReceiptsRoot = options?.useGasUsedForReceiptsRoot ?? false
    }

    /**
     * True when a block falls within the Cronos mainnet block range affected by
     * the Ethermint EVM-module bugs that our Cronos fixes compensate for.
     * Used by both ChainUtils (logs bloom tolerance) and the Rpc class (phantom
     * tx stripping, missing-receipt recovery) to gate their Cronos-only logic.
     */
    isCronosEthermintBugBlock(blockNumber: Qty): boolean {
        return this.isCronosMainnet && qty2Int(blockNumber) < CRONOS_ETHERMINT_BUG_LAST_BLOCK
    }

    /**
     * True when the call tracer is known to answer `{}` for the transaction, so that an
     * empty call frame means "no execution to trace" rather than a broken response.
     *
     * Scroll's l2geth does this for an L1 message (type 0x7e) that fails before execution,
     * e.g. scroll-mainnet tx 0xe398628cd2ea5c83d50b0e46e729caaf436f17a1adb3ddfb3a04837cc1f4dab5
     * in block 35441201.
     */
    allowsEmptyCallFrame(tx: Transaction | Bytes32): boolean {
        // A bare hash says nothing about the transaction; Rpc fetches full objects on such chains
        if (typeof tx == 'string') return false
        // The OP Stack post-execution transaction never enters the EVM, so it has nothing to trace
        if (isPostExecTransaction(tx)) return true
        return this.isScroll && tx.type == '0x7e' && tx.queueIndex != null
    }

    calculateBlockHash(block: GetBlock) {
        // Tempo extends the Ethereum header with additional fields
        if (this.isTempo) {
            return tempoBlockHash(block)
        }
        if (this.isAvalancheMainnet || this.isAvalancheTestnet) {
            return avalancheBlockHash(block)
        }
        return blockHash(block)
    }

    calculateExtDataHash(block: GetBlock) {
        let dataHash = assertNotNull(block.extDataHash, 'block.extDataHash is missing')
        // pre-ApricotPhase1 Avalanche headers carry no extDataHash field at all,
        // so the zero value here is a marshaling artifact rather than a real
        // commitment — there is nothing to calculate, return the header value as-is
        if (dataHash == "0x0000000000000000000000000000000000000000000000000000000000000000") return dataHash
        return extDataHash(block)
    }

    calculateTransactionsRoot(block: GetBlock) {
        let transactions = this.getRootTransactions(block)
        if (transactions == null) return block.transactionsRoot

        return transactionsRoot(transactions)
    }

    /**
     * Transactions the transactions root covers, `undefined` when the root of the block can't be calculated
     */
    getRootTransactions(block: GetBlock): Transaction[] | undefined {
        let transactions = block.transactions as Transaction[]

        if (this.isPolygonBased) {
            let stateSyncTxHash = calculateStateSyncTxHash(block.number, block.hash)
            let txs = []
            for (let tx of transactions) {
                if (tx.type == '0x7f') {
                    // PIP-74 tx type requires extra data that can't be obtained from rpc
                    // so for now blocks that contain this tx type aren't verified
                    return undefined
                }

                if (tx.hash != stateSyncTxHash) {
                    txs.push(tx)
                }
            }
            transactions = txs
        }

        if (this.isHyperliquidMainnet || this.isHyperliquidTestnet) {
            transactions = transactions.filter(tx => !isHyperliquidSystemTx(tx))
        }

        return transactions
    }

    /**
     * HyperEVM's system transactions, which move assets from HyperCore. The header commits to none of
     * them, so nothing in a block proves one missing; see {@link Rpc} for how a dropped one is caught.
     */
    get hasHyperliquidSystemTransactions(): boolean {
        return this.isHyperliquidMainnet || this.isHyperliquidTestnet
    }

    /** HyperEVM: the official RPC, which serves `eth_getSystemTxsByBlockHash`. */
    get hyperliquidOfficialRpcUrl(): string | undefined {
        if (this.isHyperliquidMainnet) return 'https://rpc.hyperliquid.xyz/evm'
        if (this.isHyperliquidTestnet) return 'https://rpc.hyperliquid-testnet.xyz/evm'
        return undefined
    }

    isHyperliquidSystemTransaction(tx: Transaction): boolean {
        return this.hasHyperliquidSystemTransactions && isHyperliquidSystemTx(tx)
    }

    isHyperliquidSystemReceipt(receipt: Receipt): boolean {
        return this.hasHyperliquidSystemTransactions && isHyperliquidSystemReceipt(receipt)
    }

    calculateTransactionHash(tx: Transaction) {
        return transactionHash(tx)
    }

    calculateLogsBloom(block: GetBlock, logs: Log[]) {
        if (this.isPolygonBased) {
            let transactions = block.transactions as Transaction[]
            let txByHash = new Map(transactions.map(tx => [getTxHash(tx), tx]))
            let stateSyncTxHash = calculateStateSyncTxHash(block.number, block.hash)
            logs = logs.filter(log => {
                let tx = assertNotNull(txByHash.get(log.transactionHash))
                return tx.hash != stateSyncTxHash
            })
        }

        if (this.isHyperliquidMainnet || this.isHyperliquidTestnet) {
            let transactions = block.transactions as Transaction[]
            let txByHash = new Map(transactions.map(tx => [getTxHash(tx), tx]))
            logs = logs.filter(log => {
                let tx = assertNotNull(txByHash.get(log.transactionHash))
                return !isHyperliquidSystemTx(tx)
            })
        }

        return logsBloom(logs)
    }

    calculateReceiptsRoot(block: GetBlock, receipts: Receipt[]) {
        if (this.isPolygonBased) {
            let stateSyncTxHash = calculateStateSyncTxHash(block.number, block.hash)
            receipts = receipts.filter(receipt => receipt.transactionHash != stateSyncTxHash)
        }

        if (this.isHyperliquidMainnet || this.isHyperliquidTestnet) {
            receipts = receipts.filter(receipt => !isHyperliquidSystemReceipt(receipt))
        }

        if (this.useGasUsedForReceiptsRoot) {
            return receiptsRoot(receipts, {useGasUsed: true})
        }

        return receiptsRoot(receipts)
    }

    calculateWithdrawalsRoot(withdrawals: Withdrawal[]) {
        return withdrawalsRoot(withdrawals)
    }

    calculateBlockAccessListHash(accessList: BlockAccessList) {
        return blockAccessListHash(accessList)
    }

    recoverTxSender(transaction: Transaction) {
        if (this.isHyperliquidMainnet || this.isHyperliquidTestnet) {
            if (isHyperliquidSystemTx(transaction)) return
        }

        // Stable system transactions are legacy txs with a fake signature (r=0, s=0)
        // sent from the zero address to system contracts. They cannot be ECDSA-recovered.
        if (this.isStable) {
            if (isStableSystemTx(transaction)) return
        }

        // Tempo system transactions are legacy txs with a fake signature (r=0, s=0)
        // and sender set to Address::ZERO. They cannot be ECDSA-recovered.
        // https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/envelope.rs
        if (this.isTempo) {
            if (isTempoSystemTx(transaction)) return
        }

        return recoverTxSender(transaction)
    }
}


function isHyperliquidSystemTx(tx: Transaction) {
    // https://github.com/hl-archive-node/nanoreth/blob/732f8c574db2dde90344a29b0292189a5cddd2d1/src/node/primitives/transaction.rs#L165
    return tx.gasPrice == '0x0'
}


function isTempoSystemTx(tx: Transaction) {
    // Tempo system transactions are legacy (type 0x0) with a fake signature (r=0, s=0).
    // https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/envelope.rs
    return tx.type == '0x0' && tx.r == '0x0' && tx.s == '0x0'
}


function isStableSystemTx(tx: Transaction) {
    // Stable system txs have a fake signature (r=0, s=0) and can be legacy (0x0) or EIP-1559 (0x2)
    return tx.r == '0x0' && tx.s == '0x0'
}


function isHyperliquidSystemReceipt(receipt: Receipt) {
    // https://github.com/hl-archive-node/nanoreth/blob/732f8c574db2dde90344a29b0292189a5cddd2d1/src/addons/hl_node_compliance.rs#L365
    return receipt.cumulativeGasUsed == '0x0'
}


