---
subjects:
  - src/application/commands/merge.ts
  - src/application/commands/internal/octopus-worktree.ts
---
# 1316 — The octopus work-tree write moves to a shared internal module

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-4)

## Context

ADR-1315 needs the work-tree half of `merge.ts`'s octopus path (`workTreeTakes`, `outcomesBetween`, the work-tree part of `persistOctopusConflict`), which is private to `merge.ts`.

## Options considered

1. **Move it to `src/application/commands/internal/octopus-worktree.ts`, used by `merge` and the rebase step** (recommended).
2. Export it from `merge.ts`.
3. A rebase-only copy.

## Decision

**Adopted: no trade-off.** Option 2 makes a command import a command, inverting the layering `internal/` exists for; option 3 duplicates the sparse and overwrite handling earlier changes hardened.

## Consequences

### Positive

- One octopus work-tree write for both callers.

### Negative

- `merge.ts` loses private helpers; behaviour unchanged, covered by its existing suites.
