import {describe, expect, it} from 'vitest'

import {ReclaimBackoff, afterTooSlow} from './reclaim'

const MIN = 60_000

describe('ReclaimBackoff', () => {
    it('keeps the source away for the base delay after a first failure', () => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        expect(b.keptAway(0)).toBe(false)
        expect(b.fail(0.001, 1000)).toBe(MIN)
        expect(b.keptAway(1000 + MIN - 1)).toBe(true)
        expect(b.keptAway(1000 + MIN)).toBe(false)
        expect(b.supplyRate).toBe(0.001)
    })

    it('doubles the delay on repeats, up to the cap', () => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        let delays = Array.from({length: 7}, (_, k) => {
            b.takenBack(k * 1000)
            return b.fail(0, k * 1000 + 1)
        })
        expect(delays).toEqual([1, 2, 4, 8, 16, 16, 16].map((f) => f * MIN))
    })

    it('stays a number however often the source fails, also with a zero base delay', () => {
        for (let [base, max] of [
            [0, 0],
            [0, MIN],
            [MIN, 16 * MIN],
        ]) {
            let b = new ReclaimBackoff(base, max)
            let delays = Array.from({length: 1100}, (_, k) => {
                b.takenBack(k * 1000)
                return b.fail(0, k * 1000 + 1)
            })
            expect(delays.every(Number.isFinite)).toBe(true)
            expect(delays[delays.length - 1]).toBe(Math.min(max, base * 16))
            expect(b.keptAway(1_100_000 + Math.min(max, base * 16) + 1)).toBe(false)
        }
    })

    it.each([
        ['a cap between two doublings', 5 * MIN, [1, 2, 4, 5, 5]],
        ['a cap at the base delay', MIN, [1, 1, 1, 1, 1]],
        ['a cap below the base delay', MIN / 2, [0.5, 0.5, 0.5, 0.5, 0.5]],
    ])('never keeps the source away longer than the cap: %s', (_n, maxMs, factors) => {
        let b = new ReclaimBackoff(MIN, maxMs)
        let delays = factors.map((_, k) => {
            b.takenBack(k * 1000)
            return b.fail(0, k * 1000 + 1)
        })
        expect(delays).toEqual(factors.map((f) => f * MIN))
    })

    it.each([
        // name, earlier windows found too slow [since, judged at], the failing window's since,
        // the second failure's delay. Taken back at 0; the failing window is judged 20 s after it opened.
        ['a spell longer than the delay forgives', [], 61_000, MIN],
        ['a spell as long as the delay does not', [], 60_000, 2 * MIN],
        ['a window found too slow breaks the spell where it began', [[30_000, 50_000]], 80_000, 2 * MIN],
        ['the longest spell counts, not the last', [[70_000, 80_000]], 100_000, MIN],
        ['a new spell starts when that window was judged', [[10_000, 20_000]], 70_000, 2 * MIN],
        ['and is long enough after it', [[10_000, 20_000]], 85_000, MIN],
    ] as [string, [number, number][], number, number][])('%s', (_n, slow, failingSince, delay) => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        b.fail(0, -1) // the first failure, kept away for MIN
        b.takenBack(0)
        for (let [since, at] of slow) b.foundSlow(since, at)
        b.foundSlow(failingSince, failingSince + 20_000) // the failing window, as the stream reports it
        expect(b.fail(0, failingSince + 20_000)).toBe(delay)
    })

    it('does not carry a spell over a failure', () => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        b.takenBack(0)
        b.foundSlow(100_000, 110_000) // a 100 s spell, then a first failure
        expect(b.fail(0, 110_000)).toBe(MIN)
        b.takenBack(170_000)
        b.foundSlow(171_000, 181_000) // taken back, slow again at once: a repeat
        expect(b.fail(0, 181_000)).toBe(2 * MIN)
    })

    it('starts the spell again when taken back', () => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        b.fail(0, 0)
        b.takenBack(100_000) // taken back late: only from here on
        b.foundSlow(150_000, 160_000)
        expect(b.fail(0, 200_000)).toBe(2 * MIN)
    })

    it('stays away no longer once released', () => {
        let b = new ReclaimBackoff(MIN, 16 * MIN)
        b.fail(0, 0)
        b.release(10)
        expect(b.keptAway(10)).toBe(false)
    })

    it('takes the source back at once with a base delay of 0', () => {
        let b = new ReclaimBackoff(0, 0)
        expect(b.fail(0, 0)).toBe(0)
        expect(b.keptAway(0)).toBe(false)
    })
})

describe('afterTooSlow', () => {
    let keptAwayWith = (rate: number | undefined, until = 1000) => {
        let b = new ReclaimBackoff(until, 16 * until)
        if (rate != null) b.fail(rate, 0)
        return b
    }

    it.each([
        ['another source is not kept away', [[1, keptAwayWith(undefined)]], {kind: 'fail_over'}],
        [
            'one of several is not kept away',
            [
                [1, keptAwayWith(5)],
                [2, keptAwayWith(undefined)],
            ],
            {kind: 'fail_over'},
        ],
        [
            'all kept away, one was faster',
            [
                [1, keptAwayWith(1)],
                [2, keptAwayWith(3)],
            ],
            {kind: 'back_to', index: 2},
        ],
        [
            'all kept away, the fastest of several',
            [
                [1, keptAwayWith(4)],
                [2, keptAwayWith(3)],
            ],
            {kind: 'back_to', index: 1},
        ],
        [
            'all kept away, the fastest, not the first faster',
            [
                [1, keptAwayWith(3)],
                [2, keptAwayWith(4)],
            ],
            {kind: 'back_to', index: 2},
        ],
        [
            'all kept away, none faster',
            [
                [1, keptAwayWith(1)],
                [2, keptAwayWith(2)],
            ],
            {kind: 'no_better_source'},
        ],
        ['all kept away, one as fast', [[1, keptAwayWith(2)]], {kind: 'no_better_source'}],
        ['no other source', [], {kind: 'no_better_source'}],
    ] as [string, [number, ReclaimBackoff][], unknown][])('%s', (_n, others, expected) => {
        let list = others.map(([index, backoff]) => ({index, backoff}))
        expect(afterTooSlow(list, 2, 500)).toEqual(expected)
    })
})
