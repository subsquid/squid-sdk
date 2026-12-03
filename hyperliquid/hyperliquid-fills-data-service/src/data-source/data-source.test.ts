import type {Block} from '@subsquid/hyperliquid-fills-data'
import {describe, expect, it} from 'vitest'
import {HyperliquidGatewayDataSource} from './data-source'
import type {HyperliquidGateway, IngestBatch} from './gateway'


function block(n: number): Block {
    let time = new Date(1_800_000_000_000 + n).toISOString()
    return {block_number: n, block_time: time, local_time: time, events: []}
}


function gateway(batches: number[][]): HyperliquidGateway {
    return {
        async *getStream(): AsyncIterable<IngestBatch> {
            for (let b of batches) yield {blocks: b.map(block)}
        }
    } as unknown as HyperliquidGateway
}


async function collect(source: HyperliquidGatewayDataSource, from: number, to?: number): Promise<number[]> {
    let out: number[] = []
    for await (let batch of source.getStream({from, to})) {
        out.push(...batch.blocks.map((b: Block) => b.block_number))
    }
    return out
}


describe('HyperliquidGatewayDataSource', () => {
    it('passes a contiguous stream through', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11], [12, 13]]))
        expect(await collect(source, 10)).toEqual([10, 11, 12, 13])
    })

    it('stops at the requested end', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11], [12, 13, 14]]))
        expect(await collect(source, 10, 12)).toEqual([10, 11, 12])
    })

    it('fails on a gap instead of filling it in', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11], [14]]))
        await expect(collect(source, 10)).rejects.toThrow('missing blocks 12..13')
    })

    it('ignores a gap past the requested end', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11, 14]]))
        expect(await collect(source, 10, 11)).toEqual([10, 11])
    })

    it('ignores what follows the requested end, repeated blocks included', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11, 11, 9]]))
        expect(await collect(source, 10, 11)).toEqual([10, 11])
    })

    it('fails when the stream skips past the requested end', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10], [13]]))
        await expect(collect(source, 10, 11)).rejects.toThrow('missing blocks 11..12')
    })

    it('fails when the stream starts past the requested block', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[12]]))
        await expect(collect(source, 10)).rejects.toThrow('missing blocks 10..11')
    })

    it('fails on a block repeated or out of order', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11], [11]]))
        await expect(collect(source, 10)).rejects.toThrow('block 11 after 11')
    })
})
