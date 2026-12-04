import type {RpcClient} from '@subsquid/rpc-client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {GatewayBlock, GatewayStream, GatewayStreamOptions, ResubscribeReason} from './stream'


interface Block {
    n: number
    time?: number
}


interface Sub {
    /**
     * `undefined` when subscribed without a start block
     */
    from?: number
    closed: boolean
    /**
     * Delivers a notification on a later tick, unless the subscription is closed by then
     */
    send(result: unknown): void
    /**
     * Delivers it now
     */
    sendNow(result: unknown): void
    error(err: Error): void
}


/**
 * Fake `RpcClient`: `behave` drives each new subscription
 */
function fakeClient(behave: (sub: Sub, attempt: number) => void = () => {}) {
    let subs: Sub[] = []
    let client = {
        subscribe(req: any) {
            expect(req.method).toBe('test_subscribe')
            expect(req.notification).toBe('test_notification')
            expect(req.unsubscribe).toBe('test_unsubscribe')
            let sub: Sub = {
                from: req.params[0],
                closed: false,
                send: result => setTimeout(() => {
                    if (sub.closed) return
                    if (req.raw) {
                        req.onMessage(result, result == null ? undefined : JSON.stringify(result))
                    } else {
                        req.onMessage(result)
                    }
                }, 0),
                sendNow: result => req.onMessage(result),
                error: err => setTimeout(() => {
                    if (!sub.closed) req.onError(err)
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


function gateway(client: RpcClient, options: Partial<GatewayStreamOptions<Block>> = {}) {
    let resubscribes: ResubscribeReason[] = []
    let stream = new GatewayStream<Block>({
        client,
        subscribe: 'test_subscribe',
        notification: 'test_notification',
        unsubscribe: 'test_unsubscribe',
        parse: result => {
            let b = result as Block
            if (b.n === undefined) throw new Error('no n')
            return b
        },
        blockNumber: b => b.n,
        retryDelay: 1,
        onResubscribe: reason => resubscribes.push(reason),
        ...options
    })
    return {stream, resubscribes}
}


async function collect(it: AsyncIterable<GatewayBlock<Block>[]>, limit = Infinity): Promise<number[]> {
    let out: number[] = []
    for await (let batch of it) {
        out.push(...batch.map(b => b.number))
        if (out.length >= limit) break
    }
    return out
}


function range(from: number, to: number): number[] {
    return Array.from({length: to - from + 1}, (_, i) => from + i)
}


describe('GatewayStream', () => {
    it('returns a bounded range in order and closes the subscription at its end', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 100; n++) sub.send({n})
        })
        let blocks: GatewayBlock<Block>[] = []
        for await (let batch of gateway(client).stream.stream(10, 19)) blocks.push(...batch)
        expect(blocks.map(b => b.number)).toEqual(range(10, 19))
        expect(blocks[0].value).toEqual({n: 10})
        expect(subs.map(s => s.from)).toEqual([10])
        expect(subs[0].closed).toBe(true)
    })

    it('returns nothing for an empty range', async () => {
        let {client, subs} = fakeClient()
        expect(await collect(gateway(client).stream.stream(10, 9))).toEqual([])
        expect(subs).toEqual([])
    })

    it('follows the head from wherever the gateway starts', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = 500; n < 510; n++) sub.send({n})
        })
        expect(await collect(gateway(client).stream.stream(), 5)).toEqual(range(500, 504))
        expect(subs[0].from).toBeUndefined()
        expect(subs[0].closed).toBe(true)
    })

    it('returns nothing when the head is already past the end', async () => {
        let {client, subs} = fakeClient(sub => sub.send({n: 500}))
        expect(await collect(gateway(client).stream.stream(undefined, 100))).toEqual([])
        expect(subs[0].closed).toBe(true)
    })

    it('reopens a failed subscription after the last block and skips the replay', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            if (attempt === 1) {
                for (let n = sub.from!; n < sub.from! + 5; n++) sub.send({n})
                sub.error(new Error('connection lost'))
            } else {
                // a reopened stream may start earlier than asked
                for (let n = sub.from! - 2; n < sub.from! + 10; n++) sub.send({n})
            }
        })
        let g = gateway(client)
        expect(await collect(g.stream.stream(0, 11))).toEqual(range(0, 11))
        expect(subs.map(s => s.from)).toEqual([0, 5])
        expect(g.resubscribes).toEqual(['error'])
    })

    it('reopens a subscription that ends', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            for (let n = sub.from!; n < sub.from! + 3; n++) sub.send({n})
            if (attempt === 1) sub.send(null)
        })
        expect(await collect(gateway(client).stream.stream(0, 5))).toEqual(range(0, 5))
        expect(subs.map(s => s.from)).toEqual([0, 3])
    })

    it('reopens a subscription that goes silent', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            let count = attempt === 1 ? 3 : 10
            for (let n = sub.from!; n < sub.from! + count; n++) sub.send({n})
        })
        let g = gateway(client, {subscriptionTimeout: 50})
        expect(await collect(g.stream.stream(0, 7))).toEqual(range(0, 7))
        expect(subs.map(s => s.from)).toEqual([0, 3])
        expect(g.resubscribes).toEqual(['silence'])
    })

    it('reopens a subscription that skips a block instead of filling the gap', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            sub.send({n: sub.from!})
            sub.send({n: sub.from! + (attempt === 1 ? 2 : 1)})
            for (let n = sub.from! + 2; n < sub.from! + 5; n++) sub.send({n})
        })
        let g = gateway(client)
        expect(await collect(g.stream.stream(0, 4))).toEqual(range(0, 4))
        expect(subs.map(s => s.from)).toEqual([0, 1])
        expect(g.resubscribes).toEqual(['error'])
    })

    it('fails after maxFailures subscriptions in a row without a new block', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            if (attempt === 1) sub.send({n: 0})
            sub.send({n: sub.from! + 2})
        })
        await expect(collect(gateway(client, {maxFailures: 3}).stream.stream(0, 5)))
            .rejects.toThrow('gateway skipped blocks 1..2')
        expect(subs.map(s => s.from)).toEqual([0, 1, 1])
    })

    it('fails at once when the first subscription fails before any block', async () => {
        let {client, subs} = fakeClient(sub => sub.error(new Error('pruned')))
        await expect(collect(gateway(client).stream.stream(0, 5))).rejects.toThrow('pruned')
        expect(subs.length).toBe(1)
    })

    it.each([
        ['an invalid block', {x: 1}, 'received invalid block notification: no n'],
        ['a block number that is not an integer', {n: 1.5}, 'block number 1.5'],
    ])('fails on %s', async (_, result, message) => {
        let {client} = fakeClient(sub => sub.send(result))
        await expect(collect(gateway(client).stream.stream(0, 5))).rejects.toThrow(message)
    })

    it('loses nothing when the reader is slower than the gateway', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 500; n++) sub.send({n})
        })
        let g = gateway(client, {blockBufferSize: 10})
        let out: number[] = []
        for await (let batch of g.stream.stream(0, 299)) {
            expect(batch.length).toBeLessThanOrEqual(10)
            out.push(...batch.map(b => b.number))
            await new Promise(resolve => setTimeout(resolve, 1))
        }
        expect(out).toEqual(range(0, 299))
        expect(subs.length).toBeGreaterThan(1)
        expect(subs.every(s => s.closed)).toBe(true)
        expect(new Set(g.resubscribes)).toEqual(new Set(['overflow']))
    })

    it('stops on abort', async () => {
        let {client, subs} = fakeClient()
        let abort = new AbortController()
        setTimeout(() => abort.abort(new Error('stop')), 20)
        await expect(collect(gateway(client).stream.stream(0, 5, abort.signal))).rejects.toThrow('stop')
        expect(subs[0].closed).toBe(true)
    })

    it('closes the subscription on abort while the reader is busy', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 3; n++) sub.send({n})
        })
        let abort = new AbortController()
        let it = gateway(client).stream.stream(0, 100, abort.signal)[Symbol.asyncIterator]()
        await it.next()
        abort.abort(new Error('stop'))
        expect(subs[0].closed).toBe(true)
        await expect(it.next()).rejects.toThrow('stop')
    })

    it('does not subscribe when already aborted', async () => {
        let {client, subs} = fakeClient()
        let abort = new AbortController()
        abort.abort(new Error('stop'))
        await expect(collect(gateway(client).stream.stream(0, 5, abort.signal))).rejects.toThrow('stop')
        expect(subs).toEqual([])
    })

    it('does not reopen after a resubscribe hook aborts', async () => {
        let {client, subs} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 50; n++) sub.send({n})
        })
        let abort = new AbortController()
        let g = gateway(client, {blockBufferSize: 5, onResubscribe: () => abort.abort(new Error('stop'))})
        let got: number[] = []
        let pull = async () => {
            for await (let batch of g.stream.stream(0, 100, abort.signal)) {
                got.push(...batch.map(b => b.number))
                // a slow reader, so the buffer overflows
                await new Promise(resolve => setTimeout(resolve, 20))
            }
        }
        await expect(pull()).rejects.toThrow('stop')
        expect(subs.length).toBe(1)
        expect(got.length).toBeLessThanOrEqual(5)
    })

    it('reopens a subscription that only replays old blocks', async () => {
        let {client, subs} = fakeClient((sub, attempt) => {
            if (attempt === 1) {
                sub.send({n: 0})
                let timer = setInterval(() => sub.closed ? clearInterval(timer) : sub.sendNow({n: 0}), 10)
            } else {
                for (let n = sub.from!; n < sub.from! + 3; n++) sub.send({n})
            }
        })
        let g = gateway(client, {subscriptionTimeout: 100})
        expect(await collect(g.stream.stream(0, 2))).toEqual([0, 1, 2])
        expect(subs.map(s => s.from)).toEqual([0, 1])
        expect(g.resubscribes).toEqual(['silence'])
    })

    it('stops on abort while waiting to reopen', async () => {
        let {client} = fakeClient((sub, attempt) => {
            if (attempt === 1) {
                sub.send({n: 0})
                sub.error(new Error('connection lost'))
            }
        })
        let abort = new AbortController()
        let g = gateway(client, {retryDelay: 60_000})
        setTimeout(() => abort.abort(new Error('stop')), 20)
        await expect(collect(g.stream.stream(0, 5, abort.signal))).rejects.toThrow('stop')
    })
})


describe('GatewayStream raw text', () => {
    it('delivers the raw text of each block when asked', async () => {
        let {client} = fakeClient(sub => {
            for (let n = sub.from!; n < sub.from! + 3; n++) sub.send({n})
        })
        let blocks: GatewayBlock<Block>[] = []
        for await (let batch of gateway(client, {raw: true}).stream.stream(0, 2)) blocks.push(...batch)
        expect(blocks.map(b => b.raw)).toEqual(['{"n":0}', '{"n":1}', '{"n":2}'])
    })

    it('leaves it out otherwise', async () => {
        let {client} = fakeClient(sub => sub.send({n: 0}))
        for await (let batch of gateway(client).stream.stream(0, 0)) {
            expect('raw' in batch[0]).toBe(false)
        }
    })

    it('fails on a notification without its raw text', async () => {
        let {client} = fakeClient(sub => sub.sendNow({n: 0}))
        await expect(collect(gateway(client, {raw: true}).stream.stream(0, 0))).rejects.toThrow('without its raw text')
    })
})


describe('GatewayStream staleness watchdog', () => {
    const THRESHOLD = 60_000
    const TIMEOUT = 60_000
    // high enough that the silence timer never fires during these tests, the replay loop included
    const SILENCE = 300_000
    const RETRY = 2_000

    let subs: Sub[]
    let resubscribes: ResubscribeReason[]
    let seen: number[]
    let streamError: Error | undefined
    let consumerGate: Promise<void> | undefined

    beforeEach(async () => {
        vi.useFakeTimers()
        seen = []
        streamError = undefined
        consumerGate = undefined
        let fake = fakeClient()
        subs = fake.subs
        let g = gateway(fake.client, {
            staleness: {threshold: THRESHOLD, timeout: TIMEOUT, blockTime: b => b.time!},
            subscriptionTimeout: SILENCE,
            retryDelay: RETRY,
            blockBufferSize: 1000
        })
        let stream = g.stream
        resubscribes = g.resubscribes
        void (async () => {
            try {
                for await (let batch of stream.stream(100)) {
                    for (let b of batch) seen.push(b.number)
                    if (consumerGate) await consumerGate
                }
            } catch(err: any) {
                streamError = err
            }
        })()
        await vi.advanceTimersByTimeAsync(0)
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    async function deliver(n: number, ageMs: number): Promise<void> {
        subs[subs.length - 1].sendNow({n, time: Date.now() - ageMs})
        await vi.advanceTimersByTimeAsync(0)
    }

    it('reopens the subscription when block age stops improving', async () => {
        await deliver(100, 0)
        // notifications keep arriving, so only the age they carry gives the stall away
        for (let i = 1; i <= 5; i++) {
            await deliver(100 + i, THRESHOLD + i * 10_000)
            await vi.advanceTimersByTimeAsync(10_000)
        }
        expect(subs.length).toBe(1)
        await vi.advanceTimersByTimeAsync(TIMEOUT + RETRY)
        expect(subs.length).toBe(2)
        expect(subs[0].closed).toBe(true)
        expect(subs[1].from).toBe(106)
        expect(streamError).toBeUndefined()
    })

    it('resumes past blocks still buffered for a stalled reader', async () => {
        let release!: () => void
        consumerGate = new Promise<void>(resolve => { release = resolve })
        await deliver(100, 0)
        await deliver(101, THRESHOLD + 10_000)
        await deliver(102, THRESHOLD + 20_000)
        await vi.advanceTimersByTimeAsync(TIMEOUT + RETRY)
        expect(subs.length).toBe(1) // waits for the reader before reopening
        release()
        await vi.advanceTimersByTimeAsync(RETRY)
        expect(subs.length).toBe(2)
        expect(subs[1].from).toBe(103)
        await deliver(103, 0)
        expect(seen).toEqual([100, 101, 102, 103])
        expect(streamError).toBeUndefined()
    })

    it('does not reopen while the stream is catching up', async () => {
        let age = 400_000
        for (let i = 0; i < 12; i++) {
            await deliver(100 + i, age)
            await vi.advanceTimersByTimeAsync(10_000)
            age -= 30_000
        }
        expect(subs.length).toBe(1)
        expect(seen.length).toBe(12)
    })

    it('leaves a healthy stream alone', async () => {
        for (let i = 0; i < 20; i++) {
            await deliver(100 + i, 500)
            await vi.advanceTimersByTimeAsync(10_000)
        }
        expect(subs.length).toBe(1)
    })

    it('still reopens when notifications stop entirely', async () => {
        await deliver(100, 0)
        await vi.advanceTimersByTimeAsync(SILENCE + RETRY)
        expect(subs.length).toBe(2)
        expect(subs[1].from).toBe(101)
    })

    it('reopens a subscription that keeps replaying a block as it grows stale', async () => {
        await deliver(100, 0)
        // the same block over and over: the silence timer is satisfied, only its age is not
        let time = Date.now()
        for (let i = 0; i < 20; i++) {
            subs[0].sendNow({n: 100, time})
            await vi.advanceTimersByTimeAsync(10_000)
        }
        expect(subs.length).toBe(2)
        expect(subs[1].from).toBe(101)
        expect(seen).toEqual([100])
        expect(resubscribes).toEqual(['stale'])
    })

    it('ignores blocks carrying an unparsable timestamp', async () => {
        await deliver(100, 0)
        subs[0].sendNow({n: 101, time: NaN})
        await vi.advanceTimersByTimeAsync(TIMEOUT + RETRY + 5_000)
        expect(subs.length).toBe(1)
    })
})
