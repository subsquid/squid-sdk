import {
    BlockRange,
    FallbackMode,
    RawGateway,
    LayeredReader,
    PatchStore,
    Recovery,
    RecoveryMetrics,
    RecoveryValidationError
} from '@subsquid/hyperliquid-archive-recovery'
import {Block, ReplicaBlock} from '@subsquid/hyperliquid-replica-cmds-data'
import type {Logger} from '@subsquid/logger'
import {Range} from '@subsquid/util-internal-range'
import {assertValidity} from '@subsquid/util-internal-validation'
import * as lz4 from 'lz4'
import {getRange, HyperliquidArchive, Line, RawChunk, Stop} from './archive'


export type {FallbackMode}


export interface FallbackArchiveOptions {
    upstream: HyperliquidArchive
    mode: FallbackMode
    /**
     * Our raw bucket, read for ranges upstream lacks; required unless mode is `off`
     */
    raw?: HyperliquidArchive
    rescue?: ReplicaRescue
    recovery?: Recovery
    metrics?: RecoveryMetrics
    /**
     * Block ranges declared lost for good; a gap inside one is passed over
     */
    skip?: BlockRange[]
    log: Logger
}


/**
 * The replica-cmds archive with the fallback of {@link LayeredReader}
 */
export class FallbackArchive {
    private reader: LayeredReader<Line, RawChunk>
    private lastServed?: {height: number, round: number}

    constructor(options: FallbackArchiveOptions) {
        let {raw, rescue} = options
        this.reader = new LayeredReader({
            ...options,
            rescue: rescue && (stop => rescue.spec(stop)),
            // anything rescued past the last upstream file starts after it
            rawMayContinue: async stop => stop.before != null && raw != null && await raw.hasChunkAfter(stop.before),
            numberOf: line => line.block.height
        })
    }

    async *getRawBlocks(range?: Range): AsyncIterable<Block[]> {
        let {from, to} = getRange(range)
        // The parent_round chain across sources, as one file checks it within itself. A writer
        // asks for the block after the last one it got, often across a source boundary (a request
        // ends at a gap, the next starts in the raw bucket), so the chain carries over requests.
        let last = this.lastServed
        let prev = last && last.height === from - 1 ? last : undefined
        for await (let batch of this.reader.read(from, to)) {
            for (let {block} of batch) {
                let abci = block.block.abci_block
                // the reader is contiguous except across a range declared lost, where the chain breaks
                let prevRound = prev && prev.height === block.height - 1 ? prev.round : undefined
                if (prevRound != null && abci.parent_round !== prevRound) {
                    throw new Error(
                        `block ${block.height}: parent_round ${abci.parent_round} does not follow round ${prevRound}`
                    )
                }
                prev = {height: block.height, round: abci.round}
                this.lastServed = prev
            }
            yield batch.map(line => line.block)
        }
    }

    readKnown(from: number, to: number): AsyncGenerator<Line[], Stop | undefined> {
        return this.reader.readKnown(from, to)
    }
}


export interface ReplicaRescueOptions {
    upstream: HyperliquidArchive
    raw: HyperliquidArchive
    store: PatchStore
    gateway: RawGateway
    /**
     * Blocks compared byte for byte with upstream on each side of the hole
     */
    overlap: number
    /**
     * Blocks per rescued file. Upstream's are ~10k blocks and 0.6-0.9 GB of lz4; a file is
     * built in memory, so ours are smaller.
     */
    unitSize?: number
    known: (from: number, to: number) => AsyncGenerator<Line[], Stop | undefined>
    metrics: RecoveryMetrics
    log: Logger
}


interface Reference {
    raw: string
    round: number
}


/**
 * Rescues replica-cmds blocks from the gateway into files of the raw bucket.
 *
 * Files go to the session and date folder of the upstream file before the hole, named by their
 * first block minus one, so the name-ordered walk (and a reader of the raw bucket alone) reads
 * them in place. Lines are stored exactly as the gateway sent them; they equal upstream's byte
 * for byte, `height` included.
 */
export class ReplicaRescue {
    private unitSize: number

    constructor(private options: ReplicaRescueOptions) {
        this.unitSize = options.unitSize ?? 1000
    }

    spec(stop: Stop) {
        return {
            trigger: stop.kind,
            from: stop.next,
            to: stop.kind === 'gap' ? stop.until : undefined,
            run: (signal: AbortSignal) => this.run(stop, signal)
        }
    }

    async run(stop: Stop, signal: AbortSignal): Promise<number | undefined> {
        let {gateway, overlap, metrics, log, upstream} = this.options
        let first = stop.next
        let before = stop.before
        if (before == null) throw new RecoveryValidationError(`nothing precedes block ${first}`)
        let until = stop.kind === 'gap' ? stop.until : undefined

        let refBefore = await this.reference(first - overlap, first - 1, 'before')
        let anchor = refBefore.get(first - 1)
        if (anchor == null) {
            throw new RecoveryValidationError(`block ${first - 1}, before the hole, is not available to compare with`)
        }

        // the far side first: the gateway's last hole block must chain onto upstream's next block
        let lastHoleBlock: string | undefined
        if (until != null) {
            let refAfter = await this.reference(until + 1, until + overlap, 'after')
            if (!refAfter.has(until + 1)) {
                throw new RecoveryValidationError(`block ${until + 1}, after the hole, is not available to compare with`)
            }
            let prevRound: number | undefined
            for await (let batch of gateway.stream(until, until + refAfter.size, signal)) {
                for (let b of batch) {
                    let block = parseBlock(b.raw, b.number)
                    if (b.number === until) {
                        lastHoleBlock = b.raw
                    } else {
                        if (refAfter.get(b.number)!.raw !== b.raw) {
                            throw new RecoveryValidationError(`gateway block ${b.number} differs from upstream`)
                        }
                        checkChain(block, prevRound, b.number)
                    }
                    prevRound = block.abci_block.round
                }
            }
        }

        let prevRound = anchor.round
        let unit: Unit | undefined
        let lastStored: number | undefined

        for await (let batch of gateway.stream(first - refBefore.size, until, signal)) {
            for (let b of batch) {
                if (b.number < first) {
                    if (refBefore.get(b.number)!.raw !== b.raw) {
                        throw new RecoveryValidationError(`gateway block ${b.number} differs from upstream`)
                    }
                    continue
                }
                let block = parseBlock(b.raw, b.number)
                checkChain(block, prevRound, b.number)
                prevRound = block.abci_block.round
                if (b.number === until && b.raw !== lastHoleBlock) {
                    throw new RecoveryValidationError(`gateway answered block ${until} differently on two subscriptions`)
                }

                unit ??= new Unit(b.number)
                unit.add(b.raw)
                if (unit.count === this.unitSize || b.number === until) {
                    await this.store(unit, before)
                    lastStored = unit.first + unit.count - 1
                    metrics.addBlocks('gateway', unit.count)
                    unit = undefined
                    if (until == null && await upstream.hasChunkAfter(before)) {
                        log.info({lastStored}, 'fallback: upstream has new files, stopping the rescue')
                        return lastStored
                    }
                }
            }
        }
        return lastStored
    }

    /**
     * Upstream's blocks next to the hole, contiguous: the run ending at `to` (before it) or
     * starting at `from` (after it). Known data can skip a range declared lost, and the
     * gateway streams are bounded by how many blocks are kept.
     */
    private async reference(from: number, to: number, side: 'before' | 'after'): Promise<Map<number, Reference>> {
        let known = new Map<number, Reference>()
        if (to < 0) return known
        for await (let batch of this.options.known(Math.max(0, from), to)) {
            for (let line of batch) {
                known.set(line.block.height, {raw: line.raw, round: line.block.block.abci_block.round})
            }
        }
        let ref = new Map<number, Reference>()
        if (side === 'before') {
            for (let n = to; known.has(n); n--) ref.set(n, known.get(n)!)
        } else {
            for (let n = from; known.has(n); n++) ref.set(n, known.get(n)!)
        }
        return ref
    }

    private async store(unit: Unit, before: RawChunk) {
        let {store, raw, log} = this.options
        let path = `${before.top}/${before.subfolder}/${unit.first - 1}.lz4`
        let content = await unit.finish()
        if (await store.exists(path)) {
            // a retry of a rescue that stored this file before builds the same bytes
            let existing = Buffer.from(await store.read(path))
            if (existing.equals(content)) {
                log.info({path}, 'fallback: rescued file already stored')
                return
            }
            throw new RecoveryValidationError(`${path} already exists in the raw bucket with different content`)
        }
        log.info({path, first: unit.first, last: unit.first + unit.count - 1}, 'fallback: storing rescued blocks')
        await store.put(path, content)
        raw.invalidate()
    }
}


/**
 * One rescued file, compressed as the lines arrive: 1,000 replica blocks are hundreds of MB
 * of JSON but tens of MB of lz4
 */
class Unit {
    count = 0
    private encoder = lz4.createEncoderStream()
    private chunks: Buffer[] = []
    private done: Promise<void>

    constructor(readonly first: number) {
        this.encoder.on('data', (chunk: Buffer) => this.chunks.push(chunk))
        this.done = new Promise((resolve, reject) => {
            this.encoder.on('end', resolve)
            this.encoder.on('error', reject)
        })
    }

    add(raw: string): void {
        this.encoder.write(raw + '\n')
        this.count += 1
    }

    async finish(): Promise<Buffer> {
        this.encoder.end()
        await this.done
        return Buffer.concat(this.chunks)
    }
}


function parseBlock(raw: string, number: number): ReplicaBlock {
    let json: any
    try {
        json = JSON.parse(raw)
        assertValidity(ReplicaBlock, json)
    } catch (err: any) {
        throw new RecoveryValidationError(`gateway block ${number} is invalid: ${err.message}`)
    }
    let height = (json as {height?: unknown}).height
    if ('height' in json && height !== number) {
        throw new RecoveryValidationError(`gateway block ${number} says it is ${height}`)
    }
    return json
}


function checkChain(block: ReplicaBlock, prevRound: number | undefined, number: number): void {
    if (prevRound != null && block.abci_block.parent_round !== prevRound) {
        throw new RecoveryValidationError(
            `gateway block ${number}: parent_round ${block.abci_block.parent_round} does not follow round ${prevRound}`
        )
    }
}
