import type {Block} from '@subsquid/hyperliquid-replica-cmds-data'
import type {RpcClient} from '@subsquid/rpc-client'
import {afterEach, describe, expect, it} from 'vitest'
import {HyperliquidGatewayDataSource} from './data-source'
import {HyperliquidGateway} from './gateway'


/**
 * A replica notification `result`; `round` steps by 2 so a skipped block breaks the chain
 */
function replica(height: number, parentRound = height * 2 - 2): any {
    return {
        abci_block: {
            time: new Date(1_800_000_000_000 + height).toISOString(),
            round: height * 2,
            parent_round: parentRound,
            proposer: '0x01',
            signed_action_bundles: [],
            hardfork: {version: 1, round: 1}
        },
        resps: {Full: []},
        height
    }
}


interface Sub {
    from: number
    send(msg: any): void
    closed: boolean
}


/**
 * `behave(sub)` drives each subscription; messages are delivered asynchronously, as over a socket
 */
function fakeClient(behave: (sub: Sub, attempt: number) => void, head = 0) {
    let subs: Sub[] = []
    let client = {
        subscribe(req: any) {
            let sub: Sub = {
                from: req.params[0],
                closed: false,
                send: msg => setTimeout(() => {
                    if (!sub.closed) req.onMessage(msg)
                }, 0)
            }
            subs.push(sub)
            behave(sub, subs.length)
            return {
                get isOpen() { return !sub.closed },
                get isClosed() { return sub.closed },
                close() { sub.closed = true },
                reset() {}
            }
        },
        async call(method: string) {
            expect(method).toBe('gateway_getBlockFills')
            return {block_number: head, block_time: 't', local_time: 't', events: []}
        }
    }
    return {client: client as unknown as RpcClient, subs}
}


let streams: AsyncIterator<any>[] = []
afterEach(async () => {
    await Promise.all(streams.map(s => s.return?.()))
    streams = []
})


async function take(source: HyperliquidGatewayDataSource, from: number, count: number, to?: number): Promise<Block[]> {
    let it = source.getStream({from, to})[Symbol.asyncIterator]()
    streams.push(it)
    let out: Block[] = []
    while (out.length < count) {
        let res = await it.next()
        if (res.done) break
        out.push(...res.value.blocks)
    }
    return out
}


function source(client: RpcClient) {
    return new HyperliquidGatewayDataSource(new HyperliquidGateway(client, 1000, 1000))
}


describe('replica data source', () => {
    it('reports the head from the fills head', async () => {
        let {client} = fakeClient(() => {}, 777)
        expect(await source(client).getHead()).toEqual({number: 777, hash: '0x' + '0'.repeat(64)})
    })

    it('subscribes from the requested block and numbers blocks by height', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let h = sub.from; h < sub.from + 5; h++) sub.send(replica(h))
        })
        let blocks = await take(source(client), 10, 5)
        expect(subs[0].from).toBe(10)
        expect(blocks.map(b => b.height)).toEqual([10, 11, 12, 13, 14])
        expect(blocks[0].block.abci_block.round).toBe(20)
    })

    it('stops at the requested end', async () => {
        let {client} = fakeClient(sub => {
            for (let h = sub.from; h < sub.from + 10; h++) sub.send(replica(h))
        })
        let blocks = await take(source(client), 10, 100, 12)
        expect(blocks.map(b => b.height)).toEqual([10, 11, 12])
    })

    it('fails when parent_round does not follow the previous round', async () => {
        let {client} = fakeClient(sub => {
            sub.send(replica(10))
            sub.send(replica(11, 7))
        })
        await expect(take(source(client), 10, 2)).rejects.toThrow()
    })

    it('fails on an invalid notification before the first block', async () => {
        let {client} = fakeClient(sub => sub.send({abci_block: {}, height: 10}))
        await expect(take(source(client), 10, 1)).rejects.toThrow('invalid block notification')
    })
})
