---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-state.ts
  - src/application/primitives/internal/repo-state.ts
---
# 1302 — REBASE_HEAD outlives the finish, and the state directory marks a rebase

- **Status:** accepted
- **Date:** 2026-11-30
- **Design:** docs/design/interactive-rebase-empty-pick-stop.md (DC-5, G-f)

## Context

git deletes `REBASE_HEAD` when the next todo line starts, not when the rebase finishes; a
rebase whose last line stopped leaves it behind. tsgit deletes it at finish. The empty stop on
a last line inherits that divergence (D-2). tsgit's `assertNoPendingOperation` reads
`REBASE_HEAD` as "rebase in progress", so keeping it would make every later sequencer command
refuse; git detects a rebase by its state directory.

## Options considered

1. **The whole rule for every stop kind: delete per line, keep at finish, and detect a rebase
   by `rebase-merge/` (and `rebase-apply/` where tsgit reads it)** (recommended).
2. Keep-at-finish for the empty stop only.
3. A ledger row.

## Decision

**Ratified by the user: option 1** (D-2). Option 2 splits one git rule by stop kind.

## Consequences

### Positive

- `REBASE_HEAD` and pending-operation detection match git across every stop kind.

### Negative

- Every `assertNoPendingOperation` consumer changes its rebase marker; one unit row each, and
  an interop pin of a `merge` after a finished last-line stop.
