// The harness of the pace-check tests (`fallback-starvation*.test.ts`).
import type {BlockBatch, BlockRef, BlockStream, StreamRequest} from '@subsquid/util-internal-data-source'

import type {FallbackPolicy} from './policy'
import {type TestBlock, blk, batch, MockSource, fallback} from './fallback.test-util'

// The clock is the test's: time that passes inside a source's generator is time the stream
// waited on that source; time that passes in the consumer loop is the consumer's.
export type Env = {wait: (ms: number) => void; advanceChain: (blocks: number) => void}

export function setup(
    primary: (req: StreamRequest, env: Env) => AsyncGenerator<BlockBatch<TestBlock>>,
    policy: FallbackPolicy = {},
    opts: {tip?: number; primaryHead?: (env: Env) => Promise<BlockRef>} = {},
) {
    let now = 0
    let tip = opts.tip ?? 100
    let env = {
        wait: (ms: number) => {
            now += ms
        },
        advanceChain: (blocks: number) => {
            tip += blocks
        },
    }
    let claim = async () => ({number: tip, hash: '0x'})
    let primaryHead = opts.primaryHead
    let primaryClaim = primaryHead ? () => primaryHead(env) : claim
    let s0 = new MockSource((req) => primary(req, env), {head: primaryClaim, finalizedHead: primaryClaim})
    let s1 = new MockSource(
        async function* (req) {
            let blocks: TestBlock[] = []
            for (let n = req.from; n <= tip; n++) blocks.push(blk(n))
            yield batch(blocks)
        },
        {head: claim, finalizedHead: claim},
    )
    let fb = fallback([s0, s1], {
        maxLagBlocks: 10,
        maxStalenessMs: 180_000,
        headTtlMs: 0,
        cooldownMs: 600_000,
        preferPrimary: 'onFailureOnly',
        clock: () => now,
        ...policy,
    })
    let consume = (ms: number) => {
        now += ms
    }
    return {fb, s0, s1, consume, tip: () => tip, now: () => now}
}

// Reads until the stream leaves the primary or ends; the consumer takes `consumerMs` per batch.
export async function drive(t: ReturnType<typeof setup>, stream: BlockStream<TestBlock>, consumerMs = 0) {
    let last: number | undefined
    for await (let b of stream) {
        if (b.blocks.length) last = b.blocks[b.blocks.length - 1].header.number
        if (t.fb.metrics().activeIndex !== 0) break
        t.consume(consumerMs)
    }
    return last
}
