---
subjects:
  - src/application/primitives/**
phases: [design, implementation, review]
kind: gotcha
trigger: a write in place becomes a new file renamed over the old one, and the old mode is kept
evidence:
  - src/application/primitives/atomic-write.ts
  - test/unit/application/primitives/atomic-write.test.ts
source: { run: config-lock, phase: review, date: 2026-12-31 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 106 — A file that replaces another takes its mode while it is empty

## Context

A config write became a lock file renamed over the config. The first version wrote the text, then
set the old mode. A config of mode 600 can hold a token, and between the two calls the lock held it
at 644. The end state equalled git's, so every mode test passed. The review found it by reading the
order of the calls.

## Lesson

A new file starts with the default mode. Its content is open to every reader that mode allows until
the mode is set.

## How to apply

Create the file empty, set the mode, then write the content.
When the old mode denies the owner to write, add the owner write bit first and take it off after the write.
Test the order of the calls, not only the final mode.

## Evidence

`src/application/primitives/atomic-write.ts`, `fillLock`.
`test/unit/application/primitives/atomic-write.test.ts`, describe "withLockFile commit mode".
