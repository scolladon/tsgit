---
subjects:
  - src/application/commands/rebase.ts
---
# 1299 — a resumed rebase reads the empty-pick policy from drop_redundant_commits

- **Status:** accepted
- **Date:** 2026-11-30
- **Design:** docs/design/interactive-rebase-empty-pick-stop.md (DC-2, G-c)

## Context

An all-`pick` interactive rebase resumed after a stop goes through tsgit's flat loop, which
always drops a pick that became empty. git stops there again: its sequencer reads the policy
from `rebase-merge/drop_redundant_commits`, which a flat start writes and an interactive start
does not.

## Options considered

1. **Read whether `drop_redundant_commits` exists into the replay context** (recommended).
2. Route every state without that file through the interactive loop.
3. A tsgit-only marker file.

## Decision

**Adopted-as-recommended (no trade-off):** option 1 is git's own model and the only one a
cross-tool resume follows. Option 2 pushes flat `--rebase-merges` resumes into a loop that
cannot run `label`/`reset`/`merge`; option 3 breaks a resume of a git-started rebase.

## Consequences

### Positive

- A rebase started by git and continued by tsgit, or the reverse, applies the same policy.

### Negative

- One existence probe per resume.
