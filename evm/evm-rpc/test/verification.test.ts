import {assertNotNull} from '@subsquid/util-internal'
import {describe, it, expect} from 'vitest'
import {
    loadBlock,
    loadReceipts,
    loadAllReceipts,
    hasReceipts,
    loadBlockAccessList,
    hasBlockAccessList,
    listFixtures,
    getChainId
} from './helpers/fixture-loader'
import {ChainUtils} from '../src/chain-utils'
import {encodeTransaction, transactionHash} from '../src/verification'
import {
    BlockAccessList,
    GetBlock,
    TempoSignatureObject,
    TempoSignedKeyAuthorization,
    Transaction
} from '../src/rpc-data'


describe('Verification Functions', () => {
    for (const fixture of listFixtures()) {
        describe(`${fixture.chain} block ${fixture.blockNumber}`, () => {
            it('schema validation', () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                const err = GetBlock.validate(block)
                expect(err).toBeUndefined()
            })

            it.skipIf(
                // Cosmos/Tendermint EVM chains use SHA-256 Merkle trees, not Keccak-256
                fixture.chain === 'stable' ||
                fixture.chain === 'stable-testnet' ||
                fixture.chain === 'bittensor-testnet' ||
                fixture.chain === 'cronos' ||
                fixture.chain === 'tac'
            )('blockHash verification', async () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                const chainId = getChainId(fixture.chain)
                const utils = new ChainUtils(chainId)
                const computed = await utils.calculateBlockHash(block)
                expect(computed).toEqual(block.hash)
            })

            it.skipIf(
                // Cosmos/Tendermint EVM chains use a different algorithm for the transactions root
                fixture.chain === 'cronos'
            )('transactionsRoot verification', async () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                if (!block.transactions || block.transactions.length === 0) return

                const chainId = getChainId(fixture.chain)
                const utils = new ChainUtils(chainId)
                const computed = await utils.calculateTransactionsRoot(block)
                expect(computed).toEqual(block.transactionsRoot)
            })

            if (hasReceipts(fixture.chain, fixture.blockNumber)) {
                it.skipIf(
                    // Cosmos/Tendermint EVM chains usually use a different algorithm for the receipts root
                    fixture.chain === 'cronos'
                )('receiptsRoot verification', async () => {
                    const block = loadBlock(fixture.chain, fixture.blockNumber)
                    const receipts = loadReceipts(fixture.chain, fixture.blockNumber)
                    const chainId = getChainId(fixture.chain)
                    const utils = new ChainUtils(chainId)
                    const computed = await utils.calculateReceiptsRoot(block, receipts)
                    expect(computed).toEqual(block.receiptsRoot)
                })

                it.skipIf(
                    // Cronos block 11446765 has leaked logs from a reverted
                    // transaction — its header bloom cannot be reconstructed
                    // from the receipt logs alone. Handled by the trace-based
                    // verification path in the Rpc class, covered in rpc.test.ts.
                    fixture.chain === 'cronos' && fixture.blockNumber === 11446765
                )('logsBloom verification', async () => {
                    const block = loadBlock(fixture.chain, fixture.blockNumber)
                    // Use loadAllReceipts so that Cronos blocks with recovered
                    // receipts (tx-*-receipt.json) are tested against the full
                    // receipt set rather than just eth_getBlockReceipts output.
                    const receipts = loadAllReceipts(fixture.chain, fixture.blockNumber)
                    const logs = receipts.flatMap(r => r.logs || [])
                    const chainId = getChainId(fixture.chain)
                    const utils = new ChainUtils(chainId)
                    const computed = utils.calculateLogsBloom(block, logs)
                    expect(computed).toEqual(block.logsBloom)
                })
            }

            it.skipIf(
                // OP-stack chains store the root of the L2-to-L1 message tree in
                // withdrawalsRoot, while the JSON-RPC `withdrawals` list stays
                // empty - the root cannot be recomputed from the list.
                fixture.chain === 'base-mainnet'
            )('withdrawalsRoot verification', async () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                if (block.withdrawalsRoot == null) return

                const chainId = getChainId(fixture.chain)
                const utils = new ChainUtils(chainId)
                const withdrawals = assertNotNull(block.withdrawals)
                const computed = await utils.calculateWithdrawalsRoot(withdrawals)
                expect(computed).toEqual(block.withdrawalsRoot)
            })

            if (hasBlockAccessList(fixture.chain, fixture.blockNumber)) {
                it('blockAccessListHash verification', () => {
                    const block = loadBlock(fixture.chain, fixture.blockNumber)
                    const accessList = loadBlockAccessList(fixture.chain, fixture.blockNumber)
                    expect(BlockAccessList.validate(accessList)).toBeUndefined()
                    const utils = new ChainUtils(getChainId(fixture.chain))
                    expect(utils.calculateBlockAccessListHash(accessList)).toEqual(block.blockAccessListHash)
                })
            }

            it('extData verification', () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                if (block.extDataHash == null) return // non-Avalanche fixtures
                const utils = new ChainUtils(getChainId(fixture.chain))
                expect(block.extDataHash).toEqual(utils.calculateExtDataHash(block))
            })

            it('transaction sender recovery', async () => {
                const block = loadBlock(fixture.chain, fixture.blockNumber)
                if (!block.transactions || block.transactions.length === 0) return
                if (typeof block.transactions[0] === 'string') return

                const chainId = getChainId(fixture.chain)
                const utils = new ChainUtils(chainId)
                const txs = block.transactions as Transaction[]

                for (const tx of txs) {
                    if (tx.type === '0x7f') continue

                    const recovered = utils.recoverTxSender(tx)
                    if (recovered) {
                        expect(recovered.toLowerCase()).toEqual(tx.from.toLowerCase())
                    }
                }
            })
        })
    }
})


// Sepolia block 11856337 is the first Amsterdam (Glamsterdam) block: its
// header carries blockAccessListHash (EIP-7928) and slotNumber (EIP-7843).
describe('Amsterdam header commitments', () => {
    const utils = new ChainUtils(getChainId('ethereum-sepolia'))

    it('a forged slotNumber fails the block hash', () => {
        const block = loadBlock('ethereum-sepolia', 11856337)
        expect(block.slotNumber).toBeDefined()
        const forged = {...block, slotNumber: `0x${(BigInt(block.slotNumber!) + 1n).toString(16)}`}
        expect(utils.calculateBlockHash(forged)).not.toEqual(block.hash)
    })

    it('a forged blockAccessListHash fails the block hash', () => {
        const block = loadBlock('ethereum-sepolia', 11856337)
        const forged = {...block, blockAccessListHash: `0x${'00'.repeat(32)}`}
        expect(utils.calculateBlockHash(forged)).not.toEqual(block.hash)
    })

    it('a forged storage write fails the block access list hash', () => {
        const block = loadBlock('ethereum-sepolia', 11856337)
        const accessList = loadBlockAccessList('ethereum-sepolia', 11856337)
        const account = accessList.find(a => a.storageChanges.length > 0)!
        const change = account.storageChanges[0].changes[0]
        change.value = `0x${(BigInt(change.value) + 1n).toString(16)}`
        expect(utils.calculateBlockAccessListHash(accessList)).not.toEqual(block.blockAccessListHash)
    })

    it('a dropped storage read fails the block access list hash', () => {
        const block = loadBlock('ethereum-sepolia', 11856337)
        const accessList = loadBlockAccessList('ethereum-sepolia', 11856337)
        const account = accessList.find(a => a.storageReads.length > 0)!
        account.storageReads.pop()
        expect(utils.calculateBlockAccessListHash(accessList)).not.toEqual(block.blockAccessListHash)
    })

    it('an access list missing a change kind fails the schema', () => {
        const accessList: any[] = loadBlockAccessList('ethereum-sepolia', 11856337)
        const {storageReads, ...withoutReads} = accessList[0]
        accessList[0] = withoutReads
        expect(BlockAccessList.validate(accessList)).toBeDefined()
    })

    it('an empty access list hashes to keccak256(rlp([]))', () => {
        expect(utils.calculateBlockAccessListHash([])).toEqual(
            '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347'
        )
    })
})


// Tempo T14: a 0x76 transaction signed by a configurable account. The node sends
// the signature as RLP hex, not as an object.
describe('Tempo configurable account signature', () => {
    const utils = new ChainUtils(getChainId('tempo-mainnet'))

    function configurableOrKeychainTx(block: GetBlock): Transaction {
        let txs = block.transactions as Transaction[]
        return assertNotNull(txs.find(tx => typeof tx.signature === 'string' || (tx.signature as any)?.userAddress))
    }

    function configurableTx(block: GetBlock): Transaction {
        let txs = block.transactions as Transaction[]
        return assertNotNull(txs.find(tx => typeof tx.signature === 'string'))
    }

    it('the account is the sender', () => {
        const tx = configurableTx(loadBlock('tempo-mainnet', 52855031))
        expect(utils.recoverTxSender(tx)).toEqual(tx.from)
    })

    it('a forged signature byte fails the transactions root', async () => {
        const block = loadBlock('tempo-mainnet', 52855031)
        const tx = configurableTx(block)
        const signature = tx.signature as string
        tx.signature = signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0')
        expect(await utils.calculateTransactionsRoot(block)).not.toEqual(block.transactionsRoot)
    })

    it('is accepted inside a keychain and as a key authorization signature', () => {
        const signature = configurableTx(loadBlock('tempo-mainnet', 52855031)).signature as string
        const keychain = {userAddress: '0xa94181949a6f79d38019f137859d7a44631fde8a', signature, version: 'v2'}
        const keyAuthorization = {
            chainId: '0x1079',
            keyType: 'secp256k1',
            keyId: '0xa94181949a6f79d38019f137859d7a44631fde8a',
            signature
        }
        expect(TempoSignatureObject.validate(keychain)).toBeUndefined()
        expect(TempoSignedKeyAuthorization.validate(keyAuthorization)).toBeUndefined()
    })

    it('a missing required field fails sender recovery', () => {
        const fixtures = [['tempo-mainnet', 52855031], ['tempoModerato', 45752197]] as const

        for (const [network, height] of fixtures) {
            const tx = configurableOrKeychainTx(loadBlock(network, height))
            delete tx.calls

            const chain = new ChainUtils(getChainId(network))
            expect(() => chain.recoverTxSender(tx)).toThrow('tx.calls is missing for 0x76 tx')
        }
    })

    // No live transaction grants a configurable account key yet. The reference is
    // the node encoding with the key type byte set to 3, the Tempo enum value.
    it('encodes the configurable account key type as 3', () => {
        const block = loadBlock('tempoModerato', 45752197)
        const tx = assertNotNull((block.transactions as Transaction[]).find(tx => tx.keyAuthorization != null))
        const keyAuthorization = assertNotNull(tx.keyAuthorization)
        expect(transactionHash(tx)).toEqual(tx.hash)

        // RLP: chainId 0xa5bf, the key type, the 20-byte keyId
        const fields = (keyType: string) => `82a5bf${keyType}94${keyAuthorization.keyId.slice(2)}`
        const secp256k1 = encodeTransaction(tx).toString('hex')
        expect(secp256k1).toContain(fields('80'))

        keyAuthorization.keyType = 'configurableAccount'
        expect(encodeTransaction(tx).toString('hex')).toEqual(secp256k1.replace(fields('80'), fields('03')))
    })
})
