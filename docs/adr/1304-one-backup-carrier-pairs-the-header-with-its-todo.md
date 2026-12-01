---
subjects:
  - src/application/commands/internal/rebase-state.ts
---
# 1304 — One backup carrier pairs the header with its todo

- **Status:** accepted
- **Date:** 2026-12-01
- **Design:** docs/design/rebase-todo-backup-default-picks.md (DC-2, §1)

## Context

The state writers receive `backupHeader` and serialize the backup from `[...done, ...remaining]`.
The backup needs the generated default todo instead.

## Options considered

1. **One optional `backup: { header, todo }` replacing `backupHeader`** (recommended).
2. `backupTodo` beside `backupHeader`.
3. The writer derives the default todo from the repository context.

## Decision

**Adopted: option 1** (no trade-off: types over runtime checks). Option 2 lets a header exist
without its todo; option 3 puts a history walk inside a state writer.

## Consequences

### Positive

- A header without a todo cannot be built; the spreads that existed only for `backupHeader` go.

### Negative

- Every builder of a stop changes its field name.
