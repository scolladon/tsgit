---
subjects:
  - src/application/commands/rebase.ts
---
# 1328 — `fixup` and `squash` melds fire the pick's hook pair

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (matrix I, G-6, DC-5)

## Context

git fires `prepare-commit-msg … message` then `post-commit` on every meld commit of a `fixup`/`squash` group; tsgit fired none. The fixup's message stays verbatim, the squash's last member is cleaned as its editor path does.

## Options considered

1. **Fold: the meld runs the pick's hook step on the joined message, then `post-commit`** (recommended).
2. Leave it out of scope and report it through impact triage.
3. Fire the pair but keep the meld's message cleanup unchanged.

## Decision

**Ratified by the user: option 1.** Same behaviour in the same file; option 3 leaves the meld bytes wrong. Planning pins the meld refusal stop against git before implementation.

## Consequences

### Positive

- Every sequencer commit fires the pair, as in git.

### Negative

- One more interop block and a re-pin of the meld refusal.
