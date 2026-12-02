---
subjects:
  - src/application/commands/rebase.ts
---
# 1313 — A skipped meld member leaves the group, and a group that ends at the skip is re-committed

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/rebase-sequencer-state-octopus.md (G-1, G-2)

## Context

Skipping a conflicting `squash`/`fixup` member that is not the group's first (matrix G). git 2.56.1 drops the member's line from `current-fixups`. When the next line does not continue the group, git re-commits HEAD with its message cleaned of comments (`t1\n\nt2\n`), reflog `rebase (continue): <subject>`, and fires `post-rewrite amend <HEAD> <new>` (G1–G6). When the next line continues the group, `message-squash` restarts from the remaining members (G7–G9). tsgit keeps the raw `# This is a combination of …` template as the commit message, fires no `amend`, and keeps the skipped line, which nests the template.

## Options considered

1. **Fold: a `skipMeldMember` arm in the interactive skip, sharing `commitFixupResolution`'s body** (recommended).
2. A row in `docs/known-divergences.md`.

## Decision

**Adopted: DOCTRINE(D-5).** The divergence sits in the skip arm this change's row (a) is about (`rebaseSkipInteractive` → `resumedSeed`), and the commit it leaves differs from git's (ADR-1170 rule 3).

## Consequences

### Positive

- The commit, reflog, `post-rewrite` calls and group state files after such a skip match git byte for byte.

### Negative

- One more arm in the skip path; covered by unit rows and interop pins G1–G9.
