---
subjects:
  - src/application/commands/push.ts
  - src/application/commands/internal/push-explicit-match.ts
---
# 1309 — Push checks every source, ambiguous or missing, before connecting

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/push-up-to-date-hook-ambiguous-src.md (DC-2)

## Context

git runs one source check (`check_push_refs`) over every written refspec before it opens the connection, and any source error hides every destination error (rows B12c, B12d, B13, B14–B17). Folding only the ambiguous case leaves B12c red: tsgit would report `dup` alone where git reports `nope`, then `dup`.

## Options considered

1. **Fold: collect `no-match` with `ambiguous` before connecting** (recommended).
2. Ambiguous only; a missing source keeps `REF_NOT_FOUND` after connecting.
3. Ambiguous only, with a ledger row for the missing-source rows.

## Decision

**Adopted: DOCTRINE(D-2), DOCTRINE(D-5).** A missing source is collected beside an ambiguous one, before any session opens. No hook runs and nothing is sent when any source fails.

## Consequences

### Positive

- A push to an unreachable remote with a bad source refuses without a network attempt, as git does (B17).

### Negative

- A missing source no longer throws `REF_NOT_FOUND` (see ADR-1308).
