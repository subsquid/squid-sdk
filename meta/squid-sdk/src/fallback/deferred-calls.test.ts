import {describe, expect, it, vi} from 'vitest'

import {DeferredCalls} from './deferred-calls'
import type {TestBlock} from './fallback.test-util'
import {resolvePolicy} from './policy'
import {SourcePool} from './pool'

describe('DeferredCalls', () => {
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

    it('records calls, and makes them in order when run', () => {
        let {pool} = setup()
        let order: string[] = []
        vi.spyOn(pool.claims, 'refresh').mockImplementation(() => void order.push('refresh'))
        let calls = new DeferredCalls<TestBlock>()
        calls.refresh(1, 'latest')
        calls.report(() => order.push('report'))
        expect(order).toEqual([])
        calls.run(pool, () => false)
        expect(order).toEqual(['refresh', 'report'])
    })

    it('stops once what it called released the stream', () => {
        let {pool} = setup()
        let released = false
        let second = vi.fn()
        let calls = new DeferredCalls<TestBlock>()
        calls.report(() => {
            released = true // e.g. a source's getHead() that ends the stream
        })
        calls.report(second)
        calls.run(pool, () => released)
        expect(second).not.toHaveBeenCalled()
    })
})
