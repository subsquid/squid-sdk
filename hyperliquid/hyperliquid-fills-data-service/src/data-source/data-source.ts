import {Block} from '@subsquid/hyperliquid-fills-data'
import type {GatewayStream} from '@subsquid/hyperliquid-gateway-client'
import {last} from '@subsquid/util-internal'
import {BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-service'


/**
 * The gateway stream delivers each block once and in order and fails on a gap, so a block it
 * lacks is never made up.
 */
export class HyperliquidGatewayDataSource implements DataSource<Block> {
    constructor(private gateway: GatewayStream<Block>) {}

    async getHead(): Promise<BlockRef> {
        for await (let batch of this.gateway.stream()) {
            return getBlockRef(last(batch).value)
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
        for await (let batch of this.gateway.stream(req.from, req.to)) {
            let blocks = batch.map(b => b.value)
            yield {blocks, finalizedHead: getBlockRef(last(blocks))}
        }
    }
}


function getBlockRef(block: Block): BlockRef {
    return {
        number: block.block_number,
        hash: '0x0000000000000000000000000000000000000000000000000000000000000000'
    }
}
