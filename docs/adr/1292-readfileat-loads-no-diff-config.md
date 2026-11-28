---
subjects:
  - src/application/commands/read-file-at.ts
---
# 1292 — readFileAt loads no diff config

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-5) · **Supersedes/Refines:** none

## Context

`readFileAt` is a library read with no textconv and no git builtin counterpart. It still has to
be placed in one of the diff config classes.

## Options considered

1. **None:** it refuses on no diff key (recommended).
2. `userdiff`, as `cat-file blob` does.
3. `ui`, as `show rev:path` does.

## Decision

**Adopted-as-recommended (no trade-off)**: options 2 and 3 invent a refusal that no git builtin
makes for this read.

## Consequences

### Positive

- A malformed diff key never blocks a plain object read.

### Negative

- None.
