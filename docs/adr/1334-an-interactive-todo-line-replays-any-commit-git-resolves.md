---
subjects:
  - src/application/commands/rebase.ts
---
# 1334 — An interactive todo line replays any commit git resolves, and a faulty todo refuses at git's die point

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (DC-1)

## Context

git 2.56.1 replays a todo line naming a commit outside `upstream..HEAD` with the line's verb (pick, edit, reword, squash, fixup, drop, a leading pick, an ancestor of onto that stops empty). tsgit refused every such line up front with `INVALID_OPTION`. git's own todo-parse refusals (unresolvable revision, missing object, non-commit, merge on a non-`drop` verb, leading `squash`/`fixup`) fire after the rebase has started: `pre-rebase`, `ORIG_HEAD`, the detach at onto, `post-checkout` and seven `rebase-merge/` files are written, then git exits 1 and leaves the rebase in progress.

## Options considered

1. Refuse up front, before any write, as today.
2. **Refuse at git's die point: start the rebase, write git's state, then throw; `continue`/`skip` re-refuse, `abort` restores** (recommended).
3. Option 1 for `run`, plus tolerant `abort`/`continue` on git-made states only.

## Decision

**Adopted: DOCTRINE(D-4), ADR-226, ADR-1320.** The refusal mirrors git, so it sits where git dies and leaves git's state (lesson 074). Option 1 diverges on state and needs its own ADR; option 3 keeps two refusal shapes for one fault. The range check is removed; all-`drop` finishes at onto as git does (D-5).

## Consequences

### Positive

- tsgit and git resume and abort each other's not-started state.
- The per-run walk of `base`'s ancestry goes away.

### Negative

- A refused `run` leaves a rebase in progress; with no `--edit-todo`, a tsgit caller exits through `abort()`. An autostash stays in `rebase-merge/autostash` until then.
