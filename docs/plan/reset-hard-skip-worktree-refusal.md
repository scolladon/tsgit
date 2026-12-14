<!-- cspell:ignore uptodate lstat ENOENT ENOTDIR EACCES ctime trustctime checkstat filemode oneway ignorecase sparsecheckout inode APFS racy autostash -->
# Plan — reset-hard-skip-worktree-refusal

> Source: design doc docs/design/reset-hard-skip-worktree-refusal.md (its `## Decisions` and
> pinned matrix A1…F11) · Rulings: R-1385 (forced one-way refusal across `reset --hard`,
> `checkout -f`, `stash push`, rebase, the merge rewind), R-1386 (skip-worktree bit kept on write
> with sparse off, every writer), R-1387 (each surface keeps its would-overwrite code: `checkout -f`
> → `CHECKOUT_OVERWRITE_DIRTY`; `reset --hard`, `stash push`, rebase → `WORKING_TREE_DIRTY`),
> R-1388 (non-forced stale-stat rule for skip-worktree), R-1389 (`stash push` keeps `refs/stash`
> then refuses). DC4(a): breaking, `!`. DC6(a): a non-`ENOENT`/`ENOTDIR` `lstat` failure is
> rethrown, recorded in docs/known-divergences.md. DC7(a): no perf gate.
> Out of scope, no part touches them: the skip-worktree conflict writers (R-1362, R-1366–R-1368),
> `reset --keep`/`--merge`, the path-restore calls of checkout.ts (~753, ~778), a symlinked
> leading directory above a flagged entry, a symlink entry under `core.symlinks=false`.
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

Shared files, on purpose: src/application/primitives/materialize-tree.ts is edited by Part 2
(the refusal) and Part 3 (the bit migration) in two different functions; they are apart because
Part 2 is the breaking commit (`!`) and Part 3 changes every writer (checkout, merge,
fast-forward), a separate behaviour with its own flipping tests. apply-changeset.ts is edited by
Part 2 (pre-flight fold) and Part 6 (stale-stat predicate), different functions. The surfaces are
split into Part 4 (reset --hard, merge rewind, helper extraction) and Part 5 (checkout -f, stash
push) to stay under 6 edited files each.

Parts 7 and 8 are the cross-tool interop suite (harness bucket `cross-tool-interop`, no `src/`
delta). Each row spans several implementation parts, so they are standalone. A row that goes red
there exposes a defect in code an earlier part landed: the fix lands in Part 7/8 with a unit RED
first in the suite of the faulty module (that file is then added to the part's gate).

No docs part: the craft documentation phase owns docs/use/commands/{reset,checkout,stash}.md.

## Shared facts (every part reads this first)

Conventions. Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')` (or the 2-level
`describe('Given …, When …')` shortcut when one `it` lives under it), linted by
check:test-pyramid. Bodies `// Arrange` / `// Act` / `// Assert`. The system under test is the
FUNCTION, bound to `sut` (`const sut = reset;` then `await sut(ctx, …)`), never a result value.
Error data via try/catch on `.data` with `toEqual` on the whole data object (code AND every key),
never `toThrow(Class)` alone. No call-count spies (lesson 011): assert files, index entries,
refs, results. No ruling / design-row / backlog ids (R-1385, A3, DC6, 32.108 …) in source or test
text, titles included. No suppression comments (`@ts-ignore`, `biome-ignore`, `v8 ignore`, new
`Stryker disable`). 100% coverage; every conjunct of a new guard gets its own row. Functions < 20
lines, early returns, no boolean parameters, named constants, immutable data.

TDD discipline. One RED per behaviour, run before its code: write the test, run it, see it fail
for the stated reason, then write the code. A test that already passes at its step is a GUARD
(say why it passes), never RED. Never break code to watch a test fail.

Tooling. Implementers have no MCP tools: navigate with `rtk proxy grep -n '<anchor>' <file>` and
`sed -n 'a,bp' <file>`, edit with Edit. The rtk hook rewrites `grep` / `cat` / `ls` and turns
`npx vitest --version` into a full run; use `rtk proxy grep` for raw output and
`./node_modules/.bin/…` for binaries. Output over ~100 lines goes to a scratchpad file. After a
vitest watchdog kill, kill orphaned workers by pid. Line numbers below are approximate (this
branch at 296127de); the quoted anchors are exact. `git diff`/`git show` always with
`--no-ext-diff`.

Probe protocol (any git or tsgit probe; .claude/workflow/probes.md binds). A script file run with
`bash "$script"`, `set -euo pipefail` first; `d=$(mktemp -d) || exit 1`; every path from `"$d"`,
every variable quoted; never `rm`, `git reset`, `git checkout`, `git clean` outside `"$d"` (and no
deleting command at all — the throwaway is left in place). Env: `env -i PATH="$PATH"
HOME="$d/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$d/gitconfig" LANG=C`, `[user]` name and
email only, `-c commit.gpgsign=false -c gc.auto=0 -c merge.conflictStyle=merge` on every git call.
Repeat a probe 2–3 times before concluding. tsgit probe: a `run.mjs` importing
`<worktree>/src/index.node.ts`, run as `node --no-experimental-strip-types --import
<worktree>/tooling/register-typescript-hooks.mjs run.mjs`. macOS has no `timeout`.

Memory-context timing (unit tests). The memory file system's clock stands still: every work file
and the index share one second, so every entry is racy and `matchesCachedStat` falls through to
the content check. Consequences: a content-edited flagged file is an offender; a clean one is
not; a "touch only" or "same bytes rewritten" state CANNOT be built through commands in a memory
context — drive those through `notUptodatePaths` directly with an explicit `indexMtime`
(`RACY_INDEX_MTIME = { seconds: 1, nanoseconds: 0 }` makes every entry racy, because an entry is
racy when its mtime is at or after the index's; `SETTLED_INDEX_MTIME = { seconds: 2 ** 31,
nanoseconds: 0 }` makes none racy, so the stat decides) and entries
whose stat fields are shifted from `recordedStatOf(stat)` (test/unit/application/primitives/fixtures.ts
~814). Pattern: test/unit/application/primitives/internal/sparse-left-dirty.test.ts ~152
`statEntryOf`, ~204 (`ctimeSeconds + 1` under `trustCtime = false`).

Marking a flag in a unit test (memory context; pattern test/unit/application/commands/reset.test.ts
~899 and stash.test.ts ~5820):

```ts
const flag = async (ctx: Context, path: string, flags: Partial<IndexEntryFlags>): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    (await readIndex(ctx)).entries.map((e) => (e.path === path ? { ...e, flags: { ...e.flags, ...flags } } : e)),
    'replace',
  );
};
```

(`acquireIndexLock` from src/application/primitives/internal/index-lock.ts, `readIndex` from
src/application/primitives/read-index.ts.) Call `lock.release()` in a `finally` if the suite's
neighbours do.

git's rule the whole change follows (`unpack_trees` → `verify_uptodate` → `verify_uptodate_1`):
a stage-0 entry carrying `CE_VALID` (`assumeValid`) or `CE_SKIP_WORKTREE` (`skipWorktree`) that the
target replaces or removes is re-checked with `lstat`: `ENOENT` → up to date; `ENOTDIR` (and every
other `lstat` failure in git — tsgit rethrows those, DC6) → refuse; otherwise `ie_match_stat`
ignoring both flags: kind/mode (exec bit only under `core.fileMode`), whole-second mtime, ctime
(`core.trustctime`), inode/uid/gid (`core.checkStat`), size → any drift refuses; a racy entry whose
stat matches is decided by content. A gitlink is never refused. Under sparse checkout an entry
whose NEW state is skip-worktree (the patterns exclude it) is not verified. "Target replaces"
means git's `same()` fails: the target lacks the path, or differs in id or mode.

Public surface (decided here, not later):

| New symbol | Where | Public? | Gates the creating part pre-pays |
|---|---|---|---|
| `uptodateCandidates`, `notUptodatePaths` | src/application/primitives/internal/verify-uptodate.ts (new) | INTERNAL (`internal/` is never barrelled) | none |
| `VerifiedApplyOpts.notUptodate` | src/application/primitives/apply-changeset.ts | INTERNAL (`VerifiedApplyOpts` is not in src/application/primitives/index.ts, only `ApplyChangesetOpts`/`ApplyChangesetResult` are) | none |
| `MaterializeTreeOpts.forceRewriteAll` JSDoc text | src/application/primitives/materialize-tree.ts | PUBLIC doc text (`materializeTree` and `MaterializeTreeOpts` ship through the `./primitives` entry, package.json ~92) | `npm run docs:json` → commit reports/api.json in Part 2 (prepush gate `check:doc-typedoc`) |
| `materializeTree` newly throwing | same | PUBLIC behaviour | `!` on Part 2 |
| `firstBlockingPath`, `narrowedToFirstPath` | src/application/commands/internal/first-blocking-path.ts (new) | INTERNAL | none |
| `cheatsUptodate` (Part 1) | src/domain/git-index/index-entry.ts | INTERNAL (src/domain/index.ts is not re-exported by src/index.ts; do NOT add it to src/domain/git-index/index.ts) | none |
| `isStaleCheatingEntry` (replaces `isStaleAssumedEntry`) | src/application/primitives/compare-working-tree-entry.ts | INTERNAL (the primitives barrel ~16 exports only `compareWorkingTreeDelta`, `compareWorkingTreeEntry`) | none |

No error-union change (R-1387): no exhaustiveness switch, no errors.md row, no barrel test.

Breaking surface (D-3, DC4(a)): Part 2 carries `fix(reset)!:` — it makes `materializeTree`,
`reset({ mode: 'hard' })`, `checkout({ force: true })` and `stashPush` throw where they returned.
Every other part is plain `fix(...)` / `test(...)`.

Code map today (verified on this branch):

| File | Symbol / anchor | Today |
|---|---|---|
| src/application/primitives/materialize-tree.ts | `export interface MaterializeTreeOpts` (~94; `readonly forceRewriteAll?: boolean;` ~109 with JSDoc "… a skip-worktree entry is never judged."), `interface TargetEntry` (~160, not exported: `{ path; pathBytes?; id; mode }`), `const keepsAssumeValid` (~234), `const withAssumeValid` (~237), `const pickEntry = (` (~242), `const mergeNewIndexEntries = (` (~254, params `(writtenEntries, currentIndex, target, scopedPaths)`), `const planMaterialize = (` (~370; sparse branch drops skip-worktree entries from `indexForDiff`), `const applyOptionsOf = (` (~1063), `const assembleIndexEntries = (` (~1079), `export const materializeTreeJudging = async (` (~1099) | forced one-way materialise judges no flagged entry; `pickEntry` keeps `assumeValid` on a same-blob rewrite, never `skipWorktree` |
| src/application/primitives/apply-changeset.ts | `export interface VerifiedApplyOpts extends ApplyChangesetOpts` (~126), `const staleAssumedEntry = async (` (~290), `const changedBeforeContent` (~300), `const evaluateProtectedPath: PathEvaluator` (~377), `const preflightOf = (` (~396), `const checkDirty = async (` (~446, returns `{ localChanges, untracked }` each sorted with `comparePaths`), `const assertNoDirtyOverwrite = async (` (~942), `const applyChangesetInScope = async (` (~976) | `preflightOf` returns `undefined` when forced and not protecting untracked: no pre-flight at all |
| src/application/primitives/internal/is-entry-stat-clean.ts | `export interface IndexMtime`, `export interface CachedStat { entry; indexMtime; executableBit; statCheck }`, `export const UNREACHABLE`, `export const lstatBeyondLink = async (ctx, absPath)` (→ `FileStat \| undefined \| typeof UNREACHABLE`, rethrows anything but `NOT_A_DIRECTORY`), `export const matchesCachedStat = async (cached, absPath, stat, contentMatches)` (~134), `export const matchesStatData` (~73) | — |
| src/application/primitives/compare-working-tree-entry.ts | `export const isStaleAssumedEntry = (entry, stat, check)` (~385, `entry.flags.assumeValid && !matchesStatData(…)`), `const staleAssumedStatDelta` (~388), `const compareJudgedByStat` (~400, reached only when `scope.ignoreAssumeValid === true`), `export const racyContentMatcher = (ctx): RacyContentCheck` (~488) | `ignoreAssumeValid` is set by find-would-overwrite.ts ~275 alone |
| src/application/primitives/internal/sparse-left-dirty.ts | `interface Judgement` (~56), `const verdictOf` (~98), `export const judgeMovers` (~118) | the model for lazy policies + `boundedMapFor` |
| src/application/commands/internal/reset-worktree.ts | `const resetWorktreeToCommit` (~33), `export const hardResetWorktreeToCommit` (~63), `export const attemptProtectedResetWorktreeToCommit` (~80), `export const refusalOrRethrow` (~100), `export const mergeResetWorktreeToCommit` (~118), `const firstBlockingPathOnly = ({` (~135, returns `workingTreeDirty(…)` of the earliest path) | rebase `--abort`/`--skip`/`skipNotStarted` (rebase.ts ~1304, ~1438, ~1591, ~1614) and the `--rebase-merges` `reset` step (rebase-merges-steps.ts ~113 `moveHead`) already map `CHECKOUT_OVERWRITE_DIRTY` to an every-path refusal with both groups |
| src/application/commands/reset.ts | `const hardResetFromCommit = async (` (~135), its `materializeTreeJudging(` call (~161) | refs move after (`recordResetRefs` ~87), so a throw leaves HEAD |
| src/application/commands/checkout.ts | `const FORCED_RESET = { forceRewriteAll: true, unmergedPaths: 'reset' } as const;` (~363), `const materializeSwitch = async (` (~419; call ~430) | — |
| src/application/commands/stash.ts | `export const stashPush` (~744), `export const createAutostash` (~771), `const snapshotAndReset` (~813; `await record(w);` ~824 then `resetAfterPush`), `const resetAfterPush = async (` (~1088) | `record` writes `refs/stash` + reflog before the reset |
| src/application/commands/merge.ts | `const rewind = async (` (~885) → `hardResetWorktreeToCommit` | no candidate reachable (design) |
| src/domain/commands/error.ts | `export interface WouldOverwriteClasses` (~675), `export const workingTreeDirty` (~680), `export const checkoutOverwriteDirty` (~814) | — |

Requirements → parts: R1 → 1 + 2 (+ 4, 5 for the surfaces); R2 → 1 (matcher filter) + 2 (E4);
R3 → 1; R4 → 4, 5 (first path) + 2 (every path, both groups, for rebase); R5 → 3; R6 → 6;
R7 → 7, 8 (guards). Interop rows A1–A10, B1–B9, C1, C3', D1, D2, E1–E5 → 7; F1–F11, C2, C3 and
the unpinned consumers (stash apply, autostash, pull fast-forward) → 8.

Mutation focus (validation phase, scoped Stryker on verify-uptodate.ts, materialize-tree.ts,
apply-changeset.ts, compare-working-tree-entry.ts, first-blocking-path.ts): every conjunct of
`uptodateCandidates`, the `ENOENT`/`ENOTDIR` split, the kind guard, the fold of offenders into
`localChanges`, the bit migration guard, the cheating predicate's two flags. Each has its own unit
row below.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | When `materializeTreeJudging` computes the offenders | A: only when `opts.force === true && opts.forceRewriteAll === true && opts.paths === undefined` · B: the design's `forceRewriteAll && paths === undefined`, with a de-duplicating fold | A | every production caller with `forceRewriteAll` is forced (reset.ts, checkout.ts `FORCED_RESET`, stash.ts, reset-worktree.ts); unforced, the full evaluator already judges each flagged update/delete (and Part 6 gives it the stale-stat rule), so B would list a path twice (materialize-tree.test.ts ~300 runs `forceRewriteAll: true, force: false`) |
| DC-P2 | Where the merge guard (findWouldOverwrite) gets the skip-worktree stale-stat rule | A: `staleAssumedStatDelta` calls the new `isStaleCheatingEntry`; it is reached only under `ignoreAssumeValid: true`, which only find-would-overwrite.ts sets — `status`/`diff` never reach it; `isStaleAssumedEntry` is removed (no caller left) · B: the design's explicit `lstat` + check in find-would-overwrite.ts `isLocalChange` before `compareAndRefresh` | A | same behaviour, no second `lstat`, no edit to find-would-overwrite.ts; `compareAndRefresh`'s default path stays untouched as the design requires |
| DC-P3 | A directory or other non-file at a flagged path | A: explicit `!stat.isFile && !stat.isSymbolicLink` → offender before `matchesCachedStat` (git's `ce_match_stat_basic` `S_IFMT` test, as `verdictOf` in sparse-left-dirty.ts does) · B: rely on `matchesCachedStat`'s mode test | A | under `core.fileMode=false`, `indexModeFromStat` returns the donor's mode for a directory, so B leaves the verdict to size/mtime drift — almost always right, not always |
| DC-P4 | `forceRewriteAll` JSDoc | A: amend it in Part 2 (a flagged entry the target replaces refuses when not up to date) and regenerate reports/api.json · B: leave it | A | the public option's doc would otherwise say "a skip-worktree entry is never judged" while `materializeTree` now refuses on one |
| DC-P5 | Home of the first-path narrowing | A: new internal module src/application/commands/internal/first-blocking-path.ts exporting `firstBlockingPath(classes): WouldOverwriteClasses` and `narrowedToFirstPath(run, raise)` · B: keep it in reset-worktree.ts and export it | A | design §Single-path callers; checkout.ts and stash.ts importing from reset-worktree.ts would couple them to rebase's reset helpers |
| DC-P6 | Bit-migration parameter of `pickEntry` / `mergeNewIndexEntries` | A: pass the `SparseMatcher \| undefined` (`opts.sparse`) and decide inside (`sparse === undefined && old.flags.skipWorktree`) · B: a `keepSkipWorktree: boolean` | A | no boolean parameter (house rule); the matcher already is the fact the rule depends on |
| DC-P7 | Interop file layout | A: one suite test/integration/skip-worktree-uptodate-interop.test.ts (Part 7 creates, Part 8 extends) + a fixtures module test/integration/skip-worktree-uptodate-fixtures.ts · B: two suites | A | the brief asks for one interop file; the fixtures module keeps the suite under a reading budget |

Order pins the design leaves to implementation, each settled by a probe in its part: the DC6
`EACCES` row (Part 2); `rebase --autostash` / `merge --autostash` over an edited skip-worktree
file (Part 5 probes, Part 8 pins); `stash apply` and `pull`'s fast-forward over a flagged entry
(Part 8). An unpinned consumer gets an interop row only after its git probe; a git outcome that
disagrees with what the shared seam gives tsgit is a blocker (`{ unit, reason, ≤3 options }`),
never a silent fold.

## Part 1 — git's up-to-date check for a flagged entry

### Context

Commit `fix(reset):` — a new internal module, not yet wired (Part 2 wires it). knip counts test
files as entries, so the exports are not dead in between.

Files created / edited:
- `src/domain/git-index/index-entry.ts`: `export const cheatsUptodate = (entry: IndexEntry):
  boolean => entry.flags.assumeValid || entry.flags.skipWorktree;` with a why-comment (git's
  `verify_uptodate_1`: "CE_VALID and CE_SKIP_WORKTREE cheat"). NOT added to
  src/domain/git-index/index.ts (import it from the module directly).
- `test/unit/domain/git-index/index-entry.test.ts` — a `cheatsUptodate` truth table (`describe.each`
  over {neither, assumeValid, skipWorktree, both} → `false, true, true, true`), beside
  `describe('isStatClean'` (~43), reusing `BASE_ENTRY` (~14).
- `src/application/primitives/internal/verify-uptodate.ts`. Two exports:

  ```ts
  /** Target side of the comparison: what git's `same()` reads. */
  export interface TargetLeaf extends IndexPath { readonly id: ObjectId; readonly mode: FileMode }

  export const uptodateCandidates = (
    index: GitIndex,
    target: ReadonlyArray<TargetLeaf>,
    sparse: SparseMatcher | undefined,
  ): ReadonlyArray<IndexEntry>;

  export const notUptodatePaths = (
    ctx: Context,
    workdir: string,
    candidates: ReadonlyArray<IndexEntry>,
    indexMtime: IndexMtime | undefined,
  ): Promise<ReadonlyArray<FilePath>>;
  ```

  `uptodateCandidates` keeps a stage-0 entry when ALL hold, flag test first so nothing else runs
  for an unflagged index (`index.entries.some(cheats)` early return `[]`, then build the target
  map `Map<IndexPathKey, TargetLeaf>` with `indexPathKey`):
  1. `cheatsUptodate(entry)` (new, below);
  2. `entry.flags.stage === 0` and no other stage at its `indexPathKey` (build the set of keys
     with a stage > 0 once);
  3. `entry.mode !== FILE_MODE.GITLINK` and `!isLossy(entry)`;
  4. the target lacks the key, or its `id` or `mode` differs;
  5. `sparse === undefined || sparse(escapedPathOf(entry))`.

  `notUptodatePaths` mirrors sparse-left-dirty.ts `Judgement`/`verdictOf`: a lazily built
  context `{ executableBit: lazily(() => readExecutableBitTrust(ctx)), statCheck:
  lazily(() => readStatCheck(ctx)), racy: racyContentMatcher(ctx) }`, then
  `boundedMapFor(ctx, 'ioBound', candidates, …)` per candidate on
  `joinPath(workdir, escapedPathOf(entry))`:
  - `lstatBeyondLink` → `undefined`: up to date; `UNREACHABLE`: offender; any other throw
    propagates (DC6 — no catch);
  - DC-P3: `!stat.isFile && !stat.isSymbolicLink` → offender;
  - `matchesCachedStat({ entry, indexMtime, executableBit, statCheck }, absPath, stat, racy)`
    → `false`: offender. NOT `deferRacyToContent`: the real content check decides a racy entry.
  Return the offenders' `escapedPathOf`, sorted with `comparePaths` (src/domain/diff/index.ts).
  Imports (read-only references): src/application/primitives/internal/is-entry-stat-clean.ts,
  src/application/primitives/compare-working-tree-entry.ts (`racyContentMatcher`),
  src/application/primitives/read-stat-check.ts, src/application/primitives/read-executable-bit-trust.ts,
  src/application/primitives/internal/concurrency.ts (`boundedMapFor`),
  src/application/primitives/internal/lazily.ts, src/application/primitives/internal/join-working-tree-path.ts,
  src/domain/git-index/index-path-key.ts (`indexPathKey`, `escapedPathOf`, `isLossy`),
  src/domain/sparse/index.ts (`SparseMatcher`), src/domain/objects/file-mode.ts (`FILE_MODE`).
  Check there is no import cycle: compare-working-tree-entry.ts must not import
  materialize-tree.ts or apply-changeset.ts transitively through this module
  (`rtk proxy grep -n "^import" src/application/primitives/compare-working-tree-entry.ts`).
- `test/unit/application/primitives/internal/verify-uptodate.test.ts`. Copy `writeBlob`,
  `entryOf`, `writeWork`, `statEntryOf`, `RACY_INDEX_MTIME`, `SETTLED_INDEX_MTIME`,
  `workDirOf` from test/unit/application/primitives/internal/sparse-left-dirty.test.ts (top
  ~20–50 and ~152–163); `buildSeededContext`, `recordedStatOf` from ../fixtures.js;
  `withExecutableWorkFile` from test/unit/support/executable-work-file.ts for exec-bit rows; a
  `GitIndex` literal `{ version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) }`.
  Config rows write `.git/config` with `ctx.fs.writeUtf8(…/config, '[core]\n\ttrustCtime = false\n')`
  (and `checkStat = minimal`, `filemode = false`); call `invalidateConfigCache` from
  src/application/primitives/config-read.ts if a row reuses a context after a config write.

`uptodateCandidates` is a filter, not a parser: no property sibling (no R-134 lens fits).

### TDD steps

1. RED (index-entry.test.ts) the `cheatsUptodate` truth table — fails: export missing.
2. GREEN — `cheatsUptodate`.
3. RED `uptodateCandidates` — 'Given a skip-worktree entry whose id the target changes, Then it
   is the one candidate' and the same for `assumeValid` (a `describe.each` over the two flags) —
   fails: module missing.
4. GREEN — the five conjuncts, flag first.
5. GUARD rows, each conjunct isolated (they pass after step 4; each kills a mutant):
   `describe.each` over both flags × {target changes mode only → candidate; target lacks the
   path → candidate; target keeps id and mode → none}; an unflagged entry the target changes →
   none; a flagged entry with a stage-1 sibling at its path → none; a flagged gitlink → none; a
   flagged lossy entry (`pathBytes` set) → none; sparse matcher rejecting the path → none,
   accepting → candidate; an index with no flagged entry and an empty target → `[]`.
6. RED `notUptodatePaths` — 'Given a flagged entry whose file content differs (racy), Then the
   path is reported' — fails: export missing.
7. GREEN — lstat, kind guard, `matchesCachedStat` with the racy content check, sorted output.
8. GUARD rows (pass after step 7): absent file → `[]`; a regular file standing where the
   entry's leading directory is due (`s` a file, entry `s/a`) → `['s/a']`; a directory at the
   path under `core.filemode = false` → reported (DC-P3 conjunct, kill row); exec bit set
   (`withExecutableWorkFile`) on a stat-matching entry, `NEWER…`: reported when trusted, `[]`
   under `filemode = false`; with `SETTLED_INDEX_MTIME` and an entry from `statEntryOf`:
   unchanged → `[]`; `mtimeSeconds - 1` → reported; size `+ 1` → reported; `ctimeSeconds + 1`
   → reported, `[]` under `trustCtime = false`; `ino + 1` → reported, `[]` under
   `checkStat = minimal`; racy (`NEWER…`) stat-matching entry with the same content → `[]`,
   different content → reported; three offenders given out of order → returned in
   `comparePaths` order; `indexMtime` undefined with a stat-matching clean file → `[]` (content
   decides).
9. GUARD — an `lstat` failing with another code (spy `ctx.fs.lstat` to reject a
   `TsgitError({ code: 'PERMISSION_DENIED', … })` — read the exact data shape in
   src/domain/error.ts) → the same error propagates (assert its `.data` with `toEqual`).
10. REFACTOR — functions < 20 lines; no duplicated lazy policy builders beyond the one context.

### Gate

```
npx vitest run test/unit/application/primitives/internal/verify-uptodate.test.ts test/unit/domain/git-index/index-entry.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/verify-uptodate.ts test/unit/application/primitives/internal/verify-uptodate.test.ts src/domain/git-index/index-entry.ts test/unit/domain/git-index/index-entry.test.ts && npm run check:spelling
```

### Commit

`fix(reset): judge a flagged index entry up to date as git's verify_uptodate does`

## Part 2 — the forced one-way reset refuses before any write

### Context

Commit `fix(reset)!:` — the breaking commit: `materializeTree` (public primitive), `reset --hard`,
`checkout -f` and `stashPush` throw `CHECKOUT_OVERWRITE_DIRTY` where they overwrote. Part 4/5 then
narrow each surface to its code and first path. Rebase (`attemptProtectedResetWorktreeToCommit`)
needs no code: it already turns the throw into an every-path, both-groups refusal.

Files edited:
- `src/application/primitives/materialize-tree.ts`:
  - `materializeTreeJudging` (~1099): after `classifyChangeset`, when DC-P1's condition holds
    (`opts.force === true && opts.forceRewriteAll === true && opts.paths === undefined`, `opts`
    being the carried options), compute
    `notUptodatePaths(ctx, workdir, uptodateCandidates(opts.currentIndex, allTarget, opts.sparse), opts.currentIndex.indexMtime)`;
    else `[]`. Extract it as a small `const offendersOf = async (…)` so the main function stays
    < 20 lines. `allTarget` is `carry.allTarget` (with no `headTree` it is the full target);
    `TargetEntry` satisfies `TargetLeaf` structurally.
  - pass them into the apply as `{ ...applyOptionsOf(…), notUptodate }` (do not grow
    `applyOptionsOf`'s parameter list).
  - DC-P4: `forceRewriteAll` JSDoc (~104–108): keep the noop sentence, add "With no `paths`, a
    skip-worktree or assume-unchanged entry the target replaces or removes refuses
    `CHECKOUT_OVERWRITE_DIRTY` before any write when its work-tree path is not up to date, as
    git's `verify_uptodate` does."
- `src/application/primitives/apply-changeset.ts`:
  - `VerifiedApplyOpts` (~126): `readonly notUptodate?: ReadonlyArray<FilePath>;` with a one-line
    doc ("Flagged paths a forced one-way reset found not up to date; they refuse even when
    forced.").
  - `applyChangesetInScope` (~976) / `assertNoDirtyOverwrite` (~942): when `notUptodate` is
    non-empty, the pre-flight runs even under `force`: with the evaluator `preflightOf` picked
    (the protected one) run `checkDirty` as today; with none, skip `checkDirty`. Either way fold:
    `localChanges = [...dirty.localChanges, ...notUptodate].sort(comparePaths)` and throw
    `checkoutOverwriteDirty({ localChanges, untracked })` when either class is non-empty — before
    `applyAllEntries`. With `notUptodate` empty the code path is exactly today's. Extract a
    `const preflight = async (…)` helper; `applyChangesetInScope` is already ~45 lines, do not
    grow it.
- `test/unit/application/primitives/materialize-tree.test.ts` — anchors: `makeIndexEntry` (~37),
  `writeBlob` (~27), `EMPTY_INDEX` (~21, `indexMtime` undefined → content decides a
  stat-matching entry); flipping rows `describe('Given an assume-unchanged entry whose id differs
  from the target AND forceRewriteAll'` (~255) and `…whose mode differs…` (~286); unchanged
  `…matching the target whose file was edited…` (~224, not a candidate: id and mode match).
  Stat-matching entry: `{ ...makeIndexEntry(p, id), ...recordedStatOf(await ctx.fs.lstat(abs)),
  fileSize: stat.size }` (`recordedStatOf` already imported from ./fixtures.js).
- `reports/api.json` — `npm run docs:json` after the JSDoc edit; commit the regenerated file
  (prepush `check:doc-typedoc`). The typedoc-id churn is normal.
- `docs/known-divergences.md` — DC6 row under `## Corrupt, forged or unreadable input` (~16), id
  style of the unnumbered rows: `- **(reset --hard, checkout -f)** …`. Pin it first (probe
  protocol, POSIX, non-root): `B` fixture (`f`, `g`, `s/a`), `update-index --skip-worktree s/a`,
  edit `s/a`, `chmod 000 s`, then `git reset --hard <T1>` (T1 changes `s/a`) — expected per
  `verify_uptodate_1`: rc 128, `error: Entry 's/a' not uptodate. Cannot merge.`; and the tsgit
  probe `reset(ctx, { mode: 'hard', rev: '<T1>' })` after this part's GREEN — expected
  `PERMISSION_DENIED` rethrown (record the code it actually throws). Restore `chmod 755 s` inside the throwaway only. Quote both
  outcomes in a fenced block as the neighbouring rows do (~613–650), git version included
  (`git --version`). If git does NOT refuse, stop: blocker.

### TDD steps

1. RED 'Given a skip-worktree entry the target changes and its file edited, When a forced
   one-way materialise runs, Then it refuses CHECKOUT_OVERWRITE_DIRTY naming the path and the
   work file keeps its edit' (`materializeTree(ctx, { targetTree, currentIndex, force: true,
   forceRewriteAll: true })`; assert `.data` `toEqual({ code: 'CHECKOUT_OVERWRITE_DIRTY',
   localChanges: ['a.txt'], untracked: [] })` and the file still reads `edited`) — fails: today
   it overwrites and returns.
2. RED same for a target that DELETES the flagged path — fails: today the file is removed.
3. RED flip ~255 ('…whose id differs from the target AND forceRewriteAll'): its current fixture
   (zero stat, so not up to date) becomes 'Then it refuses naming a.txt' — fails: today it
   rewrites with fresh flags. Same flip for ~286 (mode differs) — same failure.
4. GUARD the old assertions on a stat-matching fixture: 'Given an assume-unchanged entry whose id
   (resp. mode) differs from the target, its stat matching the file, Then the rewritten entry
   carries fresh flags' — passes today and after the GREEN: stat matches and the content equals
   the entry, so it is up to date and rewritten as before.
5. GREEN — `VerifiedApplyOpts.notUptodate`, the forced pre-flight fold, the `offendersOf` call.
6. GUARD rows (pass after step 5, each isolates a conjunct of the trigger or the fold):
   - three flagged offenders `c`, `a`, `b` → `localChanges: ['a', 'b', 'c']` (sorted);
   - `paths` set (path restore) over an edited flagged entry the target changes → no refusal
     (paths conjunct);
   - `force: true` without `forceRewriteAll` → no refusal (forceRewriteAll conjunct);
   - `forceRewriteAll: true, force: false` → the full evaluator's refusal only, path listed once
     (force conjunct, DC-P1);
   - `sparse` defined, the flagged entry outside the patterns → no refusal, entry stays
     skip-worktree; inside the patterns (kept bit, `expectFilesOutsideOfPatterns`-shaped) →
     refuses (E4);
   - `untrackedOccupants: 'protect'`, an untracked file where the target adds `g` plus an edited
     flagged `f` → ONE refusal `{ localChanges: ['f'], untracked: ['g'] }` (C3);
   - a clean flagged entry the target changes → written, no throw (up to date).
7. The DC6 probe + docs/known-divergences.md row; `npm run docs:json`.
8. GUARD blast radius — `npx vitest run test/unit/application/commands/reset.test.ts
   test/unit/application/commands/checkout*.test.ts test/unit/application/commands/stash.test.ts
   test/unit/application/commands/internal/reset-worktree.test.ts
   test/unit/application/commands/rebase*.test.ts > <scratch>/p2-blast.txt`; any red there is a
   test asserting an overwrite git refuses: confirm against the matrix row, flip it in this
   part, add its file to the gate.
9. REFACTOR — `applyChangesetInScope` and `materializeTreeJudging` < 20 lines each.

### Gate

```
npx vitest run test/unit/application/primitives/materialize-tree.test.ts test/unit/application/primitives/apply-changeset.test.ts test/unit/application/primitives/internal/verify-uptodate.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/materialize-tree.ts src/application/primitives/apply-changeset.ts test/unit/application/primitives/materialize-tree.test.ts && npm run check:spelling
```

### Commit

`fix(reset)!: refuse a forced reset over a skip-worktree or assume-unchanged file not up to date`

## Part 3 — a rewritten entry keeps its skip-worktree bit with sparse checkout off

### Context

Commit `fix(checkout):` — git's `merged_entry` "migrate old flags over": the written entry
inherits `CE_SKIP_WORKTREE` from the stage-0 entry it replaces, whatever its id. One seam
(`pickEntry`) serves every writer that assembles through `mergeNewIndexEntries`: `reset --hard`,
`checkout`, `checkout -f`, true merge (apply-merge-to-worktree.ts ~465), fast-forward
(merge-worktree-write.ts ~94, pull.ts ~438), `stash push`. Under sparse checkout the patterns
decide the bit, as today (R-1236).

Files edited:
- `src/application/primitives/materialize-tree.ts`:
  - next to `keepsAssumeValid` (~234): `const keepsSkipWorktree = (old: IndexEntry | undefined,
    sparse: SparseMatcher | undefined): boolean => sparse === undefined &&
    old?.flags.skipWorktree === true;` and `withSkipWorktree` (mirror of `withAssumeValid`);
    a one-line why-comment citing git's flag migration.
  - `pickEntry` (~242) gains the `sparse` argument (DC-P6) and applies both migrations;
    `mergeNewIndexEntries` (~254) gains `sparse` and passes it; `assembleIndexEntries` (~1079)
    passes `opts.sparse`. If the parameter count of `mergeNewIndexEntries` reaches 5, group
    `{ target, scopedPaths, sparse }` into one object.
- `test/unit/application/primitives/materialize-tree.test.ts` — new describe near the
  assume-unchanged rows (~224–310).

### TDD steps

1. RED 'Given sparse off and a clean skip-worktree entry the target changes, When a forced
   one-way materialise runs, Then the written entry carries skipWorktree' — fails: flag `false`.
2. RED 'Given sparse off and a clean skip-worktree entry the target changes, When a two-way
   switch (`headTree` = the entry's tree, `force: false`) writes it, Then the entry keeps
   skipWorktree' — fails: flag `false`.
3. GREEN — the migration.
4. GUARD rows: an absent skip-worktree file the target changes → written, bit kept (A6); the
   target deletes it → no entry; an assume-unchanged AND skip-worktree entry rewritten on the same
   blob → both flags; `sparse` defined accepting the path → bit `false` (the patterns decide);
   `sparse` defined rejecting it → the synthesised skip-worktree entry (existing behaviour).
5. GUARD blast radius — `npx vitest run test/unit/application/commands/checkout*.test.ts
   test/unit/application/commands/merge.test.ts test/unit/application/commands/pull*.test.ts
   test/unit/application/commands/reset.test.ts test/unit/application/commands/stash.test.ts
   test/unit/application/primitives/apply-merge-to-worktree*.test.ts > <scratch>/p3-blast.txt`.
   A red asserting `skipWorktree: false` after a sparse-off write is a flip git pins the other way
   (A6, A7, B2/B4/B6/B9, F7–F9): update it in this part and add its file to the gate. Find
   candidates fast: `rtk proxy grep -rn "skipWorktree).toBe(false)\|skipWorktree: false" test/unit/application/commands`.
6. REFACTOR — `pickEntry` stays a straight composition, no nesting > 2.

### Gate

```
npx vitest run test/unit/application/primitives/materialize-tree.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/materialize-tree.ts test/unit/application/primitives/materialize-tree.test.ts && npm run check:spelling
```

### Commit

`fix(checkout): keep the skip-worktree bit of a rewritten entry while sparse checkout is off`

## Part 4 — reset --hard and the merge rewind name the first path

### Context

Commit `fix(reset):` — R-1387: `reset --hard` and the merge rewind refuse `WORKING_TREE_DIRTY`
naming only the first offending path in index order, git's single-path `Entry '<p>' not
uptodate. Cannot merge.` (C1, C3'). No breaking marker: Part 2 already made them throw on this
branch.

Files created / edited:
- `src/application/commands/internal/first-blocking-path.ts` (new, DC-P5):
  - `export const firstBlockingPath = (classes: WouldOverwriteClasses): WouldOverwriteClasses` —
    the body of reset-worktree.ts `firstBlockingPathOnly` (~135) returning the narrowed classes
    instead of an error; move its existing `// Stryker disable next-line EqualityOperator:
    equivalent — …` comment with it verbatim (a moved directive, not a new one; if the hook
    refuses the move, stop and escalate rather than rewriting the comparison).
  - `export const narrowedToFirstPath = async <T>(run: () => Promise<T>, raise: (c:
    WouldOverwriteClasses) => TsgitError): Promise<T>` — rethrows anything but
    `CHECKOUT_OVERWRITE_DIRTY`; that one becomes `raise(firstBlockingPath(err.data))`.
- `src/application/commands/internal/reset-worktree.ts`: delete `firstBlockingPathOnly`;
  `mergeResetWorktreeToCommit` (~118) → `narrowedToFirstPath(() => resetWorktreeToCommit(…),
  workingTreeDirty)`; `hardResetWorktreeToCommit` (~63) → same wrapping (merge rewind parity).
  `attemptProtectedResetWorktreeToCommit` stays every-path.
- `src/application/commands/reset.ts`: `hardResetFromCommit` (~135) wraps its
  `materializeTreeJudging` call (inside the lock's `try`) with `narrowedToFirstPath(…,
  workingTreeDirty)`; import `workingTreeDirty` beside `operationInProgress` (~13).
- `test/unit/application/commands/reset.test.ts` — new `describe('reset — flagged entries not up
  to date', …)` after the sparse block (~773–1030); helpers in-file (`seed…`, `author`) and the
  flag helper from Shared facts.
- `test/unit/application/commands/internal/reset-worktree.test.ts` — `describe('hardResetWorktreeToCommit'`
  (~51, `const sut = hardResetWorktreeToCommit;` ~31) and `describe('protectedResetWorktreeToCommit'`
  (~393, uses `catchData`).

### TDD steps

1. RED (reset.test.ts) 'Given `f`, `s/a` and `z` skip-worktree and edited, When reset --hard to a
   commit changing all three, Then it refuses WORKING_TREE_DIRTY naming `f` alone, and HEAD, the
   index and the three files are unchanged' — fails: `CHECKOUT_OVERWRITE_DIRTY` with three paths.
2. GREEN — the module, `reset.ts` wrap.
3. RED (reset-worktree.test.ts, `hardResetWorktreeToCommit`) 'Given two edited skip-worktree
   files the target changes, Then it refuses WORKING_TREE_DIRTY naming the first' — fails:
   `CHECKOUT_OVERWRITE_DIRTY`, two paths.
4. GREEN — `hardResetWorktreeToCommit` wrap, `mergeResetWorktreeToCommit` moved to the helper.
5. GUARD rows: reset.test.ts — an assume-unchanged edited file (D1) → same refusal; a clean
   skip-worktree file → reset succeeds, bit kept (Part 3); ORIG_HEAD untouched on refusal
   (`recordResetRefs` not reached) — assert `.git/ORIG_HEAD` content unchanged.
   reset-worktree.test.ts — `protectedResetWorktreeToCommit` with an edited skip-worktree `f`
   and an untracked `g` the target adds → `{ code: 'WORKING_TREE_DIRTY', localChanges: ['f'],
   untracked: ['g'] }` (C3, every path, both groups); the existing merge-abort first-path rows
   still pass (helper move).
6. REFACTOR — no leftover import of `comparePaths` in reset-worktree.ts if unused.

### Gate

```
npx vitest run test/unit/application/commands/reset.test.ts test/unit/application/commands/internal/reset-worktree.test.ts test/unit/application/commands/merge.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/first-blocking-path.ts src/application/commands/internal/reset-worktree.ts src/application/commands/reset.ts test/unit/application/commands/reset.test.ts test/unit/application/commands/internal/reset-worktree.test.ts && npm run check:spelling
```

### Commit

`fix(reset): name only the first not-uptodate path in reset --hard and the merge rewind`

## Part 5 — checkout -f and stash push name the first path

### Context

Commit `fix(stash):` — R-1387, R-1389. `checkout -f` keeps `CHECKOUT_OVERWRITE_DIRTY`, narrowed
to the first path; `stash push` refuses `WORKING_TREE_DIRTY` (first path) AFTER `refs/stash` and
its reflog are written (`record(w)` ~824 runs before `resetAfterPush`), so the throw leaves the
stash saved, the index and work tree untouched, and `finishStashReset` (ORIG_HEAD / post-checkout)
not run. `createAutostash` shares `stashAndReset`, so it throws the same error.

Files edited:
- `src/application/commands/checkout.ts`: `materializeSwitch` (~419): when
  `request.opts.force === true`, run the `materializeTreeJudging` call (~430) through
  `narrowedToFirstPath(…, checkoutOverwriteDirty)` (import from
  src/domain/commands/error.ts); unforced switches keep the every-path refusal git's
  `would be overwritten by checkout` lists.
- `src/application/commands/stash.ts`: `resetAfterPush` (~1088): wrap its `materializeTreeJudging`
  call (~1100) with `narrowedToFirstPath(…, workingTreeDirty)`.
- `test/unit/application/commands/checkout-forced-switch.test.ts` (91 lines; `seedCommitted`,
  `author`, `acquireIndexLock`, `readIndex` already imported).
- `test/unit/application/commands/stash.test.ts` — new describe near `describe('stash push ref
  tail'` (~5129); helpers `readStashStack`, `write`, `setUpTree`, the skip-worktree marker at
  ~5820 (`skipWorktree(ctx, path)` — lift it to file scope if reused).

Pin first (probe protocol), before step 5's rows: `rebase --autostash` and `merge --autostash`
over an edited skip-worktree file that HEAD..target changes (git 2.56.x): record rc, stderr,
whether `rebase-merge/autostash` / `MERGE_AUTOSTASH` / `refs/stash` exist afterwards, `ls-files
-t`. Then the same with tsgit (`rebaseRun(ctx, { upstream, autostash: true })` /
`mergeRun(ctx, { …, autostash: true })` — read the option names in src/application/commands/
rebase.ts and merge.ts). If both refuse before any write with no state left behind, add one unit
GUARD row per command; if git leaves state tsgit does not (or vice versa), stop: blocker with the
two transcripts. Paste the probe outcome in the part's hand-off report for Part 8.

### TDD steps

1. RED (checkout-forced-switch.test.ts) 'Given `a.txt` and `b.txt` skip-worktree and edited,
   and a branch changing both, When checkout forces that branch, Then it refuses
   CHECKOUT_OVERWRITE_DIRTY naming `a.txt` alone and HEAD stays on main' — fails: two paths.
2. GREEN — checkout wrap.
3. RED (stash.test.ts) 'Given `f` staged, skip-worktree and edited, and `g` edited, When stash
   push runs, Then it refuses WORKING_TREE_DIRTY naming `f`, refs/stash holds the new stash, and
   the index and both work files are unchanged' — fails: today the reset overwrites `f` and
   returns `saved` (after Part 2: `CHECKOUT_OVERWRITE_DIRTY`, so the RED reason is the code).
4. GREEN — stash wrap.
5. GUARD rows: checkout -f with an assume-unchanged edited file → refusal; an unforced checkout
   over two dirty files still lists both (unchanged path); stash push with a clean skip-worktree
   file and an edited `g` → `saved`, bit kept; `createAutostash` over the F3 state → throws
   `WORKING_TREE_DIRTY` naming `f` (per the pin above).
6. REFACTOR — none expected.

### Gate

```
npx vitest run test/unit/application/commands/checkout-forced-switch.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/checkout.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/checkout.ts src/application/commands/stash.ts test/unit/application/commands/checkout-forced-switch.test.ts test/unit/application/commands/stash.test.ts && npm run check:spelling
```

### Commit

`fix(stash): name the first not-uptodate path in checkout -f and stash push`

## Part 6 — a skip-worktree file's stale stat is a local change

### Context

Commit `fix(checkout):` — R-1388 (F10). git's refresh skips both `CE_VALID` and
`CE_SKIP_WORKTREE` entries, so `verify_uptodate` sees their stale stat; an unforced checkout,
fast-forward or true merge over a skip-worktree file rewritten with the same bytes refuses, as it
already does for an assume-unchanged one. DC-P2(A).

Files edited (`cheatsUptodate` already exists in src/domain/git-index/index-entry.ts since
Part 1):
- `src/application/primitives/compare-working-tree-entry.ts`: replace `isStaleAssumedEntry`
  (~385) by `export const isStaleCheatingEntry = (entry, stat, check) => cheatsUptodate(entry) &&
  !matchesStatData(entry, stat, check);` (update its JSDoc); `staleAssumedStatDelta` (~388) calls
  it (rename it `staleCheatingStatDelta`). Reached only under `ignoreAssumeValid` (find-would-overwrite.ts
  ~275), so `status`/`diff` are unaffected — the GUARD in step 5 proves it.
- `src/application/primitives/apply-changeset.ts`: import (~45) and `staleAssumedEntry` (~290,
  rename `staleCheatingEntry`) use `isStaleCheatingEntry`; update the comment above it (~288).
- `test/unit/application/primitives/apply-changeset.test.ts` — `describe('applyChangeset over an
  assume-unchanged file whose cached stat drifted'` (~5626), `arrange(assumeValid, drift)`
  (~5629): widen to the flag (`arrange(flags: Partial<IndexEntryFlags>, drift)`), `describe.each`
  over `{ assumeValid: true }` / `{ skipWorktree: true }`.
- `test/unit/application/primitives/find-would-overwrite.test.ts` — the `describe.each`
  'Given an assume-valid file %s since the index recorded it' (~1128): same widening.

### TDD steps

1. RED (apply-changeset.test.ts) the `skipWorktree` arm of 'Given an update … whose stat drifted
   over identical content, When applied unforced, Then it refuses naming the path' and of the
   delete row (~5693) — fails: content matches, so no refusal.
2. RED (find-would-overwrite.test.ts) the `skipWorktree` arm of 'touched without a content
   change' → `localChanges: ['a']` — fails: `[]`.
3. GREEN — `isStaleCheatingEntry`, both call sites.
4. GUARD rows: the `skipWorktree` arm of 'whose stat still matches' (~5719) → no refusal;
   `untouched` arm in find-would-overwrite → `[]`; a plain entry (no flag) with drifted stat and
   the same bytes → no refusal (F10'); `compareWorkingTreeEntry` on a skip-worktree entry with
   drifted stat and same bytes → `'unchanged'` (status unaffected; find the suite with
   `rtk proxy grep -ln "compareWorkingTreeEntry" test/unit/application/primitives`, add the row
   there and to the gate).
5. GUARD blast radius — checkout, merge, pull, stash, rebase unit suites as in Part 3 step 5; a
   red asserting a switch over a same-bytes skip-worktree rewrite is a flip (F10): update it,
   add its file to the gate.
6. REFACTOR — no remaining `isStaleAssumedEntry` (`rtk proxy grep -rn isStaleAssumedEntry src
   test` empty).

### Gate

```
npx vitest run test/unit/application/primitives/apply-changeset.test.ts test/unit/application/primitives/find-would-overwrite.test.ts test/unit/application/primitives/internal/verify-uptodate.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/compare-working-tree-entry.ts src/application/primitives/apply-changeset.ts test/unit/application/primitives/apply-changeset.test.ts test/unit/application/primitives/find-would-overwrite.test.ts && npm run check:spelling
```

### Commit

`fix(checkout): count a skip-worktree file's stale stat as a local change, as git does`

## Part 7 — interop: reset --hard and checkout -f over flagged entries

### Context

Commit `test(reset):` — harness only, no `src/` delta (unless a row exposes a defect: unit RED
first in the faulty module's suite, then the fix, both in this commit; add the files to the gate).

Files created:
- `test/integration/skip-worktree-uptodate-fixtures.ts` — the twin fixture (DC-P7):
  - `seedB(repo)`: `runGit(['init', '-q', '-b', 'main', repo])`, `user.name`/`user.email`,
    `merge.conflictStyle=merge`; commit `B` = `f`=`base\n`, `g`=`g\n`, `s/a`=`x\n` on `main`;
    branches `t1` (changes `f` → `t\n` and `s/a` → `y\n`), `t2` (deletes `f`), `t3` (changes `g`
    only), all from `B`; back on `main`. Pinned dates `@1700000000 +0000` via env as
    test/integration/skip-worktree-present-files-fixtures.ts `gitEnv` (~43) does; `runGit`,
    `runGitEnv`, `tryRunGitWithExit` from test/integration/interop-helpers.ts (~177, ~245, ~430).
  - `settleNonRacy(repo)` — sleep-free: `utimes` every work file to now − 10 s, then
    `update-index -q --really-refresh` with any skip-worktree bit dropped and restored around it
    (the `settle` model at skip-worktree-present-files-fixtures.ts ~115, without its sleeps), then
    `utimes(.git/index, now, now)`. Entries end older than the index: non-racy.
  - `makeRacy(repo, file)` — `utimes(.git/index)` to the file's own mtime second (B1, B2).
  - `tickSecond()` — one `sleep(1100)`, ONLY for rows whose verdict needs the ctime in a new
    second (B3, B8, B9): a whole-second ctime does not move otherwise.
  - `snapshot(repo)` → `{ tags: ls-files -t -s, files: diskOf(repo), head: rev-parse HEAD,
    stash: rev-parse -q --verify refs/stash^{tree} or '' }` (`diskOf` model ~88).
  - `twins(seed)` — one scratch root per suite (`createTwinFactory` model ~170): the same seed
    and state mutation run on both repos; mutations are applied to each repo by the same
    function (`edit`, `touch` via `utimes(+2 s)`, `rewriteSame` = write a temp then `rename`,
    `toDirectory`, `toSymlink`, `chmod`, `copyRename` (`cp -p` + `mv` equivalent with
    `copyFile` + `utimes` + `rename`), `fileInPlaceOf('s')`).
- `test/integration/skip-worktree-uptodate-interop.test.ts` — header `@proves` block exactly as
  test/integration/skip-worktree-present-files-reset-interop.test.ts (~1–10): `surface: reset`,
  `bucket: cross-tool-interop`, `unique: reset --hard and checkout -f refuse a flagged entry that
  is not up to date as git does`, `interopSurface: reset`.
  `describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')`. One table `ROWS` of `{ label,
  flags ('skip-worktree' | 'assume-unchanged'), paths, mutate, target, config?, sparse?,
  tick?, gitRefuses: boolean }`; `describe.each(ROWS)` × `describe.each(['reset --hard',
  'checkout -f'])` where the matrix lists both. Per row:
  - Act: git `reset -q --hard <target>` / `checkout -q -f <target>` through `tryRunGitWithExit`;
    tsgit `reset(ctx, { mode: 'hard', rev })` / `checkout(ctx, { rev, force: true })` with
    `createNodeContext({ workDir })`, catching `TsgitError`.
  - Assert: `gitResult.exitCode !== 0` equals `row.gitRefuses` (the fixture's own sanity: a
    drift means the mutation did not build the state); tsgit refused iff git did; on refusal
    git's stderr first line equals `error: Entry '${data.localChanges[0]}' not uptodate. Cannot
    merge.` rebuilt from tsgit's data, the code is `WORKING_TREE_DIRTY` (reset) /
    `CHECKOUT_OVERWRITE_DIRTY` (checkout -f), `untracked` is `[]`; `snapshot(tsgit)` equals
    `snapshot(git)` (tags, files, HEAD) whether refused or not.
  Rows (design's pinned matrix, `f` flagged unless stated): A1 edited (t1, t2); A2 touch (t1,
  t2); A3 same bytes rewritten (t1, t2); A4 directory (t1, t2); A5 symlink (t1, t2); A6 absent
  (t1, t2); A7 clean (t1, t2; `f` and `s/a` flagged); A8 `f` clean + `s/a` edited (t1); A9 `s`
  replaced by a file (t1); A10 edited (t3); B1–B9 on `reset --hard` t1 (`checkout -f` where the
  matrix ran it); C1 `f`, `s/a`, `z` flagged and edited (`seedB` puts `z`=`z\n` in `B` and
  changes it in `t1`); C3' — `seedB` adds branch `t4` = `B` with `f` changed and a new file `n`;
  state: `f` flagged and edited, an untracked `n` on disk; `reset --hard t4` → git refuses naming
  `f` only (`reset --hard` overwrites the untracked `n`, it never refuses it); D1 assume-unchanged
  edited (t1, both commands); D2 assume-unchanged same bytes (`reset --hard t1`); E1–E5 with
  `sparse-checkout set --no-cone`: `f` inside = `/f /g /s/`, `f` outside = `/g /s/`; E3–E5 set
  `sparse.expectFilesOutsideOfPatterns=true` in the repo config before the state is built, and
  E4/E5 mark `f` with `update-index --skip-worktree f` after the patterns (an in-pattern entry that
  kept its bit); E5 runs `reset --hard t3`-shaped on a clean `f` (matrix: writes, `H`).

### TDD steps

1. GUARD — fixtures module + the A rows; run; every row green (Parts 2–5 delivered them). A
   red row is a defect: reproduce with a unit RED in the faulty module's suite, fix, re-run.
2. GUARD — B rows (with `tick` where stated), C1, C3', D1, D2.
3. GUARD — E rows.
4. GUARD — run the suite three times in a row (`for i in 1 2 3; do npx vitest run --project
   integration test/integration/skip-worktree-uptodate-interop.test.ts; done`); timing rows must
   not flake.
5. REFACTOR — row table data-only; no row logic duplicated across the two commands.

### Gate

```
npx vitest run --project integration test/integration/skip-worktree-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/skip-worktree-uptodate-fixtures.ts test/integration/skip-worktree-uptodate-interop.test.ts && npm run check:spelling
```

### Commit

`test(reset): pin reset --hard and checkout -f over flagged entries against git`

## Part 8 — interop: the other consumers

### Context

Commit `test(rebase):` — harness only (same defect rule as Part 7). Extends the Part 7 suite;
pins the consumers of the shared seams.

Files edited:
- `test/integration/skip-worktree-uptodate-interop.test.ts` — new top-level describes per
  consumer, reusing the fixtures.
- `test/integration/skip-worktree-uptodate-fixtures.ts` — a stopped-rebase seed and a stopped
  merge seed if needed.

Rows (design matrix F, C2, C3):
- F1 / C2 / C3 `rebaseAbort` (src/application/commands/rebase.ts): a rebase stopped on a
  conflict (git-made: `git rebase` in both twins), then the flagged state. git rc 128 with
  `Your local changes to the following files would be overwritten by reset:` listing every path,
  and for C3 the untracked group; tsgit `WORKING_TREE_DIRTY` with every path in each group;
  rebuild git's two porcelain blocks from `localChanges`/`untracked` and compare to git's stderr
  (model: test/integration/rebase-reset-interop.test.ts). Snapshots equal; `rebase-merge/`
  still present in both. Also `rebaseSkip` over F1's state (same verdict).
- F2 `--rebase-merges` `reset onto` on `rebaseContinue`: model
  test/integration/rebase-merges-interop.test.ts ~763 ('Given a resolved conflict followed by a
  reset step that would restore an untracked file'): resolve, flag and edit `f`, continue; git rc 1,
  tsgit reports the same rescheduled stop as that row's untracked case does (read ~763–800 for
  the exact result shape); `rebase-merge/git-rebase-todo` starts `reset onto\n` in both, `f` =
  local bytes with `S`. Commit ids may differ by tsgit's timestamp: compare trees, not ids.
- F3 `stashPush` (model test/integration/stash-push-reset-interop.test.ts): `f` staged,
  flagged, edited; `g` edited. git rc 128 after `Saved working directory…`; tsgit
  `WORKING_TREE_DIRTY` `['f']`; both have `refs/stash`; stash trees equal
  (`refs/stash^{tree}`, `refs/stash^2^{tree}`); index and work files unchanged. F4 `reset --hard
  HEAD` over the same state.
- F5 `mergeAbort`, F6 true merge with `f`, `k` edited (`would be overwritten by merge` list
  rebuilt), F7 true merge with `f`, `k` clean (S kept; tree of the merge commit compared, not the
  id), F8 fast-forward clean (S kept), F9 `checkout up` clean (S kept), F10 `checkout` / true
  merge / fast-forward over a same-bytes rewrite (refuse, rc 1 / 2 / 1), F10' unflagged same
  bytes (switches), F11 `checkout t1` edited (rc 1).
- Unpinned consumers — probe git FIRST (probe protocol), paste the transcript into the hand-off report,
  then write the row only with what git did: `stash apply` of a stash touching a flagged `f`
  (edited / same bytes / clean); `rebase --autostash` and `merge --autostash` over an edited
  flagged file (Part 5's pin); `pull` fast-forward (`pull` from a local peer made with
  `makePeerPair`, interop-helpers.ts ~333) over a clean flagged file (S kept?) and a same-bytes
  rewrite (refuse?). A git outcome tsgit does not match → blocker `{ unit, reason, ≤3 options }`,
  not a fold.

### TDD steps

1. GUARD — F1, C2, C3 (+ skip) rows; green after Parts 2 and 4.
2. GUARD — F2, F3, F4.
3. GUARD — F5–F11.
4. GUARD — the unpinned consumers, each after its probe.
5. GUARD — three consecutive runs, as Part 7 step 4.
6. REFACTOR — shared snapshot/refusal assertions extracted to the fixtures module.

### Gate

```
npx vitest run --project integration test/integration/skip-worktree-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/skip-worktree-uptodate-fixtures.ts test/integration/skip-worktree-uptodate-interop.test.ts && npm run check:spelling
```

### Commit

`test(rebase): pin the not-uptodate refusal of rebase, stash, merge and checkout against git`
