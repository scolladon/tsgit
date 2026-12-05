---
subjects:
  - src/application/commands/rebase.ts
---
# 1327 — A refused pick writes the conflict stop with the plain message and `CHERRY_PICK_HEAD`

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md (matrix R, G-3, DC-3)

## Context

A `prepare-commit-msg` refusal on a pick stops git conflict-shaped: `CHERRY_PICK_HEAD`, `REBASE_HEAD`, `MERGE_MSG` and `rebase-merge/message` holding the plain message, `AUTO_MERGE` and the index holding the merged tree, no `amend`, no `post-commit`. A refused `merge -C` writes `MERGE_HEAD` and `MERGE_MSG` instead, which the existing merge stop already matches.

## Options considered

1. **One pick-refusal stop shared by both runners, reusing the empty-pick stop's writer** (recommended).
2. Reuse the conflict stop with no paths, adding `CHERRY_PICK_HEAD`.
3. A dedicated writer per runner.

## Decision

**Ratified by the user: option 1.** Option 2 writes `# Conflicts:` into the message where git writes none; option 3 duplicates the writer. The stop is written, then `HOOK_FAILED` is thrown (ADR-1320).

## Consequences

### Positive

- `continue`, `skip` and `abort` resume from git's own state.

### Negative

- None beyond ADR-1329's throw.
