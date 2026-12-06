---
subjects:
  - src/domain/rebase/todo.ts
---
# 1339 — A todo line may carry no subject, and a faulty line is written as git writes it

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-6)

## Context

git reads and writes subjectless todo lines (`pick <oid>`), and writes a faulty edited line back verbatim (`<verb> <revision>`). tsgit's `TODO_LINE` requires ` # <subject>`, so it cannot read git's subjectless lines nor its own not-started state.

## Options considered

1. **` # <subject>` optional in the parser and the serializer; a faulty line renders `<verb> <revision>`** (recommended).
2. Render `<verb> <revision> # ` and keep the parser strict.

## Decision

**Adopted: no trade-off, ADR-226.** Option 2 writes bytes git never writes and leaves git's subjectless lines unreadable. `RebaseTodoEntry` is internal: no API change.

## Consequences

### Positive

- tsgit reads every todo line git writes.

### Negative

- None identified.
