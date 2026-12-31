---
subjects:
  - src/application/commands/**
  - src/application/primitives/**
phases: [implementation, validation]
kind: gotcha
trigger: code asks whether a list holds one kind of item, or matches one key among several, and each test row uses a list of a single kind
evidence:
  - test/unit/application/commands/rebase.test.ts
  - test/unit/application/primitives/config-read.test.ts
source: { run: pick-message-bytes, phase: validation, date: 2026-12-29 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 103 — A test over a list holds one list that mixes its kinds

## Context

A skipped member leaves a group that git cleans one way when a `squash` stays in it and another way
when only fixups do. The rows had a group of one squash and a group of one fixup, 58 rows against
git among them. `every` in place of `some` passed them all. In the config reader, the rows held
only the key under test, so dropping the check on the key's name passed too.

## Lesson

On a list of one kind, `some` and `every` give the same answer, and so does no check at all.

## How to apply

For a `some`, an `every` or a filter, add a row whose list holds a match and a non-match.
For a key among others, add a row where a neighbour key carries a value the key would accept.
Put the mixed row in the interop matrix too, when git takes the same decision.

## Evidence

`test/unit/application/commands/rebase.test.ts`: "When a squash and a fixup stay in the group".
`test/unit/application/primitives/config-read.test.ts`: "nothing for a mode under another key".
