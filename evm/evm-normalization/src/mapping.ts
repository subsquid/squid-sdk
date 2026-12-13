import * as rpc from '@subsquid/evm-rpc'
import {qty2Int, toQty, getTxHash, Bytes, Bytes20, Bytes32} from '@subsquid/evm-rpc'
import {addErrorContext, assertNotNull, ensureError, unexpectedCase} from '@subsquid/util-internal'
import assert from 'assert'
import {
    Block,
    BlockHeader,
    Transaction,
    AccessListItem,
    EIP7702Authorization,
    TempoCall,
    TempoPrimitiveSignature,
    TempoAccountSignature,
    TempoKeychainSignature,
    TempoSignature,
    TempoSignedAuthorization,
    TempoTokenLimit,
    TempoSelectorRule,
    TempoCallScope,
    TempoSignedKeyAuthorization,
    TempoFeePayerSignature,
    TempoConsensusContext,
    Log,
    Trace,
    TraceCreateAction,
    TraceCallAction,
    TraceRewardAction,
    TraceSelfdestructAction,
    StateDiff,
    TraceCreateResult,
    TraceCallResult,
    RawJSON,
    Uint64
} from './data'
import {RawBlock} from './raw'


function safeQty2Int(qty: string): number | undefined {
    let i = parseInt(qty, 16)
    return Number.isSafeInteger(i) ? i : undefined
}


const UINT64_MAX = 0xffffffffffffffffn

// JSON.rawJSON (Node 21+) is missing from the TypeScript 5.5 lib.
const rawJSON: (text: string) => RawJSON = (JSON as any).rawJSON


// The archive writer reads these fields as a plain u64, so a value above 2^53
// must reach it as a number, not as the string that a bigint serializes to.
function qty2Uint64(qty: string): Uint64 {
    let value = BigInt(qty)
    assert(value <= UINT64_MAX)

    if (value <= Number.MAX_SAFE_INTEGER) {
        return Number(value)
    }

    return rawJSON(value.toString())
}


function* traverseDebugFrame(frame: rpc.DebugFrame, traceAddress: number[]): Iterable<{
    traceAddress: number[]
    subtraces: number
    frame: rpc.DebugFrame
}> {
    let subcalls = frame.calls || []
    yield {traceAddress, subtraces: subcalls.length, frame}
    for (let i = 0; i < subcalls.length; i++) {
        yield* traverseDebugFrame(subcalls[i], [...traceAddress, i])
    }
}


function* mapDebugFrame(
    transactionIndex: number,
    debugFrameResult: {result: rpc.DebugFrame}
): Iterable<Trace> {
    // Scroll nodes return a structurally empty call frame ({"type": "", "from": "", ...}, or the
    // equivalent `{}` result) for failed L1 message transactions (tx type 126, L1MessageTx):
    // the geth callTracer has no call frame to reconstruct for them.
    // https://github.com/scroll-tech/go-ethereum/issues/1170
    // Treat an empty/missing top-level frame type as "trace is not available".
    // This must come before any use of the type.
    if (!debugFrameResult.result.type) {
        return
    }

    if (debugFrameResult.result.type.toUpperCase() == 'STOP') {
        assert(!debugFrameResult.result.calls?.length)
        return
    }

    for (let node of traverseDebugFrame(debugFrameResult.result, [])) {
        yield mapDebugFrameNode(transactionIndex, node)
    }
}


// Providers do return structurally valid but semantically broken frames, and a single
// one of them aborts the whole block. The assertions below name neither the transaction
// nor the frame, so locating the culprit in a 900-frame block means re-fetching the
// trace by hand - annotate the failure instead.
function mapDebugFrameNode(
    transactionIndex: number,
    node: {traceAddress: number[]; subtraces: number; frame: rpc.DebugFrame}
): Trace {
    try {
        return buildDebugFrameTrace(transactionIndex, node)
    } catch(err: any) {
        throw addErrorContext(ensureError(err), {
            transactionIndex,
            traceAddress: node.traceAddress,
            frameType: node.frame.type
        })
    }
}


function buildDebugFrameTrace(
    transactionIndex: number,
    node: {traceAddress: number[]; subtraces: number; frame: rpc.DebugFrame}
): Trace {
    let {traceAddress, subtraces, frame} = node
    let base = {
        transactionIndex,
        traceAddress,
        subtraces,
        error: frame.error ?? undefined,
        revertReason: frame.revertReason ?? undefined,
    }
    let trace: Trace

    // Node implementations serialize call kinds with inconsistent casing
    // (geth `CALL`, some tracers `call`, zkSync-era `Call`), so match uppercased.
    switch(frame.type.toUpperCase()) {
        case 'CREATE':
        case 'CREATE2': {
            trace = {
                ...base,
                type: 'create',
                action: {
                    from: frame.from.toLowerCase(),
                    value: frame.value ?? undefined,
                    gas: frame.gas,
                    init: assertNotNull(frame.input),
                },
            }

            let result: Partial<TraceCreateResult> = {}
            if (frame.gasUsed) {
                result.gasUsed = frame.gasUsed
            }
            if (frame.output) {
                result.code = frame.output
            }
            if (frame.to) {
                result.address = frame.to.toLowerCase()
            }
            if (!isEmpty(result)) {
                assertNotNull(result.gasUsed)
                trace.result = result as TraceCreateResult
            }
            break
        }
        case 'CALL':
        case 'CALLCODE':
        case 'DELEGATECALL':
        case 'STATICCALL':
        case 'INVALID': {
            trace = {
                ...base,
                type: 'call',
                action: {
                    callType: frame.type.toLowerCase(),
                    from: frame.from.toLowerCase(),
                    to: assertNotNull(frame.to).toLowerCase(),
                    value: frame.value ?? undefined,
                    gas: frame.gas,
                    input: assertNotNull(frame.input),
                }
            }

            let result: Partial<TraceCallResult> = {}
            if (frame.gasUsed) {
                result.gasUsed = frame.gasUsed
            }
            if (frame.output) {
                result.output = frame.output
            }
            if (!isEmpty(result)) {
                trace.result = result
            }
            break
        }
        case 'SELFDESTRUCT': {
            trace = {
                ...base,
                type: 'selfdestruct',
                action: {
                    address: frame.from.toLowerCase(),
                    refundAddress: assertNotNull(frame.to).toLowerCase(),
                    balance: frame.value ?? undefined
                }
            }
            break
        }
        default:
            throw unexpectedCase(frame.type)
    }
    return trace
}


function* mapDebugStateDiff(
    transactionIndex: number,
    debugDiffResult: rpc.DebugStateDiffResult
): Iterable<StateDiff> {
    let {pre, post} = debugDiffResult.result
    for (let address in pre) {
        let prev = pre[address]
        // In prestateTracer diffMode, a deleted account (e.g. via SELFDESTRUCT)
        // is kept in `pre` and pruned from `post`, whereas an untouched field on
        // a surviving account is simply omitted from `post[address]`.
        let deleted = post[address] == null
        let next = post[address] || {}
        yield* mapDebugStateMap(transactionIndex, address, prev, next, deleted)
    }
    for (let address in post) {
        if (pre[address] == null) {
            yield* mapDebugStateMap(transactionIndex, address, {}, post[address])
        }
    }
}


function* mapDebugStateMap(
    transactionIndex: number,
    address: Bytes20,
    prev: rpc.DebugStateMap,
    next: rpc.DebugStateMap,
    deleted = false
): Iterable<StateDiff> {
    if (next.code) {
        yield makeDebugStateDiffRecord(transactionIndex, address, 'code', prev.code, next.code)
    } else if (deleted && prev.code) {
        yield makeDebugStateDiffRecord(transactionIndex, address, 'code', prev.code, undefined)
    }
    if (next.balance) {
        yield makeDebugStateDiffRecord(
            transactionIndex,
            address,
            'balance',
            prev.balance,
            next.balance
        )
    } else if (deleted && prev.balance) {
        yield makeDebugStateDiffRecord(transactionIndex, address, 'balance', prev.balance, undefined)
    }
    if (next.nonce) {
        yield makeDebugStateDiffRecord(
            transactionIndex,
            address,
            'nonce',
            toQty(prev.nonce ?? 0),
            toQty(next.nonce)
        )
    } else if (deleted && prev.nonce != null) {
        yield makeDebugStateDiffRecord(
            transactionIndex,
            address,
            'nonce',
            toQty(prev.nonce),
            undefined
        )
    }
    for (let key in prev.storage) {
        yield makeDebugStateDiffRecord(transactionIndex, address, key, prev.storage[key], next.storage?.[key])
    }
    for (let key in next.storage) {
        if (prev.storage?.[key] == null) {
            yield makeDebugStateDiffRecord(transactionIndex, address, key, undefined, next.storage[key])
        }
    }
}


function makeDebugStateDiffRecord(
    transactionIndex: number,
    address: Bytes20,
    key: Bytes32,
    prev?: Bytes | null,
    next?: Bytes
): StateDiff {
    let base = {
        transactionIndex,
        address: address.toLowerCase(),
        key
    }

    if (prev == null) {
        return {
            ...base,
            kind: '+',
            next: assertNotNull(next)
        }
    }
    if (next == null) {
        return {
            ...base,
            kind: '-',
            prev: assertNotNull(prev)
        }
    }
    return {
        ...base,
        kind: '*',
        prev: assertNotNull(prev),
        next: assertNotNull(next)
    }
}


function makeStateDiffFromReplay(
    transactionIndex: number,
    address: rpc.Bytes20,
    key: string,
    diff: rpc.TraceDiff
): StateDiff {
    let base = {
        transactionIndex,
        address: address.toLowerCase(),
        key
    }

    if (diff === '=') {
        return {
            ...base,
            kind: '='
        }
    }
    if ('+' in diff) {
        return {
            ...base,
            kind: '+',
            next: diff['+']
        }
    }
    if ('*' in diff) {
        return {
            ...base,
            kind: '*',
            prev: diff['*'].from,
            next: diff['*'].to
        }
    }
    if ('-' in diff) {
        return {
            ...base,
            kind: '-',
            prev: diff['-']
        }
    }
    throw unexpectedCase()
}


function* mapReplayStateDiff(
    src: Record<Bytes20, rpc.TraceStateDiff>,
    transactionIndex: number
): Iterable<StateDiff> {
    for (let address in src) {
        let diffs = src[address]
        yield makeStateDiffFromReplay(transactionIndex, address, 'code', diffs.code)
        yield makeStateDiffFromReplay(transactionIndex, address, 'balance', diffs.balance)
        yield makeStateDiffFromReplay(transactionIndex, address, 'nonce', diffs.nonce)
        for (let key in diffs.storage) {
            yield makeStateDiffFromReplay(transactionIndex, address, key, diffs.storage[key])
        }
    }
}


function mapAction(action: rpc.TraceActionCreate | rpc.TraceActionCall | rpc.TraceActionReward | rpc.TraceActionSelfdestruct): TraceCreateAction | TraceCallAction | TraceRewardAction | TraceSelfdestructAction {
    if ('init' in action) {
        return {
            from: action.from.toLowerCase(),
            value: action.value,
            gas: action.gas,
            init: action.init,
            creationMethod: action.creation_method ?? undefined
        }
    }
    if ('callType' in action) {
        return {
            from: action.from.toLowerCase(),
            to: action.to.toLowerCase(),
            value: action.value,
            gas: action.gas,
            input: action.input,
            callType: action.callType
        }
    }
    if ('rewardType' in action) {
        return {
            author: action.author.toLowerCase(),
            value: action.value,
            rewardType: action.rewardType
        }
    }
    return {
        address: action.address.toLowerCase(),
        refundAddress: action.refundAddress.toLowerCase(),
        balance: action.balance
    }
}


function mapResult(result: rpc.TraceResultCall | rpc.TraceResultCreate | undefined | null): TraceCallResult | TraceCreateResult | undefined {
    if (result === undefined || result === null) {
        return undefined
    }
    if ('output' in result) {
        return {
            gasUsed: result.gasUsed,
            output: result.output
        }
    }
    return {
        gasUsed: result.gasUsed,
        code: result.code,
        address: result.address.toLowerCase()
    }
}


function extractRevertReason(result: rpc.TraceResultCall | rpc.TraceResultCreate | undefined | null): string | undefined {
    if (result === undefined || result === null) {
        return undefined
    }
    if ('code' in result) {
        return undefined
    }
    let output = result.output
    let offset = 136
    if (!output.startsWith('0x')) {
        offset -= 2
    }
    let buff = Buffer.from(output.substring(offset), 'hex')
    let len = buff[0]
    return buff.subarray(1, len + 1).toString()
}


function mapTrace(src: rpc.TraceFrame, transactionIndex: number): Trace {
    return {
        transactionIndex,
        traceAddress: src.traceAddress,
        type: src.type == 'suicide' ? 'selfdestruct' : src.type,
        subtraces: src.subtraces,
        error: src.error ?? undefined,
        revertReason: src.error ? extractRevertReason(src.result) : undefined,
        action: mapAction(src.action),
        result: mapResult(src.result)
    }
}


function mapLog(src: rpc.Log): Log {
    assert(!src.removed)
    return {
        logIndex: qty2Int(src.logIndex),
        transactionIndex: qty2Int(src.transactionIndex),
        transactionHash: src.transactionHash,
        address: src.address.toLowerCase(),
        data: src.data,
        topics: src.topics
    }
}


function mapAccessListItem(src: rpc.AccessListItem): AccessListItem {
    let storageKeys = 'storageKeys' in src ? src.storageKeys : src.storage_keys
    return {
        address: src.address,
        storageKeys
    }
}


function mapEIP7702Authorization(src: rpc.EIP7702AuthorizationItem): EIP7702Authorization {
    if ('chain_id' in src) {
        return {
            chainId: toQty(src.chain_id),
            address: src.address,
            nonce: BigInt(src.nonce),
            yParity: src.signature.odd_y_parity ? 1 : 0,
            r: src.signature.r,
            s: src.signature.s
        }
    }

    return {
        chainId: src.chainId,
        address: src.address,
        nonce: BigInt(src.nonce),
        yParity: qty2Int(src.yParity),
        r: src.r,
        s: src.s
    }
}


function mapTempoCall(src: rpc.TempoCall): TempoCall {
    return {
        to: src.to ? src.to.toLowerCase() : undefined,
        value: src.value,
        input: src.input
    }
}


function mapTempoPrimitiveSignature(src: rpc.TempoPrimitiveSignature): TempoPrimitiveSignature {
    switch (src.type) {
        case 'secp256k1':
            return {
                type: 'secp256k1',
                r: src.r,
                s: src.s,
                yParity: src.yParity != null ? qty2Int(src.yParity) : undefined,
                v: src.v != null ? qty2Int(src.v) : undefined,
            }
        case 'p256':
            return {
                type: 'p256',
                r: src.r,
                s: src.s,
                pubKeyX: src.pubKeyX,
                pubKeyY: src.pubKeyY,
                preHash: src.preHash,
            }
        case 'webAuthn':
            return {
                type: 'webAuthn',
                r: src.r,
                s: src.s,
                pubKeyX: src.pubKeyX,
                pubKeyY: src.pubKeyY,
                webauthnData: src.webauthnData,
            }
        default:
            throw unexpectedCase((src as any).type)
    }
}


function mapTempoAccountSignature(src: rpc.TempoAccountSignature): TempoAccountSignature {
    if (typeof src === 'string') return src
    return mapTempoPrimitiveSignature(src)
}


function mapTempoSignature(src: rpc.TempoSignatureObject): TempoSignature {
    if (typeof src === 'object' && 'userAddress' in src) {
        let result: TempoKeychainSignature = {
            userAddress: src.userAddress.toLowerCase(),
            signature: mapTempoAccountSignature(src.signature)
        }
        if (src.version != null) result.version = src.version
        return result
    }
    return mapTempoAccountSignature(src)
}


function mapTempoSignedAuthorization(src: rpc.TempoSignedAuthorization): TempoSignedAuthorization {
    return {
        chainId: src.chainId,
        address: src.address.toLowerCase(),
        nonce: qty2Uint64(src.nonce),
        signature: mapTempoSignature(src.signature),
    }
}


function mapTempoTokenLimit(src: rpc.TempoTokenLimit): TempoTokenLimit {
    return {
        token: src.token.toLowerCase(),
        limit: src.limit,
        period: src.period ?? undefined
    }
}


function mapTempoSelectorRule(src: rpc.TempoSelectorRule): TempoSelectorRule {
    return {
        selector: src.selector,
        recipients: src.recipients?.map(r => r.toLowerCase())
    }
}


function mapTempoCallScope(src: rpc.TempoCallScope): TempoCallScope {
    return {
        target: src.target.toLowerCase(),
        selectorRules: src.selectorRules?.map(mapTempoSelectorRule)
    }
}


function mapTempoSignedKeyAuthorization(src: rpc.TempoSignedKeyAuthorization): TempoSignedKeyAuthorization {
    return {
        chainId: src.chainId,
        keyType: src.keyType,
        keyId: src.keyId.toLowerCase(),
        expiry: src.expiry ?? undefined,
        limits: src.limits?.map(mapTempoTokenLimit),
        signature: mapTempoAccountSignature(src.signature),
        allowedCalls: src.allowedCalls?.map(mapTempoCallScope),
        witness: src.witness ?? undefined,
        isAdmin: src.isAdmin ?? undefined,
        account: src.account ? src.account.toLowerCase() : undefined
    }
}


function mapTempoFeePayerSignature(src: {v: string, r: string, s: string}): TempoFeePayerSignature {
    return {
        v: qty2Int(src.v),
        r: src.r,
        s: src.s
    }
}


// Some nodes leave `yParity` out of typed transactions. For the EIP-2930, EIP-1559, EIP-4844
// and EIP-7702 envelopes `v` is the y-parity itself, so it is taken from there. Legacy
// transactions have no y-parity field, and other types (system, deposit, chain-specific) are
// left as the node returned them.
const V_IS_Y_PARITY_TYPES = new Set([1, 2, 3, 4])


function mapYParity(src: rpc.Transaction): number | undefined {
    if (src.yParity) return qty2Int(src.yParity)
    if (src.type == null || src.v == null || !V_IS_Y_PARITY_TYPES.has(qty2Int(src.type))) return undefined
    let v = qty2Int(src.v)
    return v === 0 || v === 1 ? v : undefined
}


// The OP Stack post-execution transaction (0x7d) has no nonce, and the archive keeps one for
// every transaction, so it is stored as 0. Any other transaction without a nonce is an error.
function mapNonce(src: rpc.Transaction): Uint64 {
    if (src.nonce == null && rpc.isPostExecTransaction(src)) return 0
    return qty2Uint64(assertNotNull(src.nonce, 'transaction nonce is missing'))
}


function mapTransaction(src: rpc.Transaction, receipt?: rpc.Receipt): Transaction {
    return {
        transactionIndex: qty2Int(src.transactionIndex),
        hash: src.hash,
        nonce: mapNonce(src),
        from: src.from.toLowerCase(),
        to: src.to ? src.to.toLowerCase() : undefined,
        input: src.input ?? undefined,
        value: src.value ?? undefined,
        type: src.type ? qty2Int(src.type) : undefined,
        gas: src.gas,
        gasPrice: src.gasPrice ?? undefined,
        maxFeePerGas: src.maxFeePerGas ?? undefined,
        maxPriorityFeePerGas: src.maxPriorityFeePerGas ?? undefined,
        v: src.v ?? undefined,
        r: src.r ?? undefined,
        s: src.s ?? undefined,
        yParity: mapYParity(src),
        accessList: src.accessList?.map(mapAccessListItem),
        chainId: src.chainId ? safeQty2Int(src.chainId) : undefined,
        maxFeePerBlobGas: src.maxFeePerBlobGas ?? undefined,
        blobVersionedHashes: src.blobVersionedHashes ?? undefined,
        authorizationList: src.authorizationList?.map(mapEIP7702Authorization),
        timeoutTimestamp: src.timeoutTimestamp ?? undefined,
        calls: src.calls?.map(mapTempoCall),
        nonceKey: src.nonceKey ?? undefined,
        signature: src.signature ? mapTempoSignature(src.signature) : undefined,
        feeToken: src.feeToken ? src.feeToken.toLowerCase() : undefined,
        feePayerSignature: src.feePayerSignature ? mapTempoFeePayerSignature(src.feePayerSignature) : undefined,
        validBefore: src.validBefore ?? undefined,
        validAfter: src.validAfter ?? undefined,
        aaAuthorizationList: src.aaAuthorizationList?.map(mapTempoSignedAuthorization),
        keyAuthorization: src.keyAuthorization ? mapTempoSignedKeyAuthorization(src.keyAuthorization) : undefined,
        contractAddress: receipt?.contractAddress ? receipt?.contractAddress.toLowerCase() : undefined,
        cumulativeGasUsed: receipt?.cumulativeGasUsed,
        effectiveGasPrice: receipt?.effectiveGasPrice ?? undefined,
        gasUsed: receipt?.gasUsed,
        logsBloom: receipt?.logsBloom,
        status: receipt?.status ? qty2Int(receipt.status) : undefined,
        blobGasUsed: receipt?.blobGasUsed ?? undefined,
        blobGasPrice: receipt?.blobGasPrice ?? undefined,
        l1BaseFeeScalar: receipt?.l1BaseFeeScalar ? qty2Int(receipt.l1BaseFeeScalar) : undefined,
        l1BlobBaseFee: receipt?.l1BlobBaseFee ?? undefined,
        l1BlobBaseFeeScalar: receipt?.l1BlobBaseFeeScalar ? qty2Int(receipt.l1BlobBaseFeeScalar) : undefined,
        l1Fee: receipt?.l1Fee ?? undefined,
        l1FeeScalar: receipt?.l1FeeScalar ? toFloat(receipt.l1FeeScalar) : undefined,
        l1GasPrice: receipt?.l1GasPrice ?? undefined,
        l1GasUsed: receipt?.l1GasUsed ?? undefined,
    }
}


function mapBlockHeader(src: rpc.GetBlock): BlockHeader {
    return {
        number: qty2Int(src.number),
        hash: src.hash,
        parentHash: src.parentHash,
        timestamp: qty2Int(src.timestamp),
        transactionsRoot: src.transactionsRoot,
        receiptsRoot: src.receiptsRoot,
        stateRoot: src.stateRoot,
        logsBloom: src.logsBloom,
        sha3Uncles: src.sha3Uncles,
        extraData: src.extraData,
        miner: src.miner,
        nonce: src.nonce ?? undefined,
        mixHash: src.mixHash ?? undefined,
        size: qty2Int(src.size),
        gasLimit: src.gasLimit,
        gasUsed: src.gasUsed,
        difficulty: src.difficulty ?? undefined,
        totalDifficulty: src.totalDifficulty ?? undefined,
        baseFeePerGas: src.baseFeePerGas ?? undefined,
        uncles: src.uncles ?? undefined,
        withdrawals: src.withdrawals ?? undefined,
        withdrawalsRoot: src.withdrawalsRoot ?? undefined,
        blobGasUsed: src.blobGasUsed ?? undefined,
        excessBlobGas: src.excessBlobGas ?? undefined,
        parentBeaconBlockRoot: src.parentBeaconBlockRoot ?? undefined,
        requestsHash: src.requestsHash ?? undefined,
        l1BlockNumber: src.l1BlockNumber ? qty2Int(src.l1BlockNumber) : undefined,
        mainBlockGeneralGasLimit: src.mainBlockGeneralGasLimit ?? undefined,
        sharedGasLimit: src.sharedGasLimit ?? undefined,
        timestampMillisPart: src.timestampMillisPart ?? undefined,
        consensusContext: src.consensusContext ? mapTempoConsensusContext(src.consensusContext) : undefined,
        blockExtraData: src.blockExtraData ?? undefined,
        blockGasCost: src.blockGasCost ?? undefined,
        extDataGasUsed: src.extDataGasUsed ?? undefined,
        extDataHash: src.extDataHash ?? undefined,
        minDelayExcess: src.minDelayExcess ?? undefined,
        timestampMilliseconds: src.timestampMilliseconds ?? undefined,
        targetExponent: src.targetExponent ?? undefined,
        minPriceExponent: src.minPriceExponent ?? undefined,
        settledHeight: src.settledHeight ?? undefined,
        settledGasUnix: src.settledGasUnix ?? undefined,
        settledGasNumerator: src.settledGasNumerator ?? undefined,
        settledExcess: src.settledExcess ?? undefined,
    }
}


function mapTempoConsensusContext(ctx: rpc.TempoConsensusContext): TempoConsensusContext {
    return {
        epoch: ctx.epoch,
        view: ctx.view,
        parentView: ctx.parentView,
        proposer: ctx.proposer.toLowerCase(),
    }
}


export interface MappingOptions {
    withTraces?: boolean
    withStateDiffs?: boolean
    checkLogIndex?: boolean
    checkCumulativeGasUsed?: boolean
}


export function mapRpcBlock(src: rpc.Block, options?: MappingOptions): Block {
    let block: Block = {
        header: mapBlockHeader(src.block),
        transactions: [],
        logs: [],
        traces: options?.withTraces ? [] : undefined,
        stateDiffs: options?.withStateDiffs ? [] : undefined,
    }

    let txIndex = new Map()
    for (let i = 0; i < src.block.transactions.length; i++) {
        let tx = src.block.transactions[i] as rpc.Transaction
        assert(typeof tx !== 'string')
        txIndex.set(getTxHash(tx), i)
        let receipt = src.receipts?.[i]
        if (receipt) {
            assert(tx.hash == receipt.transactionHash)
        }
        block.transactions.push(mapTransaction(tx, receipt))
    }

    if (src.logs) {
        for (let i = 0; i < src.logs.length; i++) {
            let log = src.logs[i]
            block.logs.push(mapLog(log))
        }
    }

    if (src.receipts) {
        assert(block.logs.length == 0)
        for (let i = 0; i < src.receipts.length; i++) {
            let receipt = src.receipts[i]
            for (let j = 0; j < receipt.logs.length; j++) {
                let log = receipt.logs[j]
                block.logs.push(mapLog(log))
            }
        }
    }

    if (options?.withTraces) {
        if (src.debugFrames) {
            for (let i = 0; i < src.debugFrames.length; i++) {
                let frame = src.debugFrames[i]
                if (frame == null) continue
                for (let trace of mapDebugFrame(i, frame)) {
                    block.traces!.push(trace)
                }
            }
        } else if (src.traceReplays) {
            for (let rep of src.traceReplays) {
                let transactionHash = assertNotNull(rep.transactionHash)
                let transactionIndex = assertNotNull(txIndex.get(transactionHash))
                if (rep.trace) {
                    for (let frame of rep.trace) {
                        block.traces!.push(mapTrace(frame, transactionIndex))
                    }
                }
            }
        }
    }

    if (options?.withStateDiffs) {
        if (src.debugStateDiffs) {
            for (let i = 0; i < src.debugStateDiffs.length; i++) {
                let diffs = src.debugStateDiffs[i]
                if (diffs == null) continue
                for (let diff of mapDebugStateDiff(i, diffs)) {
                    block.stateDiffs!.push(diff)
                }
            }
        } else if (src.traceReplays) {
            for (let rep of src.traceReplays) {
                let transactionHash = assertNotNull(rep.transactionHash)
                let transactionIndex = assertNotNull(txIndex.get(transactionHash))
                if (rep.stateDiff) {
                    for (let diff of mapReplayStateDiff(rep.stateDiff, transactionIndex)) {
                        if (diff.kind != '=') {
                            block.stateDiffs!.push(diff)
                        }
                    }
                }
            }
        }
    }

    return block
}


export function mapRawBlock(raw: RawBlock, options?: MappingOptions): Block {
    let block: Block = {
        header: mapBlockHeader(raw),
        transactions: [],
        logs: [],
        traces: options?.withTraces ? [] : undefined,
        stateDiffs: options?.withStateDiffs ? [] : undefined
    }

    let prevCumulativeGasUsed = 0n
    for (let tx of raw.transactions) {
        let transactionIndex = qty2Int(tx.transactionIndex)
        block.transactions.push(mapTransaction(tx, tx.receipt_))

        if (tx.receipt_) {
            for (let log of tx.receipt_.logs) {
                let normalized = mapLog(log)
                block.logs.push(normalized)
            }

            if (options?.checkCumulativeGasUsed) {
                let cumulativeGasUsed = BigInt(tx.receipt_.cumulativeGasUsed)
                assert.equal(cumulativeGasUsed, prevCumulativeGasUsed + BigInt(tx.receipt_.gasUsed))
                prevCumulativeGasUsed = cumulativeGasUsed
            }
        }

        if (options?.withTraces) {
            if (tx.debugFrame_) {
                for (let frame of mapDebugFrame(transactionIndex, tx.debugFrame_)) {
                    block.traces!.push(frame)
                }
            } else if (tx.traceReplay_?.trace) {
                for (let frame of tx.traceReplay_.trace) {
                    block.traces!.push(mapTrace(frame, transactionIndex))
                }
            }
        }

        if (options?.withStateDiffs) {
            if (tx.debugStateDiff_) {
                for (let diff of mapDebugStateDiff(transactionIndex, tx.debugStateDiff_)) {
                    block.stateDiffs!.push(diff)
                }
            } else if (tx.traceReplay_?.stateDiff) {
                for (let diff of mapReplayStateDiff(tx.traceReplay_.stateDiff, transactionIndex)) {
                    if (diff.kind != '=') {
                        block.stateDiffs!.push(diff)
                    }
                }
            }
        }
    }

    if (raw.logs_) {
        assert(block.logs.length == 0)
        for (let log of raw.logs_) {
            let normalized = mapLog(log)
            block.logs.push(normalized)
        }
    }

    if (options?.checkLogIndex) {
        let logIndex = 0
        for (let log of block.logs) {
            assert.equal(log.logIndex, logIndex++)
        }
    }

    return block
}


function isEmpty(obj: object): boolean {
    for (let _ in obj) {
        return false
    }
    return true
}


function toFloat(val: string) {
    let float = parseFloat(val)
    assert(!Number.isNaN(float))
    return float
}
