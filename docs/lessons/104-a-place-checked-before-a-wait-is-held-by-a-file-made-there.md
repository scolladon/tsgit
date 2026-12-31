---
subjects:
  - src/application/commands/**
phases: [design, implementation, review]
kind: gotcha
trigger: a command finds a place free, waits for a peer or a hook, then writes there or cleans the place up when it fails
evidence:
  - src/application/commands/internal/git-dir-undo.ts
  - test/unit/application/commands/clone.properties.test.ts
source: { run: control-character-paths, phase: review, date: 2026-12-30 }
status: active
supersedes: []
last-verified: 2026-12-31
---
# 104 — A place checked before a wait is held by a file made there

## Context

A failed clone started to remove what it had made. Three review rounds each found a repository it
could still destroy: one without its `HEAD`, one below the git directory, then one that appeared
while the clone waited for its peer. The first two fixes looked harder at the directory before the
request. The third could not be fixed by looking.

## Lesson

A check says who was there at that moment. A cleanup after a wait needs to know who owns the place
now, and only a file created with an exclusive write says it.

## How to apply

Create the first file of the place with an exclusive write before the wait, and refuse when it is there.
Decide what the cleanup removes before that write, from what stood there.
Test it with a rival that comes before, as the first file is made, and at each request.

## Evidence

`src/application/commands/internal/git-dir-undo.ts`, `holdGitDir`: the exclusive `HEAD`.
`test/unit/application/commands/clone.properties.test.ts`: every rival, target and moment.
