---
subjects:
  - src/application/primitives/detect-similarity-renames.ts
  - src/application/commands/status.ts
---
# 1296 — status scores an intent-to-add work-tree blob without storing it

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (ADR-1291) · plan DC-P5 · **Supersedes/Refines:** refines ADR-1291

## Context

Work-tree pairing for an intent-to-add entry (ADR-1291) needs the entry's work-tree content,
which is not in the object store. Pinned against git 2.56.1: `seq 1 10 > c`, commit, `mv c d`,
rewrite lines 8–10, `git add -N d` gives ` R c -> d`, with v2 score `R66`. git pairs inexact
matches here, and its status writes no object.

## Options considered

1. Pair by blob-id equality only, and record the inexact case in the ledger.
2. **Give `detectSimilarityRenames` an internal map of blobs absent from the store**, so the work-tree content
   can be scored (recommended).
3. Write the work-tree blobs to the object store first.

## Decision

**Adopted-as-recommended (no trade-off)**: option 1 keeps a pinned divergence, and option 3
writes objects git's status never writes. Option 2 is the only faithful one.

## Consequences

### Positive

- Inexact work-tree renames of intent-to-add entries match git.

### Negative

- An internal parameter on the detector.
