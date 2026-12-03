---
subjects:
  - src/application/commands/internal/rebase-merges-steps.ts
  - src/application/commands/rebase.ts
---
# 1318 — A pre-last-head octopus failure returns a conflict stop with no conflicts

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-5)

## Context

When a head before the last fails the octopus merge, git 2.56.1 prints `Merge with strategy octopus failed.`, exits 1 with a clean tree and index, no `MERGE_HEAD`, `MERGE_MSG` = the original message, and the rebase stopped: `continue` with nothing staged and `skip` both drop the merge (O6, O7).

## Options considered

1. **Return `{ kind: 'conflict', commit: <merge oid>, conflicts: [], remaining }`** (recommended).
2. Throw `OCTOPUS_MERGE_FAILED` after persisting the stop.
3. A new result kind.

## Decision

**Adopted: DOCTRINE(D-6).** git's stop is resumable, so a returned stop fits; option 2 presents it as a failure, and option 3 changes a public union for one rare path.

## Consequences

### Positive

- `RebaseResult` keeps its shape; the call that threw now returns.

### Negative

- A caller cannot tell this stop from a content conflict except by the empty `conflicts`.
