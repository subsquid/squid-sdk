import assert from 'assert'
import {describe, it} from 'vitest'
import {getNodeLogFilterPlan, matchesLogFilter} from './log-filter'


const A = '0x' + 'aa'.repeat(20)
const T = '0x' + '01'.repeat(32)
const U = '0x' + '02'.repeat(32)


describe('getNodeLogFilterPlan', () => {
    it('turns log requests into eth_getLogs filters', () => {
        assert.deepStrictEqual(getNodeLogFilterPlan({logs: [
            {address: [A]},
            {topic0: [T], topic2: [U]},
            {}
        ]}), {
            filters: [
                {address: [A]},
                {topics: [[T], null, [U]]},
                {}
            ],
            allBlockLogs: false
        })
    })

    it('merges requests that differ only in relations', () => {
        assert.deepStrictEqual(getNodeLogFilterPlan({logs: [
            {address: [A], transaction: true},
            {address: [A], transactionLogs: true}
        ]}), {
            filters: [{address: [A]}],
            allBlockLogs: true
        })
    })

    it('drops requests with an empty list, which match nothing', () => {
        assert.deepStrictEqual(getNodeLogFilterPlan({logs: [{address: []}, {address: [A], topic3: []}]}), {
            filters: [],
            allBlockLogs: false
        })
    })

    it('allows relations to traces and state diffs', () => {
        assert.ok(getNodeLogFilterPlan({logs: [{address: [A], transactionTraces: true, transactionStateDiffs: true}]}))
    })

    it('refuses requests that select blocks by anything but logs', () => {
        assert.strictEqual(getNodeLogFilterPlan(undefined), undefined)
        assert.strictEqual(getNodeLogFilterPlan({}), undefined)
        assert.strictEqual(getNodeLogFilterPlan({logs: []}), undefined)
        assert.strictEqual(getNodeLogFilterPlan({logs: [{address: [A]}], includeAllBlocks: true}), undefined)
        assert.strictEqual(getNodeLogFilterPlan({logs: [{address: [A]}], transactions: [{}]}), undefined)
        assert.strictEqual(getNodeLogFilterPlan({logs: [{address: [A]}], traces: [{}]}), undefined)
        assert.strictEqual(getNodeLogFilterPlan({logs: [{address: [A]}], stateDiffs: [{}]}), undefined)
    })

    it('ignores empty lists of other requests', () => {
        assert.ok(getNodeLogFilterPlan({logs: [{address: [A]}], transactions: [], traces: [], stateDiffs: []}))
    })
})


describe('matchesLogFilter', () => {
    const log = {address: A.toUpperCase().replace('0X', '0x'), topics: [T, U]}

    it('matches address case-insensitively', () => {
        assert.ok(matchesLogFilter(log, {address: [A]}))
        assert.ok(!matchesLogFilter(log, {address: ['0x' + 'bb'.repeat(20)]}))
    })

    it('matches topics by position, null matching anything', () => {
        assert.ok(matchesLogFilter(log, {topics: [null, [T, U]]}))
        assert.ok(!matchesLogFilter(log, {topics: [[U]]}))
        assert.ok(!matchesLogFilter(log, {topics: [null, null, [T]]}))
    })
})
