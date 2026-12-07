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

    // Portal stores the first four bytes of an input that has them, and nothing otherwise.
    it('derives the sighash of transactions and call traces as Portal does', () => {
        let inputs = ['0xa9059cbb0000', '0xa9059cbb', '0xa9059c', '0x', undefined]
        let expected = ['0xa9059cbb', '0xa9059cbb', undefined, undefined, undefined]

        let block = shimWireBlock({
            transactions: inputs.map((input) => ({input})),
            traces: inputs.map((input) => ({type: 'call', action: {input}})),
        })

        expect(block.transactions.map((tx: any) => tx.sighash)).toEqual(expected)
        expect(block.traces.map((t: any) => t.action.sighash)).toEqual(expected)
    })

    it('keeps a sighash the wire already carries and adds none to other traces', () => {
        let block = shimWireBlock({
            transactions: [{input: '0xa9059cbb', sighash: '0x12345678'}],
            traces: [
                {type: 'create', action: {from: '0xa', init: '0xa9059cbb'}},
                {type: 'call', action: {input: '0xa9059cbb', sighash: '0x12345678'}},
            ],
        })

        expect(block.transactions[0].sighash).toBe('0x12345678')
        expect('sighash' in block.traces[0].action).toBe(false)
        expect(block.traces[1].action.sighash).toBe('0x12345678')
    })

    it('leaves create/call traces and blocks without traces untouched', () => {
        expect(shimWireBlock({header: {number: 1}})).toEqual({header: {number: 1}})

        let create = shimWireBlock({traces: [{type: 'create', action: {from: '0xa'}}]})
        expect(create.traces[0]).toEqual({type: 'create', action: {from: '0xa'}})
    })
})
