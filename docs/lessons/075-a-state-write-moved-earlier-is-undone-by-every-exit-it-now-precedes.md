---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-state.ts
phases: [design, implementation, review]
kind: trap
trigger: a change moves a state write (state directory, ORIG_HEAD, a reflog entry) earlier in a command that already has refusal or early-return paths
evidence:
  - src/application/commands/rebase.ts
  - test/unit/application/commands/rebase-autostash.test.ts
  - test/integration/rebase-start-interop.test.ts
source: { run: rebase-todo-out-of-range-commit, phase: review, date: 2026-12-06 }
status: active
supersedes: []
last-verified: 2026-12-06
---
# 075 — A state write moved earlier is undone by every exit it now precedes

## Context

git writes the basic `rebase-merge/` files before it checks out onto, so its `post-checkout` hook sees
a rebase in progress. The review fix moved tsgit's writes to the same place. The start checkout can
still refuse (an untracked file in the way), and that exit ran before the move: it had nothing to
clean. After the move, it removed the files but kept `rebase-merge/autostash` and never re-applied
the stash. The work tree lost the user's edit, and the next `run` refused `OPERATION_IN_PROGRESS`.
git re-applies the autostash and removes the whole directory on that path. The same fix round also
made `abort` treat any symbolic HEAD as the rebased branch, a second regression in a path the move
reached.

## Lesson

Lesson 070 keeps failing reads before the first write. The mirror holds for writes moved earlier:
every exit that now runs after the write owns its undo, and git's undo on that exit is the spec.

## How to apply

Before moving a write earlier, list every refusal, early return and `catch` between its new and old place.
Probe git on each of those exits and snapshot the state directory, refs, ORIG_HEAD, stash and work tree.
Make each exit leave git's snapshot: usually git's full end-of-operation cleanup (autostash re-applied, directory removed).
Add one row per exit that would fail if that exit kept its old, nothing-to-clean behaviour.

## Evidence

`src/application/commands/rebase.ts` — `checkoutOntoOrEnd` now ends through `endRebaseState`.
`test/unit/application/commands/rebase-autostash.test.ts` — the refused start checkout rows (flat and interactive).
`test/integration/rebase-start-interop.test.ts` — the `--autostash` rows comparing `refs/stash` with git.
