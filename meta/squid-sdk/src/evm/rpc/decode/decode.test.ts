import {describe, expect, it} from 'vitest'

import {filterBlock, setUpRelations} from '../filter/filter'
import {decodeWireBlock} from './decode'

const TO = '0xcafead81a2c2508e7344155eb0da67a3a487aa8d'
const OTHER = '0x0000000000000000000000000000000000000001'
const SELECTOR = '0x3392473a'
const INPUT = '0x3392473a00000001'
const OTHER_INPUT = '0xa9059cbb00000002'

const FIELDS = {
    transaction: {to: true, input: true, sighash: true},
    trace: {callTo: true, callInput: true, callSighash: true},
}

function wireWithoutSighash() {
    return {
        header: {number: 1, hash: '0x01', parentHash: '0x00'},
        transactions: [
            {transactionIndex: 0, to: TO, input: INPUT},
            {transactionIndex: 1, to: OTHER, input: OTHER_INPUT},
        ],
        traces: [
            {transactionIndex: 0, traceAddress: [], type: 'call', action: {to: TO, input: INPUT}},
            {transactionIndex: 1, traceAddress: [], type: 'call', action: {to: OTHER, input: OTHER_INPUT}},
        ],
    }
}

describe('decodeWireBlock — sighash', () => {
    it('sets transaction and call-trace sighash from input when the wire omits them', () => {
        let block = decodeWireBlock(wireWithoutSighash(), FIELDS)

        expect((block.transactions[0] as any).sighash).toBe(SELECTOR)
        expect((block.transactions[1] as any).sighash).toBe('0xa9059cbb')
        expect((block.traces[0] as any).action.sighash).toBe(SELECTOR)
        expect((block.traces[1] as any).action.sighash).toBe('0xa9059cbb')
    })

    it('lets callSighash and transaction sighash filters match the derived selectors', () => {
        let block = decodeWireBlock(wireWithoutSighash(), FIELDS)

        filterBlock(block, {traces: [{callSighash: [SELECTOR]}]}, setUpRelations(block))
        expect(block.traces).toHaveLength(1)
        expect((block.traces[0] as any).action.to).toBe(TO)
        expect((block.traces[0] as any).action.sighash).toBe(SELECTOR)

        let txs = decodeWireBlock(wireWithoutSighash(), FIELDS)
        filterBlock(txs, {transactions: [{sighash: [SELECTOR]}]}, setUpRelations(txs))
        expect(txs.transactions).toHaveLength(1)
        expect((txs.transactions[0] as any).to).toBe(TO)
        expect((txs.transactions[0] as any).sighash).toBe(SELECTOR)
    })
})
