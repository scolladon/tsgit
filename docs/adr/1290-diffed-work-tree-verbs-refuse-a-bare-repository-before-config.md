---
subjects:
  - src/application/primitives/internal/diff-config-gate.ts
---
# 1290 — diffed work-tree verbs refuse a bare repository before config

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-3) · **Supersedes/Refines:** none

## Context

In a bare repository, git's `status`, `commit`, `stash`, `merge`, `cherry-pick`, `revert`
and `rebase` die with "must be run in a work tree" before any config error (matrix W). tsgit
names the bad config key first. Every one of these verbs' gate calls is rewritten by this change.

## Options considered

1. **Run `requireWorkTree` before the config pass for all seven** (recommended).
2. Keep the eager class first and refuse the diff class after `requireWorkTree`.
3. Fix `status` and `commit` only.

## Decision

**Adopted-as-recommended (no user judgment)**: DOCTRINE(D-5). The divergence is proven in a
seam this change edits. Option 2 splits one git pass across two positions. Option 3 leaves five
rewritten gates wrong.

## Consequences

### Positive

- W1–W3 match for every verb with a work-tree requirement.

### Negative

- None.
