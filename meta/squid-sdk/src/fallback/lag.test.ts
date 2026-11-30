import {describe, expect, it} from 'vitest'

import {type LagInput, judgeLag, needsActiveClaim} from './lag'

// The frontier at 100, maxLagBlocks 10.
const at = (others: number | undefined): LagInput => ({others, frontier: 100, maxLag: 10})

describe('judgeLag', () => {
    it.each([
        // name, others' best claim, active claim, verdict, whether the active claim is needed
        ['no reference', undefined, 50, 'no_reference', false],
        ['within maxLag of the reference', 110, 50, 'ok', false],
        ['the reference behind the frontier', 50, 40, 'ok', false],
        ['behind, the active claim unknown', 500, undefined, 'claim_unknown', true],
        ["behind, read to the source's head, which lags", 500, 100, 'behind', true],
        ["behind, the source's head below the frontier", 500, 90, 'behind', true],
        ["behind, within maxLag of the source's head", 500, 110, 'behind', true],
        ["behind, more than maxLag from the source's head", 500, 111, 'ok', true],
        ['behind, the source claims the tip: a slow consumer', 500, 495, 'ok', true],
        ['behind, the source exactly maxLag behind the others', 120, 110, 'ok', true],
        ['behind, the source maxLag + 1 behind the others', 121, 110, 'behind', true],
    ] as const)('%s', (_n, others, activeClaim, verdict, needed) => {
        expect(judgeLag({...at(others), activeClaim})).toBe(verdict)
        expect(needsActiveClaim(at(others))).toBe(needed)
    })
})
