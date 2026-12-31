---
subjects:
  - test/integration/*-interop.test.ts
phases: [planning, implementation, review]
kind: trap
trigger: a test helper reads git's output, and an empty output stands for a valid answer such as "no rule" or "no match"
evidence:
  - test/integration/crlf-ignore-file-interop.test.ts
source: { run: ignore-files-crlf, phase: review, date: 2026-12-29 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 101 — An oracle row that expects nothing proves the oracle answered

## Context

A matrix asked `git check-ignore` which rule matches a path. The helper dropped the exit code and
read an empty output as "no rule". With a bad flag in the git call, git printed nothing, and 40 of
172 rows stayed green: every row that expected no rule passed without git.

## Lesson

A failed git and a git that says "nothing" look the same on standard output.
A row whose expected answer is empty tests nothing until the helper can tell them apart.

## How to apply

Ask git in the form that always prints: `check-ignore -v -n -z` names the path it was asked.
Throw when the exit code is above the one that means "no match", or when the path is not echoed.
Break the git call once, with an unknown flag, and count the rows that stay green: the target is
the rows that never call git, and no other.

## Evidence

`test/integration/crlf-ignore-file-interop.test.ts`: `gitRule`.
