import type * as rpc from '@subsquid/evm-rpc'
import {toJSON} from '@subsquid/util-internal-json'
import {describe, expect, it} from 'vitest'
import {mapRpcBlock} from './mapping'


// The OP Stack post-execution transaction (Lagoon upgrade, type 0x7d) has no nonce: op-reth leaves
// the field out, with the fee fields, `to` and the signature
// (https://specs.optimism.io/protocol/lagoon/post-exec.html#generic-transaction-interface-representation).
// The archive keeps a u64 nonce for every transaction, so it is stored as 0.
//
// No chain had activated Lagoon when this was written: the transaction is shaped after op-alloy's
// serialization, its payload is op-geth's test vector, and the header only has to map.
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const BLOCK_HASH = `0x${'ab'.repeat(32)}`

const BLOCK_HEADER = {
    number: '0x10',
    hash: BLOCK_HASH,
    parentHash: `0x${'cd'.repeat(32)}`,
    timestamp: '0x6a000000',
    transactionsRoot: `0x${'01'.repeat(32)}`,
    receiptsRoot: `0x${'02'.repeat(32)}`,
    stateRoot: `0x${'03'.repeat(32)}`,
    logsBloom: `0x${'00'.repeat(256)}`,
    sha3Uncles: `0x${'04'.repeat(32)}`,
    extraData: '0x',
    miner: '0x4200000000000000000000000000000000000011',
    size: '0x200',
    gasLimit: '0x2faf080',
    gasUsed: '0x0',
    uncles: [],
} as unknown as rpc.GetBlock

const POST_EXEC_TX = {
    blockHash: BLOCK_HASH,
    blockNumber: '0x10',
    hash: '0x1d2a33fe92b1d4f6f6a8bf3d9fbd4a9d7a9e6c38f8f4b3e9c33b6f0c0e1a2b3c',
    transactionIndex: '0x0',
    type: '0x7d',
    from: ZERO_ADDRESS,
    gas: '0x0',
    value: '0x0',
    input: '0xc201c0',
} as unknown as rpc.Transaction


function blockWith(tx: Partial<rpc.Transaction>, frame?: rpc.DebugFrame): rpc.Block {
    return {
        number: 16,
        hash: BLOCK_HASH,
        block: {...BLOCK_HEADER, transactions: [{...POST_EXEC_TX, ...tx}]},
        debugFrames: frame ? [{result: frame}] : undefined,
    }
}


describe('post-execution transaction', () => {
    it('is stored with nonce 0', () => {
        let block = mapRpcBlock(blockWith({}))
        expect(block.transactions[0].nonce).toBe(0)
        expect(JSON.stringify(toJSON(block))).toContain('"nonce":0,')
    })

    it('keeps the nonce a node gives it', () => {
        let block = mapRpcBlock(blockWith({nonce: '0x0'}))
        expect(block.transactions[0].nonce).toBe(0)
    })

    it("yields no traces for op-reth's default call frame", () => {
        let frame = {from: ZERO_ADDRESS, gas: '0x0', gasUsed: '0x0', input: '0x', type: ''} as rpc.DebugFrame
        expect(mapRpcBlock(blockWith({}, frame), {withTraces: true}).traces).toEqual([])
    })
})


describe('a transaction without a nonce', () => {
    it('fails when it is not a post-execution transaction', () => {
        expect(() => mapRpcBlock(blockWith({type: '0x2'}))).toThrow(/nonce is missing/)
    })

    it('fails when a 0x7d transaction has a sender', () => {
        expect(() => mapRpcBlock(blockWith({from: '0x0000000000000000000000000000000000008001'}))).toThrow(/nonce is missing/)
    })
})
