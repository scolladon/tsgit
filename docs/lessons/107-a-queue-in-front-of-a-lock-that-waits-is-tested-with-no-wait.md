---
subjects:
  - src/application/primitives/internal/**
phases: [planning, implementation, validation]
kind: trap
trigger: calls of one process queue in front of a lock whose holder is waited for
evidence:
  - src/application/primitives/internal/config-lock.ts
  - test/unit/application/primitives/internal/config-lock.test.ts
source: { run: config-lock, phase: validation, date: 2026-12-31 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 107 — A queue in front of a lock that waits is tested with no wait

## Context

Config calls of one repository take turns before they take the lock. Two tests made two calls at
once and checked that both keys stood. A mutant that never kept the queue survived both: the second
call met the lock of the first, waited, and wrote. The queue could have been deleted unseen, and a
large batch of calls would then have been refused.

## Lesson

Two mechanisms that both keep the result right hide each other. A test of one runs with the other
turned off.

## How to apply

Test the queue with a lock timeout of 0, so that a call that meets the lock is refused.
Test the wait with a lock another process holds, which no queue can order.

## Evidence

`src/application/primitives/internal/config-lock.ts`, `turnsOf`.
`test/unit/application/primitives/internal/config-lock.test.ts`, describe "editConfigFile turns".
