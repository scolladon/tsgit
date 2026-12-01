---
subjects:
  - src/application/commands/rebase.ts
phases: [design, decisions, review]
kind: trap
trigger: a design defers a read or walk to a later point of a command that already moves HEAD or writes state before that point
evidence:
  - docs/adr/1307-the-interactive-default-todo-is-built-before-head-moves.md
  - test/unit/application/commands/rebase-empty-pick.test.ts
source: { run: rebase-todo-backup-default-picks, phase: review, date: 2026-12-01 }
status: active
supersedes: []
last-verified: 2026-12-01
---
# 070 — Work that can fail stays before the first state write

## Context

The design built the interactive rebase's default todo lazily, at the first stop, so a run that
never stops paid nothing. That walk reads upstream-side objects the start never read. It now ran
after HEAD was detached and before `rebase-merge/` existed. On a repository missing one of those
objects it threw: HEAD detached, no state directory, nothing `abort` or `continue` could recover.
main had stopped cleanly; git builds the same list before it touches anything and refuses. The
security reviewer found it by deleting one tree object; the ADR was superseded.

## Lesson

Moving a read later is not only a cost decision. A read that can fail, moved past the first
write, turns a clean refusal into a half-done state.

## How to apply

When a design defers a read or walk, list every write that now runs before it (HEAD, refs, ORIG_HEAD, state files).
If any write precedes it and the read touches objects the earlier steps never read, keep the read before the first write.
Defer only work over objects the command has already read.
Pin the refusal with a row that deletes one object only that read touches, asserting HEAD, refs and state are untouched.

## Evidence

`docs/adr/1307-the-interactive-default-todo-is-built-before-head-moves.md` — the superseding ruling.
`test/unit/application/commands/rebase-empty-pick.test.ts` — describe "rebaseRun -i over a repository missing an
upstream-only tree".
