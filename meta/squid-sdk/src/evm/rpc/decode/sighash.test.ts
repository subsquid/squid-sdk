import {FieldSelection} from '@subsquid/evm-stream'
import * as fs from 'fs'
import * as Path from 'path'
import {describe, expect, it} from 'vitest'

import {filterBlock, setUpRelations} from '../filter/filter'
import {flattenRequest} from '../filter/request'
import {augmentFields} from '../source/augment'
import {decodeWireBlock} from './decode'

/**
 * Ethereum mainnet block 26531694 as the RPC source decodes it (`toJSON(mapRpcBlock(...))` of a
 * debug `callTracer` answer), cut down to three transactions: 1 is a plain transfer, 187 calls
 * `setProducts` (`0x3392473a`) on 0xcafead81... and fans out into 30 calls, some with a bare
 * 4-byte selector as input, and 420 holds a create trace (squid-sdk#701).
 *
 * The normalized model carries no sighash. Portal derives it from the input: its first four
 * bytes when the input has at least four, nothing otherwise (subsquid/data,
 * `evm/tables/common.rs`), and the decoder reads nothing as `0x`.
 */
const FIXTURE = Path.resolve(__dirname, 'fixtures/26531694-sighash.json')
const TARGET = '0xcafead81a2c2508e7344155eb0da67a3a487aa8d'
const SET_PRODUCTS = '0x3392473a'

function readWire(): any {
    return JSON.parse(fs.readFileSync(FIXTURE, 'utf-8'))
}

function portalSighash(input: string): string {
    return input.length >= 10 ? input.slice(0, 10) : '0x'
}

const FIELDS = {
    transaction: {input: true, sighash: true},
    trace: {callTo: true, callInput: true, callSighash: true},
} satisfies FieldSelection

describe('sighash of the RPC source — mainnet block 26531694', () => {
    it('derives every transaction sighash from its input', () => {
        let wire = readWire()
        let block = decodeWireBlock(readWire(), FIELDS)

        expect(block.transactions.map((tx: any) => tx.sighash)).toEqual(
            wire.transactions.map((tx: any) => portalSighash(tx.input)),
        )
        expect(block.transactions.map((tx: any) => [tx.transactionIndex, tx.sighash])).toEqual([
            [1, '0x'],
            [187, SET_PRODUCTS],
            [420, wire.transactions[2].input.slice(0, 10)],
        ])
    })

    it('derives every call trace sighash from its input, a bare selector included', () => {
        let wire = readWire()
        let block = decodeWireBlock(readWire(), FIELDS)

        let calls = block.traces.filter((t: any) => t.type === 'call') as any[]
        let wireCalls = wire.traces.filter((t: any) => t.type === 'call')
        expect(calls.map((t) => t.action.sighash)).toEqual(wireCalls.map((t: any) => portalSighash(t.action.input)))

        expect(wireCalls.some((t: any) => t.action.input === '0x')).toBe(true)
        expect(wireCalls.some((t: any) => t.action.input.length === 10)).toBe(true)
        let root = calls.find((t) => t.transactionIndex === 187 && t.traceAddress.length === 0)
        expect(root.action).toMatchObject({to: TARGET, sighash: SET_PRODUCTS})
    })

    it('leaves the sighash out of create traces', () => {
        let block = decodeWireBlock(readWire(), {trace: {createFrom: true, callSighash: true}})

        let create = block.traces.find((t: any) => t.type === 'create') as any
        expect(create).toBeDefined()
        expect('sighash' in create.action).toBe(false)
    })

    function filtered(req: Parameters<typeof flattenRequest>[0]) {
        let flat = flattenRequest(req)
        let {fields} = augmentFields({}, [flat])
        let block = decodeWireBlock(readWire(), fields)
        filterBlock(block, flat, setUpRelations(block))
        return block
    }

    it('matches a callSighash filter', () => {
        let block = filtered({traces: [{where: {type: ['call'], callTo: [TARGET], callSighash: [SET_PRODUCTS]}}]} as any)

        expect(block.traces.map((t: any) => [t.transactionIndex, t.traceAddress])).toEqual([[187, []]])
    })

    it('matches a callSighash filter on calls whose input is the bare selector', () => {
        let wire = readWire()
        let bare = wire.traces.find((t: any) => t.type === 'call' && t.action.input.length === 10)
        let expected = wire.traces
            .filter((t: any) => t.type === 'call' && t.action.input.startsWith(bare.action.input))
            .map((t: any) => [t.transactionIndex, t.traceAddress])

        let block = filtered({traces: [{where: {callSighash: [bare.action.input]}}]} as any)

        expect(expected.length).toBeGreaterThan(0)
        expect(block.traces.map((t: any) => [t.transactionIndex, t.traceAddress])).toEqual(expected)
    })

    it('matches a transaction sighash filter', () => {
        let block = filtered({transactions: [{where: {to: [TARGET], sighash: [SET_PRODUCTS]}}]} as any)

        expect(block.transactions.map((tx: any) => tx.transactionIndex)).toEqual([187])
    })
})
