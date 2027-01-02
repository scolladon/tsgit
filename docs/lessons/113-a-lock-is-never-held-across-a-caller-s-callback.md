---
subjects:
  - src/adapters/**
  - src/application/primitives/internal/*lock*.ts
phases: [design, implementation, review]
kind: trap
trigger: a member that takes a lock runs a function or an iterable its caller gave it while it holds the lock
evidence:
  - src/adapters/browser/browser-file-system.ts:109
  - test/unit/adapters/browser/browser-file-system.test.ts:2741
source: { run: browser-exclusive-create, phase: review, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 113 — A lock is never held across a caller's callback

## Context

A stream write took the lock of its file name, then pulled its source. The source was the
caller's: it read another file with the same leaf name through the same adapter. That read
asked the lock the write held, and the call waited for ever, in three engines. No path of the
library did it; a consumer copying `in/a` to `out/a` would have.

## Lesson

Code the caller wrote can call back into the member that runs it. A lock held around it is a
lock the caller can ask for again, and a wait on oneself has no error and no timeout.

## How to apply

Hold a lock only around calls the member itself makes to the platform.
For a member that consumes a caller's source, lock the commit alone: the close, the rename.
Write the row: the source calls the adapter on the same name, and the call settles.
Assert the order of the lock double's grants, not a timer.
When the span must cover the source, refuse the re-entry with an error; never wait.

## Evidence

`src/adapters/browser/browser-file-system.ts:109`, `writeStream`: the source runs with no lock
held, and the lock covers the close. `test/unit/adapters/browser/browser-file-system.test.ts:2741`,
"Given a source that reads a file of the same name in another directory": red when the lock is
taken before the source runs.
