---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-state.ts
---
# 1338 — A not-started rebase whose todo now parses continues, as git does

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-5)

## Context

After a todo-parse refusal git leaves a not-started rebase (`rebase-merge/` with no `done`). When the todo is repaired (`git rebase --edit-todo`, or an external edit), `--continue` and `--skip` replay it from HEAD. tsgit's `readRebaseProgress` reads `done` unconditionally and fails with `FILE_NOT_FOUND`.

## Options considered

1. **`continue`/`skip` re-parse; faults re-refuse without writing, a clean todo replays from HEAD** (recommended).
2. Always re-refuse.

## Decision

**Adopted: ADR-226.** Option 2 leaves tsgit unable to finish a rebase a git user repaired.

## Consequences

### Positive

- Cross-tool resume of a not-started state.

### Negative

- One more branch in `continue` and `skip`, with its own order pins against their existing checks.
