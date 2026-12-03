import type {Block} from '@subsquid/hyperliquid-fills-data'
import type {RpcClient} from '@subsquid/rpc-client'
import {afterEach, describe, expect, it} from 'vitest'
import {HyperliquidGatewayDataSource} from './data-source'
import {createGatewayStream} from './setup'


function block(n: number): Block {
    let time = new Date(Date.now() - 1000).toISOString()
    return {block_number: n, block_time: time, local_time: time, events: []}
}


interface Sub {
    from?: number
    send(msg: any): void
    closed: boolean
}


/**
 * `behave(sub)` drives each subscription; messages are delivered asynchronously, as over a socket
 */
function fakeClient(behave: (sub: Sub, attempt: number) => void) {
    let subs: Sub[] = []
    let client = {
        subscribe(req: any) {
            expect(req.method).toBe('gateway_blockFillsSubscribe')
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
        }
    }
    return {client: client as unknown as RpcClient, subs}
}


let streams: AsyncIterator<any>[] = []
afterEach(async () => {
    await Promise.all(streams.map(s => s.return?.()))
    streams = []
})


async function take(source: HyperliquidGatewayDataSource, from: number, count: number, to?: number): Promise<number[]> {
    let it = source.getStream({from, to})[Symbol.asyncIterator]()
    streams.push(it)
    let out: number[] = []
    while (out.length < count) {
        let res = await it.next()
        if (res.done) break
        out.push(...res.value.blocks.map((b: Block) => b.block_number))
    }
    return out
}


function source(client: RpcClient) {
    return new HyperliquidGatewayDataSource(createGatewayStream(client, {gatewaySubscriptionTimeout: 1000}))
}


describe('HyperliquidGatewayDataSource', () => {
    it('takes the head from the first block of a subscription without a start', async () => {
        let {client, subs} = fakeClient(sub => sub.send(block(777)))
        expect(await source(client).getHead()).toEqual({number: 777, hash: '0x' + '0'.repeat(64)})
        expect(subs[0].from).toBeUndefined()
        expect(subs[0].closed).toBe(true)
    })

    it('passes a contiguous stream through', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 4; n++) sub.send(block(n))
        })
        expect(await take(source(client), 10, 4)).toEqual([10, 11, 12, 13])
        expect(subs[0].from).toBe(10)
    })

    it('stops at the requested end', async () => {
        let {client} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 10; n++) sub.send(block(n))
        })
        expect(await take(source(client), 10, 100, 12)).toEqual([10, 11, 12])
    })

    it('ignores a gap past the requested end', async () => {
        let {client} = fakeClient(sub => {
            for (let n of [10, 11, 14]) sub.send(block(n))
        })
        expect(await take(source(client), 10, 100, 11)).toEqual([10, 11])
    })

    it('reopens the subscription at a gap instead of filling it in', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            sub.send(block(sub.from!))
            if (attempt === 1) sub.send(block(sub.from! + 3))
            for (let n = sub.from! + 1; n < sub.from! + 4; n++) sub.send(block(n))
        })
        expect(await take(source(client), 10, 4)).toEqual([10, 11, 12, 13])
        expect(subs.map(s => s.from)).toEqual([10, 11])
    })

    it('ignores a gap past the requested end', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10, 11, 14]]))
        expect(await collect(source, 10, 11)).toEqual([10, 11])
    })

    it('fails when the stream skips past the requested end', async () => {
        let source = new HyperliquidGatewayDataSource(gateway([[10], [13]]))
        await expect(collect(source, 10, 11)).rejects.toThrow('missing blocks 11..12')
    })

    it('fails when the stream starts past the requested block', async () => {
        let {client} = fakeClient(sub => sub.send(block(sub.from! + 2)))
        await expect(take(source(client), 10, 1)).rejects.toThrow('gateway skipped blocks 10..11')
    })

    it('serves a repeated block once', async () => {
        let {client} = fakeClient(sub => {
            for (let n of [10, 11, 11, 12]) sub.send(block(n))
        })
        expect(await take(source(client), 10, 3)).toEqual([10, 11, 12])
    })
})
