---
subjects:
  - src/domain/regex/**
  - src/domain/diff/builtin-headings.ts
phases: [design, implementation, review]
kind: gotcha
trigger: a matcher or parser written here runs shipped patterns over lines a repository chooses
evidence:
  - src/domain/regex/extended-regex.ts
  - test/unit/domain/regex/extended-regex.test.ts
  - src/domain/diff/builtin-headings.ts
source: { run: rebase-patch-file, phase: review, date: 2026-12-23 }
status: active
supersedes: []
last-verified: 2026-12-24
---
# 092 — A matcher is timed on long lines against every pattern it ships

## Context

The extended regex engine gave git's answers on every row, and its suites were green. Review then
ran a rebase over 1000 lines of 2 kB in a `diff=csharp` file: 56 s, against 0.2 s for git. The
`perl` and `bibtex` rules had the same fault. Every subject in the suites was short.

## Lesson

Rows that compare answers say nothing about cost. A backtracking matcher can be right on every
short line and still hang on a long one, and a repository picks both the line and the driver.

## How to apply

For each pattern shipped, count the engine's steps on lines of 1,000 to 16,000 characters built
from that pattern's own repeated parts. The count must grow linearly.
Put a budget on the steps, and pin it with rows that only fit inside the budget when a position
already tried is not tried again.

## Evidence

`src/domain/regex/extended-regex.ts`: the step budget and the record of the pairs already tried.
`test/unit/domain/regex/extended-regex.test.ts`: the rows titled 'settled inside the step budget'.
