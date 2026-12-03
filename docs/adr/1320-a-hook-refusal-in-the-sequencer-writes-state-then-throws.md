---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-merges-steps.ts
---
# 1320 — A hook refusal in the sequencer writes git's stop state, then throws `HOOK_FAILED`

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-6; H4–H6, K4, K8, H12)

## Context

The hooks ADR-1317, ADR-1319 and ADR-1321 add can refuse. git 2.56.1 exits 1 and leaves state `continue`, `skip` and `abort` resume from.

## Options considered

1. **Write git's stop state, then throw `HOOK_FAILED` (`hook`, `exitCode`, `stderr`)** (recommended).
2. Return a stop where git stops at a line; throw on skip and continue.
3. A new `RebaseResult` kind.

## Decision

**Ratified by the user: option 1.** Every hook refusal tsgit already surfaces is a `HOOK_FAILED` throw (`commit`, `pre-rebase`, `pre-push`); option 2 loses the exit code and stderr, option 3 widens a public union. `rebase`, `continue` and `skip` start throwing on a path that returned, so the change is breaking (D-3, `!`).

## Consequences

### Positive

- The stop state on disk matches git's, and the caller gets the hook's exit code and stderr.

### Negative

- Breaking: three returning methods gain a throw.
