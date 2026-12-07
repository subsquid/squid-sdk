import {createMPT} from '@ethereumjs/mpt'
import {RLP} from '@ethereumjs/rlp'
import {decodeHex, toHex} from '@subsquid/util-internal-hex'
import {keccak256} from 'ethereum-cryptography/keccak'
import {describe, expect, it, vi} from 'vitest'
import {checkStoredDebugFrame} from '../src/block-checks'
import {ChainUtils} from '../src/chain-utils'
import {Rpc} from '../src/rpc'
import {GetBlock, Transaction} from '../src'
import {Transaction as TransactionSchema} from '../src/rpc-data'
import {toQty} from '../src/util'
import {
    checkConsensusAnchors,
    isNoopCallFrame,
    isPostExecTransaction,
    recoverTxSender,
    transactionHash,
    transactionsRoot,
} from '../src/verification'
import {getChainId, loadBlock, loadDebugFrames} from './helpers/fixture-loader'
import {MockRpcClient} from './helpers/mock-rpc-client'

vi.mock('@subsquid/logger', () => ({
    createLogger: () => ({warn: vi.fn()}),
}))

// The OP Stack post-execution transaction (Lagoon upgrade, type 0x7d):
// https://specs.optimism.io/protocol/lagoon/post-exec.html
//
// No chain had activated Lagoon when this was written, so the objects below are shaped after the
// upstream sources rather than captured: the payload `0xc201c0` and its EIP-2718 encoding
// `0x7dc201c0` are op-geth's test vector (core/types/post_exec_tx_test.go), the RPC object is what
// op-alloy serializes (no nonce, no fee fields, no signature, no `to`), and the call frame is
// op-reth's answer for a transaction that never enters the EVM: alloy's default CallFrame.
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const PAYLOAD = '0xc201c0'
const ENCODED = '0x7dc201c0'
const POST_EXEC_HASH = toHex(keccak256(decodeHex(ENCODED)))
const OP_RETH_FRAME = {from: ZERO_ADDRESS, gas: '0x0', gasUsed: '0x0', input: '0x', type: ''}

function postExecTx(blockNumber: string, blockHash: string, index: number): Transaction {
    return {
        blockNumber,
        blockHash,
        hash: POST_EXEC_HASH,
        transactionIndex: toQty(index),
        type: '0x7d',
        from: ZERO_ADDRESS,
        gas: '0x0',
        value: '0x0',
        input: PAYLOAD,
    } as Transaction
}

describe('OP Stack post-execution transaction', () => {
    it('is recognized by its type and its zero sender', () => {
        let tx = postExecTx('0x1', `0x${'00'.repeat(32)}`, 0)
        expect(isPostExecTransaction(tx)).toBe(true)
        // ZKsync OS gives 0x7d to a transaction with a real sender
        expect(isPostExecTransaction({...tx, from: '0x0000000000000000000000000000000000008001'})).toBe(false)
        expect(isPostExecTransaction({...tx, type: '0x7e'})).toBe(false)
    })

    it('passes the transaction schema without a nonce', () => {
        expect(TransactionSchema.validate(postExecTx('0x1', `0x${'00'.repeat(32)}`, 0))).toBeUndefined()
    })

    it('hashes as 0x7d followed by its payload', () => {
        expect(transactionHash(postExecTx('0x1', `0x${'00'.repeat(32)}`, 0))).toEqual(POST_EXEC_HASH)
    })

    it('enters the transactions root as 0x7d followed by its payload', async () => {
        let trie = await createMPT()
        await trie.put(RLP.encode(0), decodeHex(ENCODED))
        expect(await transactionsRoot([postExecTx('0x1', `0x${'00'.repeat(32)}`, 0)])).toEqual(toHex(trie.root()))
    })

    it('keeps a ZKsync OS 0x7d transaction out of the transactions root, as before', async () => {
        let tx = {...postExecTx('0x1', `0x${'00'.repeat(32)}`, 0), from: '0x0000000000000000000000000000000000008001'}
        await expect(transactionsRoot([tx])).rejects.toThrow()
    })

    it('has no signature to recover a sender from', () => {
        expect(recoverTxSender(postExecTx('0x1', `0x${'00'.repeat(32)}`, 0))).toBeUndefined()
    })

    it('has no execution to anchor to its receipt', () => {
        let tx = postExecTx('0x1', `0x${'00'.repeat(32)}`, 0)
        let input = {
            miner: '0x4200000000000000000000000000000000000011',
            transaction: tx,
            receipt: {status: 1, gasUsed: '0x0', effectiveGasPrice: '0x0'},
            root: undefined,
        }
        expect(checkConsensusAnchors(input, new Set(['status', 'gas', 'system-gas', 'system-fee']))).toEqual([])
    })
})

describe('no-op call frame', () => {
    it("is op-reth's default frame", () => {
        expect(isNoopCallFrame(OP_RETH_FRAME)).toBe(true)
        expect(isNoopCallFrame({type: 'CALL', from: ZERO_ADDRESS})).toBe(true)
    })

    it('is not a frame that used gas, failed or called', () => {
        expect(isNoopCallFrame({...OP_RETH_FRAME, gasUsed: '0x1'})).toBe(false)
        expect(isNoopCallFrame({...OP_RETH_FRAME, error: 'out of gas'})).toBe(false)
        expect(isNoopCallFrame({...OP_RETH_FRAME, calls: [{...OP_RETH_FRAME, type: 'CALL'}]})).toBe(false)
    })
})

describe('stored call frame of a post-execution transaction', () => {
    let tx = postExecTx('0x1', `0x${'00'.repeat(32)}`, 0)

    it("passes as op-reth's default frame", () => {
        expect(checkStoredDebugFrame(tx, {txHash: POST_EXEC_HASH, result: OP_RETH_FRAME}, true)).toBeUndefined()
    })

    it('fails when it records execution', () => {
        expect(checkStoredDebugFrame(tx, {txHash: POST_EXEC_HASH, result: {...OP_RETH_FRAME, gasUsed: '0x5208'}}, true)).toEqual(
            'a post-execution transaction never executes, but its call frame records execution',
        )
    })

    it('fails as a typed frame that cannot be mapped', () => {
        let frame = {...OP_RETH_FRAME, type: 'CALL'}
        expect(checkStoredDebugFrame(tx, {txHash: POST_EXEC_HASH, result: frame}, false)).toEqual('root call frame has no target')
    })

    it('passes as a typed frame fit for mapping', () => {
        let frame = {...OP_RETH_FRAME, type: 'CALL', to: ZERO_ADDRESS}
        expect(checkStoredDebugFrame(tx, {txHash: POST_EXEC_HASH, result: frame}, false)).toBeUndefined()
    })

    it("still fails a default frame for any other transaction", () => {
        let other = {...tx, type: '0x2'}
        expect(checkStoredDebugFrame(other, {txHash: POST_EXEC_HASH, result: OP_RETH_FRAME}, false)).toEqual(
            'root frame has unsupported type ',
        )
    })
})

describe('chains with post-execution transactions', () => {
    it('fetch full transactions for call frames on the chains that scheduled Lagoon', () => {
        for (let chainId of ['0xa', '0xaa37dc', '0x82', '0x515', '0xdef1', '0xba5ed', '0x74c', '0x79a']) {
            expect(new ChainUtils(chainId).mayAnswerEmptyCallFrames).toBe(true)
        }
        expect(new ChainUtils('0x1').mayAnswerEmptyCallFrames).toBe(false)
        expect(new ChainUtils('0x2105').mayAnswerEmptyCallFrames).toBe(false)
    })
})

// Any Ethereum Sepolia block with full call frames; a post-execution transaction is appended to it.
const SEPOLIA_BLOCK = 11319411

const TRACE_CONFIG = {
    tracer: 'callTracer',
    tracerConfig: {
        onlyTopCall: false,
        withLog: true,
    },
    timeout: undefined,
}

function blockWithPostExec(frame: any): {block: GetBlock; frames: any[]} {
    let block = loadBlock('ethereum-sepolia', SEPOLIA_BLOCK)
    let frames = loadDebugFrames('ethereum-sepolia', SEPOLIA_BLOCK)
    let tx = postExecTx(block.number, block.hash, block.transactions.length)
    ;(block.transactions as Transaction[]).push(tx)
    frames.push({txHash: tx.hash, result: frame})
    return {block, frames}
}

async function fetchBlock(block: GetBlock, frames: any[], verifyTxSender = false) {
    let client = new MockRpcClient()
    client.setFixture('eth_chainId', undefined, getChainId('ethereum-sepolia'))
    client.setFixture('eth_getBlockByNumber', [toQty(SEPOLIA_BLOCK), true], block)
    client.setFixture('debug_traceBlockByNumber', [toQty(SEPOLIA_BLOCK), TRACE_CONFIG], frames)
    let rpc = new Rpc({client: client as any, verifyTxSender})
    let blocks = await rpc.getBlockBatch([SEPOLIA_BLOCK], {
        transactions: true,
        traces: true,
        useDebugTraceBlockByNumber: true,
    })
    return blocks[0]
}

describe('fetching the call frames of a block that ends in a post-execution transaction', () => {
    it("drops op-reth's default frame", async () => {
        let {block, frames} = blockWithPostExec(OP_RETH_FRAME)
        let fetched = await fetchBlock(block, frames)

        expect(fetched._isInvalid).toBeFalsy()
        expect(fetched.debugFrames).toHaveLength(block.transactions.length)
        expect(fetched.debugFrames?.[block.transactions.length - 1]).toBeUndefined()
        expect(fetched.debugFrames?.[0]).toBeDefined()
    })

    it('drops an empty frame', async () => {
        let {block, frames} = blockWithPostExec({})
        let fetched = await fetchBlock(block, frames)

        expect(fetched._isInvalid).toBeFalsy()
        expect(fetched.debugFrames?.[block.transactions.length - 1]).toBeUndefined()
    })

    it('rejects a frame that records execution', async () => {
        let {block, frames} = blockWithPostExec({...OP_RETH_FRAME, type: 'CALL', to: ZERO_ADDRESS, gasUsed: '0x5208'})
        let fetched = await fetchBlock(block, frames)

        expect(fetched._isInvalid).toBe(true)
        expect(fetched._errorMessage).toEqual(
            `invalid debug call frames for transaction ${POST_EXEC_HASH}: ` +
                'a post-execution transaction never executes, but its call frame records execution',
        )
    })

    it('rejects a frame labelled with another transaction', async () => {
        let {block, frames} = blockWithPostExec(OP_RETH_FRAME)
        let other = `0x${'11'.repeat(32)}`
        frames[frames.length - 1].txHash = other
        let fetched = await fetchBlock(block, frames)

        expect(fetched._isInvalid).toBe(true)
        expect(fetched._errorMessage).toEqual(
            `invalid debug call frames for transaction ${POST_EXEC_HASH}: response is labelled with transaction ${other}`,
        )
    })

    it('passes the sender check', async () => {
        let {block, frames} = blockWithPostExec(OP_RETH_FRAME)
        let fetched = await fetchBlock(block, frames, true)

        expect(fetched._isInvalid).toBeFalsy()
    })

    it("still rejects op-reth's default frame for any other transaction", async () => {
        let block = loadBlock('ethereum-sepolia', SEPOLIA_BLOCK)
        let frames = loadDebugFrames('ethereum-sepolia', SEPOLIA_BLOCK)
        frames[0].result = OP_RETH_FRAME
        let fetched = await fetchBlock(block, frames)

        let txHash = (block.transactions[0] as Transaction).hash
        expect(fetched._isInvalid).toBe(true)
        expect(fetched._errorMessage).toEqual(`invalid debug call frames for transaction ${txHash}: root frame has unsupported type `)
    })
})
