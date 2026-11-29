import {describe, expect, it} from 'vitest'

import {type LagInput, judgeLag, nearTip, needsActiveClaim} from './lag'

// The frontier at 100, maxLagBlocks 10.
const at = (others: number | undefined, armed: boolean, emptyBatch = false): LagInput => ({
    others,
    frontier: 100,
    armed,
    emptyBatch,
    maxLag: 10,
})

describe('nearTip', () => {
    it.each([
        [110, true], // within maxLag
        [100, true], // at the frontier
        [111, false], // too far
        [99, false], // the reference is behind the frontier
    ])('others %s', (others, near) => {
        expect(nearTip(others, 100, 10)).toBe(near)
    })
})

describe('judgeLag', () => {
    it.each([
        // name, input, active claim, verdict, whether the active claim is needed
        ['no reference', at(undefined, true), 50, 'no_reference', false],
        ['within maxLag of the reference', at(110, true), 50, 'ok', false],
        ['backfilling and delivering, not armed', at(500, false), 50, 'ok', false],
        ['backfilling and delivering, the claim not fetched', at(500, false), undefined, 'ok', false],
        ['armed, the active claim unknown', at(500, true), undefined, 'claim_unknown', true],
        ['armed, the active claim behind', at(500, true), 400, 'behind', true],
        ['armed, the active claim within maxLag of the reference', at(500, true), 495, 'ok', true],
        ['armed, exactly maxLag behind', at(500, true), 490, 'ok', true],
        ['armed, maxLag + 1 behind', at(500, true), 489, 'behind', true],
        ['not armed, empty batch, idle at its own claim', at(500, false, true), 100, 'behind', true],
        ['not armed, empty batch, idle below the frontier', at(500, false, true), 90, 'behind', true],
        ['not armed, empty batch, still catching up', at(500, false, true), 300, 'ok', true],
        ['not armed, empty batch, the claim unknown', at(500, false, true), undefined, 'claim_unknown', true],
    ] as const)('%s', (_n, input, activeClaim, verdict, needed) => {
        expect(judgeLag({...input, activeClaim})).toBe(verdict)
        expect(needsActiveClaim(input)).toBe(needed)
    })

    it('is idle only with a claim no higher than the frontier', () => {
        // idle, and the reference far ahead: behind; the active claim one past the frontier is not idle
        expect(judgeLag({...at(500, false, true), activeClaim: 101})).toBe('ok')
    })

    it('needs no active claim with a reference behind the frontier', () => {
        expect(needsActiveClaim(at(50, true))).toBe(false)
        expect(judgeLag({...at(50, true), activeClaim: undefined})).toBe('ok')
    })
})
