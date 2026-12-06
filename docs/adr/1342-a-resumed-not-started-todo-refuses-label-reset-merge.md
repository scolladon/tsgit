---
subjects:
  - src/application/commands/rebase.ts
  - docs/known-divergences.md
---
# 1342 — A resumed not-started todo refuses label, reset and merge lines

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (review round)

## Context

A not-started todo repaired with `label`, `reset` or `merge` lines is replayed by git's `--continue`. tsgit's resume dropped them silently and produced different history. `run` already refuses merges in interactive instructions.

## Options considered

1. **Refuse them on `continue` and `skip`, before any write; record the divergence** (ratified).
2. Replay them through the `rebaseMerges` label/reset/merge machinery.

## Decision

**Ratified by the user.** Option 2 is a feature addition outside this change. The refusal replaces a silent wrong result, and `docs/known-divergences.md` records it.

## Consequences

### Positive

- No silent history change.

### Negative

- tsgit cannot resume such a state; `abort` still works.

## Amendment (2026-12-06)

The same rule covers the other todo verbs tsgit's interactive replay cannot run. A resumed not-started todo holding `fixup -C` / `fixup -c`, or `exec` / `x`, `break` / `b`, `update-ref` / `u`, refuses on `continue` and `skip` with `INVALID_OPTION` (`interactive`) and a reason naming the verb class, before any write; each class has its `docs/known-divergences.md` row. git replays them; tsgit's `abort` still works.
