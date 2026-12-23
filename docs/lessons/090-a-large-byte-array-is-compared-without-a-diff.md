---
subjects:
  - test/unit/**
phases: [implementation, review, validation]
kind: gotcha
trigger: a test compares a result of more than a few thousand bytes with toEqual or toBe
evidence:
  - test/unit/domain/objects/encoding.test.ts
source: { run: conflict-label-abbreviation, phase: validation, date: 2026-12-23 }
status: active
supersedes: []
last-verified: 2026-12-23
---
# 090 — A large byte array is compared without a diff

## Context

Five mutants of `encodeEscaped` ended as timeouts, though none of them can loop. The round trip
over 400 000 bytes compared typed arrays with `toEqual`. On a mismatch the assertion renders a
diff of both arrays, and the run was still going when a 60 s watchdog stopped it.

## Lesson

An assertion that is fast when it passes can hang when it fails. A regression then shows up as a
hung job with no message, and a mutation run reports a timeout that hides a plain kill.

## How to apply

Compare a large result as one boolean or number: `expect(Buffer.compare(actual, expected)).toBe(0)`.
Keep `toEqual` for a small sample that shows what is wrong.
When a timeout has no loop to explain it, run the covering suite alone with the mutant applied.

## Evidence

`test/unit/domain/objects/encoding.test.ts`, "Then no character is lost where one call ends and the
next starts": with the same mutants applied it now fails in 0.4 s.
