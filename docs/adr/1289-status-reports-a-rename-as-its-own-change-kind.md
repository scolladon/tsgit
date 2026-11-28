---
subjects:
  - src/application/commands/status.ts
---
# 1289 — status reports a rename as its own change kind

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-2) · **Supersedes/Refines:** refines ADR-269

## Context

`status` now pairs renames and copies, as git's `wt-status` does under `status.renames` /
`diff.renames`. The `ChangedPath` record (ADR-269, one record per path) needs to carry git's
`R`/`C` status, the source path and the score.

## Options considered

1. **`ChangeKind` gains `'renamed' | 'copied'`**, plus an optional
   `origin: { path, score }` on the destination record. The source record disappears for a
   rename and stays for a copy (recommended).
2. The kinds stay unchanged (the destination is `added`), plus `origin`.
3. A separate `renames` array beside `changes`, which keeps the delete and the add.

## Decision

**Ratified by the user**: option 1. It maps git's XY model one to one and keeps one record per
path. Option 2 reports the wrong kind. Option 3 gives one git line two records, which breaks
ADR-269's correlation.

## Consequences

### Positive

- `git status --porcelain` v1 and v2 rebuild from the fields alone.

### Negative

- Widening an exported output union breaks a consumer's exhaustive `switch` (ADR-1294).
