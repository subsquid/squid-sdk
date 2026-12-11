# Behavioural specifications

This directory holds behavioural specifications of SDK components: what a component does, as seen
from outside it, in enough detail to review a change against, to write a test from, or to build a
second implementation. A specification says *what* happens and *when*; the reasons are in the code
comments and the pull requests, and a specification links to them rather than repeating them.

| Spec | Prefix | Component | Code |
| --- | --- | --- | --- |
| [Fallback data source](fallback-data-source.md) | `FB` | `FallbackDataSource` and its EVM and Solana builders | `meta/squid-sdk/src/fallback` |

## When a component gets a specification

A component is worth specifying when its behaviour is a contract that people other than its authors
rely on, and when that behaviour cannot be read off its types: state machines, timing, failure
handling, selection rules. Most packages in this repository do not need one.

## Layout of a specification

One Markdown file per component, `specs/<component>.md`, starting with a front matter block:

```
---
id: FB
title: Fallback data source
status: descriptive
code: meta/squid-sdk/src/fallback, meta/squid-sdk/src/evm/fallback
tests: meta/squid-sdk/src/fallback
verified-at: 7540e653
---
```

| Key | Meaning |
| --- | --- |
| `id` | The prefix of every requirement identifier in the file. Unique among the specifications. |
| `title` | The component's name. |
| `status` | `draft` (being written, may be wrong), `descriptive` (records what the code does; where the two differ, the specification is what has to be fixed, unless the difference is a bug), or `normative` (the maintainers have adopted it; where the two differ, the code is what has to be fixed). |
| `code` | The directories the specification covers, relative to the repository root, separated by commas. |
| `tests` | The directory that test citations are resolved against first (see below). |
| `verified-at` | The commit at which the whole text was last checked against the code. |

### Requirements

A requirement is one paragraph that starts with its identifier in bold, followed by a `Tests:` line:

```
**FB-HLT-4.** A `stream` failure makes the source `unhealthy` at once, and restarts its cooldown if
it already was.

Tests: `health.test.ts` › "a stream error flips it unhealthy, and cooldown returns it to unknown"
```

- **Identifiers** are `<id>-<AREA>-<n>`: the specification's prefix, a short upper-case area code,
  and a number. An identifier is never reused: a withdrawn requirement keeps its number and the
  text `Withdrawn.`, with a pointer to what replaced it. Other requirements, code comments, tests
  and pull requests may cite an identifier; in a specification a citation is written `[FB-HLT-4]`.
- **Wording.** A requirement states observable behaviour in the present tense ("the stream resumes
  from the frontier"). It names the policy option or constant that sets a value rather than the
  value, and leaves the values to one table. It does not name private functions, fields or files:
  those can be renamed without a change of behaviour.
- **The `Tests:` line** cites the tests that pin the requirement, separated by `;`. A citation is a
  file in backticks, optionally followed by `›` and a test title in double quotes; the title may be
  a fragment of the title in the file. A requirement that no test pins says `Tests: none`, which
  makes the gap visible (the checker counts them).
- Text outside requirements (introductions, tables of values, diagrams, notes) is explanatory.
  Where it gives values that the code also holds (defaults, metric names), a test of the owning
  package compares the two.

### Notes

A paragraph that starts with `Note:` is not a requirement. Use it for a consequence worth pointing
out, or for a documented limit.

## Keeping a specification true

- **A change of specified behaviour changes the specification in the same pull request**, and moves
  or adds the tests it cites. A pull request that only renames or restructures code leaves the
  specification alone.
- **New behaviour gets a requirement** with a new number at the end of its area.
- **`verified-at` moves** only when someone has read the whole text against the code again.
- **The checker** validates what can be validated mechanically:

  ```bash
  node specs/check.mjs            # every specification
  node specs/check.mjs specs/fallback-data-source.md
  rush spec:check
  ```

  It fails on a malformed or duplicate identifier, a requirement without a `Tests:` line, a cited
  test file or title that does not exist, a citation of an identifier that is not defined, and a
  `code` or `tests` directory that does not exist. It needs no dependencies, and runs in CI before
  the build.
- **Values the specification shares with the code** are compared by a test in the owning package
  (for the fallback: `meta/squid-sdk/src/fallback/spec.test.ts`), which also runs the checker on
  its specification, so `rush test` covers both.

## Writing a new specification

1. Read the code and its tests, and write down what an outside observer can rely on. Check each
   statement against the code, and against a test where there is one; where the behaviour is in
   doubt, write a test that settles it.
2. Start as `status: draft`; move to `descriptive` once every requirement has been checked.
3. Add the file to the table above, and a `spec.test.ts` next to the component's tests if the
   specification has tables of values.
