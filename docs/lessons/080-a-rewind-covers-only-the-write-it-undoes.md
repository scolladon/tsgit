---
subjects:
  - src/application/commands/merge.ts
  - src/application/commands/internal/merge-worktree-write.ts
  - src/application/commands/internal/octopus-worktree.ts
phases: [design, implementation, review]
kind: gotcha
trigger: a catch turns a failed write into a rollback of the work tree or the index
evidence:
  - src/application/commands/merge.ts
  - test/integration/merge-interop.test.ts
source: { run: merge-mode-only-side, phase: review, date: 2026-12-08 }
status: active
supersedes: []
last-verified: 2026-12-08
---
# 080 — A rewind covers only the write it undoes

## Context

A failed work-tree write in a conflicting merge became a rewind. The `try` also held the state files
and the index commit. An empty message failed after `MERGE_HEAD` was written: tree and index went
back to HEAD, `MERGE_HEAD` stayed, and the next commit recorded a merge that dropped the other side.

## Lesson

A rollback that does not undo everything inside its `try` builds a state no tool ever writes.

## How to apply

Keep inside the `try` only what the rollback undoes; commit the index, then write the state files,
outside it.
For each file written in the region, make that write fail (a directory at its path) and compare
index, work tree and every state file with git.

## Evidence

`test/integration/merge-interop.test.ts` — "merge interop — the state a conflict stop leaves".
