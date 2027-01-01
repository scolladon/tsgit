---
subjects:
  - tooling/test/unit
  - tooling/test-pyramid/detect-sut-binds-result.ts
  - test/**
phases: [implementation]
kind: gotcha
trigger: a new unit test exercises a factory, a function that returns the object the rows then drive
evidence:
  - tooling/test/unit/bench-dsl.test.ts
  - tooling/test-pyramid/detect-sut-binds-result.ts
  - test/unit/domain/objects/commit-text.test.ts
  - test/integration/commit-text-stops-interop.test.ts
  - test/unit/application/commands/internal/submodule-move.test.ts
source: { run: bench-harness-hygiene, phase: implementation, date: 2026-12-07 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 078 — The part gate skips the test-pyramid audit

## Context

Six rows bound `sut` to `prepared(…)`, the object the factory returns. The part gate (vitest,
types, biome, spelling) passed. `check:test-pyramid`, which only the full `validate` runs, refused
them four commits later.

## Lesson

`sut` names the function under test, never the result of calling it, and nothing in the part gate
says so.

## How to apply

For a factory, write `const sut = factory;`, then call it: `const thing = sut(…)`.
Run `npm run check:test-pyramid` (about 15 s) with the part gate when a part adds or edits tests.

## Evidence

`tooling/test/unit/bench-dsl.test.ts` — describe "prepared".
`tooling/test-pyramid/detect-sut-binds-result.ts` — the detector behind the refusal.

Refreshed 2026-12-25: `test/unit/domain/objects/commit-text.test.ts` and
`test/integration/commit-text-stops-interop.test.ts` — eleven parts passed the part gate, then
`check:test-pyramid` listed 19 findings in their suites (9 of this kind, 5 titles, 4 thin
assertions, 1 name). The lesson was not shown to those parts: its subjects named the tooling
tests only. They now cover every test file.

Refreshed 2027-01-01: `test/unit/application/commands/internal/submodule-move.test.ts` — eleven
tests bound `sut` to the object `createSubmoduleMover` returns. Every part passed the targeted
gate, which does not run the audit; the full gate went red after the last part.
