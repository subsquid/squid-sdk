import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it, vi} from 'vitest'

import {freshnessFailure} from './diagnostics'
import {PoolLease, RELEASED} from './lease'
import {resolvePolicy} from './policy'
import {SourcePool} from './pool'
import {Sweep} from './selection'
import {type TestBlock, hang} from './test-util'

/**
 * A stream waits, sends requests and writes what the next stream shares only through its lease
 * (see `PoolLease`). Once the stream is released, the lease is revoked: waits end at once, nothing is
 * sent, and every write is dropped.
 */
describe('PoolLease', () => {
    function setup(o: {head?: () => Promise<BlockRef>; probe?: boolean} = {}) {
        let heads = 0
        let head = o.head ?? (async () => ({number: 10, hash: '0x'}))
        let source = {
            getHead: () => {
                heads++
                return head()
            },
        } as any
        let probeCapability = o.probe ? async () => ({ok: true}) : undefined
        let pool = new SourcePool<TestBlock>(
            [
                {name: 's0', source, probeCapability},
                {name: 's1', source, probeCapability},
            ],
            resolvePolicy({switchUpProbationMs: 0, headTtlMs: 0}),
            (b) => ({number: b.header.number, hash: b.header.hash}),
        )
        vi.spyOn(pool, 'condemn')
        vi.spyOn(pool, 'maybeProbeCapability')
        let lease = new PoolLease(pool, {kind: 'latest', frontier: 5})
        return {pool, lease, heads: () => heads}
    }

    it('ends a wait at once when revoked, even if what it waits for never settles', async () => {
        let {lease} = setup()
        let w = lease.wait(hang())
        lease.revoke()
        await expect(w).rejects.toBe(RELEASED)
    })

    it('ends a wait revoked after what it waited for settled, but before the wait resumed', async () => {
        let {lease} = setup()
        let w = lease.wait(Promise.resolve(1))
        await Promise.resolve() // settled: the wait would resume next
        lease.revoke()
        await expect(w).rejects.toBe(RELEASED)
    })

    it('waits as usual while not revoked', async () => {
        let {lease} = setup()
        expect(await lease.wait(Promise.resolve(1))).toBe(1)
        expect(await lease.race(Promise.resolve(2))).toBe(2)
        lease.revoke()
        expect(await lease.race(hang())).toBe(RELEASED) // the race does not throw it
    })

    it('sends no request once revoked', async () => {
        let {lease, heads} = setup()
        lease.revoke()
        await expect(lease.claim(0, 'active', 'cached')).rejects.toBe(RELEASED)
        await expect(lease.pollStandbys([0, 1], 'cached')).rejects.toBe(RELEASED)
        lease.refresh(0)
        await Promise.resolve()
        expect(heads()).toBe(0)
    })

    it('sends a request while not revoked, and none once revoked', async () => {
        let {lease} = setup()
        let sent = 0
        let send = async () => ++sent
        expect(await lease.send(send)).toBe(1)
        lease.revoke()
        await expect(lease.send(send)).rejects.toBe(RELEASED)
        expect(sent).toBe(1)
    })

    it('drops every write once revoked', () => {
        let {pool, lease} = setup()
        pool.slots[0].health.onLivenessPass()
        lease.revoke()

        expect(lease.activate(0)).toBe(false)
        expect(pool.activeIndex).toBeUndefined()
        lease.condemn(0, freshnessFailure('stream', 'lag', 'x'), new Sweep())
        expect(pool.condemn).not.toHaveBeenCalled()
        lease.observeProbation(0, true, 0)
        expect(pool.slots[0].probation.served(1, 0)).toBe(false)
        lease.foundSlow(0, 0, 1)
        expect(lease.failReclaim(0, 1, 2)).toBe(0)
        expect(pool.slots[0].reclaim.keptAway(3)).toBe(false)
    })

    it('makes the same writes while not revoked', () => {
        let {pool, lease} = setup()
        expect(lease.activate(0)).toBe(false) // the first source driven: not a switch
        expect(lease.activate(1)).toBe(true)
        expect(pool.activeIndex).toBe(1)
        lease.condemn(0, freshnessFailure('stream', 'lag', 'x'), new Sweep())
        expect(pool.condemn).toHaveBeenCalledTimes(1)
        lease.observeProbation(0, true, 0)
        expect(pool.slots[0].probation.served(1, 0)).toBe(true)
    })

    it("keeps a standby poll's liveness result, but aims no probe, when revoked while it is out", async () => {
        let answer!: (h: BlockRef) => void
        let {pool, lease} = setup({
            probe: true,
            head: () =>
                new Promise<BlockRef>((resolve) => {
                    answer = resolve
                }),
        })
        let poll = lease.pollStandbys([1], 'cached')
        lease.revoke()
        await expect(poll).rejects.toBe(RELEASED)
        let passes = vi.spyOn(pool.slots[1].health, 'onLivenessPass')
        answer({number: 10, hash: '0x'})
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(passes).toHaveBeenCalledTimes(1) // a fact about the source, whoever asked
        expect(pool.maybeProbeCapability).not.toHaveBeenCalled()
    })

    it('starts no probe once revoked, wherever in a poll the revocation lands', async () => {
        // Including after the poll's wait has returned and before the poll resumes (see `PoolLease`).
        for (let ticks = 0; ticks < 16; ticks++) {
            let {pool, lease} = setup({probe: true})
            let poll = lease.pollStandbys([1], 'cached').catch(() => undefined)
            for (let k = 0; k < ticks; k++) await Promise.resolve()
            let before = vi.mocked(pool.maybeProbeCapability).mock.calls.length
            lease.revoke()
            await poll
            expect(vi.mocked(pool.maybeProbeCapability).mock.calls.length, `revoked after ${ticks} ticks`).toBe(before)
        }
    })

    it('probes a standby that answered a poll while not revoked', async () => {
        let {pool, lease} = setup({probe: true})
        expect(await lease.pollStandbys([1], 'cached')).toEqual([10])
        expect(pool.maybeProbeCapability).toHaveBeenCalledWith(1, 'latest', 5)
    })
})
