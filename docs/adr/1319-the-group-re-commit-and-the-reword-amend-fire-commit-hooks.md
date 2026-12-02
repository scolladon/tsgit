---
subjects:
  - src/application/commands/rebase.ts
---
# 1319 — The group re-commit and the reword amend fire git's commit hooks

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (matrix K, G-6, G-7)

## Context

The group re-commit after a skipped meld member (ADR-1313) and the `reword` amend (ADR-1314) are paths this change creates or edits. git 2.56.1 fires `prepare-commit-msg .git/COMMIT_EDITMSG commit HEAD`, then `post-commit` on the re-commit (K1, K2), and `pre-commit`, `prepare-commit-msg … commit HEAD`, `commit-msg`, `post-commit` on the reword amend (K5–K7); a hook rewrite lands in the commit, a `pre-commit` staging lands in the amend.

## Options considered

1. **Fire them, in git's order and with git's arguments** (recommended).
2. Fire none on these paths.

## Decision

**Adopted: DOCTRINE(D-9).** Both paths recreate a commit git makes with these hooks. The pre-existing pick path and the two-parent `merge -C` (K10) are neither created nor edited here and stay with impact triage.

## Consequences

### Positive

- A caller's hooks see the same calls on these paths as under git.

### Negative

- Plain picks still fire no commit hooks until the deferred item lands.
