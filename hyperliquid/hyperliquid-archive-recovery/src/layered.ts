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
    /**
     * Ranges declared lost for good (no source has them): a gap that lies entirely inside one
     * is passed over, in every mode. Our raw bucket, when used, is still read first.
     */
    skip?: BlockRange[]
    numberOf: (line: L) => number
    log: Logger
}


export interface BlockRange {
    from: number
    to: number
}


/**
 * `from-to`, inclusive
 */
export function parseBlockRange(value: string): BlockRange {
    let m = /^(\d+)-(\d+)$/.exec(value.trim())
    if (m == null) throw new Error(`invalid block range ${JSON.stringify(value)}, expected <from>-<to>`)
    let from = parseInt(m[1])
    let to = parseInt(m[2])
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to) {
        throw new Error(`invalid block range ${JSON.stringify(value)}`)
    }
    return {from, to}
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
        // yield* hands a consumer's early return down to the bucket readers, which close their downloads
        let stop = yield* this.readKnown(from, to, mode === 'serve')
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
     * Gaps inside a declared `skip` range are passed over. Returns where the known data stops.
     */
    async *readKnown(from: number, to: number, useRaw = true): AsyncGenerator<L[], Stop<C> | undefined> {
        let {upstream, raw, recovery, metrics, numberOf, rawMayContinue, log} = this.options
        let next = from
        while (next <= to) {
            let stop = yield* observe(upstream.read(next, to), batch => {
                let last = numberOf(batch[batch.length - 1])
                recovery?.noteUpstreamBlock(last)
                next = last + 1
            })
            if (stop == null) return

            let rawStop: Stop<C> | undefined
            if (useRaw && raw != null && !(stop.kind === 'end' && rawMayContinue && !await rawMayContinue(stop))) {
                let limit = stop.kind === 'gap' ? Math.min(to, stop.until) : to
                let served = 0
                rawStop = yield* observe(raw.read(stop.next, limit), batch => {
                    served += batch.length
                })
                if (served > 0) {
                    metrics?.addBlocks('raw', served)
                    next = stop.next + served
                    continue
                }
            }

            if (stop.kind === 'gap') {
                // pass over only what the raw bucket lacks too: it may hold a later part of the gap
                let until = rawStop?.kind === 'gap' && rawStop.next === stop.next && rawStop.until < stop.until
                    ? rawStop.until
                    : stop.until
                if (this.isSkipped(stop.next, until)) {
                    log.warn({from: stop.next, to: until}, 'passing over blocks declared lost')
                    next = until + 1
                    continue
                }
            }
            return stop
        }
    }

    private isSkipped(from: number, to: number): boolean {
        return (this.options.skip ?? []).some(r => r.from <= from && to <= r.to)
    }
}


/**
 * `gen`'s items and return value, with `fn` called on each item; an early return of the
 * consumer is passed on to `gen`
 */
async function* observe<T, R>(gen: AsyncGenerator<T, R>, fn: (item: T) => void): AsyncGenerator<T, R> {
    let done = false
    try {
        while (true) {
            let res = await gen.next()
            if (res.done) {
                done = true
                return res.value
            }
            fn(res.value)
            yield res.value
        }
    } finally {
        if (!done) await gen.return(undefined as any)
    }
}
