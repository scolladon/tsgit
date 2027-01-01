---
subjects:
  - src/adapters/browser/**
  - test/browser/**
phases: [design, review]
kind: trap
trigger: a design claims that a read beside a replacement is whole, from a probe whose versions all have one size, or that ran in one engine
evidence:
  - test/browser/opfs-roundtrip.spec.ts:819
  - test/unit/adapters/browser/browser-file-system.properties.test.ts
  - src/adapters/browser/browser-file-system.ts
source: { run: browser-exclusive-create, phase: review, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 112 — A race probe gives each version its own size, in every engine

## Context

The design measured a reader beside a writer that renamed one 4 kB file over another: no half
file in three engines. Review ran the same race with versions of 100, 300,000, 5,000 and 70,000
bytes. One engine then returned the new bytes at the old length, in silence, in 546 reads of
5,674. A constant size had made a truncated read equal to a whole one.

## Lesson

A probe proves only the shapes it varies. With one size, a read cut at the old length is the
right answer by accident. With one engine, the claim is about that engine.

## How to apply

Give each version of a raced file its own size and its own fill byte.
Run the probe in every engine the adapter claims, and keep one that takes no lock as a control.
Check each read for its length and for one fill byte from end to end.
Write in the design which sizes and which engines a zero stands for.
Pin the shape in the end-to-end row too, where the harness can run it.

## Evidence

`test/browser/opfs-roundtrip.spec.ts:819`, "OPFS read beside a replacement": four sizes, and a
read must be one whole version. `test/unit/adapters/browser/browser-file-system.properties.test.ts`:
the replacements differ in size and a stale read is padded or cut.
`src/adapters/browser/browser-file-system.ts`, `readWhileItFails`: the shared lock that the
varied probe made necessary.
