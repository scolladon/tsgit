---
subjects:
  - src/application/primitives/**
  - src/domain/merge/**
phases: [implementation, review]
kind: pitfall
trigger: a step rebuilds an options or result object from some of its fields, and a change makes more callers reach that step
evidence:
  - src/application/primitives/merge-colliding-rename-sources.ts
  - test/integration/merge-rename-taken-path-interop.test.ts
source: { run: rename-against-type-change, phase: review, date: 2026-12-15 }
status: active
supersedes: []
last-verified: 2026-12-16
---
# 085 — A rebuilt options object starts from a spread

## Context

`mergeCollidingRenameSources` returned `{ ours, theirs }` and dropped the optional
`directoryRenames`. The type allowed it. Only a rename/add reached that line, so the loss sat
in the divergence ledger. A new arm then sent every taken split there, and directory renames
went off for merges that had matched git.

## Lesson

Dropping an optional field type-checks. The defect stays small until a new caller widens the path.

## How to apply

Rebuild with `{ ...input, changed }`, never from the fields the author remembers.
When a change routes more inputs through an existing return, read that return for fields it leaves out.
Search `docs/known-divergences.md` for the function's name: a row there may be the same loss at a smaller scale.

## Evidence

`test/integration/merge-rename-taken-path-interop.test.ts`, the rows with a taken split beside a
renamed directory, fail when the spread is removed.
