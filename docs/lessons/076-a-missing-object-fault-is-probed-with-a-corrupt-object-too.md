---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/commit-ish.ts
phases: [design, review, validation]
kind: trap
trigger: code turns an object-read error into a git verdict (a fault, a refusal, a skip) by matching a list of "missing object" error codes
evidence:
  - src/application/commands/rebase.ts
  - test/unit/application/commands/rebase-todo-parse.test.ts
  - test/integration/rebase-todo-out-of-range-interop.test.ts
source: { run: rebase-todo-out-of-range-commit, phase: validation, date: 2026-12-06 }
status: active
supersedes: []
last-verified: 2026-12-06
---
# 076 — A missing-object fault is probed with a corrupt object too

## Context

The todo parser reported a line naming an absent object as a `missing-object` fault by matching
`OBJECT_NOT_FOUND` and `INVALID_OBJECT_ID`, and rethrew anything else. Every row used a missing
object. A Stryker survivor (`if (isObjectReadFault(error))` forced to `true`) showed that no test told the
two arms apart. Probing git with a loose object whose bytes do not inflate: git prints the inflate
error, then `invalid line 2`, the same faulty-line verdict as a missing object. tsgit died with
`DECOMPRESS_FAILED` and left the die-class state instead.

## Lesson

To git, an object it cannot read is the same as one that is absent. A code allow-list only covers
the failures someone thought of, and a corrupt object is the one that gets left out.

## How to apply

When a read error maps to a git verdict, probe git with a missing object AND a corrupt one (garbage loose bytes).
Match git: usually every read failure of the named object takes the same verdict; rethrow only non-git errors.
Pin both shapes in unit and interop, plus one row where a non-git error propagates unchanged.
Treat a survivor on such a classifier as a prompt for the corrupt-object probe, not as an equivalent.

## Evidence

`src/application/commands/rebase.ts` — `todoLineCommit` classifies any `TsgitError` from the peel as `missing-object`.
`test/unit/application/commands/rebase-todo-parse.test.ts` — describe "rebaseRun with a todo naming an unreadable object".
`test/integration/rebase-todo-out-of-range-interop.test.ts` — "a loose object whose bytes do not inflate".
