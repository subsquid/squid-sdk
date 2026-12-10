import type {BlockBatch, BlockRef, StreamRequest} from '@subsquid/util-internal-data-source'
import {describe, expect, it} from 'vitest'

import {type TestBlock, MockSource, batch, blk, fallback} from './fallback.test-util'

/**
 * The batch processor asks the fallback for the head between batches. That time is spent waiting on
 * the sources, so the pace check must not charge it to the consumer.
 */
describe('FallbackDataSource — time in getHead() between batches', () => {
    /**
     * The chain makes one block per second of the test clock. s0 supplies a block per 100 ms of
     * waiting, but its head takes `headMs` to answer. s1 claims the tip at once.
     */
    function world(headMs: number) {
        let now = 0
        let tip = () => 1000 + Math.floor(now / 1000)
        let s0 = new MockSource(
            async function* (req: StreamRequest): AsyncGenerator<BlockBatch<TestBlock>> {
                for (let n = req.from; ; n++) {
                    now += 100
                    yield batch([blk(n)])
                }
            },
            {
                head: async (): Promise<BlockRef> => {
                    now += headMs
                    return {number: tip(), hash: '0x'}
                },
            },
        )
        let s1 = new MockSource(async function* (req) {
            for (let n = req.from; ; n++) yield batch([blk(n)])
        }, {head: async () => ({number: tip(), hash: '0x'})})
        let fb = fallback([s0, s1], {
            maxLagBlocks: 10,
            paceWindowMs: 5000,
            maxStalenessMs: 180_000,
            cooldownMs: 600_000,
            preferPrimary: 'onFailureOnly',
            clock: () => now,
        })
        return {fb}
    }

    /** Read like the batch processor: an instant handler, and a head request after every batch. */
    async function read(fb: ReturnType<typeof world>['fb'], batches: number) {
        let verdicts = new Set<string>()
        let n = 0
        for await (let _ of fb.getStream({from: 100})) {
            await fb.getHead()
            let v = fb.metrics().pace?.verdict
            if (v) verdicts.add(v)
            if (fb.metrics().activeIndex !== 0 || ++n >= batches) break
        }
        return verdicts
    }

    it('charges a slow head to the source, not to an instant consumer', async () => {
        // 20 s per head against an instant handler: the consumer is not what is slow.
        let {fb} = world(20_000)
        let verdicts = await read(fb, 50)
        expect(verdicts).not.toContain('consumer_too_slow')
        expect(fb.metrics().activeIndex).toBe(1) // the stream supplied one block per 20 s: s0 was failed over
    })

    it('keeps a source whose head is fast', async () => {
        let {fb} = world(0)
        let verdicts = await read(fb, 300)
        expect(verdicts).not.toContain('consumer_too_slow')
        expect(fb.metrics().activeIndex).toBe(0)
    })
})
