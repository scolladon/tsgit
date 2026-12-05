---
subjects:
  - src/application/commands/rebase.ts
  - src/application/commands/stash.ts
phases: [design, decisions, review]
kind: trap
trigger: a design adds a refusal "up front" to a command that stashes, resets or records state before git reads the refused input
evidence:
  - src/application/commands/rebase.ts
  - src/application/commands/stash.ts
  - test/integration/rebase-interop.test.ts
  - docs/adr/1330-a-valueless-commit-cleanup-refuses-rebase-up-front.md
source: { run: sequencer-pick-commit-hooks, phase: review, date: 2026-12-04 }
status: active
supersedes: []
last-verified: 2026-12-04
---
# 074 — A new refusal is placed where git dies and pinned on the state git leaves

## Context

The pick hooks made `rebase` read `commit.cleanup`, so a valueless key had to refuse. The first
ruling refused "up front", before any write, as lesson 070 advises for reads. git does not refuse
there. Its sequencer reads the key when it starts replaying: `run` dies after the autostash is
recorded in `rebase-merge/autostash`, `continue` after its unstaged and unmerged checks, and `skip`
after its `reset --hard` has dropped `AUTO_MERGE`, `CHERRY_PICK_HEAD` and `MERGE_MSG`. The up-front
refusal also ran after `createAutostash` had already stashed the tree, so the stash was left
unreferenced and the work tree reset: the review found the user's changes lost. Probing the same
path then showed the opposite case. A malformed `[diff "<driver>"]` key makes git die before it
stashes (`Cannot autostash`, tree still dirty), where tsgit stashed first and then refused.

## Lesson

"Before the first write" is a default for reads tsgit adds, not a rule about where git refuses.
A refusal that mirrors git goes at git's die point, which can sit after a write. Every write
between the start and that point has to be one git also makes and keeps. A refusal that lands
between two writes git treats as one step strands the first.

## How to apply

Probe git per entry point (`run`, `--continue`, `--skip`) and snapshot refs/stash, the state dir, work tree and merge files.
Place each refusal where that snapshot says git stopped, and assert the same snapshot on tsgit in the interop row.
When the command stashes, refuse either before the snapshot is taken or after the stash is recorded, never between.
Check refusal order against the command's own earlier refusals (unstaged, unmerged, store loadable) with one row per pair.

## Evidence

`src/application/commands/rebase.ts` — `assertCommitCleanupValued` after `writeAutostash` in `run`, after
`assertNothingUnmerged` in `continue`, and inside `resetSkippedStop` after the reset.
`src/application/commands/stash.ts` — `createAutostash(ctx, beforeSnapshot)` runs the diff-config check inside
the index lock before any stash commit is written.
`test/integration/rebase-interop.test.ts` — "a valueless commit.cleanup refuses a %s autostash run with the
autostash kept", "refuses --skip of %s stop after the reset", "lets an unstaged change refuse --continue first".
`test/integration/rebase-interop.test.ts` — "a broken %s refuses an autostash run over a dirty tree before stashing".
`docs/adr/1330-a-valueless-commit-cleanup-refuses-rebase-up-front.md` — rewritten from "up front" to git's die points.
