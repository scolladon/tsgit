---
subjects:
  - src/application/commands/cherry-pick.ts
  - src/application/commands/revert.ts
  - src/application/commands/rebase.ts
---
# 1297 — a sequencer continue validates status config where it commits

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (§A4, V11) · **Supersedes/Refines:** refines ADR-1288

## Context

The design placed `cherry-pick --continue` and `revert --continue` in the `basic` class, which
does not parse `diff.renames`. Pinned against git 2.56.1 with `[diff] renames = maybe`: both exit
128 with `fatal: bad boolean config value 'maybe' for 'diff.renames'`, whether the conflict is
resolved and staged or not. `rebase --continue` with a resolved conflict exits 1 with the same
line plus `could not commit staged changes`. The cause is the `git commit` child the sequencer
spawns to commit the resolved pick. That child runs `commit`'s own config pass (the `status`
class). The parent's `--skip` and `--abort` paths spawn no commit and exit 0.

## Options considered

1. Leave `--continue` unwired for `diff.renames`.
2. Wire `--continue` as `basic` only (a malformed `diff.renames` is still accepted).
3. **Wire `--continue` as `basic` and run the `status` class check at the step that commits the
   resolved pick** (recommended).

## Decision

**Adopted-as-recommended (no trade-off)**: options 1 and 2 keep a pinned divergence, and option 3
is the only one that matches git (ADR-226).

## Consequences

### Positive

- `--continue` refuses a malformed `diff.renames` or `status.renames` exactly where git's commit child does.

### Negative

- A second config pass on the `--continue` path, at the commit step only.
