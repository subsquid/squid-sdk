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
        pool.slots[0].reclaim.fail(1, 0) // kept away for reclaimBackoffMs
        writes.releaseReclaim(0, 0)
        writes.refresh(1, 'latest')
        writes.report(report)

        expect(pool.slots[0].reclaim.keptAway(1)).toBe(true) // recorded, not made yet
        writes.apply(pool)
        expect(pool.slots[0].reclaim.keptAway(1)).toBe(false)
        expect(refresh).not.toHaveBeenCalled()
        expect(report).not.toHaveBeenCalled()

        writes.callOut(pool, () => false)
        expect(refresh).toHaveBeenCalledWith(1, 'latest')
        expect(report).toHaveBeenCalledTimes(1)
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
