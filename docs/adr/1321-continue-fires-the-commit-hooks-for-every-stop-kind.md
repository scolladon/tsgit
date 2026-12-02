---
subjects:
  - src/application/commands/rebase.ts
---
# 1321 — A `continue` that commits a resolution fires `prepare-commit-msg` and `post-commit` for every stop kind

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-7; H12, K9)

## Context

git 2.56.1 fires `prepare-commit-msg .git/COMMIT_EDITMSG message` and `post-commit` when `continue` commits a conflict resolution, whatever the stop: pick, two-parent merge, octopus or meld. `commitStoppedResolution` and `commitFixupResolution` are edited by this change.

## Options considered

1. **Fire both in the two continue functions, for every stop kind** (recommended).
2. Fire every sequencer commit's hooks here, picks and two-parent `merge -C` included.
3. Fire them for the octopus continue only.

## Decision

**Ratified by the user: option 1.** DOCTRINE(D-5): the divergence sits in functions the change edits, and git does not tell stop kinds apart. Picks and the two-parent `merge -C` stay with impact triage.

## Consequences

### Positive

- Every `continue` commit fires git's hooks.

### Negative

- A refusing `prepare-commit-msg` makes `continue` throw (ADR-1320).
