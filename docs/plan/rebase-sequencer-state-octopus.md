<!-- cspell:ignore oconf evillast evilmid twoconf lastconf midconf noff byhand octo oidn recommit backticked -->
# Plan — rebase-sequencer-state-octopus

> Source: design doc `docs/design/rebase-sequencer-state-octopus.md` (revised @13619431) · Rulings ADR-1313 … ADR-1323, DOCTRINE D-9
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
  files in its `### Context` block, is two parts. What counts is a backticked path:
  backtick the files the part CREATES or EDITS, and write read-only reference paths in
  plain text.

## Run-wide knowledge (every part reads this first)

### Requirement → part map

| Req | What | Part |
|---|---|---|
| R1 | rows (a)–(c) regression interop pins (A1–A16, S1–S5) | 1 (A7/A12 in 4) |
| R2, R4, R5 | skipped meld member leaves the group; reopened group numbering; no re-commit when HEAD left `amend` or no member remains | 7 (R5 guards re-asserted in 8) |
| R3, R10 | group re-commit + its hooks (K1–K4) | 8 |
| R6 | `reword` fires `post-rewrite amend` | 4 |
| R11 | reword amend fires commit hooks; refusal = stop then `HOOK_FAILED` | 5 (first throwing part, `!`) |
| R12 | `continue` commit fires `prepare-commit-msg … message` + `post-commit` | 6 |
| R7, R8 | octopus recreation: ff, clean, last-head conflict, pre-last failure, continue, skip | 9, 10 |
| R9 | octopus merge hooks (H1–H8, H10) | 11 |
| R13 | `pre-merge-commit` staged change refuses the next pick (H9) | 12 |
| ADR-1322 | `docs/known-divergences.md` row (no editor template in `COMMIT_EDITMSG`) | 13 |

### Public-surface decisions (decided here, per symbol)

| New symbol | Where | Public? | Surface gates to pre-pay |
|---|---|---|---|
| `'pre-merge-commit'` literal in `HookName` | src/domain/hooks/hook-name.ts | **public** (flows into `HookRequest.name`, `HOOK_FAILED.hook`; barrel `src/domain/index.ts` re-exports hooks) | regenerate `reports/api.json` with `npm run docs:json` in the same part (prepush `check:doc-typedoc`, not caught by `validate`); add the hook row to docs/use/primitives/run-hook.md (Part 13) |
| `'commit'` literal in `PrepareCommitMsgSource`, `file`/`edited`/`cleanup` options, `indexTreeAfterHook`, `hookRefusal` | src/application/commands/internal/commit-hooks.ts | internal (no barrel) | none |
| octopus work-tree helpers | src/application/commands/internal/octopus-worktree.ts (+ sibling per DC-P1) | internal | none |
| `rebaseOctopusMergeReflog` (name free) | src/domain/reflog/reflog-messages.ts | internal (src/domain/reflog/index.ts does not re-export reflog-messages) | none |
| `writeCurrentFixups` | src/application/commands/internal/rebase-state.ts | internal | none |
| `RebaseResult`, error codes | — | unchanged (ADR-1318, ADR-1320 reuse `HOOK_FAILED`) | none |

No new error code, no new command, no barrel entry. `RebaseResult` keeps its shape.

### Breaking classification (ADR-1320, D-3)

Part 5 is the first commit where `rebase(...)`, `rebase.continue()` or `rebase.skip()` throws
`HOOK_FAILED` where main returned: it is `fix(rebase)!:`. Later parts add further throw paths
(skip K4, continue H12/K9, octopus H4–H6) under the same declared break; per the invocation
only the first carries `!`. Commit messages are one line, no body (user rule).

### Hook machinery (verified in code — reuse, never invent)

- src/application/primitives/run-hook.ts: `runBlockingHook(ctx, name, input?): Promise<'ran' | 'skipped'>`
  (throws `hookFailed(name, exitCode, stderr)` = `HOOK_FAILED` on non-zero exit), `runHook` (same, void),
  `runInformationalHook` (exit code ignored, never throws). No runner wired (`ctx.hooks === undefined`) ⇒ `'skipped'`.
- src/application/commands/internal/commit-hooks.ts today (47 lines):
  `runPreCommitHook(ctx, noVerify): Promise<boolean>`;
  `PrepareCommitMsgSource = 'message' | 'merge' | 'squash'`;
  `applyCommitMessageHooks(ctx, message, { noVerify, allowEmptyMessage, source }): Promise<string>` —
  no runner ⇒ returns `message` untouched; else writes `<gitDir>/COMMIT_EDITMSG`, runs
  `prepare-commit-msg [path, source]`, then (unless `noVerify`) `commit-msg [path]`, re-reads the
  file and returns `sanitizeMessage(text, { allowEmpty })`.
- src/application/commands/commit.ts: private `treeAfterHook(ctx)` (line ~195; reads the index,
  `rejectUnmergedIndex`, `updateCacheTree(…, 'write').rootTree`), used at line ~130 after `runPreCommitHook`.
- src/adapters/memory/memory-hook-runner.ts: `MemoryHookRunner(outcomes)` records every `HookRequest`
  on `.calls` (name, args, stdin) but cannot touch files. A hook that rewrites a message file or stages
  a file needs a scripted runner (DC-P5): the pattern exists inline in
  test/unit/application/commands/internal/commit-hooks.test.ts (`hookedContext`) and commit.test.ts (~line 1043).
- Lesson 011: never a call-count spy. Assert the recorded hook log (names, args, order) and the file bytes
  the hook saw at call time, plus files on disk.

### Test conventions binding every part

- `describe('Given …')` > `describe('When …')` > `it('Then …')`; AAA comments; `sut` is the function under
  test (`const sut = rebaseSkip;`), **never the result** (`check:test-pyramid` `sutBindsResult` fails otherwise).
- One RED per function/row, run and seen red (with the stated reason) before its code. Never batch REDs
  across functions. A GUARD is a test that passes at its step; say why.
- Refusal rows: try/catch, assert `(err as TsgitError).data` fields (`code`, `hook`, `exitCode`), never
  `toThrow(Class)` alone. One row per guard condition.
- No provenance refs (ADR/phase/backlog ids, matrix ids like "K4") in source or test code — titles
  describe behaviour.
- Interop rows pin against real git with the suites' scrubbed env (`runGitEnv()` / `DATED_ENV`,
  `GIT_EDITOR=true`, fixed `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` `1700000000 +0000`). Any
  state-mutating probe runs in a `mktemp -d` throwaway, never the worktree.
- Integration helpers: test/integration/interop-helpers.ts (`runGit`, `runGitEnv`, `git`,
  `tryRunGitWithExit`, `makePeerPair`, `GIT_AVAILABLE`).
  - test/integration/rebase-interop.test.ts: peer pair `pair.peer` (git) / `pair.ours` (tsgit through
    `openRepository({ cwd })`, hooks wired by default); tsgit's committer date is NOT pinned there, so
    created oids differ — compare trees, messages, reflog subjects, and `post-rewrite` logs normalised by
    `rewriteGroups` (today local to the describe at ~line 1104; Part 1 hoists it).
  - test/integration/rebase-merges-interop.test.ts: `setUp(label, shape)` builds the same history in
    `ours`/`theirs`; `tsgitAt(dir)` fakes `Date` to `EPOCH`, so **oids match** and `state(dir)` compares
    log, reflogs, `ORIG_HEAD`, `refs/rewritten`, `MERGE_HEAD/MERGE_MSG/MERGE_MODE/REBASE_HEAD` and every
    `rebase-merge/` stop file byte for byte. `rebaseBoth(dirs, gitArgs, input)` runs both.
- git's pick path fires `prepare-commit-msg <COMMIT_EDITMSG> message` + `post-commit` per pick and per
  two-parent `merge -C` (K10); tsgit does not (out of scope). Every hook-log interop row truncates both logs
  right before the step under test, and either places that step where no pick follows before the assertion,
  or compares git's log only from the step's first hook to its last.

### Pinned bytes reused across parts (from the design's matrices)

- Octopus original message in fixture O: `Merge branches 's1' and 's2' into topic\n` = 40 bytes.
- Octopus reflog: `merge <s1'> <s2'>: Merge made by the 'octopus' strategy.` (full oids, no `rebase` prefix).
- Octopus stop `MERGE_HEAD` = `<s1'>\n<s2'>\n` (82 bytes, LF-terminated; `writeMergeHeads` in
  src/application/commands/internal/merge-state.ts already writes exactly this). Two-parent `merge -C`
  stop keeps today's single oid **without** LF (`persistMergeStop`).
- `MERGE_MODE` = `no-ff` (`writeMergeMode(ctx, 'never')`).
- Last-head conflict `MERGE_MSG` = `` `${original}\n${conflictsHint(paths)}` `` — 59 bytes for the 40-byte
  original with one path `f`. Do **not** reuse `conflictMergeMsg` (src/application/commands/internal/cherry-pick-state.ts):
  it trims trailing whitespace and yields 58 bytes. `conflictsHint(paths)` = `\n# Conflicts:\n` + `#\t<p>\n` per path.
- Pre-last failure (O6) `MERGE_MSG` = the original message only; no `MERGE_HEAD`.
- Hook refusal (H4–H6) `MERGE_MSG` = original + `\n` (41 bytes), whatever a hook wrote.
- `current-fixups` has no final LF (`writeStopMarkers` joins with `\n`).

### Why parts share files (plan-lint locality warnings)

rebase.ts, rebase.test.ts and the two interop suites are the sequencer's single seam: every
behaviour here lands in them. Parts are split by behaviour and by the first-throw boundary
(Part 5 carries `!`), each green alone, sequential on one tree. commit-hooks.ts is touched by
Part 3 (options) and Part 5 (`hookRefusal`, which has no caller before Part 5: knip would flag it).
rebase-merges-steps.ts is split across Parts 9, 11 and 12 because each adds an outcome with its own
interop matrix (O, H, H9 next-line pins); merged, they exceed the 5-cycle bound.

## Decision candidates (not decided here — recommendations only)

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | Where the conflict work-tree writers that `merge.ts`'s two-head stop and the octopus stop share (`writeConflictingWorkingTree` and its privates `survivingFor`, `displaceIgnoredLeadingFiles`, `outcomeWave`, `conflictWave`, `runBounded`, `isWrite`, `isWritablePath`; `findOverwriteRefusal`, `assertNoneBeyondSymlink`, `underIndexLock`, `loadConflictStopKinds`, `retireOnConflictStop`, `keepingLeftDirty`, `buildConflictIndexEntries`, `writeOutcomeToTree`, `writeConflictToTree`, `materialiseConflictBytes`, `attemptNonConflictTree`) live after ADR-1316's move | **A** a sibling internal module `internal/merge-worktree-write.ts` imported by `merge.ts` and `internal/octopus-worktree.ts` · **B** all of it inside `internal/octopus-worktree.ts` (the two-head path then imports an "octopus" module) · **C** leave them private in `merge.ts` and import `merge.ts` from the rebase step (command → command, rejected by ADR-1316) | A | ADR-1316 names only the octopus half; the octopus conflict write cannot run without these, and they also serve the two-head stop, so a neutral home keeps both callers honest. B misnames; C contradicts the ratified ADR. Part 2 is written under A |
| DC-P2 | `octopusMerge` returns `{ kind: 'refused' }` when `admit` (work tree cannot take the result) says no — unpinned for `rebase --rebase-merges` | **A** pin against git in Part 9 first; if git's stop equals O6 (clean tree, `MERGE_MSG` = original, conflict stop), return the O6 outcome; otherwise raise a blocker · **B** map it to `WorktreeRefusal` and reschedule as `refuseFlatLine` does (but `octopusMerge` reports no paths) · **C** throw | A | No guess enters code (lesson: GUARDs encode only verified claims); git's octopus strategy failing reads as the same "Merge with strategy octopus failed." path as O6 |
| DC-P3 | Between Part 9 and Part 10, `continue` on an octopus stop commits only the first `MERGE_HEAD` parent (today's `readMergeHead`) | **A** accept for one commit (the PR lands squashed; no release between) · **B** fold the `mergeParents` change into Part 9 (7 files, 6+ cycles: two parts' worth) · **C** land `mergeParents` before Part 9 as a no-RED refactor | A | Every intermediate commit is green and never worse than main (main strands on any octopus). B breaks the sizing rule; C is a part with no observable behaviour |
| DC-P4 | Home of `hookRefusal(run)` (returns the `HOOK_FAILED` error, rethrows anything else), needed by `rebase.ts` (Part 5) and `internal/rebase-merges-steps.ts` (Part 11) | **A** export it from `internal/commit-hooks.ts` · **B** private in each caller (two copies) · **C** a new `internal/hook-refusal.ts` | A | An internal module may not import `rebase.ts`; commit-hooks.ts is already the hooks seam both import. C adds a 10-line module |
| DC-P5 | Unit fake for hooks that rewrite a message file or stage a file | **A** one `scriptedHookRunner` helper in test/unit/application/commands/fixtures.ts (records `{ name, args, file }` per call, runs per-hook effects, per-hook exit codes) · **B** inline runners per test, as commit.test.ts does | A | Parts 5, 6, 8, 11, 12 need the same fake ~40 times; one helper keeps rows short and assertions uniform (lesson 011) |

## Part 1 — Regression interop pins for rows (a)–(c)

Test-only part, no `src/` delta: rows (a)–(c) are already fixed on main by #331 (design § Lesson 033
re-pin, matrices A and S "identical"). Every entry below is a GUARD. Also lands the shared hook-log
fixture module the later parts extend (used here by the `post-rewrite` rows, so it is not dead code).

### Context

- Create `test/integration/rebase-hook-log.ts` (no `.test.ts` suffix: a fixture module). Initial exports:
  - `installPostRewriteLog(dir: string, out = 'post-rewrite.out'): void` — writes executable
    .git/hooks/post-rewrite appending `== $1` then stdin to `$(git rev-parse --git-dir)/<out>`
    (the design's log shape; existing per-describe copies at rebase-interop.test.ts ~1128 and ~1276 log
    stdin only — leave those untouched).
  - `rewriteGroups(dir, out?)` — hoisted from the describe at rebase-interop.test.ts ~1177 (names each
    created oid by first appearance so tools with different committer dates compare). Generalise it to
    skip `== …` header lines and return `[label, ...mapped lines]` groups.
  - `gitRebaseStep(dir, step: '--continue' | '--skip')` — hoisted shape from ~1152 (env:
    `runGitEnv()` + fixed dates + `GIT_EDITOR: 'true'`, `-c core.editor=true`).
  - `gitRebaseTodo(dir, upstream, todo: ReadonlyArray<string>)` — writes the prepared todo to a script
    file in a scratch dir and runs `git rebase -i <upstream>` with `GIT_SEQUENCE_EDITOR` = `cp <file>`.
- Edit `test/integration/rebase-interop.test.ts`: new top-level describes using `pair` (`makePeerPair('rebase')`
  already set up in `beforeAll` ~line 79). Fixtures T3/T4 built by a local `buildT3(dir)`/`buildT4(dir)`
  helper with `configGit`, `writeWork`, `gitCommit` (local helpers of this file): `main`: `base` (`f`=`L`),
  `m1` (`f`=`MAIN`); `topic` off `base`: T3 `t1` (adds `a`), `t2` (`f`=`TOPIC`), `t3` (adds `c`); T4 `t1`
  (adds `a`), `t2` (adds `b`), `t3` (`f`=`TOPIC`), `t4` (adds `c`). tsgit side: `openRepository({ cwd })`,
  `repo.rebase.run({ upstream: 'main', interactive: [...] })`, `repo.rebase.skip()` / `continue()`.
- Edit `test/integration/rebase-merges-interop.test.ts` for A15/A16 (uses `setUp`, `rebaseBoth`,
  `DATED_ENV`, `tsgitAt`, `state`; add an O-two `Shape`: `base`; `s1` off `base` sets `f`; `topic` off
  `base`: `p`, `git merge --no-ff s1`, `q`; `main` gains `m1` setting `f` — conflicts at `pick s1`).
- Pinned expectations (git 2.56.1, both tools identical): A1 `<t1> t1'`/`<t2> t1'`/`<t3> tip`;
  A2/A3 `<t1> tip`/`<t2> tip`; A4/A8 as A1; A5/A6 `amend: t1' tip` then `<t1> t1'`/`<t2> tip`/`<t3> tip`;
  A9 `<t1> tip`/`<t2> tip`; A10 `amend: t1' tip` then all three → tip; A11 as A4; A14 (T4 flat, skip `t3`)
  `<t1> t1'`/`<t2> t2'`/`<t3> t2'`/`<t4> tip`; A15 same under `rebaseMerges`; A16 `<s1> m1`/`<p> p'`/`<merge> p'`/`<q> tip`.
  S1 `current-fixups` = `squash <t2>` 47 bytes no LF, `rewritten-pending` = `<t1>\n` 41 bytes;
  S2 `squash <t2>\nsquash <t3>` 95 bytes, `rewritten-pending` `<t1>\n<t2>\n` 82 bytes; S3 (`reword t1, squash t3`)
  `rewritten-pending` = `<t1>\n`; S5 (S2 committed by hand: `git reset --soft HEAD~1 && git commit -m byhand`, then skip) no `amend` call, `<t1..t3> byhand`.
- A7 and A12 (next line `reword`) are NOT here: they need ADR-1314 (Part 4).

### TDD steps

1. GUARD — create `rebase-hook-log.ts`; repoint nothing existing. Typecheck passes.
2. GUARD (I1) — A1 and A2: post-rewrite groups equal across tools. Passes: identical on main per matrix A.
3. GUARD (I2) — `it.each` over A3, A4, A5, A6, A8, A9 (both `squash`/`fixup` × `-`/`drop`), A10, A11; one row per todo. Passes: identical on main.
4. GUARD (I3) — S1, S2: `rebase-merge/current-fixups` and `rewritten-pending` bytes and byte counts equal git's. Passes: `writeStopMarkers` joins with `\n` (rebase-state.ts).
5. GUARD (I4) — S3 `rewritten-pending` names original `<t1>`. Passes: `heldGroupRewrites` maps the base to its source.
6. GUARD (I7) — S5: no `amend` line; history equal. Passes: identical on main.
7. GUARD — A14 flat skip in rebase-interop; A15 and A16 in rebase-merges-interop (`state()` equal after the continue/skip chain, post-rewrite log equal).
8. REFACTOR — none beyond the hoist; keep the existing describes' private helpers as they are.

### Gate

`npx vitest run test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/rebase-hook-log.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`test(rebase): pin skipped-stop post-rewrite and group state files against git`

## Part 2 — Share the octopus work-tree write through internal modules

Behaviour-preserving move (ADR-1316, DC-P1 option A). No RED: every step is a GUARD over the
existing merge suites.

### Context

- Edit `src/application/commands/merge.ts` (2454 lines). Move out, unchanged in body:
  - to `src/application/commands/internal/octopus-worktree.ts` (new): `workTreeTakes(ctx, ours: FlatEntries, merged: FlatEntries): Promise<boolean>` (~1531), `outcomesBetween(ours, target, spared): MergeOutcome[]` (~1550), and the work-tree half of `persistOctopusConflict` (~1568) as
    `writeOctopusConflict(ctx, { ours, result }, writeStop: (paths: ReadonlyArray<FilePath>) => Promise<void>): Promise<WorktreeRefusal | undefined>` — everything from `marked` to `underIndexLock(...)`, with the `writeStopState(...)` call replaced by `writeStop(paths)`; plus
    `writeOctopusTree(ctx, { target, head }): Promise<WorktreeRefusal | undefined>` = `attemptNonConflictTree` + index-lock commit (the body of `attemptMaterialiseAndApply` minus `apply`), for the rebase's clean arm.
  - to `src/application/commands/internal/merge-worktree-write.ts` (new): `attemptNonConflictTree` (~1216), `loadConflictStopKinds` + `ConflictStopKinds` (~1596–1613), `retireOnConflictStop` (~1615), `keepingLeftDirty` (~1974), `findOverwriteRefusal` (~2024), `assertNoneBeyondSymlink` (~2047), `underIndexLock` (~2060), `survivingFor`, `displaceIgnoredLeadingFiles`, `writeConflictingWorkingTree` (~2146) and its wave helpers (`isWritablePath`, `outcomeWave`, `conflictWave`, `runBounded`, `WrittenOutcome`, `PathedWrite`, `isWrite`), `writeOutcomeToTree`, `writeConflictToTree`, `materialiseConflictBytes` (+ `READ_BLOB_OPTS`, `readOursBlob`, `materialiseMarkedOrOurs`), `zeroStat`, `buildConflictIndexEntries`. Move a helper only if the octopus or two-head conflict write needs it; leave `rejectUnsupportedConflicts`, `conflictOutcome`, `writeStopState`, `persistConflictState`, `writeConflictState` in merge.ts.
  - merge.ts keeps `octopusAttempt` and `persistOctopusConflict` (now calling `writeOctopusConflict` with `(paths) => writeStopState(ctx, commit.opts, commit.ourId, remotes, paths)`), and imports the moved helpers.
- Edit `test/unit/application/commands/merge.test.ts`: repoint the imports of `buildConflictIndexEntries`, `writeOutcomeToTree`, `writeConflictToTree`, `materialiseConflictBytes` to the new module (diff-minded; do not move tests).
- Create `test/unit/application/commands/internal/octopus-worktree.test.ts`: eponymous suite (mutation scoping) for `outcomesBetween`, `workTreeTakes` (an untracked occupant at a merged path ⇒ `false`), `writeOctopusTree` (refusal when a local change is in the way; written entries otherwise), `writeOctopusConflict` (calls `writeStop` with the sorted recorded paths; returns the refusal before any write).
- Covering suites to keep green (read-only): test/unit/application/commands/merge-strategy.test.ts, merge-strategy-list.test.ts, merge-leading-symlink.test.ts, merge-worktree-gate.test.ts, merge.properties.test.ts, test/unit/application/commands/internal/octopus-merge.test.ts.
- Layering: internal modules import primitives/domain only; neither new module imports `merge.ts`. Run `npm run check:duplicates` (jscpd) once: a moved-not-copied body must not trip it.

### TDD steps

1. GUARD — run the covering merge suites on the untouched tree; record green.
2. REFACTOR — create `merge-worktree-write.ts`, move the cluster, import it back into merge.ts; GUARD the covering suites + merge.test.ts (imports repointed).
3. REFACTOR — create `octopus-worktree.ts` with `outcomesBetween`, `workTreeTakes`, `writeOctopusConflict`, `writeOctopusTree`; rewire `octopusAttempt`/`persistOctopusConflict`; GUARD covering suites.
4. GUARD — octopus-worktree.test.ts rows (one `it` per function/branch listed above); they pass because the bodies are moved code; each asserts data (paths, entries, refusal lists), never call counts.
5. GUARD — `npm run check:dead-code` (knip): no export of the new modules is unused.

### Gate

`npx vitest run test/unit/application/commands/merge.test.ts test/unit/application/commands/merge-strategy.test.ts test/unit/application/commands/merge-strategy-list.test.ts test/unit/application/commands/merge-leading-symlink.test.ts test/unit/application/commands/merge-worktree-gate.test.ts test/unit/application/commands/internal/octopus-merge.test.ts test/unit/application/commands/internal/octopus-worktree.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/merge.ts src/application/commands/internal/octopus-worktree.ts src/application/commands/internal/merge-worktree-write.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/internal/octopus-worktree.test.ts && npm run check:spelling`

### Commit

`refactor(merge): move the octopus work-tree write to shared internal modules`

## Part 3 — Extend the commit-message hook helper for sequencer callers

### Context

- Edit `src/application/commands/internal/commit-hooks.ts` (signatures in "Hook machinery" above). Target shape (design § 6):
  ```ts
  export type PrepareCommitMsgSource = 'message' | 'merge' | 'squash' | 'commit';
  type MessageFile = 'COMMIT_EDITMSG' | 'MERGE_MSG';
  type MessageCleanup = 'whitespace' | 'strip';
  interface CommitMessageHookOptions {
    readonly noVerify: boolean; readonly allowEmptyMessage: boolean;
    readonly source: PrepareCommitMsgSource;
    readonly file?: MessageFile;        // default 'COMMIT_EDITMSG'
    readonly edited?: string;           // written over the file after prepare-commit-msg (git's editor step)
    readonly cleanup?: MessageCleanup;  // default 'whitespace' = today's sanitizeMessage
  }
  export const indexTreeAfterHook = async (ctx: Context): Promise<ObjectId> => …; // moved from commit.ts treeAfterHook
  ```
  - Source `commit` ⇒ `prepare-commit-msg` args `[path, 'commit', 'HEAD']`; other sources keep `[path, source]`.
  - `cleanup: 'strip'` ⇒ `sanitizeMessage(stripComments(text), { allowEmpty })` (`stripComments`, `sanitizeMessage` from internal/commit-message.ts).
  - **No runner** (`ctx.hooks === undefined`): return `edited ?? message`, with `strip` cleanup applied when asked; the default path stays byte-identical to today (returns `message` untouched) so commit.ts behaviour is unchanged. Without this, a reword with no hook runner would lose its supplied message (Part 5).
- Edit `src/application/commands/commit.ts`: delete private `treeAfterHook` (~line 195), import `indexTreeAfterHook`; move its imports (`readIndex`, `rejectUnmergedIndex`, `carriedCacheTreeOf`, `updateCacheTree`) along.
- Edit `test/unit/application/commands/internal/commit-hooks.test.ts`: extend `hookedContext` so the replacement is written to whichever file the request's first arg names (today it hard-codes COMMIT_EDITMSG), and record the file's bytes at each call.
- Read-only: test/unit/application/commands/commit.test.ts (pre-commit staging rows prove `indexTreeAfterHook` behaviour unchanged).

### TDD steps

1. RED — source `commit` passes `[<gitDir>/COMMIT_EDITMSG, 'commit', 'HEAD']` to `prepare-commit-msg`. Fails: `'commit'` is not a `PrepareCommitMsgSource` (type error), then args lack `HEAD`. GREEN: widen the union, branch the args.
2. RED — `file: 'MERGE_MSG'` writes and re-reads `<gitDir>/MERGE_MSG` and passes that path to both hooks; `COMMIT_EDITMSG` is not created. Fails: the helper always uses COMMIT_EDITMSG. GREEN: path from `file`.
3. RED — `edited: 'new subject'`: `prepare-commit-msg` sees the original bytes, `commit-msg` sees `new subject`, result is `new subject\n`. Fails: no editor write. GREEN: write `edited` between the hooks.
4. GUARD — without `edited`, a `prepare-commit-msg` rewrite reaches `commit-msg` and the result (re-read after hooks, today's code).
5. RED — `cleanup: 'strip'` drops `#` lines from the re-read text. Fails: sanitizeMessage keeps comment lines. GREEN: cleanup switch.
6. RED — no runner: `edited` is returned; `cleanup: 'strip'` strips. Fails: returns `message` untouched. GREEN: no-runner branch. GUARD: no runner, no options ⇒ `message` returned unchanged (existing row).
7. REFACTOR — move `treeAfterHook` → `indexTreeAfterHook`; GUARD commit.test.ts + commit-hooks.test.ts. Keep each function < 20 lines (extract `messageArgs`, `cleaned`).

### Gate

`npx vitest run test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/commands/commit.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/commit-hooks.ts src/application/commands/commit.ts test/unit/application/commands/internal/commit-hooks.test.ts && npm run check:spelling`

### Commit

`refactor(commit): let the message-hook helper take a message file, a commit source, an editor text and strip cleanup`

## Part 4 — `reword` fires `post-rewrite amend`

### Context

- Edit `src/application/commands/rebase.ts`: `amendMessage(ctx, produced, message)` (~line 1638) gains `await fireAmendRewrite(ctx, produced, created)` after `commitAndAdvance` (`fireAmendRewrite` ~line 656 sends `post-rewrite amend` with `<old> <new>\n`). Return `created`.
- Edit `test/unit/application/commands/rebase.test.ts`: reword describes at ~2198 ("Given a reword whose base fast-forwards"), ~2227 ("…does not fast-forward"), ~2744 ("Given a reword scheduled after a stop"). Helpers in file: `amendRewrites(runner)`, `rebaseRewrites(runner)` (~line 50), `seedTopicConflict(hooks?)` (~2354: `t1` adds a.txt, `t2` f.txt=TOPIC, `t3` c.txt; main `m1` f.txt=MAIN), `seedLinear()` (~1971).
- Edit `test/integration/rebase-interop.test.ts`: I8 (W1 `pick t1, reword t2, pick t4` unchanged message ⇒ `post-rewrite amend X X`, then `rebase`; W2 two-commit topic, `reword t2` → `new subject` ⇒ reflog `rebase (reword): t2` then `rebase (reword): new subject`, `amend X Y`, `rebase <t2> Y`) and the A7/A12 rows (`pick t1, pick t2, reword t3` / `pick t1, {squash,fixup} t2, reword t3`, skip at `t2` ⇒ `amend: tip tip` then as A4). Use `installPostRewriteLog`/`rewriteGroups`/`gitRebaseTodo` from test/integration/rebase-hook-log.ts. git's `reword` with `GIT_EDITOR=true` keeps the message; for W2 set `GIT_EDITOR` to a script writing `new subject`.

### TDD steps

1. RED — `pick t1, reword t2` (message unchanged): `amendRewrites(runner)` = one call with stdin `` `${X} ${Y}\n` `` (X = the pick, Y = HEAD). Fails: no `post-rewrite amend` call (empty list).
2. RED (interop, one `it` each: I8 W1, I8 W2, A7, A12) — run each and see it red: git's log has the `amend` line, tsgit's has none.
3. GREEN — the `fireAmendRewrite` line; steps 1–2 go green.
4. GUARD — step 1 with a changed message (`reword` carrying `message: 'new subject'`): stdin `X Y`, Y's message `new subject\n`. Passes after step 3.
5. REFACTOR — none.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): fire post-rewrite amend for a reword, as git does`

## Part 5 — The reword amend fires git's commit hooks; a refusal stops then throws

First part where a returning method throws (ADR-1320): `!`.

### Context

- Edit `src/application/commands/rebase.ts`:
  - `stepReword(ctx, inst, cData, head, onEmpty): Promise<Step>` (~1616) and `amendMessage` (~1638). New order (K5):
    `runPreCommitHook(ctx, false)` → tree = ran ? `indexTreeAfterHook(ctx)` : `producedData.tree` →
    `applyCommitMessageHooks(ctx, producedData.message, { source: 'commit', noVerify: false, allowEmptyMessage: false, ...(supplied !== undefined ? { edited: supplied } : {}) })`
    → `commitAndAdvance` (reflog `rebaseRewordReflog(subjectLine(message))`, carried headers as today) →
    `runInformationalHook(ctx, 'post-commit')` → `fireAmendRewrite(ctx, produced, created)`.
    `supplied` = `sanitizeMessage(inst.message, …)` only when `inst.message !== undefined` (a resumed reword passes none, so a `prepare-commit-msg` rewrite survives). `prepare-commit-msg` sees the picked message raw (ADR-1322: no editor template).
  - `Step` union (~1526) gains `{ readonly kind: 'hook-refused'; readonly created: ObjectId; readonly error: TsgitError }`; `stepReword` returns it when `hookRefusal` yields an error.
  - `replayStep` (~2120) handles `'hook-refused'`: persist like `stopForDroppedEdit` (~2168: `persistInteractiveStop` with `stoppedLineFields(line, line.cData.message)`, `rewritten: replay.rewritten`, **no amend file**), then `throw step.error`. HEAD is already X (the pick moved it).
- Edit `src/application/commands/internal/commit-hooks.ts`: add `export const hookRefusal = async (run: () => Promise<unknown>): Promise<TsgitError | undefined>` — `undefined` on success; the error when `err instanceof TsgitError && err.data.code === 'HOOK_FAILED'`; rethrow anything else (DC-P4).
- Edit `test/unit/application/commands/fixtures.ts`: add `scriptedHookRunner(ctx-getter, script)` (DC-P5) — returns `{ runner, log }` where `log` entries are `{ name, args, file?: string }` (file = bytes of `args[0]` when it is a path, read at call time); `script[name]` may set `exitCode`, `rewrite` (text written to `args[0]`), or `effect(ctx)` (e.g. write + `add` a file).
- Edit `test/unit/application/commands/rebase.test.ts` (reword blocks, see Part 4).
- Edit `test/integration/rebase-hook-log.ts`: add `installHookLog(dir, names)` — one script per hook appending `<name> <args with arg1 basename'd>` and, for `prepare-commit-msg`/`commit-msg`, `<bytes>` + the file content, to `$(git rev-parse --git-dir)/hook.log`; flag files `hook-fail-<name>` (exit 1), `hook-rewrite-<name>` (overwrite `$1` with `rewritten by <name>`), `hook-stage-<name>` (`echo z > z && git add z`); `readHookLog`, `truncateHookLog`, `setHookFlag`, `clearHookFlags`. Hook bodies depend only on `PATH`.
- Edit `test/integration/rebase-interop.test.ts`: I23 (K5–K7), I24 (K8 `it.each` over `pre-commit`, `prepare-commit-msg`, `commit-msg`, then `continue`), X4. git expectations (K5): after the pick X: `pre-commit`; `prepare-commit-msg COMMIT_EDITMSG commit HEAD`; `commit-msg COMMIT_EDITMSG` (file = editor output); amend Y; `post-commit`; `post-rewrite amend X Y`. Compare git's log from its first `pre-commit` line (K10 pair precedes it). DC-8/ADR-1322: compare only the message part of git's `prepare-commit-msg` file (git appends its editor template after `\n`). K8: exit 1, `Could not apply …`; HEAD = X (reflog only `rebase (reword): t2`); no rebase-merge/amend; `REBASE_HEAD` and `stopped-sha` present; later hooks absent; `continue` ends at X with only `post-rewrite rebase` (`<t2> X`), no `amend` call.

### TDD steps

One RED per row, each run and seen red before its GREEN.

1. RED — K5 order: `pick t1, reword t2 (message 'new subject')` with the scripted runner: log names = `pre-commit`, `prepare-commit-msg` (args `[<gitDir>/COMMIT_EDITMSG, 'commit', 'HEAD']`, file `t2 subject\n`), `commit-msg` (file `new subject\n`), `post-commit`, `post-rewrite` (`amend`). Fails: only `post-rewrite` calls are logged. GREEN: hook calls in `amendMessage` with tree = `producedData.tree`, `edited` passed only when `inst.message` is defined.
2. RED — K7: `pre-commit` effect stages `z.txt`; Y's tree holds `z.txt`. Fails: Y's tree is the pick's. GREEN: `indexTreeAfterHook` when `runPreCommitHook` returned true.
3. GUARD — resumed reword (no `message`, reached after an edit stop is continued) with a `prepare-commit-msg` rewrite ⇒ Y carries `rewritten by prepare-commit-msg` (no `edited` is passed when `inst.message` is undefined). GUARD — a `commit-msg` rewrite lands, reflog `rebase (reword): rewritten by commit-msg` (applyCommitMessageHooks re-reads the file). GUARD — with no hook runner wired, a supplied message still lands (Part 3's no-runner branch returns `edited`).
4. RED — K8, `it.each` over the three blocking hooks (isolated rows): try/catch ⇒ `data.code === 'HOOK_FAILED'`, `data.hook === <name>`, `data.exitCode === 1`; HEAD = X; `rebase-merge/stopped-sha` = `t2`; `rebase-merge/amend` absent; no log entry after the refusing hook. Fails: the throw escapes before any stop is written (`stopped-sha` missing). GREEN: `hookRefusal`, the `'hook-refused'` Step arm, the `replayStep` branch.
5. GUARD — K8 then `rebaseContinue` with the hook healed: HEAD stays X; `rebaseRewrites` stdin ends `` `${t2} ${X}\n` ``; `amendRewrites` empty. Passes: `resumeInteractiveStop` keeps a clean HEAD with no `amend`, `heldSources` adds the stopped commit (verified in rebase.ts ~2362, ~2323). GUARD: a runner that rejects with a plain `Error` makes `rebaseRun` reject with that same error (hookRefusal rethrows) and writes no `stopped-sha`.
6. RED/GUARD (interop) — I23 rows K5, K6, K7; I24 `it.each`; X4 both directions (git's refused reword continued by tsgit is expected GUARD; tsgit's continued by git is RED until step 4). Write each, run, classify by what you observe; never assume.
7. REFACTOR — keep `amendMessage` < 20 lines (extract `rewordTree`, `rewordMessage`).

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/internal/commit-hooks.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts src/application/commands/internal/commit-hooks.ts test/unit/application/commands/fixtures.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-hook-log.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase)!: fire git's commit hooks on a reword and stop the rebase when one refuses`

## Part 6 — `continue` fires `prepare-commit-msg` and `post-commit` for every stop kind

### Context

- Edit `src/application/commands/rebase.ts`:
  - `commitStoppedResolution(ctx, state, tree, { head, mergeHead })` (~1256): after `assertDiffConfigValid`, route the message through `applyCommitMessageHooks(ctx, <file text>, { source: 'message', noVerify: true, allowEmptyMessage: false, cleanup: 'strip' })`, commit, then `runInformationalHook(ctx, 'post-commit')` before `removeCommittedState`.
  - `commitFixupResolution(ctx, state, tree, currentHead)` (~2412): same, `post-commit` before `fireAmendRewrite` (K9: meld ⇒ `prepare-commit-msg`, commit, `post-commit`, `post-rewrite amend`).
  - What the file holds: H12 pins the octopus continue (file = the original message). For a pick stop and a meld stop, **probe git first** in a `mktemp -d` throwaway (T4 `pick t1..t4`, conflict at `t3`, resolve, `--continue` with a logging `prepare-commit-msg` that copies `$1`) and write exactly those bytes (raw `state.message` vs the cleaned one). The RED asserts the probed bytes literally.
  - A refusal leaves the stop intact: both functions throw before `commitAndAdvance`, and nothing is removed earlier (`continueStop` ~1195, `resumeInteractiveStop` ~2362 — verified).
- Edit `test/unit/application/commands/rebase.test.ts`: conflict-continue blocks (flat: `seedConflict()` ~1434; interactive pick and meld: "Given a squash whose meld conflicts" ~2945, "Given a fixup whose meld conflicts" ~3256).
- Edit `test/unit/application/commands/rebase-merges.test.ts`: "Given the recreated merge conflicts" (~283) for the two-parent `merge -C` continue.
- Edit `test/integration/rebase-interop.test.ts`: I25 — K9 after a pick stop and after a meld stop (`pick t1, squash t3`): `prepare-commit-msg COMMIT_EDITMSG message`, `post-commit` (meld: then `post-rewrite amend`); no `pre-commit`, no `commit-msg`. Fixture with no pick after the continued line.
- Edit `test/integration/rebase-merges-interop.test.ts`: two-parent `merge -C` stop continued — same hook pair (truncate the log before `continue`; compare through the first `post-commit`).

### TDD steps

1. RED — flat pick stop, `rebaseContinue`: scripted log = `prepare-commit-msg` `[<gitDir>/COMMIT_EDITMSG, 'message']` with the probed bytes, then `post-commit`. Fails: no hook fires. GREEN: hooks in `commitStoppedResolution`.
2. GUARD — interactive pick stop continued: same log (same function). GUARD — two-parent merge stop continued (rebase-merges.test.ts): same pair.
3. RED — meld stop continued: log `prepare-commit-msg`, `post-commit`, `post-rewrite amend`. Fails: only `post-rewrite amend`. GREEN: hooks in `commitFixupResolution`.
4. GUARD — a `prepare-commit-msg` rewrite lands in the commit and the reflog `rebase (continue): rewritten by prepare-commit-msg` (GREEN uses the returned message).
5. GUARD, one row per function — `prepare-commit-msg` exit 1: try/catch `HOOK_FAILED` data; HEAD unchanged; `MERGE_MSG`, `rebase-merge/stopped-sha`, `rebase-merge/message` still present; the resolved index still staged (read the index entry for the resolved path). Passes because the hooks run before any write or removal.
6. RED (interop) — I25 rows and the two-parent row; red on main (tsgit logs nothing).
7. REFACTOR — share one `commitResolutionMessage(ctx, text)` helper between the two functions.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): fire prepare-commit-msg and post-commit when continue commits a resolution, as git does`

## Part 7 — A skipped meld member leaves its group

### Context

- Edit `src/application/commands/rebase.ts`:
  - `rebaseSkipInteractive(ctx, state)` (~2443): after the reset and `removeBranchState`, and after the `isEditStop` branch, route `state.currentFixups !== undefined` to new `skipMeldMember(ctx, ic, state, target): Promise<ReplaySeed>`; the replay call stays `replayInteractive(ctx, ic, target, seed)`.
  - `skipMeldMember` (this part, ADR-1313): `remaining = state.currentFixups.slice(0, -1)`.
    - `state.amend !== head` or `remaining.length === 0` ⇒ `resumedSeed(ctx, ic, { ...state, currentFixups: remaining }, head)`.
    - next todo line `squash`/`fixup` (use `ic.todo[0]`) ⇒ seed `group` = `{ baseMessage: firstCommitMessage(<message-squash>), members: remaining' messages (skip = action === 'fixup'), fixups: [...remaining], pending: [...held], inline: undefined }` — i.e. `reopenedMeldGroup` (~1171) parameterised by the fixup list instead of re-reading `current-fixups`; `rewritten: listed`.
    - otherwise ⇒ for now, `resumedSeed` with `remaining` (the re-commit lands in Part 8).
  - Helpers (read): `resumedSeed` (~2329), `heldSources` (~2323), `meldGroupFrom` (~1917), `MeldGroup` (~1755), `readMessageSquash`, `readCurrentFixups`, `readRewrittenPending` (internal/rebase-state.ts), `firstCommitMessage` (src/domain/rebase/squash-message.ts).
- Edit `test/unit/application/commands/rebase.test.ts`: new describe next to "Given a squash group whose second member conflicts" (~3331). New memory fixture `seedFourConflicting(hooks?)` (T4+): base f.txt=L; topic `t1` a.txt, `t2` b.txt, `t3` f.txt=TOPIC, `t4` c.txt + f.txt=T4; main `m1` f.txt=MAIN. Subjects `t1 subject` … so messages are `t<n> subject\n`.
- Edit `test/integration/rebase-interop.test.ts`: I6 — G7, G8, G9 bytes at the second stop, then `continue` (healing the conflict to git's resolution) to the end and compare the final message (G10, unprobed: pin it from git in this row).
- Pinned (git 2.56.1): G7 `pick t1, squash t2, squash t3, squash t4`, skip at `t3` ⇒ stops at `t4`: `current-fixups` = `squash <t2>\nsquash <t4>` (95 bytes), `message-squash` 152 bytes = `# This is a combination of 3 commits.` / 1st `t1` / `#2` `t2` / `#3` `t4`, `rewritten-pending` = `<t1>\n<t2>\n<t3>\n`. G8 `pick t1, fixup t2, squash t3, fixup t4` ⇒ `fixup <t2>\nfixup <t4>` (93 bytes), `message-squash` 172 bytes. G9 `pick t1, squash t3, fixup t4` ⇒ `fixup <t4>` (46 bytes), `message-squash` 124 bytes (identical on main).

### TDD steps

1. RED — G9: after `rebaseSkip`, `current-fixups` = `fixup <t4>`. Fails: keeps `squash <t3>` (94 bytes).
2. RED — G7 `current-fixups` = `squash <t2>\nsquash <t4>`. Fails: keeps `squash <t3>`.
3. GREEN — `skipMeldMember` with `remaining` threaded into `resumedSeed` (both rows go green).
4. RED — G7 `message-squash` starts `# This is a combination of 3 commits.` and numbers `t4` `#3` (assert exact bytes). Fails: HEAD's raw template nests a second `combination of 2` header. GREEN — reopened group from `message-squash` + remaining members.
5. GUARD — G8 bytes (members carry `skip` from the action). GUARD — `rewritten-pending` = `<t1>\n<t2>\n<t3>\n` (held = pending + stopped).
6. RED (interop I6) — G7, G8, G9 rows red on main (current-fixups), then green; G10 final-message row classified as observed.
7. REFACTOR — `reopenedMeldGroup(ctx)` becomes a thin reader over the parameterised builder; < 20 lines each.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): drop a skipped meld member from its group, as git does`

## Part 8 — A skip that ends a group re-commits it, firing git's commit hooks

### Context

- Edit `src/application/commands/rebase.ts`:
  - `skipMeldMember` third arm (HEAD still `amend`, members remain, next line not `squash`/`fixup`):
    1. `writeCurrentFixups(ctx, remaining)` **before** any hook (K4: git dropped the line first).
    2. `recommitGroup(ctx, state, head)`: `applyCommitMessageHooks(ctx, headData.message, { source: 'commit', noVerify: true, allowEmptyMessage: false, cleanup: 'strip' })` over HEAD's raw message (ADR-1322: message only) → `commitAndAdvance({ tree: headData.tree, parent: headData.parents[0], expected: head, author: headData.author, message, reflog: rebaseContinueReflog(subjectLine(message)), carried: amendedExtraHeaders(headData.extraHeaders) })` → `runInformationalHook(ctx, 'post-commit')` → `fireAmendRewrite(ctx, head, created)` → `dropFixupGroup(ctx)`.
    3. seed `{ applied: [], rewritten: [...listed, ...held.map((s) => [s, created])] }` with `held` = `heldSources` (the skipped member included).
  - Extract the shared body with `commitFixupResolution` (~2412, already hooked by Part 6): `commitGroup(ctx, { tree, head, text, hookSource })` — hookSource `'message'` for continue, `'commit'` for the re-commit (design § 1). No copy.
  - A `HOOK_FAILED` from `prepare-commit-msg` propagates (no catch): the reset, the branch-state removal and the shortened `current-fixups` are on disk = K4.
- Edit `src/application/commands/internal/rebase-state.ts`: add `writeCurrentFixups(ctx, fixups: ReadonlyArray<CurrentFixup>): Promise<void>` writing rebase-merge/current-fixups with the same serialisation `writeStopMarkers` uses (`<action> <oid>` joined by `\n`, no final LF). Reuse the existing serialiser if one is extractable; no second copy.
- Edit `test/unit/application/commands/internal/rebase-state.test.ts`: one row for `writeCurrentFixups` bytes.
- Edit `test/unit/application/commands/rebase.test.ts`: use `seedFourConflicting` (Part 7) or a T4 seed (t3 conflicting, t4 clean).
- Edit `test/integration/rebase-interop.test.ts` and `test/integration/rebase-hook-log.ts` (only if a new helper is needed): I5 (G1–G6 `it.each`: HEAD~n message bytes, tree, reflog subjects, `post-rewrite` logs), I21 (K1–K3), I22 (K4 then `continue` / `skip`), X1 (git stops / tsgit skips and the reverse).
- Pinned (git 2.56.1): G1 `pick t1, squash t2, squash t3`, skip at `t3` ⇒ message `t1\n\nt2\n` (tsgit fixture: `t1 subject\n\nt2 subject\n`), reflog `rebase (continue): t1`, `post-rewrite amend g g'`, `rebase` maps `t1..t3` → `g'`. G5 fixup chain ⇒ `t1\n`. G6 `squash t2, fixup t3` ⇒ `t1\n\nt2\n`; `fixup t2, squash t3` ⇒ `t1\n`. K1 hooks: `prepare-commit-msg COMMIT_EDITMSG commit HEAD`, re-commit, `post-commit`, `post-rewrite amend`; no `pre-commit`, no `commit-msg`; K2 file = HEAD's raw message only (124 bytes) — compare whole file; K1 compare the message part only (git appends its editor template, ADR-1322). K4: `skip` exits 1 (`error: could not commit staged changes.`), HEAD = g, clean tree, `current-fixups` = `squash <t2>`, `amend` = g, `rewritten-pending` = `<t1>\n<t2>\n`, `REBASE_HEAD` kept, no `MERGE_MSG`/`CHERRY_PICK_HEAD`; then `continue` or `skip` ends at g (raw template message), no `amend` call, `rebase` maps t1, t2, t3 → g.

### TDD steps

1. RED — G1: after `rebaseSkip`, HEAD message `t1 subject\n\nt2 subject\n`, HEAD's parent and tree equal g's, top reflog `rebase (continue): t1 subject`, `amendRewrites` = `[g g']`, `rebaseRewrites` stdin maps t1, t2, t3 to g'. Fails: HEAD keeps the raw template, no amend call. GREEN: `writeCurrentFixups` + `recommitGroup` without hooks.
2. GUARD, `it.each` over next-line kinds `pick`, `drop`, `edit`, `reword`, end of todo ⇒ re-commit happens (assert message bytes); over `squash`, `fixup` ⇒ no re-commit (Part 7 path). GUARD G5, G6 messages (strip cleanup drops the template's comment lines).
3. GUARD, isolated guards — `amend !== head` (S5: commit by hand at the stop, then skip ⇒ no `amend` call, HEAD = the by-hand commit); `remaining.length === 0` (`pick t1, squash t2`, skip ⇒ no re-commit, HEAD = g).
4. RED — K1: scripted log = `prepare-commit-msg` `[<gitDir>/COMMIT_EDITMSG, 'commit', 'HEAD']` with file = HEAD's raw message, then `post-commit`, then `post-rewrite amend`; no `pre-commit`/`commit-msg` entry. Fails: no hook. GREEN: `commitGroup` with hookSource, shared with `commitFixupResolution`.
5. GUARD — K3 rewrite lands (strip-cleaned) with reflog `rebase (continue): rewritten by prepare-commit-msg`.
6. GUARD — K4 refusal: try/catch `HOOK_FAILED` (`hook: 'prepare-commit-msg'`, `exitCode: 1`); HEAD = g; `current-fixups` = `squash <t2>`; `rewritten-pending` = `<t1>\n<t2>\n`; `REBASE_HEAD` present; then healed `rebaseContinue` ⇒ HEAD = g, `amendRewrites` empty, `rebase` stdin maps t1, t2, t3 → g; separate row with `rebaseSkip` instead (remaining empty ⇒ Part 7 path). Passes because step 1 wrote `current-fixups` before the hook.
7. RED/GUARD (interop) — I5, I21, I22, X1, each classified by running. `writeCurrentFixups` row in rebase-state.test.ts: RED (not exported) then GREEN.
8. REFACTOR — functions < 20 lines; `skipMeldMember` arms as early returns.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/internal/rebase-state.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts src/application/commands/internal/rebase-state.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/internal/rebase-state.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): re-commit a group a skipped member ends, firing git's commit hooks`

## Part 9 — `merge -C` over an octopus: fast-forward, clean, last-head conflict, pre-last failure

### Context

- Edit `src/application/commands/internal/rebase-merges-steps.ts`:
  - `recreateMerge(ctx, step: MergeStep): Promise<MergeStepOutcome>` (today: `const [label, ...octopus] = step.labels; if (octopus.length > 0) throw unsupportedOperation(...)`). Replace the throw with an octopus arm when `step.labels.length > 1`: `ids = await Promise.all(labels.map(lookupLabel))`; `keepsOriginalParents(step, ids.map(id))` ⇒ `fastForwardHead(ctx, step.source, step.reflogAction)` (O2, `rebase: fast-forward`). Else `octopusMerge(ctx, step.head, ids.map(({ id }) => ({ id, name: id })), (merged) => workTreeTakes(ctx, oursEntries, merged))` (remotes named by full oid; `oursEntries` = `flattenEscapedTree` of HEAD's tree).
  - clean ⇒ `writeOctopusTree(ctx, { target: result.tree, head: headTree })` (refusal ⇒ return it); `writeMergeHeads(ctx, ids)`; `writeMergeMode(ctx, 'never')`; `writeMergeMsg(ctx, original.message)`; `writeOrigHead(ctx, step.head)`; commit `parents: [step.head, ...ids]`, tree = `result.tree`, original author + message, current committer; HEAD set with reflog `rebaseOctopusMergeReflog(ids)`; remove `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` (not `ORIG_HEAD`). Generalise `commitMerge`/`advanceHeadToMerge` to take the parent list and reflog text rather than copying them.
  - conflict ⇒ `writeOctopusConflict(ctx, { ours, result }, async (paths) => { writeMergeHeads; writeMergeMode 'never'; writeMergeMsg(`${message}\n${conflictsHint(paths)}`); writeOrigHead })`; return `{ kind: 'conflict', conflicts: result.conflicts }`. No `AUTO_MERGE`, no hook.
  - `OCTOPUS_MERGE_FAILED` thrown by `octopusMerge` (a head before the last conflicts) ⇒ catch only that code (rethrow others), `writeMergeMsg(ctx, original.message)`, no `MERGE_HEAD`, no work-tree change, return `{ kind: 'conflict', conflicts: [] }` (ADR-1318).
  - `{ kind: 'refused' }` from `octopusMerge` ⇒ DC-P2: probe git first (an untracked occupant where the octopus adds a path), then implement the pinned outcome or raise a blocker.
  - `advanceFlat` / `stopOnConflict` in rebase.ts need no change: a merge stop already records `[oid, cur]` and persists `stopped-sha`, `REBASE_HEAD`, `done`, `rewritten-list`; `persistStop` writes no `MERGE_MSG` for a merge commit (verified, rebase.ts ~571, ~711).
- Edit `src/domain/reflog/reflog-messages.ts`: `rebaseOctopusMergeReflog(heads: ReadonlyArray<string>)` ⇒ `` `merge ${heads.join(' ')}: Merge made by the 'octopus' strategy.` `` (internal; module not barrel-exported).
- Edit `test/unit/domain/reflog/reflog-messages.test.ts`: one row.
- Edit `test/unit/application/commands/internal/rebase-merges-steps.test.ts` (`describe('recreateMerge'` ~80): memory fixture with `base`, `s1`, `s2` off base, a head `p`, and an original three-parent commit built with `createCommit` (`parents: [p, s1, s2]`); for the rebased case use new heads so `keepsOriginalParents` is false; labels `['s1', 's2']` resolved via `refs/rewritten/s1` (one row) and via a commit-ish (one row).
- Edit `test/integration/rebase-merges-interop.test.ts`: new `Shape`s O, O-ff, O-last, O-mid (design fixtures table; O-mid builds the three-parent original with `git commit-tree`); rows I10 (O1: `state()` equal — log with three parents, `headLog` merge entry, `ORIG_HEAD` = p'), I11 (O2), I12 (O3 stop: `MERGE_HEAD` 82 bytes, `MERGE_MODE` `no-ff`, `MERGE_MSG` per H11 rule, index `git ls-files --stage`, `rewritten-list` ends `<octopus> <p'>`, `done` ends at the `merge -C` line, no `AUTO_MERGE`), I15a (O6 stop: clean tree and index, no `MERGE_HEAD`, `MERGE_MSG` = original). git exits 1 at O3/O6; tsgit returns `{ kind: 'conflict', … }`. Conflict-marker bytes inside `f` differ (ledger 32.83): compare the index, not the file bytes. Install no hook in these rows.

### TDD steps

1. RED — reflog builder row. Fails: not exported. GREEN.
2. RED — O2 fast-forward: `recreateMerge` with labels whose ids are the original's parents 2..n and `head` = parent 1 ⇒ outcome `committed` with `id = source`, HEAD = source, reflog `rebase: fast-forward`. Fails: throws `UNSUPPORTED_OPERATION`. GREEN: the label lookup + `keepsOriginalParents` arm.
3. RED — O1 clean: outcome `committed`, commit parents `[head, s1', s2']`, author/message original, HEAD reflog = builder text, `ORIG_HEAD` = head, no `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` left, index tree = merged tree. Fails: no clean arm. GREEN.
4. RED — O3 last-head conflict: outcome `conflict` with `f`; `MERGE_HEAD` = `` `${s1}\n${s2}\n` ``; `MERGE_MODE` = `no-ff`; `MERGE_MSG` = message + `\n` + conflicts hint (59 bytes for a 40-byte message); `ORIG_HEAD` = head; stages 1/2/3 for `f`. Fails: no conflict arm. GREEN.
5. RED — O6 pre-last failure: outcome `{ kind: 'conflict', conflicts: [] }`; work tree and index unchanged; `MERGE_MSG` = message; no `MERGE_HEAD`. Fails: `OCTOPUS_MERGE_FAILED` escapes. GREEN: the code-checked catch. GUARD: a non-`OCTOPUS_MERGE_FAILED` error propagates.
6. GUARD — labels resolved through `refs/rewritten/` and through a commit-ish (`lookupLabel`, existing).
7. RED (interop) I10, I11, I12, I15a — each red on main (UNSUPPORTED_OPERATION), green after.
8. REFACTOR — `recreateMerge` dispatches to `recreateTwoHead` / `recreateOctopus`; each < 20 lines.

### Gate

`npx vitest run test/unit/application/commands/internal/rebase-merges-steps.test.ts test/unit/domain/reflog/reflog-messages.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-merges-steps.ts src/domain/reflog/reflog-messages.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/unit/domain/reflog/reflog-messages.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`feat(rebase): recreate an octopus merge under rebaseMerges, as git does`

## Part 10 — Continue and skip an octopus stop

### Context

- Edit `src/application/commands/rebase.ts`:
  - `continueStop(ctx, state)` (~1195): `readMergeHead` → `readMergeHeads` (internal/merge-state.ts; returns every line, `undefined` when absent/empty; a two-parent file without LF still yields one id — verified).
  - `commitResolution(ctx, state, tree, parents: { head, mergeHead })` (~1212), `concludeCleanStop(ctx, mergeHead)` (~1229), `commitStoppedResolution(ctx, state, tree, { head, mergeHead })` (~1256) and `commitAndAdvance(ctx, spec)` (~1496, `mergeParent?: ObjectId`, `parents: [spec.parent, spec.mergeParent].filter(...)`) switch to `mergeParents: ReadonlyArray<ObjectId>` (empty = none). `resumeInteractiveStop` passes `[]`.
- Edit `test/unit/application/commands/rebase-merges.test.ts`: octopus seed via `seed` (~54) extended, or a local seed with an octopus original (`createCommit` three parents); rows below.
- Edit `test/integration/rebase-merges-interop.test.ts`: I13 (O4: resolve O3 with `f`=`R`, `continue` ⇒ `rebase (continue): Merge branches 's1' and 's2' into topic`, three parents), I14 (O5 skip ⇒ `q` lands on p'), I15b (O7: O6 then `continue` with nothing staged ⇒ merge dropped), X2 (git stops on O3, tsgit continues; and the reverse ⇒ same three-parent result), I20 (H11: no hook fires at the O3 stop; H12: at `continue` `prepare-commit-msg COMMIT_EDITMSG message` with file = the original message, then `post-commit`; a `prepare-commit-msg` rewrite lands in the commit and reflog; a refusing one ⇒ git exits 1, tsgit throws `HOOK_FAILED`, HEAD stays p', the resolved index stays). Use `installHookLog` from test/integration/rebase-hook-log.ts.

### TDD steps

1. RED — `rebaseRun` on an O-last memory seed, resolve `f`, `rebaseContinue` ⇒ HEAD's parents = `[p', s1', s2']`. Fails: two parents (only the first `MERGE_HEAD` line is read). GREEN: `mergeParents` list end to end.
2. GUARD — the existing two-parent stop (`MERGE_HEAD` without LF) continues to a two-parent commit (rebase-merges.test.ts ~283 block). Passes: `readMergeHeads` trims and filters.
3. GUARD — `rebaseRun` on O-last returns `{ kind: 'conflict', commit: <octopus>, conflicts: [f…] }` and on O-mid `conflicts: []`; `rewritten-list` ends `<octopus> <p'>` (Part 9 + `stopOnConflict`).
4. Classify by running (RED if red, GUARD otherwise; fix in `rebaseSkip`/`continueStop` if red) — O5 `rebaseSkip` after O3 drops the merge, `q` on p'; O7 `rebaseContinue` after O6 with nothing staged keeps p' and replays `q`.
5. RED/GUARD (interop) — I13, I14, I15b, X2, I20, each classified by running.
6. REFACTOR — none expected.

### Gate

`npx vitest run test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): commit every MERGE_HEAD parent when an octopus stop is continued, as git does`

## Part 11 — The octopus recreation fires git's merge hooks; a refusal stops then throws

### Context

- Edit `src/domain/hooks/hook-name.ts`: add `| 'pre-merge-commit'` (public union widening, additive per ADR-300/D-6).
- Regenerate `reports/api.json` with `npm run docs:json` and commit it in this part (prepush `check:doc-typedoc`; the large typedoc-id diff is normal). Run `npm run check:doc-typedoc` once before committing.
- Edit `src/application/commands/internal/rebase-merges-steps.ts`, octopus clean arm, after the state files (H1 order):
  `const ran = await runBlockingHook(ctx, 'pre-merge-commit')` → `applyCommitMessageHooks(ctx, original.message, { file: 'MERGE_MSG', source: 'merge', noVerify: false, allowEmptyMessage: false })` → commit with `result.tree` (never the index a hook changed, H9) and the returned message (reflog text unchanged, H2) → remove `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` → `runInformationalHook(ctx, 'post-merge', { args: ['0'] })` (exit ignored, H10). Wrap the three blocking hooks in `hookRefusal` (internal/commit-hooks.ts, Part 5): on refusal writeMergeMsg(ctx, original.message + LF) (41 bytes, whatever a hook wrote) and return new `MergeStepOutcome` arm `{ kind: 'hook-refused'; error: TsgitError }`. Work tree, index, `MERGE_HEAD`, `MERGE_MODE`, `ORIG_HEAD` stay as written. Do not capture `runBlockingHook`'s `'ran'` here (unused until Part 12). `writeOctopusTree` (Part 2) has committed and released the index lock before the hooks run, so a hook may `git add`.
- Edit `src/application/commands/rebase.ts`: `LineOutcome` / `advanceFlat` (~833) gain `case 'hook-refused'`: `await stopOnConflict(ctx, rc, { index, cur: flat.cur }, [], flat.rewritten)` then `throw outcome.error` (ADR-1320: state first). `replayOne`'s outcomes are untouched.
- Edit `test/unit/application/commands/rebase-merges.test.ts` (unit rows at command level: they cover both the steps arm and the `advanceFlat` branch; DC-P5 scripted runner from fixtures.ts).
- Edit `test/integration/rebase-merges-interop.test.ts`: I16 (H1–H3, H10), I17 (`it.each` over `pre-merge-commit`, `prepare-commit-msg` (source `merge` only — the flag script tests `$2`), `commit-msg`), I18 (H7 continue, H8 skip), X3 (git's hook-refused stop continued by tsgit and the reverse). Pinned H1: `pre-merge-commit` (no argument); `prepare-commit-msg .git/MERGE_MSG merge`; `commit-msg .git/MERGE_MSG`; commit; `post-merge 0`; both message hooks see 40 bytes; no `pre-commit`/`post-commit` for the merge. H4–H6 state: HEAD = p', no merge reflog entry, stage-0 merged index (`s1`, `s2` staged), `MERGE_HEAD` 82 bytes, `MERGE_MODE` `no-ff`, `MERGE_MSG` 41 bytes (original + `\n` even after a `prepare-commit-msg` rewrite), `ORIG_HEAD` = p', `REBASE_HEAD` and `stopped-sha` = the octopus, `rewritten-list` ends `<octopus> <p'>`, `done` ends at `merge -C`, todo opens `pick q`, no `AUTO_MERGE`, no later hook. H7: `continue` ⇒ three parents, original message, reflog `rebase (continue): Merge branches 's1' and 's2' into topic`, hooks `prepare-commit-msg COMMIT_EDITMSG message` + `post-commit` only, `post-rewrite rebase` lists `<octopus> <p'>` and `<octopus> <merge'>`. H8: `skip` ⇒ `q` on p', `post-rewrite rebase` lists `<octopus> <p'>` twice.

### TDD steps

1. RED — H1 (O fixture, scripted runner): log = `pre-merge-commit` `[]`, `prepare-commit-msg` `[<gitDir>/MERGE_MSG, 'merge']` file 40 bytes, `commit-msg` `[<gitDir>/MERGE_MSG]` file 40 bytes, `post-merge` `['0']`; no `pre-commit`/`post-commit`. Fails: `'pre-merge-commit'` is not a `HookName`, then no hook fires. GREEN: widen `HookName`, add the calls.
2. GUARD — H2 `prepare-commit-msg` rewrite and H3 `commit-msg` rewrite land in the octopus message; reflog stays the octopus text. GUARD — H10 `post-merge` exit 1 ⇒ `rebased` (runInformationalHook ignores the exit).
3. RED — H4 `pre-merge-commit` exit 1: try/catch `HOOK_FAILED` (`hook: 'pre-merge-commit'`, `exitCode: 1`); HEAD = p'; `MERGE_MSG` 41 bytes; `MERGE_HEAD` two LF-terminated lines; `MERGE_MODE` `no-ff`; `rebase-merge/stopped-sha` = octopus; `rewritten-list` last line `<octopus> <p'>`; no `prepare-commit-msg` entry in the log. Fails: the throw escapes with no stop (`stopped-sha` missing). GREEN: `hookRefusal` + `'hook-refused'` arm + `advanceFlat` case.
4. GUARD, isolated rows — H5 `prepare-commit-msg` exit 1 (log has `pre-merge-commit`, `prepare-commit-msg`, nothing after); H6 `commit-msg` exit 1 after a `prepare-commit-msg` rewrite ⇒ `MERGE_MSG` is the original + `\n`, not the rewrite.
5. GUARD — H7 `rebaseContinue` after H4 (Parts 6 and 10); H8 `rebaseSkip` after H4; H13 O2 fast-forward and O6 failure log no hook.
6. RED/GUARD (interop) — I16, I17, I18, X3, each classified by running.
7. REFACTOR — `recreateOctopus` stays < 20 lines (extract `commitOctopus`, `refuseOctopus`).

### Gate

`npx vitest run test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/hooks/hook-name.ts src/application/commands/internal/rebase-merges-steps.ts src/application/commands/rebase.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling && npm run check:doc-typedoc`

### Commit

`fix(rebase): fire git's merge hooks when an octopus is recreated and stop when one refuses`

## Part 12 — A change staged by `pre-merge-commit` refuses the next pick

### Context

- **Probe first** (ADR-1323, lesson 069), in a `mktemp -d` throwaway with git 2.56.1 and scrubbed env: fixture O with a `pre-merge-commit` that runs `echo z > z && git add z`, and the octopus line followed by each next-line kind: `pick q` (pinned H9: refuses, `hint: commit your changes or stash them to proceed.`, pick rescheduled, exit 1), `label`, `reset`, a two-parent `merge -C`, end of todo. Record each outcome (exit, HEAD, index, `done`/todo heads, `rewritten-list`); every recorded kind becomes one row below. A kind whose outcome needs machinery beyond the gate (e.g. `reset`/`merge` refusing differently) is a blocker `{ unit, reason, ≤3 options }`, not a guess.
- Edit `src/application/commands/internal/rebase-merges-steps.ts`: the octopus `committed` outcome carries `preMergeCommit: HookOutcome` (`'ran' | 'skipped'` from run-hook.ts) — the `MergeStepOutcome` `committed` arm gains an optional field; two-parent and fast-forward arms leave it absent.
- Edit `src/application/commands/rebase.ts`:
  - `FlatProgress` (~826) gains `stagedCheckDue: boolean` (set by `advanceFlat` when the outcome says `'ran'`; cleared after the next line).
  - Generalise `refuseDirtyIndexBeforeFirstPick(ctx, rc, cur)` (~742) into `refuseDirtyIndexBeforePick(ctx, rc, index, cur, rewritten)`: `writeRescheduledPick` with `done` = `[...rc.doneBefore, ...rc.todo.slice(0, index + 1)]`, `remaining` = `rc.todo.slice(index)`, `pickSha`, `rewritten` (field exists on `RescheduledPick`, rebase-state.ts ~126), then `throw workingTreeDirty({ localChanges: staged, untracked: [] })`. The first-pick call keeps its current bytes (index 0, `rewritten` empty) — GUARD with the existing "Given a staged gitlink and a --rebase-merges todo opening with a label" (~4449) and first-pick rows.
  - `replayFrom` loop: before `replayLine`, when `flat.stagedCheckDue` and the line is `pick`, run the check (no check otherwise: picks keep their cost).
  - `continue` after the refusal goes through `continueRescheduled` (~1120), which already re-tests the staged change.
- Edit `test/unit/application/commands/rebase-merges.test.ts`, `test/integration/rebase-merges-interop.test.ts` (I19 + one row per probed next-line kind; `hook-stage-pre-merge-commit` flag from rebase-hook-log.ts).

### TDD steps

1. GUARD — H9 first half: the octopus commit's tree lacks `z` (commit uses `result.tree`, Part 11) and `z` is staged after it.
2. RED — H9: `rebaseRun` throws `WORKING_TREE_DIRTY` with `localChanges: ['z']` (try/catch data); `rebase-merge/done` ends with `pick q`, `git-rebase-todo` opens with `pick q`; `rewritten-list` holds the octopus line; HEAD = octopus'. Fails: `q` is replayed with `z` committed into it. GREEN: the flag + generalised refusal.
3. GUARD — `pre-merge-commit` ran without staging ⇒ `pick q` replays (isolated row for the staged-paths-empty guard). GUARD — no hook installed (`'skipped'`) with a change staged some other way is out of reach (the octopus write leaves index = HEAD); do not write a row for it.
4. RED/GUARD per probed next-line kind (label, reset, merge, end of todo), one row each, classified by running against the probe's recorded outcome.
5. RED (interop I19 + next-line rows) — red on main-at-Part-11 (tsgit replays), green after.
6. REFACTOR — `refuseDirtyIndexBeforeFirstPick` becomes the `index 0` call of the generalised function (no second copy).

### Gate

`npx vitest run test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts src/application/commands/internal/rebase-merges-steps.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): refuse the pick after an octopus whose pre-merge-commit hook staged a change, as git does`

## Part 13 — Docs: hook table, rebase page, known divergence

Docs-only part, no `src/` delta.

### Context

- Edit `docs/known-divergences.md`: one row (ADR-1322) under `## Message only` (~line 129), id-free like its neighbours' style but without a backlog id (none is filed): when the sequencer runs `prepare-commit-msg` on git's editor paths (a group re-commit with a `squash` left in the chain; a `reword` amend), git writes the message + `\n` + its editor template (`# Please enter the commit message …`, author/date, rebase progress, staged-change list) into `COMMIT_EDITMSG`; tsgit writes the message only. Commits, reflogs and hook arguments are byte-equal; only a hook parsing the comment block differs. Proof: `GIT_EDITOR=true git rebase -i` with `pick t1, reword t2` and a `prepare-commit-msg` that copies `$1` ⇒ git's copy is 621-ish bytes with the template, tsgit's is the message bytes. Link ADR-1322.
- Edit `docs/use/primitives/run-hook.md` (hook table ~line 37): add `pre-merge-commit` (`rebase --rebase-merges` octopus recreation, blocking, no argument); extend `prepare-commit-msg` (`rebase`: `<path> commit HEAD` on a reword / group re-commit, `<path> message` on `continue`, `<gitDir>/MERGE_MSG merge` on an octopus), `commit-msg` (reword, octopus), `post-commit` (reword, group re-commit, `continue`), `post-merge` (octopus, `0`), `post-rewrite` (`amend` on reword, re-commit).
- Edit `docs/use/commands/rebase.md`: line ~178 (octopus `UNSUPPORTED_OPERATION`) ⇒ the recreation (fast-forward, clean three-parent commit, last-head conflict stop, `conflicts: []` stop for a pre-last failure); line ~238 `post-rewrite amend` also for `reword` and the group re-commit on skip; a section stating that `run`, `continue` and `skip` throw `HOOK_FAILED` (`hook`, `exitCode`, `stderr`) after writing git's stop state when a blocking hook refuses (reword, group re-commit on skip, continue commit, octopus), and that `continue`/`skip`/`abort` resume it.

### TDD steps

1. GUARD — `npm run check:doc-links` and `npm run check:doc-coverage` green after the edits.
2. GUARD — `npm run check:spelling` (add any new word to the file's `cspell:ignore` line, not a global dictionary).

### Gate

`npm run check:doc-links && npm run check:doc-coverage && ./node_modules/.bin/biome check docs/known-divergences.md docs/use/primitives/run-hook.md docs/use/commands/rebase.md && npm run check:spelling`

### Commit

`docs(rebase): document the octopus recreation, the sequencer's commit hooks and the editor-template divergence`

## After the parts

- Phase gate: `npm run validate`.
- Size: the design estimates +1.1–1.7 kB gzipped in total (octopus alone +0.6–1.0 kB). Do **not** touch size caps inside a part; after review, on a clean build (`rm -rf dist .wireit`), raise them once in a `chore(size)` commit.
- Mutation (validation phase): scoped buckets on rebase.ts (changed helpers), rebase-merges-steps.ts, octopus-worktree.ts, merge-worktree-write.ts, merge-state.ts, commit-hooks.ts with their eponymous suites plus rebase-merges.test.ts and commit.test.ts; kill targets per design § Mutation.
