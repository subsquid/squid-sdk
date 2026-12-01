import {describe, expect, it} from 'vitest'

import {ProbeSchedule} from './probe-schedule'
import {SwitchUpProbation} from './probation'

describe('SwitchUpProbation', () => {
    it('is served once the source has been seen able for the whole probation', () => {
        let p = new SwitchUpProbation()
        expect(p.served(0, 0)).toBe(false) // never seen
        p.observe(true, 1000)
        p.observe(true, 5000) // does not restart the clock
        expect(p.served(10_999, 10_000)).toBe(false)
        expect(p.served(11_000, 10_000)).toBe(true)
    })

    it('starts over when a boundary finds it unable, or on reset', () => {
        let p = new SwitchUpProbation()
        p.observe(true, 0)
        p.observe(false, 5000)
        p.observe(true, 6000)
        expect(p.served(15_000, 10_000)).toBe(false)
        expect(p.served(16_000, 10_000)).toBe(true)
        p.reset()
        expect(p.served(100_000, 10_000)).toBe(false)
    })
})

describe('ProbeSchedule', () => {
    it('allows one probe at a time, and none before a hold ends', () => {
        let s = new ProbeSchedule()
        expect(s.canStart(0)).toBe(true)
        s.started()
        expect(s.canStart(0)).toBe(false)
        s.settled()
        s.holdUntil(30_000)
        expect(s.canStart(29_999)).toBe(false)
        expect(s.canStart(30_000)).toBe(true)
    })
})
