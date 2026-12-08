---
subjects:
  - src/application/primitives/find-would-overwrite.ts
  - src/application/primitives/internal/left-alone.ts
  - src/application/primitives/apply-merge-to-worktree.ts
  - src/application/commands/internal/merge-worktree-write.ts
phases: [design, implementation, review]
kind: gotcha
trigger: a change takes paths out of the local-change check because the writer no longer touches them
evidence:
  - src/application/primitives/internal/left-alone.ts
  - test/integration/distinct-types-with-base-interop.test.ts
  - test/integration/gitlink-removal-occupant-interop.test.ts
source: { run: merge-mode-only-side, phase: implementation, date: 2026-12-08 }
status: active
supersedes: []
last-verified: 2026-12-08
---
# 079 — A path a judge stops checking is exempt in every writer

## Context

A conflicted path whose merge result equals our entry stopped being judged for local changes, since
the conflict writer no longer wrote it. A second step, `removeDisplacedFile`, still cleared the path
of every conflict. A path neither tree held counted as kept, so an untracked file there was neither
judged nor spared: it was deleted. Each part's gate was green.

## Lesson

The check and the writers are one contract: the check is the only thing that protects a file from
every step that deletes or overwrites. Taking a path out of it is safe only when all those steps
skip it.

## How to apply

List every step that writes or deletes after the check (writers, displaced files, retired sparse
files, pruned directories) and give each the same exempt set.
Include the empty case: a path both trees lack is equal too.
Probe git with an untracked file, an edit and a directory at each exempt path, through both writers.

## Evidence

`test/integration/distinct-types-with-base-interop.test.ts` — the untracked file at a path both
trees lack. `test/integration/gitlink-removal-occupant-interop.test.ts` — a file standing at a
deleted submodule, never judged and still deleted.
