---
subjects:
  - src/application/commands/internal/rebase-state.ts
  - src/application/commands/rebase.ts
---
# 1303 — The todo backup gap is at the filing bar on state-file bytes

- **Status:** accepted
- **Date:** 2026-12-01
- **Design:** docs/design/rebase-todo-backup-default-picks.md (DC-1, G-a)

## Context

Backlog 32.102 says git reads `rebase-merge/git-rebase-todo.backup` for
`rebase.missingCommitsCheck` on `--edit-todo`. Pinning git 2.56.1 refutes that reason: `--edit-todo`
rewrites the backup from the live todo before the check reads it (design rows B13, B14), so a
tsgit-written backup never changes git's verdict. The bytes still differ: git writes the
all-`pick` todo it generated, tsgit writes the caller's instructions (B1–B5, B8, B9, B11).

## Options considered

1. **At the bar (ADR-1170, a state file git would not write, on a well-formed repository with
   common input); ship 32.102** (recommended).
2. Below the bar: a ledger row, close 32.102 with no code.
3. Ship the backup only, without the ` # empty` mark the new rows inherit.

## Decision

**Adopted: option 1** (ADR-226, ADR-1170). The corrected reason lowers the impact, not the class:
the prime directive binds state files byte for byte. Option 3 leaves the new B9 row red (D-2).

## Consequences

### Positive

- Every interactive stop writes git's backup bytes.

### Negative

- None beyond the change itself.
