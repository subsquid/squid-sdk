import {Block} from '@subsquid/hyperliquid-replica-cmds-data'
import type {GatewayStream} from '@subsquid/hyperliquid-gateway-client'
import type {RpcClient} from '@subsquid/rpc-client'
import {last} from '@subsquid/util-internal'
import {BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-service'
import {assertValidity, NAT, object} from '@subsquid/util-internal-validation'


const LatestBlockNumber = object({
    block_number: NAT,
})


/**
 * The gateway stream numbers blocks by their `height`, delivers each once and in order and
 * fails on a gap; this also checks that each block's `parent_round` is the previous `round`.
 */
export class HyperliquidGatewayDataSource implements DataSource<Block> {
    constructor(private client: RpcClient, private gateway: GatewayStream<Block>) {}

    async getHead(): Promise<BlockRef> {
        let block = await this.client.call('gateway_getBlockFills', [])
        assertValidity(LatestBlockNumber, block)
        return getBlockRef(block.block_number)
    }

    getFinalizedHead(): Promise<BlockRef> {
        return this.getHead()
    }

    getFinalizedStream(req: StreamRequest): BlockStream<Block> {
        return this.getStream(req)
    }

    async *getStream(req: StreamRequest): BlockStream<Block> {
        let prev: Block | undefined
        for await (let batch of this.gateway.stream(req.from, req.to)) {
            let blocks = batch.map(b => b.value)
            for (let block of blocks) {
                if (prev != null && block.block.abci_block.parent_round !== prev.block.abci_block.round) {
                    throw new Error(
                        `block ${block.height}: parent_round ${block.block.abci_block.parent_round} ` +
                        `does not follow round ${prev.block.abci_block.round} of block ${prev.height}`
                    )
                }
                prev = block
            }
            yield {blocks, finalizedHead: getBlockRef(last(blocks).height)}
        }
    }
}


function getBlockRef(height: number): BlockRef {
    return {
        number: height,
        hash: '0x0000000000000000000000000000000000000000000000000000000000000000'
    }
}
