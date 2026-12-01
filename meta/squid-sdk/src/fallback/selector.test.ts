import {describe, expect, it} from 'vitest'

import {SourceHealth} from './health'
import {resolvePolicy} from './policy'
import type {Health} from './policy'
import {SwitchUpProbation} from './probation'
import {ReclaimBackoff} from './reclaim'
import {Selector, Sweep, passedOver} from './selector'

// Sources in the given states; `unknown` is the state of a fresh source.
function selector(states: ('healthy' | 'unhealthy' | 'unknown')[]) {
    let policy = resolvePolicy({livenessRecoverThreshold: 1, cooldownMs: 1_000_000, clock: () => 0})
    let health = states.map((state) => {
        let h = new SourceHealth(policy, false)
        if (state === 'healthy') h.onLivenessPass()
        if (state === 'unhealthy') h.onStreamError()
        expect(h.state).toBe(state)
        return h
    })
    return new Selector(health)
}

describe('Selector.pickForFailover', () => {
    it.each([
        ['the first healthy source', ['healthy', 'healthy'], [], 0],
        ['an unknown source, optimistically', ['unknown', 'healthy'], [], 0],
        ['past an unhealthy one', ['unhealthy', 'unknown'], [], 1],
        ['past skipped ones', ['healthy', 'healthy', 'unknown'], [0, 1], 2],
        ['nothing when all are unhealthy or skipped', ['unhealthy', 'healthy'], [1], undefined],
        ['nothing without sources', [], [], undefined],
    ] as const)('picks %s', (_n, states, skip, expected) => {
        expect(selector([...states]).pickForFailover(new Set(skip))).toBe(expected)
    })

    it('skips nothing without a set', () => {
        expect(selector(['unhealthy', 'healthy']).pickForFailover()).toBe(1)
    })
})

describe('Selector.pick', () => {
    it.each([
        ['the first eligible source when none is kept away', ['healthy', 'healthy'], [], [], 0],
        ['past a kept-away source', ['healthy', 'healthy'], [], [0], 1],
        ['past a kept-away and a skipped source', ['healthy', 'healthy', 'unknown'], [1], [0], 2],
        ['a kept-away source when it is the only eligible one', ['healthy', 'unhealthy'], [], [0], 0],
        ['a kept-away source when the others are skipped', ['healthy', 'healthy'], [1], [0], 0],
        ['the first of several kept-away sources then', ['unhealthy', 'healthy', 'healthy'], [], [1, 2], 1],
        ['nothing when nothing is eligible', ['unhealthy', 'healthy'], [1], [1], undefined],
    ] as const)('picks %s', (_n, states, skip, keptAway, expected) => {
        expect(selector([...states]).pick(new Set(skip), new Set(keptAway))).toBe(expected)
    })
})

describe('Selector.switchUpTarget', () => {
    let any = () => true
    it.each([
        ['the most-preferred healthy source above the active one', ['healthy', 'healthy', 'healthy'], 2, [], any, 0],
        ['never an unknown one', ['unknown', 'healthy', 'healthy'], 2, [], any, 1],
        ['never an unhealthy one', ['unhealthy', 'unknown', 'healthy'], 2, [], any, undefined],
        ['never a kept-away one', ['healthy', 'healthy', 'healthy'], 2, [0], any, 1],
        ['only one that can continue the stream', ['healthy', 'healthy', 'healthy'], 2, [], (i: number) => i === 1, 1],
        ['nothing below the active one', ['healthy', 'healthy', 'healthy'], 0, [], any, undefined],
        ['nothing when none can continue', ['healthy', 'healthy'], 1, [], () => false, undefined],
    ] as const)('takes %s', (_n, states, active, keptAway, canContinue, expected) => {
        expect(selector([...states]).switchUpTarget(active, new Set(keptAway), canContinue)).toBe(expected)
    })

    it('asks canContinue only about candidates', () => {
        let asked: number[] = []
        selector(['unhealthy', 'healthy', 'healthy', 'healthy']).switchUpTarget(3, new Set([1]), (i) => {
            asked.push(i)
            return false
        })
        expect(asked).toEqual([2])
    })
})

describe('Sweep', () => {
    it('skips the condemned and the passed-over sources', () => {
        let sweep = new Sweep()
        expect(sweep.skipping).toBe(false)
        sweep.exhausted.add(3)
        sweep.switchUpTo(2)
        expect([...sweep.skip()].sort()).toEqual([0, 1, 3])
        expect(sweep.skipping).toBe(true)
    })

    it('is skipping with passed-over sources only', () => {
        let sweep = new Sweep()
        sweep.switchUpTo(1)
        expect(sweep.exhausted.size).toBe(0)
        expect(sweep.skipping).toBe(true)
    })

    it('forgets everything when it ends', () => {
        let sweep = new Sweep()
        sweep.exhausted.add(3)
        sweep.switchUpTo(2)
        sweep.end()
        expect(sweep.skip().size).toBe(0)
        expect(sweep.skipping).toBe(false)
    })
})

describe('Selector.eligible', () => {
    it.each([
        ['healthy', true],
        ['unknown', true],
        ['unhealthy', false],
    ] as const)('%s: %s', (state, eligible) => {
        expect(selector([state]).eligible(0)).toBe(eligible)
    })
})

describe('passedOver', () => {
    function setup(states: Health[]) {
        let health = states.map((s) => {
            let h = new SourceHealth(resolvePolicy({cooldownMs: 1_000_000, livenessRecoverThreshold: 1}), false)
            if (s === 'healthy') h.onLivenessPass()
            if (s === 'unhealthy') h.onStreamError()
            return h
        })
        let slots = states.map(() => ({reclaim: new ReclaimBackoff(1000, 8000), probation: new SwitchUpProbation()}))
        return {slots, selector: new Selector(health)}
    }
    const opts = {skip: new Set<number>(), eager: true, probationMs: 10_000, now: 20_000}

    it('passes over the more-preferred sources still on probation while the last one is eligible', () => {
        let {slots, selector} = setup(['healthy', 'healthy', 'healthy'])
        slots[1].probation.observe(true, 0) // served by 20 s
        expect([...passedOver(slots, selector, {...opts, last: 2})]).toEqual([0])
    })

    it('passes over none for probation in a failover, or without eager switch-up', () => {
        let {slots, selector} = setup(['healthy', 'unhealthy'])
        expect([...passedOver(slots, selector, {...opts, last: 1})]).toEqual([]) // last is down
        let healthy = setup(['healthy', 'healthy'])
        expect([...passedOver(healthy.slots, healthy.selector, {...opts, last: 1, skip: new Set([1])})]).toEqual([])
        expect([...passedOver(healthy.slots, healthy.selector, {...opts, last: 1, eager: false})]).toEqual([])
    })

    it('always passes over a kept-away source', () => {
        let {slots, selector} = setup(['healthy', 'healthy'])
        slots[0].reclaim.fail(0, 20_000)
        expect([...passedOver(slots, selector, {...opts, last: undefined})]).toEqual([0])
    })
})
