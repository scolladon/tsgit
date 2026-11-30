---
subjects:
  - src/application/commands/rebase.ts
---
# 1301 — a fixup that empties its group stops as git does

- **Status:** accepted
- **Date:** 2026-11-30
- **Design:** docs/design/interactive-rebase-empty-pick-stop.md (DC-4, G-g)

## Context

A `fixup` or `squash` whose meld leaves the group commit with its parent's tree: git 2.56.1
stops with the index staged, `rebase-merge/amend` and the group files written. tsgit commits an
empty commit. Same family as the empty pick, but in a seam (`meldGroupMember`) this change does
not otherwise edit, so no doctrine entry settles it.

## Options considered

1. **Fold it here: stop with git's state, return `empty` (ADR-1298); `continue` amends allowing
   empty, `skip` keeps** (recommended).
2. A ledger row in `docs/known-divergences.md`.
3. An impact line only.

## Decision

**Ratified by the user: option 1.** It writes on-disk state git would not (ADR-1170 rule 3) and
reuses the result kind this change adds.

## Consequences

### Positive

- No interactive path commits an empty commit git would stop on.

### Negative

- About one more implementation part and three interop rows.
