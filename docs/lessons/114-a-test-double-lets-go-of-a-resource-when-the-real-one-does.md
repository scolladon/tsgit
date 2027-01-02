---
subjects:
  - test/unit/**
phases: [implementation, review]
kind: gotcha
trigger: a test double models a resource that stays held until an asynchronous step ends, and releases it when that step is called
evidence:
  - test/unit/adapters/browser/store-double.ts:79
  - test/unit/adapters/browser/browser-file-system.test.ts:1354
source: { run: browser-exclusive-create, phase: review, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 114 — A test double lets go of a resource when the real one does

## Context

The engines refuse to remove a file while a writable is open on it, so a failed write aborts
its writable, waits, then removes the file. The store double let go of the file as soon as
`abort` was called. A version of the code that removed the file without waiting for the abort
passed all 291 rows. A second fault hid behind the first: a close followed by an abort counted
the writable as closed twice.

## Lesson

A double that is kinder than the platform pins nothing about order. The rows pass for code the
platform would refuse.

## How to apply

Release a held resource in the double when the step that frees it has ended, not when it is called.
Count an open handle once: a flag per handle, so that two closing calls cannot go below zero.
Add a row that holds the freeing step back and asserts that the next step has not been asked.
Check the double by a hand mutation of the order it guards: at least one row must go red.

## Evidence

`test/unit/adapters/browser/store-double.ts:79`, `abort`: the file is let go once the abort has
ended, behind one open flag per writable. `test/unit/adapters/browser/browser-file-system.test.ts:1354`,
"Given a failed write whose abort is held back": the removal is not asked before the abort ends;
with the corrected double, removing without waiting turns 6 rows red, where it turned none.
