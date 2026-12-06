---
subjects:
  - src/application/commands/rebase.ts
---
# 1336 — Every rebase start fires post-checkout, as git does

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-3)

## Context

git fires `post-checkout <orig-head> <start> 1` when a rebase detaches at its start, interactive or flat, including the start that precedes a todo-parse refusal. tsgit fires none. The refusal rows this change makes reachable inherit the gap.

## Options considered

1. **Fire it at every rebase start (interactive, flat, `pull --rebase`), one interop pin each** (recommended).
2. Interactive start only.
3. Leave it out; new rows exclude `post-checkout` from the hook-log compare.

## Decision

**Adopted: DOCTRINE(D-2), DOCTRINE(D-9).** The fix is the shared start, so it folds whole; splitting by mode is not git's rule.

## Consequences

### Positive

- Every rebase hook log matches git's from the first line.

### Negative

- Two call sites and three interop pins.
