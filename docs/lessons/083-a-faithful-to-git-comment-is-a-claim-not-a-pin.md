---
subjects:
  - src/domain/**
  - src/application/**
phases: [review, design]
kind: trap
trigger: code states it copies git, but no interop row compares it with git on hostile input
evidence:
  - test/integration/merge-driver-interop.test.ts
  - src/domain/attributes/driver-command.ts
source: { run: virtual-merge-base, phase: review, date: 2026-12-09 }
status: active
supersedes: []
last-verified: 2026-12-09
---
# 083 — A "faithful to git" comment is a claim, not a pin

## Context

The merge-driver command builder carried the comment "substitution is raw (no shell quoting —
faithful to git)". git single-quotes `%P %S %X %Y`. The only interop row used `echo`, and `echo`
prints split arguments and a joined argument alike. A path named `a b;touch PWNED` ran its
command under tsgit. The gap only surfaced once inner-merge labels with spaces reached the driver.

## Lesson

A comment that claims git's behaviour carries no evidence. Treat it as an unverified claim.

## How to apply

When a change routes new values through code that claims faithfulness, look for the row that
proves the claim. If none exists, add a row on hostile input that records exact arguments
(argv, bytes), not output a lenient consumer normalises.
Delete or correct the comment once the row decides.

## Evidence

`test/integration/merge-driver-interop.test.ts`, the "driver recording its arguments and a
path holding a space and a semicolon" row: red on the raw substitution, green with git's quoting.
