import type {Logger} from '@subsquid/logger'
import assert from 'assert'
import type {RecoveryMetrics} from './metrics'
import type {Recovery, RecoveryJobSpec} from './recovery'


export type FallbackMode = 'off' | 'persist' | 'serve'


export function parseFallbackMode(value: string): FallbackMode {
    if (value === 'off' || value === 'persist' || value === 'serve') return value
    throw new Error(`invalid fallback mode: ${value}`)
}


/**
 * Why a read stopped before the requested end.
 *
 * `gap`: the data goes on at `until + 1` but `next..until` is missing; `before` is the file
 * holding the last block before the gap (none: the gap precedes the first file), `after` the
 * file that resumes. For a hole inside one file both are that file.
 *
 * `end`: no file holds `next` or anything later; `before` is the last file.
 */
export type Stop<C> =
    | {kind: 'gap', next: number, until: number, before?: C, after: C}
    | {kind: 'end', next: number, before?: C}


/**
 * One bucket in upstream layout. `read` yields blocks `from..to` while they are contiguous and
 * returns why it stopped early, or nothing when it reached `to`.
 */
export interface BlockSource<L, C> {
    read(from: number, to: number): AsyncGenerator<L[], Stop<C> | undefined>
}


export interface LayeredReaderOptions<L, C> {
    mode: FallbackMode
    upstream: BlockSource<L, C>
    /**
     * Our raw bucket; required unless mode is `off`
     */
    raw?: BlockSource<L, C>
    /**
     * Whether the raw bucket can hold anything past the end of upstream; listings only. The end
     * of upstream is met on every poll of a caught-up writer, and must stay cheap there.
     */
    rawMayContinue?: (stop: Stop<C> & {kind: 'end'}) => Promise<boolean>
    rescue?: (stop: Stop<C>) => RecoveryJobSpec
    recovery?: Recovery
    metrics?: RecoveryMetrics
    numberOf: (line: L) => number
    log: Logger
}


/**
 * Reads upstream, then our raw bucket for what upstream lacks, then asks for a gateway rescue.
 *
 * - `off`: upstream only, as before: a gap fails the request, the end of the data ends it.
 * - `persist`: as `off`, and a missing range is rescued into the raw bucket in the background.
 * - `serve`: as `persist`, and the raw bucket serves what upstream lacks.
 */
export class LayeredReader<L, C> {
    constructor(private options: LayeredReaderOptions<L, C>) {
        if (options.mode !== 'off') {
            assert(
                options.raw && options.rescue && options.recovery,
                'fallback needs a raw bucket, a gateway and a recovery'
            )
        }
    }

    async *read(from: number, to: number): AsyncIterable<L[]> {
        let {mode, recovery, rescue, log} = this.options
        let reader = this.readKnown(from, to, mode === 'serve')
        let stop: Stop<C> | undefined
        while (true) {
            let res = await reader.next()
            if (res.done) {
                stop = res.value
                break
            }
            yield res.value
        }
        if (stop == null) return

        if (mode !== 'off' && stop.before != null) {
            let state = recovery!.request(rescue!(stop))
            log.debug({kind: stop.kind, next: stop.next, state}, 'upstream lacks the next block')
        }

        // in serve mode a gap ends the request quietly while its rescue runs; one that nothing
        // precedes cannot be rescued, so it fails as in the other modes
        if (stop.kind === 'gap' && (mode !== 'serve' || stop.before == null)) {
            assert.equal(stop.until + 1, stop.next)
        }
    }

    /**
     * Blocks `from..to` from upstream and, when `useRaw`, the raw bucket; never the gateway.
     * Returns where the known data stops.
     */
    async *readKnown(from: number, to: number, useRaw = true): AsyncGenerator<L[], Stop<C> | undefined> {
        let {upstream, raw, recovery, metrics, numberOf, rawMayContinue} = this.options
        let next = from
        while (next <= to) {
            let reader = upstream.read(next, to)
            let stop: Stop<C> | undefined
            while (true) {
                let res = await reader.next()
                if (res.done) {
                    stop = res.value
                    break
                }
                let batch = res.value
                let last = numberOf(batch[batch.length - 1])
                recovery?.noteUpstreamBlock(last)
                next = last + 1
                yield batch
            }
            if (stop == null) return
            if (!useRaw || raw == null) return stop
            if (stop.kind === 'end' && rawMayContinue && !await rawMayContinue(stop)) return stop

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
