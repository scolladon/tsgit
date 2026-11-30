---
subjects:
  - src/application/primitives/internal/diff-config-gate.ts
  - src/application/primitives/config-read.ts
  - src/application/primitives/internal/repo-state.ts
---
# 1288 — a diff config refusal covers the keys tsgit reads

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-1) · **Supersedes/Refines:** none

## Context

git's diff config callbacks (`git_diff_basic_config`, `git_diff_ui_config`, `userdiff_config`)
parse the driver keys, `diff.renames`, `diff.renameLimit` and, for `status`/`commit`,
`status.renames`/`status.renameLimit`. They also parse about 25 keys that only steer rendered
text (`diff.context`, `diff.colorMoved`, `diff.wsErrorHighlight`, `diff.dirstat`, the prefixes,
`color.diff.*`). A malformed key of either kind makes git's `status`, `log` and `diff` die.
tsgit reads none of the display keys (ADR-249).

## Options considered

1. **The keys tsgit reads:** the driver keys (with `algorithm`), `diff.renames`,
   `diff.renameLimit`, `status.renames`, `status.renameLimit`, and their ordering rules. The
   display keys get one ledger row (recommended).
2. The whole pass, about 25 more grammars.
3. The driver keys and `diff.renames` only.

## Decision

**Ratified by the user**: option 1. Option 2 adds validators with no reader. Option 3 leaves
the `status.*` ordering divergent even though `status` now reads those keys. Recorded as
DOCTRINE(D-8).

## Consequences

### Positive

- Every key tsgit consumes refuses exactly when git does, ordering included.

### Negative

- A malformed display-only key makes git die and tsgit run. This is recorded in
  `docs/known-divergences.md`.
