---
subjects:
  - src/application/commands/status.ts
---
# 1294 — status rename kinds ship as a breaking feature

- **Status:** accepted
- **Date:** 2026-11-28
- **Design:** docs/design/diff-driver-config-lazy-read.md (DC-7) · **Supersedes/Refines:** applies ADR-1287, DOCTRINE(D-6)

## Context

Half A changes only verdicts: which verbs refuse a malformed diff key. Half B widens the
exported `ChangeKind` union (ADR-1289). ADR-1287 covers an added optional member, not a
widened output union.

## Options considered

1. **Half A as `fix(config):`; Half B as `feat(status)!:`** (recommended).
2. Half B as `feat(status):` under ADR-1287.
3. Everything in `fix`.

## Decision

**Ratified by the user** (with ADR-1289): option 1. A consumer's exhaustive `switch` over
`ChangeKind` stops compiling, which is D-6's "type change that breaks a compiled caller".

## Consequences

### Positive

- The release is a major version, so the break is announced.

### Negative

- Consumers that switch over `ChangeKind` must add two arms.
