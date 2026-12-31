# Plan — `mv` moves a submodule

> Source: design doc `docs/design/mv-submodule-move.md` · Rulings R-1657 to R-1676
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

## Sizing rules

- Fourteen parts, run in order, in one working tree. Each builds on the one before.
- A part that changes a test and its code lands them in one commit.
- mv.ts, mv-plan.ts and their suites come back in most parts on purpose: each part adds one rule to the same two functions, and one part for all of them would pass the ceiling of five cycles. The doc page comes twice: its type block goes with the public type, its prose with the rest of the docs. The fixture file comes twice: one new layout per part.
- Between part 7 and part 12 the branch moves a submodule without all of its follow-up writes. That state is never released.

## Shared facts (each part repeats the ones it needs)

```
part  1  mv-plan.ts, code moved
part  2  gitmodules-file.ts, rm fixed
part  3  named sources, then members; presence of members
part  4  target rules: slash, several sources, target absent from disk
part  5  a directory whose parent is missing; a target that is not empty
part  6  two sources for one target; two new skip reasons
part  7  a submodule is a source (planning)
part  8  the refusals of a submodule
part  9  .gitmodules edited and staged           follow a)
part 10  the .git file and core.worktree         follow b) c)
part 11  submodules inside a directory           step 2
part 12  nested submodules                       follow d)
part 13  bench pair
part 14  docs and ledger
```

House rules, for each part:

- Titles: `describe('Given …')` > `describe('When …')` > `it('Then …')`. Never wrap a table of rows that each hold a Given in another describe titled Given. The outer describe is a plain module name.
- Body: Arrange / Act / Assert comments. `sut` is the function under test (`const sut = mv;`). The value it returns is `result`, never `sut`.
- An error is asserted by its `data`, never by its class or its code alone when it has other fields.
- No call-count spy to prove a read did not happen: use a file system that throws on that path. A suite that calls `vi.spyOn` needs a top-level `afterEach(() => { vi.restoreAllMocks(); })`.
- No phase, ruling, row or backlog number in source or unit tests. Row ids are allowed in interop titles only, as the mv interop suite already does.
- No suppression directive is added. The ones that stand move with their line.
- Functions stay under 20 lines, nesting under 3, no boolean parameter.
- For each function: write its RED, run it, see it fail for the stated reason, then write its code. If it passes at once, report it as a GUARD.
- Interop RED before unit RED: run the interop row first and see it fail, then drive the module by its unit REDs, then see the interop row pass.
- `npm run check:size` and `npm run check:tarball` are not part gates. See "Size gates" at the end.

Existing error constructors, all of them: `mv*` in src/domain/commands/error.ts (lines 1505 to 1538); `gitmodulesNotStaged`, `gitmodulesUnmerged` in src/domain/submodule/error.ts; `gitfileNotARepository`, `gitfileTooLarge`, `notARepository` in src/domain/repository/error.ts; `fileNotFound`, `directoryNotEmpty` in src/domain/error.ts. No new code is needed.

## Part 1 — move the planning of `mv` to its own module

### Context

Files: create `src/application/commands/internal/mv-plan.ts`; edit `src/application/commands/mv.ts`.

Rulings: R-1675 (home of the code). Rows: none. No behaviour changes.

House rules: no phase or ruling number in source; no new suppression directive; no new test, so no title or `sut` question arises.

Move these symbols of mv.ts, bodies untouched, comments included:

- types: `PlanSkipReason`, `DestinationMode`, `PlanItem`, `Verdict`, `MvRequest`, `NamedSources`, `MoveIndex`, `Plan`, `DestinationCheck`, `TrackedEntries`, `SourceClass`, `DestinationPolicy`
- request: `namedSources`, `validatedEnd`, `parseRequest`, `assertNoOverlappingSources`, `stripTrailingSlash`
- plan: `planUnderLock`, `resolveDestinationMode`, `buildPlan`, `leafName`, `targetOf`, `skippedMembersOf`, `validateMove`, `isMovable`, `conflictedMember`, `unmovableMembers`, `refuseDestination`, `destinationBeyondSymlink`, `beyondSymlinkVerdict`, `memberBadSource`, `classifySource`, `sourceExistsOnDisk`, `untrackedVerdictOf`, `destinationPolicyOf`, `destinationFree`, `assertNoTargetCollision`, `refusal`
- helpers: `repath`, `workPath`, `lstatOrUndefined`, `statOrUndefined`, `isDirectoryOnDisk`

What stays in mv.ts: the public types (`MvOptions`, `MvMove`, `MvSkipReason`, `MvSkipped`, `MvResult`), `mv`, `readIndexForMove`, `IndexAsRead`, `executePlan` and all it calls, `plannedMoves`, `applyToIndex`, `conflictsWith`, the refresh functions, the `@writes` header.

mv-plan.ts exports only what mv.ts uses:

```ts
export const namedSources: (sources: ReadonlyArray<string>) => NamedSources;
export const parseRequest: (ctx: Context, named: NamedSources, destination: string) => MvRequest;
export const planUnderLock: (ctx: Context, index: MoveIndex, request: MvRequest, opts: MvOptions) => Promise<Plan>;
export const classifySource: (index: MoveIndex, source: FilePath) => SourceClass;
export const repath: (entry: IndexEntry, source: FilePath, target: FilePath) => FilePath;
export const lstatOrUndefined: (ctx: Context, path: FilePath) => Promise<FileStat | undefined>;
export type { MoveIndex, Plan, PlanItem };
```

- mv-plan.ts imports `MvOptions`, `MvSkipReason`, `MvSkipped` from ../mv.js with `import type`. A type-only cycle is allowed by .dependency-cruiser.cjs, and submodule-absorb.ts does the same with ../status.js.
- Import paths gain one level: ../../domain becomes ../../../domain, ../primitives becomes ../../primitives.
- `classifySource` is also called by `removeAbandonedSources` over the map the moves already changed, so it must keep reading `byPath` and `unmerged` at call time.
- Every new symbol is internal. src/application/commands/index.ts does not change.

What proves nothing changed: test/unit/application/commands/mv.test.ts (144 cases), test/integration/mv-interop.test.ts, test/integration/pathspec-length-interop.test.ts, test/unit/application/commands/index-carry-update-writers.test.ts.

### TDD steps

- GUARD — the four suites above, run before and after the move. They pass because no statement changes, only its file.
- GREEN — move the code.
- REFACTOR — drop unused imports from both files. `git diff --no-ext-diff --stat` shows two files, and the lines gone from mv.ts are the lines of mv-plan.ts, imports and `export` aside.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/index-carry-update-writers.test.ts test/integration/mv-interop.test.ts test/integration/pathspec-length-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/mv-plan.ts && npm run check:spelling
```

### Commit

`refactor(mv): move the planning of a move to its own module`

## Part 2 — `rm` stages `.gitmodules` with its mode and converted bytes

### Context

Files: create `src/application/commands/internal/gitmodules-file.ts` and `test/unit/application/commands/internal/gitmodules-file.test.ts`; edit `src/application/commands/rm.ts` and `test/integration/submodule-agreement-interop.test.ts`.

Rulings: R-1670 (one shared staging, `rm` fixed), R-1668 (existing codes), R-1675. Rows: the two rows of `rm` in the design (mode 100755 kept, CRLF staged as LF), plus T2 on the `rm` side.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; interop RED before unit RED; `afterEach(vi.restoreAllMocks)` where `vi.spyOn` is used.

Code to replace in rm.ts:

- `enforceGitmodulesStaged(ctx, entries, indexMtime, removed)` (line 305). It returns when no removed entry is a gitlink, finds the stage-0 entry of .gitmodules, then `compareWorkingTreeDelta(ctx, staged, provider, indexMtime)` and throws `gitmodulesNotStaged()` when `delta.status === 'modified'`.
- `dropGitmodulesSections(ctx, workDir, gitlinks, { text, rows })` (line 323). After `editConfigFile` it calls `assertNotLinked`, writes the text as a blob and answers `indexEntryFromStat(lstat, FILE_MODE.REGULAR, id, GITMODULES_FILE)`. Both the fixed mode and the raw bytes are the defects.
- `assertNotLinked(ctx, file)` (line 350): `indexPathRulesOf(ctx).validateIndexPath(GITMODULES_FILE, NO_PARSER_OFFSET, FILE_MODE.SYMLINK)` when the file is a link.
- constants `GITMODULES_FILE` and `GITMODULES_EDIT_SKIPPED` (line 94).

New module:

```ts
export const GITMODULES_FILE: FilePath;
export const GITMODULES_EDIT_SKIPPED: string;                 // the text of rm.ts, unchanged
export interface IndexState {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly indexMtime?: GitIndex['indexMtime'];
}
/** git's `is_staging_gitmodules_ok`: throws GITMODULES_NOT_STAGED. */
export const assertGitmodulesStaged = (ctx: Context, index: IndexState): Promise<void>;
/** git's `stage_updated_gitmodules`: the entry of the working file, converted and with its mode. */
export const stagedGitmodules = (ctx: Context, previous: IndexEntry | undefined): Promise<StageZeroEntry>;
```

- `assertGitmodulesStaged` holds no test on gitlinks: the caller decides when to ask. In rm.ts the call stays behind `removed.some((entry) => entry.mode === FILE_MODE.GITLINK)`.
- It throws for `'modified'` and for `'type-changed'`. `'absent'`, `'unchanged'` and `'mode-changed'` pass. Today `'type-changed'` passes in `rm`; git refuses it there also (run against 2.56.1: a link over the tracked file, `git rm sub` exits 128, `please stage your changes to .gitmodules`). An intent-to-add entry already answers `'modified'`.
- `stagedGitmodules`, in this order: `lstatIfPresent(ctx.fs, file)`, absent throws `fileNotFound(GITMODULES_FILE)`; mode by `indexModeFromStat(stat, previous?.mode, await readExecutableBitTrust(ctx))`; `indexPathRulesOf(ctx).validateIndexPath(GITMODULES_FILE, NO_PARSER_OFFSET, mode)`, which refuses a link with `INVALID_INDEX_ENTRY`; bytes by `ctx.fs.read`; `readEolSettings(ctx)`; `resolveConversion(ctx, provider, GITMODULES_FILE, settings, { eagerSectionValidation: true })`, provider from `buildCheckinAttributeProvider(ctx)`; `convertToGit(ctx, { path, bytes, conversion, route: 'write', settings, indexBlob })` with `indexBlob` left out when there is no previous entry (`exactOptionalPropertyTypes`); `writeObject`; `indexEntryFromStat`.
- Where these live: convert-blob.ts, index-entry-from-stat.ts, fs-probes.ts, index-path-rules.ts, read-gitattributes.ts under src/application/primitives/internal; resolve-conversion.ts, read-executable-bit-trust.ts, compare-working-tree-entry.ts under src/application/primitives; `indexModeFromStat` in src/domain/objects/file-mode.ts. The model to follow is `writeCleanedBlob` in src/application/commands/add.ts line 2269.
- `dropGitmodulesSections` keeps its early returns, `edited === undefined` included, then answers `stagedGitmodules(ctx, previous)`. `previous` is the stage-0 entry of .gitmodules in the index as read.
- `guardRemoval` is exported and used by src/application/commands/internal/submodule-removal.ts. Its signature does not change.
- All four symbols are internal.

Tests to extend:

- `agree('rm', [...])` in the describe `rm of a submodule agreement` (line 736) of the agreement suite. A row is `{ given, seed, args, call, exit, refusal? }`; `RM_A`, `inDir`, `updatedWith`, `own`, `A`, `committed`, `DONE`, `FATAL` stand above it. The suite runs git through the scrubbed environment of test/integration/submodule-gitfile-fixtures.ts (`runBoth`, `theirs`).
- `executableGitmodules` and `carriageReturnGitmodules` exist at line 1249, below the `rm` block. They are `const`, so move both above line 736 before use. `carriageReturnGitmodules` leaves the file edited and unstaged: the `rm` row needs `theirs(dir, 'add', '.gitmodules')` and a commit after it.
- For the new unit suite: `withSubmodule` and `workPath` in test/unit/application/commands/submodule-fixtures.ts, `withExecutableWorkFile(ctx, '.gitmodules')` in test/unit/support/executable-work-file.ts, `refusalOf` in test/unit/application/config-lock-fixtures.ts, `updateConfigEntries` to set `core.fileMode` and `core.autocrlf`.

### TDD steps

1. RED interop — Given an executable .gitmodules / When rm runs / Then both tools answer alike and leave the same state. Fails: tsgit records mode 100644, git 100755.
2. RED interop — Given .gitmodules with CRLF line ends under core.autocrlf = input / same Then. Fails: tsgit stages the raw bytes, so the blob ids differ. Seed with two submodules, `a` and `b`, so that a section is left.
3. RED interop — Given a link over the tracked .gitmodules / same Then, `refusal: { code: 'GITMODULES_NOT_STAGED' }`, `exit: FATAL`. Fails: tsgit goes on and refuses later with `INVALID_INDEX_ENTRY`, the directory gone.
4. RED unit, `assertGitmodulesStaged` — a table, one row per state: edited content refuses, a link over the file refuses, an intent-to-add entry refuses; same bytes rewritten, mode alone, absent from disk, not in the index each resolve. Fails: the module does not exist. GREEN: write it, call it from rm.ts.
5. RED unit, `stagedGitmodules` — Given an executable file and no previous entry, Then mode 100755; Given `core.fileMode = false` and a previous 100755 entry over a plain file, Then 100755; Given `core.fileMode = false` and no previous entry, Then 100644; Given CRLF bytes under `core.autocrlf = input`, Then the blob read back holds LF; Given no file, Then `{ code: 'FILE_NOT_FOUND', path: '.gitmodules' }`; Given a link, Then `INVALID_INDEX_ENTRY` with reason `'.gitmodules' must not be a symlink`; Given a previous entry with the skip-worktree flag, Then the flags of the answer are clear. Fails: no such export. GREEN: write it, use it in `dropGitmodulesSections`.
6. GUARD — the rm unit suite, whose link and lock cases (lines 3288 to 3465) pin the untracked link and the held lock.
7. REFACTOR — remove what rm.ts no longer uses (`assertNotLinked`, `encodeEscaped`, `writeObject`, `indexEntryFromStat` if unused).

### Gate

```bash
npx vitest run test/unit/application/commands/internal/gitmodules-file.test.ts test/unit/application/commands/rm.test.ts test/unit/application/commands/submodule.test.ts test/integration/submodule-agreement-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rm.ts src/application/commands/internal/gitmodules-file.ts test/unit/application/commands/internal/gitmodules-file.test.ts test/integration/submodule-agreement-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rm): stage .gitmodules with its mode and its converted bytes, as git does`

## Part 3 — named sources first, then the members that are on disk

### Context

Files: edit `src/application/commands/internal/mv-plan.ts`, `test/unit/application/commands/mv.test.ts`, `test/integration/mv-interop.test.ts`.

Rulings: R-1661, R-1664 (order), R-1665 (`MV_BAD_SOURCE` naming the member; the directory at a file entry throws under `skipErrors`), R-1671 (absent skip-worktree member), R-1673 (one listing per directory, `lstat` for a miss), R-1459, R-1565. Rows: G1, Z1, O.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is `mv`, the answer is `result`; errors asserted by data; no call-count spy; interop RED before unit RED.

Today, in mv-plan.ts: `buildPlan` calls `validateMove` per source, which goes all the way to its members before the next source. `validateMove` order: untracked, on disk, lossy members (`unmovableMembers`), into itself, conflicted member, `refuseDestination` (beyond a link, missing parent, target taken). Nothing looks at a member on disk.

New shape:

```
pass 1  each named source, in order
          absent from disk                        bad-source
          into itself                             into-self
          directory on disk, target on disk       destination-exists
          directory on disk at a merged file entry -> throw mvBadSource, under skipErrors too
          then by kind, as today
pass 2  each planned directory, its members in index order
          not addressable        as today: throws, under skipErrors left in place without a word
          absent                 bad-source, unless skip-worktree: then it moves in the index
          file entry, directory  throw mvBadSource naming the member, under skipErrors too
          unmerged               conflicted
          beyond a link          destination-beyond-symlink
```

- The first refusal met in that order is thrown. Under `skipErrors` it is collected.
- `skipped` keeps the order of the arguments: a named source's own skip, or the skips of its members, then the next source. mv.test.ts line 2436 pins it (`dir/a`, `dir/b`, then `ghost`). So collect per named source and join at the end; do not push in pass order.
- An unmerged member under `skipErrors` is now collected too, one row per path, `reason: 'conflicted'`; docs/use/commands/mv.md already says so. mv.test.ts line 3142 only looks at `moved`, so it stays green.
- A skipped member joins `retained`, which keeps the source directory alive (`abandonsSource` in mv.ts). It stays in the index while the directory moves on disk.
- Index order: `classifySource` answers merged entries, then unmerged ones. Sort the members by their raw path bytes (`pathBytesOf` in src/domain/git-index/index-path-key.ts), or merge the two lists. `classifySource` itself must keep its behaviour for `removeAbandonedSources`.
- Presence: `ctx.fs.readdir(dir)` once per distinct parent directory of the members, over `DirEntry { name, isFile, isDirectory, isSymbolicLink }`; then `lstatOrUndefined` for a name the listing lacks. A listing that refuses with `FILE_NOT_FOUND`, `NOT_A_DIRECTORY` or `PERMISSION_DENIED` counts as empty, so each member falls to its own `lstat`; any other fault is thrown. A type of `present as a directory`, `present`, `absent` is enough.
- Skip-worktree: `entry.flags.skipWorktree`.
- A directory source that is a plain file on disk keeps `MV_BAD_SOURCE` (mv.test.ts line 1172), and an untracked source keeps its codes. Only its place moves: `mv u u` with `u` untracked is now `MV_INTO_SELF`, as in git.
- A directory at a merged file entry throws. At an unmerged one git answers `source directory is empty` and -k skips it: keep it a refusal that is collected, `bad-source` for a named one as today, `conflicted` for a member.
- The named case of the throw: mv.test.ts line 1188 pins the throw, and has no `skipErrors` half.

Pinned with git 2.56.1: `mv -n d e` with `d/f` gone exits 128 `bad source, source=d/f, destination=e/f`; `mv -k d e` moves the rest and keeps `d/f` in the index; `mv -k d e` with a directory at the file `d/f`, and `mv -k a b` with a directory at the file `a`, exit 128 `Directory … is in index and no submodule?`; `mv a keep/x` with a directory at `a` and `keep/x` there exits 128 `destination already exists`; `mv d nosuch keep` with a conflicted `d/f` exits 128 `bad source, source=nosuch`.

Helpers: `seedAndStage`, `markSkipWorktree`, `expectError`, `exists`, `work`, `leaveUnmerged` (line 3047), `stagesOfIndex` in mv.test.ts. In the interop file: `makePeerPair`, `runGit`, `tryRunGitWithExit`, `lsStage` from test/integration/interop-helpers.ts (their environment is scrubbed), and the local `seed`, `snapshot`, `outcomeOf`, `fatalLine`, `diskEntries`. `lsStage` calls `ls-files --stage`. Put the new rows in the first describe, `mv porcelain interop`, in a table of rows.

### TDD steps

1. RED interop — rows G1, G1 with -n, G1 with -k, Z1 (member and named, with -k), O. Each compares exit code, index, disk and the named pair. Fails: tsgit returns on G1 and Z1, and names `d/f` on O.
2. RED — Given a directory holding a conflicted member and an absent source / When mv moves both into a directory / Then it throws MV_BAD_SOURCE naming the absent source. Fails: throws `MV_SOURCE_CONFLICTED` for `d/f`. GREEN: the two passes.
3. RED — Given a tracked member absent from disk / When mv renames its directory / Then it throws MV_BAD_SOURCE naming the member and its destination, and nothing moves. Same with `dryRun`. Under `skipErrors`: Then the rest moves, the member stays in the index and is skipped as bad-source. Fails: mv returns and the index names a file that does not exist. GREEN: the listing.
4. RED — Given a member the listing spells in another way / When mv renames its directory / Then it moves. A context whose `readdir` leaves the name out while `lstat` finds it. Fails right after step 3's minimal listing. GREEN: `lstat` for a miss.
5. RED — Given an absent skip-worktree member / When mv renames its directory / Then the entry moves in the index and nothing is skipped. Fails after step 3: bad source. GREEN: the exemption.
6. RED — Given a directory standing at a tracked file / When mv renames its parent with skipErrors / Then it throws MV_BAD_SOURCE naming the member. And the named half: Given the same at a named source / When mv with skipErrors / Then it throws. Fails: the first returns, the second skips. GREEN: throw, never collect.
7. GUARD — line 2436 (order of `skipped`), 1172, 1188, the lossy members (1449 to 1512), the link rows (2290 to 2640). They pass because their rules are kept, only their pass changes.
8. REFACTOR — one function per rule of pass 2, a list of rules read in order.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts test/integration/pathspec-length-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/mv-plan.ts test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv)!: refuse a member that is absent from disk, named sources checked first`

## Part 4 — the target: a final slash, several sources, a path absent from disk

### Context

Files: edit `src/application/commands/internal/mv-plan.ts`, `test/unit/application/commands/mv.test.ts`, `test/integration/mv-interop.test.ts`, `test/parity/scenarios/mv.scenario.ts`.

Rulings: R-1661, R-1663 (target tracked and absent from disk is free, merged or not), R-1664. Rows: K1 (a file source), F5 (a directory, a link to one), Y10, X1.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is `mv`, the answer is `result`; errors asserted by data; interop RED before unit RED.

Today, in mv-plan.ts:

- `resolveDestinationMode(ctx, firstSource, destination, destNoSlash)` throws `mvDestinationDirectoryMissing(firstSource, destination)` at once for an absent destination with a final slash.
- `planUnderLock` throws `mvDestinationNotDirectory(firstSource, mode.target)` after it, when several sources meet a rename.
- `destinationFree(ctx, { byPath, unmerged }, source, target, kind, policy)` asks the index and the disk.

New rules:

```
destination exists as a directory      into it
several sources                        MV_DESTINATION_NOT_DIRECTORY, destination as the caller wrote it
absent, final slash, one source:
   stat(source) is a directory         rename to the path without the slash (links followed)
   else                                rename, and the file check refuses MV_DESTINATION_DIRECTORY_MISSING naming 'fresh/'
```

- The slash refusal of a file comes after bad source, not tracked, conflicted, and before target taken and beyond a link: `mv f pointer/` and `mv f dang/` (links to a file and to nothing) keep `MV_DESTINATION_DIRECTORY_MISSING` with the slash (mv.test.ts line 2607, interop row Y12).
- A directory source over a file, `mv d a/`, is `MV_DESTINATION_EXISTS` with destination `a` (git 2.56.1: `destination already exists, source=d, destination=a`).
- A plain missing parent, `mv a inner/absent/x` beyond a link, stays `MV_DESTINATION_BEYOND_SYMLINK`: the link comes before the plain missing parent, as today and as in git.
- Under `skipErrors` the slash refusal still throws here. Part 6 makes it a skip.
- Target taken: drop `byPath` and `unmerged` from the test. Taken means present on disk. `applyToIndex` in mv.ts already drops merged entries at and beneath a new path, and `rewriteStageZero` drops the stages of a path that gains a stage-0 entry.
- What git keeps, and tsgit keeps today: unmerged entries strictly beneath the target (`mv a T` with `T/u` at stage 2 leaves `0:T 2:T/u`). Do not touch it.

Tests that change verdict:

- line 806, trailing slash on an absent directory: keeps its file half; add the directory half beside it.
- line 3164, unmerged destination absent from the work tree: flips. New title: Then it moves without force and c is at stage 0. `stagesOfIndex` is `['c@0']`. Ruling R-1663, pinned again with git: `rm c; git mv keep c`, `c` unmerged, exits 0.

Parity: the `mv` scenario runs on the three drivers. Add `dir2/one.txt` to its files, `const slash = await repo.mv(['dir2'], 'fresh/')`, a `slashMoved` field, and the new `commitId`. Run it on node, read the id, set it, then the memory driver must answer the same. The tree is the proof: check it once against `git mv` in the interop row.

### TDD steps

1. RED interop — rows F5 (`mv keep fresh/`), Y10 (`mv nosuch fresh/`), X1 (`mv a d fresh/`), K1 (target merged, target unmerged). F5 with a tracked link to a directory as source too. Fails: `MV_DESTINATION_DIRECTORY_MISSING` on the first three, `MV_DESTINATION_EXISTS` on K1.
2. RED — Given a directory and an absent destination with a final slash / When mv / Then the directory is renamed to it. GREEN: the mode.
3. RED — Given an absent source and an absent destination with a final slash / When mv / Then it throws MV_BAD_SOURCE, destination `fresh/`. Fails after step 2 if the slash is judged first. GREEN: the slash check in the file rules.
4. RED — Given two sources and an absent destination with a final slash / When mv / Then it throws MV_DESTINATION_NOT_DIRECTORY naming `fresh/`. GREEN: several sources first.
5. RED — the flipped 3164, and Given a merged tracked destination absent from the work tree / When mv renames a file onto it / Then it moves without force. GREEN: `destinationFree` looks at the disk alone.
6. GUARD — Given entries at stage 2 beneath the target / When mv renames a file onto it / Then they stay. Passes today by `rewriteStageZero`.
7. RED parity — the new `slashMoved` and `commitId`. Written before step 2's code, it fails with `MV_DESTINATION_DIRECTORY_MISSING`.
8. REFACTOR — `DestinationCheck` and `destinationFree` lose the index.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts test/parity/node.test.ts test/parity/memory.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/mv-plan.ts test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts test/parity/scenarios/mv.scenario.ts && npm run check:spelling
```

### Commit

`fix(mv): take a directory to a new name with a final slash, and a target gone from disk`

## Part 5 — a directory whose parent is missing, and a target that is not empty

### Context

Files: edit `src/application/commands/mv.ts`, `src/application/commands/internal/mv-plan.ts`, `src/application/commands/internal/working-tree.ts`, `test/unit/application/commands/mv.test.ts`, `test/unit/application/commands/internal/working-tree.test.ts`, `test/integration/mv-interop.test.ts`.

Rulings: R-1661, R-1660 (a directory whose rename was refused is deleted under `skipErrors`), R-1662, R-1220, R-1223. Rows: F6 (a directory source, and its -n), the entry-by-entry half of J2.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; `afterEach(vi.restoreAllMocks)` where `vi.spyOn` is used; interop RED before unit RED.

Today:

- `refuseDestination` in mv-plan.ts throws `mvDestinationDirectoryMissing(source, target)` while planning, for a directory as for a file, under `skipErrors` and `dryRun` too. It keeps doing so for a file only.
- `renameOrThrow(ctx, item)` in mv.ts calls `renameInWorkingTree(ctx, item.source, item.target)`. `renameOrSkip` catches any `TsgitError`, removes a partial move, answers `'skipped'`. `renameSkipsOf` reports `'rename-failed'`.
- `moveTreeEntryByEntry(ctx, from: MoveEnd, to: MoveEnd)` in working-tree.ts (line 198) runs where the port has no `renameDirectory` (the browser). It makes the directories and moves the leaves into whatever stands at the target.

New rules:

- In `renameOrThrow`, for a kind other than `'file'`: the parent of the target must be a directory, links followed (`isDirectoryOnDisk` of mv-plan.ts, exported), else throw `mvDestinationDirectoryMissing(item.source, item.target)`. The check stays explicit because a port's `rename` makes missing parents. It sits inside the `try` of `renameOrSkip`, so `skipErrors` reads it as a refused rename: reason `'rename-failed'`, index moved, source deleted, as today for any refused directory.
- `moveTreeEntryByEntry`: when the target exists and lists at least one entry, throw `directoryNotEmpty(from.rel)` before the first `mkdir`. Same data as the node and memory rename: the interop row L pins code DIRECTORY_NOT_EMPTY, path y/D. An empty target directory is taken, as `rename(2)` does.

Pinned with git 2.56.1: mv -k d zz/y exits 0, index at zz/y, d deleted; mv -n d zz/y exits 0.

Helpers: `withoutDirectoryRename` in both unit suites; in mv.test.ts the describe `skipErrors and a partial entry-by-entry move` (line 1977), whose case at line 2087 (T/d and T/D one directory) must stay green: the second directory is now refused before its first leaf, with the same result.

### TDD steps

1. RED interop — rows F6 with -k and F6 with -n, for a directory source. Fails: tsgit throws `MV_DESTINATION_DIRECTORY_MISSING`.
2. RED — Given a directory and a destination whose parent is absent / When mv with dryRun / Then the moves are answered. Fails: throws while planning. And Given the same / When mv without options / Then it throws MV_DESTINATION_DIRECTORY_MISSING naming the pair and nothing moves (GUARD today, RED once the planning check is gone). GREEN: the check at the rename.
3. RED — Given the same / When mv with skipErrors / Then the index moves, the directory is deleted and it is skipped as rename-failed. Fails: throws. GREEN: by the same check inside the `try`.
4. RED, working-tree suite — Given an adapter without renameDirectory and a target directory that holds a file / When renameInWorkingTree moves a directory onto it / Then it throws DIRECTORY_NOT_EMPTY naming the source and moves nothing. Fails: the two trees are merged. And Given an empty target directory / Then the move lands (GUARD). GREEN: the listing before the first `mkdir`.
5. GUARD — mv.test.ts lines 824 (a file, plain), 2087, 2525.
6. REFACTOR — if both callers read well, name the check `assertParentDirectory`.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/mv-interop.test.ts test/integration/pathspec-length-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/mv-plan.ts src/application/commands/internal/working-tree.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/mv-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv): meet the missing parent of a directory when it is renamed, as git does`

## Part 6 — two sources for one target, and two new skip reasons

### Context

Files: edit `src/application/commands/mv.ts`, `src/application/commands/internal/mv-plan.ts`, `test/unit/application/commands/mv.test.ts`, `test/integration/mv-interop.test.ts`, `docs/use/commands/mv.md`, `reports/api.json`.

Rulings: R-1661, R-1662 (the second rename refuses, the first stays moved), R-1667 (the two reasons), R-1669. Rows: J1, J2, U2, L1.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is `mv`, the answer is `result`; errors asserted by data; interop RED before unit RED.

Today `assertNoTargetCollision(planned)` in mv-plan.ts runs after the plan is built, over files and directories, and throws under `skipErrors` too. `mv-plan.ts` also throws for a missing parent of a file (plain, and with a final slash).

New rules:

- Only files collide while planning. One set of targets per call, in order: a named file adds its target in pass 1, a member adds its own in pass 2. A file whose target is in the set is refused, `force` or not.
- Place of the check for a named file: after target taken, before the final slash and a missing parent. For a member: after conflicted, before beyond a link.
- A named directory is not in the set. The second rename to one target is refused by the port with `DIRECTORY_NOT_EMPTY`, after the first has moved; nothing is undone and the index is not written.
- A skipped member joins `retained`, so its directory is not deleted.
- Under `skipErrors` the missing parent of a file, plain or with a final slash, is collected.

Public surface, decided now: `MvSkipReason` is public. It gains two members:

```ts
  | 'destination-directory-missing'
  | 'multiple-sources-same-target'
```

What enumerates the union (searched over src, test, docs, tooling, reports):

- the union itself in mv.ts, with the comment above it, and `PlanSkipReason` (derived)
- the switch `refusal(reason, source, target)` in mv-plan.ts: no default, so the compiler asks for the two cases, `mvDestinationDirectoryMissing` and `mvMultipleSourcesSameTarget`
- docs/use/commands/mv.md: the type block, and the paragraph under Throws that says which refusals are collected
- reports/api.json: run `npm run docs:json` and commit it. The renumbered ids make a large diff. `npm run validate` does not notice a stale one, the pre-push hook does. `npm run check:doc-typedoc` is a plain `git diff --exit-code` on that file: it fails until the file is committed, so run it after the commit
- src/application/commands/index.ts re-exports the type by name: no edit
- `skippedAtPlanning` in test/integration/interop-helpers.ts tests for `'rename-failed'` alone: no edit

`refusal` for the slash case names the destination with its slash: carry the target in the verdict, as `Verdict.target` already allows.

Pinned with git 2.56.1: `mv z x/z keep`, both holding `a`: exit 128 `multiple sources for the same target, source=x/z/a, destination=keep/z/a`, nothing moved. With -k: index `keep/z/a` and `x/z/a`, disk the same. `mv d d keep`: the same refusal naming `d/f`. `mv -f a x/a keep` refuses too. `mv -k a zz/y` and `mv -k a fresh/` exit 0, nothing moved. J2: `mv z x/z keep` without a common name exits 128 after the first rename; with -k both move in the index and `x/z` is deleted.

Line 842 (two sources for one target) keeps its throw and gains its `skipErrors` half.

### TDD steps

1. RED interop — rows J1, J2 and J2 with -k, U2 and U2 with -k, L1 (plain and slash). Fails: tsgit throws on J1, L1 and the -k rows; J2 moves nothing; U2 names `x/z`.
2. RED — Given two files mapping to one target / When mv with skipErrors / Then the first moves and the second is skipped as multiple-sources-same-target. Fails: throws. GREEN: the set, the reason, the case in `refusal`.
3. RED — Given two directories without a common name for one target / When mv / Then the first is renamed, it throws DIRECTORY_NOT_EMPTY naming the second, and the index is unchanged. Fails: throws `MV_MULTIPLE_SOURCES_SAME_TARGET`, nothing moved. GREEN: directories leave the set.
4. RED — Given two directories with a common name / When mv / Then it throws MV_MULTIPLE_SOURCES_SAME_TARGET naming the member of the second, and nothing moves. Under skipErrors: Then the member is skipped, stays in the index, and its directory is kept. GREEN: the members use the set.
5. RED — Given a file whose destination parent is absent / When mv with skipErrors / Then it is skipped as destination-directory-missing. GREEN: collected.
6. RED — Given a file and an absent destination with a final slash / When mv with skipErrors / Then it is skipped as destination-directory-missing. GREEN.
7. GUARD — line 842 without `skipErrors`; the interop row Y20 (beyond a link comes first, source by source) and row L.
8. REFACTOR — delete `assertNoTargetCollision`. Edit the type block and the Throws paragraph of the doc page, then `npm run docs:json`.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/mv-plan.ts test/unit/application/commands/mv.test.ts test/integration/mv-interop.test.ts && npm run check:spelling && npm run docs:json
```

### Commit

`fix(mv)!: skip a shared target and a missing parent under skipErrors, each with its reason`

## Part 7 — a submodule is a source

### Context

Files: create `src/application/commands/internal/submodule-move.ts`, `test/unit/application/commands/internal/submodule-move.test.ts`, `test/integration/mv-submodule-interop.test.ts`; edit `src/application/commands/internal/mv-plan.ts`, `src/application/commands/mv.ts`, `test/unit/application/commands/mv.test.ts`.

Rulings: R-1657, R-1675, R-1676 (interop rows in a file of their own), R-1226. Rows: E2, F0, B2, B2d, G3, F3, F4, and the `-n` halves of W5 and F6 (`mv -n sub zz/y`).

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; interop RED before unit RED.

After this part a submodule is renamed and its index entry moves; nothing else follows it yet. Parts 9 to 12 add that. So accept a move by unit tests with `dryRun: true`, and keep the interop rows to refusals and `-n`.

Today `sourceExistsOnDisk(ctx, source, 'file')` answers false for a gitlink with a directory, hence `MV_BAD_SOURCE`.

New:

```ts
// submodule-move.ts
/** The repository a populated gitlink is connected to; none for an empty directory or a `.git` directory. */
export const connectedRepository = (ctx: Context, path: FilePath): Promise<RepositoryCheckout | undefined>;
export interface GitlinkMove {
  readonly from: FilePath;
  readonly to: FilePath;
  readonly repository: RepositoryCheckout | undefined;
}
```

- `connectedRepository` is `readableCheckout(ctx, path)` (submodule-absorb.ts line 130) kept when `via === 'gitfile'`. `readableCheckout` throws `GITFILE_NOT_A_REPOSITORY`, `NOT_A_REPOSITORY` or `GITFILE_TOO_LARGE`. `RepositoryCheckout` is exported by submodule-state.ts line 77: `{ kind: 'repository', via, head, context }`.
- A `.git` link to a pointer file answers `via: 'gitfile'`; a link to the module directory answers `via: 'directory'`, so nothing.
- `PlanItem.kind` and the verdict gain `'submodule'`: a merged entry of mode `FILE_MODE.GITLINK` with a directory on disk. A gitlink with a file or a link on disk stays `'file'`.
- `PlanItem` gains `gitlinks: ReadonlyArray<GitlinkMove>`, in index order: one for a submodule; each gitlink member with a directory on disk for a directory; none for a file. An absent skip-worktree gitlink is not in it.
- Pass 1 for a submodule: absent, into itself, target on disk, then it is planned. No collision, no beyond a link, no missing parent while planning, no case-variant escape, and `force` changes nothing. The missing parent is met at the rename (part 5 covers every kind but `'file'`).
- Pass 2 for a gitlink member with a directory: no collision, no beyond a link.
- In mv.ts, `movesIndex` and `removeAbandonedSources` test for `'directory'`: a refused submodule moves nothing in the index and is not deleted. Check that they read right with the third kind, and that `MV_DESTINATION_BEYOND_SYMLINK` under `skipErrors` for a directory (F7d) skips the files alone.
- All symbols are internal.

Tests:

- Unit fixtures: `withSubmodule(path, name)` and `workPath` in test/unit/application/commands/submodule-fixtures.ts give a committed superproject on memory whose gitlink is populated behind a `.git` file; it has no .gitmodules. `recordGitlink`, `embedRepository(ctx, path, moduleDir)`.
- Interop: `runBoth(seed, gitArgs, call)` of test/integration/submodule-gitfile-fixtures.ts seeds a site, copies it, runs git (scrubbed environment) in one and tsgit in the other, and answers `{ git: { dir, exitCodes, state }, ours: { dir, attempts, state } }`. `state` holds the index, `status`, the work tree with every `.git` file, both configs. Copy the shape of `agree` in test/integration/submodule-agreement-interop.test.ts line 156, add `moved` and `skipped` where a row returns. Header with `@proves` as in the mv interop file, `surface: mv`, `interopSurface: mv`. `describe.skipIf(!GIT_AVAILABLE || !POSIX)`, `afterAll(removeSites)`, `ROW_TIMEOUT = 60_000`. Seeds: `updated(dir, subs)` clones and absorbs; `registered(dir, subs)` leaves an empty directory; `based(dir)` commits `k`. Write a local seed that adds `a`, `d/f`, `keep/x`, `keep/deep/y` and the submodules `sub`, `d/s1`, `d/s2`, and `nm` named `other`, as the design's fixture.

### TDD steps

1. RED interop — `mv -n sub sub2`, `mv -n sub zz/y`, `mv -n p lk/p` (W5, `p` holds only a submodule, `lk` a link to a directory): exit 0, state unchanged, result returned. E2 (`mv sub a`, with -f, with -k, `mv sub keep` with `keep/sub` there) and F0. Fails: `MV_BAD_SOURCE`, and on W5 `MV_DESTINATION_BEYOND_SYMLINK`.
2. RED, `connectedRepository` — a table: a `.git` file that leads to a repository answers it; no `.git`, an empty directory, a `.git` directory, a link to the module directory answer nothing; a link to a pointer file answers it; a `.git` file that names nothing throws `{ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' }`. Fails: no module. GREEN.
3. RED — Given a submodule named alone / When mv with dryRun / Then its move is answered. Fails: `MV_BAD_SOURCE`. GREEN: the kind.
4. RED — Given a submodule and a target present on disk / When mv with force / Then it throws MV_DESTINATION_EXISTS; Given a submodule and its case variant under core.ignorecase / Then the same. Written against step 3's first cut, which treats it as a file: `force` overwrites. GREEN: the rule of a directory.
5. RED — Given a directory holding only a submodule and a target beyond a link / When mv with dryRun / Then its move is answered; Given the same with a file beside it under skipErrors / Then the file alone is skipped. GREEN: the exemption in pass 2.
6. GUARD — B2 and B2d (part 3 refuses the absent one: `MV_BAD_SOURCE` naming `d/s1`, -k keeps it in the index), G3 (a file and a link at the gitlink move as a file), F3 (`PATHSPEC_OUTSIDE_REPO`), F4 (`mv sub/f x` is `MV_SOURCE_NOT_TRACKED`).
7. REFACTOR — the three kinds in one table of checks per kind.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/mv-plan.ts src/application/commands/internal/submodule-move.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv)!: take a submodule as a source`

## Part 8 — the refusals of a submodule

### Context

Files: edit `src/application/commands/internal/mv-plan.ts`, `src/application/commands/mv.ts`, `test/unit/application/commands/mv.test.ts`, `test/integration/mv-submodule-interop.test.ts`.

Rulings: R-1664 (place of the staging check), R-1666 (unmerged gitlink), R-1668, R-1669. Rows: M1, G4, D1, T2, T3, E4, H3, and O for a gitlink member.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is `mv`, the answer is `result`; errors asserted by data; no call-count spy, a file system that throws instead; interop RED before unit RED.

New, in the checks of a gitlink with a directory on disk, named or member, in this order: unmerged, `assertGitmodulesStaged`, `connectedRepository`.

- Unmerged: `'conflicted'`, naming the gitlink; `skipErrors` skips a named one and leaves a member in the index while the rest moves. `classifySource` answers `kind: 'file'` for an unmerged entry too, so a named one must be told apart by its mode: any stage of mode `FILE_MODE.GITLINK`.
- `assertGitmodulesStaged(ctx, { entries, indexMtime })` of gitmodules-file.ts (part 2) throws `{ code: 'GITMODULES_NOT_STAGED' }`. It runs once per call, for the first gitlink that reaches it: `lazily` in src/application/primitives/internal/lazily.ts. It is never collected.
- `connectedRepository` (part 7) is never collected either.
- `MoveIndex` needs the entries as read and the index mtime. `IndexAsRead` in mv.ts already has `read` and `indexMtime`: pass what is missing to `planUnderLock`, do not read the index twice.
- Order for one source: bad source, into itself, target on disk, then these. A missing parent comes later, at the rename. A named source is checked before any member.
- A call without a gitlink reads no .gitmodules, and no `.git` file: requirement 5.

Pinned with git 2.56.1, .gitmodules edited: `mv sub zz/y`, `mv -k d nosuch keep` and `mv -k k sub keep` exit 128 `Please stage your changes`; `mv sub k` exits 128 `destination already exists`; `mv k zz/y`, no submodule, exits 128 for the parent.

Helpers: `leaveUnmerged` and `stagesOfIndex` in mv.test.ts; `withSubmodule` and `workPath` in submodule-fixtures.ts; `withStagedGitmodules` stands in rm.test.ts line 1957 as a model: write .gitmodules, then `add(ctx, ['.gitmodules'])`.

### TDD steps

1. RED interop — D1 (named, member, -k, -f, -n), T2, T3, E4 (each neighbour), G4 (`gitdir: nowhere` and a malformed file; named, member, -k), M1 (named, -k, in a directory, in a directory with -k), H3 (`.git/index.lock` held, GUARD). The state of both sides is compared, so nothing may have moved. Fails: tsgit renames the submodule.
2. RED — Given an unmerged gitlink with its directory on disk / When mv names it / Then it throws MV_SOURCE_CONFLICTED naming the pair; with skipErrors Then it is skipped as conflicted. And as a member. GREEN.
3. RED — Given .gitmodules edited after it was staged / When mv names the submodule / Then it throws GITMODULES_NOT_STAGED and nothing moves; the same under skipErrors, force and dryRun, one test each; the same for a member. GREEN.
4. RED — Given the same and a target that exists / Then MV_DESTINATION_EXISTS comes first; Given the same and a missing parent / Then GITMODULES_NOT_STAGED comes first; Given the same and an absent second source / Then with skipErrors it still throws GITMODULES_NOT_STAGED. The ones that pass after step 3 are GUARDs: say so.
5. RED — Given a .git file that names nothing / When mv names the submodule with skipErrors / Then it throws GITFILE_NOT_A_REPOSITORY `{ path: 'sub/.git' }`. Same for a member. GREEN: the repository kept in `gitlinks`.
6. GUARD — Given an edited .gitmodules and a file system that throws when it is read / When mv renames a file, and a directory without a submodule / Then both move. Passes because only a gitlink asks.
7. REFACTOR — one function `gitlinkRefusal` used by both passes.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/integration/mv-submodule-interop.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/mv-plan.ts test/unit/application/commands/mv.test.ts test/integration/mv-submodule-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv)!: refuse a submodule whose .gitmodules is not staged or whose .git leads nowhere`

## Part 9 — `.gitmodules` follows a submodule

### Context

Files: edit `src/application/commands/internal/submodule-move.ts`, `src/application/commands/mv.ts`, `test/unit/application/commands/internal/submodule-move.test.ts`, `test/unit/application/commands/mv.test.ts`, `test/integration/mv-submodule-interop.test.ts`.

Rulings: R-1657, R-1658 (nothing is undone), R-1659 (warn and go on), R-1668, R-1670, R-1642, R-1646. Rows: B1, B3, B4, C1, D1t, D2, D3, P1, P2, P3, P5, Q1, Q2, R3, R5, R7, H1, and the shapes of the edit.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; no call-count spy; interop RED before unit RED.

This part covers a submodule named alone whose `.git` is no pointer file, or which is not checked out: git writes nothing but .gitmodules there. In the unit tests keep the depth of the path (`sub` to `sub2`): the refresh reads the commit of a populated gitlink through its `.git` file, which still holds the old text here and leads nowhere at another depth. The pointers come in part 10, the members of a directory in part 11.

New in submodule-move.ts:

```ts
export interface SubmoduleMover {
  readonly follow: (move: GitlinkMove) => Promise<void>;
  /** Whether `.gitmodules` was edited and has to be staged. */
  readonly editedGitmodules: () => boolean;
}
export const createSubmoduleMover = (ctx: Context, source: GitmodulesSource): SubmoduleMover;
```

`GitmodulesSource` is `{ workDir, entries }` of submodule-state.ts, `entries` as read before the move.

What `follow` does, in git's order:

1. no working .gitmodules: return, no word (`lstatIfPresent`)
2. `isGitmodulesUnmerged(entries)`: throw `gitmodulesUnmerged()`
3. the rows, read once per call (`lazily`) from the working file: `readGitmodulesRows(ctx, source)`, then `validateRows(rows)` of submodule-rows.ts, which throws `INVALID_OPTION` or `CONFIG_MISSING_VALUE`; a malformed line throws `CONFIG_PARSE_ERROR` from the parser
4. `gitmodulesRowAt(rows, move.from)` answers none: `ctx.logger?.warn?.('.gitmodules has no section for the path of a moved submodule', { path: move.from })`, return
5. else, inside `warnPastConfigFault(ctx, GITMODULES_EDIT_SKIPPED, …)` of src/application/primitives/internal/config-fault.ts: `updateConfigFileEntries(ctx, file, [{ section: 'submodule', subsection: row.name, key: 'path', value: move.to }])` of src/application/primitives/update-config.ts line 185. `warnPastConfigFault` answers `undefined` on a passed fault and rethrows an abort and `CONFIG_BAD_NUMERIC_VALUE`; make the inner function answer `true` so that success is told apart.

Do not write a second edit: `updateConfigFileEntries` holds the lock, follows a link, and refuses a key held twice with `CONFIG_MULTIPLE_VALUES`, which becomes the warning.

In mv.ts:

- `renameEach` becomes: rename the item, then, for an item of kind `'submodule'` that was renamed, `follow` its one gitlink before the next source. `follow` is outside the `try` of `renameOrSkip`: its refusal is never collected.
- After `removeAbandonedSources`: when `mover.editedGitmodules()`, `stagedGitmodules(ctx, previous)` (part 2), and `byPath.set(keyOfPath(GITMODULES_FILE), entry)`. `previous` is the merged entry as read. Its path is not added to `upToDate`.
- `lock.commit` runs when an entry moved. An edit implies a move.
- A refusal at any step leaves the index unwritten: the `finally` of `mv` releases the lock.

P5: `mv .gitmodules sub keep` moves the file first, so step 1 returns; `mv sub .gitmodules keep` edits it, moves it, then the staging refuses `{ code: 'FILE_NOT_FOUND', path: '.gitmodules' }`.

P3 with `core.safecrlf=true`: `convertToGit` throws `EOL_ROUND_TRIP_UNSAFE` after the moves. The design's list of errors leaves it out, and `INVALID_INDEX_ENTRY` and `FILE_NOT_FOUND` as well. All three exist.

Interop seeds: `registered` for B1. For C1, R3, R5 replace `.git` after `updated`; C1 can use `embedded`. Locked rows set `core.configLockTimeout=0` in the superproject. After each row git completes, run `git submodule status --recursive` on both sides and compare.

### TDD steps

1. RED interop — B1, C1, R3, R5, D1t (touched; mode alone; mode alone with `core.fileMode=false`), D2, D3 (untracked, ignored), B3, B4, Q1, Q2 (skip-worktree, assume-unchanged), P1 (bad mode, key without a value, malformed line, each in another section, and -n), P2, P3 (both), P5 (both orders), H1, R7, `path` held twice, a name `../x`, two sections for one path. Then the shapes of the edit, as one table over the new path: a space, `#`, `;`, a quote, a backslash, a tab, a leading and a trailing space; and over the file: a comment on the line, header and key on one line, `PATH`, no final newline, a continued value. Fails: .gitmodules keeps the old path.
2. RED, `createSubmoduleMover` — Given a row for the path / When it follows the move / Then the path of the row is the new one and the file counts as edited. Fails: no export. GREEN.
3. RED — Given no working file / Then nothing is written nor logged and it does not count as edited. Given .gitmodules unmerged / Then it throws GITMODULES_UNMERGED. Given a bad update mode in another row / Then it throws INVALID_OPTION with its option. One test each, one guard each. GREEN.
4. RED — Given no row for the path / Then one warning names it and it does not count as edited. Given the lock of .gitmodules held / Then one warning, the text as it was, not edited. Given `core.configLockTimeout = abc` and the lock held / Then it throws CONFIG_BAD_NUMERIC_VALUE. GREEN.
5. RED, mv suite — Given a submodule named alone with its .gitmodules row staged / When mv / Then the new text is staged and the index holds the new path. Under an edit that was refused: Then .gitmodules keeps its entry. Given a refusal of the follow under skipErrors / Then it throws, the directory is renamed and the index is unchanged. GREEN: the wiring.
6. GUARD — a mover that follows two moves reads the file of rows once: Given .gitmodules emptied by the test between two calls of `follow` for two rows / Then the second path still counts as known. It fails only if the rows are read again.
7. REFACTOR — `executePlan` under 20 lines: split the staging out.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/submodule-move.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv): rewrite and stage the path of a moved submodule in .gitmodules`

## Part 10 — the `.git` file and `core.worktree` follow a submodule

### Context

Files: edit `src/application/commands/internal/submodule-absorb.ts`, `src/application/commands/internal/submodule-move.ts`, `test/unit/application/commands/internal/submodule-absorb.test.ts`, `test/unit/application/commands/internal/submodule-move.test.ts`, `test/integration/mv-submodule-interop.test.ts`.

Rulings: R-1657, R-1658, R-1621 (a repository outside is written), R-1635, R-1642, R-1672 (reach). Rows: A1, A2, A2b, A3, F1, F2, F7, G2, K1 and F5 for a submodule, B4 with a populated one, R1, R2, R3b, R4, H8, R8, H2, H4, H5.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; interop RED before unit RED.

Current signature, submodule-absorb.ts line 277:

```ts
interface ConnectOptions {
  readonly writePointer?: PointerWriter;            // (ctx, path, pointer) => Promise<void>, private type
  readonly configFault?: 'refuse' | 'warn';         // default 'refuse'
}
export const connectWorkTreeAndGitDir = async (
  ctx: Context, path: FilePath, moduleDir: string, options: ConnectOptions = {},
): Promise<Context>;
```

It writes `gitdir: <relative>` with `writePointer`, derives the child by `deriveGitlinkContext(ctx, moduleDir, path)`, then writes `core.worktree` with `updateConfigOperations(child, …, ctx)`, so the lock timeout is the one of the superproject. Other callers: submodule-clone.ts line 86, submodule-update.ts line 148, two in the same file. They keep their behaviour.

Changes:

- `ConnectOptions` gains `readonly fs?: FileSystem`, given to `deriveGitlinkContext(ctx, moduleDir, path, { fs })` (its fourth argument, `GitlinkReach`, exists). Leave the key out when there is none: `exactOptionalPropertyTypes`.
- `follow`, after step a): when `move.repository` is there, `const reached = await move.repository.context()`, then `connectWorkTreeAndGitDir(ctx, move.to, reached.layout.gitDir, { fs: reached.fs, … })`. `gitDir` was resolved from the `.git` file while planning, at the old path, and is absolute: do not derive it from the name.
- A `.git` that is a link to a pointer file (R3b): git writes through the link and the link stays (run against 2.56.1: `new/.git -> ptr`, `ptr` holds `gitdir: ../.git/modules/sub`). `ctx.fs.write` refuses a link at the leaf with `PERMISSION_DENIED` (contract in src/ports/file-system.ts). So pass a `writePointer` that resolves the link with `realPathOf(ctx, dotGit)` (src/application/primitives/internal/real-path.ts) and writes there with `writeEscapedText(ctx, real, pointer)`. It writes through `ctx.fs`, so a target outside the superproject refuses `PERMISSION_DENIED`. Export that writer, or the type, from submodule-absorb.ts. `pointerWriter` there (line 236) is the existing sibling for a repository that moved: do not reuse its reach.
- Both pointers use real paths (`realOrAsGiven`), so F7 needs nothing more.
- A refusal of either write is thrown, under `skipErrors` too.

Interop rows compare every `.git` file and each module's config through `state`; for R1 add `outsideState` of the fixtures, as test/integration/submodule-gitfile-interop.test.ts line 339 does. Rows with a read-only file (H5) or an unreadable config restore the mode before the clean-up and skip when `process.getuid?.() === 0`. H4: a read-only parent of the target; the rename is refused, -k skips `sub` with `'rename-failed'` and keeps it in the index (GUARD).

### TDD steps

1. RED interop — A1, A2, A2b, A3 (two calls), F1 (both spellings), F2, F7 (with and without -k), G2 (with and without -k), `mv sub sub2/`, `mv sub a` with `a` gone, B4, R1, R2, R3b, R4, H8, R8, H2 (locked; unreadable; `core.worktree` held twice; with -k), H5, H4. Fails: `.git` keeps the old text, or `status` differs.
2. RED, absorb suite — Given a file system for the repository / When it is connected / Then core.worktree is written through it. A context whose own `fs` refuses the module directory, and an option `fs` that reaches it. Fails: `PERMISSION_DENIED`. GREEN: the option.
3. RED, mover — Given a populated submodule moved one level deeper / When it follows / Then its .git file and core.worktree name the new place. GREEN.
4. RED — Given a .git that is a link to a pointer file / Then the pointer is written in the file and the link stays. Fails: `PERMISSION_DENIED`. GREEN: the writer.
5. RED — Given a locked module config / Then it throws RESOURCE_LOCKED with `resource: 'config'` and the lock's path, .gitmodules edited, the .git file written, the config as it was. If it passes at once, it is a GUARD of the order a, b, c.
6. GUARD — Given a submodule whose .git is a directory / Then neither pointer is written.
7. REFACTOR — `follow` reads as three named steps.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/unit/application/commands/internal/submodule-absorb.test.ts test/integration/mv-submodule-interop.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/submodule-absorb.ts src/application/commands/internal/submodule-move.ts test/unit/application/commands/internal/submodule-absorb.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts && npm run check:spelling
```

### Commit

`fix(mv): point the .git file and core.worktree of a moved submodule at its new place`

## Part 11 — the submodules inside a moved directory

### Context

Files: edit `src/application/commands/mv.ts`, `src/application/commands/internal/submodule-move.ts`, `test/unit/application/commands/mv.test.ts`, `test/unit/application/commands/internal/submodule-move.test.ts`, `test/integration/mv-submodule-interop.test.ts`, `test/integration/submodule-gitfile-fixtures.ts`.

Rulings: R-1657, R-1658, R-1660 (F6d deletes the directory as git does), R-1220. Rows: A4, E3, F7d, W5, I1, I2, H4d, F6d, F6 for a submodule, L.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; interop RED before unit RED.

Order of the writes in `executePlan`:

```
1  each named source, in order:  rename; follow it when it is a submodule and was renamed
2  each directory, in order, each of its gitlinks in index order:  follow
     also when its rename was refused under skipErrors
3  index entries, refresh, abandoned sources removed
4  .gitmodules staged when it was edited
5  index committed
```

- Step 2 starts once every rename of step 1 is done: `mv d nm keep` with the config of `d/s1` locked leaves `nm` whole, `d/s1` stopped at its config, `d/s2` not reached (I1). `mv nm sub d keep` with the config of `sub` locked leaves `nm` whole, `sub` renamed, `d` not touched (I2).
- Step 2 comes before the refresh: `compareAndRefresh` reads the commit checked out at the new path of a gitlink through its `.git` file, and throws when that file leads nowhere.
- After a refused rename the new directory does not exist. `follow` makes it, before the `.git` file and only when `repository` is there: `ctx.fs.mkdir(join(workDir, move.to))` when `lstatIfPresent` finds nothing. `realOrAsGiven` needs the directory to exist to resolve links, so the `mkdir` comes first.
- H4d, `mv -k d keep/d` with `keep` read-only: the `mkdir` is refused with `PERMISSION_DENIED`, thrown under `skipErrors`; `d` is whole, .gitmodules is edited. Today tsgit deletes `d`.
- F6d, `mv -k d zz/y` without `zz`: exit 0, index moved, `d` deleted, `zz/y/s1/.git` and `zz/y/s2/.git` alone in new directories.
- F6, `mv -k sub zz/y`: skipped as `'rename-failed'`, nothing followed, nothing deleted.
- F7d, `mv -k d lk/d`: the directory is renamed, the submodules move in the index and are followed, `d/f` is skipped. `abandonsSource` and `movesIndex` read `entries`, which hold the gitlinks here.

Fixture for L: the superproject is a linked worktree. `runBoth` runs in `<site>/work`. Add an option `at` (a directory of the site, `work` by default) so that both tools run in `<site>/wt`, made by the seed with `theirs(dir, 'worktree', 'add', '-q', '../wt')` and a submodule update inside. The worktree's `.git` holds absolute paths, so `twinOf` seeds the second site again by itself. `moduleState(dir)` reads `<dir>/.git/modules` and `<dir>/.git/config`: give it the git directory as a second argument, `<site>/work/.git/worktrees/wt` for L. Existing callers do not change.

### TDD steps

1. RED interop — A4 (`mv d e`, `mv d keep/deep`), E3, W5, F7d, I1, I2, H4d, F6d, F6 with -k, L (a submodule alone and a directory). Fails: the pointers of members keep the old path; F6d leaves no `zz`; H4d deletes `d`.
2. RED — Given a directory holding two submodules / When mv renames it / Then both rows, .git files and core.worktree name the new place, and one staged .gitmodules holds both. Fails: only the index moves. GREEN: step 2.
3. RED — Given a locked module config on a member and a second named submodule / When mv moves the directory, then the submodule / Then the second is whole, and the index is unchanged. Fails if members are followed inside step 1. GREEN: two loops.
4. RED — Given a directory whose rename is refused and skipErrors / When mv / Then each submodule's .git file stands at its new place. Fails: the old directory is deleted and the module leads nowhere, or the write refuses. GREEN: `mkdir`, and step 2 after a refusal.
5. RED — Given the same and a new directory that may not be made / Then it throws PERMISSION_DENIED and the source directory is still there. GUARD if step 4 already gives it.
6. GUARD — a mover given a move without `repository` makes no directory.
7. REFACTOR — `executePlan` and the loops under 20 lines each.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/mv-interop.test.ts test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-agreement-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/submodule-move.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/submodule-gitfile-fixtures.ts && npm run check:spelling
```

### Commit

`fix(mv)!: keep the submodules inside a moved directory connected, as git does`

## Part 12 — nested submodules

### Context

Files: edit `src/application/commands/internal/submodule-move.ts`, `test/unit/application/commands/internal/submodule-move.test.ts`, `test/integration/mv-submodule-interop.test.ts`, `test/integration/submodule-gitfile-fixtures.ts`.

Rulings: R-1657, R-1660 (S3 and S4 are copied), R-1672 (T5 refuses `PERMISSION_DENIED`), R-1668. Rows: A4c, A4d, S1, S2, S3, S4, S6, S7, S8, S9, H9, T5.

House rules: Given / When / Then split over describe and it, no Given wrapper over rows that hold a Given; `sut` is the function, the answer is `result`; errors asserted by data; interop RED before unit RED.

`connectWorkTreeAndGitDir` answers the context of the repository it connected. After it, `follow` visits the gitlinks of that repository (git's `connect_wt_gitdir_in_nested`):

```
visit(child)
  child is no repository                    stop      isGitDirectory(child.fs, child.layout.gitDir), gitlink-head.ts
  readIndex(child)                          refuses when it cannot be read (S8)
  no gitlink in it                          stop, .gitmodules is not read
  rows = readGitmodulesRows(child, { workDir, entries }), validateRows(rows)      (S7)
  each gitlink path, once (an unmerged one has up to three entries)
     row = gitmodulesRowAt(rows, path)      none: leave it, no warning            (S4)
     isSubmoduleActive(child, row.name, path) false: leave it                     (S1)
     moduleDir = moduleGitDir(child, row.name)      submodule-context.ts
     make moduleDir and the directory of the path when they are missing           (S3, S6)
     visit(connectWorkTreeAndGitDir(child, path, moduleDir))
```

- `child` must carry the file system of the checkout. Part 10 gives it: `deriveGitlinkContext` with `fs`. The nested module lies inside the same git directory, so its own call passes `{ fs: child.fs }`.
- Signatures: `isSubmoduleActive(ctx, name, path): Promise<boolean>` in submodule-active.ts line 118, reads the config of `ctx`; `moduleGitDir(ctx, name): string`; `readGitmodulesRows(ctx, source)` answers none when the nested .gitmodules is unmerged.
- The config writer refuses a missing directory (R-1651), so `mkdir(moduleDir)` comes before the connection: S3 leaves `modules/inner/config` with `core.worktree` alone.
- S2, the `.git` of `inner` is a directory: the write of the pointer is refused by the port. Memory and node both answer `PERMISSION_DENIED` (EISDIR is mapped to it). `nest` is whole by then.
- H9: the `.git` file of `inner` is written, then `RESOURCE_LOCKED`.
- S9: `nest` has a `.git` directory, so `move.repository` is none and nothing nested is visited (GUARD).
- T5: `inner` is a link that leaves the superproject. git writes a `.git` file there; tsgit refuses `PERMISSION_DENIED`. It is a recorded difference, so its row asserts each side on its own, and the ledger row comes in part 14.
- .gitmodules of `nest` is never edited: only the top level is.
- Everything is internal.

Fixtures: add to submodule-gitfile-fixtures.ts a seed `nestedIn(dir, { path })`: a second peer repository, made once by git, holding `a`, a gitlink `inner` to the first peer and its .gitmodules; the superproject takes it as `nest` with `submodule update --init --recursive`. The name `peer.example` is mapped by `PEER_ARGS` (`url.<path>.insteadOf`): add a second mapping for the new peer. `modulesIn` already lists nested modules, and `workTreeOf` prints every `.git` file. For A4d put `nest` at `p/nest` and give `inner` one more level.

Unit: `withNestedSubmodule({ ctx, child }, { named, path, gitmodules })` in test/unit/application/commands/submodule-fixtures.ts line 94, `unmergeEntry`, `workPath`. It sets no `submodule.in.url` in the config of `sub`: write it to make the nested one active.

### TDD steps

1. RED interop — A4c, A4d, S1, S2, S3, S4, S6, S7, S8, H9, S9, T5. Compare `state` and, where git completes, `submodule status --recursive`. Where git leaves a repository its own status refuses (S3, S4), both `status` answers are 128. Fails: `inner` keeps the old depth. S1, S4 and S9 may pass at once: then they are GUARDs.
2. RED — Given an active nested submodule / When the outer one moves one level deeper / Then both pointers of the nested one name the new place. GREEN: one level.
3. RED — Given three levels / Then the third is rewritten too. GREEN: recursion.
4. RED — Given a nested submodule that is not active / Then its .git file is as it was. Given one without a row / Then the same, no warning. One test per guard. They are RED against step 2's first cut, which visits every gitlink.
5. RED — Given a nested submodule whose directory is gone / Then it is made again with its .git file. Given one never cloned / Then its module directory holds a config alone, and the visit stops there. GREEN: `mkdir`, the stop.
6. RED — Given a nested gitlink at stages 1, 2 and 3 / Then it is connected once: the test's file system refuses a second write of its .git file. GREEN: one path once. If no first cut visits it twice, it is a GUARD.
7. REFACTOR — the visit is a function of its own, `connectNested`.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-agreement-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/submodule-move.ts test/unit/application/commands/internal/submodule-move.test.ts test/integration/mv-submodule-interop.test.ts test/integration/submodule-gitfile-fixtures.ts && npm run check:spelling
```

### Commit

`fix(mv): keep the nested submodules of a moved submodule connected, as git does`

## Part 13 — bench pair for the presence of the members

### Context

Files: create `test/bench/mv-directory.bench.ts`.

Rulings: R-1673, R-1674 and doctrine D-7: one row and a floor twin in the same process, both measured before the ratio is set, the gate between the measured ratio and the ratio of the defect. Rows: none.

House rules: the describe titles come from `benchScenario(given, whenThen, build)`, Given / When / Then; the measured function is `sut`; no phase or ruling number in the file.

The pair to copy: test/bench/rebase-pick-hooks.bench.ts (a real repository on disk, `prepared`, `release`, `removeSync`, the last call awaited in the teardown) and test/bench/ignore-leading-directory.bench.ts (sut and floor side by side, the header that says what the floor is). Helpers: test/bench/support/bench-dsl.ts, test/bench/support/fixture-scratch.ts.

Fixture: 5,000 tracked files, 50 directories of 100 below `tree`, in a scratch directory whose name starts with `tsgit-bench-mv-directory-`, staged and with a clean stat. Each call renames `tree` to `tree2`, the next one back, so both scenarios measure the same work.

- `sut`: `mv(ctx, [from], to)` of src/application/commands/mv.ts over `createNodeContext({ workDir })`.
- Floor: the same call, plus the 50 listings no implementation can avoid, as `readdirSync` with file types. To keep its own presence read out of the floor, its context wraps `fs`: `readdir`, and `lstat` strictly beneath the source of the call, answer from a map filled once in the setup. The source directory itself and everything beneath the target go to the disk.
- The floor of a call whose two directions differ holds two maps, one per direction.

The reported figure is `sut / floor`. Then measure the defect: replace the listing by one `lstat` per member in a scratch copy of the module outside the working tree, or by a local edit that is reverted before the commit, and note its ratio. The design measured 5 to 7 ms for the listings, 15 to 18 ms for one `lstat` per member, 34 to 38 ms for the call: expect about 1.0 against about 1.25. Write both ratios and the limit between them in the header of the bench file. Run on a quiet machine: check `uptime` first, and take three runs.

No src change. If the ratio is above the defect's, that is a finding: report it, do not hide it.

### TDD steps

- GUARD — `npx vitest run test/unit/application/commands/mv.test.ts`: no source changes in this part.
- GREEN — write the two scenarios; `npx vitest bench --run --config vitest.bench.config.ts test/bench/mv-directory.bench.ts` prints both rows with samples.
- Check that the pair guards something: with the defect in place the ratio is above the limit. Revert, run again, below the limit.
- REFACTOR — the header holds the three medians, the two ratios and the limit.

### Gate

```bash
npx vitest bench --run --config vitest.bench.config.ts test/bench/mv-directory.bench.ts && npx vitest run test/unit/application/commands/mv.test.ts && npm run check:types && ./node_modules/.bin/biome check test/bench/mv-directory.bench.ts && npm run check:spelling
```

### Commit

`test(bench): measure a directory move beside its floor`

## Part 14 — docs and ledger

### Context

Files: edit `docs/use/commands/mv.md`, `docs/use/commands/rm.md`, `docs/known-divergences.md`.

Rulings: R-1660, R-1663, R-1670, R-1671, R-1672, R-1669. Rows: T5 (ledger). The backlog tick belongs to the documentation phase, not here.

House rules: no test here. Dictionary words: the commit hook spells markdown. No absolute path in a doc.

docs/use/commands/mv.md, by section:

- Introduction: "on any refusal nothing is moved" is no longer true. A refusal met while planning moves nothing; one met by a later step (a refused rename, .gitmodules, a `.git` file, a config) stops there, undoes nothing, and leaves the index unwritten.
- Destination paragraph: a single source that is a directory takes an absent destination with a final slash as its new name; a file refuses it; several sources need an existing directory. A target the index holds and the disk does not is free without `force`: the entry it replaces leaves the index.
- New section "Submodules": what follows a moved submodule, named alone or inside a directory (gitlink, `path` in .gitmodules, that file staged, `.git` file, `core.worktree`, the same two pointers of active nested ones); what is left alone (a `.git` directory, no checkout, a nested one that is not active or has no row); what is a warning (no section, a held .gitmodules.lock, `path` held twice); `skipErrors` does not cover the staging check, a `.git` file that leads nowhere, nor a refused write.
- "Skipping errors deletes data": a directory whose parent is missing is a refused rename, deleted as git deletes it; the `.git` files of its submodules are written at the new place.
- Reasons: part 6 added the two names; say what each stands for.
- Throws: `MV_BAD_SOURCE` for a member absent from disk and for a directory at a tracked file (also under `skipErrors`); `MV_DESTINATION_DIRECTORY_MISSING` (planning for a file, at the rename for a directory or a submodule); `MV_MULTIPLE_SOURCES_SAME_TARGET` (files); `DIRECTORY_NOT_EMPTY` (a second directory for one target, the first stays moved). New: `GITMODULES_NOT_STAGED`, `GITMODULES_UNMERGED`, `GITFILE_NOT_A_REPOSITORY`, `GITFILE_TOO_LARGE`, `NOT_A_REPOSITORY`, `RESOURCE_LOCKED` with `resource: 'config'`, `CONFIG_MULTIPLE_VALUES`, `CONFIG_BAD_NUMERIC_VALUE`, `CONFIG_MISSING_VALUE`, `CONFIG_PARSE_ERROR`, `INVALID_OPTION`, `INVALID_INDEX_ENTRY` (.gitmodules is a link), `FILE_NOT_FOUND` (.gitmodules moved after its edit), `EOL_ROUND_TRIP_UNSAFE` (`core.safecrlf = true`), `PERMISSION_DENIED` (a nested path that leaves the superproject). Say for each whether something has moved.

docs/use/commands/rm.md, section Submodules: the staged .gitmodules keeps the mode of the file (the recorded one under `core.fileMode = false`) and its bytes go through the end-of-line and filter conversions. `GITMODULES_NOT_STAGED` also covers a link over the tracked file, so the `INVALID_INDEX_ENTRY` entry is about an untracked link.

docs/known-divergences.md. Form of a row: `- **(mv)** <difference> — pinned against git 2.56.1. <setup>. git … tsgit … . Locus. Not folded: <reason>.`, then a block with the commands. Run each pair again before writing it:

1. The `(mv)` row on sources outside the cone (line 493): widen it. A member that is skip-worktree and absent moves in the index and is not followed. Proof: `d/s1` a submodule, `rm -r d/s1`, `git update-index --skip-worktree d/s1`, `git mv d e`: exit 1, `The following paths and/or pathspecs matched paths that exist outside of your sparse-checkout definition`, nothing moved. tsgit `mv(['d'], 'e')`: returns, index `S e/s1`.
2. Row 32.86 (line 425): add T5. A nested submodule path that is a link out of the superproject. git writes a `.git` file beyond the link; tsgit refuses `PERMISSION_DENIED`, the outer submodule already moved.
3. New `(mv, submodule name with a backslash)`. Proof: `[submodule "s\\ub"]` with `path = sub`, staged; `git mv sub new` exits 0, .gitmodules holds `path = new`, staged (`M  .gitmodules`, `R  sub -> new`). tsgit: moves, warns that no section names the path, .gitmodules keeps `path = sub`. Locus: `isUnsafeSubmoduleName` in src/domain/submodule/name.ts, used by src/application/primitives/parse-gitmodules.ts. Not folded: the guard belongs to every submodule command and to `fsck`, and has a Windows side.
4. New `(submodule, .gitmodules is a directory)`. Proof: `git rm --cached .gitmodules; rm .gitmodules; mkdir .gitmodules; git mv sub new` exits 0 with `warning: unable to access '…/.gitmodules': Is a directory` and `warning: Could not find section in .gitmodules where path=sub`; `git status` exits 0 with the first warning. tsgit: `PERMISSION_DENIED` from the shared reader, in `status` too, and in `mv` after the rename, the index unwritten. Locus: `readWorkingGitmodules` in src/application/commands/internal/submodule-state.ts. Not folded: every reader of .gitmodules. With .gitmodules still tracked git refuses `Please stage your changes`; note what tsgit answers there.

### TDD steps

- No RED: docs only. Each ledger row is run in a `mktemp -d` throwaway with a scrubbed environment, git and tsgit, and the block holds the output that was seen.
- GUARD — the unit and interop suites are not touched.

### Gate

```bash
npm run check:spelling && npm run check:doc-coverage && npm run check:doc-links && npm run check:types
```

### Commit

`docs(mv): describe the move of a submodule and record what stays apart from git`

## Size gates

- Caps: `Browser bundle (no-build)` at 414 kB in .size-limit.json, and `SIZE_CAP` at 1688 KiB in tooling/verify-tarball.sh line 705. The last recorded measure of the tarball, 1719167 bytes, leaves about 9 KiB.
- Parts 7 to 12 add runtime code in every form of the package, so the tarball is likely to pass its cap by part 9 or 10, and the browser bundle around the same place. Parts 1 to 6 are small. No part gate runs either check.
- The session measures after part 12: `rm -rf dist .wireit && npm run build && npm run check:size && npm run check:tarball`. A stale `dist` gives a false red.
- A cap that is passed is raised in a commit of its own, `chore(size): raise the caps for the move of a submodule`, with the measured figure in the comment, as the last lines above `SIZE_CAP` do. Code is never bent to fit.

## Requirement coverage

| Requirement | Parts |
|---|---|
| 1. A submodule moves as git moves it, nested ones included | 7, 9, 10, 11, 12 |
| 2. `git status` and `git submodule status` answer after the move wherever they do after git's | 10, 11, 12 (`state.status` and `submodule status --recursive` in each interop row) |
| 3. Every refusal, every skip and what a refused call leaves | 3 to 12 |
| 4. Every write of .gitmodules and of a module's config takes its lock | 9 (`updateConfigFileEntries`), 10 and 12 (`updateConfigOperations`) |
| 5. A move without a submodule reads no .gitmodules and no `.git` file | 8 (step 6), kept by 9 to 12 |

| Rows | Part |
|---|---|
| `rm` keeps mode 100755; `rm` stages LF; T2 for `rm` | 2 |
| G1, Z1, O (file member) | 3 |
| K1 (file), F5 (directory, link), Y10, X1 | 4 |
| F6 (`mv -k keep zz/y`), J2 without `renameDirectory` | 5 |
| J1, J2, U2, L1 | 6 |
| E2, F0, F3, F4, B2, B2d, G3, F6 (`mv -n sub zz/y`), W5 (dry run) | 7 |
| D1, T2, T3, E4, G4, M1, H3, O (gitlink member) | 8 |
| B1, B3, B4, C1, D1t, D2, D3, P1, P2, P3, P5, Q1, Q2, R3, R5, R7, H1, the shapes of the edit, `path` held twice, a suspicious name | 9 |
| A1, A2, A2b, A3, F1, F2, F7, G2, R1, R2, R3b, R4, H8, R8, H2, H4, H5, K1 and F5 (submodule) | 10 |
| A4, E3, W5, F7d, F6 (`mv -k sub zz/y`), I1, I2, H4d, F6d, L | 11 |
| A4c, A4d, S1, S2, S3, S4, S6, S7, S8, S9, H9, T5 | 12 |

Unit tests that change verdict:

| Test in mv.test.ts | Part | Change |
|---|---|---|
| line 806, final slash on an absent directory | 4 | file half kept, directory half added |
| line 3164, unmerged target absent from disk | 4 | flips: it moves, `c` at stage 0 (R-1663) |
| line 842, two sources for one target | 6 | throw kept, `skipErrors` half added |
