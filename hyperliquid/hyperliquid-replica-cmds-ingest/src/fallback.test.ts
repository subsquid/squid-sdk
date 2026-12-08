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
import {FallbackArchive, FallbackMode, ReplicaRescue} from './fallback'
import {MemFs, replicaFile, replicaFs, replicaLine} from './testing/fixtures'


const LAST = 200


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


async function fakeGateway(tamper: (n: number, raw: string) => string = (_, raw) => raw): Promise<FakeGateway> {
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
        for (let n = from; n <= LAST; n++) {
            let raw = tamper(n, replicaLine(n))
            ws.send(`{"jsonrpc":"2.0","method":"gateway_blockReplicaCmdsNotification","params":{"subscription":"${id}","result":${raw}}}`)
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
    unitSize?: number
    skip?: {from: number, to: number}[]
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
        subscribe: 'gateway_blockReplicaCmdsSubscribe',
        notification: 'gateway_blockReplicaCmdsNotification',
        unsubscribe: 'gateway_blockReplicaCmdsUnsubscribe',
        blockNumber: r => r.height,
        silenceTimeoutMs: 500,
        maxFailures: 2,
        retryDelayMs: 10
    })
    let archive: FallbackArchive
    let rescue = new ReplicaRescue({
        upstream,
        raw,
        store: new PatchStore(rawFs as any, log),
        gateway,
        overlap: 3,
        unitSize: options.unitSize ?? 1000,
        known: (from, to) => archive.readKnown(from, to),
        metrics,
        log
    })
    archive = new FallbackArchive({upstream, raw, rescue, recovery, metrics, mode: options.mode ?? 'serve', skip: options.skip, log})

    let read = async (from: number, to: number) => {
        let out: number[] = []
        for await (let batch of archive.getRawBlocks({from, to})) out.push(...batch.map(b => b.height))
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


function heights(fs: MemFs, path: string): number[] {
    return decodeLines(fs.files.get(path)!).map(l => JSON.parse(l).height)
}


// session s1 ends at 40 and s2 starts at 71: blocks 41..70 are lost between the sessions
const SESSIONS: [string, string, number, number][] = [
    ['s1', 'd1', 1, 20], ['s1', 'd1', 21, 40], ['s2', 'd2', 71, 90], ['s2', 'd2', 91, 110]
]


describe('replica FallbackArchive', () => {
    it('rescues the blocks lost between two sessions, then serves them from the raw bucket', async () => {
        let gateway = await fakeGateway()
        let {read, settle, counter, rawFs} = await setup({upstream: replicaFs(SESSIONS), gateway, unitSize: 12})

        expect(await read(15, 100)).toEqual(range(15, 40))
        await settle()
        expect(await read(41, 100)).toEqual(range(41, 100))

        // in the session and date folder of the file before the hole, named by first block - 1
        expect([...rawFs.files.keys()]).toEqual(['s1/d1/40.lz4', 's1/d1/52.lz4', 's1/d1/64.lz4'])
        expect(heights(rawFs, 's1/d1/40.lz4')).toEqual(range(41, 52))
        expect(heights(rawFs, 's1/d1/64.lz4')).toEqual(range(65, 70))
        expect(decodeLines(rawFs.files.get('s1/d1/40.lz4')!)[0]).toBe(replicaLine(41))
        // lz4 frame as upstream's: FLG 0x64, BD 0x70
        expect(rawFs.files.get('s1/d1/40.lz4')!.subarray(0, 6).toString('hex')).toBe('04224d186470')
        // far side first (70 and the overlap 71..73), then from 38
        expect(gateway.subscriptions).toEqual([70, 38])
        expect(await counter('sqd_hl_fallback_blocks_total')).toEqual({raw: 30, gateway: 30})

        // a reader of the raw bucket alone sees the rescued files in order
        let rawOnly = new HyperliquidArchive(rawFs as any, createLogger('test'))
        let out: number[] = []
        for await (let batch of rawOnly.getRawBlocks({from: 41, to: 70})) out.push(...batch.map(b => b.height))
        expect(out).toEqual(range(41, 70))
    })

    it('rescues a one-block hole between files', async () => {
        // file 20 holds 21..39 only; file 40 starts at 41: block 40 is lost
        let gateway = await fakeGateway()
        let {read, settle, rawFs} = await setup({
            upstream: replicaFs([['s1', 'd1', 1, 20], ['s1', 'd1', 21, 39], ['s1', 'd1', 41, 60]]),
            gateway
        })
        expect(await read(30, 50)).toEqual(range(30, 39))
        await settle()
        expect(await read(40, 50)).toEqual(range(40, 50))
        expect(await read(30, 50)).toEqual(range(30, 50))
        expect([...rawFs.files.keys()]).toEqual(['s1/d1/39.lz4'])
    })

    it('rescues a file that ends early inside a session', async () => {
        let gateway = await fakeGateway()
        let {read, settle, rawFs} = await setup({
            upstream: replicaFs([['s1', 'd1', 1, 20], ['s1', 'd1', 21, 33], ['s1', 'd1', 41, 60]]),
            gateway
        })
        expect(await read(25, 50)).toEqual(range(25, 33))
        await settle()
        expect(await read(34, 50)).toEqual(range(34, 50))
        expect([...rawFs.files.keys()]).toEqual(['s1/d1/33.lz4'])
    })

    it('serves an earlier repair from the raw bucket without the gateway', async () => {
        let raw = replicaFs([['s1', 'd1', 41, 70]])
        let {read, counter} = await setup({upstream: replicaFs(SESSIONS), raw})
        expect(await read(30, 80)).toEqual(range(30, 80))
        expect(await counter('sqd_hl_fallback_blocks_total')).toEqual({raw: 30})
    })

    it('fails where a raw-bucket file does not chain onto upstream before it', async () => {
        let raw = replicaFs([['s1', 'd1', 41, 70]])
        let lines = decodeLines(raw.files.get('s1/d1/40.lz4')!)
        lines[0] = lines[0].replace(`"parent_round":${2 * 41 - 2}`, '"parent_round":7')
        raw.files.set('s1/d1/40.lz4', lz4.encode(Buffer.from(lines.join('\n') + '\n')))
        let {read} = await setup({upstream: replicaFs(SESSIONS), raw})
        await expect(read(30, 80)).rejects.toThrow('block 41: parent_round 7 does not follow round 80')
    })

    it('checks the chain onto a raw-bucket file when the next request starts on it', async () => {
        let raw = replicaFs([['s1', 'd1', 41, 70]])
        let lines = decodeLines(raw.files.get('s1/d1/40.lz4')!)
        lines[0] = lines[0].replace(`"parent_round":${2 * 41 - 2}`, '"parent_round":7')
        raw.files.set('s1/d1/40.lz4', lz4.encode(Buffer.from(lines.join('\n') + '\n')))
        let {read} = await setup({upstream: replicaFs(SESSIONS), raw})
        expect(await read(30, 40)).toEqual(range(30, 40))
        await expect(read(41, 80)).rejects.toThrow('block 41: parent_round 7 does not follow round 80')
    })

    it('fails where upstream after a raw-bucket file does not chain onto it', async () => {
        // the repair's last block has another round than the one upstream's next block names
        let raw = replicaFs([['s1', 'd1', 41, 70]])
        let lines = decodeLines(raw.files.get('s1/d1/40.lz4')!)
        lines[29] = lines[29].replace(`"round":${2 * 70},`, '"round":9,')
        raw.files.set('s1/d1/40.lz4', lz4.encode(Buffer.from(lines.join('\n') + '\n')))
        let {read} = await setup({upstream: replicaFs(SESSIONS), raw})
        await expect(read(30, 80)).rejects.toThrow('block 71: parent_round 140 does not follow round 9')
    })

    it('stores nothing when a gateway block differs from upstream', async () => {
        let gateway = await fakeGateway((n, raw) => n == 72 ? raw.replace('"Full":[]', '"Full":[ ]') : raw)
        let {read, settle, rawFs, counter} = await setup({upstream: replicaFs(SESSIONS), gateway})
        expect(await read(30, 80)).toEqual(range(30, 40))
        await settle()
        await expect(read(41, 80)).rejects.toThrow('gateway block 72 differs from upstream')
        expect(rawFs.files.size).toBe(0)
        expect(await counter('sqd_hl_fallback_jobs_total')).toEqual({'gap/started': 1, 'gap/invalid': 1})
    })

    it('stores nothing when the gateway breaks the parent_round chain', async () => {
        let gateway = await fakeGateway((n, raw) => n == 55 ? raw.replace(`"parent_round":${2 * 55 - 2}`, '"parent_round":1') : raw)
        let {read, settle, rawFs} = await setup({upstream: replicaFs(SESSIONS), gateway})
        await read(30, 80)
        await settle()
        await expect(read(41, 80)).rejects.toThrow(RecoveryValidationError)
        await expect(read(41, 80)).rejects.toThrow('block 55: parent_round 1 does not follow round 108')
        expect(rawFs.files.size).toBe(0)
    })

    it('stores nothing past a line whose height is null', async () => {
        let gateway = await fakeGateway((n, raw) => n == 50 ? raw.replace('"height":50', '"height":null') : raw)
        let {read, settle, rawFs, counter} = await setup({upstream: replicaFs(SESSIONS), gateway})
        await read(30, 80)
        await settle()
        expect(rawFs.files.size).toBe(0)
        expect(await counter('sqd_hl_fallback_jobs_total')).toEqual({'gap/started': 1, 'gap/failed': 1})
    })

    it('refuses to overwrite a file of the raw bucket', async () => {
        let gateway = await fakeGateway()
        let raw = new MemFs()
        raw.files.set('s1/d1/40.lz4', replicaFile(41, 45).subarray(0, 0))
        let {read, settle} = await setup({upstream: replicaFs(SESSIONS), raw, gateway})
        await read(30, 80)
        await settle()
        await expect(read(41, 80)).rejects.toThrow('s1/d1/40.lz4 already exists in the raw bucket with different content')
    })

    it('accepts its own earlier file when a rescue is retried', async () => {
        let gateway = await fakeGateway()
        let raw = new MemFs()
        // what an earlier, interrupted attempt stored: the first unit of 41..70
        raw.files.set('s1/d1/40.lz4', replicaFile(41, 52))
        let {read, settle, rawFs, counter} = await setup({upstream: replicaFs(SESSIONS), raw, gateway, unitSize: 12, mode: 'persist'})
        await expect(read(30, 80)).rejects.toThrow('71 == 41')
        await settle()
        expect([...rawFs.files.keys()]).toEqual(['s1/d1/40.lz4', 's1/d1/52.lz4', 's1/d1/64.lz4'])
        expect(await counter('sqd_hl_fallback_jobs_total')).toEqual({'gap/started': 1, 'gap/succeeded': 1})
    })

    it('rescues past the last file after the delay, in whole files, until upstream moves', async () => {
        let upstream = replicaFs([['s1', 'd1', 1, 20], ['s1', 'd1', 21, 40]])
        let gateway = await fakeGateway((n, raw) => {
            // a new session appears while the gateway streams
            if (n == 55) upstream.files.set('s2/d2/70.lz4', replicaFile(71, 90))
            return raw
        })
        let {read, settle, rawFs, recovery} = await setup({upstream, gateway, unitSize: 10, endDelayMs: 60 * 60_000})

        expect(await read(30, 100)).toEqual(range(30, 40))
        expect(await read(41, 100)).toEqual([])
        expect(recovery.isRunning()).toBe(false)
        ;(recovery as any).lastUpstreamProgress -= 61 * 60_000
        expect(await read(41, 100)).toEqual([])
        await settle()
        // the fake gateway sends at once, so s2 exists by the time 41..50 is stored: the rescue
        // stops there, and the partial 51..60 is not stored
        expect([...rawFs.files.keys()]).toEqual(['s1/d1/40.lz4'])
        expect(await read(41, 60)).toEqual(range(41, 50))
    })

    it('in persist mode rescues the range but keeps failing on the gap', async () => {
        let gateway = await fakeGateway()
        let {read, settle, rawFs} = await setup({upstream: replicaFs(SESSIONS), gateway, mode: 'persist'})
        await expect(read(30, 80)).rejects.toThrow('71 == 41')
        await settle()
        expect(heights(rawFs, 's1/d1/40.lz4')).toEqual(range(41, 70))
        await expect(read(41, 80)).rejects.toThrow('71 == 41')
    })

    it('in off mode fails on the gap and never asks the gateway', async () => {
        let gateway = await fakeGateway()
        let log = createLogger('test')
        let archive = new FallbackArchive({
            upstream: new HyperliquidArchive(replicaFs(SESSIONS) as any, log),
            mode: 'off',
            log
        })
        let read = async () => {
            for await (let _ of archive.getRawBlocks({from: 30, to: 80})) {}
        }
        await expect(read()).rejects.toThrow('71 == 41')
        expect(gateway.subscriptions).toEqual([])
    })

    it('passes over a range declared lost, in off mode, without asking the gateway', async () => {
        let gateway = await fakeGateway()
        let log = createLogger('test')
        let archive = new FallbackArchive({
            upstream: new HyperliquidArchive(replicaFs(SESSIONS) as any, log),
            mode: 'off',
            skip: [{from: 41, to: 70}],
            log
        })
        let read = async (from: number, to: number) => {
            let out: number[] = []
            for await (let batch of archive.getRawBlocks({from, to})) out.push(...batch.map(b => b.height))
            return out
        }
        // the parent_round chain breaks across the lost range; it is checked everywhere else
        expect(await read(30, 80)).toEqual([...range(30, 40), ...range(71, 80)])
        // the next request continues the chain checked across requests
        expect(await read(81, 95)).toEqual(range(81, 95))
        // a request that starts inside the lost range begins after it
        expect(await read(50, 72)).toEqual(range(71, 72))
        expect(gateway.subscriptions).toEqual([])
    })

    it('still fails on a gap the declared range does not cover', async () => {
        let log = createLogger('test')
        let archive = new FallbackArchive({
            upstream: new HyperliquidArchive(replicaFs(SESSIONS) as any, log),
            mode: 'off',
            skip: [{from: 41, to: 69}],
            log
        })
        let read = async () => {
            for await (let _ of archive.getRawBlocks({from: 30, to: 80})) {}
        }
        await expect(read()).rejects.toThrow('71 == 41')
    })

    it('rescues a hole next to a range declared lost, comparing only the blocks after it', async () => {
        // block 39 is declared lost; 41..70 is a hole the gateway still has
        let upstream = replicaFs([['s1', 'd1', 1, 38], ['s1', 'd1', 40, 40], ['s2', 'd2', 71, 110]])
        let gateway = await fakeGateway()
        let {read, settle, rawFs} = await setup({upstream, gateway, skip: [{from: 39, to: 39}]})
        await read(30, 80).catch(() => {})
        await settle()
        // the reference before the hole is block 40 alone, not 38 and 40 across the lost block
        expect(gateway.subscriptions).toEqual([70, 40])
        expect(heights(rawFs, 's1/d1/40.lz4')).toEqual(range(41, 70))
        expect(await read(30, 80)).toEqual([...range(30, 38), ...range(40, 80)])
    })
})
