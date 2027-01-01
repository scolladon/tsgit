---
subjects:
  - src/application/commands/**
  - .claude/workflow/mutation.md
phases: [review, validation]
kind: trap
trigger: an equivalent-mutant mark, or a guard removed as redundant, rests on a check made earlier in the same call
evidence:
  - src/application/commands/mv.ts:259
  - test/unit/application/commands/mv.test.ts:1172
  - test/integration/mv-interop.test.ts:2641
source: { run: mv-submodule-move, phase: validation, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 109 — A fact checked while planning is not a proof after the first write

## Context

`mv` plans every source, then renames them in order. A mutant on the test that asks for a parent
directory at the rename was marked equivalent: "planning already found it a directory". The proof
was false. With the links `k -> m` and `l -> k`, a forced move of `k` and `f` into `l/` renames `k`
first, and `l` then leads nowhere. The parent of `l/f` that planning saw is gone when `f` is
renamed, and the mutant answered another error code.

## Lesson

A command that plans and then writes holds two states of the tree. A check made on the first one
proves nothing at a step that runs after a write of the same call.

## How to apply

Before a mutant is marked equivalent on an earlier check, list the writes between that check and the mutated line.
Look for an input where one of them undoes what the check found: a link renamed, a directory moved or emptied.
When one exists, it is the kill test: write it, and probe git with it.
When none can exist, the proof says why.

## Evidence

`src/application/commands/mv.ts:259`, `renameOrThrow`: the mark is gone.
`test/unit/application/commands/mv.test.ts:1172`, "a link that the directory of a later file is
reached through": fails under both mutants of that line.
`test/integration/mv-interop.test.ts:2641`, the same input against git, with and without `-k`.
