import {describe, expect, it} from 'vitest'

import {DEFAULT_POLICY, resolvePolicy} from './policy'

describe('resolvePolicy', () => {
    it('defaults consumerHeadroom to 2', () => {
        expect(DEFAULT_POLICY.consumerHeadroom).toBe(2)
        expect(resolvePolicy({}).consumerHeadroom).toBe(2)
        expect(resolvePolicy({consumerHeadroom: 3}).consumerHeadroom).toBe(3)
    })

    it.each([1, 0.5, 0, -2, Number.NaN])('rejects consumerHeadroom %s', (consumerHeadroom) => {
        expect(() => resolvePolicy({consumerHeadroom})).toThrow('consumerHeadroom must be greater than 1')
    })
})
