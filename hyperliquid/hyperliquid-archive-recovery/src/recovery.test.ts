import {createLogger} from '@subsquid/logger'
import {Registry} from 'prom-client'
import {describe, expect, it} from 'vitest'
import {RecoveryValidationError} from './errors'
import {RecoveryMetrics} from './metrics'
import {PatchStore} from './patches'
import {Recovery, RecoveryJobSpec} from './recovery'
import {LayeredReader, parseBlockRange} from './layered'


const MIN = 60_000


function setup(options: {endDelayMs?: number, retryDelayMs?: number} = {}) {
    let clock = {t: 0}
    let registry = new Registry()
    let recovery = new Recovery({
        endDelayMs: options.endDelayMs ?? 60 * MIN,
        retryDelayMs: options.retryDelayMs ?? 5 * MIN,
        metrics: new RecoveryMetrics(registry),
        log: createLogger('test'),
        now: () => clock.t
    })
    return {clock, recovery, registry}
}


function job(spec: Partial<RecoveryJobSpec> & {result?: () => Promise<number | undefined>}) {
    let runs = 0
    let release!: () => void
    let gate = new Promise<void>(resolve => release = resolve)
    let s: RecoveryJobSpec = {
        trigger: spec.trigger ?? 'gap',
        from: spec.from ?? 100,
        to: spec.to,
        run: async () => {
            runs += 1
            await gate
            return spec.result ? spec.result() : spec.to
        }
    }
    return {spec: s, runs: () => runs, release}
}


const tick = () => new Promise(resolve => setTimeout(resolve, 0))


async function metric(registry: Registry, name: string) {
    let m = await registry.getSingleMetric(name)!.get()
    return m.values.filter(v => v.value > 0).map(v => ({...v.labels, value: v.value}))
}


describe('Recovery', () => {
    it('starts a gap job at once and reports it running until it ends', async () => {
        let {recovery, registry} = setup()
        let j = job({from: 100, to: 199})
        expect(recovery.request(j.spec)).toBe('started')
        expect(recovery.request(j.spec)).toBe('running')
        j.release()
        await tick()
        expect(j.runs()).toBe(1)
        expect(recovery.request(j.spec)).toBe('done')
        expect(await metric(registry, 'sqd_hl_fallback_jobs_total')).toEqual([
            {trigger: 'gap', result: 'started', value: 1},
            {trigger: 'gap', result: 'succeeded', value: 1}
        ])
    })

    it('waits out the delay before rescuing a missing next file', async () => {
        let {clock, recovery} = setup({endDelayMs: 60 * MIN})
        let j = job({trigger: 'end', from: 100, result: async () => 150})
        clock.t = 30 * MIN
        recovery.noteUpstreamBlock(99)
        clock.t = 80 * MIN
        expect(recovery.request(j.spec)).toBe('waiting')
        clock.t = 90 * MIN
        expect(recovery.request(j.spec)).toBe('started')
        j.release()
        await tick()
        // the stored part is done, the rest may be rescued by the next job
        expect(recovery.request({...j.spec, from: 140})).toBe('done')
        expect(recovery.request({...j.spec, from: 151})).toBe('started')
    })

    it('does not count an old block as upstream progress', () => {
        let {clock, recovery} = setup({endDelayMs: 60 * MIN})
        recovery.noteUpstreamBlock(99)
        clock.t = 61 * MIN
        recovery.noteUpstreamBlock(50)
        expect(recovery.request(job({trigger: 'end', from: 100}).spec)).toBe('started')
    })

    it('retries a failed job after the retry delay', async () => {
        let {clock, recovery, registry} = setup({retryDelayMs: 5 * MIN})
        let j = job({from: 100, to: 199, result: async () => { throw new Error('gateway down') }})
        recovery.request(j.spec)
        j.release()
        await tick()
        expect(recovery.request(j.spec)).toBe('waiting')
        clock.t = 6 * MIN
        expect(recovery.request(j.spec)).toBe('started')
        expect(await metric(registry, 'sqd_hl_fallback_jobs_total')).toContainEqual(
            {trigger: 'gap', result: 'failed', value: 1}
        )
    })

    it('keeps failing requests for a range whose rescue failed validation', async () => {
        let {clock, recovery, registry} = setup()
        let j = job({from: 100, to: 199, result: async () => { throw new RecoveryValidationError('overlap differs') }})
        recovery.request(j.spec)
        j.release()
        await tick()
        clock.t = 600 * MIN
        expect(() => recovery.request(j.spec)).toThrow('overlap differs')
        expect(() => recovery.request({...j.spec, from: 150})).toThrow('overlap differs')
        expect(recovery.request({...j.spec, from: 250, to: 260})).toBe('started')
        expect(await metric(registry, 'sqd_hl_fallback_jobs_total')).toContainEqual(
            {trigger: 'gap', result: 'invalid', value: 1}
        )
    })
})


describe('Recovery, several invalid ranges', () => {
    it('keeps every range that failed validation failed', async () => {
        let {recovery} = setup()
        let a = job({from: 100, to: 199, result: async () => { throw new RecoveryValidationError('A differs') }})
        recovery.request(a.spec)
        a.release()
        await tick()
        let b = job({from: 300, to: 399, result: async () => { throw new RecoveryValidationError('B differs') }})
        recovery.request(b.spec)
        b.release()
        await tick()
        let c = job({from: 500, to: 599, result: async () => { throw new Error('gateway down') }})
        recovery.request(c.spec)
        c.release()
        await tick()
        expect(() => recovery.request(a.spec)).toThrow('A differs')
        expect(() => recovery.request(b.spec)).toThrow('B differs')
        expect(recovery.request(c.spec)).toBe('waiting')
    })

    it('holds back every range whose rescue failed, not just the latest', async () => {
        let {clock, recovery} = setup({retryDelayMs: 5 * MIN})
        let a = job({from: 100, to: 199, result: async () => { throw new Error('gateway down') }})
        recovery.request(a.spec)
        a.release()
        await tick()
        clock.t = 1 * MIN
        let b = job({from: 300, to: 399, result: async () => { throw new Error('gateway down') }})
        recovery.request(b.spec)
        b.release()
        await tick()
        clock.t = 2 * MIN
        expect(recovery.request(a.spec)).toBe('waiting')
        expect(recovery.request(b.spec)).toBe('waiting')
        clock.t = 5 * MIN
        expect(recovery.request(a.spec)).toBe('started')
    })
})


describe('PatchStore', () => {
    function fakeFs(corrupt = false) {
        let files = new Map<string, Buffer>()
        let fs: any = {
            abs: (p: string) => `s3://raw/${p}`,
            async ls(dir?: string) {
                let prefix = dir ? dir + '/' : ''
                return [...files.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))
            },
            async write(p: string, c: Buffer) { files.set(p, corrupt ? Buffer.from('x') : c) },
            async delete(p: string) { files.delete(p) },
            async readFile(p: string) { return files.get(p)! }
        }
        return {fs, files}
    }

    it('stores, reads back and reports the hash', async () => {
        let {fs} = fakeFs()
        let store = new PatchStore(fs, createLogger('test'))
        let stored = await store.put('20261128/8.lz4', Buffer.from('abc'))
        expect(stored).toEqual({
            path: 's3://raw/20261128/8.lz4',
            bytes: 3,
            sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
        })
        expect(await store.exists('20261128/8.lz4')).toBe(true)
        expect(await store.exists('20261128/9.lz4')).toBe(false)
    })

    it('fails validation when the read-back differs', async () => {
        let {fs, files} = fakeFs(true)
        let store = new PatchStore(fs, createLogger('test'))
        await expect(store.put('a/1.lz4', Buffer.from('abc'))).rejects.toThrow(RecoveryValidationError)
        expect(files.size).toBe(0)
    })

    it('removes an upload whose read-back fails', async () => {
        let {fs, files} = fakeFs()
        let store = new PatchStore(fs, createLogger('test'))
        fs.readFile = async () => { throw new Error('timeout') }
        await expect(store.put('a/1.lz4', Buffer.from('abc'))).rejects.toThrow('timeout')
        expect(files.size).toBe(0)
    })

    it('restores the object it replaced when the read-back differs', async () => {
        let {fs, files} = fakeFs(true)
        let store = new PatchStore(fs, createLogger('test'))
        let write = fs.write
        let writes = 0
        fs.write = async (p: string, c: Buffer) => {
            // the upload is corrupted, the restore is not
            if (writes++ == 0) return write(p, c)
            files.set(p, c)
        }
        await expect(store.put('a/1.lz4', Buffer.from('abcd'), Buffer.from('abc'))).rejects.toThrow(RecoveryValidationError)
        expect(files.get('a/1.lz4')!.toString()).toBe('abc')
    })
})


describe('LayeredReader', () => {
    it('closes the bucket readers when the consumer stops early', async () => {
        let closed: string[] = []
        function source(name: string, from: number, until: number) {
            return {
                async *read(start: number, to: number): AsyncGenerator<number[], any> {
                    try {
                        for (let n = Math.max(start, from); n <= Math.min(to, until); n++) yield [n]
                        return until < to ? {kind: 'gap', next: until + 1, until: until + 5, before: name, after: name} : undefined
                    } finally {
                        closed.push(name)
                    }
                }
            }
        }
        let reader = new LayeredReader<number, string>({
            mode: 'serve',
            upstream: source('upstream', 0, 10),
            raw: source('raw', 11, 15),
            rescue: () => { throw new Error('not reached') },
            recovery: {noteUpstreamBlock() {}} as any,
            numberOf: n => n,
            log: createLogger('test')
        })
        for await (let batch of reader.read(0, 100)) {
            if (batch[0] == 12) break
        }
        expect(closed).toEqual(['upstream', 'raw'])
    })
})


describe('LayeredReader, declared lost ranges', () => {
    /**
     * A bucket holding `blocks`; a read stops at the first missing one
     */
    function bucket(blocks: number[]) {
        let have = new Set(blocks)
        let last = Math.max(...blocks)
        return {
            async *read(from: number, to: number): AsyncGenerator<number[], any> {
                let n = from
                while (n <= to && have.has(n)) yield [n++]
                if (n > to) return
                if (n > last) return {kind: 'end', next: n, before: 'f'}
                let until = n
                while (!have.has(until + 1)) until++
                return {kind: 'gap', next: n, until, before: 'f', after: 'f'}
            }
        }
    }

    function reader(upstream: number[], options: {skip?: string[], raw?: number[], mode?: 'off' | 'serve'} = {}) {
        let mode = options.mode ?? 'off'
        return new LayeredReader<number, string>({
            mode,
            upstream: bucket(upstream),
            raw: options.raw ? bucket(options.raw) : undefined,
            rescue: mode === 'off' ? undefined : (() => { throw new Error('not reached') }) as any,
            recovery: mode === 'off' ? undefined : {noteUpstreamBlock() {}, request: () => 'waiting'} as any,
            skip: options.skip?.map(parseBlockRange),
            numberOf: n => n,
            log: createLogger('test')
        })
    }

    async function read(r: LayeredReader<number, string>, from: number, to: number) {
        let out: number[] = []
        for await (let batch of r.read(from, to)) out.push(...batch)
        return out
    }

    const UPSTREAM = [...range(1, 10), ...range(21, 30)]

    it('fails on the gap without a declaration', async () => {
        await expect(read(reader(UPSTREAM), 1, 30)).rejects.toThrow()
    })

    it('passes over a gap declared lost', async () => {
        expect(await read(reader(UPSTREAM, {skip: ['11-20']}), 1, 30)).toEqual([...range(1, 10), ...range(21, 30)])
    })

    it('passes over it when the request starts inside it', async () => {
        expect(await read(reader(UPSTREAM, {skip: ['11-20']}), 15, 25)).toEqual(range(21, 25))
    })

    it('ends a request that stops inside it', async () => {
        expect(await read(reader(UPSTREAM, {skip: ['11-20']}), 5, 15)).toEqual(range(5, 10))
    })

    it('still fails on a gap that reaches past the declared range', async () => {
        await expect(read(reader(UPSTREAM, {skip: ['11-19']}), 1, 30)).rejects.toThrow()
        await expect(read(reader(UPSTREAM, {skip: ['12-20']}), 1, 30)).rejects.toThrow()
    })

    it('reads the raw bucket before passing over', async () => {
        let r = reader(UPSTREAM, {skip: ['11-20'], raw: range(11, 14), mode: 'serve'})
        expect(await read(r, 1, 30)).toEqual(range(1, 30).filter(n => n <= 14 || n >= 21))
    })

    it('serves a later part of the declared range that the raw bucket holds', async () => {
        let r = reader(UPSTREAM, {skip: ['11-20'], raw: range(15, 20), mode: 'serve'})
        expect(await read(r, 1, 30)).toEqual(range(1, 30).filter(n => n <= 10 || n >= 15))
    })

    it('never passes over the end of the data', async () => {
        expect(await read(reader(range(1, 10), {skip: ['11-20']}), 1, 30)).toEqual(range(1, 10))
    })

    it('rejects malformed ranges', () => {
        expect(() => parseBlockRange('20-11')).toThrow()
        expect(() => parseBlockRange('11..20')).toThrow()
        expect(parseBlockRange(' 1245740001-1245750000 ')).toEqual({from: 1245740001, to: 1245750000})
    })
})


function range(from: number, to: number): number[] {
    return Array.from({length: to - from + 1}, (_, i) => from + i)
}
