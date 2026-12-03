---
subjects:
  - src/application/commands/internal/rebase-merges-steps.ts
  - src/application/commands/rebase.ts
  - src/application/commands/internal/merge-state.ts
---
# 1315 — `--rebase-merges` recreates an octopus merge

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-1, matrix O)

## Context

`merge -C <oid> s1 s2` under `rebaseMerges` throws `UNSUPPORTED_OPERATION` after `s1`, `s2` and `p` are replayed: HEAD is left detached, `refs/rewritten/*` stays behind and no `rebase-merge/` exists, so neither `abort` nor `continue` recovers. git 2.56.1 recreates the three-parent commit through the octopus strategy (O1), fast-forwards when every parent is kept (O2), stops on a last-head conflict with `MERGE_HEAD` one LF-terminated line per head, `MERGE_MODE` `no-ff` and the doubled conflicts block in `MERGE_MSG` (O3), and stops with a clean tree when an earlier head fails (O6).

## Options considered

1. **Fold: an octopus arm in `recreateMerge` over the existing `octopusMerge` engine** (recommended).
2. Split: file the recreation; here, refuse at plan time before HEAD moves.
3. Split everything, the stranding refusal included.

## Decision

**Ratified by the user: option 1.** The row is already part of the backlog entry, so folding files nothing; the engine exists, and option 3 leaves a data-integrity defect. `continue` commits every `MERGE_HEAD` parent; `skip` drops the merge.

## Consequences

### Positive

- An octopus rebases as git's does, and the stranded-repository refusal is gone.

### Negative

- The stopped-resolution path reads a list of merge parents instead of one; a two-parent `MERGE_HEAD` without a final LF keeps reading as before.
