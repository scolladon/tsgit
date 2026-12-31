---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/remote.ts
phases: [design, decisions, review]
kind: trap
trigger: a design defers a read or walk to a later point of a command that already moves HEAD or writes state before that point, or moves a write ahead of a step that can refuse
evidence:
  - docs/RULINGS.md:1313
  - test/unit/application/commands/rebase-empty-pick.test.ts
  - test/unit/application/commands/remote.test.ts
source: { run: rebase-todo-backup-default-picks, phase: review, date: 2026-12-01 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 070 — Work that can fail stays before the first state write

## Context

The design built the interactive rebase's default todo lazily, at the first stop, so a run that
never stops paid nothing. That walk reads upstream-side objects the start never read. It now ran
after HEAD was detached and before `rebase-merge/` existed. On a repository missing one of those
objects it threw: HEAD detached, no state directory, nothing `abort` or `continue` could recover.
main had stopped cleanly; git builds the same list before it touches anything and refuses. The
security reviewer found it by deleting one tree object; the ADR was superseded.

The same trap came back from the other side. `remote.remove` started to write the branch keys before
the tracking refs, as git does. A ref name the host cannot store was refused by the second step, so
the branch keys were already gone. Three review rounds missed it; the page that said "changes
nothing" showed it.

## Lesson

Moving a read later is not only a cost decision. A read that can fail, moved past the first
write, turns a clean refusal into a half-done state.

## How to apply

When a design defers a read or walk, list every write that now runs before it (HEAD, refs, ORIG_HEAD, state files).
If any write precedes it and the read touches objects the earlier steps never read, keep the read before the first write.
Defer only work over objects the command has already read.
When a write moves ahead of a step, list what that step refuses, and check it before the write.
Pin the refusal with a row that deletes one object only that read touches, asserting HEAD, refs and state are untouched.

## Evidence

`R-1307` — the superseding ruling.
`test/unit/application/commands/rebase-empty-pick.test.ts` — describe "rebaseRun -i over a repository missing an
upstream-only tree".
`test/unit/application/commands/remote.test.ts` — "Given a branch on a remote and a packed tracking ref whose name has no path".
