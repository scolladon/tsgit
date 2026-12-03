---
subjects:
  - src/application/commands/rebase.ts
---
# 1329 — Firing the pick hooks is a breaking change

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (DC-4)

## Context

With a refusing `prepare-commit-msg`, `rebase.run`, `continue`, `skip` and `pull` with `rebase` now throw `HOOK_FAILED` where they returned.

## Options considered

1. **`fix(rebase)!:` with a `BREAKING CHANGE` note** (recommended).
2. A plain `fix(rebase):`.

## Decision

**Ratified by the user: option 1.** D-3; #363 (ADR-1320) classified the same kind of change as breaking. The `HookRunner.find` addition alone is additive.

## Consequences

### Positive

- Release notes name the new throw.

### Negative

- A major version bump.
