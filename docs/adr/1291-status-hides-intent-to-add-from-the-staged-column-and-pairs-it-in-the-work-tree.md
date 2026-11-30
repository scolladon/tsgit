---
subjects:
  - src/application/commands/status.ts
---
# 1291 — status hides intent-to-add from the staged column and pairs it in the work tree

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-4) · **Supersedes/Refines:** none

## Context

git's `status` treats an intent-to-add entry as absent from the index (`ita_invisible_in_index`).
It reports the entry as ` A`, and as ` R` when the entry pairs with a deleted tracked path
(S14–S17). tsgit reports `AM` and never pairs it.

## Options considered

1. **Fold both:** the `.A` visibility and the work-tree pairing, as their own part (recommended).
2. Fold the `.A` visibility only; the ` R` pairing goes to the ledger.
3. Ledger both.

## Decision

**Adopted-as-recommended (no user judgment)**: DOCTRINE(D-5), plus the user's pre-flight ruling
to fold status rename pairing into this change. S14 cannot match git without the `.A` fix, and
both live in the records this change rewrites.

## Consequences

### Positive

- `status` matches git on intent-to-add entries in both columns.

### Negative

- A second pairing site, over the work-tree column.
