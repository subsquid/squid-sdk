import {translateMissingPeer} from '../../fallback/downstream'

const RPC_PEERS = ['@subsquid/solana-rpc', '@subsquid/solana-normalization']

/**
 * Load the sibling `solana/rpc` subpath lazily, only when an `rpc` source is actually built.
 *
 * `@subsquid/solana-rpc` and `@subsquid/solana-normalization` are *optional peer dependencies* of
 * `@subsquid/squid-sdk` — a Portal-only or non-Solana squid installs neither. The `solana/rpc`
 * code imports them at module scope, so deferring the `require` keeps the RPC stack out of the
 * module graph until an `rpc` source is configured, and lets us translate a missing peer into an
 * actionable message instead of a raw `MODULE_NOT_FOUND` thrown from deep inside the stack.
 */
export function loadRpcStream(): typeof import('../rpc/builder') {
    try {
        // Require the builder module directly (not the barrel) so we can reach the internal
        // `solanaRpcStream` construction primitive, which the barrel intentionally does not re-export.
        return require('../rpc/builder')
    } catch (e) {
        throw translateMissingRpcPeer(e)
    }
}

/** An actionable error if `e` says an optional Solana RPC peer is missing, see `translateMissingPeer`. */
export function translateMissingRpcPeer(e: unknown): unknown {
    return translateMissingPeer(e, RPC_PEERS)
}
