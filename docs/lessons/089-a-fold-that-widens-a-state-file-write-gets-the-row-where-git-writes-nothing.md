---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/merge-state.ts
phases: [review, implementation]
kind: trap
trigger: a fold makes a state file (`SQUASH_MSG`, `MERGE_MSG`, `sequencer/*`) written at more stops than before
evidence:
  - test/unit/application/commands/rebase.test.ts
  - src/application/commands/rebase.ts
source: { run: merge-conflict-over-ignored-directory, phase: review, date: 2026-12-21 }
status: active
supersedes: []
last-verified: 2026-12-25
---
# 089 — A fold that widens a state-file write gets the row where git writes nothing

## Context

A review fold taught a squash group's conflict stop to draft `SQUASH_MSG`, as git does. Its
rows all stopped on the group's last member. The second review round found the draft also
written when an earlier member conflicts. git writes nothing there, because the group is not
closed yet. Two more edges, a refusing hook and an empty meld, then needed a ruling of their own.

## Lesson

Rows that show the new write happening only prove half of it. The defect sits where git does
not write.

## How to apply

When a fold adds a state-file write, list the stops of the same shape where git leaves the file
alone, such as a non-last member, a refused hook or an empty result.
Probe git on each, and pin a row that asserts the file is absent.

## Evidence

`test/unit/application/commands/rebase.test.ts`, "Then no SQUASH_MSG is written, as the group is
not closed": the absent-file row the second review round added, with the fix in
`src/application/commands/rebase.ts` that drafts only for the group's last member.
