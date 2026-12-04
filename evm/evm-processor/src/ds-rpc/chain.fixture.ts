import {RpcClient, RpcError} from '@subsquid/rpc-client'
import {RpcErrorInfo} from '@subsquid/rpc-client/lib/interfaces'
import {qty2Int, toQty} from './util'


export const ADDR_A = '0x' + 'aa'.repeat(20)
export const ADDR_B = '0x' + 'bb'.repeat(20)
export const TOPIC_X = '0x' + '01'.repeat(32)
export const TOPIC_Y = '0x' + '02'.repeat(32)


const EMPTY_LOGS_BLOOM = '0x' + '00'.repeat(256)
const FULL_LOGS_BLOOM = '0x' + 'ff'.repeat(256)


export interface LogSpec {
    address: string
    topics: string[]
    /**
     * Index of the emitting transaction, by default each log has its own
     */
    tx?: number
}


export function blockHash(height: number): string {
    return '0x' + height.toString(16).padStart(64, '0')
}


function txHash(height: number, index: number): string {
    return '0x' + 'ee' + height.toString(16).padStart(30, '0') + index.toString(16).padStart(32, '0')
}


/**
 * An in-memory chain of blocks `0..height`
 */
export class Chain {
    constructor(
        public readonly height: number,
        private logSpecs: Record<number, LogSpec[]> = {}
    ) {}

    block(height: number, withTransactions: boolean): object | null {
        if (height > this.height) return null
        let specs = this.logSpecs[height] ?? []
        let transactions = range(this.txCount(height)).map(i => {
            if (!withTransactions) return txHash(height, i)
            return {
                blockNumber: toQty(height),
                blockHash: blockHash(height),
                transactionIndex: toQty(i),
                hash: txHash(height, i),
                input: '0x',
                from: ADDR_B,
                to: ADDR_A
            }
        })
        return {
            number: toQty(height),
            hash: blockHash(height),
            parentHash: height == 0 ? '0x' + '00'.repeat(32) : blockHash(height - 1),
            timestamp: toQty(1_700_000_000 + height),
            logsBloom: specs.length > 0 ? FULL_LOGS_BLOOM : EMPTY_LOGS_BLOOM,
            transactions
        }
    }

    private txCount(height: number): number {
        let specs = this.logSpecs[height] ?? []
        return specs.reduce((count, spec, i) => Math.max(count, (spec.tx ?? i) + 1), 0)
    }

    receipts(height: number): object[] | null {
        if (height > this.height) return null
        let logs = this.logs(height) as any[]
        return range(this.txCount(height)).map(i => ({
            blockNumber: toQty(height),
            blockHash: blockHash(height),
            transactionHash: txHash(height, i),
            transactionIndex: toQty(i),
            gasUsed: '0x5208',
            logs: logs.filter(log => qty2Int(log.transactionIndex) == i)
        }))
    }

    logs(height: number): object[] {
        return (this.logSpecs[height] ?? []).map((spec, i) => ({
            blockNumber: toQty(height),
            blockHash: blockHash(height),
            transactionHash: txHash(height, spec.tx ?? i),
            transactionIndex: toQty(spec.tx ?? i),
            logIndex: toQty(i),
            address: spec.address,
            topics: spec.topics,
            data: '0x'
        }))
    }

    /**
     * `eth_getLogs` with the node's filter semantics
     */
    getLogs(filter: any): object[] {
        let from = qty2Int(filter.fromBlock)
        let to = qty2Int(filter.toBlock)
        let addresses: string[] | undefined = filter.address == null
            ? undefined
            : Array.isArray(filter.address) ? filter.address : [filter.address]
        let topics: (string | string[] | null)[] = filter.topics ?? []
        let result: any[] = []
        for (let h = from; h <= Math.min(to, this.height); h++) {
            for (let log of this.logs(h) as any[]) {
                if (addresses && !addresses.includes(log.address)) continue
                let topicsMatch = topics.every((t, i) => {
                    if (t == null) return true
                    let values = Array.isArray(t) ? t : [t]
                    return values.includes(log.topics[i])
                })
                if (!topicsMatch) continue
                result.push(log)
            }
        }
        return result
    }
}


export interface Call {
    method: string
    params: any[]
}


type Handler = (params: any[]) => {result?: unknown, error?: RpcErrorInfo}


/**
 * RpcClient mock serving a {@link Chain}, recording every call made, batched or not.
 */
export function chainRpc(chain: Chain, overrides: Record<string, Handler> = {}): {client: RpcClient, calls: Call[]} {
    let calls: Call[] = []

    let handlers: Record<string, Handler> = {
        eth_blockNumber: () => ({result: toQty(chain.height)}),
        eth_getBlockByNumber: params => ({result: chain.block(qty2Int(params[0]), params[1])}),
        eth_getLogs: params => ({result: chain.getLogs(params[0])}),
        eth_getBlockReceipts: params => ({
            result: params[0] == 'latest' ? [] : chain.receipts(qty2Int(params[0]))
        }),
        alchemy_getTransactionReceipts: () => ({error: {code: -32601, message: 'method not found'}}),
        ...overrides
    }

    function dispatch(method: string, params: any[], options: any): unknown {
        calls.push({method, params})
        let handler = handlers[method]
        if (handler == null) throw new Error(`unexpected RPC call: ${method}`)
        let resp = handler(params)
        if (resp.error) {
            if (options?.validateError) {
                return options.validateError(resp.error, {id: 1, jsonrpc: '2.0', method})
            }
            throw new RpcError(resp.error)
        }
        if (options?.validateResult) {
            return options.validateResult(resp.result, {id: 1, jsonrpc: '2.0', method})
        }
        return resp.result
    }

    let client = {
        url: 'mock://chain',
        call(method: string, params?: any[], options?: any) {
            try {
                return Promise.resolve(dispatch(method, params ?? [], options))
            } catch (err) {
                return Promise.reject(err)
            }
        },
        batchCall(batch: any[], options?: any) {
            try {
                return Promise.resolve(batch.map(({method, params}) => dispatch(method, params ?? [], options)))
            } catch (err) {
                return Promise.reject(err)
            }
        },
        getConcurrency() { return 10 },
        supportsNotifications() { return false }
    } as unknown as RpcClient

    return {client, calls}
}


export function range(from: number, to?: number): number[] {
    if (to == null) {
        to = from - 1
        from = 0
    }
    let result: number[] = []
    for (let i = from; i <= to; i++) {
        result.push(i)
    }
    return result
}
