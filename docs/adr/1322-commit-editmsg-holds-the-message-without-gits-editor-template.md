---
subjects:
  - src/application/commands/rebase.ts
  - docs/known-divergences.md
---
# 1322 — `COMMIT_EDITMSG` on the sequencer's editor paths holds the message without git's editor template

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (DC-8; K1, K5)

## Context

On the squash-chain re-commit and on `reword`, git 2.56.1 hands `prepare-commit-msg` a `COMMIT_EDITMSG` holding the message, then its editor template: help lines, author, date, rebase progress and the staged-change list (621 bytes in K1). Comment lines never reach the commit.

## Options considered

1. **The message only, plus one `docs/known-divergences.md` row** (recommended).
2. git's template byte for byte.
3. No `prepare-commit-msg` on these paths.

## Decision

**Ratified by the user: option 1.** The template is status display text (ADR-249); commits, reflogs and hook arguments stay byte-equal, and only a hook that parses the comment block sees a difference. Option 3 breaks D-9.

## Consequences

### Positive

- No status renderer inside the sequencer.

### Negative

- A known divergence: a hook reading the comment block sees none.
