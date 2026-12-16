---
subjects:
  - src/domain/merge/**
  - src/application/primitives/**
phases: [design, implementation, review]
kind: pitfall
trigger: code picks a new path that must not collide with anything tracked
evidence:
  - src/domain/merge/three-way-tree.ts
  - test/integration/merge-file-directory-rename-interop.test.ts
source: { run: rename-against-type-change, phase: review, date: 2026-12-15 }
status: active
supersedes: []
last-verified: 2026-12-16
---
# 086 — A free name is checked against directories

## Context

A conflicting file moved to `<path>~<label>` after a check against tracked files only. A branch
that tracked a directory of that name got the file written over it: ignored files inside were
destroyed and `AUTO_MERGE` held two entries of one name.

## Lesson

A flat list of paths does not name its directories. git's path map does, so "not in the list" is
weaker than git's check.

## How to apply

Check a generated name against every file and every directory above one, in all the input trees.
Pin one row where the name is a tracked directory, and one with an ignored file inside it.
Build the set only when a name is asked for: most merges never need it.

## Evidence

`test/integration/merge-file-directory-rename-interop.test.ts`, the rows "the moved-aside names
tracked as directories", and `reservedNames` in `src/domain/merge/three-way-tree.ts`.
