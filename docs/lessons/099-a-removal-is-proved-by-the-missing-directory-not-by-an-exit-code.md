---
subjects:
  - tooling/temp-run-root.ts
  - tooling/vitest-temp-root.setup.ts
phases: [design, review]
kind: trap
trigger: a cleanup chains system tools on a tree that another process may be removing at the same time
evidence:
  - tooling/temp-run-root.ts
  - tooling/test/unit/temp-run-root.test.ts
source: { run: integration-temp-root-per-run, phase: review, date: 2026-12-28 }
status: active
supersedes: []
last-verified: 2026-12-28
---
# 099 — A removal is proved by the missing directory, not by an exit code

## Context

A temp root that `fs.rm` could not remove went through `chmod -R`, then `rm -rf`. The first version
stopped when `chmod` failed. But `chmod -R` fails when another run deletes an entry under it, so a
root that `rm` could remove was reported and left. The first fix ignored the `chmod` failure and
trusted `rm`. On macOS `rm -rf` can exit 0 on a root it cannot reach, so a root still there was
reported as removed.

## Lesson

Each tool in the chain can fail when the goal is met, and succeed when it is not.
Only the state of the target answers the question.

## How to apply

Run the last step whatever the steps before it answered.
When any step failed, look the target up; only "no such entry" is a success.
Keep every reason, and the first error as the cause.
Test both wrong answers: a step that fails on a tree that goes away, and a step that exits 0 on a tree that stays.

## Evidence

`tooling/temp-run-root.ts`: `removeWithSystemTools`.
`tooling/test/unit/temp-run-root.test.ts`: the `removeRunRoot` rows.
