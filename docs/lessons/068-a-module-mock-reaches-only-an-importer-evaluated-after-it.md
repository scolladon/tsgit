---
subjects:
  - test/unit/**
phases: [implementation, validation]
kind: gotcha
trigger: a suite with a module-level vi.mock passes alone but fails when files share a module registry (--no-isolate, Stryker)
evidence:
  - test/unit/application/commands/internal/rebase-state.test.ts
  - test/unit/application/commands/internal/merge-state.test.ts
source: { run: interactive-rebase-empty-pick-stop, phase: validation, date: 2026-11-30 }
status: active
supersedes: []
last-verified: 2026-12-03
---
# 068 — A module mock reaches only an importer evaluated after it

## Context

`rebase-state.test.ts` mocks `ref-target.js` so the state writers accept ids no object store
holds. Run isolated, the suite passed. Under `--no-isolate`, the unmutated baseline failed its 64
rows in two of three runs with `OBJECT_NOT_FOUND`, depending on which suites shared the worker.
When another suite loaded `rebase-state.js` first, the shared registry already held it bound to the
real `ref-target.js`, and the later `vi.mock` never reached it. Stryker's dry run shares the
registry the same way. Calling `vi.resetModules()` and importing only `rebase-state.js` fresh did
not fix it: the fresh graph no longer recognised the statically imported memory context
(`FILE_NOT_FOUND: config`).

## Lesson

A module-level `vi.mock` applies to modules evaluated after it is registered. Under a shared
registry, a module another suite already imported keeps its real dependency, so the mock
silently misses it.

## How to apply

Run the unmutated baseline with `--no-isolate` as well as isolated, and repeat a red run before reading it.
In a suite that mocks a module, call `vi.resetModules()` after the `vi.mock`.
Then import, with `await import`, every runtime module the suite uses, so they all come from one fresh graph.
Keep type-only imports static.

## Evidence

`test/unit/application/commands/internal/rebase-state.test.ts` — the `vi.mock` of `ref-target.js`
followed by `vi.resetModules()` and the dynamic imports of `memory-adapter.js`,
`domain/rebase/index.js` and `rebase-state.js`.

`test/unit/application/commands/internal/merge-state.test.ts` — the same `ref-target.js` mock; its
`--no-isolate` baseline went red 2 runs in 5 (`OBJECT_NOT_FOUND` from `writeOrigHead`) until it took
the same fresh dynamic imports.
