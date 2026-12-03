---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/internal/rebase-merges-steps.ts
  - src/application/primitives/config-read.ts
---
# 1325 — The pick and `merge -C` messages are cleaned per `commit.cleanup`

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (matrix M, G-5, DC-1)

## Context

git keeps a pick's message verbatim when `commit.cleanup` is unset, a hook-rewritten one included (comments, trailing whitespace and blank lines kept). With `commit.cleanup` set, the sequencer applies it to picks and merges: `strip` strips comments and whitespace, `whitespace` and `scissors` strip whitespace, an unknown value falls back to verbatim. tsgit ignored `commit.cleanup` on picks even without a hook.

## Options considered

1. **Read `commit.cleanup` and apply git's mapping on both paths** (recommended).
2. Always verbatim, with a `docs/known-divergences.md` row for `commit.cleanup`.
3. Reuse the `--continue` message path (`strip`).

## Decision

**Ratified by the user: option 1.** Option 2 is faithful only while `commit.cleanup` is unset; option 3 rewrites the default case's bytes. The hookless `commit.cleanup` gap is folded under D-5, its locus being the message these functions now build.

## Consequences

### Positive

- Commit bytes match git under every `commit.cleanup` value.

### Negative

- One more parsed-config field read per rebase.
