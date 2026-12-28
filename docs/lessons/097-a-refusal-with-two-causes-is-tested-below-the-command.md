---
subjects:
  - test/unit/**
phases: [implementation, validation]
kind: trap
trigger: a kill test asserts that a command refuses, on a fixture that gives the command a second reason to refuse
evidence:
  - test/unit/application/commands/raw-gitlink-walk.test.ts
  - src/application/commands/status.ts
source: { run: loose-raw-ref-paths, phase: validation, date: 2026-12-27 }
status: active
supersedes: []
last-verified: 2026-12-28
---
# 097 — A refusal with two causes is tested below the command

## Context

A mutant made the status that runs before a removal skip a directory really named with U+FFFD, beside
a tracked submodule whose raw path decodes to the same text. The test written to kill it ran
`worktree.remove` on that fixture and asserted the refusal and the kept file. It passed with the
mutant applied: a submodule at a raw path is always reported deleted, so the checkout was dirty
whatever the directory held.

## Lesson

A refusal answers for all its causes at once. When the fixture carries a second one, the row is green
with the behaviour and without it.

## How to apply

Apply the mutant by hand and see the row fail before keeping it.
When it passes, look for the other cause in the fixture: remove it, or assert on the function that computes the cause.
Assert the item that carries the cause (the path listed), not only the refusal code.

## Evidence

`test/unit/application/commands/raw-gitlink-walk.test.ts`, "Then what the directory holds is listed as
untracked", which calls `statusForDirtyCheck` with `BEFORE_REMOVAL` and names the path; the row below it,
"Then what the directory holds counts as untracked content", is the one that passes with the mutant.
