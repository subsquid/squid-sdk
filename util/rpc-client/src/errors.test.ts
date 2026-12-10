import {describe, expect, it} from 'vitest'

import {RetryError} from './errors'

describe('RetryError', () => {
    it('names itself, so it is recognised without its class (a minified build, another copy)', () => {
        let e = new RetryError('no result')
        expect(e.name).toBe('RetryError')
        expect(String(e)).toBe('RetryError: no result')
    })
})
