import {describe, expect, it, vi} from 'vitest'

import {resolvePolicy} from './policy'
import {SourcePool} from './pool'
import {FallbackStream, StreamSlot} from './stream'
import type {TestBlock} from './fallback.test-util'

/**
 * A released stream writes nothing the next stream reads: its writes to the pool go through its
 * lease, which is revoked (`lease.test.ts`); its gauges are closed, and its fallback is given back.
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
        )
        let owner = new StreamSlot()
        vi.spyOn(owner, 'start')
        vi.spyOn(owner, 'end')
        let stream = new FallbackStream<TestBlock>(pool, {from: 1}, 'latest', owner)
        stream.gauges.update({lag: 7, staleness: 7, chainHead: 7, chainStalled: true})
        stream.release()
        return {stream: stream as any, pool, owner}
    }

    it('writes no gauge', () => {
        let {stream} = setup()
        stream.publishReference(1000)
        stream.gauges.update({staleness: 0, chainStalled: false, pace: {verdict: 'keeping_up', rates: {} as any}})
        let g = stream.gauges
        expect({lag: g.lag, staleness: g.staleness, chainHead: g.chainHead, chainStalled: g.chainStalled, pace: g.pace}).toEqual(
            {lag: 7, staleness: 7, chainHead: 7, chainStalled: true, pace: undefined},
        )
    })

    it('gives its fallback back once, and reads nothing after', async () => {
        let {stream, owner} = setup()
        stream.release()
        expect(owner.end).toHaveBeenCalledTimes(1)
        expect(owner.start).not.toHaveBeenCalled()
        expect(await stream.next()).toEqual({done: true, value: undefined})
    })
})
