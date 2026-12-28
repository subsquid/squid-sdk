import {AssertionError} from 'node:assert'
import {describe, expect, it} from 'vitest'
import {mapRawBlock} from './mapping'


function timestamp(time: string): number {
    return mapRawBlock({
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
    }).header.timestamp
}


/**
 * `getTimezoneOffset()` on 2026-01-29, to check that the runtime has really switched zones:
 * otherwise a timezone test would pass without proving anything
 */
const ZONES = {UTC: 0, 'Asia/Kolkata': -330, 'America/St_Johns': 210}


function inTimezone<T>(tz: keyof typeof ZONES, f: () => T): T {
    let prev = process.env.TZ
    process.env.TZ = tz
    try {
        expect(new Date(2026, 0, 29).getTimezoneOffset(), `TZ=${tz} has not taken effect`).toBe(ZONES[tz])
        return f()
    } finally {
        if (prev === undefined) {
            // biome-ignore lint/performance/noDelete: assigning undefined would set TZ to "undefined"
            delete process.env.TZ
        } else {
            process.env.TZ = prev
        }
    }
}


const ZONELESS: [string, number][] = [
    ['2025-11-08T03:43:29', 1762573409000],
    ['2025-11-08T03:43:29.065', 1762573409065],
    ['2025-11-08T03:43:29.065123456', 1762573409065],
]


const ZONED: [string, number][] = [
    ['2025-11-08T03:43:29.065Z', 1762573409065],
    ['2025-11-08T09:13:29.065+05:30', 1762573409065],
    ['2025-11-08T00:13:29.065-03:30', 1762573409065],
]


describe('block timestamp', () => {
    it.each(ZONELESS)('reads a zone-less time %s as UTC', (time, ms) => {
        expect(inTimezone('UTC', () => timestamp(time))).toBe(ms)
    })

    it.each(ZONED)('keeps the zone of %s', (time, ms) => {
        expect(inTimezone('UTC', () => timestamp(time))).toBe(ms)
        expect(inTimezone('Asia/Kolkata', () => timestamp(time))).toBe(ms)
    })

    it.each(['not a time', '', '2025-11-08T25:00:00'])('rejects an invalid time %j', time => {
        expect(() => timestamp(time)).toThrow(AssertionError)
    })

    it.each(['Asia/Kolkata', 'America/St_Johns'] as const)('does not depend on the host timezone (TZ=%s)', tz => {
        for (let [time, ms] of [...ZONELESS, ...ZONED]) {
            expect(inTimezone(tz, () => timestamp(time)), time).toBe(ms)
        }
    })
})
