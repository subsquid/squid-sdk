import {
    RawGateway,
    PatchStore,
    Recovery,
    RecoveryMetrics,
    RecoveryValidationError,
    decodeLines
} from '@subsquid/hyperliquid-archive-recovery'
import {createLogger} from '@subsquid/logger'
import * as lz4 from 'lz4'
import {Registry} from 'prom-client'
import {afterEach, describe, expect, it} from 'vitest'
import {WebSocketServer} from 'ws'
import {HyperliquidArchive} from './archive'
import {FallbackArchive, FallbackMode, FillsRescue, hourOf, merge, normalize} from './fallback'


const PER_HOUR = 10
const FIRST = 1000


/**
 * In-memory bucket with the `Fs` methods the archive and the patch store use
 */
class MemFs {
    constructor(public files: Map<string, Buffer> = new Map(), private root = '') {}

    cd(...path: string[]): MemFs {
        return new MemFs(this.files, this.join(...path))
    }

    abs(...path: string[]): string {
        return 'mem://' + this.join(...path)
    }

    async ls(...path: string[]): Promise<string[]> {
        let prefix = this.join(...path)
        prefix = prefix ? prefix + '/' : ''
        let names = new Set<string>()
        for (let key of this.files.keys()) {
            if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0])
        }
        return [...names].sort()
    }

    async readFile(path: string): Promise<Buffer> {
        let content = this.files.get(this.join(path))
        if (content == null) throw new Error(`NoSuchKey: ${path}`)
        return content
    }

    async write(path: string, content: Buffer): Promise<void> {
        this.files.set(this.join(path), Buffer.from(content))
    }

    private join(...path: string[]): string {
        return [this.root, ...path].filter(p => p).join('/')
    }
}


interface Truth {
    /**
     * block number -> [date, hour] of the upstream file it belongs to
     */
    hours: Map<number, [string, number]>
    last: number
}


/**
 * PER_HOUR blocks per hour from FIRST, `hours` in order
 */
function truth(hours: [string, number][]): Truth {
    let map = new Map<number, [string, number]>()
    let n = FIRST
    for (let h of hours) {
        for (let i = 0; i < PER_HOUR; i++) map.set(n++, h)
    }
    return {hours: map, last: n - 1}
}


function line(n: number, [date, hour]: [string, number], node: 'upstream' | 'gateway') {
    let t = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${String(hour).padStart(2, '0')}`
    let localTime = node === 'upstream' ? `${t}:00:00.000000001` : `${t}:00:00.700000000`
    return `{"local_time":"${localTime}","block_time":"${t}:00:00.000","block_number":${n},"events":[]}`
}


/**
 * Upstream files from the truth, without the blocks in `missing`
 */
function upstreamFs(t: Truth, missing: (n: number) => boolean = () => false): MemFs {
    let files = new Map<string, string[]>()
    for (let [n, h] of t.hours) {
        if (missing(n)) continue
        let path = `hourly/${h[0]}/${h[1]}.lz4`
        let lines = files.get(path) ?? []
        lines.push(line(n, h, 'upstream'))
        files.set(path, lines)
    }
    let fs = new MemFs()
    for (let [path, lines] of files) fs.files.set(path, lz4.encode(Buffer.from(lines.join('\n') + '\n')))
    return fs
}


interface FakeGateway {
    url: string
    subscriptions: number[]
    close(): Promise<void>
}


let gateways: FakeGateway[] = []
afterEach(async () => {
    await Promise.all(gateways.map(g => g.close()))
    gateways = []
})


async function fakeGateway(t: Truth, tamper: (n: number, raw: string) => string = (_, raw) => raw): Promise<FakeGateway> {
    let server = new WebSocketServer({port: 0})
    await new Promise(resolve => server.once('listening', resolve))
    let subscriptions: number[] = []
    server.on('connection', ws => ws.on('message', data => {
        let req = JSON.parse(data.toString())
        if (req.method.endsWith('Unsubscribe')) {
            ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, result: true}))
            return
        }
        let from = req.params[0]
        subscriptions.push(from)
        let id = `sub${subscriptions.length}`
        ws.send(JSON.stringify({jsonrpc: '2.0', id: req.id, result: id}))
        for (let n = from; n <= t.last; n++) {
            let raw = tamper(n, line(n, t.hours.get(n)!, 'gateway'))
            ws.send(`{"jsonrpc":"2.0","method":"gateway_blockFillsNotification","params":{"subscription":"${id}","result":${raw}}}`)
        }
    }))
    let g = {
        url: `ws://127.0.0.1:${(server.address() as any).port}`,
        subscriptions,
        close: () => new Promise<void>(resolve => {
            for (let c of server.clients) c.terminate()
            server.close(() => resolve())
        })
    }
    gateways.push(g)
    return g
}


async function setup(options: {
    upstream: MemFs
    raw?: MemFs
    gateway?: FakeGateway
    mode?: FallbackMode
    endDelayMs?: number
}) {
    let log = createLogger('test')
    let registry = new Registry()
    let metrics = new RecoveryMetrics(registry)
    let upstream = new HyperliquidArchive(options.upstream as any, log)
    let rawFs = options.raw ?? new MemFs()
    let raw = new HyperliquidArchive(rawFs as any, log)
    let recovery = new Recovery({endDelayMs: options.endDelayMs ?? 0, retryDelayMs: 60_000, metrics, log})
    let gateway = new RawGateway({
        url: options.gateway?.url ?? 'ws://127.0.0.1:1',
        subscribe: 'gateway_blockFillsSubscribe',
        notification: 'gateway_blockFillsNotification',
        unsubscribe: 'gateway_blockFillsUnsubscribe',
        blockNumber: r => r.block_number,
        silenceTimeoutMs: 500,
        maxFailures: 2,
        retryDelayMs: 10
    })
    let archive: FallbackArchive
    let rescue = new FillsRescue({
        upstream,
        raw,
        store: new PatchStore(rawFs.cd('hourly') as any, log),
        gateway,
        overlap: 3,
        known: (from, to) => archive.readKnown(from, to),
        metrics,
        log
    })
    archive = new FallbackArchive({upstream, raw, rescue, recovery, metrics, mode: options.mode ?? 'serve', log})

    let read = async (from: number, to: number) => {
        let out: number[] = []
        for await (let batch of archive.getRawBlocks({from, to})) out.push(...batch.map(b => b.block_number))
        return out
    }
    let settle = async () => {
        for (let i = 0; i < 500 && recovery.isRunning(); i++) await new Promise(r => setTimeout(r, 10))
        expect(recovery.isRunning()).toBe(false)
    }
    let counter = async (name: string) => {
        let m = await registry.getSingleMetric(name)!.get()
        return Object.fromEntries(m.values.filter(v => v.value > 0).map(v => [Object.values(v.labels).join('/'), v.value]))
    }
    return {read, settle, counter, rawFs, recovery}
}


function range(from: number, to: number) {
    return Array.from({length: to - from + 1}, (_, i) => from + i)
}


function rawLines(fs: MemFs, path: string): string[] {
    return decodeLines(fs.files.get(`hourly/${path}`)!)
}


// hours 6..10 of 2026-11-28: blocks 1000-1009 in 6, 1010-1019 in 7, 1020-1029 in 8, ...
const DAY: [string, number][] = [6, 7, 8, 9, 10].map(h => ['20261128', h])
const H8 = [1020, 1029]


describe('FallbackArchive', () => {
    it('rescues a missing hour, then serves it from the raw bucket', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let {read, settle, counter, rawFs} = await setup({
            upstream: upstreamFs(t, n => n >= H8[0] && n <= H8[1]),
            gateway
        })

        expect(await read(1005, 1045)).toEqual(range(1005, 1019))
        await settle()
        expect(await read(1020, 1045)).toEqual(range(1020, 1045))

        // gateway lines stored as received, in hour 8 by the gateway node's clock
        expect(rawLines(rawFs, '20261128/8.lz4')).toEqual(range(1020, 1029).map(n => line(n, ['20261128', 8], 'gateway')))
        // both sides compared first: 1017..1019 and 1030..1032
        expect(gateway.subscriptions).toEqual([1030, 1017])
        expect(await counter('sqd_hl_fallback_blocks_total')).toEqual({raw: 10, gateway: 10})
    })

    it('rescues a hole inside an hourly file into a merged copy of it', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let {read, settle, rawFs} = await setup({
            upstream: upstreamFs(t, n => n >= 1023 && n <= 1026),
            gateway
        })

        expect(await read(1015, 1035)).toEqual(range(1015, 1022))
        await settle()
        expect(await read(1023, 1035)).toEqual(range(1023, 1035))
        let lines = rawLines(rawFs, '20261128/8.lz4')
        expect(lines.map(l => JSON.parse(l).block_number)).toEqual(range(1020, 1029))
        // upstream's own lines kept where it has them
        expect(lines[0]).toBe(line(1020, ['20261128', 8], 'upstream'))
        expect(lines[3]).toBe(line(1023, ['20261128', 8], 'gateway'))
    })

    for (let [where, missing] of [['at the start of an hour', 1020], ['inside an hour', 1025]] as const) {
        it(`rescues a one-block hole ${where}`, async () => {
            let t = truth(DAY)
            let gateway = await fakeGateway(t)
            let {read, settle} = await setup({upstream: upstreamFs(t, n => n == missing), gateway})
            expect(await read(1015, 1035)).toEqual(range(1015, missing - 1))
            await settle()
            expect(await read(missing, 1035)).toEqual(range(missing, 1035))
            expect(await read(1015, 1035)).toEqual(range(1015, 1035))
        })
    }

    it('fails in serve mode on a gap that nothing precedes', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let {read} = await setup({upstream: upstreamFs(t, n => n < 1010), gateway})
        await expect(read(1005, 1015)).rejects.toThrow('1010 == 1005')
        expect(gateway.subscriptions).toEqual([])
    })

    it('rescues two holes of one hourly file one after the other', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let {read, settle, rawFs} = await setup({
            upstream: upstreamFs(t, n => n == 1023 || n == 1024 || n == 1027),
            gateway
        })
        expect(await read(1015, 1035)).toEqual(range(1015, 1022))
        await settle()
        expect(await read(1023, 1035)).toEqual(range(1023, 1026))
        await settle()
        expect(await read(1027, 1035)).toEqual(range(1027, 1035))
        let lines = rawLines(rawFs, '20261128/8.lz4')
        expect(lines.map(l => JSON.parse(l).block_number)).toEqual(range(1020, 1029))
    })

    it('stores nothing when a rescued block has an invalid block_time', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t, (n, raw) => n == 1025 ? raw.replace(/"block_time":"[^"]*"/, '"block_time":"invalid"') : raw)
        let {read, settle, rawFs} = await setup({upstream: upstreamFs(t, n => n >= H8[0] && n <= H8[1]), gateway})
        await read(1015, 1035)
        await settle()
        await expect(read(1020, 1035)).rejects.toThrow('invalid block_time')
        expect(rawFs.files.size).toBe(0)
    })

    it('serves an earlier repair from the raw bucket without the gateway', async () => {
        let t = truth(DAY)
        let raw = upstreamFs(t, n => n < H8[0] || n > H8[1])
        let {read, counter} = await setup({
            upstream: upstreamFs(t, n => n >= H8[0] && n <= H8[1]),
            raw
        })
        expect(await read(1015, 1035)).toEqual(range(1015, 1035))
        expect(await counter('sqd_hl_fallback_blocks_total')).toEqual({raw: 10})
    })

    it('stores nothing and keeps failing when the gateway disagrees with upstream', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t, (n, raw) => n == 1031 ? raw.replace('"events":[]', '"events":[ ]') : raw)
        let {read, settle, counter, rawFs} = await setup({
            upstream: upstreamFs(t, n => n >= H8[0] && n <= H8[1]),
            gateway
        })
        expect(await read(1015, 1035)).toEqual(range(1015, 1019))
        await settle()
        await expect(read(1020, 1035)).rejects.toThrow(RecoveryValidationError)
        await expect(read(1020, 1035)).rejects.toThrow('gateway block 1031 differs from upstream')
        expect(rawFs.files.size).toBe(0)
        expect(await counter('sqd_hl_fallback_jobs_total')).toEqual({'gap/started': 1, 'gap/invalid': 1})
    })

    it('rescues past the last file only after the delay, and stops when upstream moves', async () => {
        let t = truth(DAY)
        let upstream = upstreamFs(t, n => n >= H8[0])
        // upstream catches up while the rescue runs: its hour 10 arrives as the gateway sends hour 9
        let gateway = await fakeGateway(t, (n, raw) => {
            if (n == 1030) upstream.files.set('hourly/20261128/10.lz4', upstreamFs(t).files.get('hourly/20261128/10.lz4')!)
            return raw
        })
        let {read, settle, rawFs, recovery} = await setup({upstream, gateway, endDelayMs: 60 * 60_000})

        expect(await read(1015, 1045)).toEqual(range(1015, 1019))
        expect(await read(1020, 1045)).toEqual([])
        expect(recovery.isRunning()).toBe(false) // upstream delivered 1019 just now
        ;(recovery as any).lastUpstreamProgress -= 61 * 60_000

        expect(await read(1020, 1045)).toEqual([])
        await settle()
        // hour 8 was complete (a block of hour 9 arrived), so it was stored; 9 was not
        expect([...rawFs.files.keys()]).toEqual(['hourly/20261128/8.lz4'])
        expect(await read(1020, 1029)).toEqual(range(1020, 1029))
    })

    it('in persist mode rescues the range but keeps failing on the gap', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let {read, settle, rawFs, recovery} = await setup({
            upstream: upstreamFs(t, n => n >= H8[0] && n <= H8[1]),
            gateway,
            mode: 'persist'
        })
        await expect(read(1015, 1035)).rejects.toThrow('1030 == 1020')
        await settle()
        expect(rawLines(rawFs, '20261128/8.lz4')).toHaveLength(10)
        await expect(read(1020, 1035)).rejects.toThrow('1030 == 1020')
        expect(recovery.isRunning()).toBe(false)
    })

    it('in off mode fails on the gap and never asks the gateway', async () => {
        let t = truth(DAY)
        let gateway = await fakeGateway(t)
        let log = createLogger('test')
        let archive = new FallbackArchive({
            upstream: new HyperliquidArchive(upstreamFs(t, n => n >= H8[0] && n <= H8[1]) as any, log),
            mode: 'off',
            log
        })
        let read = async () => {
            for await (let _ of archive.getRawBlocks({from: 1015, to: 1035})) {}
        }
        await expect(read()).rejects.toThrow('1030 == 1020')
        expect(gateway.subscriptions).toEqual([])
    })
})


describe('fills rescue helpers', () => {
    it('reads the hour of local_time', () => {
        expect(hourOf('2026-11-28T08:00:00.123456789')).toEqual({date: '20261128', hour: 8})
    })

    it('ignores local_time when comparing lines', () => {
        expect(normalize(line(5, ['20261128', 8], 'upstream'))).toBe(normalize(line(5, ['20261128', 8], 'gateway')))
    })

    it('refuses to merge a block that differs from the stored one', () => {
        let base = [line(1, ['20261128', 8], 'upstream'), line(2, ['20261128', 8], 'upstream')]
        let bad = line(2, ['20261128', 8], 'gateway').replace('"events":[]', '"events":[["0x00",{}]]')
        expect(() => merge(base, [bad], 2, 'p')).toThrow('already holds block 2')
    })

    it('refuses a merged file with a hole', () => {
        let base = [line(1, ['20261128', 8], 'upstream')]
        expect(() => merge(base, [line(3, ['20261128', 8], 'gateway')], 3, 'p')).toThrow('not be contiguous')
    })

    it('merges a rescued span into a file that has another hole', () => {
        let base = [1, 2, 5, 6, 8].map(n => line(n, ['20261128', 8], 'upstream'))
        let merged = merge(base, [3, 4].map(n => line(n, ['20261128', 8], 'gateway')), 3, 'p')
        expect(merged.map(l => JSON.parse(l).block_number)).toEqual([1, 2, 3, 4, 5, 6, 8])
    })
})
