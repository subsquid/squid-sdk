import type {Block as RawBlock} from '@subsquid/hyperliquid-replica-cmds-data'
import type {DataSource} from '@subsquid/util-internal-data-service'
import {describe, expect, it} from 'vitest'
import {Mapping} from './mapping'


function rawBlock(time: string): RawBlock {
    return {
        height: 1,
        block: {
            abci_block: {
                time,
                round: 2,
                parent_round: 1,
                proposer: '0x01',
                signed_action_bundles: [],
                hardfork: {version: 1, round: 1}
            },
            resps: {Full: []}
        }
    }
}


async function timestamp(time: string): Promise<number | undefined> {
    let inner = {
        async *getStream() {
            yield {blocks: [rawBlock(time)]}
        }
    } as unknown as DataSource<RawBlock>
    for await (let batch of new Mapping(inner).getStream({from: 1})) {
        return batch.blocks[0].timestamp
    }
    throw new Error('empty stream')
}


/**
 * `getTimezoneOffset()` on 2026-01-29, to check that the runtime has really switched zones:
 * otherwise a timezone test would pass without proving anything
 */
const ZONES = {UTC: 0, 'Asia/Kolkata': -330, 'America/St_Johns': 210}


async function inTimezone<T>(tz: keyof typeof ZONES, f: () => Promise<T>): Promise<T> {
    let prev = process.env.TZ
    process.env.TZ = tz
    try {
        expect(new Date(2026, 0, 29).getTimezoneOffset(), `TZ=${tz} has not taken effect`).toBe(ZONES[tz])
        return await f()
    } finally {
        if (prev === undefined) {
            // biome-ignore lint/performance/noDelete: assigning undefined would set TZ to "undefined"
            delete process.env.TZ
        } else {
            process.env.TZ = prev
        }
    }
}


describe('Mapping', () => {
    it.each([
        ['2025-11-08T03:43:29', 1762573409000],
        ['2025-11-08T03:43:29.065', 1762573409065],
        ['2025-11-08T03:43:29.065123456', 1762573409065],
        ['2025-11-08T03:43:29.065Z', 1762573409065],
        ['2025-11-08T09:13:29.065+05:30', 1762573409065],
    ])('stamps a block of %s with %d whatever the host timezone', async (time, ms) => {
        expect(await inTimezone('UTC', () => timestamp(time))).toBe(ms)
        expect(await inTimezone('Asia/Kolkata', () => timestamp(time))).toBe(ms)
        expect(await inTimezone('America/St_Johns', () => timestamp(time))).toBe(ms)
    })
})
