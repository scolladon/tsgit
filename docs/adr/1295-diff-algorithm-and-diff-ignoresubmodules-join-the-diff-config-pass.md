---
subjects:
  - src/application/primitives/internal/diff-config-gate.ts
  - src/application/primitives/config-read.ts
---
# 1295 — diff.algorithm and diff.ignoreSubmodules join the diff config pass

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-8) · **Supersedes/Refines:** applies ADR-1288, DOCTRINE(D-8)

## Context

The first draft listed `diff.algorithm` and `diff.ignoreSubmodules` with the display-only keys,
but tsgit reads both: `readUiDiffAlgorithm` (`merge.run`) and `submoduleIgnores` (`status`).
Pinned against git 2.56.1: `diff.algorithm=bogus` makes `status`, `log`, `diff`, `show`, `commit`
and `blame` exit 128 (`stash list` 0). `diff.ignoreSubmodules=bogus` or valueless makes `status`,
`log`, `diff`, `show` and `commit` exit 128 (`blame`, `stash list` 0).

## Options considered

1. Ledger both for the verbs that have no tsgit reader.
2. **Fold both into the class finders, with the grammars the readers already use** (recommended).
3. Fold `diff.ignoreSubmodules` only.

## Decision

**Adopted-as-recommended (no user judgment)**: DOCTRINE(D-8) validates every key tsgit
consumes in the pass, and tsgit consumes both. The fold adds no grammar, only finders over the
existing parsers.

## Consequences

### Positive

- `status` refuses `diff.ignoreSubmodules` in git's line race, not after its gate.

### Negative

- Two more finders, plus an extras list for `blame`.
