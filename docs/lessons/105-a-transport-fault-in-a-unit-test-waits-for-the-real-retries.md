---
subjects:
  - test/unit/application/commands/**
phases: [implementation, validation]
kind: gotcha
trigger: a unit test makes the transport throw, or runs many scenes against a peer that fails
evidence:
  - test/unit/application/commands/submodule-module-directory.properties.test.ts
  - test/unit/application/commands/clone.test.ts
source: { run: control-character-paths, phase: validation, date: 2026-12-30 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 105 — A transport fault in a unit test waits for the real retries

## Context

The network commands retry a fault with real delays, about 0.7 s in all. Eight tests throw one, and
a property runs 500 scenes against a peer that answers or not. The mutation run went at 40 s per
mutant: a mutant that breaks the clone turns each scene into a fault, and each fault waits.

## Lesson

A thrown transport error costs the retries of the shipped default, in the test and in every mutant
its code covers. An answer the transport does not retry costs nothing.

## How to apply

Let the peer answer 404 when the test only needs a failure; throw only where the error itself is asserted.
When a mutation run is slow, list the slowest tests first: `vitest run --reporter=json`.
In the narrow mutation config, a setup file may cut timers of 100 ms to 5 s to zero.

## Evidence

`test/unit/application/commands/submodule-module-directory.properties.test.ts`, `isAnswered`: the 404.
`test/unit/application/commands/clone.test.ts`: "a remote that fails", the rows that need the error.
