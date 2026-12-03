import {Block} from '@subsquid/hyperliquid-fills-data'
import {last} from '@subsquid/util-internal'
import {BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-service'
import {HyperliquidGateway, IngestBatch} from './gateway'


export class HyperliquidGatewayDataSource implements DataSource<Block> {
    constructor(private gateway: HyperliquidGateway) {}

    async getHead(): Promise<BlockRef> {
        for await (let batch of this.gateway.getStream()) {
            let lastBlock = last(batch.blocks)
            return getBlockRef(lastBlock)
        }
        throw new Error('failed to get head of the chain')
    }

    getFinalizedHead(): Promise<BlockRef> {
        return this.getHead()
    }

    getFinalizedStream(req: StreamRequest): BlockStream<Block> {
        return this.getStream(req)
    }

    async *getStream(req: StreamRequest): BlockStream<Block> {
        let stream = ensureContinuity(this.gateway.getStream(req.from), req.from, req.to || undefined)
        for await (let batch of stream) {
            let lastBlock = last(batch.blocks)
            batch.finalizedHead = getBlockRef(lastBlock)
            yield batch
        }
    }
}


function getBlockRef(block: Block): BlockRef {
    return {
        number: block.block_number,
        hash: '0x0000000000000000000000000000000000000000000000000000000000000000'
    }
}


/**
 * Blocks `from..to`. Fails on a gap: a block the stream skipped is not known to be empty, so it
 * is never made up. What comes after `to` is not looked at. The data service restarts a failed
 * stream from its head.
 */
async function* ensureContinuity(stream: AsyncIterable<IngestBatch>, from: number, to?: number): BlockStream<Block> {
    let expected = from
    for await (let batch of stream) {
        let blocks: Block[] = []
        let end = false
        for (let block of batch.blocks) {
            let n = block.block_number
            if (to != null && n > to && expected > to) {
                end = true
                break
            }
            if (n < expected) {
                throw new Error(`gateway sent block ${n} after ${expected - 1}`)
            }
            if (n > expected) {
                throw new Error(`gateway stream is missing blocks ${expected}..${n - 1}`)
            }
            blocks.push(block)
            expected += 1
        }
        if (blocks.length > 0) {
            batch.blocks = blocks
            yield batch
        }
        if (end || to != null && expected > to) return
    }
}
