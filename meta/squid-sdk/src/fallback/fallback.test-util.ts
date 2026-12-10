// The harness shared by the fallback's stream-level tests (`fallback*.test.ts`).
import {LogLevel, setLogLevelCallback} from '@subsquid/logger'
import type {BlockBatch, BlockRef, BlockStream, DataSource, StreamRequest} from '@subsquid/util-internal-data-source'

import {FallbackDataSource, type RankedSource} from './fallback'
import type {SourceHealth} from './health'
import type {FallbackPolicy} from './policy'

// The supervisor logs its (static) cause logger at WARN; raise the floor to ERROR for the
// `sqd:fallback` namespace so the expected unhealthy transitions don't spam test output.
setLogLevelCallback((ns) => (ns.startsWith('sqd:fallback') ? LogLevel.ERROR : undefined))

export interface TestBlock {
    header: {number: number; hash: string}
}

export function blk(n: number, hash?: string): TestBlock {
    return {header: {number: n, hash: hash ?? `0x${n}`}}
}

export function batch(blocks: TestBlock[], finalizedHead?: BlockRef): BlockBatch<TestBlock> {
    return {blocks, finalizedHead}
}

export type StreamFn = (req: StreamRequest, call: number) => AsyncGenerator<BlockBatch<TestBlock>>

export class MockSource implements DataSource<TestBlock> {
    calls: StreamRequest[] = []

    constructor(
        private onStream: StreamFn,
        private opts: {
            head?: () => Promise<BlockRef>
            finalizedHead?: () => Promise<BlockRef>
            blocksCount?: number
        } = {},
    ) {}

    getStream(req: StreamRequest): BlockStream<TestBlock> {
        let call = this.calls.length
        this.calls.push(req)
        return this.onStream(req, call)
    }
    getFinalizedStream(req: StreamRequest): BlockStream<TestBlock> {
        return this.getStream(req)
    }
    async getHead(): Promise<BlockRef> {
        if (this.opts.head) return this.opts.head()
        throw new Error('head unavailable')
    }
    async getFinalizedHead(): Promise<BlockRef> {
        if (this.opts.finalizedHead) return this.opts.finalizedHead()
        return this.getHead()
    }
    getBlocksCountInRange(): number {
        return this.opts.blocksCount ?? 0
    }
}

export function ranked(source: DataSource<TestBlock>, name: string): RankedSource<TestBlock> {
    return {name, source}
}

/**
 * Source `i`'s health state machine, to force a state in a test. Read from the pool because
 * `FallbackDataSource` exposes health only as a snapshot (`metrics().sources[i]`). The bracket
 * access to the private `pool` is type-checked (`npm run test:types`), so renaming it fails the
 * tests' type check rather than this helper at run time.
 */
export function healthOf<B>(fb: FallbackDataSource<B>, i: number): SourceHealth {
    return fb['pool'].slots[i].health
}

export function fallback(sources: DataSource<TestBlock>[], policy?: FallbackPolicy) {
    return new FallbackDataSource<TestBlock>({
        sources: sources.map((s, i) => ranked(s, `s${i}`)),
        getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
        policy,
    })
}

export async function collect(stream: BlockStream<TestBlock>): Promise<TestBlock[]> {
    let out: TestBlock[] = []
    for await (let b of stream) out.push(...b.blocks)
    return out
}

export const numbers = (blocks: TestBlock[]) => blocks.map((b) => b.header.number)

/** Never settles. */
export const hang = () => new Promise(() => {})
/** Settles after `ms` of real time. */
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
