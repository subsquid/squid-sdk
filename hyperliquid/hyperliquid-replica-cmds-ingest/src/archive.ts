import type {Logger} from '@subsquid/logger'
import {Fs} from '@subsquid/util-internal-fs'
import {Range, assertRange, FiniteRange} from '@subsquid/util-internal-range'
import {assertValidity} from '@subsquid/util-internal-validation'
import {assertNotNull} from '@subsquid/util-internal'
import {Block, ReplicaBlock} from '@subsquid/hyperliquid-replica-cmds-data'
import * as lz4 from 'lz4'
import assert from 'assert'
import type {Stop as GenericStop} from '@subsquid/hyperliquid-archive-recovery'
import {Readable, pipeline} from 'stream'


export interface RawChunk {
    top: string
    subfolder: string
    filename: string
    block: number
}


/**
 * A block with the exact line it came from
 */
export interface Line {
    block: Block
    raw: string
}


export type Stop = GenericStop<RawChunk>


export type ReadStream = (path: string) => Promise<Readable>


export function getChunkPath(chunk: RawChunk): string {
    return `${chunk.top}/${chunk.subfolder}/${chunk.filename}`
}


/**
 * `<session>/<YYYYMMDD>/<N>.lz4`, file N holding blocks N+1 onward. Blocks are numbered by
 * file name and line index. Both upstream (`replica_cmds`) and our raw bucket use this layout.
 */
export class HyperliquidArchive {
    private readStream: ReadStream
    // last block of files read to the end: a request that starts past a file's end (inside a
    // hole) skips it instead of downloading it again
    private lastBlocks = new Map<string, number>()

    /**
     * @param readStream reads a file under the archive root; defaults to `fs.readStream`
     */
    constructor(private fs: Fs, private log: Logger, readStream?: ReadStream) {
        this.readStream = readStream ?? (path => this.fs.readStream(path))
    }

    /**
     * Blocks of `range`, contiguous. Stops at the end of the data and fails on a gap.
     */
    async *getRawBlocks(range?: Range): AsyncIterable<Block[]> {
        let {from, to} = getRange(range)
        let reader = this.read(from, to)
        try {
            while (true) {
                let res = await reader.next()
                if (res.done) {
                    let stop = res.value
                    if (stop?.kind === 'gap') {
                        assert.equal(stop.until + 1, stop.next)
                    }
                    return
                }
                yield res.value.map(line => line.block)
            }
        } finally {
            // an early return of the consumer must close the file download
            await reader.return(undefined)
        }
    }

    /**
     * Blocks `from..to` while they are contiguous, in batches of at most 5, with the
     * `parent_round` chain checked. Returns why it stopped early, or nothing when it reached `to`.
     */
    async *read(from: number, to: number): AsyncGenerator<Line[], Stop | undefined> {
        let chunks = await this.listChunks()
        let start = -1
        for (let i = 0; i < chunks.length; i++) {
            if (chunks[i].block <= from) start = i
        }
        if (start < 0) {
            if (chunks.length == 0) return {kind: 'end', next: from}
            return {kind: 'gap', next: from, until: chunks[0].block - 1, after: chunks[0]}
        }

        let nextBlock = from
        let prevRound: number | undefined
        for (let i = start; i < chunks.length; i++) {
            let rawChunk = chunks[i]
            if (rawChunk.block > nextBlock) {
                return {kind: 'gap', next: nextBlock, until: rawChunk.block - 1, before: chunks[i - 1], after: rawChunk}
            }
            if (nextBlock > from) {
                // once blocks were served, the next file must continue them, not overlap them
                assert.equal(rawChunk.block, nextBlock)
            }
            let path = getChunkPath(rawChunk)
            let known = this.lastBlocks.get(path)
            if (known != null && known < nextBlock) continue

            this.log.debug(`processing chunk ${rawChunk.filename}`)
            let batch: Line[] = []
            let last: number | undefined
            for await (let line of this.getRawChunkBlocks(rawChunk)) {
                let block = line.block
                last = block.height
                if (block.height < nextBlock) continue
                if (prevRound != null) {
                    assert.equal(block.block.abci_block.parent_round, prevRound)
                }
                prevRound = block.block.abci_block.round
                nextBlock += 1
                batch.push(line)
                if (block.height == to) {
                    yield batch
                    return
                } else if (batch.length == 5) {
                    yield batch
                    batch = []
                }
            }
            if (last != null) this.lastBlocks.set(path, last)

            if (batch.length > 0) {
                yield batch
            }
        }
        return {kind: 'end', next: nextBlock, before: chunks[chunks.length - 1]}
    }

    /**
     * Whether a file starting after `chunk` exists; listings only
     */
    async hasChunkAfter(chunk: RawChunk): Promise<boolean> {
        let chunks = await this.listChunks()
        return chunks.some(c => c.block > chunk.block)
    }

    /**
     * Drops what was learned about file ends, after files of this bucket were written
     */
    invalidate(): void {
        this.lastBlocks.clear()
    }

    private async *getRawChunks(range: FiniteRange): AsyncIterable<RawChunk> {
        let chunks = await this.listChunks()
        let prevChunk: RawChunk | undefined
        for (let rawChunk of chunks) {
            let block = rawChunk.block
            if (block == range.from) {
                yield rawChunk
            } else if (block > range.from) {
                let lastChunk = assertNotNull(prevChunk, `block ${range.from} is not supported`)
                if (lastChunk.block < range.from) {
                    yield lastChunk
                }
                if (block > range.to) return
                yield rawChunk
            }
            prevChunk = rawChunk
        }
    }

    /**
     * Every file, in walk order: sessions, then date folders, by name; files by number
     */
    private async listChunks(): Promise<RawChunk[]> {
        this.log.debug('listing root folder')
        let tops = await this.fs.ls()

        // The archive holds hundreds of date folders and every request walks them from the start.
        // One listing at a time over a long round trip took minutes, long enough to time out the
        // first request of a cold start, so listings run concurrently and are consumed in order.
        let folders: {top: string, subfolder: string}[] = []
        for await (let subfolders of orderedMap(tops, LIST_CONCURRENCY, async top => {
            this.log.debug(`listing ${top} folder`)
            return await this.fs.ls(top)
        })) {
            folders.push(...subfolders.list.map(subfolder => ({top: subfolders.item, subfolder})))
        }

        let chunks: RawChunk[] = []
        for await (let listing of orderedMap(folders, LIST_CONCURRENCY, async ({top, subfolder}) => {
            this.log.debug(`listing ${top}/${subfolder} folder`)
            return await this.fs.ls(top, subfolder)
        })) {
            let {top, subfolder} = listing.item
            let files = listing.list
            files.sort((a, b) => parseFile(a) - parseFile(b))
            for (let filename of files) {
                let block = parseFile(filename) + 1 // first block in each file it is filename + 1
                chunks.push({filename, subfolder, top, block})
            }
        }
        return chunks
    }

    private async *getRawChunkBlocks(rawChunk: RawChunk): AsyncIterable<Line> {
        let path = getChunkPath(rawChunk)
        let height = rawChunk.block
        for await (let line of this.readFile(path)) {
            let raw = line.toString('utf-8')
            let block = JSON.parse(raw)
            // blocks are numbered by position; a line that says otherwise is misplaced
            if ('height' in block && block.height !== height) {
                throw new Error(`${path}: line ${height - rawChunk.block} says height ${block.height}, its position is ${height}`)
            }
            assertValidity(ReplicaBlock, block)
            yield {
                block: {
                    height: height++,
                    block
                },
                raw
            }
        }

        let count = height - rawChunk.block
        this.log.debug(`found ${count} blocks in ${rawChunk.filename}`)
    }

    private async *readFile(path: string): AsyncIterable<Buffer> {
        let decoder = lz4.createDecoderStream()
        let stream = await this.readStream(path)
        // pipeline() forwards a source error to the decoder, so it rejects the loop below
        // instead of surfacing as an unhandled 'error' event; the callback only absorbs it
        pipeline(stream, decoder, () => {})

        try {
            yield* splitLines(decoder)
        } finally {
            // the consumer may stop early (a finite range ends mid-file): release the download
            stream.destroy()
            decoder.destroy()
        }
    }
}


async function* splitLines(input: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
    let chunks = []
    for await (let chunk of input) {
        let pos = 0
        for (let i = 0; i < chunk.length; i++) {
            if (chunk[i] === 10) { // '\n' byte
                chunks.push(chunk.subarray(pos, i))
                pos = i + 1
                yield Buffer.concat(chunks)
                chunks = []
            }
        }
        chunks.push(chunk.subarray(pos))
    }
}


const LIST_CONCURRENCY = 16


/**
 * Applies `fn` to `items` with up to `concurrency` calls in flight and yields the results in order.
 */
async function* orderedMap<T, R>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<R[]>
): AsyncIterable<{item: T, list: R[]}> {
    let inflight: Promise<R[]>[] = []
    let next = 0
    let fill = () => {
        while (next < items.length && inflight.length < concurrency) {
            let p = fn(items[next])
            // a consumer that stops early leaves some calls unawaited
            p.catch(() => {})
            inflight.push(p)
            next += 1
        }
    }
    fill()
    for (let i = 0; i < items.length; i++) {
        let list = await inflight.shift()!
        fill()
        yield {item: items[i], list}
    }
}


export function getRange(range?: Range): FiniteRange {
    let from = 0
    let to = Infinity
    if (range) {
        assertRange(range)
        from = range.from
        to = range.to ?? Infinity
    }
    return {from, to}
}


function parseFile(value: string) {
    let number = parseInt(value.split('.')[0])
    assert(Number.isSafeInteger(number))
    return number
}
