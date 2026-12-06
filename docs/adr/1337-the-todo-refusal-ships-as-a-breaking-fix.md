---
subjects:
  - src/application/commands/rebase.ts
---
# 1337 — The todo refusal ships as a breaking fix

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-4)

## Context

The change flips verdicts (out-of-range lines replay), widens the exported `TsgitErrorData` union, moves two existing refusals to a new code, and makes `run` leave a rebase in progress on refusal.

## Options considered

1. **`fix(rebase)!:`** (recommended).
2. `fix(rebase):` under D-6.

## Decision

**Adopted: DOCTRINE(D-6).** D-6 keeps `!` for type changes that break a compiled caller; a widened error union breaks an exhaustive switch, and callers matching `INVALID_OPTION`/`REF_NOT_FOUND` change behaviour (ADR-1294, ADR-1308 precedent).

## Consequences

### Positive

- The release notes flag the code change.

### Negative

- A major version bump.
