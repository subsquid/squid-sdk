import {describe, expect, it} from 'vitest'

import {classifyError} from './diagnostics'
import {SourceHealth} from './health'
import {resolvePolicy} from './policy'
import type {Health} from './policy'
import {SwitchUpProbation} from './probation'
import {ReclaimBackoff} from './reclaim'
import {Sweep, eligible, pick, sourcesToAvoid, switchUpCandidates} from './selection'

// The records of sources in the given states; `unknown` is the state of a fresh source.
function slots(states: ('healthy' | 'unhealthy' | 'unknown')[]) {
    let policy = resolvePolicy({livenessRecoverThreshold: 1, cooldownMs: 1_000_000, clock: () => 0})
    return states.map((state) => {
        let h = new SourceHealth(policy, false)
        if (state === 'healthy') h.onLivenessPass()
        if (state === 'unhealthy') h.onFailure(classifyError('stream', new Error('down')))
        expect(h.state).toBe(state)
        return {health: h, reclaim: new ReclaimBackoff(1000, 8000), probation: new SwitchUpProbation()}
    })
}

const none = new Set<number>()

describe('pick, nothing to avoid', () => {
    it.each([
        ['the first healthy source', ['healthy', 'healthy'], [], 0],
        ['an unknown source, optimistically', ['unknown', 'healthy'], [], 0],
        ['past an unhealthy one', ['unhealthy', 'unknown'], [], 1],
        ['past skipped ones', ['healthy', 'healthy', 'unknown'], [0, 1], 2],
        ['nothing when all are unhealthy or skipped', ['unhealthy', 'healthy'], [1], undefined],
        ['nothing without sources', [], [], undefined],
    ] as const)('picks %s', (_n, states, skip, expected) => {
        expect(pick(slots([...states]), new Set(skip), none)).toBe(expected)
    })
})

describe('pick', () => {
    it.each([
        ['the first eligible source when none is kept away', ['healthy', 'healthy'], [], [], 0],
        ['past a kept-away source', ['healthy', 'healthy'], [], [0], 1],
        ['past a kept-away and a skipped source', ['healthy', 'healthy', 'unknown'], [1], [0], 2],
        ['a kept-away source when it is the only eligible one', ['healthy', 'unhealthy'], [], [0], 0],
        ['a kept-away source when the others are skipped', ['healthy', 'healthy'], [1], [0], 0],
        ['the first of several kept-away sources then', ['unhealthy', 'healthy', 'healthy'], [], [1, 2], 1],
        ['nothing when nothing is eligible', ['unhealthy', 'healthy'], [1], [1], undefined],
    ] as const)('picks %s', (_n, states, skip, keptAway, expected) => {
        expect(pick(slots([...states]), new Set(skip), new Set(keptAway))).toBe(expected)
    })
})

describe('switchUpCandidates', () => {
    // The source kept away at `now = 0` (failed over for not delivering), if any.
    function candidates(states: ('healthy' | 'unhealthy' | 'unknown')[], active: number, away: number[] = []) {
        let s = slots(states)
        for (let i of away) s[i].reclaim.fail(0, 0)
        return switchUpCandidates(s, active, 0)
    }

    it.each([
        ['the healthy sources above the active one, most preferred first', ['healthy', 'healthy', 'healthy'], 2, [], [0, 1]],
        ['never an unknown one', ['unknown', 'healthy', 'healthy'], 2, [], [1]],
        ['never an unhealthy one', ['unhealthy', 'unknown', 'healthy'], 2, [], []],
        ['never a kept-away one', ['healthy', 'healthy', 'healthy'], 2, [0], [1]],
        ['nothing below the active one', ['healthy', 'healthy', 'healthy'], 0, [], []],
    ] as const)('takes %s', (_n, states, active, away, expected) => {
        expect(candidates([...states], active, [...away])).toEqual(expected)
    })
})

describe('Sweep', () => {
    it('skips the condemned and the passed-over sources', () => {
        let sweep = new Sweep()
        expect(sweep.skipping).toBe(false)
        sweep.condemned(3)
        sweep.switchUpTo(2)
        expect([...sweep.skip()].sort()).toEqual([0, 1, 3])
        expect(sweep.skipping).toBe(true)
    })

    it('is skipping with passed-over sources only', () => {
        let sweep = new Sweep()
        sweep.switchUpTo(1)
        expect([...sweep.skip()]).toEqual([0])
        expect(sweep.skipping).toBe(true)
    })

    it('skips a failed source only once the failure has condemned it', () => {
        let [down, up] = slots(['unhealthy', 'unknown'])
        let sweep = new Sweep()
        sweep.exhaust(0, down)
        sweep.exhaust(1, up) // below the liveness threshold: retried
        expect([...sweep.skip()]).toEqual([0])
    })

    it('forgets everything when it ends', () => {
        let sweep = new Sweep()
        sweep.condemned(3)
        sweep.switchUpTo(2)
        sweep.end()
        expect(sweep.skip().size).toBe(0)
        expect(sweep.skipping).toBe(false)
    })
})

describe('eligible', () => {
    it.each([
        ['healthy', true],
        ['unknown', true],
        ['unhealthy', false],
    ] as const)('%s: %s', (state, expected) => {
        expect(eligible(slots([state])[0])).toBe(expected)
    })
})

describe('sourcesToAvoid', () => {
    function setup(states: Health[]) {
        let health = states.map((s) => {
            let h = new SourceHealth(resolvePolicy({cooldownMs: 1_000_000, livenessRecoverThreshold: 1}), false)
            if (s === 'healthy') h.onLivenessPass()
            if (s === 'unhealthy') h.onFailure(classifyError('stream', new Error('down')))
            return h
        })
        return health.map((h) => ({health: h, reclaim: new ReclaimBackoff(1000, 8000), probation: new SwitchUpProbation()}))
    }
    const opts = {skip: new Set<number>(), eager: true, probationMs: 10_000, now: 20_000}

    it('avoids the more-preferred sources still on probation while the last one is eligible', () => {
        let slots = setup(['healthy', 'healthy', 'healthy'])
        slots[1].probation.observe(true, 0) // served by 20 s
        expect([...sourcesToAvoid(slots, {...opts, last: 2})]).toEqual([0])
    })

    it('avoids none for probation in a failover, or without eager switch-up', () => {
        let slots = setup(['healthy', 'unhealthy'])
        expect([...sourcesToAvoid(slots, {...opts, last: 1})]).toEqual([]) // last is down
        let healthy = setup(['healthy', 'healthy'])
        expect([...sourcesToAvoid(healthy, {...opts, last: 1, skip: new Set([1])})]).toEqual([])
        expect([...sourcesToAvoid(healthy, {...opts, last: 1, eager: false})]).toEqual([])
    })

    it('always avoids a kept-away source', () => {
        let slots = setup(['healthy', 'healthy'])
        slots[0].reclaim.fail(0, 20_000)
        expect([...sourcesToAvoid(slots, {...opts, last: undefined})]).toEqual([0])
    })
})
