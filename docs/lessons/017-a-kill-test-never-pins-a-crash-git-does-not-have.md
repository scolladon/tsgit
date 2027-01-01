---
subjects:
  - src/application/**
  - src/domain/**
  - .claude/workflow/mutation.md
  - src/application/primitives/apply-changeset.ts
  - test/integration/merge-abort-interop.test.ts
phases: [validation]
kind: gotcha
trigger: a mutation kill test's expectation is a crash or a refusal
evidence:
  - src/application/primitives/apply-changeset.ts
  - test/integration/merge-abort-interop.test.ts
  - test/integration/sequencer-reset-interop.test.ts
  - src/application/commands/cherry-pick.ts
  - test/integration/diff-config-lazy-read-interop.test.ts
  - test/integration/submodule-gitfile-interop.test.ts
source: { run: forced-checkout-displace-occupant, phase: validation, date: 2026-10-25 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 017 — A kill test never pins a crash git does not have

## Context

A triager killed a displacement mutant with a unit row: an unmerged `d/x` under
`unmergedPaths: 'reset'`, a regular file at `d`. The row asserted `NOT_A_DIRECTORY` and that
the file survived, which is today's tsgit behaviour. Pinned at the command level, git 2.55
`merge --abort` replaces the untracked file with the directory and restores `d/x`. The same
holds for cherry-pick and revert aborts, ignored files and symlinks alike. The kill test had
locked the divergence in.

## Lesson

A mutant kill proves only that a test distinguishes two behaviours, not that the kept one is
right. A crash or refusal chosen as the expectation is a claim about git and needs git's
answer.

## How to apply

Before committing a kill test whose expectation is an error, a refusal or a kept occupant,
reproduce the shape through the public command against git 2.55. Only pin it when git does the
same. When git differs, the mutant exposed a defect: fix the code and pin git's outcome in an
interop row.

## Evidence

`src/application/primitives/apply-changeset.ts` — `displaceFile`, which now removes the leading file unconditionally.
`test/integration/merge-abort-interop.test.ts` and `test/integration/sequencer-reset-interop.test.ts` — the nested-occupant rows.
`src/application/commands/cherry-pick.ts` — `cherryPickContinue` runs the `status` class check only while a stop is pending (`resume.source`); revert and rebase `continue` match. A survivor that dropped rebase's unconditional check looked like a missing refusal row; git 2.56.1 `continue` over a resolution committed by hand exits 0 with a malformed `status.renames`.
`test/integration/diff-config-lazy-read-interop.test.ts` — the three "status.renames over a resolution committed by hand" sequencer rows.

Refreshed 2027-01-01: `test/integration/submodule-gitfile-interop.test.ts`, "a .git link the host
follows". A kill test pinned a broken checkout for a `.git` link whose place cannot be resolved.
git 2.56.1 answers `status` and `add` there, exit 0. The row was red with `NOT_A_REPOSITORY`
until the arm went back to no checkout. The lesson was not shown to that triage: its subjects
named one primitive. They now cover the application and domain source.
