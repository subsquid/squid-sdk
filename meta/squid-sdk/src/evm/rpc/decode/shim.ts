/**
 * Reshape `toJSON(normalized)` wire JSON so the Portal `getBlockSchema` tagged-union
 * accepts it. The normalized model (`@subsquid/evm-normalization`) and the Portal wire
 * schema (`@subsquid/portal-client`) are the same SQD EVM schema except for three enumerable
 * differences (verified: `evm-normalization/data.ts` vs
 * `portal-client/query/evm/schema.ts`):
 *
 *  - **suicide tag** — normalized emits trace `type: 'selfdestruct'`, the schema's
 *    tagged-union keys the variant `'suicide'`. (The action fields
 *    `address`/`refundAddress`/`balance` already match.)
 *  - **reward action field** — normalized stores the reward kind as `action.rewardType`,
 *    the schema reads it as `action.type`.
 *  - **sighash** — normalized transactions and call actions carry no `sighash`. Portal derives
 *    it from the input when it stores a block, so the schema only defaults a missing one to
 *    `0x`; without it every `sighash`/`callSighash` filter matches nothing (squid-sdk#701).
 *
 * Without the first two, `cast(getBlockSchema(...))` would reject the wire. Mutates in place — it
 * runs on fresh `toJSON` output. `height` and `timestamp` units are NOT shim concerns:
 * `mapBlock` handles them after the cast.
 */
export function shimWireBlock(block: any): any {
    let transactions = block?.transactions
    if (Array.isArray(transactions)) {
        for (let tx of transactions) {
            setSighash(tx, tx.input)
        }
    }

    let traces = block?.traces
    if (Array.isArray(traces)) {
        for (let trace of traces) {
            if (trace.type === 'call' && trace.action) {
                setSighash(trace.action, trace.action.input)
            } else if (trace.type === 'selfdestruct') {
                trace.type = 'suicide'
            } else if (trace.type === 'reward' && trace.action && 'rewardType' in trace.action) {
                trace.action.type = trace.action.rewardType
                delete trace.action.rewardType
            }
        }
    }

    return block
}


/**
 * Portal's rule (subsquid/data, `evm/tables/common.rs`): the first four bytes of the input, and
 * nothing when the input is shorter, which the schema then reads as `0x`.
 */
function setSighash(item: any, input: unknown): void {
    if (item.sighash == null && typeof input === 'string' && input.length >= 10) {
        item.sighash = input.slice(0, 10)
    }
}
