import {decodeHex, toHex} from '@subsquid/util-internal-hex'
import {addErrorContext, assertNotNull, unexpectedCase} from '@subsquid/util-internal'
import {createMPT} from '@ethereumjs/mpt'
import {RLP} from '@ethereumjs/rlp'
import {bigIntToUnpaddedBytes, concatBytes, setLengthLeft, hexToBytes, PrefixedHexString} from '@ethereumjs/util'
import {keccak256} from 'ethereum-cryptography/keccak'
import secp256k1 from 'secp256k1'
import {
    Transaction,
    AccessListItem,
    EIP7702AuthorizationItem,
    TempoCall,
    TempoSignatureObject,
    TempoPrimitiveSignature,
    TempoAccountSignature,
    TempoConfigurableAccountSignature,
    TempoKeychainSignature,
    TempoSignedAuthorization,
    TempoSignedKeyAuthorization,
    TempoTokenLimit,
    TempoCallScope,
    TempoSelectorRule,
    TempoConsensusContext,
    GetBlock,
    Log,
    Receipt,
    Withdrawal,
    BlockAccessList,
    BlockAccessListChange,
} from './rpc-data'
import {qty2Int} from './util'
import {Bytes20, Bytes32, Qty} from './types'


export function blockHash(block: GetBlock) {
    let encoded = RLP.encode(ethereumHeaderFields(block))
    return toHex(keccak256(encoded))
}


// Placeholder for an absent optional header field; RLP-encodes to 0x80 (the
// empty byte string), matching coreth's handling of nil optional fields.
const EMPTY_BUFFER = Buffer.alloc(0)


function bigintOrEmpty(value: string | null | undefined): bigint | Buffer {
    return value == null ? EMPTY_BUFFER : BigInt(value)
}


function decodeHexOrEmpty(value: string | null | undefined): Buffer {
    return value == null ? EMPTY_BUFFER : decodeHex(value)
}


const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'


/**
 * The OP Stack post-execution transaction (Lagoon upgrade): type 0x7d, sent by the zero address,
 * with no nonce, no fees and no signature. At most one ends a block, and it never executes: its
 * `input` is the RLP payload the block's transactions are settled by.
 *
 * ZKsync OS gives type 0x7d to its system transaction, sent by the bootloader address, so the
 * sender is checked too.
 *
 * https://specs.optimism.io/protocol/lagoon/post-exec.html
 */
export function isPostExecTransaction(tx: Pick<Transaction, 'type' | 'from'>): boolean {
    return tx.type == '0x7d' && tx.from.toLowerCase() == ZERO_ADDRESS
}


// Every signed transaction type has a nonce; only the OP Stack post-execution
// transaction (0x7d) leaves it out, and that one has its own encoding.
function txNonce(tx: Transaction): bigint {
    return BigInt(assertNotNull(tx.nonce, 'tx.nonce is missing'))
}


function trimTrailingEmpty(fields: any[]) {
    while (fields.length > 0 && fields[fields.length - 1] === EMPTY_BUFFER) {
        fields.pop()
    }
}


/**
 * Block hash for Avalanche C-Chain networks. The header extends the geth
 * layout with `extDataHash` and optional extras:
 * https://github.com/ava-labs/avalanchego/blob/master/vms/saevm/cchain/README.md#block-header-changes
 */
export function avalancheBlockHash(block: GetBlock) {
    let fields: any[] = [
        decodeHex(block.parentHash),
        decodeHex(block.sha3Uncles),
        decodeHex(block.miner),
        decodeHex(block.stateRoot),
        decodeHex(block.transactionsRoot),
        decodeHex(block.receiptsRoot),
        decodeHex(block.logsBloom),
        BigInt(assertNotNull(block.difficulty, 'block.difficulty is missing')),
        BigInt(block.number),
        BigInt(block.gasLimit),
        BigInt(block.gasUsed),
        BigInt(block.timestamp),
        decodeHex(block.extraData),
        decodeHex(assertNotNull(block.mixHash, 'block.mixHash is missing')),
        decodeHex(assertNotNull(block.nonce, 'block.nonce is missing')),
        decodeHex(assertNotNull(block.extDataHash, 'block.extDataHash is missing')),
        // optional fields
        bigintOrEmpty(block.baseFeePerGas),
        bigintOrEmpty(block.extDataGasUsed),
        bigintOrEmpty(block.blockGasCost),
        bigintOrEmpty(block.blobGasUsed),
        bigintOrEmpty(block.excessBlobGas),
        decodeHexOrEmpty(block.parentBeaconBlockRoot),
        bigintOrEmpty(block.timestampMilliseconds),
        bigintOrEmpty(block.minDelayExcess),
        bigintOrEmpty(block.targetExponent),
        bigintOrEmpty(block.minPriceExponent),
        bigintOrEmpty(block.settledHeight),
        bigintOrEmpty(block.settledGasUnix),
        bigintOrEmpty(block.settledGasNumerator),
        bigintOrEmpty(block.settledExcess),
    ]
    trimTrailingEmpty(fields)
    return toHex(keccak256(RLP.encode(fields)))
}


export function extDataHash(block: GetBlock): Bytes32 {
    let extData = decodeHex(assertNotNull(block.blockExtraData, 'block.blockExtraData is missing'))
    return toHex(keccak256(RLP.encode(extData)))
}


/**
 * Encode a TempoConsensusContext for RLP: [epoch, view, parent_view, proposer_bytes]
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/header.rs
 */
function encodeTempoConsensusContext(ctx: TempoConsensusContext) {
    return [
        BigInt(ctx.epoch),
        BigInt(ctx.view),
        BigInt(ctx.parentView),
        decodeHex(ctx.proposer),
    ]
}


/**
 * Compute block hash for Tempo networks.
 *
 * Tempo's TempoHeader wraps the standard Ethereum Header as a nested struct:
 *   rlp([general_gas_limit, shared_gas_limit, timestamp_millis_part, rlp([...standard_header_fields])])
 *
 * The inner Header is RLP-encoded as its own list, producing a nested RLP structure.
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/header.rs
 */
export function tempoBlockHash(block: GetBlock) {
    let fields = [
        BigInt(assertNotNull(block.mainBlockGeneralGasLimit, 'block.mainBlockGeneralGasLimit is missing')),
        BigInt(assertNotNull(block.sharedGasLimit, 'block.sharedGasLimit is missing')),
        BigInt(assertNotNull(block.timestampMillisPart, 'block.timestampMillisPart is missing')),
        ethereumHeaderFields(block),
    ]
    // Trailing optional field: only encoded when present (post-fork blocks)
    // https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/header.rs
    if (block.consensusContext) {
        fields.push(encodeTempoConsensusContext(block.consensusContext))
    }
    let encoded = RLP.encode(fields)
    return toHex(keccak256(encoded))
}


function ethereumHeaderFields(block: GetBlock) {
    let fields: any[] = [
        decodeHex(block.parentHash),
        decodeHex(block.sha3Uncles),
        decodeHex(block.miner),
        decodeHex(block.stateRoot),
        decodeHex(block.transactionsRoot),
        decodeHex(block.receiptsRoot),
        decodeHex(block.logsBloom),
        BigInt(assertNotNull(block.difficulty, 'block.difficuly is missing')),
        BigInt(block.number),
        BigInt(block.gasLimit),
        BigInt(block.gasUsed),
        BigInt(block.timestamp),
        decodeHex(block.extraData),
        decodeHex(assertNotNull(block.mixHash, 'block.mixHash is missing')),
        decodeHex(assertNotNull(block.nonce, 'block.nonce is missing'))
    ]

    // https://eips.ethereum.org/EIPS/eip-1559#block-hash-changing
    if (block.baseFeePerGas) {
        fields.push(BigInt(block.baseFeePerGas))
    }

    // https://eips.ethereum.org/EIPS/eip-4895#new-field-in-the-execution-payload-header-withdrawals-root
    if (block.withdrawalsRoot) {
        fields.push(decodeHex(block.withdrawalsRoot))
    }

    // https://eips.ethereum.org/EIPS/eip-4844#header-extension
    if (block.blobGasUsed && block.excessBlobGas) {
        fields.push(BigInt(block.blobGasUsed))
        fields.push(BigInt(block.excessBlobGas))
    }

    // https://eips.ethereum.org/EIPS/eip-4788#block-structure-and-validity
    if (block.parentBeaconBlockRoot) {
        fields.push(decodeHex(block.parentBeaconBlockRoot))
    }

    // https://eips.ethereum.org/EIPS/eip-7685
    if (block.requestsHash) {
        fields.push(decodeHex(block.requestsHash))
    }

    // https://eips.ethereum.org/EIPS/eip-7928
    if (block.blockAccessListHash) {
        fields.push(decodeHex(block.blockAccessListHash))
    }

    // https://eips.ethereum.org/EIPS/eip-7843
    if (block.slotNumber) {
        fields.push(BigInt(block.slotNumber))
    }

    return fields
}


function decodeAccessList(accessList: AccessListItem[]) {
    return accessList.map(item => {
        let storageKeys = 'storageKeys' in item ? item.storageKeys : item.storage_keys
        return [
            decodeHex(item.address),
            storageKeys.map(key => decodeHex(key))
        ]
    })
}


function decodeAuthorizationList(authorizationList: EIP7702AuthorizationItem[]) {
    return authorizationList.map(item => {
        if ('chain_id' in item) {
            return [
                BigInt(item.chain_id),
                decodeHex(item.address),
                BigInt(item.nonce),
                BigInt(item.signature.odd_y_parity ? 1 : 0),
                BigInt(item.signature.r),
                BigInt(item.signature.s)
            ]
        }

        return [
            BigInt(item.chainId),
            decodeHex(item.address),
            BigInt(item.nonce),
            BigInt(item.yParity),
            BigInt(item.r),
            BigInt(item.s)
        ]
    })
}


export function encodeTransaction(tx: Transaction): Buffer {
    if (tx.type == '0x0') {
        return Buffer.from(
            RLP.encode([
                txNonce(tx),
                BigInt(assertNotNull(tx.gasPrice, 'tx.gasPrice is missing')),
                BigInt(tx.gas),
                tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
                BigInt(assertNotNull(tx.value, 'tx.value is missing')),
                tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
                BigInt(assertNotNull(tx.v, 'tx.v is missing')),
                BigInt(assertNotNull(tx.r, 'tx.r is missing')),
                BigInt(assertNotNull(tx.s, 'tx.s is missing')),
            ])
        )
    } else if (tx.type == '0x1') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.gasPrice, 'tx.gasPrice is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
            decodeAccessList(tx.accessList ?? []),
            BigInt(assertNotNull(tx.v, 'tx.v is missing')),
            BigInt(assertNotNull(tx.r, 'tx.r is missing')),
            BigInt(assertNotNull(tx.s, 'tx.s is missing')),
        ])
        return Buffer.concat([Buffer.from([0x01]), Buffer.from(payload)])
    } else if (tx.type == '0x2') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
            decodeAccessList(tx.accessList ?? []),
            BigInt(assertNotNull(tx.v, 'tx.v is missing')),
            BigInt(assertNotNull(tx.r, 'tx.r is missing')),
            BigInt(assertNotNull(tx.s, 'tx.s is missing')),
        ])
        return Buffer.concat([Buffer.from([0x02]), Buffer.from(payload)])
    } else if (tx.type == '0x3') {
        // https://eips.ethereum.org/EIPS/eip-4844
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
            decodeAccessList(tx.accessList ?? []),
            BigInt(assertNotNull(tx.maxFeePerBlobGas, 'tx.maxFeePerBlobGas is missing')),
            assertNotNull(tx.blobVersionedHashes, 'tx.blobVersionedHashes is missing').map(decodeHex),
            BigInt(tx.yParity ?? assertNotNull(tx.v, 'tx.v is missing')),
            BigInt(assertNotNull(tx.r, 'tx.r is missing')),
            BigInt(assertNotNull(tx.s, 'tx.s is missing')),
        ])
        return Buffer.concat([Buffer.from([0x03]), Buffer.from(payload)])
    } else if (tx.type == '0x4') {
        // https://eips.ethereum.org/EIPS/eip-7702
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
            decodeAccessList(tx.accessList ?? []),
            decodeAuthorizationList(tx.authorizationList ?? []),
            BigInt(tx.yParity ?? assertNotNull(tx.v, 'tx.v is missing')),
            BigInt(assertNotNull(tx.r, 'tx.r is missing')),
            BigInt(assertNotNull(tx.s, 'tx.s is missing')),
        ])
        return Buffer.concat([Buffer.from([0x04]), Buffer.from(payload)])
    } else if (tx.type == '0x64') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L338
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            decodeHex(assertNotNull(tx.requestId, 'tx.requestId is missing')),
            decodeHex(tx.from),
            decodeHex(assertNotNull(tx.to, 'tx.to is missing')),
            BigInt(assertNotNull(tx.value, 'tx.value is missing'))
        ])
        return Buffer.concat([Buffer.from([0x64]), Buffer.from(payload)])
    } else if (tx.type == '0x65') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L43
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            decodeHex(tx.from),
            txNonce(tx),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing'))
        ])
        return Buffer.concat([Buffer.from([0x65]), Buffer.from(payload)])
    } else if (tx.type == '0x66') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L104
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            decodeHex(assertNotNull(tx.requestId, 'tx.requestId is missing')),
            decodeHex(tx.from),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing'))
        ])
        return Buffer.concat([Buffer.from([0x66]), Buffer.from(payload)])
    } else if (tx.type == '0x68') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L161
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            decodeHex(tx.from),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeHex(assertNotNull(tx.ticketId, 'tx.ticketId is missing')),
            decodeHex(assertNotNull(tx.refundTo, 'tx.refundTo is missing')),
            BigInt(assertNotNull(tx.maxRefund, 'tx.maxRefund is missing')),
            BigInt(assertNotNull(tx.submissionFeeRefund, 'tx.submissionFeeRefund is missing'))
        ])
        return Buffer.concat([Buffer.from([0x68]), Buffer.from(payload)])
    } else if (tx.type == '0x69') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L232
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            decodeHex(assertNotNull(tx.requestId, 'tx.requestId is missing')),
            decodeHex(tx.from),
            BigInt(assertNotNull(tx.l1BaseFee, 'tx.l1BaseFee is missing')),
            BigInt(assertNotNull(tx.depositValue, 'tx.depositValue is missing')),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.retryTo ? decodeHex(tx.retryTo) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.retryValue, 'tx.retryValue is missing')),
            decodeHex(assertNotNull(tx.beneficiary, 'tx.beneficiary is missing')),
            BigInt(assertNotNull(tx.maxSubmissionFee, 'tx.maxSubmissionFee is missing')),
            decodeHex(assertNotNull(tx.refundTo, 'tx.refundTo is missing')),
            tx.retryData ? decodeHex(tx.retryData) : Buffer.alloc(0),
        ])
        return Buffer.concat([Buffer.from([0x69]), Buffer.from(payload)])
    } else if (tx.type == '0x6a') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L387
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
        ])
        return Buffer.concat([Buffer.from([0x6a]), Buffer.from(payload)])
    } else if (tx.type == '0x3f') {
        // Stable v1.4.0 custom transaction type
        // EIP-1559 base fields + nonceKey and timeoutTimestamp appended after the signature
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            tx.input ? decodeHex(tx.input) : Buffer.alloc(0),
            decodeAccessList(tx.accessList ?? []),
            BigInt(tx.yParity ?? assertNotNull(tx.v, 'tx.v is missing')),
            BigInt(assertNotNull(tx.r, 'tx.r is missing')),
            BigInt(assertNotNull(tx.s, 'tx.s is missing')),
            // nonceKey is a quantity (uint), not a byte string
            BigInt(assertNotNull(tx.nonceKey, 'tx.nonceKey is missing')),
            BigInt(tx.timeoutTimestamp ?? 0),
        ])
        return Buffer.concat([Buffer.from([0x3f]), Buffer.from(payload)])
    } else if (tx.type == '0x76') {
        // Tempo native transaction type (batched calls, multi-sig)
        // EIP-2718 encoding: 0x76 || rlp([...tx_fields, signature_bytes])
        // https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tempo_transaction.rs
        let payload = RLP.encode(encodeTempoTransactionFields(tx))
        return Buffer.concat([Buffer.from([0x76]), Buffer.from(payload)])
    } else if (tx.type == '0x7e' && tx.queueIndex != null) {
        // Scroll L1 message, which shares the type byte with OP deposits
        // https://github.com/scroll-tech/go-ethereum/blob/develop/core/types/l1_message_tx.go
        let payload = RLP.encode([
            BigInt(tx.queueIndex),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeHex(assertNotNull(tx.sender, 'tx.sender is missing'))
        ])
        return Buffer.concat([Buffer.from([0x7e]), Buffer.from(payload)])
    } else if (tx.type == '0x7e') {
        // https://github.com/ethereum-optimism/optimism/blob/9ff3ebb3983be52c3ca189423ae7b4aec94e0fde/specs/deposits.md#the-deposited-transaction-type
        let payload = RLP.encode([
            decodeHex(assertNotNull(tx.sourceHash, 'tx.sourceHash is missing')),
            decodeHex(tx.from),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(tx.mint ?? 0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            BigInt(tx.gas),
            0, // check if 0 is capable to substitute false
            decodeHex(assertNotNull(tx.input, 'tx.input is missing'))
        ])
        return Buffer.concat([Buffer.from([0x7e]), Buffer.from(payload)])
    } else if (isPostExecTransaction(tx)) {
        // 0x7d followed by the payload's own RLP list, which the node returns as `input`
        // https://specs.optimism.io/protocol/lagoon/post-exec.html#encoding
        return Buffer.concat([Buffer.from([0x7d]), decodeHex(assertNotNull(tx.input, 'tx.input is missing'))])
    } else {
        throw unexpectedCase(tx.type)
    }
}


/**
 * Encode a Tempo Call for RLP: [to, value, input]
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tempo_transaction.rs
 */
function encodeTempoCall(call: TempoCall): any[] {
    return [
        call.to ? decodeHex(call.to) : Buffer.alloc(0),
        BigInt(call.value),
        decodeHex(call.input),
    ]
}


/**
 * Encode a Tempo primitive signature (secp256k1/P256/WebAuthn) as raw bytes.
 *
 * Byte formats (from PrimitiveSignature::to_bytes):
 * - secp256k1: r(32) || s(32) || v(1) = 65 bytes, NO type prefix (backward compat)
 * - P256: 0x01 || r(32) || s(32) || pubKeyX(32) || pubKeyY(32) || preHash(1) = 130 bytes
 * - WebAuthn: 0x02 || webauthnData(var) || r(32) || s(32) || pubKeyX(32) || pubKeyY(32)
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tt_signature.rs
 */
function encodeTempoPrimitiveSignatureBytes(sig: TempoPrimitiveSignature): Uint8Array {
    let r = setLengthLeft(bigIntToUnpaddedBytes(BigInt(sig.r)), 32)
    let s = setLengthLeft(bigIntToUnpaddedBytes(BigInt(sig.s)), 32)

    switch (sig.type) {
        case 'secp256k1': {
            // Alloy's Signature::as_bytes() uses legacy v format: 27 + y_parity
            let v = qty2Int(assertNotNull(sig.yParity ?? sig.v, 'secp256k1 sig missing yParity/v'))
            return concatBytes(r, s, new Uint8Array([v + 27]))
        }
        case 'p256': {
            let pubKeyX = decodeHex(sig.pubKeyX)
            let pubKeyY = decodeHex(sig.pubKeyY)
            let preHash = sig.preHash ? 1 : 0
            return concatBytes(new Uint8Array([0x01]), r, s, pubKeyX, pubKeyY, new Uint8Array([preHash]))
        }
        case 'webAuthn': {
            let webauthnData = decodeHex(sig.webauthnData)
            let pubKeyX = decodeHex(sig.pubKeyX)
            let pubKeyY = decodeHex(sig.pubKeyY)
            return concatBytes(new Uint8Array([0x02]), webauthnData, r, s, pubKeyX, pubKeyY)
        }
        default:
            throw unexpectedCase((sig as any).type)
    }
}


// Tempo SIGNATURE_TYPE_CONFIGURABLE_ACCOUNT
const TEMPO_CONFIGURABLE_ACCOUNT_TYPE = 0x05


/**
 * The node leaves the type byte out of the JSON, but the wire form has it:
 * 0x05 || rlp(account, config, signatures, ...)
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/configurable_account/mod.rs
 */
function encodeTempoConfigurableAccountBytes(sig: TempoConfigurableAccountSignature): Uint8Array {
    return concatBytes(new Uint8Array([TEMPO_CONFIGURABLE_ACCOUNT_TYPE]), decodeHex(sig))
}


function encodeTempoAccountSignatureBytes(sig: TempoAccountSignature): Uint8Array {
    if (isConfigurableAccountSignature(sig)) {
        return encodeTempoConfigurableAccountBytes(sig)
    }
    return encodeTempoPrimitiveSignatureBytes(sig)
}


/**
 * Encode a Tempo signature (primitive, Keychain or configurable account) as raw bytes.
 *
 * Keychain format: type_byte(0x03 or 0x04) || userAddress(20) || innerSignatureBytes
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tt_signature.rs
 */
function encodeTempoSignatureBytes(sig: TempoSignatureObject): Uint8Array {
    if (isKeychainSignature(sig)) {
        // Keychain V1 (0x03) is the serde default; V2 (0x04) only when explicit
        let typeByte = sig.version === 'v2' ? 0x04 : 0x03
        let userAddress = decodeHex(sig.userAddress)
        let innerBytes = encodeTempoAccountSignatureBytes(sig.signature)
        return concatBytes(new Uint8Array([typeByte]), userAddress, innerBytes)
    }
    return encodeTempoAccountSignatureBytes(sig)
}


function isConfigurableAccountSignature(
    sig: TempoSignatureObject | TempoAccountSignature
): sig is TempoConfigurableAccountSignature {
    return typeof sig === 'string'
}


function isKeychainSignature(sig: TempoSignatureObject): sig is TempoKeychainSignature {
    return typeof sig === 'object' && 'userAddress' in sig && sig.userAddress != null
}


/**
 * Encode a TempoSignedAuthorization for RLP: [chain_id, address, nonce, signature_bytes]
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tt_authorization.rs
 */
function encodeTempoSignedAuthorization(auth: TempoSignedAuthorization): any[] {
    return [
        BigInt(auth.chainId),
        decodeHex(auth.address),
        BigInt(auth.nonce),
        encodeTempoSignatureBytes(auth.signature),
    ]
}


/**
 * Map SignatureType string to its RLP-encoded u8 value.
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tempo_transaction.rs
 */
function tempoSignatureTypeToU8(keyType: string): number {
    switch (keyType) {
        case 'secp256k1': return 0
        case 'p256': return 1
        case 'webAuthn': return 2
        case 'configurableAccount': return 3
        default: throw unexpectedCase(keyType)
    }
}


// `selector`/`recipients` are non-optional `Vec`s in the Tempo spec: an empty
// allowlist is always encoded as an empty RLP list (0xc0), never omitted.
function encodeTempoSelectorRule(rule: TempoSelectorRule): any[] {
    return [
        decodeHex(rule.selector),
        (rule.recipients ?? []).map(decodeHex),
    ]
}


// `target`/`selectorRules` are non-optional in the Tempo spec: an empty rule
// list is always encoded as an empty RLP list (0xc0), never omitted.
function encodeTempoCallScope(scope: TempoCallScope): any[] {
    return [
        decodeHex(scope.target),
        (scope.selectorRules ?? []).map(encodeTempoSelectorRule),
    ]
}


// Placeholder for an absent (but non-trailing) optional RLP field: 0x80 (empty string).
const RLP_ABSENT = Buffer.alloc(0)


function encodeTempoTokenLimit(limit: TempoTokenLimit): any[] {
    // period is encoded as Option<NonZeroU64>: present only when non-zero (trailing canonical).
    let fields: any[] = [decodeHex(limit.token), BigInt(limit.limit)]
    if (limit.period != null && BigInt(limit.period) !== 0n) {
        fields.push(BigInt(limit.period))
    }
    return fields
}


/**
 * Encode a list of trailing optional RLP fields using canonical encoding:
 * trailing absent fields are dropped, while an absent field followed by a
 * present one is emitted as a placeholder (0x80).
 *
 * Each entry provides the field value when present, or `undefined` when absent.
 */
function encodeTrailingOptional(fields: (() => any)[]): any[] {
    let lastPresent = -1
    for (let i = 0; i < fields.length; i++) {
        if (fields[i]() !== undefined) lastPresent = i
    }
    let result: any[] = []
    for (let i = 0; i <= lastPresent; i++) {
        let value = fields[i]()
        result.push(value === undefined ? RLP_ABSENT : value)
    }
    return result
}


/**
 * Encode a SignedKeyAuthorization for RLP: [[chain_id, key_type, key_id, expiry?, limits?, allowed_calls?, witness?, is_admin?, account?], signature_bytes]
 *
 * The inner KeyAuthorization is a nested RLP list with trailing optional fields
 * using canonical encoding (None → omitted, Some → encoded).
 * The signature is encoded as an RLP byte string.
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/key_authorization.rs
 */
function encodeTempoSignedKeyAuthorization(auth: TempoSignedKeyAuthorization): any[] {
    let authFields: any[] = [
        BigInt(auth.chainId),
        tempoSignatureTypeToU8(auth.keyType),
        decodeHex(auth.keyId),
        ...encodeTrailingOptional([
            () => auth.expiry != null ? BigInt(auth.expiry) : undefined,
            () => auth.limits != null ? auth.limits.map(encodeTempoTokenLimit) : undefined,
            () => auth.allowedCalls != null ? auth.allowedCalls.map(encodeTempoCallScope) : undefined,
            () => auth.witness != null ? decodeHex(auth.witness) : undefined,
            // is_admin is encoded as Option<NonZeroU64>: Some(1) when true, omitted otherwise
            () => auth.isAdmin ? BigInt(1) : undefined,
            () => auth.account != null ? decodeHex(auth.account) : undefined,
        ]),
    ]

    return [
        authFields,
        encodeTempoAccountSignatureBytes(auth.signature),
    ]
}


/**
 * Encode all Tempo transaction fields + signature for the full signed encoding.
 *
 * RLP field order (from TempoTransaction::rlp_encode_fields_default + AASigned::rlp_encode):
 *   chain_id, max_priority_fee_per_gas, max_fee_per_gas, gas_limit, calls,
 *   access_list, nonce_key, nonce, valid_before, valid_after, fee_token,
 *   fee_payer_signature, tempo_authorization_list, [key_authorization], signature_bytes
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tt_signed.rs
 */
function encodeTempoTransactionFields(tx: Transaction): any[] {
    let sig = assertNotNull(tx.signature, 'tx.signature is missing for 0x76 tx')

    let fields: any[] = [
        BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
        BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
        BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
        BigInt(tx.gas),
        assertNotNull(tx.calls, 'tx.calls is missing for 0x76 tx').map(encodeTempoCall),
        decodeAccessList(tx.accessList ?? []),
        BigInt(assertNotNull(tx.nonceKey, 'tx.nonceKey is missing for 0x76 tx')),
        txNonce(tx),
        // valid_before: u64 when present, 0x80 (empty string) when null
        tx.validBefore != null ? BigInt(tx.validBefore) : Buffer.alloc(0),
        // valid_after: u64 when present, 0x80 (empty string) when null
        tx.validAfter != null ? BigInt(tx.validAfter) : Buffer.alloc(0),
        // fee_token: Address when present, 0x80 (empty string) when null
        tx.feeToken != null ? decodeHex(tx.feeToken) : Buffer.alloc(0),
        // fee_payer_signature (secp256k1 only): rlp([v, r, s]) when present, 0x80 when null
        tx.feePayerSignature != null
            ? [
                BigInt(assertNotNull(tx.feePayerSignature.v, 'fee_payer_signature missing v')),
                BigInt(assertNotNull(tx.feePayerSignature.r, 'fee_payer_signature missing r')),
                BigInt(assertNotNull(tx.feePayerSignature.s, 'fee_payer_signature missing s')),
            ]
            : Buffer.alloc(0),
        // tempo_authorization_list (aaAuthorizationList in JSON)
        (tx.aaAuthorizationList ?? []).map(encodeTempoSignedAuthorization),
    ]

    // key_authorization is truly optional — only encoded if present
    if (tx.keyAuthorization != null) {
        fields.push(encodeTempoSignedKeyAuthorization(tx.keyAuthorization))
    }

    // Append the main signature as RLP bytes string
    fields.push(encodeTempoSignatureBytes(sig))

    return fields
}


/**
 * Encode Tempo transaction fields for signing (encode_for_signing).
 *
 * Differences from the full encoding:
 * - fee_token is skipped (empty string) when fee_payer_signature is present
 * - fee_payer_signature is replaced with placeholder: 0x00 if present, 0x80 (empty) if absent
 * - No actual signature appended
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tempo_transaction.rs
 */
function encodeTempoTransactionFieldsForSigning(tx: Transaction): any[] {
    let skipFeeToken = tx.feePayerSignature != null

    let fields: any[] = [
        BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
        BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
        BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
        BigInt(tx.gas),
        assertNotNull(tx.calls, 'tx.calls is missing for 0x76 tx').map(encodeTempoCall),
        decodeAccessList(tx.accessList ?? []),
        BigInt(assertNotNull(tx.nonceKey, 'tx.nonceKey is missing for 0x76 tx')),
        txNonce(tx),
        tx.validBefore != null ? BigInt(tx.validBefore) : Buffer.alloc(0),
        tx.validAfter != null ? BigInt(tx.validAfter) : Buffer.alloc(0),
        // fee_token: skipped when fee_payer_signature is present
        !skipFeeToken && tx.feeToken != null ? decodeHex(tx.feeToken) : Buffer.alloc(0),
        // fee_payer_signature placeholder: 0x00 if present, 0x80 (empty string) if absent
        tx.feePayerSignature != null ? Buffer.from([0x00]) : Buffer.alloc(0),
        // tempo_authorization_list (aaAuthorizationList in JSON)
        (tx.aaAuthorizationList ?? []).map(encodeTempoSignedAuthorization),
    ]

    // key_authorization is truly optional — only encoded if present
    if (tx.keyAuthorization != null) {
        fields.push(encodeTempoSignedKeyAuthorization(tx.keyAuthorization))
    }

    return fields
}


export async function transactionsRoot(transactions: Transaction[]) {
    let trie = await createMPT()

    for (let idx = 0; idx < transactions.length; idx++) {
        let tx = transactions[idx]
        let key = RLP.encode(idx)
        let value: Buffer
        try {
            value = encodeTransaction(tx)
        } catch (err: any) {
            throw addErrorContext(err, {
                transactionIndex: qty2Int(tx.transactionIndex),
                transactionHash: tx.hash
            })
        }
        await trie.put(key, value)
    }

    return toHex(trie.root())
}


/**
 * The hash of a transaction is the hash of the same encoding the transactions root covers
 */
export function transactionHash(tx: Transaction): Bytes32 {
    return toHex(keccak256(encodeTransaction(tx)))
}


function decodeLogs(logs: Log[]) {
    return logs.map(log => [
        decodeHex(log.address),
        log.topics.map(topic => decodeHex(topic)),
        decodeHex(log.data)
    ])
}


export interface ReceiptEncodingOptions {
    /**
     * Use gasUsed instead of cumulativeGasUsed when encoding receipts.
     * Some RPC providers (Cosmos EVM) deviate from the Ethereum standard by using
     * per-transaction gas instead of cumulative.
     */
    useGasUsed?: boolean
}


/**
 * Pre-EIP-658 (Byzantium) receipts encode a 32-byte post-transaction state root
 * in place of the status flag.
 *
 * https://eips.ethereum.org/EIPS/eip-658
 */
function encodeReceiptStatusOrRoot(receipt: Receipt): number | Uint8Array {
    if (receipt.root != null) {
        return decodeHex(receipt.root)
    }
    return qty2Int(assertNotNull(receipt.status, 'receipt.status is missing'))
}


function encodeReceipt(receipt: Receipt, options?: ReceiptEncodingOptions): Buffer {
    let type = receipt.type == '0x0' ? Buffer.alloc(0) : RLP.encode(qty2Int(receipt.type))
    let payload: Uint8Array
    let gasField = options?.useGasUsed ? receipt.gasUsed : receipt.cumulativeGasUsed
    if (receipt.type == '0x7e' && receipt.depositReceiptVersion != null) {
        // A deposit receipt hashes its nonce and version only from Canyon on, when it
        // carries `depositReceiptVersion`. Before Canyon it is hashed like any other
        // typed receipt, even when it has a nonce (op-geth `Receipts.EncodeIndex`).
        // https://github.com/ethereum-optimism/specs/blob/main/specs/protocol/deposits.md#deposit-receipt
        payload = RLP.encode([
            qty2Int(assertNotNull(receipt.status, 'receipt.status is missing')),
            BigInt(gasField),
            decodeHex(receipt.logsBloom),
            decodeLogs(receipt.logs),
            BigInt(assertNotNull(receipt.depositNonce, 'receipt.depositNonce is missing')),
            BigInt(receipt.depositReceiptVersion),
        ])
    } else {
        payload = RLP.encode([
            encodeReceiptStatusOrRoot(receipt),
            BigInt(gasField),
            decodeHex(receipt.logsBloom),
            decodeLogs(receipt.logs),
        ])
    }
    return Buffer.concat([type, Buffer.from(payload)])
}


export async function receiptsRoot(receipts: Receipt[], options?: ReceiptEncodingOptions) {
    let trie = await createMPT()

    for (let idx = 0; idx < receipts.length; idx++) {
        let receipt = receipts[idx]
        let key = RLP.encode(idx)
        let value: Buffer
        try {
            value = encodeReceipt(receipt, options)
        } catch (err: any) {
            throw addErrorContext(err, {
                transactionIndex: qty2Int(receipt.transactionIndex),
                transactionHash: receipt.transactionHash
            })
        }
        await trie.put(key, value)
    }

    return toHex(trie.root())
}


function addToBloom(bloom: Uint8Array, entry: Uint8Array) {
    let hash = keccak256(entry)
    for (let idx of [0, 2, 4]) {
        let bitToSet = ((hash[idx] << 8) | hash[idx + 1]) & 0x07FF
        let bitIndex = 0x07FF - bitToSet
        let byteIndex = Math.floor(bitIndex / 8)
        let bitValue = 1 << (7 - (bitIndex % 8))
        bloom[byteIndex] = bloom[byteIndex] | bitValue
    }
}


export function logsBloom(logs: Log[]) {
    let bloom = new Uint8Array(256)

    for (let log of logs) {
        addToBloom(bloom, decodeHex(log.address))
        for (let topic of log.topics) {
            addToBloom(bloom, decodeHex(topic))
        }
    }

    return toHex(bloom)
}


/**
 * True when every bit set in `subset` is also set in `superset`.
 * Used to check whether a header logs bloom contains all the bits produced
 * by the receipt logs we have — possibly with extra, node-side bits on top.
 */
export function isBloomSuperset(superset: string, subset: string): boolean {
    let superBuf = decodeHex(superset)
    let subBuf = decodeHex(subset)
    for (let i = 0; i < superBuf.length; i++) {
        if ((superBuf[i] & subBuf[i]) !== subBuf[i]) return false
    }
    return true
}


function serializeTransaction(tx: Transaction): Uint8Array | undefined {
    if (tx.type == '0x0') {
        let fields = [
            txNonce(tx),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
        ]

        let v = tx.v ? qty2Int(tx.v) : undefined
        if (v != null && v !== 27 && v !== 28) {
            fields.push(BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')), 0n, 0n)
        }

        return RLP.encode(fields)
    } else if (tx.type == '0x1') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(tx.gasPrice ?? 0),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeAccessList(tx.accessList ?? []),
        ])
        return Buffer.concat([Buffer.from([0x01]), Buffer.from(payload)])
    } else if (tx.type == '0x2') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeAccessList(tx.accessList ?? []),
        ])
        return Buffer.concat([Buffer.from([0x02]), Buffer.from(payload)])
    } else if (tx.type == '0x3') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeAccessList(tx.accessList ?? []),
            BigInt(assertNotNull(tx.maxFeePerBlobGas, 'tx.maxFeePerBlobGas is missing')),
            assertNotNull(tx.blobVersionedHashes, 'tx.blobVersionedHashes is missing').map(decodeHex),
        ])
        return Buffer.concat([Buffer.from([0x03]), Buffer.from(payload)])
    } else if (tx.type == '0x4') {
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeAccessList(tx.accessList ?? []),
            decodeAuthorizationList(tx.authorizationList ?? []),
        ])
        return Buffer.concat([Buffer.from([0x04]), Buffer.from(payload)])
    } else if (tx.type == '0x64') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L338
        return
    } else if (tx.type == '0x65') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L43
        return
    } else if (tx.type == '0x66') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L104
        return
    } else if (tx.type == '0x68') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L161
        return
    } else if (tx.type == '0x69') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L232
        return
    } else if (tx.type == '0x6a') {
        // https://github.com/OffchainLabs/go-ethereum/blob/7503143fd13f73e46a966ea2c42a058af96f7fcf/core/types/arb_types.go#L387
        return
    } else if (tx.type == '0x3f') {
        // Stable v1.4.0 custom transaction type — signing payload (no signature)
        let payload = RLP.encode([
            BigInt(assertNotNull(tx.chainId, 'tx.chainId is missing')),
            txNonce(tx),
            BigInt(assertNotNull(tx.maxPriorityFeePerGas, 'tx.maxPriorityFeePerGas is missing')),
            BigInt(assertNotNull(tx.maxFeePerGas, 'tx.maxFeePerGas is missing')),
            BigInt(tx.gas),
            tx.to ? decodeHex(tx.to) : Buffer.alloc(0),
            BigInt(assertNotNull(tx.value, 'tx.value is missing')),
            decodeHex(assertNotNull(tx.input, 'tx.input is missing')),
            decodeAccessList(tx.accessList ?? []),
            // nonceKey is a quantity (uint), not a byte string
            BigInt(assertNotNull(tx.nonceKey, 'tx.nonceKey is missing')),
            BigInt(tx.timeoutTimestamp ?? 0),
        ])
        return Buffer.concat([Buffer.from([0x3f]), Buffer.from(payload)])
    } else if (tx.type == '0x76') {
        // Tempo native transaction type — encode_for_signing payload
        // https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tempo_transaction.rs
        let payload = RLP.encode(encodeTempoTransactionFieldsForSigning(tx))
        return Buffer.concat([Buffer.from([0x76]), Buffer.from(payload)])
    } else if (tx.type == '0x7e') {
        // https://github.com/ethereum-optimism/optimism/blob/9ff3ebb3983be52c3ca189423ae7b4aec94e0fde/specs/deposits.md#the-deposited-transaction-type
        return
    } else if (tx.type == '0x7d') {
        // Unsigned in both families that define it: the OP Stack post-execution transaction
        // (https://specs.optimism.io/protocol/lagoon/post-exec.html#signer-and-signature)
        // and the ZKsync OS system transaction.
        return
    } else {
        throw unexpectedCase(tx.type)
    }
}


function calculateSigRecovery(tx: Transaction) {
    if (tx.v == '0x0' || tx.v == '0x1') {
        return qty2Int(tx.v)
    } else {
        let v = assertNotNull(tx.v, 'tx.v is missing')
        let vInt = qty2Int(v)
        if (vInt === 27 || vInt === 28) {
            return vInt - 27
        } else {
            return vInt - (qty2Int(assertNotNull(tx.chainId, 'tx.chainId is missing')) * 2 + 35)
        }
    }
}


/**
 * Recover the sender address from a Tempo signature.
 *
 * - secp256k1: standard ecdsaRecover
 * - P256/WebAuthn: address derived from embedded public key as keccak256(pubKeyX || pubKeyY)[12:]
 * - Keychain V1: inner signature signs sig_hash directly
 * - Keychain V2: inner signature signs keccak256(0x04 || sig_hash || userAddress)
 *
 * https://github.com/tempoxyz/tempo/blob/main/crates/primitives/src/transaction/tt_signature.rs
 */
function recoverTempoSender(sig: TempoSignatureObject, sigHash: Uint8Array): Bytes20 | undefined {
    if (isConfigurableAccountSignature(sig)) {
        return tempoConfigurableAccountAddress(sig)
    }

    if (isKeychainSignature(sig)) {
        // For Keychain signatures, the sender is always the userAddress
        // (the root account this transaction is executed for)
        return toHex(decodeHex(sig.userAddress)) as Bytes20
    }

    return recoverTempoPrimitiveSender(sig, sigHash)
}


/**
 * The sender is the account that the owner quorum signs for: the first RLP field.
 * The quorum itself is not checked.
 */
function tempoConfigurableAccountAddress(sig: TempoConfigurableAccountSignature): Bytes20 {
    let fields = RLP.decode(decodeHex(sig))
    let account = Array.isArray(fields) ? fields[0] : undefined
    if (!(account instanceof Uint8Array) || account.length !== 20) {
        throw new Error('Tempo configurable account signature does not start with a 20-byte account')
    }
    return toHex(account) as Bytes20
}


/**
 * Recover the sender from a Tempo primitive signature (secp256k1/P256/WebAuthn).
 */
function recoverTempoPrimitiveSender(sig: TempoPrimitiveSignature, messageHash: Uint8Array): Bytes20 | undefined {
    switch (sig.type) {
        case 'secp256k1': {
            let r = setLengthLeft(bigIntToUnpaddedBytes(BigInt(sig.r)), 32)
            let s = setLengthLeft(bigIntToUnpaddedBytes(BigInt(sig.s)), 32)
            let signature = concatBytes(r, s)
            let recovery = qty2Int(assertNotNull(sig.yParity ?? sig.v, 'secp256k1 sig missing yParity/v'))
            let pubKey = secp256k1.ecdsaRecover(signature, recovery, messageHash, false)
            return toHex(keccak256(pubKey.slice(1)).subarray(-20))
        }
        case 'p256':
        case 'webAuthn': {
            // P256/WebAuthn: address is derived from the embedded public key
            let pubKeyX = decodeHex(sig.pubKeyX)
            let pubKeyY = decodeHex(sig.pubKeyY)
            return toHex(keccak256(concatBytes(pubKeyX, pubKeyY)).subarray(-20))
        }
        default:
            return
    }
}


export function recoverTxSender(tx: Transaction): Bytes20 | undefined {
    // Also for a signature that names its sender: the 0x76 schema leaves required
    // fields optional, and the signing payload is the only check for them.
    let message = serializeTransaction(tx)
    if (message == null) return
    let messageHash = keccak256(message)

    if (tx.type == '0x76') {
        let sig = assertNotNull(tx.signature, 'tx.signature is missing for 0x76 tx')
        return recoverTempoSender(sig, messageHash)
    }

    let r = assertNotNull(tx.r, 'tx.r is missing')
    let s = assertNotNull(tx.s, 'tx.s is missing')
    let signature = concatBytes(
        setLengthLeft(bigIntToUnpaddedBytes(BigInt(r)), 32),
        setLengthLeft(bigIntToUnpaddedBytes(BigInt(s)), 32)
    )
    let recovery = calculateSigRecovery(tx)
    let pubKey = secp256k1.ecdsaRecover(signature, recovery, messageHash, false)
    return toHex(keccak256(pubKey.slice(1)).subarray(-20))
}


export function calculateStateSyncTxHash(blockNum: Qty, blockHash: Bytes32) {
    let receiptKey = Buffer.concat([
        new TextEncoder().encode('matic-bor-receipt-'),
        setLengthLeft(hexToBytes(blockNum as PrefixedHexString), 8),
        decodeHex(blockHash)
    ])
    return toHex(keccak256(receiptKey))
}


function encodeWithdrawal(withdrawal: Withdrawal) {
    return RLP.encode([
        BigInt(withdrawal.index),
        BigInt(withdrawal.validatorIndex),
        decodeHex(withdrawal.address),
        BigInt(withdrawal.amount),
    ])
}


export async function withdrawalsRoot(withdrawals: Withdrawal[]) {
    let trie = await createMPT()

    for (let idx = 0; idx < withdrawals.length; idx++) {
        let withdrawal = withdrawals[idx]
        let key = RLP.encode(idx)
        let value = encodeWithdrawal(withdrawal)
        await trie.put(key, value)
    }

    return toHex(trie.root())
}


function encodeBlockAccessListChanges(changes: BlockAccessListChange[]) {
    return changes.map(change => [BigInt(change.index), BigInt(change.value)])
}


/**
 * `keccak256(rlp(block_access_list))`, the value committed to by the
 * `blockAccessListHash` header field. Storage keys and values are encoded
 * as integers, accounts and changes keep the order the RPC returns them in.
 *
 * https://eips.ethereum.org/EIPS/eip-7928
 */
export function blockAccessListHash(accessList: BlockAccessList): Bytes32 {
    let accounts = accessList.map(account => [
        decodeHex(account.address),
        account.storageChanges.map(slot => [
            BigInt(slot.key),
            encodeBlockAccessListChanges(slot.changes)
        ]),
        account.storageReads.map(key => BigInt(key)),
        encodeBlockAccessListChanges(account.balanceChanges),
        encodeBlockAccessListChanges(account.nonceChanges),
        account.codeChanges.map(change => [BigInt(change.index), decodeHex(change.code)])
    ])
    return toHex(keccak256(RLP.encode(accounts)))
}


/**
 * A set of debug call-frame types that matches case-insensitively.
 *
 * Tracers spell call kinds differently: geth `CALL`, some tracers `call` or `delegateCall`,
 * zkSync-era nodes `Call`. Every frame-type test goes through one of these sets (or
 * {@link isStopFrameType}), so no comparison can depend on the casing.
 */
class FrameTypeSet {
    private types: Set<string>

    constructor(types: Iterable<string>) {
        this.types = new Set(Array.from(types, t => t.toUpperCase()))
    }

    has(type: string): boolean {
        return this.types.has(type.toUpperCase())
    }

    [Symbol.iterator](): IterableIterator<string> {
        return this.types[Symbol.iterator]()
    }
}

function isStopFrameType(type: string): boolean {
    return type.toUpperCase() === 'STOP'
}

const CALL_FRAME_TYPES = new FrameTypeSet([
    'CALL',
    'CALLCODE',
    'DELEGATECALL',
    'STATICCALL',
    'INVALID'
])

// INVALID is a top-level execution outcome, not a nested-only call kind: unlike
// DELEGATECALL/STATICCALL/CALLCODE it can legitimately appear as a root frame.
const ROOT_CALL_FRAME_TYPES = new FrameTypeSet(['CALL', 'INVALID'])
const CREATE_FRAME_TYPES = new FrameTypeSet([
    'CREATE',
    'CREATE2'
])
const SELFDESTRUCT_FRAME_TYPES = new FrameTypeSet(['SELFDESTRUCT'])
const MAPPABLE_FRAME_TYPES = new FrameTypeSet([
    ...CALL_FRAME_TYPES,
    ...CREATE_FRAME_TYPES,
    ...SELFDESTRUCT_FRAME_TYPES
])


export interface CallFrame {
    type: string
    from: Bytes20
    to?: Bytes20 | null
    value?: Qty | null
    input?: string | null
    output?: string | null
    error?: string | null
    gasUsed?: string | null
    calls?: CallFrame[] | null
}


/**
 * True for a call frame that records no execution: no subcalls, no logs, no error and no gas used.
 *
 * The call tracer answers one for a transaction that never enters the EVM. op-reth gives the OP
 * Stack post-execution transaction its default frame: `type` empty, zero sender, zero gas.
 */
export function isNoopCallFrame(frame: CallFrame & {logs?: unknown[] | null}): boolean {
    if (frame.calls?.length || frame.logs?.length || frame.error != null) return false
    return frame.gasUsed == null || BigInt(frame.gasUsed || 0) === 0n
}


/**
 * Checks the non-heuristic requirements needed to map every debug frame.
 *
 * These checks are safe to enforce for every network: accepting a violation would only
 * defer the same failure to normalization, after the RPC response has been archived.
 */
export function checkDebugFrameStructure(root: CallFrame): string | undefined {
    return checkFrameStructure(root, [])
}


function checkFrameStructure(frame: CallFrame, traceAddress: number[]): string | undefined {
    let label = frameLabel(traceAddress)

    // Normalization treats a root STOP result as an empty trace list. The same
    // type nested in a tree has no mapper representation.
    if (isStopFrameType(frame.type) && traceAddress.length === 0) {
        if (frame.calls?.length) {
            return 'root STOP frame has subcalls'
        }
        return
    }

    if (!MAPPABLE_FRAME_TYPES.has(frame.type)) {
        return `${label} has unsupported type ${frame.type}`
    }

    if (!isAddress(frame.from)) {
        return `${label} has invalid from address ${frame.from}`
    }

    if (frame.to != null && !isAddress(frame.to)) {
        return `${label} has invalid to address ${frame.to}`
    }

    if (CALL_FRAME_TYPES.has(frame.type)) {
        if (frame.to == null) {
            return `${callFrameLabel(traceAddress)} has no target`
        }
        if (frame.input == null) {
            return `${callFrameLabel(traceAddress)} has no input`
        }
    } else if (CREATE_FRAME_TYPES.has(frame.type)) {
        if (frame.input == null) {
            return `${createFrameLabel(traceAddress)} has no init code`
        }
        // Truthiness, not null-ness: the mapper builds the result from truthy fields
        // and then asserts gasUsed, so `gasUsed: ''` would still abort normalization.
        if ((frame.to || frame.output) && !frame.gasUsed) {
            return `${createFrameLabel(traceAddress)} has a result but no gas used`
        }
    } else if (SELFDESTRUCT_FRAME_TYPES.has(frame.type) && frame.to == null) {
        return `${selfdestructFrameLabel(traceAddress)} has no beneficiary`
    }

    let calls = frame.calls ?? []
    for (let i = 0; i < calls.length; i++) {
        let violation = checkFrameStructure(calls[i], [...traceAddress, i])
        if (violation) return violation
    }
}


/**
 * Checks that a structurally mappable call tree is internally consistent and
 * agrees with its transaction.
 *
 * Returns a description of the first violation, or `undefined` when the tree checks out.
 *
 * This is a semantic consistency check, not proof of trace correctness: debug traces
 * have no consensus commitment, and a self-consistent but incorrect tree can still pass.
 */
export function checkCallFrameTree(
    tx: {from: Bytes20; to?: Bytes20 | null},
    root: CallFrame
): string | undefined {
    // A root STOP maps to an empty trace list, so there is nothing to agree with the
    // transaction about. The structural check owns this shape.
    if (isStopFrameType(root.type)) return

    if (!sameAddress(root.from, tx.from)) {
        return `root frame is executed by ${root.from}, but the transaction is sent by ${tx.from}`
    }

    if (tx.to == null) {
        if (!CREATE_FRAME_TYPES.has(root.type)) {
            return `root frame has type ${root.type}, but the transaction creates a contract`
        }
    } else {
        if (!ROOT_CALL_FRAME_TYPES.has(root.type)) {
            return `root frame has type ${root.type}, but the transaction calls ${tx.to}`
        }
        if (!sameAddress(root.to, tx.to)) {
            return `root frame calls ${root.to ?? 'nothing'}, but the transaction calls ${tx.to}`
        }
    }

    return checkSubcalls(root, [])
}


function checkSubcalls(parent: CallFrame, traceAddress: number[]): string | undefined {
    // DELEGATECALL and CALLCODE run the callee's code in the caller's context,
    // so the executing address stays the same
    let executor = isContextPreserving(parent.type) ? parent.from : parent.to
    let calls = parent.calls || []

    for (let i = 0; i < calls.length; i++) {
        let call = calls[i]
        let at = [...traceAddress, i]

        if (executor != null && !sameAddress(call.from, executor)) {
            return `frame ${at.join('/')} is executed by ${call.from}, but ${executor} is on top of the call stack`
        }

        if (SELFDESTRUCT_FRAME_TYPES.has(call.type) && call.to == null) {
            return `${selfdestructFrameLabel(at)} has no beneficiary`
        }

        // An unknown child type cannot define the execution context for its own
        // children. Keep validating independent ancestors and siblings, but leave
        // that subtree to the structural validator.
        if (!MAPPABLE_FRAME_TYPES.has(call.type)) continue

        let violation = checkSubcalls(call, at)
        if (violation) return violation
    }
}


/**
 * Rules that check a debug trace or a state diff against data the block commits to:
 *
 * - `status`: the receipt status agrees with the root frame's error.
 * - `gas`: the root frame's gasUsed equals the receipt's (regular transactions).
 * - `system-gas`: a system transaction (sent by the block miner at zero gas price)
 *   whose root frame executed nothing while the receipt says gas was used.
 * - `system-fee`: the balance change of the system address in the state diff equals
 *   the transaction fee plus the value frames moved to or from it. This holds on
 *   chains that credit fees to the system address during each transaction (BSC).
 *
 * A transaction that executed differently from the chain leaves a different footprint
 * in these values, so a trace or state diff from such an execution fails them.
 */
export const CONSENSUS_ANCHOR_RULES = ['status', 'gas', 'system-gas', 'system-fee'] as const

export type ConsensusAnchorRule = (typeof CONSENSUS_ANCHOR_RULES)[number]

export const SYSTEM_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe'


export interface ConsensusAnchorViolation {
    rule: ConsensusAnchorRule
    expected: string
    actual: string
}



export interface ConsensusAnchorInput {
    /** Block miner (coinbase). */
    miner: Bytes20
    transaction: {
        type?: Qty | null
        from: Bytes20
        to?: Bytes20 | null
        gasPrice?: Qty | null
        input?: string | null
        accessList?: AccessListItem[] | null
        authorizationList?: EIP7702AuthorizationItem[] | null
    }
    receipt: {
        status?: number | null
        gasUsed: Qty
        effectiveGasPrice?: Qty | null
        blobGasUsed?: Qty | null
        blobGasPrice?: Qty | null
    }
    /** Root call frame; `undefined` when the trace has none for the transaction. */
    root: CallFrame | undefined
    /**
     * Balance change of {@link SYSTEM_ADDRESS} in the transaction's state diff. An account
     * the diff leaves out changed by zero. `undefined` when state diffs were not fetched
     * (the `system-fee` rule does not apply), `null` when they were but the transaction
     * has none (a `system-fee` violation).
     */
    systemBalanceDelta?: bigint | null
}


/**
 * Checks one transaction's root call frame (and state diff, when given) against its
 * receipt. Returns every violated rule among `rules`.
 */
export function checkConsensusAnchors(
    input: ConsensusAnchorInput,
    rules: ReadonlySet<ConsensusAnchorRule>
): ConsensusAnchorViolation[] {
    let {miner, transaction, receipt, root} = input
    let violations: ConsensusAnchorViolation[] = []

    // A post-execution transaction never enters the EVM, so there is no execution to anchor.
    // Its call frame has been checked to record none, or dropped for that reason.
    if (isPostExecTransaction(transaction)) return violations

    // An absent gas price is not a zero one.
    let isSystem =
        sameAddress(transaction.from, miner) &&
        transaction.gasPrice != null &&
        toBigInt(transaction.gasPrice) === 0n

    // A transaction that pays nothing and whose receipt reports no gas has no gas anchor: the
    // receipt does not measure its execution. HyperEVM's HyperCore system transactions are such
    // (gas price 0, not sent by the miner, receipt gasUsed 0 while the root frame uses gas).
    let hasGasAnchor =
        isSystem ||
        transaction.gasPrice == null ||
        toBigInt(transaction.gasPrice) !== 0n ||
        BigInt(receipt.gasUsed) !== 0n

    // A missing call frame, or a root STOP, carries no execution to compare. Accepting it
    // would let any trace pass by being replaced with one, so the first selected rule
    // that applies to this transaction reports it.
    if (root == null || isStopFrameType(root.type)) {
        let applicable: ConsensusAnchorRule[] = [
            ...(receipt.status != null ? ['status' as const] : []),
            ...(isSystem ? ['system-gas' as const] : hasGasAnchor ? ['gas' as const] : []),
            ...(input.systemBalanceDelta !== undefined ? ['system-fee' as const] : [])
        ]
        let rule = applicable.find(r => rules.has(r))
        if (rule) {
            violations.push({
                rule,
                expected: 'a call or create root frame',
                actual: root == null ? 'no call frame' : 'root STOP frame'
            })
        }
        return violations
    }

    let receiptGasUsed = BigInt(receipt.gasUsed)
    let rootGasUsed = root.gasUsed != null ? toBigInt(root.gasUsed) : undefined

    if ((rules.has('gas') && !isSystem && hasGasAnchor) || (rules.has('system-gas') && isSystem)) {
        if (rootGasUsed == null) {
            violations.push({
                rule: isSystem ? 'system-gas' : 'gas',
                expected: 'root gasUsed',
                actual: 'root frame without gasUsed'
            })
        }
    }

    if (rules.has('status') && receipt.status != null) {
        let failed = !!root.error
        if (failed === (receipt.status === 1)) {
            violations.push({
                rule: 'status',
                expected: receipt.status === 1 ? 'root frame without error' : 'root frame with error',
                actual: failed ? `root frame error "${root.error}"` : 'root frame without error'
            })
        }
    }

    if (rules.has('gas') && !isSystem && hasGasAnchor && rootGasUsed != null && rootGasUsed !== receiptGasUsed) {
        violations.push({
            rule: 'gas',
            expected: `root gasUsed ${receiptGasUsed}`,
            actual: `root gasUsed ${rootGasUsed}`
        })
    }

    // Contract creations are left out: their intrinsic gas depends on fork rules for initcode,
    // and system transactions are calls.
    if (rules.has('system-gas') && isSystem && rootGasUsed != null && transaction.to != null) {
        // The receipt of a system transaction is not an exact anchor for the execution
        // gas, so only a root frame that executed nothing at all is suspect.
        let intrinsic = intrinsicGasOfCall(transaction)
        if (rootGasUsed <= intrinsic && receiptGasUsed > intrinsic) {
            violations.push({
                rule: 'system-gas',
                expected: `execution beyond intrinsic gas (receipt gasUsed ${receiptGasUsed})`,
                actual: `root gasUsed ${rootGasUsed}`
            })
        }
    }

    if (rules.has('system-fee') && input.systemBalanceDelta === null) {
        violations.push({
            rule: 'system-fee',
            expected: 'a state diff for the transaction',
            actual: 'no state diff'
        })
    } else if (rules.has('system-fee') && input.systemBalanceDelta !== undefined) {
        let price = toBigInt(receipt.effectiveGasPrice ?? transaction.gasPrice)
        let fee = receiptGasUsed * price + toBigInt(receipt.blobGasUsed) * toBigInt(receipt.blobGasPrice)
        let expected = fee + systemValueFlow(root)
        if (expected !== input.systemBalanceDelta) {
            violations.push({
                rule: 'system-fee',
                expected: `system address balance change ${expected}`,
                actual: `system address balance change ${input.systemBalanceDelta}`
            })
        }
    }

    return violations
}


/**
 * Net value the frames of a call tree move to {@link SYSTEM_ADDRESS}. A frame that
 * failed, or has a failed ancestor, moves nothing.
 */
export function systemValueFlow(root: CallFrame): bigint {
    let flow = 0n
    let visit = (frame: CallFrame, parentFailed: boolean) => {
        let failed = parentFailed || !!frame.error
        if (!failed) {
            let value = toBigInt(frame.value)
            if (value !== 0n) {
                if (SELFDESTRUCT_FRAME_TYPES.has(frame.type)) {
                    if (sameAddress(frame.to, SYSTEM_ADDRESS)) flow += value
                } else if (VALUE_TRANSFER_FRAME_TYPES.has(frame.type)) {
                    if (sameAddress(frame.to, SYSTEM_ADDRESS)) flow += value
                    if (sameAddress(frame.from, SYSTEM_ADDRESS)) flow -= value
                }
            }
        }
        for (let call of frame.calls || []) {
            visit(call, failed)
        }
    }
    visit(root, false)
    return flow
}


// Frames whose value leaves the caller. DELEGATECALL, STATICCALL and CALLCODE
// move no value to their target.
const VALUE_TRANSFER_FRAME_TYPES = new FrameTypeSet(['CALL', ...CREATE_FRAME_TYPES])


/** Balance change of {@link SYSTEM_ADDRESS} in a `trace_replayBlockTransactions` state diff. */
export function systemBalanceDeltaFromReplay(
    stateDiff: Record<string, {balance?: unknown}> | null | undefined
): bigint {
    let diff = findAccount(stateDiff, SYSTEM_ADDRESS)?.balance
    if (diff == null || typeof diff !== 'object') return 0n // absent or '=' (unchanged)
    if ('*' in diff) {
        let change = (diff as {'*': {from: Qty; to: Qty}})['*']
        return toBigInt(change.to) - toBigInt(change.from)
    }
    if ('+' in diff) return toBigInt((diff as {'+': Qty})['+'])
    if ('-' in diff) return -toBigInt((diff as {'-': Qty})['-'])
    return 0n
}


/**
 * Balance change of {@link SYSTEM_ADDRESS} in a `prestateTracer` diff-mode result.
 * A balance the post state leaves out did not change; an account the pre state
 * leaves out started from zero.
 */
export function systemBalanceDeltaFromPrestate(diff: {
    pre: Record<string, {balance?: Qty | null}>
    post: Record<string, {balance?: Qty | null}>
}): bigint {
    let post = findAccount(diff.post, SYSTEM_ADDRESS)
    if (post?.balance == null) return 0n
    let pre = findAccount(diff.pre, SYSTEM_ADDRESS)
    return toBigInt(post.balance) - toBigInt(pre?.balance)
}


function findAccount<T>(accounts: Record<string, T> | null | undefined, address: string): T | undefined {
    if (accounts == null) return undefined
    if (address in accounts) return accounts[address]
    for (let key in accounts) {
        if (key.toLowerCase() === address) return accounts[key]
    }
    return undefined
}


/**
 * Intrinsic gas of a message call: the base cost, calldata at 4 gas per zero byte and 16 per
 * other byte (EIP-2028), access lists (EIP-2930) and authorizations (EIP-7702).
 */
/**
 * The EIP-7623 floor on the gas a transaction pays for its calldata (Prague and later):
 * 21000 plus 10 per calldata token, where a zero byte is one token and any other byte four.
 * A transaction whose gas limit is below it is invalid under these rules.
 */
export function calldataFloorGas(input: string | null | undefined): bigint {
    let tokens = 0n
    if (input != null) {
        for (let i = 2; i + 1 < input.length; i += 2) {
            tokens += input[i] === '0' && input[i + 1] === '0' ? 1n : 4n
        }
    }
    return 21000n + 10n * tokens
}


export function intrinsicGasOfCall(transaction: {
    input?: string | null
    accessList?: AccessListItem[] | null
    authorizationList?: EIP7702AuthorizationItem[] | null
}): bigint {
    let gas = 21000n
    let input = transaction.input
    if (input != null && input.length > 2) {
        for (let i = 2; i + 1 < input.length; i += 2) {
            gas += input[i] === '0' && input[i + 1] === '0' ? 4n : 16n
        }
    }
    for (let item of transaction.accessList ?? []) {
        let storageKeys = 'storageKeys' in item ? item.storageKeys : item.storage_keys
        gas += 2400n + 1900n * BigInt(storageKeys.length)
    }
    gas += 25000n * BigInt((transaction.authorizationList ?? []).length)
    return gas
}


function toBigInt(value: string | null | undefined): bigint {
    if (value == null || value === '' || value === '0x') return 0n
    return BigInt(value)
}


/**
 * One `SELFDESTRUCT` as an opcode-level tracer saw it, bound to the call path
 * its frame occupies.
 */
export interface SelfdestructEvent {
    traceAddress: number[]
    account: Bytes20
    beneficiary: Bytes20
    balance: Qty
    /**
     * Balance observed at the preceding balance-preserving opcode in this frame.
     */
    preBalance?: Qty
}


/**
 * Rebuilds call paths from a tracer stream of `enter`, `exit` and `sd` items.
 *
 * The frames a call tree holds are entered in execution order, so counting
 * entries per depth yields the same trace addresses the tree uses. Items that
 * do not parse are skipped: a short or malformed stream simply yields fewer
 * events, and the caller rejects what it cannot bind.
 *
 * One opcode can reach the stream twice: as its `sd` step and as the
 * `SELFDESTRUCT` frame the client enters for it, which is the frame the call
 * tree holds. Clients differ in the order: Geth steps first, while newer reth
 * enters and exits the frame and steps after executing the opcode. An `sd`
 * therefore shares its index with a `SELFDESTRUCT` frame directly next to it,
 * on either side. Only an `enter` that names its type can pair; an untyped one
 * takes a new index, so the `sd` keeps its own and a genuine sibling call
 * before it is never mistaken for its frame.
 */
export function selfdestructEvents(stream: unknown[]): SelfdestructEvent[] {
    let path: number[] = []
    let children: number[] = [0]
    let found: SelfdestructEvent[] = []

    // What the previous item left that the next one may pair with: an `sd`
    // awaiting its frame (`sd`), a `SELFDESTRUCT` frame just entered (`entered`),
    // or one that closed with nothing inside, awaiting its `sd` (`frame`).
    let pending: {kind: 'sd' | 'entered' | 'frame', index: number} | undefined

    for (let item of stream) {
        if (item == null || typeof item !== 'object') continue
        let rec = item as Record<string, unknown>
        let previous = pending
        pending = undefined

        switch (rec.t) {
            case 'enter': {
                let selfdestructFrame = isSelfdestructFrameType(rec.type)
                if (selfdestructFrame && previous?.kind === 'sd') {
                    path.push(previous.index)
                    children.push(0)
                    break
                }
                let index = children[children.length - 1]++
                path.push(index)
                children.push(0)
                if (selfdestructFrame) {
                    pending = {kind: 'entered', index}
                }
                break
            }
            case 'exit':
                if (path.length > 0) {
                    let index = path.pop()!
                    children.pop()
                    if (previous?.kind === 'entered' && previous.index === index) {
                        pending = {kind: 'frame', index}
                    }
                }
                break
            case 'sd': {
                let index = previous?.kind === 'frame'
                    ? previous.index
                    : children[children.length - 1]++
                if (previous?.kind !== 'frame') {
                    pending = {kind: 'sd', index}
                }

                let {from, to, bal, preBalance} = rec
                if (typeof from !== 'string' || typeof to !== 'string' || typeof bal !== 'string') {
                    continue
                }

                found.push({
                    traceAddress: [...path, index],
                    account: from.toLowerCase(),
                    beneficiary: to.toLowerCase(),
                    balance: bal,
                    preBalance: typeof preBalance === 'string' ? preBalance : undefined
                })
                break
            }
        }
    }

    return found
}


/**
 * One step of a built-in opcode logger answer (`debug_traceTransaction` without a
 * tracer): only the opcode and the stack are read.
 */
export interface OpcodeStep {
    op?: unknown
    stack?: unknown
}


/**
 * A `prestateTracer` answer: the state of each touched account before the
 * transaction ran.
 */
export type Prestate = Record<string, {balance?: unknown} | null | undefined>


/**
 * Selfdestruct events rebuilt from built-in tracers only, for upstreams that refuse
 * a custom JS tracer.
 *
 * The frames come from the call tree; what a revm-based call tracer may get wrong
 * about them comes from elsewhere:
 *
 * - the frame of each opcode: the k-th SELFDESTRUCT step of the opcode log is the
 *   k-th selfdestruct frame of the call tree in execution order, which holds
 *   whatever order a client invokes its tracer hooks in;
 * - the executing account: the enclosing frame's call context, as for
 *   {@link findDefectiveSelfdestructs};
 * - the beneficiary: the top of the stack at the opcode;
 * - the balance at the opcode: the prestate balance plus every value movement
 *   before the frame in execution order, without the movements of failed frames.
 *   Selfdestructs move what the opcode evidence says they moved, not what their
 *   frames claim.
 *
 * Throws, so that validation rejects the block, when the evidence does not bind:
 * the step and frame counts differ, the prestate does not name an executing
 * account, that account is the transaction sender, whose balance also pays for
 * gas, a call or create before the opcode does not report the value or target it
 * moved, or the account selfdestructed to itself earlier in the transaction. Such
 * an earlier opcode keeps an existing contract's balance after Cancun and burns it
 * before, and the fork is not known here. An account the prestate does not name
 * starts from zero, as clients leave out only accounts that were empty, but an
 * executing account must be named unless the transaction created it. It also
 * throws when a frame that is not `suspects` names another beneficiary than its
 * opcode: the opcode log then did not come from this execution, and the movements
 * it implies cannot be trusted.
 */
export function builtinSelfdestructEvents(
    root: CallFrame,
    steps: OpcodeStep[],
    prestate: Prestate,
    suspects: number[][] = []
): SelfdestructEvent[] {
    let suspect = new Set(suspects.map(path => path.join('/')))
    let opcodes = steps.filter(step => step.op === 'SELFDESTRUCT' || step.op === 'SUICIDE')
    let frames = selfdestructFrameCount(root)
    if (opcodes.length !== frames) {
        throw new Error(`the opcode log has ${opcodes.length} SELFDESTRUCT steps for ${frames} selfdestruct frames`)
    }

    let sender = root.from?.toLowerCase()
    let balances = new Map<string, bigint>()
    let created = new Set<string>()
    // Accounts whose balance after an earlier opcode depends on the fork.
    let unknown = new Set<string>()
    let incomplete: string | undefined
    let journal: (() => void)[] = []
    let found: SelfdestructEvent[] = []
    let next = 0

    // Clients key the prestate lowercase or checksummed.
    let accounts = new Map<string, unknown>()
    for (let key of Object.keys(prestate)) {
        accounts.set(key.toLowerCase(), prestate[key])
    }

    function named(account: string): boolean {
        return accounts.has(account)
    }

    function balanceOf(account: string): bigint | undefined {
        let known = balances.get(account)
        if (known != null) return known
        // Clients leave out an account that was empty before the transaction, and a
        // touched account with anything in it is always named. So an account the
        // prestate does not name starts from zero, even one funded before it is
        // created in this transaction.
        if (!named(account)) {
            balances.set(account, 0n)
            return 0n
        }
        let entry: any = accounts.get(account)
        // Only an account object is evidence; the omitted-balance rule needs one.
        if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
        // Clients omit a zero balance from a named account.
        let balance = entry.balance
        if (balance != null && typeof balance !== 'string') return undefined
        let value = balance ? BigInt(balance) : 0n
        balances.set(account, value)
        return value
    }

    function setBalance(account: string, value: bigint): void {
        let previous = balances.get(account)
        balances.set(account, value)
        journal.push(() => {
            if (previous == null) {
                balances.delete(account)
            } else {
                balances.set(account, previous)
            }
        })
    }

    function move(from: string, to: string, value: bigint): void {
        if (value === 0n || from === to) return
        let fromBalance = balanceOf(from)
        if (fromBalance != null) setBalance(from, fromBalance - value)
        let toBalance = balanceOf(to)
        if (toBalance != null) setBalance(to, toBalance + value)
    }

    function markUnknown(account: string): void {
        if (unknown.has(account)) return
        unknown.add(account)
        journal.push(() => unknown.delete(account))
    }

    function markCreated(account: string): void {
        if (created.has(account)) return
        created.add(account)
        journal.push(() => created.delete(account))
    }

    function visit(frame: CallFrame, traceAddress: number[], executor: string | undefined): void {
        let checkpoint = journal.length
        let type = frame.type.toUpperCase()

        if (SELFDESTRUCT_FRAME_TYPES.has(type)) {
            let step = opcodes[next++]
            let account = executor
            if (account == null) {
                throw new Error(`no executing account for selfdestruct frame ${traceAddress.join('/')}`)
            }
            if (account === sender) {
                throw new Error(`selfdestruct frame ${traceAddress.join('/')} runs in the transaction sender, whose balance pays for gas`)
            }
            if (incomplete != null) {
                throw new Error(`${incomplete}, so the balance at selfdestruct frame ${traceAddress.join('/')} is unknown`)
            }
            if (unknown.has(account)) {
                throw new Error(`${account} selfdestructed to itself earlier in the transaction, so its balance at frame ${traceAddress.join('/')} depends on the fork`)
            }
            let beneficiary = stackTopAddress(step.stack)
            if (beneficiary == null) {
                throw new Error(`the SELFDESTRUCT step of frame ${traceAddress.join('/')} has no beneficiary on its stack`)
            }
            if (!suspect.has(traceAddress.join('/')) && frame.to && frame.to.toLowerCase() !== beneficiary) {
                throw new Error(`the opcode log sends selfdestruct frame ${traceAddress.join('/')} to ${beneficiary}, but the frame names ${frame.to.toLowerCase()}`)
            }
            // A contract that existed before the transaction has code, so a prestate
            // that leaves it out is not one to read balances from.
            let balance = named(account) || created.has(account) ? balanceOf(account) : undefined
            if (balance == null) {
                throw new Error(`the prestate does not name ${account}, which executes selfdestruct frame ${traceAddress.join('/')}`)
            }
            let qty: Qty = '0x' + balance.toString(16)
            found.push({traceAddress, account, beneficiary, balance: qty, preBalance: qty})

            if (beneficiary !== account) {
                move(account, beneficiary, balance)
            } else if (created.has(account)) {
                // A contract created in this transaction burns its balance.
                setBalance(account, 0n)
            } else {
                markUnknown(account)
            }
        } else {
            let from = frame.from?.toLowerCase()
            let to = frame.to?.toLowerCase()
            let moves = type === 'CALL' || CREATE_FRAME_TYPES.has(frame.type)
            if (moves && incomplete == null && (frame.value == null || !to)) {
                incomplete = `${frame.type} frame ${traceAddress.join('/') || 'root'} reports no ${frame.value == null ? 'value' : 'target'}`
                // A failed frame takes its unknown transfer with it.
                journal.push(() => { incomplete = undefined })
            }
            if (CREATE_FRAME_TYPES.has(frame.type) && to) {
                markCreated(to)
            }
            let value = frame.value ? BigInt(frame.value) : 0n
            if (value > 0n && from && to && moves) {
                move(from, to, value)
            }
            let childExecutor = isContextPreserving(frame.type) ? from : to
            let calls = frame.calls ?? []
            for (let i = 0; i < calls.length; i++) {
                visit(calls[i], [...traceAddress, i], childExecutor)
            }
        }

        if (frame.error != null) {
            while (journal.length > checkpoint) {
                journal.pop()!()
            }
        }
    }

    visit(root, [], undefined)
    return found
}


function selfdestructFrameCount(frame: CallFrame): number {
    let count = SELFDESTRUCT_FRAME_TYPES.has(frame.type.toUpperCase()) ? 1 : 0
    for (let child of frame.calls ?? []) {
        count += selfdestructFrameCount(child)
    }
    return count
}


/**
 * The address on top of an opcode log stack. Clients print stack words with or
 * without `0x` and with or without leading zeros.
 */
function stackTopAddress(stack: unknown): Bytes20 | undefined {
    if (!Array.isArray(stack) || stack.length === 0) return undefined
    let top = stack[stack.length - 1]
    if (typeof top !== 'string') return undefined
    let hex = top.startsWith('0x') || top.startsWith('0X') ? top.slice(2) : top
    if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length > 64) return undefined
    return ('0x' + hex.padStart(40, '0').slice(-40)).toLowerCase()
}


/**
 * The key a prestate answer uses for an account: clients key it lowercase or
 * checksummed.
 */
function isSelfdestructFrameType(type: unknown): boolean {
    return typeof type === 'string' && SELFDESTRUCT_FRAME_TYPES.has(type.toUpperCase())
}


/**
 * What a revm-based tracer gets wrong about an existing contract's post-Cancun
 * selfdestruct-to-self.
 *
 * That opcode moves nothing and so records no journal entry, while the tracer
 * builds the frame from the most recent journal entry of the whole transaction
 * (bluealloy/revm#3834). Either nothing is there to read, or an earlier entry is:
 * a balance transfer or an earlier selfdestruct, made by any account in any frame.
 * The reverse cannot happen: a selfdestruct that sends funds to another account
 * records its own entry. Matching parties alone do not confirm a self-targeting
 * frame's balance: older versions also journal self-calls, whose amounts can
 * differ from the account's balance.
 *
 * - `incomplete`: no entry to read, `from` is zero, `to` and `value` are unset.
 * - `stale-entry`: an earlier entry was read instead, so the frame repeats a value
 *   movement that already happened in this transaction. A movement the executing
 *   account made is not suspect once that account was credited after it: the
 *   credit is a newer entry, so a stale frame would carry the credit instead.
 */
export type SelfdestructDefect =
    | {kind: 'incomplete'}
    | {kind: 'stale-entry', reportedFrom: Bytes20, reportedTo: Bytes20}


export interface DefectiveSelfdestruct {
    traceAddress: number[]
    /**
     * The account executing the opcode, per the enclosing frame's call context.
     * `undefined` when the tree does not name it.
     */
    executor?: Bytes20
    defect: SelfdestructDefect
}


/**
 * `applied`: the frame now carries what the opcode did.
 * `confirmed`: the frame already did — a genuine selfdestruct that happens to
 * repeat an earlier movement.
 */
export type SelfdestructRepair = 'applied' | 'confirmed'


interface Movement {
    from: string
    to: string
    value: string
    /**
     * Whether the value reaches `to` from another account. A DELEGATECALL frame
     * reports its caller's value, a CALLCODE frame keeps it in the caller, and a
     * call an account makes to itself changes no balance and records no entry.
     */
    credits: boolean
}


/**
 * Finds selfdestruct frames that a revm-based tracer may have built from the
 * wrong journal entry.
 *
 * Suspicion is not proof: a frame that repeats an earlier movement can also be
 * genuine, which only an opcode-level trace can tell ({@link repairDefectiveSelfdestruct}).
 */
export function findDefectiveSelfdestructs(root: CallFrame): DefectiveSelfdestruct[] {
    let found: DefectiveSelfdestruct[] = []
    let moved: Movement[] = []

    recordMovement(root, moved)
    collectDefectiveSelfdestructs(root, [], moved, found)
    return found
}


// A call moves funds only when it carries a value, but a selfdestruct records
// its entry whatever the balance was, and a later defective frame can repeat it.
function recordMovement(frame: CallFrame, moved: Movement[]): void {
    if (!frame.to || frame.value == null) return

    let recordsEntry = SELFDESTRUCT_FRAME_TYPES.has(frame.type)
    // The value is validated as hex bytes only, so zero may come padded.
    let zeroValue = /^0x0*$/i.test(frame.value)
    if (!recordsEntry && zeroValue) return

    let from = frame.from.toLowerCase()
    let to = frame.to.toLowerCase()
    moved.push({
        from,
        to,
        value: frame.value,
        credits: !zeroValue && from !== to && !isContextPreserving(frame.type)
    })
}


// A stale frame carries the newest entry, so a movement of the executing account
// followed by a credit to it cannot be what the frame read: the bot that funds an
// existing contract with the same amount before each sweep repeats genuinely
// (squid-sdk#681). A movement that names another account stays suspect whatever
// the executor received.
function repeatsMovement(frame: CallFrame, moved: Movement[], executor: string | undefined): boolean {
    if (frame.to == null || frame.value == null) return false

    let from = frame.from.toLowerCase()
    let to = frame.to.toLowerCase()
    let creditedAfter = false
    for (let j = moved.length - 1; j >= 0; j--) {
        let m = moved[j]
        if (m.from === from && m.to === to && m.value === frame.value) {
            if (!creditedAfter || executor !== from) return true
        }
        if (m.credits && m.to === from) {
            creditedAfter = true
        }
    }
    return false
}


// Movements live as long as the frame that made them: a frame that fails is
// undone on exit, its own transfer and every entry made under it, so what its
// children could repeat, nothing after it can. revm drops the journal entries of
// a reverted checkpoint the same way. The usual shape is a plain value call to a
// receiver that rejects it, followed by a selfdestruct to the same receiver that
// forces the value in: genuine, because the call moved nothing.
function collectDefectiveSelfdestructs(
    parent: CallFrame,
    traceAddress: number[],
    moved: Movement[],
    found: DefectiveSelfdestruct[]
): void {
    let executor = isContextPreserving(parent.type) ? parent.from : parent.to
    if (executor != null && !isAddress(executor)) {
        executor = undefined
    }

    let calls = parent.calls ?? []
    for (let i = 0; i < calls.length; i++) {
        let child = calls[i]
        let at = [...traceAddress, i]
        let checkpoint = moved.length

        if (SELFDESTRUCT_FRAME_TYPES.has(child.type)) {
            // The frame's own payload is not evidence about itself, so it joins
            // the movements only after it has been judged.
            let defect = selfdestructDefect(child, moved, executor?.toLowerCase())
            if (defect) {
                found.push({
                    traceAddress: at,
                    executor: executor?.toLowerCase(),
                    defect
                })
            }
            recordMovement(child, moved)
        } else {
            recordMovement(child, moved)
            collectDefectiveSelfdestructs(child, at, moved, found)
        }

        if (child.error != null) {
            moved.length = checkpoint
        }
    }
}


function selfdestructDefect(
    frame: CallFrame,
    moved: Movement[],
    executor: string | undefined
): SelfdestructDefect | undefined {
    if (isZeroAddress(frame.from) && frame.to == null && frame.value == null) {
        return {kind: 'incomplete'}
    }

    if (repeatsMovement(frame, moved, executor)) {
        return {
            kind: 'stale-entry',
            reportedFrom: frame.from.toLowerCase(),
            reportedTo: (frame.to ?? '').toLowerCase()
        }
    }
}


/**
 * Settles a suspect frame against what an opcode-level tracer saw.
 *
 * A preceding balance-preserving opcode supplies the pre-selfdestruct balance
 * even when the tracer's step callback runs after execution. Without that
 * snapshot, a zero balance cannot distinguish a burn from an existing empty
 * account, so that ambiguity is refused when the parties already match; a payload
 * with different parties is the known no-op defect and can use the unchanged
 * balance. Selfdestructs sending elsewhere have their own journal entry, so
 * matching parties suffice to confirm their original payload.
 *
 * Returns the outcome, or why the frame cannot be settled. A refused frame is
 * left untouched.
 */
export function repairDefectiveSelfdestruct(
    root: CallFrame,
    defect: DefectiveSelfdestruct,
    events: SelfdestructEvent[]
): {repair: SelfdestructRepair} | {refused: string} {
    let path = defect.traceAddress.join('/')

    let matching = events.filter(e => e.traceAddress.join('/') === path)
    if (matching.length !== 1) {
        return {refused: `the tracer reports no single selfdestruct at ${path}`}
    }
    let event = matching[0]

    if (defect.executor != null && !sameAddress(event.account, defect.executor)) {
        return {
            refused: `the tracer attributes ${path} to ${event.account}, ` +
                `but ${defect.executor} is on top of the call stack`
        }
    }

    let frame = frameAt(root, defect.traceAddress)
    if (frame == null) {
        return {refused: `${frameLabel(defect.traceAddress)} is not in the call tree`}
    }

    let selfTarget = sameAddress(event.account, event.beneficiary)
    let namesTheOpcode = sameAddress(frame.from, event.account) && sameAddress(frame.to, event.beneficiary)
    let balance = event.preBalance ?? event.balance
    let balanceAgrees = frame.value === balance
    if (namesTheOpcode && (!selfTarget || balanceAgrees)) {
        return {repair: 'confirmed'}
    }

    if (!selfTarget) {
        return {refused: `${path} sends to ${event.beneficiary}, so its balance at the opcode is unknown`}
    }

    let mayFollowBurn = event.preBalance == null && event.balance === '0x0'
    if (namesTheOpcode && mayFollowBurn) {
        return {
            refused: `${path} has no balance observation before selfdestruct; ` +
                'a zero balance may follow a burn'
        }
    }

    frame.from = event.account
    frame.to = event.beneficiary
    frame.value = balance
    return {repair: 'applied'}
}


function frameAt(root: CallFrame, traceAddress: number[]): CallFrame | undefined {
    let frame: CallFrame | undefined = root
    for (let index of traceAddress) {
        frame = frame?.calls?.[index]
    }
    return frame
}


function isContextPreserving(type: string): boolean {
    switch(type.toUpperCase()) {
        case 'DELEGATECALL':
        case 'CALLCODE':
            return true
        default:
            return false
    }
}


function frameLabel(traceAddress: number[]): string {
    return traceAddress.length === 0 ? 'root frame' : `frame ${traceAddress.join('/')}`
}


function callFrameLabel(traceAddress: number[]): string {
    return traceAddress.length === 0 ? 'root call frame' : `call frame ${traceAddress.join('/')}`
}


function createFrameLabel(traceAddress: number[]): string {
    return traceAddress.length === 0 ? 'root create frame' : `create frame ${traceAddress.join('/')}`
}


function selfdestructFrameLabel(traceAddress: number[]): string {
    return traceAddress.length === 0
        ? 'root selfdestruct frame'
        : `selfdestruct frame ${traceAddress.join('/')}`
}


function isAddress(value: string): boolean {
    return /^0x[0-9a-fA-F]{40}$/.test(value)
}


function isZeroAddress(value: string): boolean {
    return /^0x0{40}$/.test(value)
}


function sameAddress(a?: Bytes20 | null, b?: Bytes20 | null): boolean {
    return a != null && b != null && a.toLowerCase() === b.toLowerCase()
}
