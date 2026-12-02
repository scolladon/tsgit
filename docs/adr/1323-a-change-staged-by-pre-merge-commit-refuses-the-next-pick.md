---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-merges-steps.ts
---
# 1323 — A change staged by `pre-merge-commit` refuses the next pick

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-9; H9)

## Context

When `pre-merge-commit` stages a change during the octopus recreation, git 2.56.1 commits the octopus with the pre-hook tree, leaves the change staged, and the next `pick` refuses (`commit your changes or stash them to proceed`) and is rescheduled.

## Options considered

1. **After an octopus whose `pre-merge-commit` ran, run the existing staged-change refusal before the next pick** (recommended).
2. A `docs/known-divergences.md` row.
3. A staged-change test before every pick.

## Decision

**Adopted: no trade-off.** The path exists only because ADR-1317 adds the hook; the refusal already exists (`refuseDirtyIndexBeforeFirstPick`), and gating on the hook having run keeps picks free. Option 3 taxes every pick for a hook-only case.

## Consequences

### Positive

- The H9 sequence matches git.

### Negative

- Next-line kinds other than `pick` after H9 are pinned in planning.
