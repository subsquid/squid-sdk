import {describe, expect, it, vi} from 'vitest'

import {freshnessFailure} from './diagnostics'
import {resolvePolicy} from './policy'
import {SourcePool} from './pool'
import {Sweep} from './selection'
import {FallbackStream} from './stream'
import type {TestBlock} from './test-util'

/**
 * A release can land after a wait has ended and before the stream's code resumes (see
 * `FallbackStream.alive`), so every write to state shared with the next stream is guarded where it
 * happens. Each of them, called on a released stream, must change nothing.
 */
describe('FallbackStream — no shared writes once released', () => {
    function setup() {
        let policy = resolvePolicy({switchUpProbationMs: 0})
        let source = {getHead: async () => ({number: 0, hash: '0x'})} as any
        let pool = new SourcePool<TestBlock>(
            [
                {name: 's0', source},
                {name: 's1', source},
            ],
            policy,
            (b) => ({number: b.header.number, hash: b.header.hash}),
            () => {},
        )
        vi.spyOn(pool, 'condemn')
        vi.spyOn(pool, 'maybeProbeCapability')
        let owner = {start: vi.fn(), end: vi.fn()}
        let stream = new FallbackStream<TestBlock>(pool, {from: 1}, 'latest', owner)
        stream.gauges.update({lag: 7, staleness: 7, chainHead: 7, chainStalled: true})
        stream.release()
        return {stream: stream as any, pool, owner}
    }

    it('fails no source over and probes none', () => {
        let {stream, pool} = setup()
        stream.condemn(0, freshnessFailure('stream', 'lag', 'x'), new Sweep())
        stream.probe(1)
        expect(pool.condemn).not.toHaveBeenCalled()
        expect(pool.maybeProbeCapability).not.toHaveBeenCalled()
    })

    it('writes no gauge', () => {
        let {stream} = setup()
        stream.publishReference(1000)
        stream.gauges.update({staleness: 0, chainStalled: false, pace: {verdict: 'keeping_up', rates: {} as any}})
        let g = stream.gauges
        expect({lag: g.lag, staleness: g.staleness, chainHead: g.chainHead, chainStalled: g.chainStalled, pace: g.pace}).toEqual(
            {lag: 7, staleness: 7, chainHead: 7, chainStalled: true, pace: undefined},
        )
    })

    it('starts no probation', () => {
        let {stream, pool} = setup()
        pool.slots[0].health.onLivenessPass()
        pool.slots[0].health.onLivenessPass()
        pool.slots[0].health.onLivenessPass()
        expect(stream.pickSwitchUpTarget(1)).toBeUndefined()
        expect(pool.slots[0].probation.served(Date.now() + 1, 0)).toBe(false)
    })

    it('gives its fallback back once, and reads nothing after', async () => {
        let {stream, owner} = setup()
        stream.release()
        expect(owner.end).toHaveBeenCalledTimes(1)
        expect(owner.start).not.toHaveBeenCalled()
        expect(await stream.next()).toEqual({done: true, value: undefined})
    })
})
