---
subjects:
  - tooling/test/unit
  - tooling/test-pyramid/detect-sut-binds-result.ts
phases: [implementation]
kind: gotcha
trigger: a new unit test exercises a factory, a function that returns the object the rows then drive
evidence:
  - tooling/test/unit/bench-dsl.test.ts
  - tooling/test-pyramid/detect-sut-binds-result.ts
source: { run: bench-harness-hygiene, phase: implementation, date: 2026-12-07 }
status: active
supersedes: []
last-verified: 2026-12-07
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
