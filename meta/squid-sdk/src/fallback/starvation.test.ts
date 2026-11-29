import {describe, expect, it} from 'vitest'

import {StarvationWindow} from './starvation'

// Windows that open at t=0 with the frontier at 1000 and the reference at 2000, on a chain making
// 10 blocks/s. Each `judge` comes after 200 s of waiting on the source, with an instant consumer.
const rules = {headroom: 2, slowdownGraceMs: 900_000, paceShown: true}

function window(slowMs = 0): StarvationWindow {
    let w = new StarvationWindow(0, 1000, 2000, slowMs)
    w.add(200_000, 0)
    return w
}

describe('StarvationWindow', () => {
    it('adds up waiting and consumer time, and is due past the limit', () => {
        let w = new StarvationWindow(0, 0, 0)
        w.add(100_000, 5000)
        w.add(80_000, 5000)
        expect([w.waitMs, w.consumerMs]).toEqual([180_000, 10_000])
        expect(w.due(180_000)).toBe(false)
        w.add(1, 0)
        expect(w.due(180_000)).toBe(true)
    })

    it.each([
        // name, frontier advance, slowMs so far, rules, outcome, slowMs for the next window
        ['a source faster than the chain passes', 3000, 100_000, rules, 'passed', 0],
        ['a slower one is allowed a slowdown', 1000, 0, rules, 'slowdown', 200_000],
        ['the slowdown adds up across windows', 1000, 600_000, rules, 'slowdown', 800_000],
        ['up to slowdownGraceMs exactly', 1000, 700_000, rules, 'slowdown', 900_000],
        ['until it is longer than slowdownGraceMs', 1000, 800_000, rules, 'too_slow', 1_000_000],
        ['no slowdown without blocks', 0, 0, rules, 'too_slow', 200_000],
        [
            'no slowdown without the pace shown on the stream',
            1000,
            0,
            {...rules, paceShown: false},
            'too_slow',
            200_000,
        ],
        ['no slowdown with slowdownGraceMs: 0', 1000, 0, {...rules, slowdownGraceMs: 0}, 'too_slow', 200_000],
    ] as const)('%s', (_n, advance, slowMs, r, outcome, nextSlowMs) => {
        let j = window(slowMs).judge(200_000, 1000 + advance, 4000, r)
        expect(j.outcome).toBe(outcome)
        expect(j.slowMs).toBe(nextSlowMs)
        expect(j.supplyRate).toBe(advance / 200_000)
    })

    it('judges with the consumer time and the headroom', () => {
        // 3000 blocks in 200 s of waiting (15/s, 1.5x the chain), the consumer at 2x: too slow.
        let w = new StarvationWindow(0, 1000, 2000)
        w.add(200_000, 150_000)
        let j = w.judge(350_000, 4000, 5500, {...rules, paceShown: false})
        expect(j.outcome).toBe('too_slow')
        expect(j.pace.shortfall).toBe('too_slow_for_pipeline')
        expect(j.pace.consumerTooSlow).toBe(false)
        expect(j.pace.headroom).toBe(2)
    })
})
