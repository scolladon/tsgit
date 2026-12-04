---
subjects:
  - src/application/commands/rebase.ts
---
# 1330 — A valueless `commit.cleanup` refuses `rebase`, `continue` and `skip` where git dies

- **Status:** accepted
- **Date:** 2026-12-03
- **Design:** docs/design/sequencer-pick-commit-hooks.md; plan docs/plan/sequencer-pick-commit-hooks.md (PL14, DC-P1)

## Context

ADR-1325 makes the sequencer read `commit.cleanup`. git 2.56.1 refuses a valueless `[commit] cleanup` with exit 128 on `rebase`, `--continue` and `--skip`, but only once work is due: an up-to-date branch, a rebase already in progress, a dirty tree, or no rebase to continue or skip report their own outcome first. `--abort` still works.

git dies after some state is written, not before all of it:

- `rebase --autostash` over a dirty tree: the autostash is created, the tree reset, and `.git/rebase-merge/autostash` written (the only file there); HEAD stays on the branch.
- `--continue`: an unstaged change or an unmerged path refuses first (exit 1, `You must edit all merge conflicts …`); a primary object store git cannot set up (a multi-pack-index it refuses) dies next; the config death comes after, and an alternate's broken multi-pack-index only after that, at the commit's first lookup.
- `--skip`: the stop is reset to HEAD (index and work tree), and `AUTO_MERGE`, `CHERRY_PICK_HEAD` and `MERGE_MSG` are removed; every `rebase-merge/` file (`done`, `rewritten-list` and `msgnum` included), `REBASE_HEAD` and `ORIG_HEAD` stay. Same on a conflict stop, a hook-refused pick stop and an `edit` stop.

## Options considered

1. **Refuse with `CONFIG_MISSING_VALUE` in `rebaseRun`, `rebaseContinue` and `rebaseSkip`, at the point where git dies** (recommended).
2. Read it as unset, with a `docs/known-divergences.md` row.
3. Refuse lazily at the first pick.

## Decision

**Adopted: DOCTRINE(D-8).** A key tsgit now reads gets git's config refusal. Option 3 leaves a half-started rebase git never leaves.

## Consequences

### Positive

- The refusal and the state it leaves match git's: the autostash oid survives in `rebase-merge/autostash`, and a refused `--skip` leaves the stop already reset.

### Negative

- One config guard per entry point.

## Notes

The guard sits where git dies, after the checks git runs first: in `rebaseRun` after `writeAutostash` and before the first replay; in `rebaseContinue` after the unstaged and unmerged checks and the primary store's gate, before every other source's gate; in `rebaseSkip` after the reset and the removal of the stop's markers, on the flat, interactive and rescheduled paths. Pinned in `test/integration/rebase-interop.test.ts`.
