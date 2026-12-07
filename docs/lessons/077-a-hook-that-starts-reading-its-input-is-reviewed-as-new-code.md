---
subjects:
  - .claude/hooks/check-md-spelling.sh
  - .claude/hooks/validate-filename.sh
phases: [design, review]
kind: trap
trigger: a fix makes a script that has been exiting early, on a missing variable or an empty input, run its body again
evidence:
  - .claude/hooks/check-md-spelling.sh
  - .claude/hooks/validate-filename.sh
source: { run: bench-harness-hygiene, phase: review, date: 2026-12-07 }
status: active
supersedes: []
last-verified: 2026-12-07
---
# 077 — A hook that starts reading its input is reviewed as new code

## Context

The Write and Edit hooks read a variable the harness never sets, so their bodies had not run for
months. A one-line fix gave them a path, and two dormant faults woke up with it. The filename
pattern refused nearly 300 names already in the tree. The spelling hook ran `node_modules/.bin/cspell`
of whatever checkout held the edited file, so an untrusted checkout chose the executable.

## Lesson

The diff of such a fix is one line, but the change is every line below it.

## How to apply

Read the whole script as if this change had written it, not only the line that changed.
Run its rule over every file already in the tree and count the refusals before landing it.
For each executable it starts, ask who chooses the path, and probe with a foreign checkout.
Trust a registry this repository holds (`git worktree list`), never a claim the foreign checkout makes.

## Evidence

`.claude/hooks/validate-filename.sh` — the pattern accepts dotted kebab-case names.
`.claude/hooks/check-md-spelling.sh` — runs `cspell` only in a registered worktree.
