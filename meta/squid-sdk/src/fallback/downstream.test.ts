import {describe, expect, it} from 'vitest'

import {requireRpcStack} from './downstream'

const PEERS = ['@subsquid/x-rpc', '@subsquid/x-normalization']

function moduleNotFound(message: string): NodeJS.ErrnoException {
    let e = new Error(message) as NodeJS.ErrnoException
    e.code = 'MODULE_NOT_FOUND'
    return e
}

describe('requireRpcStack', () => {
    it('returns what the loader returns', () => {
        let stack = {}
        expect(requireRpcStack(() => stack, PEERS)).toBe(stack)
    })

    it('turns a missing peer into an error naming every peer', () => {
        let load = () => {
            throw moduleNotFound("Cannot find module '@subsquid/x-normalization'")
        }
        expect(() => requireRpcStack(load, PEERS)).toThrow(
            "An 'rpc' fallback source requires the optional peer dependencies '@subsquid/x-rpc' and " +
                "'@subsquid/x-normalization'. Install them, or use only 'portal' sources.",
        )
    })

    it('rethrows any other fault unchanged', () => {
        let other = moduleNotFound("Cannot find module 'some-transitive-dep'")
        let load = () => {
            throw other
        }
        let thrown: unknown
        try {
            requireRpcStack(load, PEERS)
        } catch (e) {
            thrown = e
        }
        expect(thrown).toBe(other)
    })
})
