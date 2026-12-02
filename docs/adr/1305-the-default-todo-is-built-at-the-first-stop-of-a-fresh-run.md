---
subjects:
  - src/application/commands/rebase.ts
---
# 1305 — The default todo is built at the first stop of a fresh run

- **Status:** accepted
- **Date:** 2026-12-01
- **Design:** docs/design/rebase-todo-backup-default-picks.md (DC-3, §2)
- **Superseded by ADR-1307:** the interactive default todo is built before HEAD moves.

## Context

The backup and the ` # empty` marks exist only when a rebase stops. Building them at plan time
adds a patch-id walk to every interactive start and a tree compare to every flat plan.

## Options considered

1. Eagerly at plan time, with a D-7 bench pair.
2. **Lazily, through a `fresh` thunk on the replay contexts, run once by the first stop of a
   fresh run; no bench row** (recommended).
3. Eagerly, no bench row.

## Decision

**Adopted: option 2** (no trade-off; D-7 does not fire because a run that never stops does no
new work). Option 3 breaks D-7.

## Consequences

### Positive

- A rebase that completes without stopping costs what it costs on main.

### Negative

- The replay contexts carry a thunk instead of a plain value.
