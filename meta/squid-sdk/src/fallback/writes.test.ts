import {describe, expect, it, vi} from 'vitest'

import type {TestBlock} from './fallback.test-util'
import {resolvePolicy} from './policy'
import {SourcePool} from './pool'
import {PoolWrites} from './writes'

describe('PoolWrites', () => {
    function setup() {
        let source = {getHead: async () => ({number: 10, hash: '0x'})} as any
        let pool = new SourcePool<TestBlock>(
            [
                {name: 's0', source},
                {name: 's1', source},
            ],
            resolvePolicy({headTtlMs: 0}),
            (b) => ({number: b.header.number, hash: b.header.hash}),
        )
        return {pool}
    }

    it('applies writes to the records, and leaves requests and reports to callOut', () => {
        let {pool} = setup()
        let refresh = vi.spyOn(pool.claims, 'refresh')
        let report = vi.fn()
        let writes = new PoolWrites<TestBlock>()
        writes.observeProbation(0, true, 100, pool.slots[0].probation.resets)
        writes.refresh(1, 'latest')
        writes.report(report)

        writes.apply(pool)
        expect(pool.slots[0].probation.served(100, 0)).toBe(true)
        expect(refresh).not.toHaveBeenCalled()
        expect(report).not.toHaveBeenCalled()

        writes.callOut(pool, () => false)
        expect(refresh).toHaveBeenCalledWith(1, 'latest')
        expect(report).toHaveBeenCalledTimes(1)
    })

    it('drops a probation observation decided before the probation was reset', () => {
        let {pool} = setup()
        let probation = pool.slots[0].probation
        let writes = new PoolWrites<TestBlock>()
        writes.observeProbation(0, true, 100, probation.resets)
        probation.reset() // the candidate fell unhealthy between the decision and the write
        writes.apply(pool)
        expect(probation.served(1_000, 0)).toBe(false)
    })

    it('stops calling out once what it called released the stream', () => {
        let {pool} = setup()
        let released = false
        let second = vi.fn()
        let writes = new PoolWrites<TestBlock>()
        writes.report(() => {
            released = true // e.g. a source's getHead() that ends the stream
        })
        writes.report(second)
        writes.callOut(pool, () => released)
        expect(second).not.toHaveBeenCalled()
    })
})
