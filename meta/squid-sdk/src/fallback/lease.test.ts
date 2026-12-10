import type {BlockRef} from '@subsquid/util-internal-data-source'
import {describe, expect, it, vi} from 'vitest'

import {PoolLease, RELEASED} from './lease'
import {resolvePolicy} from './policy'
import {SourcePool} from './pool'
import {type TestBlock, hang} from './fallback.test-util'
import {DeferredCalls} from './deferred-calls'

/**
 * A stream waits and sends requests through its lease (see `PoolLease`). Once the stream is
 * released, the lease is revoked: waits end at once, and nothing is sent. What it asks for is recorded,
 * and made by the stream only while it is not released (`FallbackStream.commit`).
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
        await expect(lease.pollStandbys([0, 1], 'cached', new DeferredCalls())).rejects.toBe(RELEASED)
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

    it("keeps a standby poll's liveness result, but aims no probe, when revoked while it is out", async () => {
        let answer!: (h: BlockRef) => void
        let {pool, lease} = setup({
            probe: true,
            head: () =>
                new Promise<BlockRef>((resolve) => {
                    answer = resolve
                }),
        })
        let calls = new DeferredCalls<TestBlock>()
        let poll = lease.pollStandbys([1], 'cached', calls)
        lease.revoke()
        await expect(poll).rejects.toBe(RELEASED)
        let passes = vi.spyOn(pool.slots[1].health, 'onLivenessPass')
        answer({number: 10, hash: '0x'})
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(passes).toHaveBeenCalledTimes(1) // a fact about the source, whoever asked
        calls.run(pool, () => false)
        expect(pool.maybeProbeCapability).not.toHaveBeenCalled() // the poll recorded nothing
    })

    it('records a probe for a standby that answered a poll, made when the calls are run', async () => {
        let {pool, lease} = setup({probe: true})
        let calls = new DeferredCalls<TestBlock>()
        expect(await lease.pollStandbys([1], 'cached', calls)).toEqual([10])
        expect(pool.maybeProbeCapability).not.toHaveBeenCalled()
        calls.run(pool, () => false)
        expect(pool.maybeProbeCapability).toHaveBeenCalledWith(1, 'latest', 5)
    })
})
