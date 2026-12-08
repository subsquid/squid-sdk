import {describe, expect, it} from 'vitest'

import type {FailedCheck, SourceErrorInfo} from './diagnostics'
import {SourceHealth} from './health'
import {resolvePolicy} from './policy'

const failure = (check: FailedCheck): SourceErrorInfo => ({check, reason: 'unknown', detail: `${check} failed`})

function setup(opts: {hasCapabilityProbe?: boolean; cooldownMs?: number} = {}) {
    let now = 0
    let policy = resolvePolicy({
        clock: () => now,
        cooldownMs: opts.cooldownMs ?? 1000,
        livenessFailThreshold: 2,
        livenessRecoverThreshold: 3,
    })
    let health = new SourceHealth(policy, opts.hasCapabilityProbe ?? false)

    return {health, advance: (ms: number) => (now += ms)}
}

describe('SourceHealth', () => {
    it('starts unknown', () => {
        expect(setup().health.state).toBe('unknown')
    })

    it('a stream error flips it unhealthy, and cooldown returns it to unknown', () => {
        let {health, advance} = setup({cooldownMs: 1000})
        health.onFailure(failure('stream'))
        expect(health.state).toBe('unhealthy')

        advance(999)
        expect(health.state).toBe('unhealthy')
        advance(1)
        expect(health.state).toBe('unknown')
    })

    it('promotes unknown → healthy after M liveness passes (no capability probe)', () => {
        let {health} = setup({hasCapabilityProbe: false})
        health.onLivenessPass()
        health.onLivenessPass()
        expect(health.state).toBe('unknown')
        health.onLivenessPass() // M = 3
        expect(health.state).toBe('healthy')
    })

    it('with a capability probe, liveness alone is not enough', () => {
        let {health} = setup({hasCapabilityProbe: true})
        health.onLivenessPass()
        health.onLivenessPass()
        health.onLivenessPass()
        expect(health.state).toBe('unknown') // capability not yet confirmed
        health.onCapabilityConfirmed()
        expect(health.state).toBe('healthy')
    })

    it('a delivered batch confirms capability as well as liveness', () => {
        let {health} = setup({hasCapabilityProbe: true})
        health.onDelivered()
        health.onDelivered()
        expect(health.state).toBe('unknown')
        health.onDelivered() // M = 3, capability confirmed by the batches themselves
        expect(health.state).toBe('healthy')
        expect(health.capabilityConfirmed).toBe(true)
    })

    it('a delivered batch does not revive an unhealthy source', () => {
        let {health} = setup({hasCapabilityProbe: true})
        health.onFailure(failure('stream'))
        health.onDelivered()
        expect(health.state).toBe('unhealthy')
        expect(health.capabilityConfirmed).toBe(false)
    })

    it('K consecutive liveness fails flip it unhealthy', () => {
        let {health} = setup()
        health.onFailure(failure('liveness'))
        expect(health.state).toBe('unknown')
        health.onFailure(failure('liveness')) // K = 2
        expect(health.state).toBe('unhealthy')
    })

    it('a failed capability probe flips it unhealthy', () => {
        let {health} = setup({hasCapabilityProbe: true})
        health.onFailure(failure('capability'))
        expect(health.state).toBe('unhealthy')
    })

    it('a single liveness pass does not reset the unhealthy cooldown', () => {
        let {health} = setup({cooldownMs: 1000})
        health.onFailure(failure('stream'))
        health.onLivenessPass() // ignored while cooling down
        expect(health.state).toBe('unhealthy')
    })

    it('a probed source cannot recover on liveness alone after going unhealthy — capability must be re-proved', () => {
        let {health, advance} = setup({hasCapabilityProbe: true, cooldownMs: 1000})

        // Confirm capability once and reach healthy.
        health.onCapabilityConfirmed()
        health.onLivenessPass()
        health.onLivenessPass()
        health.onLivenessPass()
        expect(health.state).toBe('healthy')

        // It fails the real query and goes unhealthy; cooldown returns it to unknown.
        health.onFailure(failure('stream'))
        advance(1000)
        expect(health.state).toBe('unknown')

        // Liveness recovers (head polls succeed) but capability is no longer confirmed — it must
        // NOT flap back to healthy without a fresh probe, or we get the churn loop.
        health.onLivenessPass()
        health.onLivenessPass()
        health.onLivenessPass()
        expect(health.state).toBe('unknown')

        // A fresh successful probe is what finally promotes it.
        health.onCapabilityConfirmed()
        expect(health.state).toBe('healthy')
    })

    it('a stream error restarts the cooldown of an unhealthy source; liveness and capability failures do not', () => {
        let {health, advance} = setup({hasCapabilityProbe: true, cooldownMs: 1000})
        health.onFailure(failure('stream'))
        advance(600)
        health.onFailure(failure('liveness'))
        health.onFailure(failure('liveness'))
        health.onFailure(failure('capability'))
        advance(400)
        expect(health.state).toBe('unknown') // the cooldown from the stream error, unchanged

        health.onFailure(failure('stream'))
        advance(600)
        health.onFailure(failure('stream')) // restarts it
        advance(400)
        expect(health.state).toBe('unhealthy')
        advance(600)
        expect(health.state).toBe('unknown')
    })

    it('a probe-less source still recovers on liveness alone after cooldown', () => {
        let {health, advance} = setup({hasCapabilityProbe: false, cooldownMs: 1000})
        health.onFailure(failure('stream'))
        advance(1000)
        expect(health.state).toBe('unknown')

        health.onLivenessPass()
        health.onLivenessPass()
        health.onLivenessPass()
        expect(health.state).toBe('healthy')
    })

    it('keeps the cause of the failure that made it unhealthy', () => {
        let {health} = setup()
        let cause = failure('stream')
        health.onFailure(cause)
        expect(health.status).toEqual({health: 'unhealthy', cause})
    })

    it('still takes the deprecated signals, as onFailure and onCapabilityConfirmed', () => {
        let a = setup({hasCapabilityProbe: true})
        a.health.onCapability(true)
        expect(a.health.capabilityConfirmed).toBe(true)
        a.health.onLivenessFail(failure('liveness'))
        a.health.onLivenessFail(failure('liveness'))
        expect(a.health.state).toBe('unhealthy')

        let b = setup({hasCapabilityProbe: true})
        b.health.onCapability(false, failure('capability'))
        expect(b.health.cause?.check).toBe('capability')

        let c = setup()
        c.health.onStreamError(failure('stream'))
        expect(c.health.cause?.check).toBe('stream')
    })
})
