---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-merges-steps.ts
phases: [design, implementation, review]
kind: trap
trigger: a design skips a check git runs every time and re-arms it only after one named writer (a hook, a step) ran
evidence:
  - test/integration/rebase-merges-interop.test.ts
  - test/unit/application/commands/rebase-merges.test.ts
source: { run: rebase-sequencer-state-octopus, phase: validation, date: 2026-12-03 }
status: active
supersedes: []
last-verified: 2026-12-03
---
# 072 — A gate over an always-on git check arms on every writer that can trip it

## Context

git refuses a pick whenever the index differs from HEAD. tsgit skips that read on ordinary picks
and arms it only when something can have staged a change. The design armed it after a
`pre-merge-commit` hook ran. Mutation testing left the arm's condition surviving as `true`; probing
git showed why it mattered: a `post-merge` hook that stages a file during the same octopus also
makes git refuse the next pick, and tsgit replayed the pick over the staged file.

## Lesson

A perf gate in front of a check git always runs is only faithful if it arms on every writer that
can make the check fire. Naming the one writer the design pinned leaves the others silently
unchecked, and the tests only see the writer they were written for.

## How to apply

List every writer that runs between two checks git always makes: each hook git fires there and each step that touches the index.
Probe git once per writer that can stage, and arm the gate on all of them, or on the step that runs them.
A writer that git does not follow with the check (post-commit on a pick) stays out, pinned by its own probe.
Treat a surviving "arm always" mutant on such a gate as a prompt to repeat this list, not as an equivalent by default.

## Evidence

`test/integration/rebase-merges-interop.test.ts` — describe rows "When post-merge stages the change and a pick follows"
next to the pre-merge-commit rows, both refusing as git 2.56.1 does.
`test/unit/application/commands/rebase-merges.test.ts` — the post-merge staging row, with `pre-merge-commit` not installed.
