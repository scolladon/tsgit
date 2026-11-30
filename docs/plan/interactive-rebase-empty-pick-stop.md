# Plan — interactive-rebase-empty-pick-stop

> Source: design doc docs/design/interactive-rebase-empty-pick-stop.md · Rulings: ADR-1298 (new
> `empty` result kind, `feat(rebase)!`), ADR-1299 (resume reads `drop_redundant_commits`),
> ADR-1300 (no `empty` option), ADR-1301 (fold G-g), ADR-1302 (REBASE_HEAD lifetime + the state
> directory marks a rebase). G-h (`diff.algorithm` refusal timing), 32.95 and 32.96 are out of
> scope: no part touches them.
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

## Sizing rules

- Every part costs a full agent lifecycle (spin-up, zero-context rebuild, gate) — it
  must earn it. No standalone test-only parts for FEATURE code: coverage/interop/property
  tests fold into the implementation part whose code they exercise. EXCEPTION:
  test-infra-only and docs-only parts (tooling config, test helpers, fixtures,
  harness/ADV/property suites, docs/prose) with no `src/` delta ARE standalone — they
  have no implementation part to fold into.
- A part that would be a pure test pass over already-landed code merges into its
  neighbour.
- A part should land in ~100 tool calls. More than ~5 RED→GREEN cycles, or more than 6
  files in its `### Context` block, is two parts. What counts is a path in backticks:
  backtick the files the part CREATES or EDITS, and write read-only reference paths in
  plain text.

## Shared facts (every part reads this first)

Conventions. Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')` (or the
2-level `describe('Given …, When …')` shortcut), `// Arrange` / `// Act` / `// Assert`, the
system under test bound to `sut`, error data asserted via try/catch on `.data` (code AND key/value
or operation), never `toThrow(Class)` alone, no call-count spies. No ADR / backlog / phase ids in
source or test text. No suppression comments of any kind. 100% coverage; every conjunct of a
new guard gets its own row. Small functions (<20 lines), no boolean parameters, named constants.

Tooling. Implementer agents have no MCP tools: read with sed/awk ranges, edit with Edit. The rtk
hook rewrites `npx vitest --version`/`grep`/`cat`; keep the gate commands as written. A command
whose output may pass ~100 lines writes to a file in the scratchpad; read back only what matters.

Probe protocol. Every git probe runs in a `mktemp -d` throwaway, never the worktree:
`GIT_*` scrubbed, `HOME` = a fresh temp dir, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, author/committer dates `1700000000 +0000`, `GIT_EDITOR=true`. Under
zsh an unquoted `$a` does not word-split — pass loop args as separate words.

Interop harness (every part that touches the interop file). The new file is
test/integration/rebase-empty-pick-stop-interop.test.ts; Part 2 creates it. Copy the harness
shape of test/integration/rebase-stop-messages-interop.test.ts (read-only): `DATED_ENV`
(author/committer `A <a@x>`, both dates `1700000000 +0000`, `GIT_EDITOR: 'true'`), a `twin()`
that builds the same history in a git repo and a tsgit repo, `vi.useFakeTimers({ toFake: ['Date'] })`
+ `vi.setSystemTime(EPOCH * 1000)` before `openRepository({ cwd })`, `afterEach(vi.useRealTimers)`,
and git's todo written to a file and fed through `-c sequence.editor="cp <todoFile>"` (no
`sed -i.bak`: it leaves a `.bak` in the state directory). With both identities and clocks pinned,
the two tools produce identical oids, so state files compare byte for byte. The post-rewrite
hook recorder is the one in test/integration/rebase-interop.test.ts around line 1128: a
`#!/bin/sh` hook appending `$1` and stdin to a file under the git dir. Helpers come from
test/integration/interop-helpers.ts: `GIT_AVAILABLE`, `runGit`, `runGitEnv`,
`tryRunGitWithExit`. Header JSDoc carries an `@proves` block (`surface: rebase, rebase.continue,
rebase.skip, rebase.abort, commit`, `bucket: cross-tool-interop`, `unique: …`,
`interopSurface: rebaseMerge, reflog`) — copy the shape of rebase-interop.test.ts lines 1–24.
Keep each row under a `ROW_TIMEOUT` of 60 s.

Fixtures (design Context table). `main`: `base` adds `a` = `1\n2\n3\n`. `other` off `base`:
`ox` adds `x` = `x\n` AND `w` = `w\n`. `withO` off `base`: `o1` adds `y` = `y\n`, `o2` adds
`x` = `x\n`, `o3` adds `z` = `z\n`. HEAD on `withO`, rebase upstream `other`. `o2` became
empty on `other` but is not patch-identical to `ox`. Variants: `o4w` adds `w` = `w\n` on top of
`o3` (a second empty pick); `oe` = `commit --allow-empty` on top of `o3`; `o5rmz` removes `z` on
top of `o3`; a conflict pair `oa` on `other` / `oc` on `withO`, both rewriting line 1 of `a`.

Pinned git 2.56 facts this plan adds to the design (probed 2026-11-30 in throwaways):

| Fact | git |
|---|---|
| `commit` label at a stop | `commit (rebase): <subject>` only when the rebase-merge directory exists AND `REBASE_HEAD` resolves AND equals `CHERRY_PICK_HEAD`; a `REBASE_HEAD` naming another commit, or no `REBASE_HEAD`, gives `commit (cherry-pick): <subject>` (git's `sequencer_determine_whence`) |
| `commit` author with `CHERRY_PICK_HEAD` | the picked commit's author (name, email, date) in all three cases above; committer = the configured identity |
| Last-line empty stop, `--continue` (pick, reword, edit) | `REBASE_HEAD` left, `CHERRY_PICK_HEAD` and `MERGE_MSG` gone, `AUTO_MERGE` **left** |
| Last-line empty stop, `--skip` | `REBASE_HEAD` left, `CHERRY_PICK_HEAD`, `MERGE_MSG` and `AUTO_MERGE` gone |
| Last-line conflict stop, committing `--continue` (flat and `-i`) and flat `--skip`; last-line `edit` stop `--continue` | `REBASE_HEAD` left; `MERGE_MSG` and `AUTO_MERGE` gone; a following `git merge` succeeds |
| Mid-todo conflict stop, `--continue` to the end | `REBASE_HEAD` gone |
| F1 fixup / squash that empties the group | stop, exit 1. State = the meld-conflict-stop file set: `amend` (= HEAD), `author-script`, `current-fixups`, `done`, `end`, `git-rebase-todo(.backup)`, `head-name`, `interactive`, `message` = `MERGE_MSG` = `message-squash` (the combined template), `message-fixup` (fixup only), `msgnum`, `no-reschedule-failed-exec`, `onto`, `orig-head`, `patch`, `rewritten-pending`, `stopped-sha` (= the member). `REBASE_HEAD` = the member, `AUTO_MERGE` written, no `CHERRY_PICK_HEAD`. The member's change is staged |
| F1 with `status.renames = bogus` | the same state is written, then `fatal: bad boolean config value 'bogus' for 'status.renames'` |
| Fixup onto an originally-empty base whose merge leaves the tree unchanged (member NOT originally empty) | stops as F1 (nothing staged) |
| Fixup of an originally-empty member onto an originally-empty base | no stop: the member melds |

Requirement map: R1, R2, R3, R4 → Part 4 · R5 → Part 5 · R6 → Parts 3 and 5 · R7 → Part 6 ·
R8 → Part 2 (+ the empty last-line row in Part 5) · R9 → Parts 3 and 5 · R10 (tick 32.93 in
docs/BACKLOG.md, no ledger row) → documentation phase, not a part · ADR-1301 → Part 7 ·
ADR-1302 → Parts 1 and 2.

Why parts share files (plan-lint overlap warnings): rebase.ts is the one module the change
lives in, so six parts edit it in sequence; each part owns a distinct seam (marker check,
per-line cleanup, resume cleanup, interactive stop, flat policy, meld stop). rebase-state.ts and
its suite are touched by Part 2 (REBASE_HEAD lifetime) and Part 5 (policy reader) for unrelated
functions; diff-config-classes.test.ts gets one table row per stop kind in Parts 4 and 7; the
interop file grows one row family per part. Merging any pair breaks the 5-cycle / 6-file sizing.

Phase-boundary reminders (not parts): bundle size caps sit within ~100 B; after review, rebuild
clean (`rm -rf dist .wireit`) and raise them in a `chore(size)` commit. `reports/api.json` is
regenerated by Part 4 (prepush gate `check:doc-typedoc`). User docs (docs/use/commands/rebase.md,
pull.md) are the documentation phase's.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | What counts as "a rebase in progress" for `assertNoPendingOperation` (ADR-1302 says "and rebase-apply where tsgit reads it") | A: the rebase-merge directory, or rebase-apply without its `applying` file (git's `wt_status_check_rebase`, the rule tsgit already mirrors in `rebasingBranch` of src/application/commands/internal/checked-out-branches.ts) · B: either directory, `applying` ignored (an `am` also blocks) · C: rebase-merge only | A | A is the one reading of rebase-apply tsgit already has, so the two predicates agree. A git `am` stop is not a rebase. Part 1 implements A |
| DC-P2 | `rebase.run` over an existing rebase stop that also carries `CHERRY_PICK_HEAD` or `MERGE_HEAD` (design row R16: git says "already a rebase-merge directory") | A: `rebaseRun` checks the rebase marker before the other markers → `OPERATION_IN_PROGRESS` `rebase` · B: keep the shared marker order → `cherry-pick` | A | git's rebase checks its own directory first. The empty stop (Part 4) makes `CHERRY_PICK_HEAD` + rebase-merge reachable from a tsgit start (D-2). Cost: one guard line and one row per marker. Part 1 implements A |

## Part 1 — the rebase state directory, not REBASE_HEAD, marks a rebase in progress

### Context

Commit type `fix(rebase):` (a verdict change, D-6). ADR-1302's ripple, landed first so Part 2
can keep `REBASE_HEAD` after the finish without blocking later commands. DC-P1 A and DC-P2 A.

Files edited / created:
- `src/application/primitives/internal/repo-state.ts` — `PENDING_MARKERS` (around line 658)
  is a list of `{ name: RefName; operation }`, probed by `markerPresent(ctx, name)` (line ~669:
  `isPseudoRef(name)` → `ctx.fs.exists(gitDir/name)`, else `rootRefExists`). The `REBASE_HEAD`
  row is the one to replace. `assertNoPendingOperation(ctx, { except })` (line ~681) loops the
  list in order (MERGE, CHERRY_PICK, REVERT, REBASE) and throws `operationInProgress(op)`
  (already imported from src/domain/commands/error.ts). Reshape each row to carry a presence
  probe — `{ present: (ctx) => Promise<boolean>; operation }` — so the rebase row can test
  directories. Add and export (internal; NOT re-exported from any public barrel) one function:
  `rebaseStateExists(ctx: Context): Promise<boolean>` = the rebase-merge directory under
  `ctx.layout.gitDir` exists, or the rebase-apply directory exists without an `applying` file
  inside it. Name the three path segments as constants. `ctx.layout.gitDir` is the
  per-worktree dir, which is where git keeps both directories. Remove the `REBASE_HEAD` import
  if nothing else uses it. The existing Stryker comment over the loop bound stays as is.
- `src/application/commands/rebase.ts` — `rebaseRun` (line ~871) calls
  `assertNoPendingOperation(ctx)` at line ~881. Insert before it:
  `if (await rebaseStateExists(ctx)) throw operationInProgress(REBASE);` (import
  `rebaseStateExists` from ../primitives/internal/repo-state.js beside the existing
  `assertNoPendingOperation` import; `operationInProgress` from ../../domain/commands/error.js
  beside `invalidOption`; `REBASE` from ../../domain/sequencer/operation-labels.js).
- `test/unit/application/commands/internal/repo-state.test.ts` — the shim's suite. Rows to
  change: the "broken marker does not count" `it.each(['CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'REBASE_HEAD'])` (around line 572) loses `REBASE_HEAD`; the "single marker" table (around
  line 590) loses its `REBASE_HEAD` row. Both are replaced by the new rows below.
- `test/unit/application/commands/pending-rebase-marker.test.ts` — NEW. One refusal row per
  `assertNoPendingOperation` consumer, plus the leftover-`REBASE_HEAD` rows. Consumers (all
  call `assertNoPendingOperation` with no `except`): `mergeRun` (src/application/commands/merge.ts,
  call at line ~577), `pull` (pull.ts `planPull`, line ~370, before any fetch — see
  test/unit/application/commands/pull.test.ts around line 1128 for a fetch-free fixture),
  `mv` (mv.ts line ~163), `sparseCheckoutSet` (sparse-checkout.ts via `assertSparseReady`, line
  ~86), `cherryPickRun` and `revertRun` (both through replay-sequence.ts line ~132), and
  `rebaseRun`. `add` and `commit` except `REBASE` and stay allowed: one GUARD row each.
  Build repos with `createMemoryContext` + `init` + `add` + `commit` as
  test/unit/application/commands/rebase.test.ts lines 1–80 does; plant a rebase directory with
  `ctx.fs.writeUtf8(<gitDir>/rebase-merge/head-name, 'refs/heads/main\n')`.

Read-only: src/application/commands/internal/checked-out-branches.ts `rebasingBranch` (the
rebase-apply/`applying` rule), src/domain/sequencer/operation-labels.ts (`REBASE`, `MERGE`,
`CHERRY_PICK`, `REVERT`).

Surface gates: none — `rebaseStateExists` is internal. `check:dead-code` needs it imported
(rebase.ts and the marker table both use it).

### TDD steps

1. RED (repo-state.test.ts) 'Given a rebase-merge directory and no REBASE_HEAD, When
   assertNoPendingOperation runs, Then it throws OPERATION_IN_PROGRESS with operation rebase' —
   today it resolves: only `REBASE_HEAD` is probed.
2. RED (repo-state.test.ts) 'Given a valid REBASE_HEAD and no rebase state directory, When
   assertNoPendingOperation runs, Then it resolves' — today it throws `rebase`.
3. RED (repo-state.test.ts) 'Given a rebase-apply directory without applying, When …, Then it
   throws rebase' — today it resolves.
4. GUARD (repo-state.test.ts) 'Given a rebase-apply directory holding applying (an am), When …,
   Then it resolves' — passes today (no `REBASE_HEAD`); pins the `applying` conjunct.
5. RED (pending-rebase-marker.test.ts) `it.each` over the seven consumers: 'Given a rebase
   state directory, When <consumer> runs, Then it refuses OPERATION_IN_PROGRESS rebase' — today
   each proceeds (or fails later with another code) because no `REBASE_HEAD` exists.
6. RED (pending-rebase-marker.test.ts) 'Given a REBASE_HEAD left by a finished rebase, When
   mergeRun merges a branch, Then it merges' and the same for `rebaseRun` — today both refuse
   `rebase`.
7. RED (pending-rebase-marker.test.ts) 'Given a rebase state directory and CHERRY_PICK_HEAD,
   When rebaseRun runs, Then it refuses with operation rebase' and the same with `MERGE_HEAD` —
   today `cherry-pick` / `merge` (marker order).
8. GUARD (pending-rebase-marker.test.ts) 'Given a rebase state directory, When add / commit
   run, Then they proceed' — pass today and after.
9. GREEN — reshape `PENDING_MARKERS`, add `rebaseStateExists`, add the `rebaseRun` pre-check.
10. REFACTOR — keep `markerPresent` for the three ref markers; no duplicated path literals.

### Gate

```
npx vitest run test/unit/application/commands/internal/repo-state.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/unit/application/commands/add.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/repo-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/repo-state.test.ts test/unit/application/commands/pending-rebase-marker.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): treat the rebase state directory, not REBASE_HEAD, as the rebase in progress, as git does`

## Part 2 — REBASE_HEAD is deleted per line and outlives the finish

### Context

Commit type `fix(rebase):` (D-6). ADR-1302, all stop kinds. Depends on Part 1 (a kept
`REBASE_HEAD` no longer blocks anything).

Files edited / created:
- `src/application/commands/internal/rebase-state.ts` — `clearRebaseState` (line ~460) removes
  the rebase-merge directory AND calls `deleteRootRef(ctx, REBASE_HEAD_REF)`; drop the second
  call and fix its JSDoc. Add and export (internal) `deleteRebaseHead(ctx: Context):
  Promise<void>` = `deleteRootRef(ctx, REBASE_HEAD_REF)`. The module JSDoc (lines 1–14) says
  `REBASE_HEAD` is "the marker `assertNoPendingOperation` reads" — no longer true after Part 1;
  reword.
- `src/application/commands/rebase.ts` — three call sites:
  - `replayFrom` (line ~794): the loop body starts `await removeAutoMerge(ctx);` — git's
    per-line unlink. Delete `REBASE_HEAD` there too.
  - `replayInstruction` (line ~1777): `await removeAutoMerge(ctx);` precedes the `drop` early
    return — same.
  - `rebaseAbort` (line ~1214): `endRebaseState` no longer deletes `REBASE_HEAD`; delete it
    explicitly (git R3: no marker left).
  REFACTOR target: one `startLine(ctx)` helper ("git unlinks AUTO_MERGE and REBASE_HEAD before
  each todo line") used by both loops.
  Import `deleteRebaseHead` in the existing rebase-state import block (line
  ~107).
- `test/unit/application/commands/internal/rebase-state.test.ts` — the
  'When clearRebaseState removes it' row (around line 297: "Then the state dir and REBASE_HEAD
  are gone") flips. Uses `writeRebaseStop(ctx, STOP)` fixture defined in that file.
- `test/unit/application/commands/rebase.test.ts` — rows that flip: around line 1427
  (`rebaseContinue` 'Given a conflict resolved with `add`' — `seedConflict()` at line ~1389
  stops on `t2`, the LAST line, so git keeps `REBASE_HEAD` = t2) and around line 1583
  (`rebaseSkip` of the same last-line stop). Rows that must stay: line ~775 (abort) and line
  ~1103 (skip of a rescheduled pick, which replays the line). New rows go in the
  `describe('rebase — stop markers and continue refusals')` block (line ~3883).
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — NEW (harness per Shared facts).
  This part adds the conflict fixture (`oa` on other / `oc` on withO; a three-line variant
  with `oc` mid-todo) and an `edit` fixture.

Read-only: test/integration/rebase-stop-messages-interop.test.ts (harness),
test/integration/rebase-interop.test.ts lines 1100–1140 (hook recorder),
test/integration/gitlink-consumers-interop.test.ts `REBASE_ROOT_FILES` (line ~1512) and
test/integration/rebase-merges-interop.test.ts (line ~191) — they compare `REBASE_HEAD` with
git; run them in the gate, they must stay green or get closer to git.

### TDD steps

1. GUARD (rebase.test.ts) 'Given a conflict stop on a middle line, When continued to the end,
   Then REBASE_HEAD is gone' — passes today (finish deletes); after GREEN the next line's start
   deletes it. Three picks, conflict on the second.
2. GUARD (rebase.test.ts) 'Given a flat rebase with no stop, When it finishes, Then no
   REBASE_HEAD exists' — passes today.
3. GUARD (rebase.test.ts) 'Given a REBASE_HEAD left by a finished rebase, When a new rebase
   replays its first line, Then REBASE_HEAD is gone' — passes today after Part 1 (finish
   deletes); after GREEN the line start deletes it.
4. RED (rebase-state.test.ts) flip the clearRebaseState row: 'Then the state directory is gone
   and REBASE_HEAD stays' — today it is deleted.
5. RED (rebase-state.test.ts) 'Given REBASE_HEAD, When deleteRebaseHead, Then it is gone' —
   today the import resolves to undefined (TypeError: not a function).
6. RED (rebase.test.ts) flip lines ~1427 and ~1583: REBASE_HEAD reads `${t2}\n` after the
   continue / skip of the last-line stop — today the finish deletes it.
7. RED (rebase.test.ts) 'Given an edit stop on the last line, When continued, Then REBASE_HEAD
   names the edited commit' — today deleted at finish.
8. RED (interop) 'Given a last-line conflict stop, When both tools continue (flat and -i) or
   skip (flat), Then REBASE_HEAD bytes match git and both tools then merge a branch' — today
   tsgit has no REBASE_HEAD. One `describe.each` over {flat continue, -i continue, flat skip,
   -i edit continue}. Row 'Given a middle-line conflict stop, When both continue, Then neither
   has REBASE_HEAD' is a GUARD.
9. GREEN — `clearRebaseState` stops deleting; `deleteRebaseHead` at both line starts and in
   `rebaseAbort`. The existing abort row (~775) must stay green.
10. REFACTOR — extract `startLine`.

### Gate

```
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/pull.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts test/integration/gitlink-consumers-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): keep REBASE_HEAD past the finish and delete it as each todo line starts, as git does`

## Part 3 — a clean continue and every skip clear MERGE_MSG and CHERRY_PICK_HEAD

### Context

Commit type `fix(rebase):` (D-5, G-d). Lands before the empty stop so Part 4's resume rows
inherit the cleanup; today the only source of a rebase `CHERRY_PICK_HEAD` is a git-made empty
stop, so this part's interop rows use git-started stops.

Files edited:
- `src/application/commands/rebase.ts`:
  - `commitResolution` (line ~1113): clean branch is
    `if (parents.mergeHead !== undefined) await dropPendingMerge(ctx); return undefined;`.
    After: always `clearMergeMsg` + `clearCherryPickHead`; remove `MERGE_HEAD` only when
    `parents.mergeHead !== undefined`. `MERGE_MODE` and `AUTO_MERGE` stay (pinned: a clean
    continue leaves `AUTO_MERGE`). Reshape or inline `dropPendingMerge` (line ~1129) — no
    boolean parameter.
  - `concludeStopCommit` (line ~2088) = `removeAutoMerge` + `clearMergeMsg`; add
    `clearCherryPickHead`. Called by `commitResolution` (committing branch) and
    `rebaseContinueInteractive`.
  - `rebaseContinueInteractive` (line ~2038): `if (resumeHead !== currentHead) await
    concludeStopCommit(ctx);` — add the clean path: `clearMergeMsg` + `clearCherryPickHead`,
    `AUTO_MERGE` untouched. Extract a named helper (e.g. `concludeCleanStop`) shared with
    `commitResolution`'s clean branch.
  - `rebaseSkipInteractive` (line ~2177): after `protectedResetWorktreeToCommit(ctx, target)`
    and before the `isEditStop` branch, `await removeBranchState(ctx, 'silent');` — the flat
    `rebaseSkip` (line ~1185) already does exactly this.
  - Imports: `clearCherryPickHead` from ./internal/cherry-pick-state.js (the import at line
    ~80 brings only `conflictMergeMsg`); `removeBranchState` is already imported.
- `test/unit/application/commands/rebase.test.ts` — extend `describe('rebaseContinue')` (line
  ~1408), `describe('rebaseSkip')` (~1569) and `describe('rebaseRun (interactive edit /
  continue / skip)')` (~2330); fixtures `seedConflict` (~1389), `seedTopicConflict` (~2307).
  Existing GUARD: the 'Then MERGE_MSG is gone with the commit' row (~4072).
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — add the empty-pick fixture
  builder (design fixture, `o4w`/`oe` variants optional flags) and the git-start rows below.

Read-only: src/application/commands/internal/cherry-pick-state.ts (`clearCherryPickHead`),
src/application/commands/internal/branch-state.ts (`removeBranchState` removes
CHERRY_PICK_HEAD/REVERT_HEAD, AUTO_MERGE, SQUASH_MSG, MERGE_HEAD/MERGE_RR/MERGE_MSG/MERGE_MODE),
src/application/commands/internal/merge-state.ts (`clearMergeMsg`).

### TDD steps

1. RED 'Given a flat conflict stop resolved back to HEAD, When continued, Then MERGE_MSG is
   gone' — today `commitResolution`'s clean branch keeps it (no MERGE_HEAD).
2. RED 'Given a flat stop whose index matches HEAD and a CHERRY_PICK_HEAD naming the stopped
   commit, When continued, Then CHERRY_PICK_HEAD is gone and AUTO_MERGE is kept' — today
   CHERRY_PICK_HEAD stays. (Plant the ref with `ctx.fs.writeUtf8(<gitDir>/CHERRY_PICK_HEAD,
   oid + '\n')`; plant AUTO_MERGE likewise.)
3. RED 'Given a flat conflict stop resolved with a change and a CHERRY_PICK_HEAD, When
   continued, Then CHERRY_PICK_HEAD is gone' — today `concludeStopCommit` keeps it.
4. RED 'Given an interactive conflict stop on a middle reword resolved back to HEAD, When
   continued, Then MERGE_MSG and CHERRY_PICK_HEAD are gone' — today the clean path clears
   nothing. A LAST-line variant asserts AUTO_MERGE is kept (GUARD: nothing removes it today; the
   next line's start would hide it on a middle line).
5. RED 'Given an interactive conflict stop on a middle line, When skipped, Then MERGE_MSG and
   CHERRY_PICK_HEAD are gone' — today `rebaseSkipInteractive` clears nothing. A last-line
   variant asserts AUTO_MERGE is gone too (RED today: the skip keeps it and no later line runs).
6. GUARD 'Given an interactive conflict stop resolved with a change, When continued, Then
   MERGE_MSG is gone' — existing row ~4072 passes.
7. RED (interop) git starts, tsgit resumes — X1: git's E1 stop (all `pick`), tsgit
   `rebase.continue()`: no CHERRY_PICK_HEAD / MERGE_MSG, post-rewrite stdin equal to git's own
   R1. X5: git's E7 (`reword o2`) stop, tsgit `skip()` and `continue()`. X6: git's E8 (`edit
   o2`) stop with `q` staged, tsgit `continue()`: same final tree as git, no CHERRY_PICK_HEAD.
   Today each leaves CHERRY_PICK_HEAD and/or MERGE_MSG.
8. RED (interop) X8 / X9: a last-line conflict stop resolved to HEAD (flat and -i) and a
   middle-line `reword oc` conflict stop (`skip()` and clean `continue()`): MERGE_MSG presence
   equals git's (absent). Today tsgit leaves it.
9. GREEN — the four edits above.
10. REFACTOR — one named helper for the clean conclusion; no boolean flags.

### Gate

```
npx vitest run test/unit/application/commands/rebase.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): clear MERGE_MSG and CHERRY_PICK_HEAD on a clean continue and on every skip, as git does`

## Part 4 — an interactive pick that became empty stops with the `empty` result

### Context

Commit type `feat(rebase)!:` (ADR-1298; a widened exported output union is breaking per
ADR-1294). Design §1, §2, §7. G-a, G-b; R1–R4.

New public surface: the `RebaseResult` member `{ readonly kind: 'empty'; readonly commit:
ObjectId; readonly remaining: number }`. PUBLIC (reachable through `repo.rebase.run/continue/
skip` and `PullResult.rebase`). Surface gates: `RebaseResult` is already exported from
src/application/commands/index.ts (line ~263) and the rebase namespace — no barrel edit. No
exhaustive `switch` over `RebaseResult.kind` exists in src/ (checked: pull.ts only forwards
the type). No error code added. Regenerate `reports/api.json` in this part:
`npx typedoc --json reports/api.json --disableSources --out reports/api-tmp && rm -rf reports/api-tmp`
(the large id-renumbering diff is normal). Docs pages are the documentation phase's. New
internal symbols (`becameEmpty`, `stopOnEmptyPick`, `concludeEmptyStop`) are module-private.

Files edited / created:
- `src/application/commands/rebase.ts`:
  - `RebaseResult` (line ~198): add the `empty` member after `stopped`, with a comment in the
    style of `stopped`'s: a pick whose clean replay left HEAD's tree; HEAD stays at the last
    replayed commit and nothing was committed for it; resumed by `continue` (commit what is
    staged, or drop it when nothing is) / `skip` / `abort`.
  - `replayOne` (line ~400) holds today's test inline:
    `outcome.mergedTree === outcome.oursTree && !(await isOriginallyEmpty(ctx, cData))`. Move
    it to `becameEmpty(ctx, outcome, cData)` (design §1 snippet) and call it from both
    `replayOne` and `produceOnto`.
  - `Produced` (line ~1427) and `Step` (line ~1421) gain `{ readonly kind: 'empty' }`.
    `produceOnto` (line ~1439): after `if (outcome.kind !== 'clean') return outcome;` add
    `if (await becameEmpty(ctx, outcome, cData)) return { kind: 'empty' };`. The fast-forward
    branch (`cData.parents[0] === head`) stays first and never reports empty.
    `stepPick`/`stepEdit`/`stepReword` already forward any non-`committed` `Produced`;
    `stepReword` resolves its new message before producing and simply drops it on `empty`.
  - `replayStep` (line ~1921): before the `edit-stop` arm, add
    `if (step.kind === 'empty') return { stop: await stopOnEmptyPick(ctx, line, replay) };`.
  - New `stopOnEmptyPick(ctx, line, replay)` beside `stopOnStepConflict` (line ~1939) —
    design §2 snippet: `persistInteractiveStop(ctx, line.ic, line.index, {
    ...stoppedLineFields(line, line.cData.message), rewritten: replay.rewritten, mergeMsg:
    line.cData.message })`, then `concludeEmptyStop(ctx, line.inst.oid)`, then
    `{ kind: 'empty', commit: line.inst.oid, remaining: remainingAfter(line) }`. No `amend`.
  - New `concludeEmptyStop(ctx, source)`: `writeCherryPickHead(ctx, source)` then
    `assertDiffConfigValid(ctx, 'status')` (already imported) — the status check runs AFTER the
    state is written, as git's commit child dies over a written stop (C1–C3). Import
    `writeCherryPickHead` from ./internal/cherry-pick-state.js.
  - `AUTO_MERGE`: the clean merge already wrote it (git's E1 keeps HEAD's tree there); leave it.
- `test/unit/application/commands/rebase-empty-pick.test.ts` — NEW sibling suite (rebase.test.ts
  is 5,400 lines). Local helpers in the style of rebase.test.ts lines 41–80 (`setUser`,
  `writeAddCommit`, `readMerge`, `reflogMessages`); keep each under ~8 lines so
  `check:duplicates` (jscpd) finds no clone. `seedEmptyPick()` builds the design fixture in a
  memory repo (`createMemoryContext`, `init`, `branchCreate`, `checkout`, `add`, `commit`) and
  returns `{ ctx, o1, o2, o3, otherTip }`; HEAD on `withO`; run
  `rebaseRun(ctx, { upstream: 'other', interactive: [...] })`. `commit` messages come back
  sanitized (`'o2\n'`).
- `test/unit/application/commands/diff-config-classes.test.ts` — the `EMPTY_STOPS` table (line
  ~846, tuples `[name, setup, sut, stateFile | undefined]`) drives the 'Given a pick or revert
  that stops empty and a malformed status-class key' block (line ~880: `status.renames = maybe`
  → `CONFIG_BAD_BOOLEAN_VALUE` key `status.renames`; `IGNORE_SUBMODULES_BOGUS` →
  `CONFIG_INVALID_ENUM_VALUE` key `diff.ignoresubmodules`; stateful rows assert the state file
  exists). Add a row 'rebaseRun -i over a pick that became empty' with a setup where `main`
  commits `b` and `c` together and `side` commits only `b`, HEAD on `side`, sut
  `rebaseRun(ctx, { upstream: 'main', interactive: [{ action: 'pick', oid: <side tip> }] })`,
  stateFile `CHERRY_PICK_HEAD`. Add one `it` for `status.renamelimit = abc` on the rebase row
  only (`CONFIG_BAD_NUMERIC_VALUE`, key `status.renamelimit`; confirm the code and key against
  the finder `findFirstStatusRenameRefusal` in src/application/primitives/config-read.ts and
  git's C2 text). Helpers there: `appendConfig` (~91), `catchTsgitError` (~99), `STATUS_REN`
  (~696).
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — add the rows below.
- `reports/api.json` — regenerated.

Read-only: src/application/commands/internal/original-empty.ts (`isOriginallyEmpty`),
src/application/primitives/internal/diff-config-gate.ts (`assertDiffConfigValid`),
src/application/commands/internal/replay-sequence.ts `finishReplayStop` (the persist-then-check
precedent), src/application/commands/pull.ts (`PullResult.rebase`, type only).

### TDD steps

1. RED 'Given o2 whose change other already carries, When rebased -i with pick o1, o2, o3, Then
   it returns { kind: empty, commit: o2, remaining: 1 }' — today `rebased` with an empty o2'.
2. RED '… Then HEAD is detached at o1's replay (reflog top `rebase (pick): o1`) and
   refs/heads/withO still names o3' — today the branch moved.
3. RED '… Then CHERRY_PICK_HEAD, REBASE_HEAD and stopped-sha name o2; MERGE_MSG and message read
   `o2\n`; done ends with the o2 pick line, git-rebase-todo holds o3, msgnum `2\n`, end `3\n`,
   rewritten-list holds the o1 pair; neither amend nor drop_redundant_commits exists' — today no
   stop state.
4. RED rows for `reword o2` (with message 'new o2': `message` stays `o2\n`, `done` ends with the
   reword line), `edit o2` (returns `empty`, not `stopped`; no amend), and o2 first (o1
   dropped: HEAD = other's tip, no rewritten-list) — today `rebased` / `stopped`.
5. GUARD rows (mutation isolation of `becameEmpty`, each passes today): a tree-equal commit
   empty by origin (`commit({ allowEmpty: true })`) is committed; a pick whose merge changes the
   tree is committed; an originally-empty commit sitting on HEAD is fast-forwarded and kept;
   `squash o2` and `fixup o2` after `pick o1` meld without a stop (E9, E10).
6. RED (diff-config-classes.test.ts) the new `EMPTY_STOPS` row under `status.renames`,
   `diff.ignoreSubmodules` and the stateful assertion, plus the `status.renamelimit` it — today
   `rebaseRun` resolves `rebased` and nothing throws.
7. GREEN — `becameEmpty`, the `empty` arms, `stopOnEmptyPick`, `concludeEmptyStop`, the union
   member.
8. REFACTOR — `replayOne` calls `becameEmpty`; delete its inline comment if the helper's JSDoc
   says it.
9. RED (interop) I1 (E1): both tools stop; every file in the rebase-merge directory (names and
   bytes; the oids match because both clocks and identities are pinned), plus CHERRY_PICK_HEAD, REBASE_HEAD, MERGE_MSG,
   AUTO_MERGE, ORIG_HEAD, HEAD, refs/heads/withO and the HEAD reflog, byte-equal; tsgit returns
   `empty`. A file that differs for a reason outside this change is an IMPACT line in the
   hand-back, never an exclusion. I2/I3/I4 (E7 reword, E8 edit, E11 first line). Today tsgit
   finishes.
10. GUARD (interop) I5 (E9, E10) and I6 (E12): both tools finish with the same tree and commit
    count.
11. RED (interop) I17 (C1–C3, one row per key): the bad key appended to .git/config after
    setup; git exits 1 with the fatal; tsgit throws the matching code and key; the stop state
    equals git's; a following `continue` exits as git's does for that key (C1: 0; probe C2/C3 first —
    the continue's unstaged-change check reads diff.ignoreSubmodules, so a divergence there is a
    blocker to escalate, not a row to drop). Today tsgit finishes.
12. GUARD (interop) I22: at the stop, git `merge other` exits 128 "You have not concluded your
    cherry-pick" and tsgit `merge.run` refuses `OPERATION_IN_PROGRESS` `cherry-pick`; git
    `rebase other` refuses ("already a rebase-merge directory") and tsgit `rebase.run` refuses
    `rebase` (Part 1). Passes once step 7 lands; written after it.
13. Regenerate reports/api.json; run the gate.

### Gate

```
npx vitest run test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/diff-config-classes.test.ts test/unit/application/commands/pull.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`feat(rebase)!: stop an interactive rebase on a pick that became empty, as git does`

## Part 5 — a resumed rebase reads the empty-pick policy from drop_redundant_commits

### Context

Commit type `fix(rebase):` (ADR-1299, G-c, R5). Design §3. An all-`pick` interactive state
resumes through the flat loop (`isInteractiveState` at line ~2025 is false), which drops every
empty pick today; git stops again unless `drop_redundant_commits` exists.

Files edited:
- `src/application/commands/internal/rebase-state.ts` — add and export (internal)
  `readRedundantCommitPolicy(ctx: Context): Promise<RedundantCommitPolicy>`: the file
  `drop_redundant_commits` in the rebase-merge directory exists → `'drop'`, else `'stop'`.
  Use the module's `file(ctx, name)` helper (line ~186) and a named constant shared with the
  two writers (`writeRebaseStop` line ~219, `writeRescheduled` line ~253, both write
  `'drop_redundant_commits'`). `RedundantCommitPolicy` is at line ~61.
- `src/application/commands/rebase.ts`:
  - `ReplayContext` (line ~476) gains required `readonly onEmpty: RedundantCommitPolicy`
    (what the loop does), distinct from the optional `redundantCommits` (what a start
    writes; `policyOf` at line ~496 keeps reading that one).
  - `startReplay` (line ~952): `onEmpty: 'drop'`.
  - `replayContextOf(state)` (line ~1140, sync) gains a `policy: RedundantCommitPolicy`
    parameter. Its callers await `readRedundantCommitPolicy(ctx)` first: `continueStop` (line
    ~1096), `rebaseSkip` (line ~1185, the `replayFrom(ctx, replayContextOf(state), …)` call),
    `retryRescheduledPick` (line ~1036). `retryInteractive` copies only branch/onto/origHead
    and ignores it.
  - `advanceFlat` (line ~763) `case 'empty'`: `drop` keeps today's `removeAutoMerge` + continue;
    `stop` returns `stopOnEmptyFlat(ctx, rc, index, flat)`.
  - New `stopOnEmptyFlat(ctx, rc, index, flat)`: the line is a pick (`rc.todo[index] as
    PlannedPick`); `cData = await readCommitData(ctx, line.oid)`; `persistStop(ctx, rc, index,
    { source: line.oid, cData, message: cData.message }, flat.rewritten)` (persistStop already
    writes `mergeMsg: message` for a single-parent commit and the policy file only when
    `rc.redundantCommits` is set, i.e. never on a resume); then `concludeEmptyStop(ctx,
    line.oid)` (Part 4); return `{ kind: 'empty', commit: line.oid, remaining:
    rc.todo.length - (index + 1) }`.
- `test/unit/application/commands/internal/rebase-state.test.ts` — two rows for the reader.
- `test/unit/application/commands/rebase-empty-pick.test.ts` — resume rows; extend
  `seedEmptyPick` with an optional `o4w` (adds `w` = `w\n` on top of `o3`) and an optional
  `oq` (adds `q`) before `o2` for the reschedule row.
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — resume rows below.

Read-only: test/unit/application/commands/rebase.test.ts `describe('Given the empty-commit
policy file')` (line ~1752: flat writes the file, -i does not — stays green) and the
untracked-occupant reschedule block `describe('rebase -i over a line an untracked occupant
refuses')` (line ~4605) for how a reschedule is provoked.

### TDD steps

1. RED (rebase-state.test.ts) 'Given drop_redundant_commits, When readRedundantCommitPolicy,
   Then drop' and 'Given none, … Then stop' — today the import resolves undefined.
2. RED 'Given an all-pick -i stop at o2 and a later o4w that also became empty, When continued,
   Then it returns empty naming o4w with 0 remaining' — today the flat loop drops o4w and
   returns `rebased`.
3. RED same fixture, `rebaseSkip` — today drops o4w.
4. RED 'Given an all-pick -i rebase whose oq is refused by an untracked q and is followed by the
   empty o2, When q is removed and the rebase continued, Then the retry stops empty at o2' —
   today `retryRescheduledPick` → flat loop drops o2.
5. GUARD 'Given a flat rebase stopped on a conflict and a later empty pick, When continued,
   Then the empty pick is dropped' — passes today (the file exists → `drop`).
6. GREEN — reader, `onEmpty`, `replayContextOf(state, policy)`, the `stop` arm,
   `stopOnEmptyFlat`.
7. REFACTOR — the policy-file name lives in one constant.
8. GUARD (interop, each passes once Part 4 landed; none depends on this part's code except
   where marked RED): I7 R1 continue, I8 R2 skip, I9 R3 abort on tsgit's own E1 stop — final
   subjects, post-rewrite stdin, no leftover marker; I10 R4 (`q` staged, continue: o2' tree,
   author, reflog `rebase (continue): o2`); I12 R9 (`squash o3` after the stop, continue and
   skip: post-rewrite `amend` and `rebase` stdin); I15 R13 (`edit o1`, continue → stops empty at
   o2); I16 R12/E5 (flat runs drop); I18 tsgit starts and git resumes (continue, skip, abort);
   I19-empty R14 (o2 last line: continue keeps REBASE_HEAD and AUTO_MERGE, skip keeps
   REBASE_HEAD only; CHERRY_PICK_HEAD and MERGE_MSG gone in both — Shared facts table).
9. RED (interop) I13 R10 / X7 (all-pick with o4w: tsgit's own stop continued, and git's stop
   continued by tsgit → stops at o4w as git does), I14 R11 (conflict `oc` between two empties:
   E1 stop → skip → conflict → resolve, continue → stops at the next empty) — today tsgit
   drops.

### Gate

```
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): resume with the empty-pick policy drop_redundant_commits records, as git does`

## Part 6 — commit at a pick stop takes the picked author and logs commit (rebase)

### Context

Commit type `fix(commit):` (G-e, R7, D-2). Design §5, corrected by the pinned whence rule in
Shared facts (REBASE_HEAD must equal CHERRY_PICK_HEAD, not just "rebase-merge exists").

Files edited:
- `src/domain/reflog/reflog-messages.ts` — add `commitRebaseReflog(subject)` →
  `` `commit (rebase): ${subject}` `` beside `commitCherryPickReflog` (line ~15), same JSDoc
  style.
- `src/application/commands/commit.ts`:
  - `commit` (line ~102). Today: `readPendingMarkers(ctx)` (line ~255) returns `{ mergeHead,
    mergeHeads, cherryPickHead, revertHead }`; author = `resolveAuthor(buildResolverInput(
    opts.author, configUser))`; committer = `resolveCommitter(buildCommitterInput(
    opts.committer, author, configUser))` — `resolveCommitter` (src/application/commands/
    internal/commit-message.ts line ~35) falls back to the AUTHOR before config, so the picked
    author must not feed it: compute the own identity first, the committer from it, then the
    commit's author = picked author ?? own identity.
  - Model git's `whence` as a value, not booleans: `type CommitWhence = 'merge' | 'cherry-pick'
    | 'rebase-pick' | 'plain'`, from `MERGE_HEAD` present → merge; else `CHERRY_PICK_HEAD`
    present → rebase-pick when the rebase-merge directory exists and `readRebaseHead(ctx)`
    equals it, else cherry-pick; else plain. `rebaseInProgress` and `readRebaseHead` are
    exported from src/application/commands/internal/rebase-state.ts (lines ~320–323); import
    them (commit.ts already imports from ./internal/*).
  - Author: whence cherry-pick or rebase-pick and `opts.author === undefined` →
    `(await readCommitData(ctx, cherryPickHead)).author` (readCommitData via
    ./internal/history-rewrite.js). An explicit `opts.author` wins (git's `--author`).
  - `commitReflogMessage(message, parentId, mergeHead, cherryPickHead)` (line ~316) → take the
    whence: initial (no parent) first, then merge / cherry-pick / rebase-pick
    (`commitRebaseReflog`) / plain.
  - Keep `resolvingPending`, `allowedPendingOf` and the MERGE_MSG draft logic unchanged.
- `test/unit/application/commands/commit.test.ts` — `describe('commit — cherry-pick
  resolution')` (line ~115) seeds `CHERRY_PICK_HEAD` = `base`; check its author assertions
  (the picked author now applies) and extend it.
- `test/unit/domain/reflog/reflog-messages.test.ts` — the `commitCherryPickReflog` row (line
  ~40) is the template.
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — I11 and I21.

Read-only: src/application/commands/internal/cherry-pick-state.ts (`readCherryPickHead`),
src/application/commands/internal/commit-message.ts (`resolveAuthor`, `resolveCommitter`).

### TDD steps

1. RED (reflog-messages.test.ts) 'Then commitRebaseReflog prefixes with "commit (rebase): "' —
   today not exported.
2. RED (commit.test.ts) 'Given a rebase-merge directory, CHERRY_PICK_HEAD and REBASE_HEAD naming
   the same commit, When commit runs, Then the reflog reads commit (rebase): <subject>' — today
   `commit (cherry-pick)`.
3. GUARD rows isolating each conjunct (pass today): REBASE_HEAD naming another commit → cherry-pick
   label; no REBASE_HEAD → cherry-pick; no rebase-merge directory → cherry-pick; MERGE_HEAD plus
   CHERRY_PICK_HEAD → merge label.
4. RED 'Given CHERRY_PICK_HEAD naming a commit by another author and no explicit author, When
   commit runs, Then the author is the picked commit's (name, email, timestamp, offset) and the
   committer is the configured identity' — today both are the configured identity.
5. GUARD 'Given CHERRY_PICK_HEAD and an explicit author, Then the explicit author wins' and
   'Given MERGE_HEAD and CHERRY_PICK_HEAD, Then the configured author is used' — pass today.
6. GREEN — `commitRebaseReflog`, the whence value, author/committer resolution.
7. RED (interop) I11 (R5/X4): at tsgit's E1 stop AND at git's E1 stop, with a later clock
   (`vi.setSystemTime` later) and another `user.name`, tsgit `commit({ message: '', allowEmpty:
   true })` then `rebase.continue()`: reflog `commit (rebase): o2`, author bytes equal git's,
   committer = the new identity, post-rewrite `o2 → <empty commit>` — today `commit
   (cherry-pick)` and the current author.
8. RED (interop) I21 (X10): a single `cherryPick.run` of `oa` conflicting, resolved and
   staged, `commit({ message: '' })`: author equals git's (`oa`'s, `1700000000`), reflog
   `commit (cherry-pick): oa` — today the current identity.

### Gate

```
npx vitest run test/unit/domain/reflog/reflog-messages.test.ts test/unit/application/commands/commit.test.ts test/unit/application/commands/commit-branch-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/reflog/reflog-messages.ts src/application/commands/commit.ts test/unit/application/commands/commit.test.ts test/unit/domain/reflog/reflog-messages.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(commit): take the picked commit's author and log commit (rebase) at a rebase pick stop, as git does`

## Part 7 — a fixup or squash that empties its group stops as git does

### Context

Commit type `fix(rebase):` (ADR-1301, G-g, F1–F3). Reuses the `empty` kind from Part 4. The
probed rule (Shared facts) is git's `allow_empty` + `try_to_commit` for an amend: stop when the
melded tree equals the tree of the group commit's PARENT (the empty tree for a root), unless
the merge left HEAD's tree unchanged AND the member was empty by origin (then git passes
`ALLOW_EMPTY` and melds).

Files edited:
- `src/application/commands/rebase.ts`:
  - `MeldOutcome` (line ~1670) gains `{ readonly kind: 'empty' }`.
  - `meldGroupMember(ctx, inst, cData, head, group, isLast)` (line ~1675): today
    `headData = readCommitData(head)`, `outcome = mergeUnderLock(...)`, `if (outcome.kind !==
    'clean') return outcome;`, then `joinMeldGroup` (mutates `group`) and `commitAndAdvance`.
    Insert the empty test BEFORE `joinMeldGroup` so the group is not mutated:
    `if (await meldEmptiesGroup(ctx, outcome, cData, headData)) return { kind: 'empty' };`.
  - New `meldEmptiesGroup(ctx, outcome, cData, headData)`: amend-parent tree =
    `treeOf(ctx, headData.parents[0])` or `emptyTreeOid(ctx.hashConfig)` (from
    ../../domain/objects/index.js) when there is no parent; return `outcome.mergedTree ===
    parentTree && !(outcome.mergedTree === outcome.oursTree && await isOriginallyEmpty(ctx,
    cData))`. Keep it under 20 lines; split the parent-tree read out if needed.
  - `replayMeld` (line ~1807): after the `refused` arm, `if (meld.kind === 'empty') return {
    stop: await stopOnEmptyMeld(ctx, line, replay) };`.
  - New `stopOnEmptyMeld(ctx, line, replay)`: `persistInteractiveStop(ctx, line.ic,
    line.index, meldStopFields(line, replay))` — the meld-conflict stop's exact file set (pinned
    equal to F1: amend = HEAD, current-fixups, message-squash, message-fixup for an all-fixup
    group, rewritten-pending, message = MERGE_MSG = message-squash); then
    `assertDiffConfigValid(ctx, 'status')` (pinned: F1 refuses after writing); NO
    CHERRY_PICK_HEAD; return `{ kind: 'empty', commit: line.inst.oid, remaining:
    remainingAfter(line) }`. The clean merge already staged the member's change and wrote
    AUTO_MERGE.
  - Resume needs no new code if the pins hold: `continue` → `resumeInteractiveStop` (line
    ~2096) sees `currentFixups` and a tree ≠ HEAD's → `commitFixupResolution` (line ~2146)
    amends to the staged tree (F2); `skip` → `rebaseSkipInteractive` resets to HEAD and keeps
    the group commit (F3). The empty-base variant stages nothing, so its continue is the clean
    path (`dropFixupGroup`, keep HEAD) — pin it against git before relying on it.
- `test/unit/application/commands/rebase-empty-pick.test.ts` — meld rows; add an `o5rmz`
  option (removes `z` on top of `o3`) to the seed, and an originally-empty-base seed.
- `test/unit/application/commands/diff-config-classes.test.ts` — one more `EMPTY_STOPS` row
  'rebaseRun -i over a fixup that empties its group', stateFile rebase-merge/amend (plain string in the table).
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — I23–I25.

Read-only: `meldStopFields` / `meldGroupFiles` / `heldGroupRewrites` (rebase.ts lines
~1844–1886), `fixupOnlyMessage` (~1623), src/application/commands/internal/original-empty.ts.

### TDD steps

1. RED 'Given pick o1, pick o3, fixup o5rmz that undoes o3, When rebased -i, Then it returns
   { kind: empty, commit: o5rmz, remaining: 0 }' — today `rebased` with o3' rewritten to its
   parent's tree.
2. RED '… Then HEAD stays at o3's replay; amend names it; current-fixups reads
   `fixup <o5rmz>`; message-fixup is o3's message; message, MERGE_MSG and message-squash hold
   the combined template; stopped-sha and REBASE_HEAD name o5rmz; no CHERRY_PICK_HEAD; the
   index stages the deletion of z' — today no stop.
3. RED the `squash o5rmz` variant: same, without message-fixup, template "This is the commit
   message #2" — today `rebased`.
4. RED 'Given a fixup whose change the upstream carries, on a kept originally-empty base, Then
   it stops empty' — today `rebased`.
5. GUARD 'Given a fixup of an originally-empty commit on an originally-empty base, Then it
   melds' and E10 ('fixup o2' leaving HEAD's tree but not the parent's → melds) — pass today.
6. RED 'Given the F1 stop, When continued, Then o3's replay is amended to its parent's tree
   with o3's message and post-rewrite amend fires' and 'When skipped, Then o3's replay is kept'
   — today `continue`/`skip` refuse `NO_OPERATION_IN_PROGRESS` (no stop exists).
7. RED (diff-config-classes.test.ts) the meld row — today nothing throws.
8. GREEN — `MeldOutcome` empty, `meldEmptiesGroup`, the `replayMeld` arm, `stopOnEmptyMeld`.
9. RED (interop) I23 F1 (fixup and squash, plus the originally-empty-base variant): every
   rebase-merge file, MERGE_MSG, REBASE_HEAD, AUTO_MERGE, HEAD and `git diff --cached
   --name-status` byte-equal to git's; I24 F2 continue (tree, message, post-rewrite stdin);
   I25 F3 skip (HEAD = o3's replay). Today tsgit finishes.

### Gate

```
npx vitest run test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts test/integration/rebase-stop-messages-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): stop on a fixup or squash that would empty its group, as git does`
