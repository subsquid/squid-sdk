import {describe, expect, it} from 'vitest'

import {type PaceSpan, assessPace, describePace} from './pace'

// Spans of 10 s of wall time on a chain making 10 blocks/s (100 blocks of growth), unless noted.
const span = (advance: number, waitMs: number, consumerMs: number, more: Partial<PaceSpan> = {}): PaceSpan => ({
    advance,
    growth: 100,
    waitMs,
    consumerMs,
    wallMs: 10_000,
    headroom: 2,
    ...more,
})

describe('assessPace', () => {
    it.each([
        // name, span, shortfall, consumer too slow
        ['an instant consumer and a source faster than the chain', span(150, 10_000, 0), undefined, false],
        ['an instant consumer and a source as fast as the chain', span(100, 10_000, 0), 'slower_than_chain', false],
        ['a source slower than the chain, whatever the consumer', span(50, 5000, 5000), 'slower_than_chain', true],
        ['a source that delivers nothing', span(0, 10_000, 0), 'no_delivery', false],
        ['nothing delivered while the chain stands still', span(0, 10_000, 0, {growth: 0}), 'no_delivery', false],
        ['any delivery while the chain stands still', span(1, 10_000, 0, {growth: 0}), undefined, false],
        ['a reference that went down counts as no growth', span(1, 10_000, 0, {growth: -50}), undefined, false],
        ['nothing delivered while the reference went down', span(0, 10_000, 0, {growth: -50}), 'no_delivery', false],
        // 150 blocks: 1.5x the chain while waited on; the consumer at 2.1x needs a source at 1.9x
        [
            '1.5x source, 2.1x consumer: the stream falls behind',
            span(150, 10_000, 7000, {wallMs: 17_000, growth: 170}),
            'too_slow_for_pipeline',
            false,
        ],
        [
            '3x source, 2.1x consumer: the stream keeps up',
            span(300, 10_000, 14_000, {wallMs: 24_000, growth: 240}),
            undefined,
            false,
        ],
        // consumers slower than 2x the chain: the source needs 2x, no more
        [
            '2.5x source, 1.2x consumer: the consumer is the bottleneck',
            span(250, 10_000, 20_833, {wallMs: 30_833, growth: 308}),
            undefined,
            true,
        ],
        [
            '1.5x source, 1.5x consumer',
            span(150, 10_000, 10_000, {wallMs: 20_000, growth: 200}),
            'too_slow_for_pipeline',
            true,
        ],
        [
            'exactly 2x source with a slow consumer is too slow',
            span(200, 10_000, 20_000, {wallMs: 30_000, growth: 300}),
            'too_slow_for_pipeline',
            true,
        ],
        [
            '2x source, consumer slower than the chain',
            span(201, 10_000, 30_000, {wallMs: 40_000, growth: 400}),
            undefined,
            true,
        ],
        // a higher headroom holds the source to more, a lower one to less
        [
            '2.5x source, 1.2x consumer, headroom 3',
            span(250, 10_000, 20_833, {wallMs: 30_833, growth: 308, headroom: 3}),
            'too_slow_for_pipeline',
            true,
        ],
        [
            '3.1x source, 1.2x consumer, headroom 3',
            span(310, 10_000, 25_833, {wallMs: 35_833, growth: 358, headroom: 3}),
            undefined,
            true,
        ],
        [
            '2x source, 2.1x consumer: compensated for with headroom 2, too slow with headroom 3',
            span(200, 10_000, 9524, {wallMs: 19_524, growth: 195, headroom: 3}),
            'too_slow_for_pipeline',
            true,
        ],
        [
            '1.6x source, 1.6x consumer, headroom 1.5: the consumer counts as fast, the source is too slow for it',
            span(160, 10_000, 10_000, {wallMs: 20_000, growth: 200, headroom: 1.5}),
            'too_slow_for_pipeline',
            false,
        ],
    ] as const)('%s', (_name, s, shortfall, consumerTooSlow) => {
        let p = assessPace(s)
        expect(p.shortfall).toBe(shortfall)
        expect(p.consumerTooSlow).toBe(consumerTooSlow)
    })

    it('reports the rates in blocks per second, with what the source needs', () => {
        // source 15/s, consumer 21.4/s, chain 10/s: needs 10 * 21.4 / 11.4 = 18.75
        let p = assessPace({advance: 60, growth: 68, waitMs: 4000, consumerMs: 2800, wallMs: 6800, headroom: 2})
        expect(p.rates.source).toBe(15)
        expect(p.rates.chain).toBe(10)
        expect(p.rates.consumer).toBeCloseTo(21.43, 2)
        expect(p.rates.needed).toBeCloseTo(18.75, 2)

        let slowConsumer = assessPace(span(150, 10_000, 10_000, {wallMs: 20_000, growth: 200}))
        expect(slowConsumer.rates.needed).toBe(20) // 2x the chain
        expect(assessPace(span(150, 10_000, 10_000, {wallMs: 20_000, growth: 200, headroom: 3})).rates.needed).toBe(30)
        expect(assessPace(span(150, 10_000, 0)).rates).toEqual({source: 15, chain: 10, consumer: undefined, needed: 10})
        expect(assessPace(span(0, 10_000, 5000, {growth: 0})).rates.needed).toBe(0)
    })

    it.each([
        [span(0, 10_000, 0), 'delivered no blocks while the chain made 10 blocks/s'],
        [span(50, 10_000, 0), 'slower than the chain (source 5 blocks/s'],
        [
            {advance: 60, growth: 68, waitMs: 4000, consumerMs: 2800, wallMs: 6800, headroom: 2},
            'faster than the chain but too slow for the consumer: needs 19 blocks/s',
        ],
        [
            span(150, 10_000, 10_000, {wallMs: 20_000, growth: 200}),
            'slower than the 20 blocks/s it needs with a slow consumer, 2x the chain',
        ],
        [span(250, 10_000, 20_833, {wallMs: 30_833, growth: 308}), 'the consumer is the bottleneck'],
        [
            span(250, 10_000, 20_833, {wallMs: 30_833, growth: 308, headroom: 3}),
            'slower than the 30 blocks/s it needs with a slow consumer, 3x the chain',
        ],
        [
            span(150, 10_000, 0),
            'the source keeps up (source 15 blocks/s while waited on, chain 10 blocks/s, consumer took no measurable time)',
        ],
    ])('describes %o', (s, text) => {
        expect(describePace(assessPace(s))).toContain(text)
    })
})
