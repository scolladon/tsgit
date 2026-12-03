---
subjects:
  - src/application/commands/rebase.ts
---
# 1330 — A valueless `commit.cleanup` refuses `rebase`, `continue` and `skip` up front

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md; plan docs/plan/sequencer-pick-commit-hooks.md (PL14, DC-P1)

## Context

ADR-1325 makes the sequencer read `commit.cleanup`. git 2.56.1 refuses a valueless `[commit] cleanup` with exit 128 before any state change on `rebase`, `--continue` and `--skip`, but only once work is due: an up-to-date branch, a rebase already in progress, a dirty tree, or no rebase to continue or skip report their own outcome first. `--abort` still works.

## Options considered

1. **Refuse with `CONFIG_MISSING_VALUE` at the start of `rebaseRun`, `rebaseContinue` and `rebaseSkip`** (recommended).
2. Read it as unset, with a `docs/known-divergences.md` row.
3. Refuse lazily at the first pick.

## Decision

**Adopted: DOCTRINE(D-8).** A key tsgit now reads gets git's config refusal. Option 3 leaves a half-started rebase git never leaves.

## Consequences

### Positive

- The refusal and the untouched state match git's.

### Negative

- One config guard per entry point.

## Notes

The guard sits where git dies, after the checks git runs first: in `rebaseRun` right before the first replay, in `rebaseContinue` and `rebaseSkip` right after the no-rebase check (pinned in interop).
