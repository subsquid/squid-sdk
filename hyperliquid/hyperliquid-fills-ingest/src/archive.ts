import type {Logger} from '@subsquid/logger'
import {Fs} from '@subsquid/util-internal-fs'
import {Range, assertRange, FiniteRange} from '@subsquid/util-internal-range'
import {assertValidity} from '@subsquid/util-internal-validation'
import {assertNotNull} from '@subsquid/util-internal'
import {Block} from '@subsquid/hyperliquid-fills-data'
import * as lz4 from 'lz4'
import assert from 'assert'


export interface RawChunk {
    date: string
    filename: string
}


/**
 * A block with the exact line it came from
 */
export interface Line {
    block: Block
    raw: string
}


/**
 * Why a read stopped before the requested end.
 *
 * `gap`: the data goes on at `until + 1` but `next..until` is missing; `before` is the file
 * the last present block before the gap is in (none: the gap starts before the first file),
 * `after` the file that resumes. For a hole inside one file both are that file.
 *
 * `end`: no file holds `next` or anything later; `before` is the last file.
 */
export type Stop =
    | {kind: 'gap', next: number, until: number, before?: RawChunk, after: RawChunk}
    | {kind: 'end', next: number, before?: RawChunk}


type Found =
    | {chunk: RawChunk, prev?: RawChunk}
    | {before?: RawChunk, after?: RawChunk}


export function getChunkPath(chunk: RawChunk) {
    return chunk.date + '/' + chunk.filename
}


/**
 * Hourly files `hourly/<YYYYMMDD>/<H>.lz4`, one JSON line per block. Both upstream
 * (`node_fills_by_block`) and our raw bucket use this layout.
 */
export class HyperliquidArchive {
    private fs: Fs
    private lastProcessedChunk?: {
        chunk: RawChunk
        firstBlock: number
        lastBlock: number
    }
    private ranges = new Map<string, [number, number]>()

    constructor(fs: Fs, private log: Logger) {
        this.fs = fs.cd('hourly')
    }

    /**
     * Blocks of `range`, contiguous. Stops at the end of the data and fails on a gap.
     */
    async *getRawBlocks(range?: Range): AsyncIterable<Block[]> {
        let {from, to} = getRange(range)
        let reader = this.read(from, to)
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
    }

    /**
     * Blocks `from..to` while they are contiguous, in batches of at most 5.
     * Returns why it stopped early, or nothing when it reached `to`.
     */
    async *read(from: number, to: number): AsyncGenerator<Line[], Stop | undefined> {
        let found = await this.findChunk(from)
        if (!('chunk' in found)) {
            if (found.after) {
                let [first] = await this.getChunkRange(found.after)
                return {kind: 'gap', next: from, until: first - 1, before: found.before, after: found.after}
            } else {
                return {kind: 'end', next: from, before: found.before}
            }
        }

        let nextBlock = from
        let prevChunk: RawChunk | undefined = found.prev
        for await (let rawChunk of this.getRawChunks(found.chunk)) {
            let batch: Line[] = []
            let firstBlock = undefined
            let lastBlock = undefined
            for await (let line of this.readRawChunk(rawChunk)) {
                let number = line.block.block_number
                if (firstBlock == null) {
                    firstBlock = number
                }
                lastBlock = number

                if (number < from) continue
                if (number != nextBlock) {
                    if (batch.length > 0) yield batch
                    return {
                        kind: 'gap',
                        next: nextBlock,
                        until: number - 1,
                        before: firstBlock === number ? prevChunk : rawChunk,
                        after: rawChunk
                    }
                }
                nextBlock += 1
                batch.push(line)
                if (number == to) {
                    yield batch
                    return
                } else if (batch.length == 5) {
                    yield batch
                    batch = []
                }
            }
            this.log.debug(`updating last processed chunk ${getChunkPath(rawChunk)}`)
            this.lastProcessedChunk = {
                chunk: rawChunk,
                firstBlock: assertNotNull(firstBlock),
                lastBlock: assertNotNull(lastBlock)
            }
            this.ranges.set(getChunkPath(rawChunk), [firstBlock!, lastBlock!])

            if (batch.length > 0) {
                yield batch
            }
            prevChunk = rawChunk
        }
        return {kind: 'end', next: nextBlock, before: prevChunk ?? found.chunk}
    }

    /**
     * Drops what was learned about file ranges, after files of this bucket were rewritten
     */
    invalidate(): void {
        this.lastProcessedChunk = undefined
        this.ranges.clear()
    }

    /**
     * Whether a file later than `chunk` exists
     */
    async hasChunkAfter(chunk: RawChunk): Promise<boolean> {
        for await (let next of this.getRawChunks(chunk)) {
            if (compareChunks(next, chunk) > 0) return true
        }
        return false
    }

    /**
     * Whether a file at or later than `chunk` exists; listings only
     */
    async hasChunkFrom(chunk: RawChunk): Promise<boolean> {
        for await (let next of this.getRawChunks(chunk)) {
            if (compareChunks(next, chunk) >= 0) return true
        }
        return false
    }

    async readChunkLines(chunk: RawChunk): Promise<Line[]> {
        let lines = []
        for await (let line of this.readRawChunk(chunk)) lines.push(line)
        return lines
    }

    abs(chunk: RawChunk): string {
        return this.fs.abs(getChunkPath(chunk))
    }

    private async *getRawChunks(from: RawChunk): AsyncIterable<RawChunk> {
        this.log.debug('listing root folder')
        let dates = await this.fs.ls()
        let hour = parseFile(from.filename)
        for (let date of dates) {
            if (date < from.date) continue
            this.log.debug(`listing ${date} folder`)
            for (let filename of sortByHour(await this.fs.ls(date))) {
                if (date == from.date && parseFile(filename) < hour) continue
                yield { date, filename }
            }
        }
    }

    // Every file in the bucket, in block order. Real listings of every date folder: a middle
    // date can miss an hour (upstream has lost whole hours), and our raw bucket is sparse.
    private async getAllRawChunks(): Promise<RawChunk[]> {
        let dates = await this.fs.ls()
        let listings = await mapConcurrently(dates, LIST_CONCURRENCY, date => this.fs.ls(date))
        let rawChunks: RawChunk[] = []
        dates.forEach((date, i) => {
            rawChunks.push(...sortByHour(listings[i]).map(filename => ({date, filename})))
        })
        return rawChunks
    }

    private async *readRawChunk(rawChunk: RawChunk): AsyncIterable<Line> {
        let filePath = getChunkPath(rawChunk)
        this.log.debug(`reading ${filePath}`)
        let content = await this.fs.readFile(filePath)
        let buf = Buffer.from(content)
        let data = lz4.decode(buf)

        for (let raw of bufferLineIterator(data)) {
            let block = JSON.parse(raw)
            assertValidity(Block, block)
            yield {block, raw}
        }
    }

    private async getChunkRange(chunk: RawChunk): Promise<[number, number]> {
        let path = getChunkPath(chunk)
        let range = this.ranges.get(path)
        if (range) return range
        let firstBlock = undefined
        let lastBlock = undefined
        this.log.debug(`checking ${path}`)
        for await (let {block} of this.readRawChunk(chunk)) {
            if (firstBlock == null) {
                firstBlock = block.block_number
            }
            lastBlock = block.block_number
        }
        range = [assertNotNull(firstBlock), assertNotNull(lastBlock)]
        this.ranges.set(path, range)
        return range
    }

    private async findChunk(targetBlock: number): Promise<Found> {
        this.log.debug(`searching chunk for a block ${targetBlock}`)
        if (this.lastProcessedChunk != null) {
            let lastChunk = this.lastProcessedChunk.chunk
            if (this.lastProcessedChunk.firstBlock <= targetBlock && targetBlock <= this.lastProcessedChunk.lastBlock) {
                this.log.debug(`returning last processed chunk ${getChunkPath(lastChunk)}`)
                return {chunk: lastChunk}
            } else if (this.lastProcessedChunk.lastBlock + 1 == targetBlock) {
                for await (let rawChunk of this.getRawChunks(lastChunk)) {
                    if (rawChunk.filename == lastChunk.filename && rawChunk.date == lastChunk.date) continue
                    this.log.debug(`returning new chunk ${getChunkPath(rawChunk)}`)
                    return {chunk: rawChunk, prev: lastChunk}
                }
                this.log.debug('no chunk to return')
                return {before: lastChunk}
            }
        }

        let rawChunks = await this.getAllRawChunks()

        let left = 0
        let right = rawChunks.length - 1

        while (left <= right) {
            let mid = Math.floor((left + right) / 2)
            let chunk = rawChunks[mid]
            let [firstBlock, lastBlock] = await this.getChunkRange(chunk)

            if (firstBlock <= targetBlock && targetBlock <= lastBlock) {
                this.log.debug('stop searching')
                return {chunk}
            } else if (lastBlock < targetBlock) {
                left = mid + 1
            } else {
                right = mid - 1
            }
        }

        this.log.debug('no chunk after search')
        return {before: rawChunks[right], after: rawChunks[left]}
    }
}


const LIST_CONCURRENCY = 16


async function mapConcurrently<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    let results: R[] = new Array(items.length)
    let next = 0
    let worker = async () => {
        while (next < items.length) {
            let i = next++
            results[i] = await fn(items[i])
        }
    }
    await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, worker))
    return results
}


function* bufferLineIterator(buffer: Buffer) {
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
        if (buffer[i] === 10) { // '\n' byte
            yield buffer.subarray(start, i).toString('utf-8')
            start = i + 1
        }
    }

    if (start < buffer.length) {
        yield buffer.subarray(start).toString('utf-8')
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


function sortByHour(files: string[]): string[] {
    return [...files].sort((a, b) => parseFile(a) - parseFile(b))
}


export function parseFile(value: string) {
    let number = parseInt(value.split('.')[0])
    assert(Number.isSafeInteger(number))
    return number
}


export function compareChunks(a: RawChunk, b: RawChunk): number {
    if (a.date != b.date) return a.date < b.date ? -1 : 1
    return parseFile(a.filename) - parseFile(b.filename)
}
