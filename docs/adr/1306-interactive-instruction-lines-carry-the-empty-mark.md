---
subjects:
  - src/application/commands/rebase.ts
  - src/domain/rebase/todo.ts
  - src/application/commands/internal/original-empty.ts
---
# 1306 — Interactive instruction lines carry git's ` # empty` mark

- **Status:** accepted
- **Date:** 2026-12-01
- **Design:** docs/design/rebase-todo-backup-default-picks.md (DC-4, G-b, row M3)

## Context

git's todo generator appends ` # empty` to the line of a commit that is empty by origin, and
the mark lives in every file built from those lines: the backup, `done` and the live todo, flat,
`--rebase-merges` and interactive (rows B9, M1–M3). tsgit never writes it. D-2 settles the default
todo and the flat and `--rebase-merges` files; this ADR settles the interactive instruction lines.

## Options considered

1. **The interactive stop and refuse helpers pass `done` and `remaining` through the same mark,
   with one interop pin** (recommended).
2. No mark; file M3 as this run's one follow-up.
3. No mark; a ledger row.

## Decision

**Adopted: option 1** (D-5: a proven divergence in a seam the change edits is folded). The mark
models git with an editor that changes only verbs, the interop convention.

## Consequences

### Positive

- `done` and `git-rebase-todo` match git's bytes for empty-by-origin commits on every path.

### Negative

- Every first stop pays one tree compare per default commit.
