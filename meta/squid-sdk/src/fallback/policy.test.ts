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

    // Every key: what `undefined` and `null` resolve to. Keys whose type admits `null` keep it (it
    // turns the guard off); for the others a `null` from an untyped caller means the default.
    const NULLABLE = [
        'allDownTimeoutMs',
        'maxLagBlocks',
        'maxStalenessMs',
        'paceWindowMs',
        'headPollTimeoutMs',
        'activeHeadTimeoutMs',
    ]
    const KEYS = Object.keys(DEFAULT_POLICY) as (keyof typeof DEFAULT_POLICY)[]

    it('has a default for every key', () => {
        expect(KEYS.sort()).toEqual(
            [
                'activeHeadTimeoutMs',
                'allDownPollMs',
                'allDownTimeoutMs',
                'capabilityLookahead',
                'capabilityTipMargin',
                'clock',
                'consumerHeadroom',
                'cooldownMs',
                'finalizedLagGraceMs',
                'freshnessTickMs',
                'headPollTimeoutMs',
                'headTtlMs',
                'livenessFailThreshold',
                'livenessRecoverThreshold',
                'maxLagBlocks',
                'maxStalenessMs',
                'paceWindowMs',
                'preferPrimary',
                'reclaimBackoffMs',
                'maxReclaimBackoffMs',
                'slowdownGraceMs',
                'switchUpProbationMs',
            ].sort(),
        )
    })

    it.each(KEYS)('resolves %s: undefined to the default, null as its type says, a value to itself', (key) => {
        expect(resolvePolicy({[key]: undefined})[key]).toBe(DEFAULT_POLICY[key])
        expect(resolvePolicy({[key]: null} as any)[key]).toBe(NULLABLE.includes(key) ? null : DEFAULT_POLICY[key])
        let value = key === 'clock' ? () => 42 : key === 'preferPrimary' ? 'onFailureOnly' : 7
        expect(resolvePolicy({[key]: value} as any)[key]).toBe(value)
    })

    it('reads options defined on the prototype', () => {
        class Policy {
            get maxStalenessMs() {
                return null
            }
            get cooldownMs() {
                return 5
            }
        }
        let p = resolvePolicy(new Policy() as any)
        expect(p.maxStalenessMs).toBeNull()
        expect(p.cooldownMs).toBe(5)
    })

    it('ignores options it does not know', () => {
        expect(resolvePolicy({nonsense: 1} as any)).toEqual(DEFAULT_POLICY)
    })

    it('resolves a missing policy to the defaults, as a copy', () => {
        let p = resolvePolicy()
        expect(p).toEqual(DEFAULT_POLICY)
        expect(p).not.toBe(DEFAULT_POLICY)
        expect(resolvePolicy(undefined)).toEqual(DEFAULT_POLICY)
    })
})
