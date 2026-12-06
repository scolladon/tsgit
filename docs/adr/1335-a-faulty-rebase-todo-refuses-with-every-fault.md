---
subjects:
  - src/application/commands/rebase.ts
  - src/domain/error.ts
---
# 1335 — A faulty rebase todo refuses with one code listing every faulty line

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-2)

## Context

git reports every faulty todo line (`invalid line <n>: <line>`, each preceded by its reason) and then dies once. tsgit surfaced a faulty line as `INVALID_OPTION` or `REF_NOT_FOUND`, first fault only.

## Options considered

1. **New `REBASE_TODO_INVALID { faults: [{ line, action, revision, reason, type? }] }`, every fault** (recommended).
2. The same code, first fault only.
3. Reuse `REF_NOT_FOUND` / `BAD_OBJECT` / `CANNOT_PICK_NON_COMMIT` / `INVALID_OPTION` per kind.

## Decision

**Adopted: ADR-226, ADR-249.** Option 1 carries the data git reports, as structured fields the caller renders. Option 2 drops faults git reports; option 3 splits one refusal into four codes, loses the line number, and borrows cherry-pick's code.

## Consequences

### Positive

- The interop test rebuilds git's stderr lines from `faults`.

### Negative

- `TsgitErrorData` gains a member (ADR-1337).
