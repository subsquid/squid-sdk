import {describe, expect, it} from 'vitest'

import {shimWireBlock} from './shim'

describe('shimWireBlock', () => {
    it('rewrites the selfdestruct trace tag to suicide', () => {
        let block = shimWireBlock({
            traces: [
                {type: 'selfdestruct', action: {address: '0xa', refundAddress: '0xb', balance: '0x1'}},
                {type: 'call', action: {to: '0xc'}},
            ],
        })

        expect(block.traces[0].type).toBe('suicide')
        // Action fields already match the schema and are left untouched.
        expect(block.traces[0].action).toEqual({address: '0xa', refundAddress: '0xb', balance: '0x1'})
        expect(block.traces[1].type).toBe('call')
    })

    it('renames the reward action field rewardType to type', () => {
        let block = shimWireBlock({
            traces: [{type: 'reward', action: {author: '0xa', value: '0x1', rewardType: 'block'}}],
        })

        expect(block.traces[0].type).toBe('reward')
        expect(block.traces[0].action).toEqual({author: '0xa', value: '0x1', type: 'block'})
        expect('rewardType' in block.traces[0].action).toBe(false)
    })

    it('leaves create/call traces and blocks without traces untouched', () => {
        expect(shimWireBlock({header: {number: 1}})).toEqual({header: {number: 1}})

        let create = shimWireBlock({traces: [{type: 'create', action: {from: '0xa'}}]})
        expect(create.traces[0]).toEqual({type: 'create', action: {from: '0xa'}})
    })

    it('sets transaction and call-trace sighash from input', () => {
        let input = '0x3392473a00000001'
        let block = shimWireBlock({
            transactions: [{transactionIndex: 0, input}, {transactionIndex: 1, input: '0x'}, {transactionIndex: 2}],
            traces: [
                {type: 'call', action: {to: '0xc', input}},
                {type: 'call', action: {to: '0xd', input: '0x'}},
                {type: 'call', action: {to: '0xe'}},
                {type: 'create', action: {from: '0xa', init: input}},
            ],
        })

        expect(block.transactions[0].sighash).toBe('0x3392473a')
        expect(block.transactions[1].sighash).toBe('0x')
        expect(block.transactions[2].sighash).toBeUndefined()
        expect(block.traces[0].action.sighash).toBe('0x3392473a')
        expect(block.traces[1].action.sighash).toBe('0x')
        expect(block.traces[2].action.sighash).toBeUndefined()
        expect(block.traces[3].action.sighash).toBeUndefined()
    })

    it('uses the leading bytes of a short input as sighash', () => {
        let block = shimWireBlock({
            transactions: [{input: '0x3392'}],
            traces: [{type: 'call', action: {input: '0xab'}}],
        })

        expect(block.transactions[0].sighash).toBe('0x3392')
        expect(block.traces[0].action.sighash).toBe('0xab')
    })
})
