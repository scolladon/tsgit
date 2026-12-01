---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/pull.ts
---
# 1298 — an interactive empty-pick stop returns its own result kind

- **Status:** accepted
- **Date:** 2026-11-30
- **Design:** docs/design/interactive-rebase-empty-pick-stop.md (DC-1) · **Supersedes/Refines:** applies ADR-1294

## Context

git 2.56.1 stops `rebase -i` at a pick that became empty (`--empty=stop`, the interactive
default): exit 1, `CHERRY_PICK_HEAD` and `MERGE_MSG` written, the pick recorded in
`rebase-merge/done`, and no replayed commit at HEAD. An `edit` stop differs: HEAD *is* the
replayed commit, and a caller amends it.

## Options considered

1. **A new `RebaseResult` kind `{ kind: 'empty'; commit; remaining }`, the shape of
   `CherryPickResult`'s `empty`** (recommended).
2. Reuse `stopped` with an optional `reason: 'edit' | 'empty'`.
3. Reuse `conflict` with an empty `conflicts` list.

## Decision

**Ratified by the user: option 1.** Option 2 lets an existing `stopped` caller amend a commit
that does not exist; option 3 asks the caller to resolve conflicts there are none of.

## Consequences

### Positive

- A caller tells an empty stop from an edit stop by its kind, as it already does for
  `cherryPick`.

### Negative

- `RebaseResult`, and `PullResult` through it, widen: the change ships as `feat(rebase)!`
  (ADR-1294).
