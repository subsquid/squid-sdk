import {createLogger} from '@subsquid/logger'
import * as lz4 from 'lz4'
import {describe, expect, it} from 'vitest'
import {HyperliquidArchive} from './archive'


const BLOCKS_PER_FILE = 10


/**
 * A fake `hourly/` tree: date folder -> hours present. Blocks are numbered in (date, hour)
 * order, BLOCKS_PER_FILE per file, starting at 1000. Listings come back in lexicographic
 * order, as S3 returns them, so `10.lz4` precedes `7.lz4`.
 */
function fakeFs(tree: Record<string, number[]>, holes: Record<string, {skip?: number, inside?: [number, number]}> = {}) {
    let files = new Map<string, Buffer>()
    let reads: string[] = []
    let ranges = new Map<string, [number, number]>()
    let next = 1000
    for (let date of Object.keys(tree).sort()) {
        for (let hour of [...tree[date]].sort((a, b) => a - b)) {
            let hole = holes[`${date}/${hour}.lz4`] ?? {}
            next += hole.skip ?? 0
            let first = next
            let lines = []
            for (let i = 0; i < BLOCKS_PER_FILE; i++) {
                if (hole.inside && i == hole.inside[0]) next += hole.inside[1]
                lines.push(JSON.stringify({
                    local_time: '2026-11-28T00:00:00.000000000',
                    block_time: '2026-11-28T00:00:00.000000000',
                    block_number: next++,
                    events: []
                }))
            }
            files.set(`${date}/${hour}.lz4`, lz4.encode(Buffer.from(lines.join('\n') + '\n')))
            ranges.set(`${date}/${hour}.lz4`, [first, next - 1])
        }
    }
    let fs: any = {
        cd() { return fs },
        async ls(date?: string) {
            if (date == null) return Object.keys(tree).sort()
            return tree[date].map(h => `${h}.lz4`).sort()
        },
        abs(path: string) {
            return `s3://bucket/hourly/${path}`
        },
        async readFile(path: string) {
            reads.push(path)
            let content = files.get(path)
            if (content == null) throw new Error(`NoSuchKey: ${path}`)
            return content
        }
    }
    return {fs, reads, range: (path: string) => ranges.get(path)!}
}


async function read(fs: any, from: number, to: number): Promise<number[]> {
    let archive = new HyperliquidArchive(fs, createLogger('test'))
    let out: number[] = []
    for await (let batch of archive.getRawBlocks({from, to})) {
        out.push(...batch.map(b => b.block_number))
    }
    return out
}


function blocks(from: number, to: number) {
    return Array.from({length: to - from + 1}, (_, i) => from + i)
}


const DAY = Array.from({length: 24}, (_, i) => i)


describe('HyperliquidArchive cold start', () => {
    it('finds a block in a full middle day and reads on in hour order', async () => {
        let {fs, range} = fakeFs({'20261126': [20, 21, 22, 23], '20261127': DAY, '20261128': [0, 1, 2]})
        let [first] = range('20261127/9.lz4')
        let to = range('20261127/11.lz4')[0] + 2
        expect(await read(fs, first + 3, to)).toEqual(blocks(first + 3, to))
    })

    it('finds a block in a partial last day that lists 10.lz4 before 7.lz4', async () => {
        let {fs, range} = fakeFs({'20261105': [9, 10, 11], '20261128': [7, 8, 9, 10]})
        let [first] = range('20261128/7.lz4')
        let to = range('20261128/10.lz4')[1]
        expect(await read(fs, first + 5, to)).toEqual(blocks(first + 5, to))
    })

    it('finds a block in an early hour of the partial last day', async () => {
        let {fs, range} = fakeFs({'20261127': DAY, '20261128': DAY, '20261129': blocks(0, 13)})
        let [first] = range('20261129/3.lz4')
        expect(await read(fs, first, first + 4)).toEqual(blocks(first, first + 4))
    })

    it('finds a block in a late hour of the partial first day', async () => {
        let {fs, range} = fakeFs({'20261127': [8, 9, 10, 11, 12, 13], '20261128': DAY, '20261129': [0]})
        let [first] = range('20261127/9.lz4')
        expect(await read(fs, first + 1, first + 3)).toEqual(blocks(first + 1, first + 3))
    })

    it('finds a block in a bucket with a single date folder', async () => {
        let {fs, range} = fakeFs({'20261128': [7, 8, 9, 10]})
        let [first, last] = range('20261128/10.lz4')
        expect(await read(fs, first + 2, last)).toEqual(blocks(first + 2, last))
    })

    it('finds a block in a middle date folder that lacks an hour', async () => {
        // the number of files in the last folder moves the search path; some paths probe 20261128/8.lz4
        let noEight = DAY.filter(h => h != 8)
        for (let lastHours = 1; lastHours <= 24; lastHours++) {
            let {fs, range, reads} = fakeFs({'20261127': DAY, '20261128': noEight, '20261129': DAY, '20261130': DAY.slice(0, lastHours)})
            for (let path of [...noEight.map(h => `20261128/${h}.lz4`), ...DAY.map(h => `20261129/${h}.lz4`)]) {
                let [first] = range(path)
                expect(await read(fs, first + 1, first + 3)).toEqual(blocks(first + 1, first + 3))
            }
            expect(reads).not.toContain('20261128/8.lz4')
        }
    })

    it('yields nothing for a block past the last file', async () => {
        let {fs, range} = fakeFs({'20261127': DAY, '20261128': [0, 1, 2]})
        let [, last] = range('20261128/2.lz4')
        expect(await read(fs, last + 1, last + 5)).toEqual([])
    })
})


describe('HyperliquidArchive gaps and the end of the data', () => {
    it('fails when the next hour starts past the expected block', async () => {
        let {fs, range} = fakeFs({'20261128': [6, 7, 9, 10]}, {'20261128/9.lz4': {skip: 25}})
        let [first] = range('20261128/7.lz4')
        let [resume] = range('20261128/9.lz4')
        await expect(read(fs, first, resume + 3)).rejects.toThrow(`${resume} == ${resume - 25}`)
    })

    it('fails on a jump inside an hourly file', async () => {
        let {fs, range} = fakeFs({'20261105': [8, 9, 10]}, {'20261105/9.lz4': {inside: [4, 7]}})
        let [first, last] = range('20261105/9.lz4')
        await expect(read(fs, first, last)).rejects.toThrow(`${first + 4 + 7} == ${first + 4}`)
    })

    it('ends without an error after the last file', async () => {
        let {fs, range} = fakeFs({'20261128': [6, 7]})
        let [first] = range('20261128/6.lz4')
        let [, last] = range('20261128/7.lz4')
        expect(await read(fs, first, last + 100)).toEqual(blocks(first, last))
    })
})
