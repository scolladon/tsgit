---
subjects:
  - test/bench/status.bench.ts
  - src/application/commands/status.ts
---
# 1293 — status rename pairing is gated by a bench pair against a floor twin

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-6) · **Supersedes/Refines:** none

## Context

`status` now runs rename detection when its staged column holds a delete and an add, which is
work git does and main skipped. Without such a pair, a pre-check over the in-memory change list
costs nothing.

## Options considered

1. `bench:ab` against main on `status.bench.ts` plus a rename row, with a gate only on a
   measured delta (the design's recommendation).
2. **A D-7 bench pair:** a staged-rename row and a floor twin in the same process (the same
   fixture with the delete and the add, pairing off). Measure both, then set the gate ratio
   between the measured ratio and the defect's. `bench:ab` still checks that the clean rows
   do not move.

## Decision

**Ratified by the user**: option 2, per DOCTRINE(D-7). Pairing is per-change work on the
`status` hot path, so D-7's trigger holds.

## Consequences

### Positive

- A regression in pairing cost fails a committed gate.

### Negative

- One more bench fixture to maintain.
