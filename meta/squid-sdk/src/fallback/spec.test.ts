// Keeps `specs/fallback-data-source.md` in step with the code: the checker's rules (identifiers,
// test citations), and the tables of values the specification shares with the code. See
// `specs/README.md`.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import Path from 'node:path'

import {Registry} from 'prom-client'
import {describe, expect, it} from 'vitest'

import {
    DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS,
    DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS,
    DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS,
    DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE,
} from '../rpc-retries'
import {MAX_UNSETTLED} from './claims'
import type {FallbackMetrics} from './fallback'
import {fallbackMetricsSink} from './metrics'
import {DEFAULT_POLICY, type FallbackPolicy, resolvePolicy} from './policy'
import {REFUSAL_WARN_AFTER} from './refusals'

const ROOT = Path.resolve(__dirname, '../../../..')
const SPEC = Path.join(ROOT, 'specs/fallback-data-source.md')

/** The body rows of the table between `<!-- spec:NAME -->` and `<!-- /spec:NAME -->`, as cells. */
function table(name: string): string[][] {
    let text = readFileSync(SPEC, 'utf8')
    let start = text.indexOf(`<!-- spec:${name} -->`)
    let end = text.indexOf(`<!-- /spec:${name} -->`)
    if (start < 0 || end < start) throw new Error(`the specification has no table marked spec:${name}`)
    let rows = text
        .slice(start, end)
        .split('\n')
        .filter((line) => line.startsWith('|'))
        .map((line) =>
            line
                .slice(1, -1)
                .split('|')
                .map((cell) => cell.trim()),
        )
    return rows.slice(2) // without the header and its rule
}

/** The text of a cell that is one code span. */
function code(cell: string): string {
    let m = /^`([^`]*)`$/.exec(cell)
    if (m == null) throw new Error(`not a code span: ${cell}`)
    return m[1]
}

/** A value written as the specification writes it: `180_000`, `null`, `'eager'`, `[1000, 3000]`. */
function literal(text: string): unknown {
    return JSON.parse(text.replace(/_/g, '').replace(/'/g, '"'))
}

describe('specs/fallback-data-source.md', () => {
    it('passes the specification checker', () => {
        // Throws, with the checker's report, if the specification breaks a rule of specs/README.md.
        execFileSync(process.execPath, [Path.join(ROOT, 'specs/check.mjs'), SPEC], {stdio: 'pipe'})
    })

    it('lists every policy option with its default, and whether null turns it off', () => {
        let rows = table('policy-defaults')
        expect(rows.map((r) => code(r[0]))).toEqual(Object.keys(DEFAULT_POLICY))
        for (let [option, value, nullable] of rows) {
            let key = code(option) as keyof FallbackPolicy
            if (key === 'clock') {
                expect(code(value)).toBe('Date.now')
            } else {
                expect([key, literal(code(value))]).toEqual([key, DEFAULT_POLICY[key]])
            }
            // An option that admits null keeps it; any other takes its default (none of which is null).
            let resolved = resolvePolicy({[key]: null} as FallbackPolicy)[key]
            expect([key, nullable]).toEqual([key, resolved === null ? 'yes' : 'no'])
        }
    })

    it('gives the constants their values', () => {
        let constants: Record<string, unknown> = {
            MAX_UNSETTLED,
            REFUSAL_WARN_AFTER,
            DEFAULT_FALLBACK_RPC_REQUEST_TIMEOUT_MS,
            DEFAULT_FALLBACK_RPC_RETRY_ATTEMPTS,
            DEFAULT_FALLBACK_RPC_RETRY_SCHEDULE,
            DEFAULT_FALLBACK_PORTAL_RETRY_ATTEMPTS,
        }
        let rows = table('constants')
        expect(rows.map((r) => code(r[0])).sort()).toEqual(Object.keys(constants).sort())
        for (let [name, value] of rows) {
            expect([code(name), literal(code(value))]).toEqual([code(name), constants[code(name)]])
        }
    })

    it('lists every exported gauge with its labels', () => {
        let registry = new Registry()
        let snapshot: FallbackMetrics = {
            activeIndex: undefined,
            switchCount: 0,
            lag: 0,
            sourceLag: 0,
            staleness: 0,
            chainStalled: false,
            chainHead: undefined,
            sources: [],
        }
        fallbackMetricsSink({metrics: () => snapshot}, 'p').register(registry)
        let exported = registry.getMetricsAsArray().map((m) => {
            let metric = m as unknown as {name: string; labelNames: string[]}
            return [metric.name.replace(/^p_/, ''), [...metric.labelNames]]
        })
        let listed = table('gauges').map(([gauge, labels]) => [
            code(gauge),
            labels === '' ? [] : labels.split(',').map((l) => code(l.trim())),
        ])
        expect(listed).toEqual(exported)
    })
})
