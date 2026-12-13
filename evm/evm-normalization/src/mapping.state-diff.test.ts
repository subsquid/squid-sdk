import type * as rpc from '@subsquid/evm-rpc'
import {describe, expect, it} from 'vitest'
import {mapRpcBlock} from './mapping'


const BLOCK_HEADER = {
    baseFeePerGas: '0x3fb95022',
    difficulty: '0x0',
    extraData: '0x',
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    hash: '0xb3cd8c881cd3fc3b4385e9d0b03ed54394ef9a23dba108e389448e249441f5a2',
    logsBloom: '0x' + '00'.repeat(256),
    miner: '0xc6e2459991bfe27cca6d86722f35da23a1e4cb97',
    mixHash: '0x' + '00'.repeat(32),
    nonce: '0x0000000000000000',
    number: '0xb4fe16',
    parentHash: '0x' + '11'.repeat(32),
    receiptsRoot: '0x' + '22'.repeat(32),
    sha3Uncles: '0x' + '33'.repeat(32),
    size: '0x100',
    stateRoot: '0x' + '44'.repeat(32),
    timestamp: '0x6a5f57cc',
    transactionsRoot: '0x' + '55'.repeat(32),
    uncles: [],
} as unknown as rpc.GetBlock

const TRANSACTION = {
    blockHash: BLOCK_HEADER.hash,
    blockNumber: BLOCK_HEADER.number,
    from: '0xb31fb3fd1b61e571a9709bc59413950e1abc9926',
    gas: '0x773d',
    gasPrice: '0x99217f22',
    hash: '0xef76183b848fc041c7953be18becf17590bdd667545c75956a8a8b09e52736ac',
    input: '0x',
    nonce: '0x1',
    to: '0x21dd93c93d22a29c7b8dbf8c9876bdc846c6aac4',
    transactionIndex: '0x0',
    value: '0x0',
    type: '0x2',
} as unknown as rpc.Transaction


function blockWithStateDiff(diff: rpc.DebugStateDiff): rpc.Block {
    return {
        number: 11861510,
        hash: BLOCK_HEADER.hash,
        block: {...BLOCK_HEADER, transactions: [TRANSACTION]},
        debugStateDiffs: [{result: diff}],
    }
}


describe('mapRpcBlock prestateTracer stateDiffs', () => {
    it('emits a delete balance row when a deleted account is pruned from post (EIP-6780)', () => {
        // Mirrors Sepolia block 11,861,510 tx 141 from issue #602:
        // prestateTracer diffMode keeps the deleted account in `pre` and omits it from `post`.
        let deletedAddress = '0x21dd93c93d22a29c7b8dbf8c9876bdc846c6aac4'
        let beneficiary = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

        let block = mapRpcBlock(
            blockWithStateDiff({
                pre: {
                    [deletedAddress]: {balance: '0xb5e620f48000'},
                    [beneficiary]: {balance: '0x1000'},
                },
                post: {
                    [beneficiary]: {balance: '0xb5e620f49000'},
                },
            }),
            {withStateDiffs: true}
        )

        expect(block.stateDiffs).toEqual([
            {
                transactionIndex: 0,
                address: deletedAddress,
                key: 'balance',
                kind: '-',
                prev: '0xb5e620f48000',
            },
            {
                transactionIndex: 0,
                address: beneficiary,
                key: 'balance',
                kind: '*',
                prev: '0x1000',
                next: '0xb5e620f49000',
            },
        ])
    })

    it('emits delete rows for code, balance, nonce and storage of a deleted contract', () => {
        let contract = '0x1111111111111111111111111111111111111111'
        let slot = '0x' + '00'.repeat(31) + '01'
        let slotValue = '0x' + '00'.repeat(31) + 'ff'

        let block = mapRpcBlock(
            blockWithStateDiff({
                pre: {
                    [contract]: {
                        code: '0x60006000ff',
                        balance: '0x1234',
                        nonce: 1,
                        storage: {[slot]: slotValue},
                    },
                },
                post: {},
            }),
            {withStateDiffs: true}
        )

        expect(block.stateDiffs).toEqual([
            {
                transactionIndex: 0,
                address: contract,
                key: 'code',
                kind: '-',
                prev: '0x60006000ff',
            },
            {
                transactionIndex: 0,
                address: contract,
                key: 'balance',
                kind: '-',
                prev: '0x1234',
            },
            {
                transactionIndex: 0,
                address: contract,
                key: 'nonce',
                kind: '-',
                prev: '0x1',
            },
            {
                transactionIndex: 0,
                address: contract,
                key: slot,
                kind: '-',
                prev: slotValue,
            },
        ])
    })

    it('does not emit delete rows for untouched fields on a surviving account', () => {
        let account = '0x2222222222222222222222222222222222222222'
        let slot = '0x' + '00'.repeat(31) + '02'

        let block = mapRpcBlock(
            blockWithStateDiff({
                pre: {
                    [account]: {
                        code: '0x6001',
                        balance: '0x100',
                        nonce: 5,
                        storage: {[slot]: '0x01'},
                    },
                },
                // Account still exists in `post`; only storage changed,
                // so code/balance/nonce are omitted by prestateTracer.
                post: {
                    [account]: {
                        storage: {[slot]: '0x02'},
                    },
                },
            }),
            {withStateDiffs: true}
        )

        expect(block.stateDiffs).toEqual([
            {
                transactionIndex: 0,
                address: account,
                key: slot,
                kind: '*',
                prev: '0x01',
                next: '0x02',
            },
        ])
    })

    it('emits add rows for a newly created account present only in post', () => {
        let created = '0x3333333333333333333333333333333333333333'

        let block = mapRpcBlock(
            blockWithStateDiff({
                pre: {},
                post: {
                    [created]: {
                        code: '0x6000',
                        balance: '0x50',
                        nonce: 1,
                    },
                },
            }),
            {withStateDiffs: true}
        )

        expect(block.stateDiffs).toEqual([
            {
                transactionIndex: 0,
                address: created,
                key: 'code',
                kind: '+',
                next: '0x6000',
            },
            {
                transactionIndex: 0,
                address: created,
                key: 'balance',
                kind: '+',
                next: '0x50',
            },
            {
                transactionIndex: 0,
                address: created,
                key: 'nonce',
                kind: '*',
                prev: '0x0',
                next: '0x1',
            },
        ])
    })
})
