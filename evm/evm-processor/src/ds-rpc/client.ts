import {Logger, LogLevel} from '@subsquid/logger'
import {RpcClient} from '@subsquid/rpc-client'
import {AsyncQueue, ensureError, last, maybeLast, Throttler, wait, weakMemo} from '@subsquid/util-internal'
import {
    BlockConsistencyError,
    BlockHeader as Head,
    BlockRef,
    coldIngest,
    HashAndHeight,
    HotProcessor,
    isDataConsistencyError
} from '@subsquid/util-internal-ingest-tools'
import {Batch, HotDatabaseState, HotDataSource, HotUpdate} from '@subsquid/util-internal-processor-tools'
import {
    getRequestAt,
    mapRangeRequestList,
    rangeEnd,
    RangeRequest,
    RangeRequestList,
    splitRange,
    splitRangeByRequest,
    SplitRequest
} from '@subsquid/util-internal-range'
import {BYTES, cast, object, SMALL_QTY} from '@subsquid/util-internal-validation'
import {addTimeout, TimeoutError} from '@subsquid/util-timeout'
import assert from 'assert'
import {Bytes32} from '../interfaces/base'
import {DataRequest} from '../interfaces/data-request'
import {Block} from '../mapping/entities'
import {getNodeLogFilterPlan, NodeLogFilterPlan} from './log-filter'
import {mapBlock} from './mapping'
import {MappingRequest, toMappingRequest} from './request'
import {Rpc, RpcValidationFlags} from './rpc'


const NO_REQUEST = toMappingRequest()


function addFinalityHint(err: unknown): never {
    if (isDataConsistencyError(err)) {
        err.message += '. Perhaps finality confirmation was not large enough'
    }
    throw err
}


const headerOnly = weakMemo((req: MappingRequest): MappingRequest => {
    return {
        ...req,
        transactionList: false,
        logList: false,
        logs: false,
        receipts: false,
        traces: false,
        stateDiffs: false
    }
})


export interface EvmRpcDataSourceOptions {
    rpc: RpcClient
    finalityConfirmation: number
    newHeadTimeout?: number
    headPollInterval?: number
    preferTraceApi?: boolean
    useDebugApiForStateDiffs?: boolean
    debugTraceTimeout?: string
    log?: Logger
    validationFlags?: RpcValidationFlags
    filterLogsOnNode?: FilterLogsOnNodeSettings
}


export interface FilterLogsOnNodeSettings {
    /**
     * Number of blocks covered by one `eth_getLogs` call
     */
    blockRange: number
}


const DEFAULT_SPLIT_SIZE = 10

export class EvmRpcDataSource implements HotDataSource<Block, DataRequest> {
    private rpc: Rpc
    private finalityConfirmation: number
    private headPollInterval: number
    private newHeadTimeout: number
    private preferTraceApi?: boolean
    private useDebugApiForStateDiffs?: boolean
    private debugTraceTimeout?: string
    private filterLogsOnNode?: FilterLogsOnNodeSettings
    private log?: Logger
    
    constructor(options: EvmRpcDataSourceOptions) {
        this.log = options.log
        this.rpc = new Rpc(options.rpc, this.log, options.validationFlags)
        this.finalityConfirmation = options.finalityConfirmation
        this.headPollInterval = options.headPollInterval || 5_000
        this.newHeadTimeout = options.newHeadTimeout || 0
        this.preferTraceApi = options.preferTraceApi
        this.useDebugApiForStateDiffs = options.useDebugApiForStateDiffs
        this.debugTraceTimeout = options.debugTraceTimeout
        if (options.filterLogsOnNode) {
            let {blockRange} = options.filterLogsOnNode
            assert(
                Number.isSafeInteger(blockRange) && blockRange >= 1,
                'filterLogsOnNode.blockRange must be a positive integer'
            )
            this.filterLogsOnNode = options.filterLogsOnNode
        }
    }

    async getFinalizedHeight(): Promise<number> {
        let height = await this.rpc.getHeight()
        return Math.max(0, height - this.finalityConfirmation)
    }

    getBlockHash(height: number): Promise<Bytes32 | undefined> {
        return this.rpc.getBlockHash(height)
    }

    getFinalizedBlocks(
        requests: RangeRequest<DataRequest>[],
        stopOnHead?: boolean
    ): AsyncIterable<Batch<Block>> {
        let mappingRequests = mapRangeRequestList(requests, req => this.toMappingRequest(req))
        if (this.filterLogsOnNode == null) {
            return this.coldIngest(mappingRequests, DEFAULT_SPLIT_SIZE, stopOnHead)
        }
        return this.ingestWithLogFilters(mappingRequests, this.filterLogsOnNode.blockRange, stopOnHead)
    }

    /**
     * Ingests each run of consecutive ranges with its own split size:
     * `blockRange` where logs are filtered on the node, the usual one elsewhere
     */
    private async *ingestWithLogFilters(
        requests: RangeRequestList<MappingRequest>,
        blockRange: number,
        stopOnHead?: boolean
    ): AsyncIterable<Batch<Block>> {
        let i = 0
        while (i < requests.length) {
            let filtered = getNodeLogFilterPlan(requests[i].request.dataRequest) != null
            let j = i + 1
            while (j < requests.length && (getNodeLogFilterPlan(requests[j].request.dataRequest) != null) === filtered) {
                j++
            }
            let run = requests.slice(i, j)
            let lastHeight = run[0].range.from - 1
            for await (let batch of this.coldIngest(run, filtered ? blockRange : DEFAULT_SPLIT_SIZE, stopOnHead)) {
                lastHeight = last(batch.blocks).header.height
                yield batch
            }
            // stopped on head before the end of the run: the next run must not start past the gap
            if (lastHeight < rangeEnd(last(run).range)) return
            i = j
        }
    }

    private coldIngest(
        requests: RangeRequestList<MappingRequest>,
        splitSize: number,
        stopOnHead?: boolean
    ): AsyncIterable<Batch<Block>> {
        return coldIngest({
            getFinalizedHeight: () => this.getFinalizedHeight(),
            getSplit: req => this._getColdSplit(req),
            requests,
            splitSize,
            concurrency: Math.min(5, this.rpc.client.getConcurrency()),
            stopOnHead,
            headPollInterval: this.headPollInterval
        })
    }

    private async _getColdSplit(req: SplitRequest<MappingRequest>): Promise<Block[]> {
        if (this.filterLogsOnNode) {
            let plan = getNodeLogFilterPlan(req.request.dataRequest)
            if (plan) return this.getFilteredColdSplit(req, plan)
        }
        return this.getUnfilteredColdSplit(req)
    }

    private async getUnfilteredColdSplit(req: SplitRequest<MappingRequest>): Promise<Block[]> {
        let rpc = this.rpc.withPriority(req.range.from)
        let blocks = await rpc.getColdSplit(req).catch(addFinalityHint)
        return blocks.map(b => mapBlock(b, req.request))
    }

    private async getFilteredColdSplit(req: SplitRequest<MappingRequest>, plan: NodeLogFilterPlan): Promise<Block[]> {
        let rpc = this.rpc.withPriority(req.range.from)
        let {blocks, end} = await rpc.getFilteredColdSplit(req, plan).catch(addFinalityHint)
        let result = blocks.map(b => mapBlock(b, req.request))
        if (end) {
            result.push(mapBlock(end, headerOnly(req.request)))
        }
        return result
    }

    private toMappingRequest(req?: DataRequest): MappingRequest {
        let r = toMappingRequest(req)
        r.preferTraceApi = this.preferTraceApi
        r.useDebugApiForStateDiffs = this.useDebugApiForStateDiffs
        r.debugTraceTimeout = this.debugTraceTimeout
        return r
    }

    async processHotBlocks(
        requests: RangeRequestList<DataRequest>,
        state: HotDatabaseState,
        cb: (upd: HotUpdate<Block>) => Promise<void>
    ): Promise<void> {
        if (requests.length == 0) return

        let mappingRequests = mapRangeRequestList(requests, req => this.toMappingRequest(req))

        let self = this

        let proc = new HotProcessor<Block>(state, {
            process: cb,
            getBlock: async ref => {
                let req = getRequestAt(mappingRequests, ref.height) || NO_REQUEST
                let block = await this.rpc.getColdBlock(ref.hash, req, proc.getFinalizedHeight())
                return mapBlock(block, req)
            },
            async *getBlockRange(from: number, to: BlockRef): AsyncIterable<Block[]> {
                assert(to.height != null)
                if (from > to.height) {
                    from = to.height
                }
                for (let split of splitRangeByRequest(mappingRequests, {from, to: to.height})) {
                    let request = split.request || NO_REQUEST
                    for (let range of splitRange(10, split.range)) {
                        let rpcBlocks = await self.rpc.getHotSplit({
                            range,
                            request,
                            finalizedHeight: proc.getFinalizedHeight()
                        })
                        let blocks = rpcBlocks.map(b => mapBlock(b, request))
                        let lastBlock = maybeLast(blocks)?.header.height ?? range.from - 1
                        yield blocks
                        if (lastBlock < range.to) {
                            throw new BlockConsistencyError({height: lastBlock + 1})
                        }
                    }
                }
            },
            getHeader(block) {
                return block.header
            }
        })

        let isEnd = () => proc.getFinalizedHeight() >= rangeEnd(last(requests).range)

        let navigate = (head: {height: number, hash?: Bytes32}): Promise<void> => {
            return proc.goto({
                best: head,
                finalized: {
                    height: Math.max(head.height - this.finalityConfirmation, 0)
                }
            })
        }

        if (this.rpc.client.supportsNotifications()) {
            return this.subscription(navigate, isEnd)
        } else {
            return this.polling(navigate, isEnd)
        }
    }

    private async polling(cb: (head: {height: number}) => Promise<void>, isEnd: () => boolean): Promise<void> {
        let prev = -1
        let height = new Throttler(() => this.rpc.getHeight(), this.headPollInterval)
        while (!isEnd()) {
            let next = await height.call()
            if (next <= prev) continue
            prev = next
            for (let i = 0; i < 100; i++) {
                try {
                    await cb({height: next})
                    break
                } catch(err: any) {
                    if (isDataConsistencyError(err)) {
                        this.log?.write(
                            i > 0 ? LogLevel.WARN : LogLevel.DEBUG,
                            err.message
                        )
                        await wait(100)
                    } else {
                        throw err
                    }
                }
            }
        }
    }

    private async subscription(cb: (head: HashAndHeight) => Promise<void>, isEnd: () => boolean): Promise<void> {
        let lastHead: HashAndHeight = {height: -1, hash: '0x'}
        let heads = this.subscribeNewHeads()
        try {
            while (!isEnd()) {
                let next = await addTimeout(heads.take(), this.newHeadTimeout).catch(ensureError)
                assert(next)
                if (next instanceof TimeoutError) {
                    this.log?.warn(`resetting RPC connection, because we haven't seen a new head for ${this.newHeadTimeout} ms`)
                    this.rpc.client.reset()
                } else if (next instanceof Error) {
                    throw next
                } else if (next.height >= lastHead.height) {
                    lastHead = next
                    for (let i = 0; i < 3; i++) {
                        try {
                            await cb(next)
                            break
                        } catch(err: any) {
                            if (isDataConsistencyError(err)) {
                                this.log?.write(
                                    i > 0 ? LogLevel.WARN : LogLevel.DEBUG,
                                    err.message
                                )
                                await wait(100)
                                if (heads.peek()) break
                            } else {
                                throw err
                            }
                        }
                    }
                }
            }
        } finally {
            heads.close()
        }
    }

    private subscribeNewHeads(): AsyncQueue<Head | Error> {
        let queue = new AsyncQueue<Head | Error>(1)

        let handle = this.rpc.client.subscribe({
            method: 'eth_subscribe',
            params: ['newHeads'],
            notification: 'eth_subscription',
            unsubscribe: 'eth_unsubscribe',
            onMessage: msg => {
                try {
                    let {number, hash, parentHash} = cast(NewHeadMessage, msg)
                    queue.forcePut({
                        height: number,
                        hash,
                        parentHash
                    })
                } catch(err: any) {
                    queue.forcePut(ensureError(err))
                    queue.close()
                }
            },
            onError: err => {
                queue.forcePut(ensureError(err))
                queue.close()
            },
            resubscribeOnConnectionLoss: true
        })

        queue.addCloseListener(() => handle.close())

        return queue
    }
}


const NewHeadMessage = object({
    number: SMALL_QTY,
    hash: BYTES,
    parentHash: BYTES
})
