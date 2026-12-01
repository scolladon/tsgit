---
subjects:
  - src/application/commands/rebase.ts
  - test/integration/**
phases: [design, implementation, review]
kind: trap
trigger: a change adds an arm that drops, skips or stops on a todo line in a sequencer loop
evidence:
  - src/application/commands/rebase.ts
  - test/integration/rebase-empty-pick-stop-interop.test.ts
source: { run: interactive-rebase-empty-pick-stop, phase: review, date: 2026-11-30 }
status: active
supersedes: []
last-verified: 2026-11-30
---
# 069 — A sequencer skip arm is probed before every line kind that follows it

## Context

The interactive empty-pick stop added a drop-policy arm. Three review cycles each found another
place where it diverged from git, and each divergence showed only when a different line came next.
First, a resumed rebase ignored `keep_redundant_commits`. Then, a dropped `edit` line still had to
stop, and a dropped squash member had to stay out of the rewrite map. Last, a squash member dropped
mid-group still had to put its message into the group's: git writes `message-squash` and
`current-fixups` before it decides the line is empty, so a later member's commit carries the dropped
message. Every interop row so far had put a `pick` after the dropped line, and a `pick` reads none
of that state.

## Lesson

git's sequencer writes a line's state before it decides what to do with that line. A skip
arm changes what the next line reads, not just the line itself. A row with only one kind of
next line cannot show that.

## How to apply

For a new drop, skip or stop arm, probe git with the arm's line followed by each kind of next line.
Kinds to cover: pick, edit, squash, fixup, the arm's line last, and a stop later in the same group.
Compare state files and commit messages, not just trees.
Pin each combination that reads state the arm writes or skips as its own interop row.

## Evidence

`src/application/commands/rebase.ts` — `dropMeldMember` and `noteMeldMessage`: a dropped member
still joins the group's message and stays out of `pending`; `stopForDroppedEdit`.
`test/integration/rebase-empty-pick-stop-interop.test.ts` — rows "Given a git --empty=drop rebase -i
stopped before an emptied $label line" for edit, squash, fixup, last squash, last fixup, squash then
squash, and squash then fixup.
