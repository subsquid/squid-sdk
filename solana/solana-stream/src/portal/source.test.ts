import {describe, it} from 'vitest'
import assert from 'assert'
import {RangeRequestList} from '@subsquid/util-internal-range'
import {DataRequest} from '../data/request'
import {PortalSolanaDataSource} from './source'

/** A PortalClient stub that records the `[fromBlock, toBlock]` of every query it is asked to stream. */
function recordingClient(queries: {fromBlock: number; toBlock?: number}[]) {
    return {
        async *getStream(query: {fromBlock: number; toBlock?: number}) {
            queries.push({fromBlock: query.fromBlock, toBlock: query.toBlock})
            // Stream nothing — we only care about the range the source asks for.
        },
    } as any
}

describe('PortalSolanaDataSource stream bounding', () => {
    const requests: RangeRequestList<DataRequest> = [{range: {from: 0, to: 1000}, request: {}}]

    async function collectQueries(opts: {from: number; to?: number}, finalized: boolean) {
        let queries: {fromBlock: number; toBlock?: number}[] = []
        let src = new PortalSolanaDataSource(recordingClient(queries), {}, requests)
        let stream = finalized ? src.getFinalizedStream(opts) : src.getStream(opts)
        for await (let _ of stream) {
            // drain
        }
        return queries
    }

    for (let finalized of [true, false]) {
        let method = finalized ? 'getFinalizedStream' : 'getStream'

        it(`${method} honours StreamRequest.to — bounds the streamed range to the caller window`, async () => {
            let queries = await collectQueries({from: 100, to: 200}, finalized)
            // The data range request must terminate at `to`, not run to the configured range end (1000).
            assert.deepStrictEqual(queries[0], {fromBlock: 100, toBlock: 200})
        })

        it(`${method} without \`to\` streams to the configured range end`, async () => {
            let queries = await collectQueries({from: 100}, finalized)
            assert.deepStrictEqual(queries[0], {fromBlock: 100, toBlock: 1000})
        })
    }

    it('drops requests that lie entirely beyond `to`', async () => {
        let queries: {fromBlock: number; toBlock?: number}[] = []
        let src = new PortalSolanaDataSource(recordingClient(queries), {}, [
            {range: {from: 0, to: 150}, request: {}},
            {range: {from: 300, to: 400}, request: {}},
        ])
        for await (let _ of src.getFinalizedStream({from: 100, to: 200})) {
            // drain
        }
        assert.deepStrictEqual(queries[0], {fromBlock: 100, toBlock: 150})
        // The request starting at 300 is outside the caller window and must never be queried.
        assert(queries.every((q) => q.fromBlock < 300), JSON.stringify(queries))
    })
})
