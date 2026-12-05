<!-- cspell:ignore hookc noff -->
# Design — sequencer-pick-commit-hooks

> Brief: backlog 32.106. git's sequencer commits every pick, and the recreated two-parent
> `merge -C` under `--rebase-merges`, through its commit path, which runs
> `prepare-commit-msg .git/COMMIT_EDITMSG message` and then `post-commit` once per commit. tsgit's
> `commitPick` (`src/application/commands/rebase.ts`) and `recreateTwoHead` → `commitMerge`
> (`src/application/commands/internal/rebase-merges-steps.ts`) run no hook, so a caller's hook
> runs 0 times where git runs it 4 times (plain) or 5 times (`-r`).
>
> Status: accepted. DC-1..DC-5 ratified by the user as recommended (A each); ADRs 1324–1329.

## Context

### Pinning setup

Every git row ran on git 2.56.1 (the `git` on `PATH`, the version CI pins; macOS APFS, arm64) in
a `mktemp -d` throwaway with every `GIT_*` scrubbed, `HOME` isolated, `GIT_CONFIG_NOSYSTEM=1`,
`commit.gpgsign=false`, fixed author and committer dates (`1700000000 +0000`) and
`GIT_EDITOR=true`. Interactive rows used a `GIT_SEQUENCE_EDITOR` script that `sed`s line 2 of
git's todo. Each hook was a recorder (`echo "<hook> $*" >> .git/probe-hooks.log`) followed by the
row's body. tsgit ran on main ba5d3e82 (this branch has no code change) through the transpile hook,
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`,
calling `rebaseRun(createNodeContext({ workDir }), …)` on a twin of the same fixture with the same
recorder hooks. The probe scripts live in the session scratchpad (`<scratchpad>/pin`,
`<scratchpad>/pin2`), not in the repository.

Fixture **F** = `forked()` of `rebase-merges-interop`, shell form: `main`: `base`; `topic` off
`base`: `c1`, `c2`; `side` off `c2`: `y`; `topic` merges `side` with `--no-ff -m "Merge side"`,
then `c3`; `main` gains `u1`. Rebase from `topic` onto `main`. Plain and `-i` todos are
`c1, c2, y, c3`; the `-r` todo is `c1, c2, label branch-point, y, label side, reset
branch-point, merge -C <Merge side> side, c3`.

### Lesson 033 re-pin: the entry holds, with three corrections

tsgit main fires nothing on any pick (T1–T6). git fires the pair on every pick and on the
two-parent `merge -C` (P1–P3). The entry's account is right on counts. It needs three
corrections, all pinned below:

1. **Cleanup.** The entry says "run the `--continue` pair". The `--continue` helper
   `commitResolutionMessage` strips comments; a pick keeps the hook's text verbatim unless
   `commit.cleanup` says otherwise (M1–M7). It is not byte-faithful here.
2. **`COMMIT_EDITMSG`.** A pick writes it only when a `prepare-commit-msg` hook exists (E1–E4).
   The two-parent `merge -C` writes it always (E5). tsgit's `applyCommitMessageHooks` writes the
   file whenever a runner is wired (`createNodeContext` wires one by default), before it knows if
   the hook exists.
3. **Scope.** `fixup` and `squash` melds fire the same pair (I3, I4). The entry names picks and
   `merge -C` only (DC-5).

### Pinned matrix P — which hooks fire, and when

All four commit hooks (`pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`) installed
as recorders.

| Row | Run | git 2.56.1 | tsgit main |
|---|---|---|---|
| P1 | `rebase main` | `prepare-commit-msg .git/COMMIT_EDITMSG message`, `post-commit`, ×4 (one pair per pick, `pcm` first) | nothing (T1) |
| P2 | `rebase -r main` | the same pair ×5: 4 picks + the two-parent `merge -C` | nothing (T2) |
| P3 | `rebase -i main`, all `pick` | the same pair ×4 | nothing (T3) |
| P4 | any of P1–P3 | no `pre-commit`, no `commit-msg` | — |
| P5 | `rebase -i HEAD~1` on `main`, the pick fast-forwards | no hook | no hook |
| P6 | `post-commit` exits 1 (session pin G) | ignored: exit 0, 4 `post-commit` lines, rebase completes | — |
| P7 | `post-commit` installs a `prepare-commit-msg` after the first pick | pick 1: `post-commit`; picks 2–4: `prepare-commit-msg … message`, `post-commit`. git looks the hook up on every pick | — |

### Pinned matrix I — interactive verbs that share the pick path

| Row | Todo (line 2 changed) | git 2.56.1 hook log | tsgit main |
|---|---|---|---|
| I1 | `reword c2` | `pcm message`/`post-commit` for c1, then for c2's pick step, then the amend's `pre-commit`, `pcm … commit HEAD`, `commit-msg`, `post-commit` (ADR-1319), then the pair for y, c3 | only the amend's four (T5) |
| I2 | `edit c2`, then `--continue` with nothing changed | run: the pair for c1 and c2 (the edit's pick), then stop; continue: the pair for y and c3 | nothing (T6) |
| I3 | `fixup c2` | the pair ×4: c1, the fixup meld, y, c3 | nothing (T4) |
| I4 | `squash c2` | the pair ×4: c1, the squash meld, y, c3 | — |

### Pinned matrix M — the message the commit gets

`prepare-commit-msg` appends `\n# hookc\nadded  \n\n` (a comment line, trailing blanks and a
trailing empty line) unless the row says otherwise.

| Row | Run, `commit.cleanup` | Commit message bytes |
|---|---|---|
| M1 | plain, unset | `c3\n\n# hookc\nadded  \n\n`: verbatim, no cleanup (session pin D) |
| M2 | `-r`, unset: the merge commit | `Merge side\n\n# hookc\nadded  \n\n`: verbatim |
| M3 | plain, `strip` | `c3\n\nadded\n` |
| M4 | plain, `whitespace`; also `scissors` | `c3\n\n# hookc\nadded\n` |
| M5 | plain, `verbatim`, `default`, `bogus`, `STRIP` | verbatim as M1, exit 0 (unknown values fall back to no cleanup) |
| M6 | `-r`, `strip` / `whitespace` / `verbatim`: the merge commit | `Merge side\n\nadded\n` / `Merge side\n\n# hookc\nadded\n` / verbatim |
| M7 | plain, no hook, `strip`, on a commit whose message is `c4\n\n# kept comment\n` | `c4\n`. tsgit keeps the comment (T7) |
| M8 | `pcm` truncates the file to empty, plain and `-r` | commits with an empty message, exit 0. Reflog lines `rebase (pick):` and `rebase (merge):`, trailing space trimmed |
| M9 | `pcm` rewrites line 1 to `NEW <subject>`, `-r` (session pin E) | commits and reflog carry it: `rebase (pick): NEW c1`, `rebase (merge): NEW Merge side`, `rebase (pick): NEW c3` |
| M10 | fixup meld (I3 + M1's hook) | `c1\n\n# hookc\nadded  \n\n\n# hookc\nadded  \n\n`: the pick's hooked message, then the meld's hook appends again, verbatim |
| M11 | squash meld (I4 + M1's hook) | `c1\n\nadded\n\nc2\n\nadded\n`: the squash template, editor-cleaned (strip) |

### Pinned matrix E — `COMMIT_EDITMSG`

| Row | Hooks installed | Run | `COMMIT_EDITMSG` afterwards |
|---|---|---|---|
| E1 | none (session pin C) | plain | `u1\n`, the fixture's last `git commit`. Not written |
| E2 | `post-commit` only | plain | `u1\n`. Not written |
| E3 | `prepare-commit-msg` without its exec bit | plain | `u1\n`. Not written |
| E4 | `prepare-commit-msg`, `core.hooksPath=''` | plain | `u1\n`. Not written |
| E5 | `post-commit` only; the topic's tip is `Merge side` (c3 dropped) | `-r` | `Merge side\n`. **The two-parent `merge -C` writes it with no `prepare-commit-msg`** |
| E6 | `prepare-commit-msg` | plain | `c3\n`, the last pick's message, written before the hook |

### Pinned matrix R — a refusing `prepare-commit-msg`

The hook exits 1 when line 1 of its file matches the row's subject.

| Row | Run, refused commit | git 2.56.1 |
|---|---|---|
| R1 | plain, `c2` (session pin F) | exit 1; stderr `error: 'prepare-commit-msg' hook failed` and `Could not apply 8ed8054... # c2`. Hook log: `pcm` ×2, **no `post-commit`** for c2. HEAD = c1'. `.git/`: `CHERRY_PICK_HEAD` = `REBASE_HEAD` = c2 + `\n`; `MERGE_MSG` = `c2\n`; `AUTO_MERGE` = the merged tree = the index tree; `COMMIT_EDITMSG` = `c2\n`; `ORIG_HEAD` = the original tip; no `MERGE_HEAD`, no `MERGE_MODE`. `rebase-merge/`: `message` `c2\n`, `author-script`, `patch`, `stopped-sha` c2, `done` (c1, c2), todo (y, c3), `msgnum` 2, `end` 4, `rewritten-list` (c1 → c1' only), **no `amend`**, no `refs-to-delete`. Index stages `c2.txt` (`A`) |
| R2 | `-r`, `Merge side` (session pin H) | exit 1; stderr only `Could not apply dc6a6b8... side # Merge side`. HEAD = c2'. `MERGE_HEAD` = y' (no `\n`); `MERGE_MODE` = `no-ff` (no `\n`); `MERGE_MSG` = `Merge side\n`; `REBASE_HEAD` = `stopped-sha` = the original merge; `AUTO_MERGE` = the index tree; `COMMIT_EDITMSG` = `Merge side\n`; no `CHERRY_PICK_HEAD`; `rewritten-list` = c1 → c1', c2 → c2', y → y', **Merge side → c2' (HEAD)**; `refs-to-delete` = `refs/rewritten/onto`, `refs/rewritten/branch-point`, `refs/rewritten/side` (the `label side` that ran before the merge); `msgnum` 9, `end` 10; no `amend`; todo = `pick c3` |
| R3 | `-i`, `pick c2` | as R1, plus `git-rebase-todo.backup` (a fresh interactive run) |
| R4 | `-i`, `edit c2` / `reword c2`, the hook refusing only source `message` | as R3 for both: HEAD = c1', `CHERRY_PICK_HEAD`, `MERGE_MSG`, index stages `c2.txt`, no `amend` |
| R5 | R1, the hook refusing once and rewriting line 1 to `NEW …` otherwise, then `rebase --continue` | `continue`: pair for c2 (`rebase (continue): NEW c2`), then y, c3. History `NEW c1, NEW c2, NEW y, NEW c3` |
| R6 | R2 the same way, then `rebase --continue` | `continue`: pair for the merge, two parents kept, `rebase (continue): NEW Merge side`; then c3 |

### Pinned matrix S — a hook that stages a file (lesson 072)

The hook stages a new file `z` on its first call only (`echo z > z && git add z`).

| Row | Hook, run | git 2.56.1 |
|---|---|---|
| S1 | `prepare-commit-msg`, plain | exit 0. c1' has no `z` (its tree is written before the hook); c2', y', c3' carry `z`; **no pick refuses** |
| S2 | `prepare-commit-msg`, `-r` | exit 0. c1' has no `z`; c2', y', the merge and c3' carry `z`; no line refuses |
| S3 | `post-commit`, plain | as S1 |
| S4 | `post-commit`, `-r` | as S2 |

git does not run its staged-change check after these two hooks (unlike after an octopus's
`pre-merge-commit`, ADR-1323): the change rides into the next commit.

### Pinned matrix T — tsgit main on F

| Row | Run | tsgit main |
|---|---|---|
| T1 | `rebaseRun({ upstream: 'main' })`, four recorders | `rebased`; no hook log; `COMMIT_EDITMSG` `u1\n` |
| T2 | the same with `rebaseMerges: true` | the same |
| T3 | `interactive`, all `pick` | the same |
| T4 | `interactive`, line 2 `fixup` | the same |
| T5 | `interactive`, line 2 `reword` (`message: 'R\n'`) | only the amend's `pre-commit`, `pcm <abs>/COMMIT_EDITMSG commit HEAD`, `commit-msg <abs>/COMMIT_EDITMSG`, `post-commit` |
| T6 | `interactive`, line 2 `edit` | `stopped`, no hook log |
| T7 | M7's fixture, `commit.cleanup=strip`, plain | the pick keeps `c4\n\n# kept comment\n`; git writes `c4\n` |

Hook file arguments are absolute in tsgit (ADR-067); the interop log helper basenames them.

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| G-1 A pick fires no `prepare-commit-msg` / `post-commit` | P1–P3, I1, I2 vs T1–T6 | `rebase.ts` `commitPick` (flat runner), `produceOnto` (interactive `pick`, `edit`, `reword` step one) | **Fold** (the brief; D-9: a pick recreates a commit) |
| G-2 The two-parent `merge -C` fires neither | P2 vs T2 | `rebase-merges-steps.ts` `recreateTwoHead` → `commitMerge` | **Fold** (the brief; D-9) |
| G-3 A refusing `prepare-commit-msg` on a pick or `merge -C` | R1–R4 | the same sites, `advanceFlat` / `replayStep` `hook-refused` arms | **Fold** (D-9 pins the failing blocking hook; ADR-1320 shapes it). DC-3 |
| G-4 `COMMIT_EDITMSG` written only when the pick's hook exists; always on `merge -C` | E1–E6, P7 | `commit-hooks.ts` `applyCommitMessageHooks` (writes whenever a runner is wired) | **Fold** with G-1, else every pick writes a file git does not. DC-2 |
| G-5 The pick and `merge -C` honour `commit.cleanup` | M1–M7 vs T7 | `commitPick`, `commitMerge` | M7 predates this change, but the locus is the message `commitPick` and `commitMerge` commit, which this change edits: **D-5**. DC-1 |
| G-6 `fixup`/`squash` melds fire the pair | I3, I4, M10, M11 vs T4 | `rebase.ts` `meldGroupMember` | Same behaviour, sibling function. DC-5 |
| G-7 A hook-staged change rides into the next commit, no refusal | S1–S4 | `mergeTreesUnderLock` (keeps staged paths), `refuseDirtyIndexBeforePick` / `stagedRefusal` (armed by octopus only) | **Requirement, pinned in interop.** The gate stays unarmed for these hooks (lesson 072: git does not check after them) |

**Filing bar (ADR-1170).** The run closes 32.106 and files nothing under the recommended DCs. DC-1 B
leaves a ledger row in place of G-5. DC-5 B needs the user's go-ahead to file the meld item.

### Code map (names, not line numbers)

| Where | Symbol (current signature) | Role today → after |
|---|---|---|
| `src/ports/hook-runner.ts` | `interface HookRunner { run(request: HookRequest): Promise<HookResult> }` | gains an optional `find` (DC-2 A) |
| `src/adapters/node/node-hook-runner.ts` | `NodeHookRunner.run`, private `isRunnable(scriptPath)` (stat, `isFile`, exec bits unless Windows) | `find` wraps `isRunnable` |
| `src/adapters/memory/memory-hook-runner.ts` | `MemoryHookRunner(outcomes)`, `run`, `calls` | `find` answers from `outcomes` (mapped ⇒ true) |
| `src/application/primitives/run-hook.ts` | `invokeHook` (private), `runBlockingHook`, `runHook`, `runInformationalHook`, `resolveHooksDir` | gains `hookExists(ctx, name): Promise<boolean>`, built on the same request resolution as `invokeHook` (`assertNoValuelessConfig`, `resolveHooksDir`) |
| `src/application/commands/internal/commit-hooks.ts` | `applyCommitMessageHooks(ctx, message, CommitMessageHookOptions)`, `hookRefusal(run)`, `HookRun<T>`, `MessageCleanup = 'whitespace' \| 'strip'` | gains `applyPickMessageHook(ctx, message)` and `applyEditorMessageHook(ctx, message, edited?)` (§ 2) and a `commit.cleanup` → cleanup function (§ 3) |
| `src/application/commands/internal/commit-message.ts` | `sanitizeMessage(raw, { allowEmpty })` (stripspace), `stripComments(message)` | reused for `strip` / `whitespace` |
| `src/application/primitives/config-read.ts` | `ParsedConfig.commit?: { gpgSign?: boolean }` | gains `cleanup?: string` (DC-1 A) |
| `src/application/commands/rebase.ts` | `replayOne(ctx, source, cData, ourId, { reflogAction, onEmpty }): Promise<ReplayOutcome>`; `commitPick(ctx, tree, cData, ourId, reflogAction): Promise<ObjectId>` | `commitPick` runs the hook pair; `replayOne` returns `{ kind: 'hook-refused', error }` |
| same | `advanceFlat` `case 'hook-refused'` → `stopOnConflict(ctx, rc, at, [], rewritten)` then throw | today only an octopus reaches it. A pick must not take `conflictMergeMsg` (it would add `\n# Conflicts:\n`): § 4 |
| same | `stopOnEmptyFlat` + `concludeEmptyStop(ctx, source)` (`writeCherryPickHead`) | the pattern for the pick refusal stop (R1) |
| same | `produceOnto(ctx, inst, cData, head, reflog: string, onEmpty): Promise<Produced>`; `stepPick`, `stepEdit`, `stepReword`; `Produced`, `Step` unions | `reflog` becomes a subject → line builder (the subject comes from the hooked message, M9); `Produced` gains `hook-refused` |
| same | `replayStep` (`step.kind === 'hook-refused'` → `stopOnHookRefusal`: reword amend shape, HEAD = the pick); `stopOnStepConflict(ctx, line, replay, conflicts)` | a pick-step refusal takes a new arm: `stopOnStepConflict`'s shape with the plain message, plus `CHERRY_PICK_HEAD` (R3, R4) |
| same | `meldGroupMember` (`commitAndAdvance` with the joined message) | DC-5 |
| same | `commitResolutionMessage` (`cleanup: 'strip'`), `commitStoppedResolution` | unchanged: `continue` after R1/R2 already fires the pair (R5, R6; ADR-1321) |
| `src/application/commands/internal/rebase-merges-steps.ts` | `recreateTwoHead(ctx, step)`; `commitMerge(ctx, step, tree, merged, reflog: string, message?)`; `twoHeadReflog(step)`; `persistMergeStop(ctx, theirs, message)`; `MergeStepOutcome` (already has `hook-refused`) | the two-head arm runs the pair; a refusal writes `persistMergeStop` and returns `hook-refused`; the reflog subject comes from the hooked message |
| `src/domain/reflog/reflog-messages.ts` | `rebasePickReflog(subject, action)`, `rebaseMergeReflog(subject, action)`, `rebaseEditReflog`, `rebaseRewordReflog` | unchanged; `sanitizeReflogMessage` already trims the empty-subject space (M8) |

Tests to extend: `test/unit/application/commands/internal/commit-hooks.test.ts`,
`test/unit/application/primitives/run-hook.test.ts`, `test/unit/adapters/node/node-hook-runner.test.ts`,
`test/unit/adapters/memory/memory-hook-runner.test.ts`, `test/unit/application/commands/rebase.test.ts`,
`test/unit/application/commands/rebase-merges.test.ts`,
`test/unit/application/commands/internal/rebase-merges-steps.test.ts`. Interop:
`test/integration/rebase-merges-interop.test.ts` (`forked()`, `setUp`, `state()`, `rebaseBoth`,
`DATED_ENV`), `test/integration/rebase-interop.test.ts` (`startBoth`, `gitRebaseStep`,
`tsgitStep`, `gitRebaseTodo`), hook helpers in `test/integration/rebase-hook-log.ts`
(`installHookLog`, `readHookLog`, `truncateHookLog`, `setHookFlag` with `fail` / `rewrite` /
`stage` / `empty`, `clearHookFlags`).

### Constraining ADRs, doctrine, lessons

- ADR-226 (commits, reflogs, state files byte for byte); ADR-249 (no rendered output involved;
  the `RebaseResult` shape does not change).
- ADR-067: hook file arguments are absolute. ADR-300: no new hook name (`prepare-commit-msg` and
  `post-commit` exist). ADR-301: `post-commit`'s exit code is ignored (P6).
- ADR-1319: the group re-commit and the reword amend already fire; the pick path was deferred
  here. ADR-1320: a hook refusal in the sequencer writes git's stop, then throws `HOOK_FAILED`.
  ADR-1321: `continue` fires the pair for every stop kind (R5, R6 need no new code). ADR-1322:
  `COMMIT_EDITMSG` holds the message without git's editor template. ADR-1323: the staged-change
  gate after an octopus.
- D-3 (a refusing hook turns returning calls into throwing ones: `!`), D-5 (G-5), D-6, D-7
  (the per-pick hook lookup is work git does and main skips), D-9 (picks and `merge -C` fire
  git's hooks; a failing blocking hook is pinned).
- Lessons 033 (above), 069 (each next-line kind after a refusal: planning re-pins R1 with a
  `reset`/`label`/`merge` next), 072 (S1–S4: the staged-change gate stays unarmed; the hook
  lookup runs per pick, P7), 073 (`state()` gains `CHERRY_PICK_HEAD`, `COMMIT_EDITMSG` and the
  staged index), 028 (cross-tool resume rows), 011 (no call-count spies: assert hook logs and
  files).

## Requirements

- **R1** (P1–P3, I1, I2) Every pick that creates a commit (flat runner; interactive `pick`, the
  pick step of `edit` and `reword`) runs, after its clean merge and before the commit: a lookup
  of `prepare-commit-msg`; when it exists, `COMMIT_EDITMSG` ← the original message, then
  `prepare-commit-msg <gitDir>/COMMIT_EDITMSG message`, then the file read back as the message.
  It then commits the **pre-hook merged tree** (S1) with that message cleaned per `commit.cleanup`
  (R4), moves HEAD with the reflog subject of the committed message, and fires `post-commit`
  (exit code ignored). No `pre-commit`, no `commit-msg` (P4).
- **R2** (P5) A pick that fast-forwards fires nothing and writes no `COMMIT_EDITMSG`.
- **R3** (P2, E5) The two-parent `merge -C` that creates a commit writes `COMMIT_EDITMSG` ← the
  original message **whether or not the hook exists**, then runs the R1 sequence on it, commits
  two parents, `rebase (merge): <hooked subject>`, then `post-commit`. A kept merge
  (`keepOriginal`, `keepUpToDate`) fires nothing.
- **R4** (M1–M8) Cleanup of the hooked message: `commit.cleanup` = `strip` ⇒ drop `#` lines, then
  stripspace; `whitespace` or `scissors` ⇒ stripspace; anything else, unset included ⇒ verbatim.
  An empty result commits (M8; rebase allows empty messages; the `strip` arm emptying a message is
  pinned in planning). Under DC-1 B: verbatim always.
- **R5** (E1–E4, P7) No `prepare-commit-msg` found (absent, not executable, `core.hooksPath` empty,
  no runner wired) ⇒ a pick writes no `COMMIT_EDITMSG`. The lookup runs on every pick.
- **R6** (R1, R3, R4) A refusing `prepare-commit-msg` on a pick: no commit, HEAD stays, no
  `post-commit`; the stop is R1's (conflict-shaped, `message` and `MERGE_MSG` = the original
  message, `CHERRY_PICK_HEAD`, `AUTO_MERGE` kept, no `amend`), then `HOOK_FAILED` is thrown
  (ADR-1320).
- **R7** (R2) A refusing hook on the two-parent `merge -C`: `MERGE_HEAD` (no `\n`), `MERGE_MODE`
  `no-ff`, `MERGE_MSG` = the original message, the stop with `[merge, HEAD]` recorded in
  `rewritten-list`, no `CHERRY_PICK_HEAD`, then `HOOK_FAILED`.
- **R8** (R5, R6) `continue` after R6/R7 commits the staged resolution through the existing
  continue pair (ADR-1321); `skip` and `abort` work as on a conflict stop.
- **R9** (S1–S4) A change a hook stages is not in the commit it ran for, is carried into the next
  commit, and refuses nothing.
- **R10** Hooks run as in git with no runner change: `createNodeContext({ hooks: false })` and the
  browser fire nothing and write no `COMMIT_EDITMSG` on picks (R5). Under R3, `merge -C` still
  writes it.

## Design

### 1. Hook lookup through the port (DC-2 A)

```ts
// src/ports/hook-runner.ts
export interface HookLookup {
  readonly name: HookName;
  readonly hooksDir: string;
}
export interface HookRunner {
  readonly run: (request: HookRequest) => Promise<HookResult>;
  /** git's `find_hook`: whether `run` would execute `${hooksDir}/${name}`. A runner without it is
   *  treated as having every hook, so the message file is written before `run` is asked. */
  readonly find?: (lookup: HookLookup) => Promise<boolean>;
}

// src/application/primitives/run-hook.ts
export const hookExists = async (ctx: Context, name: HookName): Promise<boolean> => {
  const runner = ctx.hooks;
  if (runner === undefined) return false;
  if (runner.find === undefined) return true;
  return runner.find({ name, hooksDir: await hooksDirOf(ctx) });
};
```

`hooksDirOf` is the hooks-dir half of `invokeHook`, extracted (`assertNoValuelessConfig` +
`readConfig` + `resolveHooksDir`) so the lookup and the run refuse a valueless `core.hooksPath`
the same way. `NodeHookRunner.find` = `isRunnable(join(hooksDir, name))`.
`MemoryHookRunner.find` = `name in outcomes`. Both runners are tsgit's, so the optional member
is additive for callers who wrote their own (D-6: `feat`-shaped, no `!`).

### 2. The sequencer message hook (`internal/commit-hooks.ts`)

```ts
/** git's pick commit: `COMMIT_EDITMSG` is written only when the hook exists; the hook's
 *  text comes back unclean. */
export const applyPickMessageHook = async (ctx: Context, message: string): Promise<string> => {
  if (!(await hookExists(ctx, 'prepare-commit-msg'))) return message;
  return ctx.fs.readUtf8(await hookedEditMsg(ctx, message));
};

/** git's editor commit (the two-parent `merge -C`, the last squash): `COMMIT_EDITMSG` is
 *  always written; an `edited` text replaces whatever the hook left. */
export const applyEditorMessageHook = async (
  ctx: Context,
  message: string,
  edited?: string,
): Promise<string> => {
  const hooked = await hookExists(ctx, 'prepare-commit-msg');
  const path = hooked ? await hookedEditMsg(ctx, message) : await writeEditMsg(ctx, message);
  if (edited === undefined) return ctx.fs.readUtf8(path);
  await ctx.fs.writeUtf8(path, edited);
  return edited;
};
```

It does not reuse `applyCommitMessageHooks`: that helper always writes when a runner is wired,
always cleans, and runs `commit-msg` unless `noVerify`. Its callers keep it unchanged. Under
R10 with `applyEditorMessageHook`, the `merge -C` write happens with no runner too (git has no "no runner"
mode; E5 holds with no `prepare-commit-msg`).

### 3. `commit.cleanup` (DC-1 A)

`ParsedConfig.commit` gains `cleanup?: string`, read raw (M5: unknown values are not refused).
A pure helper maps it:

```ts
type SequencerCleanup = (message: string) => string;
export const sequencerCleanup = (mode: string | undefined): SequencerCleanup => {
  if (mode === 'strip') return (m) => sanitizeMessage(stripComments(m), { allowEmpty: true });
  if (mode === 'whitespace' || mode === 'scissors') return (m) => sanitizeMessage(m, { allowEmpty: true });
  return (m) => m;
};
```

The config read is cached per session (`readConfigEntry`), so a pick pays a map lookup.
`stripComments` drops lines starting with `#`; `core.commentChar` is not read by tsgit's other
strip paths either, so this keeps their behaviour (out of scope).

### 4. Flat runner: picks and the two-parent merge

```ts
// rebase.ts
const commitPick = async (ctx, tree, cData, ourId, reflogAction): Promise<ObjectId> => {
  const hooked = await applyPickMessageHook(ctx, cData.message);
  const message = sequencerCleanup((await readConfig(ctx)).commit?.cleanup)(hooked);
  const id = await createCommit(ctx, { tree, parents: [ourId], author: cData.author,
    committer: await resolveCurrentIdentity(ctx), message, extraHeaders: [] });
  await updateRef(ctx, HEAD, id, { expected: ourId,
    reflogMessage: rebasePickReflog(subjectLine(message), reflogAction) });
  await clearMergeMsg(ctx);
  await runInformationalHook(ctx, 'post-commit');
  return id;
};
```

(The sketch is over 20 lines; implementation splits the message step into its own function.)

`replayOne` wraps the call in `hookRefusal` and returns `{ kind: 'hook-refused', error }`.
`advanceFlat`'s `hook-refused` arm branches on the line:

- **pick** → `persistStop(ctx, rc, index, { source, cData, message: cData.message }, rewritten)`
  (it already writes `MERGE_MSG` for a single-parent commit) + `writeCherryPickHead(ctx, source)`,
  then throw. This is `stopOnEmptyFlat` + `concludeEmptyStop` without the status-config check,
  extracted as one `stopOnPickRefusal` for both runners.
- **merge** → today's `stopOnConflict(…, [], …)`: the merge message stays the original and
  `[merge, HEAD]` is recorded (R2). The two-parent arm of `recreateTwoHead` runs
  `persistMergeStop(ctx, theirs.id, step.original.message)` before returning `hook-refused`, as
  its conflict branch does.

`recreateTwoHead`'s clean branch: `applyEditorMessageHook(…)`, cleanup,
`commitMerge(ctx, step, tree, [theirs.id], rebaseMergeReflog(subjectLine(message), …), message)`,
then `post-commit`. `twoHeadReflog(step)` takes the message instead of the step. The octopus arm
is untouched (its hooks are ADR-1317's).

### 5. Interactive runner

`produceOnto`'s `reflog: string` becomes `reflog: (subject: string) => string`; the three callers
pass `rebasePickReflog`, `rebaseEditReflog`, `rebaseRewordReflog`. Between the clean merge and
`commitAndAdvance` it runs § 2 + § 3 (inside `hookRefusal`); after it, `post-commit`. `Produced`
gains `{ kind: 'hook-refused'; error }`, passed through by `stepPick`/`stepEdit`/`stepReword`
as a `Step` kind distinct from the reword amend's (`hook-refused` with `created`).
`replayStep` routes it to `stopOnPickRefusal`: `persistInteractiveStop` with
`stoppedLineFields(line, cData.message)`, `mergeMsg: cData.message`, then `CHERRY_PICK_HEAD`,
then throw (R3, R4). The reword's second step (the amend) and its refusal are unchanged.

### 6. Public API and breaking classification

No type changes in `RebaseResult`. `HookRunner` gains an optional member (additive). With a
refusing `prepare-commit-msg` installed, `rebase.run`, `rebase.continue`, `rebase.skip` (any
of them replaying a pick or a two-parent merge) and `pull` with `rebase` now throw `HOOK_FAILED`
where they returned. That is D-3's case (DC-4).

### 7. Size and perf

- Size: `hookExists` + two `find` members, `applyPickMessageHook`, `applyEditorMessageHook`, `sequencerCleanup`, the
  pick-refusal stop arm, the `produceOnto` reflog builder. Estimate +0.4–0.7 kB gzipped. The caps
  have ~100 B of headroom: raise them once after review on a clean build (`rm -rf dist .wireit`)
  in a `chore(size)` commit.
- Hot path: with the node runner wired and no hook installed, every pick gains two hook-dir
  resolutions (a cached config read each) and two `stat`s (`prepare-commit-msg` lookup,
  `post-commit` run). git does both `find_hook` lookups per pick, and P7 forbids caching the
  answer across picks. With no runner (`hooks: false`, browser) a pick pays nothing.
- **D-7 bench pair**, new `test/bench/rebase-pick-hooks.bench.ts` (tsgit only, layout of
  `status-racy-window.bench.ts`):
  - fixture: `main` with one extra commit; `topic` with N = 200 commits, one new file each;
    before each sample, `topic` reset to its original tip and checked out;
  - row A: `rebase.run({ upstream: 'main' })` with the node runner wired and no hook files;
  - floor twin B, same process: the same rebase under `hooks: false`, plus 2×N synchronous
    `statSync` probes of `<gitDir>/hooks/prepare-commit-msg` and `<gitDir>/hooks/post-commit`:
    the lookups git makes;
  - gate: measured A/B on the fixed code, placed between that ratio and the ratio of the defect
    it guards: an unconditional `COMMIT_EDITMSG` write + read per pick. The defect ratio is
    measured once as a third twin (B + one write and one read per pick), not committed.
  - Planning records both ratios here before the gate is set (D-7: never a ratio not measured).
  - Measured (implementation; ten samples per row, two runs, ratio = row mean / floor-twin mean;
    load 4.5 to 5.5 on 11 cores, no foreign `stryker`/`vitest` process; macOS arm64 (Darwin
    27.2), Node v22.22.3, git 2.56.1; a smoke run at load ~9 was discarded). Command: `vitest
    bench --run --config vitest.bench.config.ts test/bench/rebase-pick-hooks.bench.ts`.
    - A/B on the fixed code: 1040.64 ms / 1001.43 ms = 1.04; 1094.24 ms / 1051.71 ms = 1.04.
    - Defect twin (B + one synchronous `COMMIT_EDITMSG` write and read per pick, not committed):
      1129.12 ms / 1001.43 ms = 1.13; 1107.01 ms / 1051.71 ms = 1.05.
    - Gate 1.05: A/B sits below the defect ratio in both runs. The margin is thin because the
      defect twin is synchronous; the defect it stands for, an awaited adapter write and read on
      every pick, costs more than the twin.
- `post-rewrite`, `refuseDirtyIndexBeforePick` and the octopus gate are unchanged (S1–S4: no new
  arm).

### 8. Docs and test cuts

- `docs/use/commands/rebase.md` § Hooks the sequencer fires: delete "Ordinary picks and a
  two-parent `merge -C` do not yet fire `prepare-commit-msg` or `post-commit`."; add table rows
  "Pick (also the pick step of `edit` and `reword`)" and "Two-parent `merge -C`":
  `prepare-commit-msg` (`COMMIT_EDITMSG message`) … `post-commit`; extend the refusing-hook bullet
  with the pick and the two-parent merge (stop shape R6/R7); extend the `COMMIT_EDITMSG` bullet
  (a pick writes it only when `prepare-commit-msg` exists; `merge -C` always); note
  `commit.cleanup` (R4). Under DC-5 A add the meld row.
- `test/integration/rebase-merges-interop.test.ts`: delete the comment above `mergeHookLines`
  and the helper; compare full logs where it was used (`atStop`, the continue assertion).
  Un-cut `resumeHooks` (drop the slice at the next pick `q`; `fired` gains q's pair),
  `mergeCommitHooks` (drop "a pick after the merge is out of the comparison") and the
  `octopusWindow` / `mergeHooks` slices where they only cut pick lines. The editor-template
  filter (comment lines, sizes) stays (ADR-1322).
- `test/integration/rebase-interop.test.ts`: `recommitWindow` (K2) compares the whole log.

## Decisions settled by doctrine or earlier ADRs, not candidates

| Point | Settled by |
|---|---|
| Picks and the two-parent `merge -C` fire `prepare-commit-msg … message` and `post-commit`, no `pre-commit`, no `commit-msg` | D-9 (P1–P4); recorded as ADR-1324, adopted |
| A refusal writes git's stop, then throws `HOOK_FAILED` | ADR-1320 |
| `continue` after the stop fires the pair | ADR-1321 (R5, R6) |
| `post-commit`'s exit code ignored | ADR-301 (P6) |
| Hook arguments absolute | ADR-067 |
| The staged-change gate stays unarmed for these hooks | S1–S4 + lesson 072 |
| A bench pair with a same-process floor twin | D-7 (§ 7) |
| Folding G-5 rather than deferring it | D-5 (the option left open is how, DC-1) |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Cleanup of the pick's and `merge -C`'s hooked message (M1–M8, T7) | **A** read `commit.cleanup`: `strip` ⇒ strip comments + stripspace, `whitespace`/`scissors` ⇒ stripspace, anything else ⇒ verbatim, on both paths · **B** verbatim always, one `docs/known-divergences.md` row for `commit.cleanup` · **C** reuse `commitResolutionMessage` (`strip`) | A | M1–M7 pin all three modes and the fallback; D-5 folds T7 because its locus is the message these two functions now build. B is faithful only while `commit.cleanup` is unset. C rewrites M1's verbatim bytes, the default case, so it is wrong for every hook that adds a `#` line or trailing blanks. Cost of A: one parsed-config field and a pure mapper |
| DC-2 | How a pick avoids writing `COMMIT_EDITMSG` when no `prepare-commit-msg` exists (E1–E4) | **A** optional `HookRunner.find` + `hookExists` primitive; a runner without `find` is treated as having the hook · **B** required `HookRunner.find` · **C** write, run, then restore the previous file (or unlink it) when the runner reports `skipped` | A | Only the runner knows what "runnable" means (exec bits, Windows, the memory double's map); the app layer cannot `stat` for it. A is additive (D-6). B breaks every caller's own runner for a write only `prepare-commit-msg` needs. C costs a read and a second write per pick, leaves a window where the file is wrong, and changes the file's mtime |
| DC-3 | Stop shape for a refused pick (R1, R3, R4) | **A** a pick-refusal stop shared by both runners: the conflict stop with the plain message (no `# Conflicts:`), `MERGE_MSG`, `CHERRY_PICK_HEAD`, no `amend` (the empty-pick stop's writer, `persistStop` + `writeCherryPickHead`) · **B** reuse `stopOnConflict(…, [])` as the flat runner does for the octopus, adding `CHERRY_PICK_HEAD` · **C** a dedicated writer per runner | A | B writes `c2\n\n# Conflicts:\n` (`conflictMergeMsg` with no paths) where git writes `c2\n`. The empty-pick stop already writes R1's files in both runners, so A reuses it. C duplicates it. The merge refusal (R2) keeps `stopOnConflict`'s merge arm, which already matches R2 |
| DC-4 | Breaking classification | **A** `fix(rebase)!:` with a `BREAKING CHANGE` note naming `rebase.run`/`continue`/`skip`, `pull` with `rebase`, and `HOOK_FAILED` · **B** plain `fix(rebase):` (D-6: only hooks now run) | A | D-3: with a refusing `prepare-commit-msg`, methods that returned now throw. #363 (ADR-1320) classified the same kind of change `!`. The `HookRunner.find` addition alone would be D-6-additive |
| DC-5 | `fixup`/`squash` melds fire the pair too (I3, I4, M10, M11; tsgit T4: none) | **A** fold: `meldGroupMember` runs § 2 (`applyPickMessageHook`) on the joined message, then `post-commit`; the squash's last member cleans as its editor path does (M11), fixup verbatim (M10); planning pins the meld refusal shape and the message bytes in interop · **B** out of scope: reported to the user as IMPACT, filed only with the user's go-ahead (ADR-1170 cap) · **C** fold the hook pair only, with the message cleanup unchanged | A | Same behaviour (a sequencer commit fires the pair), same file, and I3 shows it on every `rebase -i` with a meld. Folding it now saves a second `rebase.ts` run. C leaves M10/M11 wrong. Cost: one more interop block (I3/I4, M10/M11, a refusal) and a re-pin of the meld's refusal stop, which is not pinned here (lesson 069) |

### ADRs

| # | Subject | Status |
|---|---|---|
| 1324 | Sequencer picks and the two-parent `merge -C` fire `prepare-commit-msg` and `post-commit` (P1–P4) | accepted, adopted by D-9 |
| 1325 | The pick and `merge -C` messages are cleaned per `commit.cleanup` | accepted, DC-1 A |
| 1326 | `HookRunner.find` gates the pick's `COMMIT_EDITMSG` write | accepted, DC-2 A |
| 1327 | A refused pick writes the conflict stop with the plain message and `CHERRY_PICK_HEAD` | accepted, DC-3 A |
| 1328 | `fixup`/`squash` melds fire the pick's hook pair | accepted, DC-5 A |
| 1329 | Firing the pick hooks is a breaking change (D-3) | accepted, DC-4 A |


## Test strategy

### Unit (red first)

- `node-hook-runner.test.ts`: `find` true for an executable file, false for absent, a directory,
  no exec bit (non-Windows), true without exec bit on Windows (injected `platform`, fake `stat`).
- `memory-hook-runner.test.ts`: `find` true only for mapped names; a `find` call is not recorded
  in `calls`.
- `run-hook.test.ts`: `hookExists` false with no runner, true for a runner without `find`, the
  runner's answer otherwise; the `hooksDir` it passes honours `core.hooksPath` (absolute,
  relative, empty ⇒ sentinel); a valueless `core.hooksPath` refuses as `invokeHook` does.
- `commit-hooks.test.ts`: `applyPickMessageHook` with no hook writes nothing and returns the
  message; `applyEditorMessageHook` with no hook writes the file and runs nothing; with a hook writes,
  runs with `[<gitDir>/COMMIT_EDITMSG, 'message']` and returns the file verbatim; a refusal
  propagates `HOOK_FAILED` (data asserted). `sequencerCleanup` per mode, `undefined`, an unknown
  value, an empty result.
- `rebase.test.ts`, `rebase-merges.test.ts`, `rebase-merges-steps.test.ts`: the memory runner's
  outcome map drives `ran` / exit 1. Assert the `HOOK_FAILED` data, the stop files, `HEAD`, and
  that `post-commit`'s request follows the commit (by request order in `calls`, not a spy count).

### Interop

Peer pairs on `forked()` (and F's shell twin where `side` is off `c2`), `DATED_ENV`, recorder
hooks from `installHookLog`, flags from `setHookFlag`. **`state()` first gains
`CHERRY_PICK_HEAD`, `COMMIT_EDITMSG` and `git ls-files -s`** (lesson 073), then the whole suite
runs: a new red is a finding. Rows that touch ADR-1322's editor paths compare `COMMIT_EDITMSG`
message-only, with the reason in the row.

| Row | Pins | Suite | Assert (both tools) |
|---|---|---|---|
| J1 | P1, P4 | `rebase-merges-interop` | full hook log (names, arguments by basename, message sizes and bytes) equal; four pairs |
| J2 | P2 | same | full log equal; five pairs, the merge's 4th |
| J3 | P3, I1, I2 | `rebase-interop` | full logs for `pick`, `reword` (the pick pair before the amend's four), `edit` then `continue` |
| J4 | P5 | same | fast-forwarding picks: empty logs; `COMMIT_EDITMSG` untouched |
| J5 | M9 | `rebase-merges-interop` | `rewrite` flag: `log --format=%B` and `reflog --format=%gs` equal, `-r` and plain |
| J6 | M1, M2 | same | a hook appending a comment and trailing blanks: raw commit bytes (`cat-file commit`) equal |
| J7 | M3–M6 (`it.each` over `strip`, `whitespace`, `scissors`, `verbatim`, `bogus`) | same | raw message bytes equal, pick and merge |
| J8 | M7 | same | no hook, `commit.cleanup=strip`, a commented message: bytes equal |
| J9 | M8 | same | `empty` flag: empty messages and `rebase (pick):` / `rebase (merge):` reflog lines equal; no throw |
| J10 | E1–E6 | same | `COMMIT_EDITMSG` bytes: none / `post-commit` only / non-executable / `core.hooksPath=''` / `merge -C` with `post-commit` only / with the hook |
| J11 | R1 | same | `fail` flag on c2: git exits 1, tsgit throws `HOOK_FAILED` (`hook`, `exitCode`); extended `state()` equal (stop files, `CHERRY_PICK_HEAD`, `MERGE_MSG`, `AUTO_MERGE`, `COMMIT_EDITMSG`, index); no `post-commit` after the refusal |
| J12 | R2 | same | the same on `Merge side`: `MERGE_HEAD`, `MERGE_MODE`, `rewritten-list` with `[merge, HEAD]`, `refs-to-delete` |
| J13 | R3, R4 | `rebase-interop` | interactive `pick`, `edit`, `reword`: the same stop, `git-rebase-todo.backup` included |
| J14 | R5, R6 (`it.each` over pick / merge × `continue` / `skip`) | `rebase-merges-interop` | after clearing the flag: history, reflog, hook log, `post-rewrite` equal |
| X1 | R1, R2 cross-tool | same | git's refused stop continued by tsgit, and the reverse: same history and hook log (lesson 028) |
| J15 | P6 | same | `fail` flag on `post-commit`: both complete, logs equal |
| J16 | P7 | same | a `post-commit` that installs `prepare-commit-msg`: logs equal (lookup per pick) |
| J17 | S1–S4 | same | `stage` flag on `prepare-commit-msg` and on `post-commit`, plain and `-r`: per-commit trees (`ls-tree`) equal, `z` absent from the first, no refusal |
| J18 | I3, I4, M10, M11 (DC-5 A) | `rebase-interop` | meld logs and raw message bytes |

Each code row is shown red on main first (J4, J15 green on main: regression pins). Next-line
kinds after a refusal (`label`, `reset`, `merge`, `pick`) are re-pinned in planning (lesson 069).

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `commit-hooks.ts` (with `commit-hooks.test.ts`),
`run-hook.ts` (`run-hook.test.ts`), both hook runners (their suites), `rebase-merges-steps.ts`
and the changed `rebase.ts` helpers with their eponymous suites. Kill targets: the `exists`
guards, the `'message'` literal, the `find === undefined ⇒ true` fallback, every
`commit.cleanup` literal, the `post-commit` position after the ref update, the pick/merge branch
of the refusal arm, `writeCherryPickHead` on the pick stop only.

## Out of scope

- tsgit's `commit` (and every caller of `applyCommitMessageHooks`) writing `COMMIT_EDITMSG` only
  when a runner is wired, where `git commit` always writes it. Not pinned in this run.
- `core.commentChar` in `strip` cleanup: no tsgit strip path reads it.
- The `edit`-stop amend on `continue` and the meld refusal stop: not pinned here (DC-5 A pins
  the latter in planning).
- `cherry-pick` / `revert` sequences (`internal/replay-sequence.ts`): a separate command. Hunch
  only: run `git cherry-pick A..B` with a recorder `prepare-commit-msg` against tsgit's
  `cherryPick` on the same range and compare the logs.
- git's stderr lines (`error: 'prepare-commit-msg' hook failed`, `Could not apply …`): display
  text (ADR-249); `HOOK_FAILED` carries the hook's own stderr.
