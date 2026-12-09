---
subjects:
  - test/unit/**
phases: [review, implementation]
kind: technique
trigger: a fix replaces or deletes an obsolete test row in a long suite
evidence:
  - test/unit/application/commands/merge.test.ts
  - test/unit/application/commands/internal/rebase-merges-steps.test.ts
source: { run: merge-mode-only-side, phase: review, date: 2026-12-08 }
status: active
supersedes: []
last-verified: 2026-12-09
---
# 081 — A fix's test diff is read for the rows it removes

## Context

A fix deleted one obsolete row of `merge.test.ts`. The same hunk took 125 lines with it, among them
the two rows that refuse a merge when the branch moved meanwhile. Every gate stayed green: a deleted
test fails nothing, and the lines stayed covered. The next review round found it by mutating the
source.

## Lesson

No gate counts the tests a commit removes.

## How to apply

After a commit that deletes test lines, compare the titles before and after
(`git show <before>:<file>` against the file) and account for each title gone.

## Evidence

`test/unit/application/commands/merge.test.ts` — describe "merge — updateRef CAS guard".

`test/unit/application/commands/internal/rebase-merges-steps.test.ts` — a fix replaced a
`describe.each` over two configs with single rows; the dropped patience row was the only one that
reached the `diffAlgorithm` arm, which then went uncovered until a later review round restored it.
