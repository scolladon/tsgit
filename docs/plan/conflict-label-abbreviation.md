# Plan — conflict label abbreviation

> Source: design doc `docs/design/conflict-label-abbreviation.md` · Rulings R-1489, R-1490, R-1491, R-1493, R-1497
> `docs/design/rebase-patch-file.md` is a later change. Nothing here is planned from it.

## How the design's five parts map to these ten

The order is the design's. A part may edit at most 6 files, so four of the five design parts are split.
That ceiling is also why some files appear in several parts.

| Design part | Plan parts | Why split |
|---|---|---|
| 1 gate | 1 | not split |
| 2 labels | 2 (merge base label, fixtures), 3 (replay labels) | 10 files |
| 3 stash and todo header | 4 (stash), header moved into 5 | the header and the id map are both built where a fresh rebase starts |
| 4 ids at start | 5 (rebase), 6 (cherry-pick, revert) | two engines, 12 files |
| 5 patch id | 7 (bytes), 8 (stop files), 9 (picked newline path), 10 (patch id of a newline path) | 15 files, 9 cycles |

```
1 gate   2 base label -> 3 replay labels -> 4 stash     (4 deletes abbreviateOid, last user gone)
                         3 -> 5 rebase ids -> 6 sequencer ids
7 patch bytes -> 8 stop files -> 9 newline path picked -> 10 newline path in the patch id
```

Parts run in order, in one working tree.

## Decision candidates

Choices the rulings do not settle. The parts below are written for the recommended option.

| # | Choice | Options | Recommended |
|---|---|---|---|
| A | Whitespace a patch id ignores. git strips space, TAB, LF, CR only. `canonicalise` strips all of `/\s/`, so an edit that differs by NBSP, BOM, VT, FF or U+2028 is still lost (run against git: git stops on a conflict, tsgit answers `rebased` with no commits) | 1. fix in part 7 · 2. record as a divergence | 1: same function, same lost commit; R-1493 and D-5 |
| B | `# Conflicts:` lines of a path holding a newline. git comments every line (`#<TAB>a`, `# b`); tsgit writes a bare `b`, which enters the commit message (run against git for cherry-pick and merge) | 1. fix in part 8 · 2. record as a divergence | 1: R-1493 makes `rebase` reach this text |
| C | The `highBytes` option of `quoteCStyle` in the design. Nothing in this change passes it | 1. leave it out, the patch-file change adds it · 2. add it now | 1: an option with one used value is dead code |

## Facts every part needs

- Paths are repo-relative. Work in the worktree root. Line numbers are those before part 1; find by symbol name.
- **Tests.** `describe('Given …')` > `describe('When …')` > `it('Then …')`; Arrange / Act / Assert comments;
  the subject is named `sut`. Assert error `.data` fields, never only the class. No suppression comment.
  No ruling, backlog or part number in source or tests.
- **git in tests.** `runGit(args, { input, env })`, `tryRunGitWithExit`, `runGitEnv()` and `GIT_AVAILABLE` come from
  test/integration/interop-helpers.ts. `runGitEnv()` drops `GIT_*`, isolates `HOME` and sets `GIT_CONFIG_NOSYSTEM`.
  Every new repository also sets `commit.gpgsign false` and `merge.conflictStyle` (`merge`, or `diff3` in a diff3 row).
- **Clock.** Dates are fixed on both sides: `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` = `1700000000 +0000` for git,
  a fake `Date` for tsgit (`withFixedClock` in test/integration/no-commit-state-fixtures.ts, or `openAtEpoch` in
  test/integration/rebase-todo-backup-interop.test.ts). Restore real timers after each row.
- **Cost.** One seed per file, built in `beforeAll`, copied per row (`cpSync(…, { recursive: true, verbatimSymlinks: true })`).
  Slow rows take `ROW_TIMEOUT = 60_000`.
- **A new interop file** starts with the `@proves` header (surface, bucket, unique, interopSurface); copy the shape of
  test/integration/big-file-threshold-config-interop.test.ts. A gate checks it.
- **Surface.** Every new symbol of this plan is **internal**: no entry in src/application/primitives/index.ts or any
  package entry, no new error code, no doc page. knip fails on an export nothing imports.
- **reports/api.json** is checked at push, not by `validate`. In a part that touches src, compare with
  `npx typedoc --json reports/api.json --disableSources --out <tmp dir>` and commit the file only if it changed.
- **Size caps.** After src grows, a red `check:size` or `check:tarball` counts only after a clean rebuild
  (`rm -rf dist .wireit` in the worktree). A real overrun raises the cap in `.size-limit.json`, in its own
  `chore(size)` commit.
- **Docs pages** under docs/use belong to the documentation phase. No part edits them.
- **Abbreviation rule.** `abbreviateObjectId(ctx, id): Promise<string>` in src/application/primitives/abbreviate-object-id.ts
  already gives git's length (`core.abbrev`, or 7 growing with the packed count, then extended until unique).
- In every Gate, run the named suites, then the type check, biome on the edited files, then spelling. The commit hook
  runs lint-staged; never bypass it.

## Part 1 — Refuse an unusable core.abbrev in the eager gate

About 150 lines.

### Context

Edit:
- `src/application/primitives/config-read.ts`
- `src/application/primitives/internal/repo-state.ts`
- `src/application/primitives/internal/diff-config-gate.ts`
- `test/unit/application/primitives/config-read.test.ts`
- `test/unit/application/primitives/internal/repo-state.test.ts`

Create:
- `test/integration/core-abbrev-config-interop.test.ts`

Current code, config-read.ts:
- `classifyAbbrev(value: string): AbbrevVerdict` (:1625): ok with `auto`, `full` or a number, else reason `invalid unit` or `out of range`.
- `assertValidAbbrevConfig(ctx): Promise<void>` (:1647) loops `entriesIn(tokens, source, 'core', ABBREV_KEY)` and throws
  `configMissingValue('core.abbrev', source, line)` or `configBadNumericValue('core.abbrev', source, value, reason)`.
- `DiffKeyRefusal` (:3023) already has the kinds needed: `{ kind: 'numeric', entry: InvalidIntEntry }`
  (`key, source, line, value, reason`) and `{ kind: 'valueless', entry: ValuelessEntry }` (`key, source, line`).
- `findFirstInvalidRenameLimit(ctx): Promise<DiffKeyRefusal | undefined>` (:3072) is the model.

Current code, repo-state.ts:
- `EagerCandidate` (:189) has `numeric` and `valueless`; `throwEagerCandidate` (:197) already throws both.
- `selectEagerCandidate` (:265) spreads `coreCandidates`, `sparseCandidates`, `autoSetupRebaseCandidates` and keeps the lowest line.
- `toCandidate(refusal: DiffKeyRefusal | undefined): EagerCandidate | undefined` is private in diff-config-gate.ts (:44) and does the
  mapping needed here (`line: refusal.entry.line`). That file imports from repo-state.ts, so importing it back is a cycle: move the
  function to repo-state.ts, export it, and import it in diff-config-gate.ts.

New symbol: `findFirstInvalidAbbrev(ctx: Context): Promise<DiffKeyRefusal | undefined>`, internal.
`assertValidAbbrevConfig` stays, rebuilt on it: `repo.primitives.abbreviateObjectId` runs with no gate.

Pinned on git 2.56.1. Exit 128 before any write for `2`, `3`, `0`, `-1`, `abc`, `99999999999` and a valueless key.
`abc` is `invalid unit`; the numbers are `out of range`. Accepted: empty, `off`, `no`, `1k`, `40`, `41` (full length), `auto`.
The first bad key in file order is named. A later good entry does not rescue an earlier bad one.
The per-worktree config file stays ungated, as for every other key.

Existing blocks to extend: config-read.test.ts :10042-10165 (abbrev), repo-state.test.ts :615-860
(`assertEagerConfigValid`, helpers `seededCtx`, `catchTsgitError`).

### TDD steps

1. RED (config-read.test.ts): `findFirstInvalidAbbrev` answers the `numeric` refusal with key, source, line, value and reason for
   each bad value, the `valueless` refusal with its line, the first of two bad entries, and `undefined` for each accepted value or
   no key. Fails: the function does not exist.
   GUARD: the present `assertValidAbbrevConfig` rows. They pass because its refusals do not change.
   GREEN: write the finder; rebuild `assertValidAbbrevConfig` on it.
2. RED (repo-state.test.ts): `assertEagerConfigValid` throws `CONFIG_BAD_NUMERIC_VALUE` for `abbrev = 2` and `abbrev = abc`, and
   `CONFIG_MISSING_VALUE` for a valueless key, with full data. Fails: the gate resolves, it never reads the key.
   RED: `abbrev = 2` on a line before `ignorecase = bogus` names abbrev. Fails: ignorecase is named.
   GUARD: the opposite order names ignorecase. It passes today, ignorecase being the only one of the two keys read.
   GREEN: add the candidate to `selectEagerCandidate`. Update the doc comment, which counts "seven finders" and lists the keys.
3. RED (interop): for `2`, `abc` and valueless, × status, merge, cherry-pick, revert, rebase, stash push and stash apply: git exits
   128, tsgit throws, and the repository listing (work tree, index bytes, refs, reflogs, every object id) is unchanged on both.
   Build the seed first, then append the bad line to the config of each copy. Rebuild git's stderr from tsgit's data: `abc` gives
   `fatal: bad numeric config value 'abc' for 'core.abbrev' in file .git/config: invalid unit`; `2` gives
   `error: abbrev length out of range: 2` then `fatal: bad config variable 'core.abbrev' in file '.git/config' at line N`
   (tsgit's data holds no line for a numeric refusal: match the key and value there); valueless gives
   `error: missing value for 'core.abbrev'`. Fails if run before step 2: status answers. Write it before the GREEN of step 2.
   Add the two orders of the two bad keys.
4. REFACTOR: no second copy of the refusal mapping (jscpd).

### Gate

```bash
npx vitest run test/unit/application/primitives/config-read.test.ts test/unit/application/primitives/internal test/integration/core-abbrev-config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/application/primitives/internal/repo-state.ts src/application/primitives/internal/diff-config-gate.ts test/unit/application/primitives/config-read.test.ts test/unit/application/primitives/internal/repo-state.test.ts test/integration/core-abbrev-config-interop.test.ts && npm run check:spelling
```

### Commit

`fix(config)!: refuse an unusable core.abbrev before any write, as git does`

## Part 2 — Size the merge base label

About 160 lines, half of them fixtures the later parts reuse.

### Context

Edit:
- `src/application/primitives/virtual-merge-base.ts`
- `test/unit/application/primitives/virtual-merge-base.test.ts`
- `test/integration/interop-helpers.ts`
- `test/integration/conflict-marker-size-and-labels-interop.test.ts`
- `test/integration/rebase-merges-interop.test.ts`

The change is one line, virtual-merge-base.ts:117, in `resolveAt` (recursive, so a nested base is covered):

```ts
if (second === undefined) return { tree: await treeOf(ctx, only), label: abbreviateOid(only) };
// becomes label: await abbreviateObjectId(ctx, only)
```

`mergeLabelsWithBase(revName, baseLabel)` consumes the label in src/application/commands/merge.ts:1529 and in
src/application/commands/internal/rebase-merges-steps.ts:531 (a merge recreated by `rebase -r`). Neither changes.
Leave `abbreviateOid` in place: other callers remain until part 4.

Fixtures, the two named helpers going in interop-helpers.ts:
- `packTinyBlobs(dir, count)`: `runGit(['-C', dir, 'fast-import', '--quiet'], { input })`, where input repeats
  `blob\ndata <byte length>\n<i>\n` for i in 0..count-1. 16384 blobs cost 0.10 s. fast-import leaves an import
  of fewer than 100 objects loose, so this helper is for the large counts only.
  Assert the packed count with `git count-objects -v`.
- A single packed rival: write it with `git hash-object -w --stdin`, pipe its id to `git pack-objects .git/objects/pack/pack`, then run
  `git prune-packed`, in the test's own repository.
- `findObjectWithPrefix(prefix, build)`: `build(counter)` returns `{ type, body }`; the helper hashes `<type> <length>\0<body>` with
  sha1 from node:crypto, counting from 0, and returns the first body whose id starts with the prefix. 4 hex digits need about
  65,000 hashes. Bound it by time (10 s) and throw with the prefix and count when the bound is hit. Never paste a found constant:
  the prefix depends on the fixture's commit ids.

Existing interop: the file has `makePeerPair`, `COMMIT_ENV`, `divergeBranch(attributes)`, `writeBoth`, `commitBoth`, `branchBoth`,
`checkoutBoth`, `reopen` (needed after a config edit) and `read`. Criss-cross histories: `nestedCrissCross`, `buildHistory`,
`mergeBoth` in test/integration/virtual-base-fixtures.ts. `autoMergeOf(dir)` is in test/integration/merge-twin-fixtures.ts.
In rebase-merges-interop.test.ts: shapes (`forked({ conflict: true })`), `state(dir)`, `rebaseBoth`, `STOP_FILES`.

Unit rows stating 7 characters under the default config stay true: virtual-merge-base.test.ts :132, :143, :233, :285.

### TDD steps

1. RED (unit): with `[core] abbrev = 12`, one base gives a label of 12 characters; under diff3 the folded base label inside the marker
   block has 12. Fails: 7 characters.
   GREEN: call `abbreviateObjectId`.
2. RED (interop, written before that GREEN): a conflicting merge under diff3, `core.abbrev` = `12`, `no`, `4`, `4` with a loose blob
   sharing the base's first 4 hex digits, and unset with 16384 packed blobs. Compare the conflicted file bytes and `AUTO_MERGE`.
   Fails: the base label has 7 characters where git has 12, 40, 4, 5 and 8.
   GUARD: unset with 16383 packed blobs. 7 characters on both sides. Assert that neither tool wrote 8.
3. RED (interop): the nested criss-cross base label under 12; the driver's `%S` under 12 in a merge.
   Fails for the same reason. Write both before the GREEN.
4. RED (interop, rebase-merges-interop.test.ts): a merge recreated by `-r` that conflicts, `core.abbrev = 12`, diff3: same stop state.
   Fails: the base label has 7 characters. The picks of that fixture must not conflict before the merge, since pick labels change in part 3.

### Gate

```bash
npx vitest run test/unit/application/primitives/virtual-merge-base.test.ts test/integration/conflict-marker-size-and-labels-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/virtual-merge-base.ts test/unit/application/primitives/virtual-merge-base.test.ts test/integration/interop-helpers.ts test/integration/conflict-marker-size-and-labels-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge): size the merge base label as git abbreviates it`

## Part 3 — Size the cherry-pick, revert and rebase labels

About 170 lines.

### Context

Edit:
- `src/domain/merge/merge-labels.ts`
- `src/application/commands/internal/replay-sequence.ts`
- `src/application/commands/rebase.ts`
- `test/unit/domain/merge/merge-labels.test.ts`
- `test/integration/conflict-marker-size-and-labels-interop.test.ts`

Create:
- `test/unit/application/commands/conflict-label-abbreviation.test.ts`

Signatures that change:

```ts
// merge-labels.ts:31, :40 — the domain takes text, it cannot size an id
replayLabels(abbrev: string, subject: string): MergeLabels      // was (oid: ObjectId, subject)
revertLabels(abbrev: string, subject: string): MergeLabels      // was (oid: ObjectId, subject)
// private commitLabel(abbrev, subject) follows
// replay-sequence.ts:101, in ReplayCommand
readonly labels: (abbrev: string, subject: string) => MergeLabels;   // was (source: ObjectId, …)
```

- replay-sequence.ts:261, `replayMerge`: `command.labels(await abbreviateObjectId(ctx, source), subjectLine(cData.message))`.
- rebase.ts:450, `mergeUnderLock(ctx, source, cData, ourId)`: the same for `replayLabels`. `abbreviateObjectId` is already imported.
  Its callers (:478 `replayOne`, :2002 `produceOnto`, :2278 `meldGroupMember`) do not change here.
- cherry-pick.ts:136 (`labels: replayLabels`) and revert.ts:133 (`labels: revertLabels`) compile unchanged.
- ObjectId is a branded string, so an oid still type-checks where `abbrev: string` is asked. Grep every call of both functions.
- `abbreviateOid` and `mergeLabels` stay until part 4 (src/application/commands/stash.ts still uses the first).

Pinned label texts with a 12-character id: cherry-pick and rebase `a64bc15ca57f (x)`, base `parent of a64bc15ca57f (x)`;
revert has the two swapped.

Existing rows asserting 7 characters under the default config stay true: cherry-pick.test.ts :1240, :1277; revert.test.ts :228, :261;
rebase.test.ts :296, :373, :402, :3877 (all under test/unit/application/commands).
In merge-labels.test.ts, :31-49 and :52-70 pass an oid and expect 7 characters: they must now pass the text.

### TDD steps

1. RED (merge-labels.test.ts): `replayLabels('abc123456789', 's')` and `revertLabels` keep all 12 characters.
   Fails: the text is cut to `abc1234`.
2. RED (new unit suite, memory context, one table over cherry-pick, revert, plain rebase, interactive `pick`, interactive `squash`):
   under `[core] abbrev = 12` the conflicted file's marker holds the 12-character id. Fails: 7 characters. The three `mergeUnderLock`
   callers are each reached by one row.
3. RED (interop): cherry-pick, revert and rebase under diff3 × `12`, `no`, `4`, `4` with a colliding loose blob, `4` with a
   colliding packed blob, unset with 16384 packed blobs. Compare file bytes, `ls-files --stage` and `AUTO_MERGE`. One row under 12
   each for `cherry-pick -n`, a pick range that stops, and a driver recording `%S|%X|%Y`. Fails: 7 characters.
   GUARD: `stash apply` conflicting under 12. Its labels are fixed text and hold no id.
   GREEN for 1 to 3: the changes above.
4. REFACTOR: the module comment of merge-labels.ts says who sizes the id.

### Gate

```bash
npx vitest run test/unit/domain/merge/merge-labels.test.ts test/unit/application/commands/conflict-label-abbreviation.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/conflict-marker-size-and-labels-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/merge-labels.ts src/application/commands/internal/replay-sequence.ts src/application/commands/rebase.ts test/unit/domain/merge/merge-labels.test.ts test/unit/application/commands/conflict-label-abbreviation.test.ts test/integration/conflict-marker-size-and-labels-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge): size cherry-pick, revert and rebase labels as git abbreviates them`

## Part 4 — Size the id in stash messages

About 130 lines.

### Context

Edit:
- `src/application/commands/stash.ts`
- `src/domain/merge/merge-labels.ts`
- `src/domain/merge/index.ts`
- `test/unit/application/commands/stash.test.ts`
- `test/unit/domain/merge/merge-labels.test.ts`
- `test/integration/stash-interop.test.ts`

Current code, stash.ts:
- `BaseState` (:186) `{ b, bTree, branchRef, subject }`, built only by `resolveBase(ctx, head)` (:211). Its callers are
  `stashAndReset` (:820; `stash push` and `rebase --autostash`) and `snapshotLocalChanges` (:884; `merge --autostash`).
- `stashCommitWriter` (:945) does `const abbrev = abbreviateOid(base.b);` (:953) and feeds `wipMessage`, `indexMessage` and
  `untrackedMessage` in src/application/commands/internal/stash-message.ts. The builders do not change.

**Order matters.** `findLocalChanges` (:666) writes the index tree (:673) before `stashCommitWriter` runs. git abbreviates first.
So `BaseState` gains `readonly abbrev: string`, computed in `resolveBase`, and the writer reads `base.abbrev`.
A lookup in the writer passes every row except the index-tree collision row.

Remove here, the last users being gone: `abbreviateOid`, `ABBREV_LENGTH` and `mergeLabels` (no src caller) from merge-labels.ts and
index.ts, and their tests (merge-labels.test.ts :14-27, :73-101). Keep `mergeLabelsWithBase`; its doc comment links to the removed
function, reword it. None of these names reaches a package export.

Pinned stash commit ids in the design's fixture: 7 `04654c73`, 8 `9c77373b`, 12 `2ded6379`, `no` `032559e8`. Do not copy them; compare
the two repositories.

The header of stash-interop.test.ts says commit ids are not comparable, because the clock is not fixed. The new rows fix the clock and
the identity, so they are. Correct that sentence. Unit rows under the default config stay true: stash.test.ts :1356-1367, :4340, :5171.

### TDD steps

1. RED (stash.test.ts): under `[core] abbrev = 12`, a push with an untracked file writes the 12-character id in the WIP, index and
   untracked commit messages and in the reflog of refs/stash. Fails: 7 characters.
2. RED (stash.test.ts): `core.abbrev = 4`; the staged content is chosen so the index tree's id shares HEAD's first 4 hex digits; the
   message holds 4 characters. Get the pair with a counter loop over staged contents, or fix HEAD and search the tree.
   Fails: 7 characters. After a GREEN that looks up in the writer it would hold 5.
3. RED (interop, fixed clock): `12`, `no`, `4` with a colliding loose blob, unset with 16384 packed blobs, detached HEAD under 12: the
   three commit ids (stash, `^2`, `^3`) and the reflog line equal git's. Fails: ids differ, the messages differ.
   RED: the index tree sharing HEAD's prefix under 4. Search the content of `f` with `findObjectWithPrefix`, where `build` returns the
   tree body `100644 f\0<20 raw bytes of the blob id>`. Fails: 7 against git's 4.
   RED: `merge --autostash` and `rebase --autostash` under 12 leave git's autostash commit id. Fails: ids differ.
   GUARD: `stash apply` of a stash made by git under 12. It reads no message.
   GREEN for 1 to 3: `BaseState.abbrev`.
4. REFACTOR: remove the dead names; `npm run check:dead-code` stays green.

### Gate

```bash
npx vitest run test/unit/application/commands/stash.test.ts test/unit/domain/merge/merge-labels.test.ts test/integration/stash-interop.test.ts && npm run check:types && npm run check:dead-code && ./node_modules/.bin/biome check src/application/commands/stash.ts src/domain/merge/merge-labels.ts src/domain/merge/index.ts test/unit/application/commands/stash.test.ts test/unit/domain/merge/merge-labels.test.ts test/integration/stash-interop.test.ts && npm run check:spelling
```

### Commit

`fix(stash): size the id in stash messages as git abbreviates it`

## Part 5 — Rebase: abbreviate the header and the todo before the first pick

About 200 lines.

### Context

Edit:
- `src/application/primitives/abbreviate-object-id.ts`
- `src/application/commands/rebase.ts`
- `test/unit/application/primitives/abbreviate-object-id.test.ts`
- `test/unit/application/commands/rebase.test.ts`
- `test/integration/rebase-interop.test.ts`
- `test/integration/rebase-todo-backup-interop.test.ts`

New internal symbols in abbreviate-object-id.ts (part 6 uses both; not in the primitives barrel):

```ts
export type KnownAbbreviations = ReadonlyMap<ObjectId, string>;
/** Every id abbreviated against the store as it stands now. */
export const abbreviateAll = async (ctx: Context, ids: ReadonlyArray<ObjectId>): Promise<KnownAbbreviations>;
/** The id's abbreviation from `known`, else looked up now. */
export const abbreviationOf = async (ctx: Context, known: KnownAbbreviations | undefined, id: ObjectId): Promise<string>;
```

`abbreviateAll` checks the config, loads the sources and computes `baseLength` once, then calls `abbreviateFrom` one id at a time over
the distinct ids (a long todo must not open every fan-out directory at once). `abbreviateObjectId` shares that preparation.

git's timing: a fresh run lists the whole default todo before its first pick; `--continue` and `--skip` look one id up at its pick; a
commit the user adds to an interactive todo, absent from the default one, is looked up at its pick.

Header: `backupHeaderOf(upstream, origHead, onto)` (:1260) becomes async and takes `ctx`; callers :1217 (`startReplay`) and :2798
(`rebaseRunInteractive`). Delete `shortOid` (:300). It feeds the `# Rebase a..b onto c (N commands)` line
(src/domain/rebase/todo-help.ts:56).

Map threading in rebase.ts:
- `FreshStop` (:555) gains `readonly known: KnownAbbreviations`, built in `freshStopOf` (:562) from every `defaultTodo` line with an
  oid: `'oid' in line` keeps `PlannedPick` and `PlannedMerge`, drops label and reset lines. `freshStopOf` runs before HEAD is
  detached and before any hook of the replay, so it is the right moment.
- `ReplayContext.fresh?` (:593) and `InteractiveContext.fresh?` (:2120) already carry it. A resume sets no `fresh`, so it looks up live.
- `mergeUnderLock` (:439) takes `known: KnownAbbreviations | undefined` and calls `abbreviationOf`.
- `replayOne` (:468): its last parameter becomes `Pick<ReplayContext, 'reflogAction' | 'onEmpty' | 'fresh'>`. `rebase -r` picks reach it
  through `replayLine` (:761), so they use the map. A recreated merge keeps its live base label.
- Interactive: `stepInstruction` (:2105), `stepPick` (:2020), `stepEdit` (:2033), `stepReword` (:2052), `produceOnto` (:1992) and
  `meldGroupMember` (:2268) end with `onEmpty: RedundantCommitPolicy`. Replace it with `Pick<InteractiveContext, 'onEmpty' | 'fresh'>`;
  callers :2632 and :2449-2456 pass the context (`line.ic`, `ic`). The remaining callers of `mergeUnderLock` are :478, :2002, :2278.

Collision fixture (rebase): file `k` has lines `1`..`9`. On topic, y1 changes line 1 to `one`; y2 changes `f`; y3 adds a file. main changes
line 9 of `k` to `v<i>` and conflicts with y2 on `f`. Replaying y1 writes the merged blob `one\n2\n…\n8\nv<i>\n`. Choose i with
`findObjectWithPrefix` (interop-helpers.ts, part 2) so that blob's id starts with y2's first 4 hex digits. y2 must not depend on i:
build topic first, then main. Before y1 nothing collides, so git writes 4 characters where a live lookup writes 5.

Header unit rows under the default config stay true: rebase.test.ts :327-331, rebase-empty-pick.test.ts :1007,
rebase-todo-parse.test.ts :803.

### TDD steps

1. RED (abbreviate-object-id.test.ts): `abbreviateAll` gives each id the text `abbreviateObjectId` gives; duplicates give one entry; a bad
   `core.abbrev` is refused with its data. `abbreviationOf` answers the known text without a store read when a rival was written after
   the map, and the live text when the id is unknown or the map absent. Fails: neither exists.
   GREEN: write them.
2. RED (rebase.test.ts, and rebase-todo-backup-interop.test.ts with `twin`, `setUpS`, `startGit`, `startTsgit`, `backupOf`): the backup
   header under `12`, `no`, `4` with a colliding blob and unset with 16384 packed blobs, plain and interactive. Fails: 7 characters.
   GREEN: async header.
3. RED (rebase-interop.test.ts, `core.abbrev = 4`): y1's merged blob collides with the last pick, then with a middle pick; plain,
   interactive default todo, and `-r`. Compare the conflicted file, `AUTO_MERGE` and the todo files. Fails: tsgit writes 5 characters.
   RED (rebase.test.ts): the same shape in memory for the plain and the interactive forms. Same reason.
   GREEN: build the map, thread it.
   GUARD: the same collision reached by `--continue` and by `--skip` (y1 stops first; its resolution writes the blob). Both tools look
   up live and write 5.
   GUARD: an interactive todo holding a commit outside the default todo, colliding with the run's own blob. git looks it up live.
4. REFACTOR: no parameter list grows; the policy object replaces the bare `onEmpty`.

### Gate

```bash
npx vitest run test/unit/application/primitives/abbreviate-object-id.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase-todo-parse.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/abbreviate-object-id.ts src/application/commands/rebase.ts test/unit/application/primitives/abbreviate-object-id.test.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-todo-backup-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): abbreviate the backup header and the todo before the first pick`

## Part 6 — Cherry-pick and revert: abbreviate the sequence before the first pick

About 150 lines.

### Context

Edit:
- `src/application/commands/internal/replay-sequence.ts`
- `src/application/commands/internal/sequencer-state.ts`
- `src/application/commands/cherry-pick.ts`
- `src/application/commands/revert.ts`
- `test/unit/application/commands/internal/replay-sequence.test.ts`
- `test/integration/cherry-pick-interop.test.ts`

`abbreviateAll`, `abbreviationOf` and `KnownAbbreviations` exist since part 5. git lists the whole sequence before its first pick, and
`cherry-pick --continue` lists everything left at once. This differs from `rebase --continue`, which looks up at each pick.

Threading:
- `SequenceState` (replay-sequence.ts:467) `{ multiPick, sequenceHead }` gains `readonly known: KnownAbbreviations`. It is already
  carried to every stop.
- Fresh runs build it right after `openReplayRun` and **before** `assertIndexAcceptsRun` (:204), whose refusal writes the todo:
  `cherryPickRun` (cherry-pick.ts:320, `todo` :326, `seq` :332) and `revertRun` (revert.ts:282, `seq` :287).
- Resumes: `openReplayResume` (:593) builds it for the ids of `todoOnDisk`, after `assertEverySourceLoadable`; `ResumeState` (:580)
  gains `known`. `resumePicks` (cherry-pick.ts:385, called at :442 and :480) and `resumeReverts` (revert.ts:356, called at :349 and
  :385) build `seq` and receive it.
- Labels: `Replayed` (:236) `{ source, cData }` gains `readonly abbrev: string`, so `replayMerge` calls `command.labels(abbrev, …)` with
  no lookup. `Replayed` is built by `readReplayed` (:311, from `accumulateReplays` :412 for `--no-commit`), `applyOnePick`
  (cherry-pick.ts:280) and `applyOneRevert` (revert.ts:173).
- Todo: `writeSequencerTodo(ctx, entries)` (sequencer-state.ts:65) takes an optional third `known?: KnownAbbreviations`; `abbreviatedEntry`
  (:59) calls `abbreviationOf`. `SequencerStop` and `writeSequencerStop` (:455) pass it on. It is optional because several suites
  and test/bench/cherry-pick.bench.ts write a todo by hand.

With `--no-commit`, `replayOntoIndex` writes the accumulated tree before it merges. Only an up-front map gives git's text there.

replay-sequence.test.ts builds `seq` by hand at :74, :144, :174 and :478: add the map.
Existing interop: the `ABBREV_SETTINGS` rows (:983, :1349) cover the todo under `12`, `4`, `no` without a collision.
Reuse part 5's collision recipe: the first pick's merged blob shares the later pick's 4-digit prefix.

### TDD steps

1. RED (replay-sequence.test.ts): `stopSequence` with a map writes the map's texts into the todo, even when a rival object exists.
   Fails: a live lookup gives a longer text.
   RED: `openReplayResume` answers a map with one text per todo entry, and an empty map for a lone stopped pick. Fails: no such field.
2. RED (interop, `core.abbrev = 4`): the first pick's blob collides with the last pick, with a middle pick, and in a range `base..top`;
   then `cherry-pick -n x y`, a revert of two commits, and `cherry-pick --continue` with two picks left, the first writing the rival.
   Compare the conflicted file, `AUTO_MERGE` and the sequencer todo. Fails: tsgit writes 5 characters where git writes 4.
   GREEN for 1 and 2: the threading above.
   GUARD: the `ABBREV_SETTINGS` rows and a run refused by a dirty index, whose todo holds the same ids.
3. REFACTOR: one builder of `seq` for a fresh run if both commands repeat it.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/replay-sequence.test.ts test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/conflict-label-abbreviation.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/internal/sequencer-state.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick): abbreviate the whole sequence before the first pick, reverts included`

## Part 7 — Compute patch ids over exact bytes

About 170 lines. This is the lost-commit fix.

### Context

Edit:
- `src/application/primitives/patch-id.ts`
- `src/domain/diff/patch-serializer.ts`
- `test/unit/application/primitives/patch-id.test.ts`
- `test/unit/domain/diff/patch-serializer.test.ts`

Create:
- `test/integration/rebase-patch-id-interop.test.ts`

Reproduced: base `f` = `x`, main sets the Latin-1 byte e9, side sets e8; `rebase main` on side. git stops on a conflict. tsgit answers
`{ kind: 'rebased', commits: [] }`: both bytes decode to U+FFFD, the two patches compare equal, side's commit is dropped.

Three causes:
1. patch-serializer.ts, `stripTrailingLf` (:119) decodes with a replacing `TextDecoder` (:65), which also drops a leading BOM. Use
   `decodeEscapingInvalid` (src/domain/objects/encoding.ts:191): a byte that is not UTF-8 becomes a lone surrogate; the BOM stays.
   Remove the unused `decoder` and its comment.
2. patch-id.ts, `computePatchId` (:56) hashes `ENCODER.encode(…)`, which turns lone surrogates back into U+FFFD. Use `encodeEscaped`
   (encoding.ts:233). Remove `ENCODER`.
3. patch-id.ts, `canonicalise` (:32) strips `/\s/g`. git strips space, TAB, LF and CR only: use `/[ \t\r\n]/g` (decision A).
   It must also drop lines starting with `\ ` (the no-newline marker), as git does. The canonicalise comment lists what is dropped: update it.

Consumer: `walkRebaseRange` in src/application/commands/internal/rebase-replay.ts, for the plain run, the interactive default todo and `-r`.
The hex of a patch id is never stored nor shown.

`renderPatch` is public. Its text now holds a lone surrogate where U+FFFD stood; `TextEncoder` still gives U+FFFD. No signature changes.
patch-serializer.test.ts :2669 expects U+FFFD for byte a0: it must now expect the lone surrogate U+DCA0. The path guard rows (:912-926) stay.
The patch file of a stop still goes through `writeUtf8`, so its bytes do not change in this part.

patch-id.test.ts: `commitFile(ctx, content: string, parents)` (:44) takes text only. Let it take bytes, a mode and a path.

Interop file: each row runs in three forms. Plain and `-r`: compare exit kind, `ls-files --stage`, HEAD, the todo files. Interactive: git with
`GIT_SEQUENCE_EDITOR=true`, tsgit with the explicit full todo; compare the backup file, since an explicit todo replays the commit either way
and only the backup shows the default todo. In this part **do not compare the patch file**: its bytes come in part 8. Say so in the titles
of rows that stop: "… (patch file not compared)". Build contents with byte writes, never text.

### TDD steps

1. RED (patch-serializer.test.ts): byte a0 renders as U+DCA0, and content starting with ef bb bf keeps the BOM. Fails: U+FFFD; BOM gone.
   GREEN: `decodeEscapingInvalid`.
2. RED (patch-id.test.ts): e9 and e8 edits give different ids; paths `\xe9` and `\xe8` (U+DCE9 and U+DCE8 in a FilePath) with equal content give different ids.
   Fails: equal ids. GUARD: the same Latin-1 edit twice gives equal ids; it does today.
   GREEN: `encodeEscaped`.
3. RED (patch-id.test.ts, table): NBSP, BOM, VT, FF and U+2028 present on one side only give different ids. Fails: equal.
   GUARD: space, TAB and CR on one side only give equal ids; they do today.
   GREEN: the narrow class.
4. RED (patch-id.test.ts): the same edit with and without the final newline gives equal ids. Fails: the marker line is hashed.
   GREEN: drop `\ ` lines. GUARD: the same edit plus an executable bit gives different ids; the mode lines are hashed.
5. RED (interop, written first and run against the code before step 1): different Latin-1 edits, each of the five characters of step 3, and
   the no-newline row, × three forms. Fails: side's commit is dropped; in the no-newline row it is replayed and stops on a conflict where git drops it.
   GUARD: same Latin-1 edit (dropped by both), TAB against space, CR, and `chmod +x` with the same edit (POSIX only; replayed by both).

### Gate

```bash
npx vitest run test/unit/application/primitives/patch-id.test.ts test/unit/domain/diff test/unit/application/commands/rebase.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/patch-id.ts src/domain/diff/patch-serializer.ts test/unit/application/primitives/patch-id.test.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-id-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): compare patch ids over exact bytes so no edit is lost`

## Part 8 — State files of a stop: exact patch bytes, commented conflict paths

About 90 lines.

### Context

Edit:
- `src/application/commands/internal/rebase-state.ts`
- `src/application/commands/internal/cherry-pick-state.ts`
- `test/unit/application/commands/internal/rebase-state.test.ts`
- `test/unit/application/commands/internal/cherry-pick-state.test.ts`
- `test/integration/rebase-patch-id-interop.test.ts`
- `test/integration/cherry-pick-interop.test.ts`

**Patch bytes.** `writeRebaseStop` (rebase-state.ts:239) writes `await write('patch', stop.patch)` (:261) as UTF-8 text. Since part 7 the text
holds lone surrogates, which that call turns into ef bf bd. Write `encodeEscaped(stop.patch)` with `ctx.fs.write`, as the same function does
for MERGE_MSG (:269; the import exists).

**Conflict lines** (decision B). `conflictsHint(paths)` (cherry-pick-state.ts:39) writes `#<TAB><path>` and a newline per path. git appends
TAB, path and newline, then comments **each line** of that text: `#`, then a space unless the line is empty or starts with TAB.
Pinned on git 2.56.1 with cherry-pick, and the first row with merge:

| Path | git writes |
|---|---|
| `a\nb` | `#\ta` / `# b` |
| `a\n\tb` | `#\ta` / `#\tb` |
| `a\n\nb` | `#\ta` / `#` / `# b` |
| `a\n#b` | `#\ta` / `# #b` |
| `a\tb`, `a"b` | `#\ta\tb`, `#\ta"b` (never quoted) |

`conflictsHint` serves merge.ts (:1281, :1286), rebase-merges-steps.ts (:419), and through `conflictMergeMsg` cherry-pick, revert and rebase.
All take the fix with no edit. The present `conflictMergeMsg` rows (cherry-pick-state.test.ts :126) stay true.

A path holding a newline cannot exist on Windows: guard those interop rows with `POSIX` (test/integration/merge-twin-fixtures.ts).

### TDD steps

1. RED (rebase-state.test.ts): a stop whose patch holds U+DCE9 writes the byte e9. Model: the MERGE_MSG row that ends in byte ff.
   Fails: ef bf bd.
   RED (interop): the "different Latin-1 edits" row of part 7 now compares the patch file byte for byte. Keep its fixture inside what already
   matches: one top-level text file, no function heading after `@@`. Drop "patch file not compared" from that title only.
   Fails: ef bf bd where git has e9. GREEN: `encodeEscaped`.
2. RED (cherry-pick-state.test.ts): the table above through `conflictsHint`. Fails for the three-line and two-line rows: the continuation line
   is bare. GUARD: TAB and quote rows, unchanged.
   RED (cherry-pick-interop.test.ts, POSIX): a conflicting cherry-pick of a commit editing `a\nb`, and the same through merge: MERGE_MSG equals
   git's. Fails: `b` is not commented. GREEN: comment each line.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/internal/cherry-pick-state.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/internal/cherry-pick-state.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/internal/cherry-pick-state.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): write a stop's exact patch bytes and comment every line of a conflicted path`

## Part 9 — Pick a commit whose path holds a newline

About 150 lines. It comes before part 10: with the patch id fixed first, a stop would throw after the merge wrote.

### Context

Create:
- `src/domain/path/quote-path.ts`
- `test/unit/domain/path/quote-path.test.ts`
- `test/unit/domain/path/quote-path.properties.test.ts`

Edit:
- `src/application/commands/rebase.ts`
- `test/integration/rebase-patch-id-interop.test.ts`

New internal symbols (src/domain/path has no index; import the file):

```ts
/** git's C-style quoting: the name itself, or `"…"` when a byte needs an escape. */
export const quoteCStyle = (name: string): string;
/** The change with every path it names quoted. */
export const quoteChangePaths = (change: DiffChange): DiffChange;
```

- Escaped: `"` and `\` with a backslash; bytes 07-0d as `\a \b \t \n \v \f \r` (07 a, 08 b, 09 t, 0a n, 0b v, 0c f, 0d r); every other byte
  below 20 and 7f as three octal digits. Other bytes, high ones included, are kept (decision C). No escape needed: the name is returned as is.
- biome refuses control characters in a regular expression: walk the characters and look them up in a map.
- `quoteChangePaths` covers `newPath` (add), `oldPath` (delete), both (rename, copy) and `path` (modify, type-change). Model:
  `primaryPath` in src/domain/diff/change-path.ts. Import `DiffChange` as a type only.
- Reader for the property: `unquoteCStyle(bytes: Uint8Array, start: number): Unquoted | undefined` (src/domain/storage/alternates.ts:47). Encode
  with `encodeEscaped`. The reader expects an opening quote, so generate names holding at least one escaped character.

rebase.ts, `renderCommitPatch` (:534) calls `materialisePatchFiles`, then `renderPatch`, whose path guard (`assertSafePaths`) throws
`INVALID_DIFF_INPUT` on LF, CR and NUL. Map the files between the two calls: `{ ...file, change: quoteChangePaths(file.change) }`. The guard stays.
It runs at a conflict stop (:643) **and for every interactive line** (:2422), even one that applies cleanly.

Known limit of the patch file: git writes `"a/a\nb"`; this part gives `a/"a\nb"`. The exact form ships with the later patch-file change, so rows with
such a path compare every state file except the patch file, and their titles say "patch file excluded: its quoted header form differs".

### TDD steps

1. RED (quote-path.test.ts): each escape, an octal below 20, 7f, a high byte and a lone surrogate kept, a plain name returned as is, and
   `quoteChangePaths` per variant. Fails: no module.
   RED (properties, `numRuns: 200`): `unquoteCStyle` reads back `quoteCStyle`; no output holds a byte below 20 or 7f.
   GREEN: write the module.
2. RED (interop, POSIX): an interactive todo picks a commit from another branch, outside the default todo, that adds `a\nb` and applies cleanly.
   git finishes; compare HEAD and the tree. Fails: `INVALID_DIFF_INPUT` "path contains control character (code 10)".
   RED: the same commit conflicting. git stops: index stages, conflicted file, MERGE_MSG, the message file and the todo files match, patch file
   excluded. Fails: the same throw. The range itself must hold no newline path, or the patch id throws first (part 10).
   GREEN: quote in `renderCommitPatch`.
3. GUARD (interop): a top-level path with a space, and a plain one, still give git's patch file byte for byte where they do today. Quoting leaves
   them alone. Check the space row against the code before relying on it: git ends such a header line with a TAB. If it already differs, leave it out.

### Gate

```bash
npx vitest run test/unit/domain/path test/unit/application/commands/rebase.test.ts test/integration/rebase-patch-id-interop.test.ts && npm run check:types && npm run check:architecture && npm run check:dead-code && ./node_modules/.bin/biome check src/domain/path/quote-path.ts src/application/commands/rebase.ts test/unit/domain/path/quote-path.test.ts test/unit/domain/path/quote-path.properties.test.ts test/integration/rebase-patch-id-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): pick a commit whose path holds a newline`

## Part 10 — Compute the patch id of a path holding a newline

About 80 lines.

### Context

Edit:
- `src/application/primitives/patch-id.ts`
- `test/unit/application/primitives/patch-id.test.ts`
- `test/integration/rebase-patch-id-interop.test.ts`

`computePatchId` calls `renderPatch(files, …)`; the same guard throws, so any rebase whose range or upstream side holds such a path is refused.
Map the files with `quoteChangePaths` (src/domain/path/quote-path.ts, part 9) before rendering. Quoting also means a name cannot forge an `index` or
`@@` line that `canonicalise` would drop. `binaryKey` reads oids only and does not change.

Pinned on git 2.56.1: a path with a newline and another edit is replayed; the same edit is dropped; a conflicting edit stops with exit 1, stages 1
to 3 and the usual state files. The conflicting row was run for this plan in the plain form only. **Start by pinning it for `-r` and interactive.**

If two src files now repeat "materialise, quote, render", extract the pair only when jscpd reports it.

### TDD steps

1. RED (patch-id.test.ts): two commits editing `a\nb` differently have different ids, the same edit equal ids; `a\nb` and the literal name
   `"a\nb"` (with quote and backslash characters) have different ids. Fails: `INVALID_DIFF_INPUT`.
   RED: names `a\nindex x` and `a\nindex y` with equal content have different ids. Fails: the same throw.
   GREEN: quote before rendering.
2. RED (interop, POSIX, × three forms): newline path with another edit, not conflicting (different lines); with the same edit; with a conflicting
   edit. The stop compares stages, the conflicted file, MERGE_MSG, the message file, the todo files and `REBASE_HEAD`; the patch file is excluded and
   the title says so. Fails: the throw. Write it before the GREEN of step 1.
3. RED (interop, POSIX): continue after resolving the conflicting row; HEAD matches git's. Fails: the first run throws.

### Gate

```bash
npx vitest run test/unit/application/primitives/patch-id.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/patch-id.ts test/unit/application/primitives/patch-id.test.ts test/integration/rebase-patch-id-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): replay commits whose path holds a newline instead of refusing`

## Patch file comparisons, in one place

| Row | Patch file compared |
|---|---|
| Different Latin-1 edits, one top-level text file (part 8) | yes, byte for byte |
| Other stopping rows of part 7 | no; the title says so |
| Any path holding a newline (parts 9 and 10) | no; the header form differs from git's until the patch-file change |
| Nested files, function headings, mode-only changes, empty files | not covered here; later change |
