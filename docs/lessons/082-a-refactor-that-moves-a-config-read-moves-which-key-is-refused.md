---
subjects:
  - src/application/primitives/**
  - src/application/commands/**
phases: [refactoring, review]
kind: technique
trigger: a refactor merges, moves or reorders the config reads of a path git validates at start-up
evidence:
  - test/integration/cherry-pick-interop.test.ts
  - src/application/primitives/internal/merge-rename-config.ts
source: { run: virtual-merge-base, phase: refactoring, date: 2026-12-09 }
status: active
supersedes: []
last-verified: 2026-12-09
---
# 082 — A refactor that moves a config read moves which key is refused

## Context

A behaviour-preserving refactor ran the sequencer and stash tree merge through a shared pipeline.
Every argument kept its value and every suite stayed green. The refactor's re-review then set two
keys to bogus values: git refused `merge.renames`, tsgit refused `diff.algorithm`. Moving the
`diff.algorithm` read ahead of rename detection had changed which malformed key is reported. git
reads its merge config in `merge_recursive_config` order.

## Lesson

The order of config reads is observable, through which refusal comes first. An argument-by-argument
check of a refactor does not see it.

## How to apply

When a change moves or merges config reads, write down git's read order for that path and keep it.
Pin it with interop rows that set two keys malformed at once, one pair for each read the change moved.

## Evidence

`test/integration/cherry-pick-interop.test.ts`, the "cherry-pick interop — the order the merge
config is read in" rows. Four of the six cells were red at the refactor commit.
