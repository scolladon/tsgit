---
subjects:
  - src/application/commands/internal/push-refspecs.ts
  - src/application/commands/push.ts
  - docs/known-divergences.md
---
# 1312 — A default push destination goes through the explicit matcher

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/push-up-to-date-hook-ambiguous-src.md (DC-5)

## Context

With `push.default=current` or `simple`, git builds `<b>:<b>` and sends it through `match_explicit_refs`, so a peer holding both `refs/heads/main` and `refs/heads/refs/heads/main` refuses `dst refspec refs/heads/main matches more than one` (rows C1, C2). tsgit's `fixed` plans reach `matchExplicitTargets` with no written refspec, so the destination check never runs. `docs/known-divergences.md` carries this row with "folded when a change already touches its code"; this change edits `matchExplicitTargets` and `matchExplicitPush`.

## Options considered

1. **Fold: the internal `fixed` plan variant carries `written`, and goes through the same matcher** (recommended).
2. Leave the row in the ledger.

## Decision

**Adopted: DOCTRINE(D-5)** and the ledger's own re-entry rule. The `fixed` plan carries the refspec string each `plan*` function already parses; sources and destinations of a default push are matched as an explicit push's are. The ledger row is removed in the same change.

## Consequences

### Positive

- C1 and C2 refuse as git does through the existing `PUSH_REFSPEC_UNMATCHED`.

### Negative

- A default push that returned now throws on that peer shape (breaking, D-3).
