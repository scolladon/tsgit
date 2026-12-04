---
subjects:
  - src/ports/hook-runner.ts
  - src/application/commands/internal/commit-hooks.ts
  - src/application/commands/rebase.ts
---
# 1326 — An optional `HookRunner.find` gates the pick's `COMMIT_EDITMSG` write

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (matrix E, G-4, DC-2)

## Context

A pick writes `COMMIT_EDITMSG` only when a `prepare-commit-msg` hook exists; a two-parent `merge -C` writes it regardless. Only the runner knows what "runnable" means (exec bits, Windows, the memory double's map), so the application layer cannot probe the file itself.

## Options considered

1. **An optional `HookRunner.find` plus a `hookExists` primitive; a runner without `find` counts as having the hook** (recommended).
2. A required `HookRunner.find`.
3. Write the file, run the hook, then restore the previous file when the runner reports it skipped.

## Decision

**Ratified by the user: option 1.** It is additive (D-6). Option 2 breaks every caller's own runner; option 3 costs a read and a second write per pick and changes the file's mtime.

## Consequences

### Positive

- `COMMIT_EDITMSG` matches git's after a hookless rebase.

### Negative

- A caller's runner that omits `find` gets the file written on every pick.
