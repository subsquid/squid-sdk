import assert from 'assert'
import {last} from '@subsquid/util-internal'
import {describe, it} from 'vitest'
import {DataRequest} from '../interfaces/data-request'
import {Block} from '../mapping/entities'
import {ADDR_A, ADDR_B, blockHash, Chain, chainRpc, range, TOPIC_X, TOPIC_Y} from './chain.fixture'
import {EvmRpcDataSource} from './client'
import {qty2Int} from './util'


// Logs of contract A at 3 and 17, of contract B at 5 and 17
const CHAIN = new Chain(25, {
    3: [{address: ADDR_A, topics: [TOPIC_X]}],
    5: [{address: ADDR_B, topics: [TOPIC_X]}],
    17: [
        {address: ADDR_B, topics: [TOPIC_Y]},
        {address: ADDR_A, topics: [TOPIC_Y]}
    ]
})


async function collect(ds: EvmRpcDataSource, request: DataRequest, from = 1, to = 25): Promise<Block[][]> {
    let batches: Block[][] = []
    for await (let batch of ds.getFinalizedBlocks([{range: {from, to}, request}], true)) {
        batches.push(batch.blocks)
    }
    return batches
}


function logRanges(calls: {method: string, params: any[]}[]) {
    return calls
        .filter(c => c.method == 'eth_getLogs')
        .map(c => [qty2Int(c.params[0].fromBlock), qty2Int(c.params[0].toBlock)])
        .sort((a, b) => a[0] - b[0])
}


describe('getFinalizedBlocks, default ingestion', () => {
    it('fetches every block, and all logs with eth_getLogs per 10 blocks, filtering them locally', async () => {
        let {client, calls} = chainRpc(CHAIN)
        let ds = new EvmRpcDataSource({rpc: client, finalityConfirmation: 0})

        let batches = await collect(ds, {logs: [{address: [ADDR_A]}]})

        // one batch per split of at most 10 blocks, every block delivered
        assert.deepStrictEqual(batches.map(b => b.length), [8, 9, 8])
        let blocks = batches.flat()
        assert.deepStrictEqual(blocks.map(b => b.header.height), range(1, 25))

        // each block is fetched separately
        let blockCalls = calls.filter(c => c.method == 'eth_getBlockByNumber')
        assert.deepStrictEqual(blockCalls.map(c => qty2Int(c.params[0])).sort((a, b) => a - b), range(1, 25))

        // eth_getLogs gets the block range and nothing else
        let getLogs = calls.filter(c => c.method == 'eth_getLogs')
        for (let c of getLogs) {
            assert.deepStrictEqual(Object.keys(c.params[0]).sort(), ['fromBlock', 'toBlock'])
        }
        assert.deepStrictEqual(logRanges(calls), [[1, 8], [9, 17], [18, 25]])

        // only logs of contract A are delivered
        let logs = blocks.flatMap(b => b.logs.map(l => [b.header.height, l.address]))
        assert.deepStrictEqual(logs, [[3, ADDR_A], [17, ADDR_A]])
    })

    it('rejects a block whose logs bloom is not empty, but has no logs', async () => {
        let {client} = chainRpc(CHAIN, {
            eth_getLogs: () => ({result: []})
        })
        let ds = new EvmRpcDataSource({rpc: client, finalityConfirmation: 0})
        await assert.rejects(
            collect(ds, {logs: [{address: [ADDR_A]}]}, 1, 5),
            /logs bloom is not empty/
        )
    })
})


describe('getFinalizedBlocks, filterLogsOnNode', () => {
    function filteredSource(chain = CHAIN, overrides = {}, blockRange = 100) {
        let {client, calls} = chainRpc(chain, overrides)
        let ds = new EvmRpcDataSource({rpc: client, finalityConfirmation: 0, filterLogsOnNode: {blockRange}})
        return {ds, calls}
    }

    function fetchedBlocks(calls: {method: string, params: any[]}[]): number[] {
        return calls
            .filter(c => c.method == 'eth_getBlockByNumber')
            .map(c => qty2Int(c.params[0]))
            .sort((a, b) => a - b)
    }

    it('asks eth_getLogs for matching logs only and fetches only blocks that have them, plus the last one', async () => {
        let {ds, calls} = filteredSource()

        let batches = await collect(ds, {logs: [{address: [ADDR_A], topic0: [TOPIC_X, TOPIC_Y]}]})

        let getLogs = calls.filter(c => c.method == 'eth_getLogs')
        assert.deepStrictEqual(getLogs.map(c => c.params[0]), [{
            fromBlock: '0x1',
            toBlock: '0x19',
            address: [ADDR_A],
            topics: [[TOPIC_X, TOPIC_Y]]
        }])
        assert.deepStrictEqual(fetchedBlocks(calls), [3, 17, 25])

        assert.strictEqual(batches.length, 1)
        let blocks = batches[0]
        assert.deepStrictEqual(blocks.map(b => b.header.height), [3, 17, 25])
        assert.deepStrictEqual(blocks.map(b => b.header.hash), [blockHash(3), blockHash(17), blockHash(25)])
        assert.deepStrictEqual(blocks.map(b => b.logs.map(l => [l.logIndex, l.address])), [
            [[0, ADDR_A]],
            [[1, ADDR_A]],
            []
        ])
    })

    it('delivers the same logs as the default ingestion', async () => {
        let request: DataRequest = {
            fields: {log: {topics: true, data: true, transactionHash: true}},
            logs: [{address: [ADDR_A]}, {topic0: [TOPIC_Y]}]
        }
        let plain = (await collect(new EvmRpcDataSource({rpc: chainRpc(CHAIN).client, finalityConfirmation: 0}), request)).flat()
        let filtered = (await collect(filteredSource().ds, request)).flat()

        let logsOf = (blocks: Block[]) => blocks.flatMap(b => b.logs.map(l => ({...l, block: undefined, transaction: undefined})))
        assert.deepStrictEqual(logsOf(filtered), logsOf(plain))
        assert.deepStrictEqual(
            logsOf(filtered).map(l => [l.block, l.logIndex, l.address]),
            [[undefined, 0, ADDR_A], [undefined, 0, ADDR_B], [undefined, 1, ADDR_A]]
        )
        // the last block is in both
        assert.deepStrictEqual(last(filtered).header, last(plain).header)
    })

    it('makes one eth_getLogs call per distinct filter', async () => {
        let {ds, calls} = filteredSource()
        await collect(ds, {logs: [
            {address: [ADDR_A]},
            {address: [ADDR_A], transaction: true},
            {topic0: [TOPIC_Y]}
        ]})
        let filters = calls.filter(c => c.method == 'eth_getLogs').map(c => {
            let {fromBlock, toBlock, ...filter} = c.params[0]
            return filter
        })
        assert.deepStrictEqual(filters, [{address: [ADDR_A]}, {topics: [[TOPIC_Y]]}])
        assert.deepStrictEqual(fetchedBlocks(calls), [3, 17, 25])
    })

    it('skips eth_getLogs for requests that cannot match', async () => {
        let {ds, calls} = filteredSource()
        let batches = await collect(ds, {logs: [{address: [ADDR_A], topic0: []}]})
        assert.deepStrictEqual(calls.filter(c => c.method == 'eth_getLogs'), [])
        assert.deepStrictEqual(batches.flat().map(b => b.header.height), [25])
    })

    it('splits the range by blockRange', async () => {
        let {ds, calls} = filteredSource(CHAIN, {}, 10)
        let batches = await collect(ds, {logs: [{address: [ADDR_A]}]})
        assert.deepStrictEqual(logRanges(calls), [[1, 8], [9, 17], [18, 25]])
        assert.deepStrictEqual(batches.map(b => b.map(block => block.header.height)), [[3, 8], [17], [25]])
    })

    it('splits ranges the provider rejects as too wide', async () => {
        let served: number[][] = []
        let {ds} = filteredSource(CHAIN, {
            eth_getLogs: (params: any[]) => {
                let from = qty2Int(params[0].fromBlock)
                let to = qty2Int(params[0].toBlock)
                if (to - from + 1 > 8) return {error: {code: -32000, message: 'exceed maximum block range: 8'}}
                served.push([from, to])
                return {result: CHAIN.getLogs(params[0])}
            }
        })
        let batches = await collect(ds, {logs: [{address: [ADDR_A]}]})
        assert.deepStrictEqual(batches.flat().map(b => b.header.height), [3, 17, 25])
        assert.deepStrictEqual(served.sort((a, b) => a[0] - b[0]), [[1, 7], [8, 13], [14, 19], [20, 25]])
    })

    it('fetches transactions of matching logs', async () => {
        let {ds, calls} = filteredSource()
        let blocks = (await collect(ds, {
            fields: {transaction: {from: true, to: true}},
            logs: [{address: [ADDR_A], transaction: true}]
        })).flat()
        assert.ok(calls.filter(c => c.method == 'eth_getBlockByNumber').every(c => c.params[1] === true))
        assert.deepStrictEqual(blocks.map(b => b.transactions.map(tx => [tx.transactionIndex, tx.from])), [
            [[0, ADDR_B]],
            [[1, ADDR_B]],
            []
        ])
        assert.strictEqual(blocks[0].logs[0].transaction, blocks[0].transactions[0])
    })

    it('fetches all logs of blocks with matching logs for the transactionLogs relation', async () => {
        let chain = new Chain(25, {
            7: [
                {address: ADDR_B, topics: [TOPIC_X], tx: 0},
                {address: ADDR_A, topics: [TOPIC_X], tx: 0},
                {address: ADDR_B, topics: [TOPIC_Y], tx: 1}
            ]
        })
        let {ds, calls} = filteredSource(chain)
        let blocks = (await collect(ds, {logs: [{address: [ADDR_A], transactionLogs: true}]})).flat()

        let getLogs = calls.filter(c => c.method == 'eth_getLogs').map(c => c.params[0])
        assert.deepStrictEqual(getLogs, [
            {fromBlock: '0x1', toBlock: '0x19', address: [ADDR_A]},
            {fromBlock: '0x7', toBlock: '0x7'}
        ])
        assert.deepStrictEqual(blocks.map(b => b.header.height), [7, 25])
        // the sibling in the same transaction, not the log of the other one
        assert.deepStrictEqual(blocks[0].logs.map(l => [l.logIndex, l.address]), [[0, ADDR_B], [1, ADDR_A]])
    })

    it('retries when the logs fetched for the transactionLogs relation belong to another block', async () => {
        let chain = new Chain(25, {
            7: [
                {address: ADDR_B, topics: [TOPIC_X], tx: 0},
                {address: ADDR_A, topics: [TOPIC_X], tx: 0}
            ]
        })
        let refetches = 0
        let {ds} = filteredSource(chain, {
            eth_getLogs: (params: any[]) => {
                let logs = chain.getLogs(params[0]) as any[]
                if (params[0].address == null && refetches++ == 0) {
                    logs = logs.map(log => ({...log, blockHash: '0x' + 'ff'.repeat(32)}))
                }
                return {result: logs}
            }
        })
        let blocks = (await collect(ds, {logs: [{address: [ADDR_A], transactionLogs: true}]})).flat()
        assert.strictEqual(refetches, 2)
        assert.deepStrictEqual(blocks.map(b => b.header.height), [7, 25])
        assert.deepStrictEqual(blocks[0].logs.map(l => [l.logIndex, l.address]), [[0, ADDR_B], [1, ADDR_A]])
    })

    it('fetches receipts of blocks with matching logs only', async () => {
        let {ds, calls} = filteredSource()
        let blocks = (await collect(ds, {
            fields: {transaction: {hash: true, gasUsed: true}},
            logs: [{address: [ADDR_A], transaction: true}]
        })).flat()
        let receiptCalls = calls.filter(c => c.method == 'eth_getBlockReceipts' && c.params[0] != 'latest')
        assert.deepStrictEqual(receiptCalls.map(c => qty2Int(c.params[0])), [3, 17])
        assert.deepStrictEqual(blocks.map(b => b.logs.map(l => l.address)), [[ADDR_A], [ADDR_A], []])
        assert.deepStrictEqual(blocks.map(b => b.transactions.map(tx => tx.gasUsed)), [[21000n], [21000n], []])
    })

    it('fails after retries when eth_getLogs returns logs of another block', async () => {
        let getLogsCalls = 0
        let {ds} = filteredSource(CHAIN, {
            eth_getLogs: (params: any[]) => {
                getLogsCalls++
                let logs = CHAIN.getLogs(params[0]) as any[]
                return {result: logs.map(log => ({...log, blockHash: '0x' + 'ff'.repeat(32)}))}
            }
        })
        await assert.rejects(collect(ds, {logs: [{address: [ADDR_A]}]}), /logs of another block/)
        assert.strictEqual(getLogsCalls, 10)
    })

    it('ingests requests that are not logs-only as usual', async () => {
        let {ds, calls} = filteredSource()
        let batches = await collect(ds, {
            logs: [{address: [ADDR_A]}],
            transactions: [{to: [ADDR_A]}]
        })
        assert.deepStrictEqual(batches.map(b => b.length), [8, 9, 8])
        assert.deepStrictEqual(fetchedBlocks(calls), range(1, 25))
        for (let c of calls.filter(c => c.method == 'eth_getLogs')) {
            assert.deepStrictEqual(Object.keys(c.params[0]).sort(), ['fromBlock', 'toBlock'])
        }
    })

    it('ingests ranges with includeAllBlocks as usual, in 10-block pieces, next to filtered ones', async () => {
        let {ds, calls} = filteredSource()
        let batches: Block[][] = []
        for await (let batch of ds.getFinalizedBlocks([
            {range: {from: 1, to: 12}, request: {logs: [{address: [ADDR_A]}]}},
            {range: {from: 13, to: 25}, request: {logs: [{address: [ADDR_A]}], includeAllBlocks: true}}
        ], true)) {
            batches.push(batch.blocks)
        }
        // unfiltered ranges keep batches of at most 10 blocks
        assert.deepStrictEqual(batches.map(b => b.map(block => block.header.height)), [
            [3, 12],
            range(13, 19),
            range(20, 25)
        ])
        assert.deepStrictEqual(logRanges(calls), [[1, 12], [13, 19], [20, 25]])
        assert.deepStrictEqual(fetchedBlocks(calls), [3, 12, ...range(13, 25)])
    })

    it('stops on head without skipping blocks between runs of ranges', async () => {
        // the head is at 9 for the first run and moves to 12 before the second one
        let heads = [9]
        let {ds} = filteredSource(CHAIN, {
            eth_blockNumber: () => ({result: '0x' + (heads.shift() ?? 12).toString(16)})
        })
        let heights: number[] = []
        for await (let batch of ds.getFinalizedBlocks([
            {range: {from: 1, to: 10}, request: {logs: [{address: [ADDR_A]}]}},
            {range: {from: 11, to: 25}, request: {logs: [{address: [ADDR_A]}], includeAllBlocks: true}}
        ], true)) {
            heights.push(...batch.blocks.map(b => b.header.height))
        }
        assert.deepStrictEqual(heights, [3, 9])
    })

    it('rejects a blockRange that is not a positive integer', () => {
        let {client} = chainRpc(CHAIN)
        assert.throws(() => new EvmRpcDataSource({rpc: client, finalityConfirmation: 0, filterLogsOnNode: {blockRange: 0}}))
    })
})
