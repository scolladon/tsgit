---
subjects:
  - src/application/commands/rebase.ts
---
# 1314 — `reword` fires `post-rewrite amend <picked> <reworded>`

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-3, G-3)

## Context

git 2.56.1 fires `post-rewrite amend X Y` after a `reword` amends the picked commit, the unchanged-message case included (matrix W). tsgit's `amendMessage` already makes the same two commits and reflog entries but fires no `amend` call.

## Options considered

1. **Fold: `amendMessage` calls `fireAmendRewrite` after `commitAndAdvance`** (recommended).
2. File a backlog item.
3. A row in `docs/known-divergences.md`.

## Decision

**Adopted: no trade-off.** The same file and the same hook behaviour the change's row (a) pins; `amendEditStop` and `commitFixupResolution` already make this call. Filing a one-line fix the change can carry inflates the backlog (ADR-1170).

## Consequences

### Positive

- A `post-rewrite` hook sees every amend git reports.

### Negative

- None.
