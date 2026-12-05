---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-merges-steps.ts
---
# 1324 — Sequencer picks and the two-parent `merge -C` fire `prepare-commit-msg` and `post-commit`

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (matrix P, G-1, G-2)

## Context

git 2.56.1 commits every pick, and the recreated two-parent merge under `--rebase-merges`, through its commit path: `prepare-commit-msg .git/COMMIT_EDITMSG message`, then `post-commit`, once per commit (4 calls on a plain rebase of the `forked()` fixture, 5 with `-r`). `pre-commit` and `commit-msg` never fire there. tsgit fired none.

## Options considered

1. **Fire the pair, in git's order and with git's arguments** (recommended).
2. Fire none, and record the gap as a known divergence.

## Decision

**Adopted: DOCTRINE(D-9).** A path that recreates a git operation fires git's hooks. A fast-forwarded pick creates no commit and fires nothing, as in git.

## Consequences

### Positive

- A caller's hooks see the same calls on a rebase as under git.

### Negative

- A per-pick hook lookup sits on the rebase hot path; the D-7 bench pair guards it.
