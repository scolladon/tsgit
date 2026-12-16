---
subjects:
  - test/unit/**
phases: [implementation, validation]
kind: pitfall
trigger: the coverage gate turns red on a file the change does not touch, or passes on one run and fails on the next
evidence:
  - test/unit/domain/merge/directory-renames.test.ts
source: { run: rename-against-type-change, phase: implementation, date: 2026-12-15 }
status: active
supersedes: []
last-verified: 2026-12-16
---
# 087 — A branch only random inputs cover makes the gate flaky

## Context

`validate` failed at 99.98% branches on `directory-renames.ts`, untouched by the branch, after
passing twice. Only a property test reached that branch, and its inputs change on each run.

## Lesson

A property test proves a rule. It does not hold coverage, because nothing fixes what it generates.

## How to apply

Re-run coverage for the one file with its `*.properties.test.ts` excluded: a branch that goes
uncovered there is the flake.
Add one example test for that branch instead of re-running the gate.
When a part adds source, read its coverage from the example tests alone.

## Evidence

`test/unit/domain/merge/directory-renames.test.ts`, "ours renamed one file into a directory theirs
renamed, and another elsewhere": without it, branch coverage is 98.97% with the property test excluded.
