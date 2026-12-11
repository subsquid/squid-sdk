#!/usr/bin/env node
// Checks the behavioural specifications in this directory, as specs/README.md describes them.
// No dependencies: it runs before `rush install`.
//
//   node specs/check.mjs [spec.md ...]     (every spec when none is named)
//
// Exits 1 when a specification breaks a rule; prints what it found either way.

import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs'
import {dirname, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const SPECS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SPECS_DIR, '..')
const STATUSES = ['draft', 'descriptive', 'normative']
const REQUIRED_KEYS = ['id', 'title', 'status', 'code', 'tests', 'verified-at']

/** A requirement paragraph starts with its identifier in bold: `**FB-HLT-4.**`. */
const REQUIREMENT = /^\*\*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\.\*\*/
const IDENTIFIER = /^([A-Z][A-Z0-9]*)-([A-Z][A-Z0-9]*)-([1-9][0-9]*)$/
/** A citation of a requirement anywhere in the text: `[FB-HLT-4]`. */
const CITATION = /\[([A-Z][A-Z0-9]*-[A-Z][A-Z0-9]*-[1-9][0-9]*)\]/g
/** One test citation: a file in backticks, optionally `›` and a title in double quotes. */
const TEST_CITATION = /^`([^`]+)`(?:\s+›\s+"(.+)")?$/

/** Parse one specification; returns its metadata, requirements and the problems found in it. */
export function parseSpec(file) {
    const text = readFileSync(file, 'utf8')
    const lines = text.split('\n')
    const problems = []
    const problem = (line, message) => problems.push({file, line, message})

    const meta = {}
    let body = 0
    if (lines[0] !== '---') {
        problem(1, 'no front matter: the file has to start with a `---` block')
    } else {
        const end = lines.indexOf('---', 1)
        if (end < 0) {
            problem(1, 'the front matter is not closed with `---`')
        } else {
            for (let i = 1; i < end; i++) {
                const m = /^([a-z-]+):\s*(.*)$/.exec(lines[i])
                if (m == null) problem(i + 1, `not a \`key: value\` line: ${lines[i]}`)
                else meta[m[1]] = m[2].trim()
            }
            body = end + 1
        }
    }
    for (const key of REQUIRED_KEYS) {
        if (!meta[key]) problem(1, `front matter lacks \`${key}\``)
    }
    if (meta.status && !STATUSES.includes(meta.status)) {
        problem(1, `status \`${meta.status}\` is none of ${STATUSES.join(', ')}`)
    }
    if (meta.id && !/^[A-Z][A-Z0-9]*$/.test(meta.id))
        problem(1, `id \`${meta.id}\` is not upper-case letters and digits`)
    const dirs = (value) =>
        (value ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
    for (const dir of [...dirs(meta.code), ...dirs(meta.tests)]) {
        const path = join(ROOT, dir)
        if (!existsSync(path) || !statSync(path).isDirectory())
            problem(1, `\`${dir}\` is not a directory of the repository`)
    }
    const testDirs = dirs(meta.tests)

    const requirements = []
    const citations = []
    let inFence = false
    /** The requirement still waiting for its `Tests:` line. */
    let open
    const close = (line) => {
        if (open != null && open.tests == null) problem(open.line, `${open.id} has no \`Tests:\` line`)
        open = undefined
    }

    for (let i = body; i < lines.length; i++) {
        const line = lines[i]
        const n = i + 1
        if (/^\s*```/.test(line)) {
            inFence = !inFence
            continue
        }
        if (inFence) continue

        for (const m of line.matchAll(CITATION)) citations.push({id: m[1], line: n})

        if (/^#{1,6}\s/.test(line)) {
            close(n)
            continue
        }
        const req = REQUIREMENT.exec(line)
        if (req != null) {
            close(n)
            const id = req[1]
            const parts = IDENTIFIER.exec(id)
            if (parts == null) problem(n, `\`${id}\` is not an identifier of the form PREFIX-AREA-n`)
            else if (meta.id && parts[1] !== meta.id)
                problem(n, `${id} does not carry the specification's prefix \`${meta.id}\``)
            if (requirements.some((r) => r.id === id)) problem(n, `${id} is defined twice`)
            open = {id, line: n, tests: undefined, withdrawn: /\*\*\s+Withdrawn\./.test(line)}
            requirements.push(open)
            continue
        }
        if (/^Tests:/.test(line)) {
            if (open == null) {
                problem(n, 'a `Tests:` line that follows no requirement')
                continue
            }
            if (open.tests != null) {
                problem(n, `${open.id} has two \`Tests:\` lines`)
                continue
            }
            // The line may wrap: it runs to the next blank line.
            let value = line.slice('Tests:'.length)
            while (i + 1 < lines.length && lines[i + 1].trim() !== '') value += ` ${lines[++i].trim()}`
            value = value.trim()
            open.tests = []
            if (value === 'none') continue
            for (const part of value.split(/;\s+(?=`)/)) {
                const m = TEST_CITATION.exec(part.trim())
                if (m == null) {
                    problem(n, `${open.id}: not a test citation (\`file\` › "title"): ${part.trim()}`)
                    continue
                }
                const [, path, title] = m
                const found = [...testDirs, ''].map((d) => join(ROOT, d, path)).find((p) => existsSync(p))
                if (found == null) {
                    problem(n, `${open.id}: test file \`${path}\` does not exist`)
                    continue
                }
                if (title != null && !readFileSync(found, 'utf8').includes(title)) {
                    problem(n, `${open.id}: \`${path}\` has no test titled "${title}"`)
                    continue
                }
                open.tests.push({path: relative(ROOT, found), title})
            }
            if (open.tests.length === 0 && value !== 'none') open.tests = [] // reported above
        }
    }
    close(lines.length)

    return {file, meta, requirements, citations, problems}
}

/** Check the named specifications (all of them by default); returns the problems and a summary. */
export function checkSpecs(files) {
    const all = readdirSync(SPECS_DIR)
        .filter((f) => f.endsWith('.md') && f !== 'README.md')
        .map((f) => join(SPECS_DIR, f))
    const specs = all.map(parseSpec)
    const selected = files.length === 0 ? specs : specs.filter((s) => files.some((f) => resolve(f) === s.file))
    const problems = []
    for (const f of files) {
        if (!specs.some((s) => resolve(f) === s.file))
            problems.push({file: f, line: 1, message: 'not a specification in specs/'})
    }

    // Identifiers and prefixes are unique across every specification, also when only some are checked.
    const defined = new Map()
    const prefixes = new Map()
    for (const s of specs) {
        for (const r of s.requirements) if (!defined.has(r.id)) defined.set(r.id, s.file)
        if (!s.meta.id) continue
        const other = prefixes.get(s.meta.id)
        if (other != null && selected.includes(s)) {
            problems.push({
                file: s.file,
                line: 1,
                message: `prefix \`${s.meta.id}\` is also used by ${relative(ROOT, other)}`,
            })
        }
        prefixes.set(s.meta.id, s.file)
    }

    const readme = existsSync(join(SPECS_DIR, 'README.md')) ? readFileSync(join(SPECS_DIR, 'README.md'), 'utf8') : ''
    for (const s of selected) {
        problems.push(...s.problems)
        for (const c of s.citations) {
            if (!defined.has(c.id))
                problems.push({file: s.file, line: c.line, message: `cites ${c.id}, which no specification defines`})
        }
        const name = relative(SPECS_DIR, s.file)
        if (!readme.includes(`(${name})`))
            problems.push({file: s.file, line: 1, message: 'not listed in specs/README.md'})
    }
    return {specs: selected, problems}
}

function main() {
    const {specs, problems} = checkSpecs(process.argv.slice(2))
    for (const s of specs) {
        const live = s.requirements.filter((r) => !r.withdrawn)
        const untested = live.filter((r) => (r.tests ?? []).length === 0)
        console.log(
            `${relative(ROOT, s.file)}: ${live.length} requirements, ${live.length - untested.length} with tests, ` +
                `${untested.length} without`,
        )
        if (process.env.SPEC_CHECK_VERBOSE && untested.length > 0) {
            console.log(`  without tests: ${untested.map((r) => r.id).join(', ')}`)
        }
    }
    for (const p of problems) console.error(`${relative(ROOT, p.file)}:${p.line}: ${p.message}`)
    if (problems.length > 0) {
        console.error(`${problems.length} problem(s)`)
        process.exit(1)
    }
}

if (process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
