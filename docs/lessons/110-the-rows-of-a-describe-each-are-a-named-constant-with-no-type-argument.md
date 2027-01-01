---
subjects:
  - test/**
  - tooling/test-pyramid/scan-describe-blocks.ts
phases: [implementation, review]
kind: gotcha
trigger: a test file opens a block with describe.each and gives it a type argument
evidence:
  - tooling/test-pyramid/scan-describe-blocks.ts:18
  - test/unit/application/commands/internal/submodule-move-containment.properties.test.ts
source: { run: mv-submodule-move, phase: review, date: 2026-12-31 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 110 — The rows of a describe.each are a named constant with no type argument

## Context

A property suite opened its Given block with `describe.each<{ … }>([ … ])('Given …', …)`. The
targeted gate passed. The full gate then went red on `check:test-pyramid`: a When with no Given
above it. The title was there. The audit reads `describe`, its modifiers, then `(`. The `<` of the
type argument ends the match, so the block is dropped and its children lose their Given.

## Lesson

The audit reads test source as text. A block it cannot read is dropped without a message, and the
finding names the children.

## How to apply

Declare the rows as a typed constant above the block: `const ROWS: ReadonlyArray<Row> = [ … ]`.
Open the block with `describe.each(ROWS)('Given …', …)`, with no type argument.
When the audit reports a missing Given under a title that is there, look at how the parent block opens.

## Evidence

`tooling/test-pyramid/scan-describe-blocks.ts:18`, `OPENER_RE`: `scanDescribeBlocks` returns one
block for `describe.each(ROWS)(…)` and none for the same block with a type argument.
`test/unit/application/commands/internal/submodule-move-containment.properties.test.ts`,
`LINKED_INTO_THE_REPOSITORY`: the rows as a constant.
