---
subjects:
  - src/application/commands/rebase.ts
---
# 1307 — The interactive default todo is built before HEAD moves

- **Status:** accepted
- **Date:** 2026-12-01
- **Design:** docs/design/rebase-todo-backup-default-picks.md (DC-3, review finding)
- **Supersedes:** ADR-1305, for the interactive default todo only

## Context

ADR-1305 built the default todo at the first stop of a fresh run. On the interactive path that
walk (`resolveRebaseReplay`, with patch-ids) reads upstream-side objects the start never read
before, and it runs after `detachInteractive` has moved HEAD. On a repository missing an
upstream-only tree the walk throws `OBJECT_NOT_FOUND`: HEAD is left detached with no
`rebase-merge/`, so neither `abort` nor `continue` can recover. main stops cleanly on the same
repository; git 2.56 builds the list (`sequencer_make_script`) before it touches anything and
refuses with exit 128, nothing changed.

## Options considered

1. **Build the interactive default todo before `writeOrigHead`/`detachInteractive`, as git
   does; the ` # empty` mark stays lazy; no bench row** (recommended).
2. The same, plus a D-7 bench pair for the walk on `-i` start.
3. Keep ADR-1305 and record the stranding as a known divergence.

## Decision

**Ratified by the user: option 1.** An interactive start is not a hot path, so D-7 does not bind.
The flat and `--rebase-merges` paths keep ADR-1305: their default is the planned todo, already
read before HEAD moves. The empty-by-origin set stays lazy: it reads only commits the start read.

## Consequences

### Positive

- A missing object refuses an interactive start with HEAD, the branch and the state untouched.

### Negative

- Every interactive start pays one upstream walk with patch-ids, as git's start does.
