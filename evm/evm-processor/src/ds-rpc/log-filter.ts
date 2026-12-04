import {Bytes20, Bytes32} from '../interfaces/base'
import {DataRequest, LogRequest} from '../interfaces/data-request'


/**
 * The address and topics part of an `eth_getLogs` filter
 */
export interface LogFilter {
    address?: Bytes20[]
    topics?: (Bytes32[] | null)[]
}


/**
 * How to fetch the finalized blocks of a request with filtered `eth_getLogs`
 */
export interface NodeLogFilterPlan {
    /**
     * Filters whose union selects all requested logs.
     * Empty when no log can match.
     */
    filters: LogFilter[]
    /**
     * Whether blocks with matching logs need all their logs,
     * to serve the `transactionLogs` relation
     */
    allBlockLogs: boolean
}


/**
 * Returns `undefined` when the request selects blocks by something other than logs,
 * so blocks without matching logs cannot be skipped.
 */
export function getNodeLogFilterPlan(req: DataRequest | undefined): NodeLogFilterPlan | undefined {
    if (req == null) return
    if (req.includeAllBlocks) return
    if (req.transactions?.length || req.traces?.length || req.stateDiffs?.length) return
    if (!req.logs?.length) return

    let filters = new Map<string, LogFilter>()
    let allBlockLogs = false
    for (let logReq of req.logs) {
        let filter = toLogFilter(logReq)
        if (filter == null) continue
        filters.set(JSON.stringify(filter), filter)
        allBlockLogs ||= !!logReq.transactionLogs
    }

    return {filters: [...filters.values()], allBlockLogs}
}


/**
 * Returns `undefined` for requests that match nothing.
 */
function toLogFilter(req: LogRequest): LogFilter | undefined {
    let lists = [req.address, req.topic0, req.topic1, req.topic2, req.topic3]
    // An empty list matches nothing in a squid request, but anything in `eth_getLogs`
    if (lists.some(list => list != null && list.length == 0)) return

    let filter: LogFilter = {}
    if (req.address) {
        filter.address = req.address
    }
    let topics = [req.topic0, req.topic1, req.topic2, req.topic3].map(t => t ?? null)
    while (topics.length > 0 && topics[topics.length - 1] == null) {
        topics.pop()
    }
    if (topics.length > 0) {
        filter.topics = topics
    }
    return filter
}


/**
 * Whether a log matches the filter, with `eth_getLogs` semantics
 */
export function matchesLogFilter(log: object, filter: LogFilter): boolean {
    let {address, topics} = log as {address?: unknown, topics?: unknown}
    if (filter.address && !filter.address.includes(String(address).toLowerCase())) return false
    if (filter.topics) {
        let logTopics = Array.isArray(topics) ? topics : []
        for (let i = 0; i < filter.topics.length; i++) {
            let values = filter.topics[i]
            if (values == null) continue
            if (!values.includes(String(logTopics[i]).toLowerCase())) return false
        }
    }
    return true
}
