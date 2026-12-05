---
subjects:
  - src/application/commands/rebase.ts
  - docs/known-divergences.md
---
# 1331 — The last `squash` meld always strips its message

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md; plan docs/plan/sequencer-pick-commit-hooks.md (PL10, DC-P2)

## Context

Under `commit.cleanup` = `verbatim`, `whitespace` or `scissors`, git's last `squash` commit keeps its editor help block (date, progress, staged list). tsgit writes no editor block (ADR-1322), so no mode it applies reproduces those bytes.

## Options considered

1. **Always strip, and amend the ADR-1322 row in `docs/known-divergences.md`** (recommended).
2. Apply the mode to tsgit's block-free message (still not byte-equal).
3. Render git's editor block into the message.

## Decision

**Adopted: ADR-1322.** The editor block is display text (ADR-249); option 3 adds a rendering surface, option 2 changes output without reaching git's bytes.

## Consequences

### Positive

- Today's squash output is kept; the gap is recorded where ADR-1322 already lives.

### Negative

- Under those three modes the last squash's bytes differ from git's by the editor block.
