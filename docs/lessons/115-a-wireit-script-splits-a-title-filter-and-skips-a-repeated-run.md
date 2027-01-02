---
subjects:
  - test/browser/**
  - playwright.config.ts
  - package.json
phases: [implementation, review, validation]
kind: gotcha
trigger: an end-to-end row is run through `npm run test:e2e` with a title filter that holds a space, or the same command is run twice to repeat a row
evidence:
  - package.json:1005
  - playwright.config.ts
  - test/browser/opfs-roundtrip.spec.ts
source: { run: browser-exclusive-create, phase: implementation, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 115 — A wireit script splits a title filter and skips a repeated run

## Context

A part ran `npm run test:e2e -- -g "OPFS exclusive create"` to see its new rows red. The script
passed the title on as three words, so the whole spec ran: 122 tests instead of 5. Later a row
was run three times to show it stable. The second and third runs printed a green summary in one
second: the script's inputs had not changed, so nothing ran.

## Lesson

A script that caches its result answers for the last run, and an argument with a space does
not survive it. A green exit from it is not a test result.

## How to apply

Write a title filter as one word, or with a dot for each space: `-g "OPFS.exclusive.create"`.
Count a result only when the log holds a `Running N tests` line with the number you expect.
To repeat a row on one build, call `npx playwright test` after the script has built once.
A bare `playwright test` before any build runs a stale bundle: build through the script first.

## Evidence

`package.json:1005`, `test:e2e`: the command is `npx playwright test` behind the build and the
parity bundle, with its inputs tracked. `playwright.config.ts`: the three projects.
`test/browser/opfs-roundtrip.spec.ts`: the describe titles that hold spaces.
