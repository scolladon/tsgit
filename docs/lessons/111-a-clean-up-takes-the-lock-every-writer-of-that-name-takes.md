---
subjects:
  - src/adapters/browser/**
phases: [design, implementation, review]
kind: trap
trigger: a fix adds a removal, or any write, under a lock that the other writers of the same name do not take
evidence:
  - src/adapters/browser/fill-new-file.ts:16
  - src/adapters/browser/replace-lock.ts
  - test/unit/adapters/browser/browser-file-system.test.ts:2960
source: { run: browser-exclusive-create, phase: review, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 111 — A clean-up takes the lock every writer of that name takes

## Context

An exclusive create that failed left an empty file, so a review fix removed it, under the lock
the create held. A rename and a plain write of the same name took another lock. The removal
then deleted the file a rename had just moved there, after that rename had resolved: 4 rounds
of 6,400 in one engine, and every time with an injected fault.

## Lesson

Two locks on one resource exclude nobody across the pair. A removal is the most dangerous
member to add: it destroys what the other lock's holder has just finished.

## How to apply

Before adding a removal or a write under a lock, list every member that changes that name.
Each of them takes the same lock, or the new code does not go in.
Prefer one lock per resource: a second lock beside the first needs a written order and a reason.
Pin it with two callers at once: the second starts only after the first has ended, and keeps its file.
When a fix adds a clean-up, review it as a new writer, not as a detail of the fix.

## Evidence

`src/adapters/browser/fill-new-file.ts:16`, `removeUnfinished`: the removal, now under the one
lock of the leaf. `src/adapters/browser/replace-lock.ts`: shared for a read, exclusive for every
change of a name. `test/unit/adapters/browser/browser-file-system.test.ts:2960`, "Given an
exclusive create that is about to fail": with the create put back under a lock of its own,
14 rows go red.
