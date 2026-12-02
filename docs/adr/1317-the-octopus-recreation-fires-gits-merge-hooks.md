---
subjects:
  - src/application/commands/internal/rebase-merges-steps.ts
---
# 1317 — The octopus recreation fires git's merge hooks

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-2)

## Context

While recreating an octopus (O1), git 2.56.1 fires `pre-merge-commit`, `prepare-commit-msg .git/MERGE_MSG merge`, `commit-msg .git/MERGE_MSG` and `post-merge 0`. tsgit's `merge` fires only `post-merge`; backlog 32.9 holds its missing `pre-merge-commit` and `commit-msg`.

## Options considered

1. **All four, in git's order and with git's arguments, `pre-merge-commit` and `commit-msg` blocking as in git**.
2. Only `post-merge 0`, as tsgit's `merge` does (the design's recommendation).
3. None.

## Decision

**Ratified by the user: option 1**, against the design's recommendation. The recreation is a new path and follows git (ADR-226); `merge`'s own gap stays with 32.9. Each hook is pinned in interop, including a failing `pre-merge-commit` and `commit-msg` (whether the rebase stops or aborts is copied from git). Recorded as doctrine D-9.

## Consequences

### Positive

- A hook a caller installs sees the same calls under tsgit's rebase as under git's.

### Negative

- `rebase` and `merge` fire different hook sets until 32.9 lands.
