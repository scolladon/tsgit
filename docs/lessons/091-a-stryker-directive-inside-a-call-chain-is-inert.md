---
subjects:
  - src/**
phases: [implementation, refactoring, validation]
kind: gotcha
trigger: a Stryker disable comment sits between two links of a method chain
evidence:
  - src/application/primitives/patch-id.ts
source: { run: conflict-label-abbreviation, phase: validation, date: 2026-12-23 }
status: active
supersedes: []
last-verified: 2026-12-23
---
# 091 — A Stryker directive inside a call chain is inert

## Context

`binaryKeyOf` carried `// Stryker disable next-line StringLiteral` above the `.join('')` that ended
its chain. The mutant on that line was still generated and reported as a survivor.

## Lesson

The directive takes effect when the comment stands before a statement or a list element. Between
two links of a chain it did nothing, and nothing warned about it.

## How to apply

Name the chain's result, then put the directive above the statement that holds the mutant.
A survivor on a line that already has a directive means the directive is misplaced: move it.

## Evidence

`src/application/primitives/patch-id.ts`, `binaryKeyOf`: the directive now stands above the `return`.
