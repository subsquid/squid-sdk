/**
 * Reshape `toJSON(normalized)` wire JSON so the Portal `getBlockSchema` tagged-union
 * accepts it. The normalized model (`@subsquid/evm-normalization`) and the Portal wire
 * schema (`@subsquid/portal-client`) are the same SQD EVM schema except for two enumerable
 * trace-level differences (verified: `evm-normalization/data.ts` vs
 * `portal-client/query/evm/schema.ts`):
 *
 *  - **suicide tag** — normalized emits trace `type: 'selfdestruct'`, the schema's
 *    tagged-union keys the variant `'suicide'`. (The action fields
 *    `address`/`refundAddress`/`balance` already match.)
 *  - **reward action field** — normalized stores the reward kind as `action.rewardType`,
 *    the schema reads it as `action.type`.
 *
 * evm-normalization also never sets transaction or call-trace `sighash`. The schema
 * defaults a missing value to `'0x'`, so RPC-source filters on `sighash` / `callSighash`
 * would match nothing. Derive it from `input` the same way `@subsquid/evm-processor` did.
 *
 * Without the trace reshaping, `cast(getBlockSchema(...))` would reject the wire. Mutates
 * in place — it runs on fresh `toJSON` output. `height` and `timestamp` units are NOT
 * shim concerns: `mapBlock` handles them after the cast.
 */
export function shimWireBlock(block: any): any {
    let traces = block?.traces
    if (Array.isArray(traces)) {
        for (let trace of traces) {
            if (trace.type === 'selfdestruct') {
                trace.type = 'suicide'
            } else if (trace.type === 'reward' && trace.action && 'rewardType' in trace.action) {
                trace.action.type = trace.action.rewardType
                delete trace.action.rewardType
            }
            if (trace.type === 'call' && trace.action?.input != null) {
                trace.action.sighash = trace.action.input.slice(0, 10)
            }
        }
    }

    let transactions = block?.transactions
    if (Array.isArray(transactions)) {
        for (let tx of transactions) {
            if (tx?.input != null) {
                tx.sighash = tx.input.slice(0, 10)
            }
        }
    }

    return block
}
