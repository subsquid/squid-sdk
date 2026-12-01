import {
    GatewayRangeStream,
    PatchStore,
    Recovery,
    RecoveryMetrics,
    RecoveryValidationError,
    decodeLines,
    encodeLines
} from '@subsquid/hyperliquid-archive-recovery'
import {Block} from '@subsquid/hyperliquid-fills-data'
import type {Logger} from '@subsquid/logger'
import {Range} from '@subsquid/util-internal-range'
import {assertValidity} from '@subsquid/util-internal-validation'
import assert from 'assert'
import {
    compareChunks,
    getRange,
    HyperliquidArchive,
    Line,
    RawChunk,
    Stop
} from './archive'


export type FallbackMode = 'off' | 'persist' | 'serve'


export interface FallbackArchiveOptions {
    upstream: HyperliquidArchive
    mode: FallbackMode
    /**
     * Our raw bucket, read for ranges upstream lacks; required unless mode is `off`
     */
    raw?: HyperliquidArchive
    rescue?: FillsRescue
    recovery?: Recovery
    metrics?: RecoveryMetrics
    log: Logger
}


/**
 * Reads upstream, then our raw bucket for what upstream lacks, then asks for a gateway rescue.
 *
 * - `off`: upstream only, as before: a gap fails the request, the end of the data ends it.
 * - `persist`: as `off`, and a missing range is rescued into the raw bucket in the background.
 * - `serve`: as `persist`, and the raw bucket serves what upstream lacks.
 */
export class FallbackArchive {
    constructor(private options: FallbackArchiveOptions) {
        if (options.mode !== 'off') {
            assert(options.raw && options.rescue && options.recovery, 'fallback needs a raw bucket, a gateway and a recovery')
        }
    }

    async *getRawBlocks(range?: Range): AsyncIterable<Block[]> {
        let {from, to} = getRange(range)
        let {mode, recovery, rescue, log} = this.options
        let reader = this.readKnown(from, to, mode === 'serve')
        let stop: Stop | undefined
        while (true) {
            let res = await reader.next()
            if (res.done) {
                stop = res.value
                break
            }
            yield res.value.map(line => line.block)
        }
        if (stop == null) return

        if (mode !== 'off' && stop.before != null) {
            let state = recovery!.request(rescue!.spec(stop))
            if (state !== 'running' || stop.kind === 'gap') {
                log.debug({stop, state}, 'upstream lacks the next block')
            }
        }

        if (stop.kind === 'gap' && mode !== 'serve') {
            assert.equal(stop.until + 1, stop.next)
        }
    }

    /**
     * Blocks `from..to` from upstream and, when `useRaw`, the raw bucket; never the gateway.
     * Returns where the known data stops.
     */
    async *readKnown(from: number, to: number, useRaw = true): AsyncGenerator<Line[], Stop | undefined> {
        let {upstream, raw, recovery, metrics} = this.options
        let next = from
        while (next <= to) {
            let reader = upstream.read(next, to)
            let stop: Stop | undefined
            while (true) {
                let res = await reader.next()
                if (res.done) {
                    stop = res.value
                    break
                }
                let batch = res.value
                let last = batch[batch.length - 1].block.block_number
                recovery?.noteUpstreamBlock(last)
                next = last + 1
                yield batch
            }
            if (stop == null) return
            if (!useRaw || raw == null) return stop
            // the usual end of the data, met on every poll of a caught-up writer: look no further
            // than the raw bucket's listing unless it has files from there on
            if (stop.kind === 'end' && (stop.before == null || !await raw.hasChunkFrom(stop.before))) return stop

            let limit = stop.kind === 'gap' ? Math.min(to, stop.until) : to
            let rawReader = raw.read(stop.next, limit)
            let served = 0
            while (true) {
                let res = await rawReader.next()
                if (res.done) break
                served += res.value.length
                yield res.value
            }
            if (served == 0) return stop
            metrics?.addBlocks('raw', served)
            next = stop.next + served
        }
    }
}


export interface FillsRescueOptions {
    upstream: HyperliquidArchive
    raw: HyperliquidArchive
    store: PatchStore
    gateway: GatewayRangeStream
    /**
     * Blocks compared byte for byte with upstream on each side of the hole
     */
    overlap: number
    known: (from: number, to: number) => AsyncGenerator<Line[], Stop | undefined>
    metrics: RecoveryMetrics
    log: Logger
}


interface HourKey {
    date: string
    hour: number
}


/**
 * Rescues fills blocks from the gateway into hourly files of the raw bucket.
 *
 * Upstream cuts hours by its node's receipt clock (`local_time`), not by `block_time`: a block
 * whose `block_time` is a fraction of a second before the hour can open the next hour's file. A rescued block goes
 * to the hour of the gateway node's `local_time`, clamped between the files around the hole and
 * never decreasing; an hour that is also a neighbour's is written as the neighbour plus the
 * rescued blocks.
 */
export class FillsRescue {
    constructor(private options: FillsRescueOptions) {}

    spec(stop: Stop) {
        return {
            trigger: stop.kind,
            from: stop.next,
            to: stop.kind === 'gap' ? stop.until : undefined,
            run: (signal: AbortSignal) => this.run(stop, signal)
        }
    }

    async run(stop: Stop, signal: AbortSignal): Promise<number | undefined> {
        let {gateway, overlap, store, metrics, log, upstream} = this.options
        let first = stop.next
        let before = assertDefined(stop.before, `nothing precedes block ${first}`)
        let after = stop.kind === 'gap' ? stop.after : undefined
        let until = stop.kind === 'gap' ? stop.until : undefined
        let floor = toKey(before)
        let ceiling = after && toKey(after)

        let refBefore = await this.reference(first - overlap, first - 1)
        if (!refBefore.has(first - 1)) {
            throw new RecoveryValidationError(`block ${first - 1}, before the hole, is not available to compare with`)
        }
        if (until != null) {
            // the far side first: nothing is stored before both ends are proven
            let refAfter = await this.reference(until + 1, until + overlap)
            if (!refAfter.has(until + 1)) {
                throw new RecoveryValidationError(`block ${until + 1}, after the hole, is not available to compare with`)
            }
            let last = until + refAfter.size
            for await (let batch of gateway.stream(until + 1, last, signal)) {
                for (let b of batch) compare(refBefore, refAfter, b)
            }
        }

        let start = first - refBefore.size
        let unit: {key: HourKey, lines: string[], first: number} | undefined
        let prevKey = floor
        let lastStored: number | undefined

        let flush = async () => {
            if (unit == null) return
            await this.store(unit.key, unit.lines, unit.first, before, after)
            lastStored = unit.first + unit.lines.length - 1
            metrics.addBlocks('gateway', unit.lines.length)
            unit = undefined
        }

        for await (let batch of gateway.stream(start, until, signal)) {
            for (let b of batch) {
                if (b.number < first) {
                    compare(refBefore, undefined, b)
                    continue
                }
                let block = parseBlock(b.raw, b.number)
                let key = maxKey(prevKey, hourOf(block.local_time))
                if (ceiling && compareKeys(key, ceiling) > 0) key = ceiling
                prevKey = key
                if (unit && compareKeys(unit.key, key) != 0) {
                    await flush()
                    if (until == null && await upstream.hasChunkAfter(before)) {
                        log.info({lastStored}, 'fallback: upstream has new files, stopping the rescue')
                        return lastStored
                    }
                }
                unit ??= {key, lines: [], first: b.number}
                unit.lines.push(b.raw)
            }
        }
        // a bounded stream ended at the end of the gap
        await flush()
        return lastStored
    }

    private async reference(from: number, to: number): Promise<Map<number, string>> {
        let ref = new Map<number, string>()
        if (to < 0) return ref
        for await (let batch of this.options.known(Math.max(0, from), to)) {
            for (let line of batch) ref.set(line.block.block_number, line.raw)
        }
        return ref
    }

    private async store(key: HourKey, rescued: string[], first: number, before: RawChunk, after?: RawChunk) {
        let {store, upstream, raw, log} = this.options
        let path = `${key.date}/${key.hour}.lz4`
        let base: string[] = []
        if (await store.exists(path)) {
            base = decodeLines(await store.read(path))
        } else if (compareKeys(key, toKey(before)) == 0) {
            base = (await upstream.readChunkLines(before)).map(l => l.raw)
        } else if (after && compareKeys(key, toKey(after)) == 0) {
            base = (await upstream.readChunkLines(after)).map(l => l.raw)
        }
        let lines = merge(base, rescued, first, path)
        log.info({path, first, last: first + rescued.length - 1, base: base.length}, 'fallback: storing rescued blocks')
        await store.put(path, encodeLines(lines))
        raw.invalidate()
    }
}


/**
 * `base` plus the rescued lines `first..`, in block order and contiguous. Where both hold a
 * block, the lines must agree (apart from `local_time`), and the base line is kept.
 */
export function merge(base: string[], rescued: string[], first: number, path: string): string[] {
    let byNumber = new Map<number, string>()
    for (let raw of base) byNumber.set(blockNumber(raw), raw)
    rescued.forEach((raw, i) => {
        let number = first + i
        let existing = byNumber.get(number)
        if (existing == null) {
            byNumber.set(number, raw)
        } else if (normalize(existing) !== normalize(raw)) {
            throw new RecoveryValidationError(`${path} already holds block ${number} with different content`)
        }
    })
    let numbers = [...byNumber.keys()].sort((a, b) => a - b)
    for (let i = 1; i < numbers.length; i++) {
        if (numbers[i] !== numbers[i - 1] + 1) {
            throw new RecoveryValidationError(
                `${path} would not be contiguous: block ${numbers[i - 1]} is followed by ${numbers[i]}`
            )
        }
    }
    return numbers.map(n => byNumber.get(n)!)
}


function compare(before: Map<number, string>, after: Map<number, string> | undefined, b: {number: number, raw: string}) {
    let ref = before.get(b.number) ?? after?.get(b.number)
    if (ref == null) return
    if (normalize(ref) !== normalize(b.raw)) {
        throw new RecoveryValidationError(`gateway block ${b.number} differs from upstream`)
    }
}


/**
 * `local_time` is the receiving node's clock and the only field that differs between nodes;
 * the ingest drops it.
 */
export function normalize(raw: string): string {
    return raw.replace(/"local_time":"[^"]*",?/, '')
}


function parseBlock(raw: string, number: number): Block {
    let block
    try {
        block = JSON.parse(raw)
        assertValidity(Block, block)
    } catch (err: any) {
        throw new RecoveryValidationError(`gateway block ${number} is invalid: ${err.message}`)
    }
    if (block.block_number !== number) {
        throw new RecoveryValidationError(`gateway block ${number} says it is ${block.block_number}`)
    }
    return block
}


function blockNumber(raw: string): number {
    let m = /"block_number":(\d+)/.exec(raw)
    assert(m, 'line without block_number')
    return parseInt(m[1])
}


function toKey(chunk: RawChunk): HourKey {
    return {date: chunk.date, hour: parseInt(chunk.filename)}
}


/**
 * `local_time` like `2026-11-28T08:00:00.123456789`, UTC
 */
export function hourOf(localTime: string): HourKey {
    let m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):/.exec(localTime)
    if (m == null) throw new RecoveryValidationError(`unexpected local_time ${localTime}`)
    return {date: m[1] + m[2] + m[3], hour: parseInt(m[4])}
}


function compareKeys(a: HourKey, b: HourKey): number {
    return compareChunks({date: a.date, filename: `${a.hour}.lz4`}, {date: b.date, filename: `${b.hour}.lz4`})
}


function maxKey(a: HourKey, b: HourKey): HourKey {
    return compareKeys(a, b) >= 0 ? a : b
}


function assertDefined<T>(value: T | undefined, msg: string): T {
    if (value == null) throw new RecoveryValidationError(msg)
    return value
}

