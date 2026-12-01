<!-- cspell:ignore oxw ozz rmz redundant sequencer whence -->
# Design — interactive-rebase-empty-pick-stop

> Brief: backlog 32.93. An interactive rebase commits a pick that became empty. git 2.56.1 stops
> there: exit 1, "The previous cherry-pick is now empty … use 'git rebase --skip'", and
> `rebase-merge/done` ends with the pick. `--empty=stop` is the `-i` default. The flat path
> already drops such a pick. With a malformed `status.renames`, git refuses at that same stop.
>
> Status: draft, decision candidates open.

## Context

### Pinning setup

Every row was pinned against git 2.56.1 (macOS APFS, arm64). Each probe ran in a `mktemp -d`
throwaway with `GIT_*` scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, fixed author and committer dates (`1700000000 +0000`) and
`GIT_EDITOR=true`. A `GIT_SEQUENCE_EDITOR` script applied a `sed -E` program to the todo. tsgit
rows ran on main 22092892 (this branch has no code change) through the transpile hook:
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`.
Cross-tool rows let one tool start the rebase and the other resume it.

The fixture:

| Ref | Commits (oldest first) | Change |
|---|---|---|
| `main` | `base` (0b32acd) | `a` = `1\n2\n3\n` |
| `other` | `ox` (12904b8) | adds `x` = `x\n` **and** `w` = `w\n` |
| `withO` | `o1` (5e91935), `o2` (970cd51), `o3` (364a19a) | adds `y`, adds `x` = `x\n`, adds `z` |

`o2`'s change is already in `other`, but `o2` is not patch-identical to `ox`. Lesson 033
re-pin: with an `ox` that only adds `x`, git leaves `o2` out of the todo
(`warning: skipped previously applied commit`), the rebase succeeds, and no stop can happen.
The backlog's fixture works only because the upstream commit carries more than the pick.
tsgit's caller writes its own todo, so it can always name such a commit.

Variants: `o4w` (adds `w`, a second empty pick) on top of `o3`; `oe` (`commit --allow-empty`) on
top of `o3`; `o5rmz` (removes `z`) on top of `o3`; a conflict pair `oa` on `other` / `oc` on
`withO`, both rewriting line 1 of `a`.

### Pinned matrix E — the stop (git 2.56.1)

| # | Todo / command | git | tsgit main |
|---|---|---|---|
| E1 | `pick o1, pick o2, pick o3` (`rebase -i other`) | exit 1. HEAD detached at `aab505f` (`o1'`), `withO` unmoved. Index and worktree clean | `rebased`. Writes an empty `o2'` (tree `c4c275a` = `o1'`'s tree) and moves `withO` |
| E2 | `rebase -i --empty=stop other` | as E1 | no `empty` option |
| E3 | `rebase -i --empty=drop other` | exit 0, `o2` dropped (`o1'`, `o3'`) | no `empty` option |
| E4 | `rebase -i --empty=keep other` | exit 0, empty `o2'` committed | no `empty` option (main's E1 result looks like this) |
| E5 | `rebase other` (flat) | exit 0, `dropping 970cd51… o2 -- patch contents already upstream` | matches (drops) |
| E6 | `rebase --empty=stop other` (flat) | stops as E1. Same files, and no `drop_redundant_commits` | no `empty` option |
| E7 | `reword o2` | stops as E1. `done` ends `reword 970cd51… # o2`. `message` = `o2\n` (the original message), no `amend` | `rebased`, empty commit `new o2` |
| E8 | `edit o2` | stops as E1 (the empty stop, **not** an edit stop): no `amend` file | `stopped` (an edit stop) over an empty commit |
| E9 | `squash o2` (after `pick o1`) | exit 0. `o1` is recommitted with the combined message | matches (melds) |
| E10 | `fixup o2` | exit 0. `aab505f`: the fixup leaves the commit as it was | matches |
| E11 | `o2` first (`o1` dropped) | stops as E1. HEAD = `onto`, no `rewritten-list` | `rebased` |
| E12 | `pick oe` (empty by origin; `o2` dropped from the todo) | kept: `oe'` committed | matches (`isOriginallyEmpty`) |
| E13 | flat `rebase other` with `oe` | `oe'` kept, `o2` dropped | matches |

**State files at the E1 stop** (byte-exact; E7, E8 and E11 differ only as noted):

| File | Content |
|---|---|
| `rebase-merge/done` | `pick 5e91935…72 # o1\npick 970cd51…96 # o2\n` |
| `rebase-merge/git-rebase-todo` | `pick 364a19a… # o3\n` |
| `rebase-merge/msgnum` / `end` | `2\n` / `3\n` |
| `rebase-merge/stopped-sha` | `970cd512d6c86af0c11c5c55ccb705a5b0bb9096\n` |
| `rebase-merge/message` | `o2\n` |
| `rebase-merge/author-script` | `o2`'s author |
| `rebase-merge/rewritten-list` | `5e91935… aab505f…\n` (absent in E11) |
| `rebase-merge/patch` | `o2`'s diff (`diff --git a/x b/x` / `new file mode 100644` …) |
| `rebase-merge/` also | `git-rebase-todo.backup`, `head-name`, `interactive`, `no-reschedule-failed-exec`, `onto`, `orig-head` |
| `rebase-merge/` absent | `amend`, `drop_redundant_commits`, `current-fixups` |
| `CHERRY_PICK_HEAD` | `970cd51…\n` (**only** the empty stop writes it: a conflict stop, flat or `-i`, does not) |
| `REBASE_HEAD` | `970cd51…\n` |
| `MERGE_MSG` | `o2\n` (the plain message; a conflict stop adds a `# Conflicts:` block) |
| `AUTO_MERGE` | `c4c275a…` (HEAD's tree) |
| `ORIG_HEAD` | `364a19a…` (the original tip) |

The reflog holds `rebase (start): checkout other` and `rebase (pick): o1`, and nothing for `o2`.

### Pinned matrix R — after the stop

| # | Action | git |
|---|---|---|
| R1 | `rebase --continue`, nothing staged | exit 0. `o2` dropped: `o1'`, then `o3'` = `f0b4256`. `post-rewrite rebase` stdin: `o1 aab505f` / `o2 aab505f` / `o3 f0b4256`. `CHERRY_PICK_HEAD`, `MERGE_MSG` and `REBASE_HEAD` gone |
| R2 | `rebase --skip` | identical to R1, `post-rewrite` included |
| R3 | `rebase --abort` | `withO` = `364a19a`, attached. No marker is left |
| R4 | stage a new file `q`, `--continue` | `o2'` = `b5036c1`: `o2`'s message and author, tree with `q`. Reflog `rebase (continue): o2`. Then `o3'` |
| R5 | `commit --allow-empty` at the stop, then `--continue` | the commit takes `MERGE_MSG` (`o2`) and **`o2`'s author** (name and date, with a later clock and another `user.name`). The committer is the current identity. Reflog **`commit (rebase): o2`**. The commit removes `CHERRY_PICK_HEAD` and `MERGE_MSG`, and `REBASE_HEAD` stays. Continue then picks `o3`. `post-rewrite`: `o2 → 2729b51` (the empty commit) |
| R6 | `commit` with nothing staged | exit 1, `nothing to commit, working tree clean` |
| R7 | unstaged change in `a`, `--continue` | exit 1, `You must edit all merge conflicts and then mark them as resolved using git add` |
| R8 | E7 / E8 stop, stage `q`, `--continue` (`GIT_EDITOR` writes `EDITED`) | the editor opens: `o2'` = `EDITED` with `q`. The `edit` line makes **no** further stop. Nothing staged: `o2` dropped, as R1 |
| R9 | `squash o3` after the empty `o2` (E1 stop), `--continue` / `--skip` | both: `o3` melds into `o1'` → `b578989` (`o1\n\no3`). `post-rewrite amend`: `aab505f b578989`. `post-rewrite rebase`: `o1 aab505f` / `o2 b578989` / `o3 b578989` |
| R10 | E1 with `o4w` added, `--continue` | stops again at `o4w` (the same E1 shape) |
| R11 | `rebase -i` with `oc` (conflict) between the empties: E1 stop → `--skip` → conflict on `oc` → resolve, `--continue` | stops at the next empty pick (`ox2`). **Every** resume path keeps the `-i` policy |
| R12 | flat `rebase other` over the same R11 fixture | drops both empties (`drop_redundant_commits` written at start); a `--skip` of the conflict drops the later one |
| R13 | `edit o1`, `--continue` | stops at the empty `o2` (E1 shape) |
| R14 | `o2` the **last** todo line, `--continue` or `--skip` | exit 0, `REBASE_HEAD` **left**. A stop in the middle of the todo leaves nothing (R1), because the next line deletes it |
| R15 | `merge other` at the stop | exit 128, `You have not concluded your cherry-pick (CHERRY_PICK_HEAD exists).` |
| R16 | `rebase other` at the stop | exit 128, `It seems that there is already a rebase-merge directory` |

### Pinned matrix C — config at the stop (lesson 065 shape: one row per key class)

The bad key goes into `.git/config` after the setup.

| # | Key | git `rebase -i other` |
|---|---|---|
| C1 | `status.renames = bogus` | exit 1. `fatal: bad boolean config value 'bogus' for 'status.renames'` then `Could not apply 970cd51... # o2`. The E1 state is **fully written**: `CHERRY_PICK_HEAD`, `MERGE_MSG`, `REBASE_HEAD`, `AUTO_MERGE`, `rebase-merge/` with `message`, `patch`, `stopped-sha`. The "now empty" advice is not printed (the commit child dies first). `--continue` then exits 0 (a clean continue spawns no commit) |
| C2 | `status.renamelimit = abc` | as C1: `fatal: bad numeric config value 'abc' for 'status.renamelimit' in file .git/config: invalid unit` |
| C3 | `diff.ignoreSubmodules = bogus` | as C1: `fatal: bad --ignore-submodules argument: bogus` |
| C4 | `diff.algorithm = bogus` | exit 128 at the **first pick**, before any stop: `fatal: unknown value for config 'diff.algorithm': bogus`. Out of this seam (IMPACT below) |
| C5 | `diff.renames = maybe` | exit 128 at the first pick (the merge's G6 read) |
| C6 | `diff.foo.binary = maybe`, `diff.renamelimit = abc` | exit 128 before the rebase starts (the sequencer's `basic` pass) |

tsgit main on C1: `rebased`, no refusal. C4: tsgit refuses `CONFIG_UNKNOWN_VALUE diff.algorithm`
before it detaches HEAD and writes no `rebase-merge/`. git detaches and writes the todo first.

So the `status` class check at the stop can only meet the keys that the earlier passes leave
unchecked: `status.renames`, `status.renamelimit`, `diff.renames` when a `status.*` entry
settled it first, and `diff.ignoreSubmodules`. tsgit's `status` finders are `userdiff`,
`algorithm`, `ignoreSubmodules` and `statusRenames`. Its start already runs `basic`
(`userdiff`, `renameLimit`), so the same keys reach the stop.

### Pinned matrix F — a fixup that empties its group (found while pinning row 4 of the brief)

| # | Todo | git | tsgit main |
|---|---|---|---|
| F1 | `pick o1, pick o3, fixup o5rmz` (`o5rmz` undoes `o3`) | exit 1: `You asked to amend the most recent commit, but doing so would make it empty…`. HEAD = `o3'` (`f0b4256`), and the fixup's change is **staged** (`D  z`). `rebase-merge/` holds `amend`, `current-fixups`, `message-fixup`, `message-squash`, `rewritten-pending`, `stopped-sha`. `MERGE_MSG` and `REBASE_HEAD` are written, `CHERRY_PICK_HEAD` is not | `rebased`. `o3'` is committed empty (tree `c4c275a` = its parent's) |
| F2 | F1, then `--continue` | exit 0. `o3'` is amended to the empty tree: `06eadeb`, tree `c4c275a` | — |
| F3 | F1, then `--skip` | exit 0. `o3'` = `f0b4256` is kept | — |

### Pinned matrix X — cross-tool: git stops, tsgit (main) resumes

| # | tsgit call on git's E1 stop | tsgit main | git (R) |
|---|---|---|---|
| X1 | `rebase.continue()` | `rebased`, `post-rewrite` pairs match R1. **Leaves `CHERRY_PICK_HEAD` and `MERGE_MSG`** | R1: both gone |
| X2 | `rebase.skip()` | matches R2 | R2 |
| X3 | `rebase.abort()` | matches R3 | R3 |
| X4 | `commit({ message: '', allowEmpty: true })`, then `continue()` | reflog **`commit (cherry-pick): o2`**; author = the **current** identity and clock | R5: `commit (rebase): o2`, `o2`'s author |
| X5 | E7 (`reword`) stop: `skip()` / `continue()` | both leave `CHERRY_PICK_HEAD` and `MERGE_MSG` | gone |
| X6 | E8 (`edit`) stop, `q` staged: `continue()` | commits `o2'` with `q`, then `o3'`. Leaves `CHERRY_PICK_HEAD` | gone |
| X7 | R10's stop (all `pick`): `continue()` | **drops `o4w`** and finishes | stops at `o4w` (R10) |
| X8 | conflict stop resolved to HEAD, last line (flat and `-i`): `continue()` | leaves `MERGE_MSG`; removes `REBASE_HEAD` | `MERGE_MSG` gone, `REBASE_HEAD` left (R14) |
| X9 | `reword oc` conflict stop, mid-todo: `skip()` / clean `continue()` | leaves `MERGE_MSG` | nothing left |
| X10 | single `cherry-pick` conflict, resolved and staged: `commit({ message: '' })` | author = the current identity and clock | `oa`'s author (`1700000000`); reflog `commit (cherry-pick): oa` in both |

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| G-a `-i` commits a pick that became empty (the brief) | E1, E7, E8, E11, R13 | `rebase.ts` `produceOnto` | **Fold** (the brief) |
| G-b No `status` class check at the empty stop | C1–C3 | the new stop | **Fold** (the brief) |
| G-c An all-`pick` `-i` resume goes through the flat loop, which always drops | X7, R10, R11 | `rebase.ts` `advanceFlat` / `replayOne` via `continueStop`, `rebaseSkip`, `retryRescheduledPick` | **Fold** (lesson 028; D-2: the change makes the stop, and its resume inherits the flat loop's drop) |
| G-d Clean `continue` and interactive `skip` leave `MERGE_MSG`, and the empty stop's `CHERRY_PICK_HEAD` | X1, X5, X6, X8, X9 | `commitResolution`, `rebaseContinueInteractive`, `concludeStopCommit`, `rebaseSkipInteractive` | **Fold** (D-5: functions the change edits to clear `CHERRY_PICK_HEAD`; the conflict stops' `MERGE_MSG` is the same line) |
| G-e `commit` at a rebase stop writes `commit (cherry-pick)` and the current author | X4, X10, R5 | `commit.ts` `commitReflogMessage`, author resolution | **Fold** (D-2: the stop newly makes `commit({ allowEmpty })` at a tsgit-started stop reachable. git's own advice names that call. The author half is shared with the cherry-pick consumer, so it gets an interop pin per consumer) |
| G-f `REBASE_HEAD` deleted at finish; git deletes it only when the next line starts | R14, X8 | `rebase-state.ts` `clearRebaseState`; `repo-state.ts` `PENDING_MARKERS` | **Fold** under D-2 (the last-line empty-stop rows inherit it). How far it reaches is DC-5 |
| G-g A fixup/squash that empties the group commit is committed | F1–F3 | `rebase.ts` `meldGroupMember` | **DC-4**: same family, but a seam this change does not edit, so no doctrine settles it |
| G-h `diff.algorithm` refused before HEAD detaches | C4 | `rebaseRun` gate vs. the pick-time merge config | **IMPACT** (outside this seam) |

Rows 32.95 (empty revert `MERGE_MSG`) and 32.96 (`cherryPick({ allowEmpty })`) stay out. Their
loci (`revert.ts`, `cherry-pick.ts`) are untouched. G-e changes `commit.ts` only. Its
cherry-pick consumer pin (X10) is a conflict resolution, not an empty pick.

### Code map (names, not line numbers)

| Where | Symbol (current) | Role today → after |
|---|---|---|
| `src/application/commands/rebase.ts` | `RebaseResult` (`rebased`, `up-to-date`, `conflict`, `stopped`) | gains `{ kind: 'empty'; commit: ObjectId; remaining: number }` (DC-1) |
| same | `ReplayOutcome`, `replayOne(ctx, source, cData, ourId, reflogAction)` | the empty test moves into a shared `becameEmpty(ctx, outcome, cData)` |
| same | `Produced`, `produceOnto(ctx, inst, cData, head, reflog)` | gains `{ kind: 'empty' }`, returned when `becameEmpty` |
| same | `Step`, `stepPick`, `stepEdit`, `stepReword` | `Step` gains `{ kind: 'empty' }`. The three steps already forward any non-`committed` `Produced` |
| same | `replayStep(ctx, line, replay)` | new arm: `empty` → `stopOnEmptyPick` |
| same | `stopOnStepConflict`, `stopForEdit`, `stoppedLineFields`, `persistInteractiveStop`, `remainingAfter` | reused by the new `stopOnEmptyPick(ctx, line, replay)` |
| same | `ReplayContext` (`redundantCommits?` = the file a start writes) | gains a required `onEmpty: RedundantCommitPolicy` (what the loop does) |
| same | `startReplay` | `onEmpty: 'drop'` |
| same | `replayContextOf(state)` (sync), called by `continueStop`, `rebaseSkip`, `retryRescheduledPick` | takes the policy read from disk (DC-2) |
| same | `advanceFlat` `case 'empty'` | `drop` → as today; `stop` → new `stopOnEmptyFlat(ctx, rc, index, flat)` via `persistStop` |
| same | `persistStop` | unchanged: a non-merge stop already writes `mergeMsg: message` |
| same | `commitResolution` (clean branch: `dropPendingMerge` only with `MERGE_HEAD`) | the clean branch always clears `MERGE_MSG` and `CHERRY_PICK_HEAD`; `MERGE_HEAD` only when present (G-d) |
| same | `concludeStopCommit` (`AUTO_MERGE`, `MERGE_MSG`) | also clears `CHERRY_PICK_HEAD` |
| same | `rebaseContinueInteractive` (`concludeStopCommit` only when HEAD moved) | the clean path clears `MERGE_MSG` and `CHERRY_PICK_HEAD` too |
| same | `rebaseSkipInteractive` | runs `removeBranchState(ctx, 'silent')` after the reset, as the flat `rebaseSkip` does |
| same | `meldGroupMember` | DC-4 only |
| `src/application/commands/internal/rebase-state.ts` | `RedundantCommitPolicy = 'drop' \| 'stop'`, `writeRebaseStop`, `clearRebaseState` | new `readRedundantCommitPolicy(ctx)`: `drop_redundant_commits` present → `drop`, else `stop`. `clearRebaseState` stops deleting `REBASE_HEAD`; the per-line start deletes it (G-f) |
| `src/application/commands/internal/cherry-pick-state.ts` | `writeCherryPickHead`, `readCherryPickHead`, `clearCherryPickHead` | reused |
| `src/application/commands/internal/original-empty.ts` | `isOriginallyEmpty(ctx, data)` | reused by `becameEmpty` |
| `src/application/primitives/internal/diff-config-gate.ts` | `assertDiffConfigValid(ctx, 'status')` | called by both new stops, after the state is written |
| `src/application/commands/internal/replay-sequence.ts` | `finishReplayStop` | the precedent (persist, then the `status` check); not changed |
| `src/application/commands/internal/branch-state.ts` | `removeBranchState`, `removeCommittedState` | reused |
| `src/application/commands/commit.ts` | `commitReflogMessage(message, parentId, mergeHead, cherryPickHead)`, `readPendingMarkers`, author resolution (`resolveAuthor(buildResolverInput(opts.author, configUser))`) | `commit (rebase): <subject>` when `CHERRY_PICK_HEAD` and `rebase-merge/` exist. With `CHERRY_PICK_HEAD` and no explicit `opts.author`, the author is the picked commit's (G-e) |
| `src/domain/reflog/reflog-messages.ts` | `commitCherryPickReflog` | new `commitRebaseReflog(subject)` |
| `src/application/commands/pull.ts` | `PullResult.rebase: RebaseResult` | widened by DC-1 (type only: a flat rebase never stops empty) |
| `reports/api.json` | `RebaseResult` | regenerated |

Tests to extend: `test/unit/application/commands/rebase.test.ts` (507 rows; the interactive
`describe` blocks), `test/unit/application/commands/internal/rebase-state.test.ts`,
`test/unit/application/commands/commit.test.ts`, `test/unit/domain/reflog/` (the new
message). Interop: new `test/integration/rebase-empty-pick-stop-interop.test.ts`, which reuses
`makePeerPair`, `runGit`/`runGitEnv`, `FIXED_DATE` and the `stopMarkers` shape of
`rebase-interop.test.ts`.

### Constraining ADRs, doctrine, lessons

- ADR-226 (prime directive). ADR-249: the stop is a result kind with `commit` and `remaining`,
  never git's advice text.
- ADR-1297 and `finishReplayStop`: an empty stop runs the `status` class check where git's
  `commit` child dies, after the stop state is written (C1).
- ADR-1287 / ADR-1294 / D-6: an added optional member is `feat`. A widened exported output
  union is `feat!` (ADR-1294: a consumer's exhaustive `switch` stops compiling).
- ADR-1170 (filing bar): this run closes 32.93. G-g and G-h are put to the user, not filed.
- DOCTRINE: D-2 (G-c, G-e, G-f), D-5 (G-d), D-6 (DC-1), D-8 (the `status` check validates only
  keys tsgit reads, already true of the class). D-3: no returning method starts throwing,
  because `rebase.run` already throws config refusals. D-4: no data-destroying arm. D-7: no new
  hot-path work, only one oid compare per pick. The parent-tree read runs only when the trees
  are equal.
- Lessons: 033 (re-pinned above; the fixture correction is recorded), 028 (every resume path:
  R10–R13, X7), 011 (no call-count spies), 065 (matrix C, one row per key class).

## Requirements

- **R1** A `pick`, `reword` or `edit` line whose clean merge leaves HEAD's tree, and whose commit
  was not empty by origin, stops: `{ kind: 'empty', commit: <source>, remaining }`. HEAD stays
  detached at the last good commit and the branch does not move (E1, E7, E8, E11).
- **R2** The stop writes git's E1 files byte for byte: the `writeRebaseStop` set with
  `message` = `MERGE_MSG` = the commit's message, no `amend`, plus `CHERRY_PICK_HEAD`,
  `REBASE_HEAD` and `AUTO_MERGE`.
- **R3** After R2, the stop runs `assertDiffConfigValid(ctx, 'status')`. A refusal throws over
  the written state (C1–C3).
- **R4** `squash`/`fixup` members and commits empty by origin keep today's behaviour (E9, E10,
  E12, E13).
- **R5** The flat loop reads the policy git reads. A start writes `drop`; a resume reads
  `drop_redundant_commits` and stops when it is absent (R10–R12, X7). Flat `rebase`, `pull
  --rebase` and `--rebase-merges` keep dropping.
- **R6** Continue, skip and abort on the empty stop match R1–R4 and R8–R9, `post-rewrite` stdin
  included. A clean continue and every skip leave neither `MERGE_MSG` nor `CHERRY_PICK_HEAD`.
  A committing continue clears `CHERRY_PICK_HEAD` (X1, X5, X6, X9).
- **R7** `commit` with `CHERRY_PICK_HEAD` present and no explicit author takes the picked
  commit's author. Inside a rebase it logs `commit (rebase): <subject>` (R5, X4, X10).
- **R8** `REBASE_HEAD` survives the finish of a rebase whose last line stopped (R14, X8).
- **R9** Both tools resume each other's empty stop (X rows, plus the reverse direction).
- **R10** Ledger and backlog: tick 32.93. Add no ledger row unless a DC parks a gap.

## Design

### 1. One empty test

```ts
/** git's redundant-commit test: the clean merge left HEAD's tree, and the commit was not empty to begin with. */
const becameEmpty = async (
  ctx: Context,
  outcome: { readonly mergedTree: ObjectId; readonly oursTree: ObjectId },
  cData: CommitData,
): Promise<boolean> =>
  outcome.mergedTree === outcome.oursTree && !(await isOriginallyEmpty(ctx, cData));
```

`replayOne` and `produceOnto` both call it. The fast-forward branch (`parents[0] === head`)
is never empty by merge, and git keeps it too (E12 when `oe` sits on HEAD).

### 2. Interactive stop

```ts
// produceOnto, after `if (outcome.kind !== 'clean') return outcome;`
if (await becameEmpty(ctx, outcome, cData)) return { kind: 'empty' };

// replayStep
if (step.kind === 'empty') return { stop: await stopOnEmptyPick(ctx, line, replay) };

const stopOnEmptyPick = async (ctx, line, replay): Promise<RebaseResult> => {
  const { message } = line.cData;
  await persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, message),
    rewritten: replay.rewritten,
    mergeMsg: message,
  });
  await concludeEmptyStop(ctx, line.inst.oid);
  return { kind: 'empty', commit: line.inst.oid, remaining: remainingAfter(line) };
};

/** What git adds over a conflict stop when a pick comes out empty: CHERRY_PICK_HEAD, then the commit child's status pass. */
const concludeEmptyStop = async (ctx: Context, source: ObjectId): Promise<void> => {
  await writeCherryPickHead(ctx, source);
  await assertDiffConfigValid(ctx, 'status');
};
```

`stepReword` resolves its message before it produces. On the empty arm the message is
dropped, as git's is: `message` holds the original (E7). `AUTO_MERGE` stays as the clean merge
wrote it. The next line's `removeAutoMerge` or the resume handles it.

### 3. Flat loop policy (DC-2 option A)

```ts
interface ReplayContext extends FinishSides {
  // …
  /** What a pick that comes out empty does: git's start writes `drop`, `-i` writes nothing (`stop`). */
  readonly onEmpty: RedundantCommitPolicy;
}

case 'empty':
  if (rc.onEmpty === 'drop') { await removeAutoMerge(ctx); return undefined; }
  return stopOnEmptyFlat(ctx, rc, index, flat);
```

`stopOnEmptyFlat` reads the line's `cData`. It calls
`persistStop(ctx, rc, index, { source, cData, message: cData.message }, flat.rewritten)`, then
`concludeEmptyStop`, and returns the `empty` result. `replayContextOf` gains a `policy`
parameter. Its three callers await `readRedundantCommitPolicy(ctx)` first. The interactive loop
needs no policy, because only `-i` reaches it and tsgit has no `empty` option (DC-3).

### 4. Resume cleanup (G-d)

- `concludeStopCommit` = `removeAutoMerge` + `clearMergeMsg` + `clearCherryPickHead`.
- `commitResolution`, clean branch: `clearMergeMsg` + `clearCherryPickHead` always, and
  `MERGE_HEAD` only when present. `MERGE_MODE` stays, as today.
- `rebaseContinueInteractive`: on the clean path (`resumeHead === currentHead`), clear
  `MERGE_MSG` and `CHERRY_PICK_HEAD`. Do not touch `AUTO_MERGE`: whether git's clean continue
  removes it before the next line is pinned at implementation (it only shows on a last-line
  stop, R14).
- `rebaseSkipInteractive`: `removeBranchState(ctx, 'silent')` after
  `protectedResetWorktreeToCommit`, before either branch.
- `rebaseAbort`: already clean (X3).

### 5. `commit` at a rebase stop (G-e, D-2)

- `readPendingMarkers` already reads `cherryPickHead`. Add `rebaseInProgress` (the
  `rebase-merge/` directory exists).
- `commitReflogMessage`: `mergeHead` → merge label. `cherryPickHead` with `rebaseInProgress` →
  `commitRebaseReflog`. `cherryPickHead` alone → `commitCherryPickReflog`. Otherwise the plain
  label. Pin at implementation: the `rebase-apply` and `sequencer/` variants of git's choice.
- Author: when `cherryPickHead !== undefined` and `opts.author === undefined`, the author is
  `readCommitData(ctx, cherryPickHead).author`. The committer is still the current identity
  (R5, X10).

### 6. `REBASE_HEAD` lifetime (G-f, D-2)

`clearRebaseState` keeps `rebase-merge/` removal and drops `deleteRootRef(REBASE_HEAD)`. Each
replayed line deletes it where it removes `AUTO_MERGE` (`replayInstruction`, the `replayFrom`
loop), so a stop in the middle of the todo is cleared by the next line, as R1 shows. `abort`
deletes it explicitly (R3), since `endRebaseState` is the only caller of `clearRebaseState`.
Pin at implementation, one row each: a flat run without a stop (no `REBASE_HEAD` ever
written), a last-line conflict stop (X8), and a last-line edit stop.

Ripple: `assertNoPendingOperation` (`repo-state.ts` `PENDING_MARKERS`) treats `REBASE_HEAD` as
"rebase in progress". A `REBASE_HEAD` left after the finish would then make every later
`merge`, `cherry-pick`, `revert` and `rebase` refuse. git detects a rebase by its state
directory, and its `merge` after R14 runs. So the rebase marker becomes the `rebase-merge/`
directory, plus `rebase-apply/` if tsgit already treats it as one (check at implementation).
That covers every consumer of `assertNoPendingOperation`, each with one unit row. Interop pin:
R14 followed by `merge`, which git accepts.

### 7. Public API and breaking classification

- `RebaseResult` gains `empty` (DC-1 A). `PullResult` widens through it. `reports/api.json`
  regenerates. Per ADR-1294 that is `feat(rebase)!:`.
- G-c, G-d, G-f, and G-e's reflog and author: verdict or value changes only (D-6) →
  `fix(rebase):` / `fix(commit):`.

### 8. Size and perf

- Added: `becameEmpty` (moved, not new), two stop helpers, one policy reader, one reflog
  builder, about 6 cleanup calls. Expected bundle growth is ~0.3–0.5 kB gzipped. The caps sit
  within ~100 B, so raise them once after review on a clean build (`rm -rf dist .wireit`) in a
  `chore(size)` commit.
- Perf: one oid compare per interactive pick, as the flat path already pays. No bench row
  (D-7 not triggered).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | How the stop is returned | A: new kind `{ kind: 'empty'; commit; remaining }` (cherry-pick's shape), `feat(rebase)!` · B: `stopped` plus an optional `reason: 'edit' \| 'empty'`, `feat` without `!` · C: `conflict` with an empty `conflicts` list | A | git's state is different, and B misleads callers: at an edit stop HEAD *is* the replayed commit, while at an empty stop no commit exists. Today's `stopped` callers would amend the wrong commit. C says "resolve conflicts" when there are none. A matches `CherryPickResult`'s `empty`. ADR-1294 already rules a widened output union `!` |
| DC-2 | How a resumed flat loop learns the policy | A: read `drop_redundant_commits` presence (the file git reads), into `ReplayContext.onEmpty` · B: route any state without the file through the interactive loop · C: a tsgit-only marker file | A | A is git's own model, and cross-tool resumes (X7) only work through the file git writes. B would push flat `--rebase-merges` resumes (`label`/`reset`/`merge` lines) into a loop that cannot run them. C breaks cross-tool resume |
| DC-3 | Expose `--empty=drop\|keep\|stop` | A: no option. `-i` always stops, flat always drops (git's defaults) · B: `empty` on interactive runs only · C: `empty` on both | A | Nobody asked for it, and the brief is the default behaviour. E3, E4 and E6 are pinned here if a caller asks later. B and C add surface and size this fix does not need |
| DC-4 | G-g: a fixup/squash that empties its group (F1–F3) | A: fold here. `meldGroupMember` stops with git's F1 state (staged index, `amend`, the group files, `MERGE_MSG`) and returns `empty` for the member. `continue` amends allowing empty (F2), `skip` keeps (F3) · B: one ledger row in `docs/known-divergences.md` (data integrity, so above the ADR-1170 bar: ask before filing) · C: an IMPACT line only | A | Same family and impact as 32.93: tsgit writes an empty commit where git stops. It also reuses the result kind DC-1 adds. No doctrine forces it (a seam this change does not edit), so the user decides. Cost: about one implementation part and 3 interop rows. Pin squash's variant at implementation |
| DC-5 | Reach of G-f (`REBASE_HEAD` lifetime) | A: the whole rule (deleted per line, kept at finish) for every stop kind, one pin per consumer (D-2) · B: only the empty stop's finish · C: ledger | A | D-2's second trigger: the new last-line rows inherit the shared finish's divergence, and a rule split by stop kind is not git's. Cost: one more pin each for the conflict and edit stops, plus the pending-marker ripple of §6 (the rebase marker moves from `REBASE_HEAD` to `rebase-merge/` for every `assertNoPendingOperation` consumer). Choose C if that ripple is judged out of proportion: it parks a cosmetic leftover ref, not data |

### Settled by doctrine, not candidates

| Point | Settled by |
|---|---|
| `status` check after the state is written (C1–C3) | brief, ADR-1297, the `finishReplayStop` precedent |
| G-c: the flat resume keeps the `-i` policy | D-2 (a row this change makes reachable), lesson 028 |
| G-d: clear `MERGE_MSG` (conflict stops too) and `CHERRY_PICK_HEAD` on clean continue and on skip | D-5 (functions this change edits) |
| G-e: `commit (rebase)` label and the picked commit's author, pinned for both the rebase and cherry-pick consumers | D-2 |
| `fix` for verdict changes, `!` only for the union | D-6, ADR-1294 |
| No perf gate | D-7 not triggered |
| 32.95 / 32.96 out of scope | brief; loci untouched |

## Test strategy

### Unit (red first)

- `rebase.test.ts`, interactive block, one row per verb (`pick`, `reword`, `edit`, first line):
  returns `empty` with `commit`/`remaining`; HEAD unchanged; the branch ref unchanged; no `amend`;
  `CHERRY_PICK_HEAD` and `MERGE_MSG` written; message = the original message (the `reword` row
  passes a new message and asserts it is not used).
- Guard isolation (mutation): a tree-equal **originally empty** commit is committed; a tree that
  differs is committed; the fast-forward of an originally empty commit is kept.
- `status` refusal: `status.renames = bogus` throws `CONFIG_BAD_BOOLEAN_VALUE` with
  `key: 'status.renames'`, and the stop files exist afterwards (try/catch with assertions on
  `.data`). One row each for `status.renamelimit` and `diff.ignoreSubmodules`.
- Flat policy: a flat state with `drop_redundant_commits` drops on continue; an all-`pick` `-i`
  state without the file stops; a rescheduled retry follows the file. `readRedundantCommitPolicy`
  gets both rows in `rebase-state.test.ts`.
- Cleanup: clean continue (flat and interactive) and interactive skip remove `MERGE_MSG` and
  `CHERRY_PICK_HEAD`; a committing continue removes `CHERRY_PICK_HEAD`.
- `commit.test.ts`: the reflog label for each marker combination; the author from
  `CHERRY_PICK_HEAD`; an explicit `opts.author` wins.
- `REBASE_HEAD`: kept after the finish of a last-line stop; deleted when the next line starts.

### Interop (`test/integration/rebase-empty-pick-stop-interop.test.ts`)

Peer pair per row, fixture as in Context, `FIXED_DATE` on both tools. git's todo comes from a
`GIT_SEQUENCE_EDITOR` script file, and tsgit's from the same instructions.

| Row | Pins | Assert (both tools) |
|---|---|---|
| I1 | E1 | tsgit `empty`; every E1 file byte-equal (oid-normalised where the committer differs); HEAD, branch, reflog |
| I2 / I3 / I4 | E7 / E8 / E11 | as I1, `done`'s last verb, no `amend`, no `rewritten-list` (I4) |
| I5 / I6 | E9, E10 / E12 | no stop; tree and commit count (regression pins) |
| I7 / I8 / I9 | R1 / R2 / R3 | final log, `post-rewrite` stdin, no leftover marker |
| I10 | R4 | `o2'` tree, author, reflog `rebase (continue): o2` |
| I11 | R5 / X4 | tsgit `commit({ message: '', allowEmpty: true })` then `continue`: reflog `commit (rebase): o2`, author equal to git's |
| I12 | R9 | squash after the stop: `post-rewrite amend` and `rebase` stdin |
| I13 / I14 / I15 | R10 / R11 / R13 | each resume path stops at the next empty pick |
| I16 | R12, E5 | flat runs still drop |
| I17 | C1–C3 | tsgit throws the config error with git's key; state equal to git's; a following `continue` succeeds |
| I18 | X rows | git starts and tsgit resumes, and the reverse: continue, skip, abort |
| I19 | R14, X8 | `REBASE_HEAD` after a last-line finish: empty, conflict, and edit stop rows (DC-5 A) |
| I20 | X9 | `MERGE_MSG` after interactive conflict skip and clean continue |
| I21 | X10 | cherry-pick conflict resolved, then `commit`: author equal to git's |
| I22 | R15 | `merge` at the stop refuses with the cherry-pick-in-progress code (expected green: tsgit's marker order already puts `CHERRY_PICK_HEAD` first) |
| I23–I25 | F1–F3 | only if DC-4 = A |

Each guard row is shown to fail in a throwaway copy with the old behaviour restored, one at a
time.

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `rebase.ts`, `rebase-state.ts` and
`commit.ts` with their eponymous suites. Both conjuncts of `becameEmpty`, the `onEmpty` branch,
and each cleanup call need their own isolated rows.

## Out of scope

- 32.95 and 32.96 (brief).
- `--empty` / `--keep-empty` options (DC-3 A).
- git's editor at a committing continue (R8): tsgit has no editor and commits the stop's
  `message`, which matches git under `GIT_EDITOR=true`, the interop convention.
- `cherry-pick` and `revert` run at a rebase empty stop: git's `revert HEAD` succeeds and
  removes `CHERRY_PICK_HEAD`, and `cherry-pick <c>` reports "now empty". This is a hunch, not
  probed on tsgit. To prove it: `cherryPick.run` / `revert.run` at a git-made E1 stop vs. git,
  then compare exit and markers.
- G-h (C4): IMPACT, below.
