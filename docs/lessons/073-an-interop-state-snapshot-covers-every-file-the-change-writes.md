---
subjects:
  - test/integration/**
phases: [implementation, review]
kind: trap
trigger: an interop row compares tsgit and git through a shared state snapshot or a shape summary instead of the bytes the change writes
evidence:
  - test/integration/rebase-merges-interop.test.ts
  - test/integration/rebase-interop.test.ts
source: { run: rebase-sequencer-state-octopus, phase: review, date: 2026-12-03 }
status: active
supersedes: []
last-verified: 2026-12-03
---
# 073 — An interop state snapshot covers every file the change writes

## Context

The `--rebase-merges` interop suite compared both repositories through a `state()` snapshot that
did not read `AUTO_MERGE`. Two divergences rode past every green row until a reviewer probed by
hand: a staged octopus refusal that git ends with `AUTO_MERGE` set, and a recreated merge that left
`AUTO_MERGE` behind where `git commit` removes it. In the same run, rows that compared only group
headers and line counts hid a fixture that gave every reword the same message; pinning tsgit's
clock and comparing the bytes exposed it.

## Lesson

A snapshot helper is a claim about which files matter. When the change writes a file the helper
does not read, every row using it is silent about that file, however many rows there are.

## How to apply

Before adding interop rows, list every state file the change writes or removes, and check the snapshot helper reads each one.
Add the missing file to the shared helper, not to one row, then run the whole suite: new reds are findings.
Compare bytes, not shapes, whenever both tools can be put on the same clock; a shape check is a last resort with its reason in the row.

## Evidence

`test/integration/rebase-merges-interop.test.ts` — `state()` now reads `AUTO_MERGE` with the other merge state files.
`test/integration/rebase-interop.test.ts` — the reword rows compare `groupsOf` under a pinned tsgit clock.
