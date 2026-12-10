---
subjects:
  - test/bench/**
phases: [implementation, review]
kind: technique
trigger: a D-7 bench pair gates work that is a small share of the command the rows time
evidence:
  - test/bench/merge.bench.ts
source: { run: virtual-merge-base, phase: review, date: 2026-12-09 }
status: active
supersedes: []
last-verified: 2026-12-09
---
# 084 — A perf gate on a small share of a command is measured at component level

## Context

The every-base walk and the virtual base cost about 0.15 ms of a 9.5 ms restore-plus-merge
sample. At command level the defect twin (virtual base resolved twice) measured 1.003× the floor
against 1.004× for the new work, so no gate could sit between them. The first component trio
then walked twice in the new and defect rows, so its 4.2 gate missed the real "resolved twice"
defect, which landed at 4.25–4.42×.

## Lesson

A twin separates only when the gated work dominates the timed body. Each row must pay the
shared floor exactly once.

## How to apply

When the gated work is under a few percent of the command, time the components:
floor, floor + new work, floor + new work twice, over one prepared fixture.
Check the arithmetic before trusting the ratios: defect − new should equal new − floor.
Set the gate between the highest new/floor and the lowest defect/floor ratio.

## Evidence

`test/bench/merge.bench.ts`, the "component floor / new work / defect twin" scenarios:
2.20× and 3.27× over 9 runs, gate 2.75.
