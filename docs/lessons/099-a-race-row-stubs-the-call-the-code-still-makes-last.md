---
subjects:
  - src/application/primitives/read-index.ts
  - test/unit/application/commands/**
phases: [implementation, review]
kind: trap
trigger: a fix merges two calls on a file into one, and a test elsewhere simulates a race between those two calls
evidence:
  - src/application/primitives/read-index.ts
  - test/unit/application/commands/add-index-fixtures.ts
source: { run: add-unreadable-index-refusal, phase: review, date: 2026-12-28 }
status: active
supersedes: []
last-verified: 2026-12-28
---
# 099 — A race row stubs the call the code still makes last

## Context

`readRawIndex` looked at the index file twice, with `exists` then `stat`, and three rows of `add`,
`rm` and `mv` made the `stat` fail to show an index that goes away in between. A fix replaced the
two calls by one `stat`. The reader then answered the stubbed failure itself, as an absent index, so
the arm each command keeps for that race never ran. The three rows stayed green: an absent index and
an index that went away give the same result.

## Lesson

A race row depends on the order of the calls inside the code it drives. When a fix removes one of
them, the row can pass through another arm, and no gate says so.

## How to apply

When a fix changes which file-system calls a primitive makes, search the tests for stubs of the calls it dropped or moved.
For each one, remove the arm the row names and confirm that the row goes red.
Make the file go away at the last call before the arm, with a real deletion, not with a thrown error.

## Evidence

`src/application/primitives/read-index.ts`: `statIndexIfPresent`, the one look at the file.
`test/unit/application/commands/add-index-fixtures.ts`: `withIndexGoneAtRead`, which deletes the
index at the read that comes after that look.
