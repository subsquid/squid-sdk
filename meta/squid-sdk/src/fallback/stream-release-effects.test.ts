import {createLogger} from '@subsquid/logger'
import {describe, expect, it, vi} from 'vitest'

import {Claims} from './claims'
import {SourceHealth} from './health'
import {resolvePolicy} from './policy'
import {ProbeSchedule} from './probe-schedule'
import {SwitchUpProbation} from './probation'
import {ReclaimBackoff} from './reclaim'
import {Selector, Sweep} from './selector'
import {FallbackStream, type StreamGauges, type StreamHost} from './stream'
import {freshnessFailure} from './diagnostics'
import type {TestBlock} from './test-util'

/**
 * A release can land after a wait has ended and before the stream's code resumes (see
 * `FallbackStream.alive`), so every write to state shared with the next stream is guarded where it
 * happens. Each of them, called on a released stream, must change nothing.
 */
describe('FallbackStream — no shared writes once released', () => {
    function setup() {
        let policy = resolvePolicy({switchUpProbationMs: 0})
        let health = [new SourceHealth(policy, false), new SourceHealth(policy, false)]
        let slots = health.map((h) => ({
            ranked: {name: 's', source: {} as any},
            health: h,
            probe: new ProbeSchedule(),
            reclaim: new ReclaimBackoff(1000, 8000),
            probation: new SwitchUpProbation(),
        }))
        let gauges: StreamGauges = {lag: 7, staleness: 7, chainHead: 7, chainStalled: true, pace: undefined}
        let host: StreamHost<TestBlock> = {
            policy,
            slots,
            claims: new Claims(2, policy, {
                request: async () => ({number: 0, hash: '0x'}),
                passed: () => {},
                failed: () => {},
            }),
            selector: new Selector(health),
            gauges,
            logger: createLogger('sqd:fallback:test'),
            getBlockRef: (b) => ({number: b.header.number, hash: b.header.hash}),
            selectActive: async function* () {},
            activate: vi.fn(),
            condemn: vi.fn(),
            maybeProbeCapability: vi.fn(),
        }
        let stream = new FallbackStream<TestBlock>(host, {from: 1}, 'latest')
        stream.release()
        return {stream: stream as any, host, gauges, slots}
    }

    it('fails no source over and probes none', () => {
        let {stream, host} = setup()
        stream.condemn(0, freshnessFailure('stream', 'lag', 'x'), new Sweep())
        stream.probe(1)
        expect(host.condemn).not.toHaveBeenCalled()
        expect(host.maybeProbeCapability).not.toHaveBeenCalled()
    })

    it('writes no gauge', () => {
        let {stream, gauges} = setup()
        stream.publishReference(1000)
        stream.publishStaleness(0)
        stream.publishStall(false)
        stream.publishPace({verdict: 'keeping_up', rates: {} as any})
        expect(gauges).toEqual({lag: 7, staleness: 7, chainHead: 7, chainStalled: true, pace: undefined})
    })

    it('starts no probation', () => {
        let {stream, slots} = setup()
        slots[0].health.onLivenessPass()
        slots[0].health.onLivenessPass()
        slots[0].health.onLivenessPass()
        expect(stream.pickSwitchUpTarget(1)).toBeUndefined()
        expect(slots[0].probation.served(Date.now() + 1, 0)).toBe(false)
    })
})
