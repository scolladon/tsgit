# Plan — merge a mode-only side

> Source: design doc `docs/design/merge-mode-only-side.md` · Rulings R-1356–R-1365
> Row names (P1, K2, H3, T1, S1, F1, L1 …) are the rows of the design's pinned matrix: each is git 2.56.1's observed answer.

## Read first, in every part

- **One RED per function, run before its code.** Write one test, run it, read the failure, then write the GREEN. Never batch REDs and never write GREEN first.
- A GUARD passes at its step. If one fails, or a RED passes, stop and report; do not bend the test.
- The design holds the code of every new function. `<probes>/plan/src.patch` is the diff of a full prototype against main (`<probes>` is named in your invocation). It is unformatted and stands in for nothing: read it for shape only. Its `trivialId` is our `settledId`, its `removeDisplacedEntry` is our `removeDisplacedFile`.
- Tests: describe Given, describe When, it Then; Arrange / Act / Assert comments; the system under test is `sut`. No call-count spy: "no content merge" is a merger that throws, "no blob read" is a blob absent from the store. No suppression comment of any kind. 100% coverage.
- A thrown error is asserted on `.data`, never on its class alone.
- Interop: local git is 2.56.1. Run git only through `runGit`, `tryRunGit`, `tryRunGitWithExit` of test/integration/interop-helpers.ts, which scrub the `GIT_` environment. No other flag is needed: `vitest run <file>` finds the integration project by itself.
- Exec bit in an interop row: `git update-index --chmod=+x <f>` **and**, off Windows, `chmodSync(f, 0o755)`, then commit **without** a later `add -A`, which undoes it. Rows that read an exec bit or create a symlink on disk are POSIX only: `it.skipIf(process.platform === 'win32')`. A symlink in a base only goes in by `update-index --cacheinfo 120000`.
- A missing blob in an interop row: `unlinkSync` of that one loose object, by exact path, after every commit, in both repositories.
- Shell: rtk rewrites ls, grep, wc, cat, find and `npx vitest`; use `./node_modules/.bin/vitest`, `awk`, `sed`. `git diff` and `git show` need `--no-ext-diff`. Loops go in a script file. `npm run check:types` can answer from the wireit cache: trust `tsc --noEmit`. You have no MCP tools.
- The design's Traps paragraph: `writeConflictState` already has a local named `kept`; `lstatIfPresent` is in src/application/primitives/internal/fs-probes.ts; `attemptNonConflictTree` is shared with rebase-merges-steps.ts and keeps throwing there.

### Order, and why no part destroys edits

A file stops being judged for local changes (Part 13) only after both writers stop writing it (Part 12). The paths a merge *may* overwrite or delete as git does (L1 in Part 15, L3 in Part 18, R-1364 in Parts 18 and 19) come last. The stash snapshot refuses a missing blob (Part 9) before a failed merge starts to rewind (Part 10).

## Part 1 — one home for the file a conflict leaves, sequencer side

### Context

- CREATE `src/domain/merge/conflict-files.ts`: `ConflictFile`, `conflictFiles`, `knownFile`, as in the design's section "The file a conflict leaves, in one place", **without** `mergedId`. Internal: not in the merge barrel. It imports `recordsOwnPaths`, `MergeConflict`, `MergeOutcome` from merge-types.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`:
  - `writeConflictWorktree` (318): `const files = conflicts.flatMap(conflictFiles)`; the last loop becomes `for (const file of files) await writeChangedOutcome(file, writer, scanner)`.
  - `conflictResultTree` (486): `blobBackedEntries([...outcomes, ...files])`, `merged`, `await mergedBlobEntries(ctx, files)` into `synthesizeResultTree`.
  - `resultAttributeLookup` (442): the attribute filter runs over `[...outcomes, ...conflicts.flatMap(conflictFiles)]`; the conflict half goes.
  - `survivingPathsOf(outcomes, conflicts)` (265) → `survivingPathsOf(outcomes, files: ReadonlyArray<ConflictFile>)`.
  - Delete `conflictBytes`, `writeMarkedConflict`, `writeValidatedConflict`, `conflictBlobId`, `distinctTypesLeaves`, `conflictLeaves`, `SURVIVOR_CONFLICT_TYPES` and their Stryker comments. Keep `gitlinkSurvivorId` (Part 2 removes it) and `removeDisplacedFile`.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: `survivingFor` (225) passes `conflicts.flatMap(conflictFiles)`. Nothing else.
- CREATE `test/unit/domain/merge/conflict-files.test.ts`.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts`:
  - delete the whole block "writeMarkedConflict (direct)" (2125), 9 tests: the new table replaces them;
  - delete in "conflictResultTree" (2399) the test "Given a conflict of a type whose path no side survives": no merge builds that state;
  - the two `survivingPathsOf` tests (536, 575) take files instead of conflicts. `conflictAt` yields a conflict with no mode: build a `resolved-known` file.
- EDIT `cspell.json`: `npm run check:spelling` is red on this branch before any code (the design says IFMT and SIGPIPE). Add both words first.
- Trap: the gitlink case needs no branch. A `resolved-known` file of mode `FILE_MODE.GITLINK` goes to `writer.writeBlob`, which makes the directory without reading the commit.

### TDD steps

1. Add the two words; `npm run check:spelling` is green.
2. RED `conflict-files.test.ts`, "Given a conflict", "When its files are listed", `it.each`: ours alone; theirs alone; both sides and no bytes → ours at ours' mode; `mergedMode` over ours' mode. Fails: the module does not exist. GREEN `knownFile` and the last return.
3. GUARD, same table: a side with an id and no mode → none; no side → none. `knownFile` already refuses them.
4. RED: `conflictContent` → one `resolved-merged` at the merged mode; `conflictContent` with no mode → none. Fails: a `resolved-known` is returned. GREEN the bytes branch.
5. RED: distinct types with both paths → two files, ours first; with one path; file/directory. Fails: one file at `conflict.path`. GREEN the `recordsOwnPaths` branch.
6. RED in the apply-merge suite: the two `survivingPathsOf` tests with files, plus "a vacated rename source keeps no directory alive" (a file list without the source). Fails to compile or yields the source. GREEN the signature.
7. REFACTOR: move the three other readers, delete the dead functions and tests. GUARD: every other test of the suite, and the interop suites of the gate, stay green.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/domain/merge test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/commands/merge.test.ts test/integration/cherry-pick-interop.test.ts test/integration/distinct-types-with-base-interop.test.ts test/integration/auto-merge-interop.test.ts test/integration/merge-renames-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/domain/merge src/application/primitives/apply-merge-to-worktree.ts src/application/commands/internal/merge-worktree-write.ts test/unit/domain/merge test/unit/application/primitives/apply-merge-to-worktree.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`refactor(merge): name the file a conflict leaves in one place`

## Part 2 — the merge writer reads the same file

### Context

- EDIT `src/application/commands/internal/merge-worktree-write.ts`, `writeConflictingWorkingTree` (264):

  ```ts
  const groups = conflicts.map(conflictFiles).filter((files) => files.length > 0);
  const files = groups.flat();
  // survivingFor(deleted, touched, files, matcher); displaceIgnoredLeadingFiles over touched writes and files
  groups.map((group) => conflictWave(group, writer, scanner)) // the second batch of runLinkFirstWave
  ```

  The new `conflictWave` spreads `outcomeWave(group[0], undefined, writer, scanner)`, sets `isLink: hasLinkMode(group.map(({ mode }) => mode))`, and its `run` awaits `writeOutcomeToTree(file, undefined, writer, scanner)` **in order**: our file reaches its `~HEAD` path before the path is replaced, so a missing blob of ours leaves the path intact. No matcher: a conflict is written outside the sparse patterns too. Every file of a group sits in one directory. Give the group a non-empty tuple type rather than a non-null assertion.
- In that file delete `writeConflictToTree`, `readOursBlob`, `READ_BLOB_OPTS`, `materialiseMarkedOrOurs`, `materialiseConflictBytes`, `SURVIVOR_CONFLICT_TYPES` and their Stryker comments.
- DELETE `src/application/primitives/internal/write-distinct-types-sides.ts`.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`: delete `gitlinkSurvivorId`.
- EDIT `test/unit/application/commands/merge.test.ts`, 28 tests that call a deleted function:
  - delete "materialiseConflictBytes (direct)" (3563, 13 tests) and "materialiseConflictBytes — add-add with conflictContent (slice 4)" (4472, 2): the table of Part 1 covers them;
  - delete "writeConflictToTree (direct)" (4870, 12 tests), but first carry its three hostile-path tests (names "..", ".", and the mode-less one) and the one of "merge — trees holding a non-UTF-8 path" ("a conflict whose escaped path is .git followed by a raw byte") over to `validateConflictWritePaths(posixIndexPathRules, conflict)`, the function that refuses them, with the same error data.
- EDIT `test/integration/merge-strategy-options-interop.test.ts`: the renormalize row. `mergeBoth(scenario, options)` runs both tools and returns `{ ours, theirs }` snapshots; `Scenario` is `{ base, side, main }` of file name to content.
- If an export is left unused, un-export it: `npm run check:dead-code` is in the gate.

### TDD steps

1. RED interop, in "merge strategy options interop": base holds `.gitattributes` = `f text -merge` and `f` = `a\r\nb\r\n`; the attribute file lands with `f` stored raw (commit `f` first, then the attribute, through `update-index --cacheinfo`). Both sides edit `f` with CRLF. `mergeBoth(…, ['renormalize'])`: index and files equal. Fails today: the work file holds our raw blob, git wrote the normalized bytes. GREEN the group waves.
2. GUARD unit in "merge — distinct-types conflict (slice 4, end-to-end)" (4671): ours a file whose loose blob is removed, theirs a symlink; the merge rejects with `OBJECT_NOT_FOUND` and the file at the path still holds its bytes. Main writes ours first too: this pins the order.
3. REFACTOR: delete the dead code and tests. GUARD: the rest of the suites in the gate.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/commands/merge.test.ts test/unit/application/commands/merge-leading-symlink.test.ts test/unit/application/commands/internal test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/merge-strategy-options-interop.test.ts test/integration/merge-interop.test.ts test/integration/merge-driver-interop.test.ts test/integration/merge-octopus-interop.test.ts test/integration/distinct-types-with-base-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/commands/internal/merge-worktree-write.ts src/application/primitives/apply-merge-to-worktree.ts test/unit/application/commands/merge.test.ts test/integration/merge-strategy-options-interop.test.ts && npm run check:dead-code && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): write the renormalized bytes of a binary conflict as git does`

## Part 3 — a path the blob ids settle is not content-merged

### Context

R-1356 and R-1357 in one commit: without `mergedId`, K2 would write our blob.

- CREATE `src/domain/merge/settled-sides.ts`: `settledId`, `settledMode`, `modesClash`, verbatim from the design's "The rule, shared". Internal, no test file of its own.
- EDIT `src/domain/merge/three-way-tree.ts`:
  - add `settleById` and `modeClashConflict` (design, "The short-circuit"); the conflict is `type: base === undefined ? 'add-add' : 'content'`, `path`, `sideIdsAt` of the three sides, `mergedId: id`, `contentVerdict: 'clean'`, and neither `conflictContent` nor `mergedMode`;
  - `resolveBothPresent` (274): keep its three base-equality returns; its `entriesEqual(our, their)` return becomes `settleById(path, base, our, their)`;
  - `resolveAddAdd` (491): its leading `entriesEqual` return becomes `settleById(path, undefined, our, their)`;
  - `resolveMode` (231) goes, with its comment and Stryker marker: `settledMode(base.mode, our.mode, their.mode)`;
  - `splitMode` (675) and the two id lines of `splitContent` (686) use `settledMode` and `settledId`.
- EDIT `src/domain/merge/merge-types.ts`: `MergeConflict` gains `readonly mergedId?: ObjectId`, beside `mergedMode`, with the design's doc comment.
- EDIT `src/domain/merge/conflict-files.ts`: the last return reads `conflict.mergedId ?? ourId ?? theirId`.
- EDIT `test/unit/domain/merge/three-way-tree.test.ts`: helpers `entry(id, mode)`, `tree(pairs)`, `ID_A` to `ID_D`, `noopMerger` (38); add `throwingMerger` beside it. Blocks: "mergeTrees — mode handling" (752), "mergeTrees — add/add regular-file content merge" (1387), "mergeTrees — decision table rows" (54).
- **Public surface:** `mergedId` is on an exported type, so regenerate `reports/api.json` with `npm run docs:json` and commit it. No new exported symbol reaches the package entry.

### TDD steps

Every row passes `throwingMerger`, so a content merge fails the test.

1. RED "mode handling", `it.each` over P1 both ways, P5 both ways, P6: base `A` at 644, sides `A` at 755 and `B` at 644, and so on → exact `resolved-known` outcome and `cleanMerge: true`. Fails: the merger throws. GREEN `settledId`, `settledMode`, `settleById` in `resolveBothPresent`.
2. GUARD after step 1: K1, K4, G1, G3 → `resolved-known`; K5: `variant` does not pick the side.
3. RED K2 and K3 both ways → the whole `content` conflict with `toEqual`: every id and mode, `mergedId`, `contentVerdict: 'clean'`. For K2 also `conflictFiles(conflict)` equals one `resolved-known` of theirs' blob at our mode. Fails: `resolved-known` after step 1. GREEN `modesClash`, `modeClashConflict`, `mergedId` and its reader.
4. RED add/add block: A1 both ways → the `add-add` conflict with `mergedId`. Fails: the merger throws. GREEN `resolveAddAdd`. The existing row "resolves clean but modes differ (100644 vs 100755)" (1444) keeps different ids and stays.
5. GUARD: base `A` at 644, ours a symlink of id `A`, theirs `A` at 755 → distinct types (today's answer). GUARD, decision table: ours equals the base and theirs is another kind with another id → theirs; mirrored. GUARD, add/add: same id, gitlink against regular → today's `add-add` conflict, until Part 6.
6. REFACTOR: the split helpers. Run `npm run docs:json`.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/domain/merge test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/build-content-merger.test.ts test/unit/application/commands/merge.test.ts test/integration/merge-interop.test.ts test/integration/merge-driver-interop.test.ts test/integration/merge-strategy-options-interop.test.ts test/integration/merge-octopus-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/domain/merge test/unit/domain/merge && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): merge a mode-only side by blob id without a content merge`

## Part 4 — a rename/add source settles by id and mode

### Context

R-1358, with the property suite of Part 3.

- EDIT `src/domain/merge/merge-renames.ts`: `sourceResult` (121) takes the body of the design's "rename/add source"; `threeWayMode` (294) goes, its caller (316) uses `settledMode(original.mode, our.mode, their.mode)`. `isSameKind` is in domain/diff/mode-kind. Signatures of `sourceResult` and `collidingSourceMerges` stay.
- EDIT `test/unit/domain/merge/merge-renames.test.ts`, block "collidingSourceMerges" (447). Helpers `entry`, `tree`, `OLD`, `NEW`, `RENAME`, `listed`. The test "Given a rename whose source the other side only made executable, onto its own addition" must be rewritten: theirs now holds `{ id: ID_OTHER, mode: EXECUTABLE }`, and nothing is listed for a content merge.
- EDIT `test/integration/merge-renames-interop.test.ts`: `chmodX` (112) is defective. `commitAll` runs `add -A` after it and undoes the mode, so the row at 297 tests no mode change. Make it `update-index --chmod=+x` plus, off Windows, `chmodSync`: `add -A` then re-reads 755 from disk. On Windows `core.fileMode` is false and the index keeps the bit. `worktreeFiles` reads content only; the mode is compared through `snapshot`'s `ls-files --stage`.
- EDIT `test/unit/domain/merge/three-way-tree.properties.test.ts` and `test/unit/domain/merge/arbitraries.ts` (existing: `arbThreeWay`, `arbDisjointThreeWay`, `arbUniquePathInput`): add `arbMergeSides`, sides of one kind in which two of the three ids agree, the base optional and of any kind.

### TDD steps

1. Fix `chmodX`. GUARD interop, true since Part 3: the row at 297, now with a real mode change; R1 to R4 binary.
2. RED interop, in "merge rename detection interop": R6 binary, the way whose stage holds `A` today, and R6 with a driver (git writes no marker file). Fails: our stage holds `A`; the driver runs.
3. RED unit: the rewritten test. Fails: theirs holds the renamed entry, the source is listed for a merge. GREEN `sourceResult`; steps 2 and 3 pass.
4. GUARD: equal ids on both sides list nothing; a source whose kind the other side changed keeps today's result (`mergedSource`, else left as it is).
5. Properties, `numRuns` 100: with a throwing merger `mergeTrees` resolves; swapping the sides leaves a clean outcome, and `cleanMerge`, unchanged; the settled id is the one that differs from the base, if any does. GUARDs by nature.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/domain/merge test/unit/application/primitives test/integration/merge-renames-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/domain/merge test/unit/domain/merge test/integration/merge-renames-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): settle a rename/add source by blob id and mode`

## Part 5 — a conflict may vacate its own path

### Context

Prepares R-1361: the writers learn a distinct-types conflict with no file left at its own path. No merge builds one before Part 6, so nothing changes yet.

- EDIT `src/application/primitives/apply-merge-to-worktree.ts`, `removeDisplacedFile(ctx, conflict)` (276). Signature unchanged. New test: the conflict records its own paths (`recordsOwnPaths`), has an `ourPath`, and no `conflictFiles` entry is at `conflict.path`. Then `validateTreePath` as today. A gitlink (`ourMode`): skip a path with `hasEscapedBytes`, else `removeGitlinkDirectory(ctx, joinPath(requireWorkTree(ctx, 'merge'), path), path)` from apply-changeset, which removes an **empty** directory only. **This line must never delete a populated submodule.** Anything else: `removeWorkingTreeFile`, as today.
- EDIT `src/application/primitives/find-would-overwrite.ts`, `resultModesOf(outcomes)` (117): a conflict contributes the path and mode of each of its `conflictFiles`. `conflictTreeMode`, `treeModeOf` and `pathOf` go.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts`, block "removeDisplacedFile" (3048): its two tests stay as they are.
- EDIT `test/unit/application/primitives/find-would-overwrite.test.ts`, block "resultModesOf" (1040): the three rows of "every side shape" need ids beside their modes (`ourId`, `theirId`).

### TDD steps

1. RED "removeDisplacedFile": distinct types, both paths moved, our side a symlink on disk → the link is gone. Fails: the function only knows file/directory. GREEN the new test.
2. RED: the same with our side a gitlink and an empty directory → gone. Fails: `removeWorkingTreeFile` does not remove a directory, or throws. GREEN the gitlink branch.
3. GUARD after step 2: a directory holding a file stays, with the file; a regular file standing where the gitlink was stays; an escaped name removes nothing.
4. RED "resultModesOf": a distinct-types conflict whose gitlink moved to `f~HEAD` maps that path to `FILE_MODE.GITLINK`. Fails: a two-sided conflict with no merged mode is left out. GREEN; give ids to the three old rows. The row "both sides and no merged mode leaves its path out" has no ids and stays green.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/find-would-overwrite.test.ts test/unit/application/primitives/find-would-overwrite.properties.test.ts test/unit/application/commands/merge.test.ts test/integration/distinct-types-with-base-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives/apply-merge-to-worktree.ts src/application/primitives/find-would-overwrite.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/find-would-overwrite.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`refactor(merge): let a conflict leave nothing at its own path`

## Part 6 — a gitlink against a file is a distinct-types conflict

### Context

R-1361, rows T1-T5 and L4.

- EDIT `src/domain/merge/three-way-tree.ts`:
  - `resolveKindDispatch` (241) and `resolveAddAdd` start with `if (!isSameKind(our.mode, their.mode)) return distinctTypesConflict(path, base, our, their, scope)`, in `resolveAddAdd` after `settleById`;
  - below, both sides are of one kind. Dispatch: gitlinks → `gitlinkConflict` when the base is one, else `typeChangeConflict`; symlinks → `symlinkPair`; files as today. Add/add: files → `mergeAddAddContent`; symlinks with a variant → `favouredSymlink`; else `addAddConflict`;
  - `distinctTypesConflict(path, our, their, labels, reserved, base?)` (322) → `(path, base: FlatTreeEntry | undefined, our, their, scope: PathScope)`:
    `ourMoves = isRegularKind(our.mode) || !isRegularKind(their.mode)`; `theirMoves = !isRegularKind(our.mode)`; a moved side goes to `uniquePath(reserved, path, label)`, ours' label first, the other stays at `path`. `basePath` is `ourPath` when the base is of our kind, `theirPath` when of theirs, absent otherwise; `baseId` and `baseMode` always stay. Keep each function under 20 lines: split paths and base into helpers.
- Unchanged and already right: `distinctTypesEmissions` stages a base only where it has a path.
- EDIT `test/unit/domain/merge/three-way-tree.test.ts`, the tests this breaks:
  - "resolves as type-change (regression pin)" (904): rows "ours gitlink, theirs regular, base regular" and "ours regular, theirs symlink, base gitlink" become distinct types; "ours gitlink, theirs gitlink, base regular" stays;
  - "Given ours gitlink and theirs regular and base gitlink" (950) and its mirror (970);
  - "one or both added entries is not a regular file" (1517): its two gitlink rows;
  - "not a distinct-types combination" (1877): its two gitlink rows;
  - the GUARD of Part 3 "same id, gitlink against regular".
- EDIT `test/integration/distinct-types-with-base-interop.test.ts`: `setupWithBase({ base, ours, theirs })` with `KindSpec`, the `peer…` and `ours…` helpers, `pair`, `repo`. Add a `gitlink` kind, staged by `update-index --cacheinfo 160000,<oid>,p`; the simplest twin is to build the graph in the peer with git and copy the directory for tsgit.

### TDD steps

1. RED interop, POSIX only where a link is on disk, compared on index, files and `AUTO_MERGE`: T1-T5 through `merge` with every base; `cherry-pick`, `revert`, `stash apply` with a file base. Fails: all stages at `p`, their file nowhere.
2. RED unit, in "mode handling", one `it.each` with the whole conflict expected: T1-T5, with a base of our kind, of theirs, of a third kind, none; an executable base beside a file; T3 and T4 onto taken names (`f~HEAD` and `f~side` already in a tree). Fails: `type-change`, or `add-add`. GREEN the kind test and the new `distinctTypesConflict`; step 1 passes.
3. GUARD: two gitlinks over a file base stay `type-change`; two gitlinks over a gitlink base stay `gitlink`.
4. Re-expect the broken tests listed above.
5. GUARD interop: T2 with an edited file → refused, the edit kept; T1 and T3 with files in our submodule directory → every file still there.
6. GUARD interop **L4**: T2, our tracked `f` replaced by a directory of untracked files. `merge`: both tools refuse and **both delete the directory**, `f` is back. `cherry-pick`: both refuse and keep it. This pins git's own outcome, and is today's.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/domain/merge test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/commands/merge.test.ts test/integration/distinct-types-with-base-interop.test.ts test/integration/cherry-pick-interop.test.ts test/integration/stash-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/domain/merge test/unit/domain/merge test/integration/distinct-types-with-base-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): move a file aside when the other side holds a gitlink`

## Part 7 — a 1to2 rename whose merge keeps our blob

### Context

R-1362, rows S1 and S2: ort's `was_binary_blob`.

- EDIT `src/domain/merge/merge-types.ts`: the `conflict` arm of `ContentMergeResult` gains `readonly id?: ObjectId`, doc comment "Ours' blob, when the marked bytes are its own."
- EDIT `src/application/primitives/build-content-merger.ts`, `buildContentMerger`: each of the three results (binary, external driver, line merge) passes through one helper that adds `id: mergeCtx.ourId` when the result is a conflict whose `markedBytes` equal `rawOurs.content` (`bytesEqual` is already imported). Raw, not normalized.
- EDIT `src/domain/merge/three-way-tree.ts`: in `splitContent` (680) a conflicting result with `result.id === ours.id` and `settledMode(base.mode, ours.mode, theirs.mode) === ours.mode` means each destination keeps its own side; `settleSplitRenames` (709) then leaves both conflicts untouched. Use a named variant (`{ kind: 'own-sides' }`), not a string literal.
- EDIT `test/unit/domain/merge/three-way-tree.test.ts`, block "mergeTrees — rename/rename to two paths" (2169, rows from 2191).
- EDIT `test/unit/application/primitives/build-content-merger.test.ts`: `blob(ctx, content)`, `mergeCtxFor`, blocks "buildContentMerger" (45) and "buildContentMerger renormalize" (784).
- **Public surface:** an exported type gains a member, so regenerate `reports/api.json` with `npm run docs:json`.

### TDD steps

1. RED merger suite: a `-merge` conflict names ours (`id` is `ourId`). Fails: no `id`. GREEN.
2. RED: a driver exiting 1 and leaving our bytes names ours. Fails: no `id` on that return. GREEN.
3. GUARD: markers name nothing; renormalized bytes that differ from the raw blob name nothing.
4. RED tree suite, S1: a merger conflicting with `id` = ours → both destinations keep their own id and mode and carry no `conflictContent`. Fails: both carry the marked bytes. GREEN.
5. GUARD, S2: the same merger, theirs alone set the exec bit → both carry the bytes at 755. GUARD: `id` absent, and `id` of another blob → both carry the bytes.
6. `npm run docs:json`.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/domain/merge test/unit/application/primitives/build-content-merger.test.ts test/unit/application/commands/merge.test.ts test/integration/merge-driver-interop.test.ts test/integration/merge-renames-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/domain/merge src/application/primitives/build-content-merger.ts test/unit/domain/merge test/unit/application/primitives/build-content-merger.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): keep each side's blob in a 1to2 rename whose merge keeps ours`

## Part 8 — a 1to2 rename stages its merged blob in every command

### Context

R-1362, row S3.

- CREATE `src/application/primitives/internal/split-rename-blobs.ts`: `stageSplitRenameBlobs(ctx, conflicts)` moves here from merge.ts (1557), private; new export

  ```ts
  /** The merge result with every split rename's merged blob written and staged. */
  export const stagingSplitRenames = async (
    ctx: Context, result: TreeMergeResult,
  ): Promise<Pick<TreeMergeResult, 'outcomes' | 'conflicts'>>
  ```

  its body is the mapping `settleMergeTree` holds today. Internal.
- EDIT `src/application/commands/merge.ts`, `settleMergeTree` (1531): `{ kind: 'conflict', ...(await stagingSplitRenames(ctx, result)), ours: ourFlat.entries }`.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`, `applyMergeToWorktree` (562): call it on the result of `mergeEscapedTrees`, before `rejectUnsupported`, and keep `cleanMerge`.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts`: `writeBlob`, `treeWith`, `indexEntry`, `index`, `readWork`; model the history on "merge — rename/rename to two paths" in the merge suite (7284).
- EDIT `test/integration/merge-renames-interop.test.ts` (`buildScenario`, `mv`, `put`, `change`, `snapshot`) and `test/integration/cherry-pick-interop.test.ts` (`writeWork`, `gitCommit`, `configGit`).

### TDD steps

1. RED interop, cherry-pick, S3 with text markers: stages and `AUTO_MERGE` equal git's. Fails: each stage holds its side's own blob.
2. RED unit: both sides rename `f` apart and edit the same line → `indexEntries` hold stage 2 at ours' path and stage 3 at theirs', both the id of the marked blob, which the store holds. Fails: as step 1. GREEN the move and the call.
3. GUARD: the existing merge-suite test at 7284, unchanged after the move.
4. GUARD interop: S1 (`-merge` binary, and a driver `exit 1`) and S2, through `merge` and `cherry-pick`: stages, files and `AUTO_MERGE` (green since Part 7).

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/commands/merge.test.ts test/unit/domain/merge test/integration/merge-renames-interop.test.ts test/integration/cherry-pick-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/merge-renames-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): stage the merged blob of a 1to2 rename in every command`

## Part 9 — a snapshot of local changes refuses a missing blob

### Context

R-1363 (rows F5 and F6) and R-1365.

The design did not probe `stash push` and autostash, so **step 1 pins git**. If git answers anything but this table, stop and report. History: base, then `main` adds `o` and `side` adds `m`. Tree: d/f, d/g, d/s/h, `q`, e/y, `z`. "Missing" is one loose blob unlinked. The three commands answer alike, and so does `stash push --keep-index`.

| Missing | Local change | git 2.56.1 | main |
|---|---|---|---|
| d/g | d/f edited, or deleted; d/s/h edited | 128 | saves |
| `z` (above) | d/f edited, or edited and staged | 128 | saves |
| d/g | d/f **edited and staged**; d/n **added and staged**; `rm d/f`, `rm --cached d/f`, `chmod +x` staged; d/s/h staged | 128 | saves |
| d/g, **skip-worktree** | d/f edited, or staged | 128 | saves |
| d/g, skip-worktree, in a **partial clone** | d/f edited, or staged | 0, nothing fetched | saves |
| d/g | `q` or e/y edited, deleted or staged | 0 | saves |
| d/s/h | d/f edited, or staged | 0 | saves |
| d/g | d/f **replaced by a directory** of untracked files, alone or with `q` staged | 0 | saves |

git writes two trees, each checking the blobs of the directories it rebuilds: the index's (the staged changes against HEAD), then the work tree's (the unstaged changes against the index).

- EDIT `src/application/commands/stash.ts`:
  - new private `refuseMissingBlobs(ctx, entries: ReadonlyArray<IndexEntry>, changed: ReadonlyArray<FilePath>)`. The rebuilt directories are those holding a changed path and every directory above one, the root included. For each entry **directly** in a rebuilt directory and not a gitlink: `hasObject(ctx, id, { mode: 'recheck' })`. On a miss: a skip-worktree entry of a partial clone (`readPromisorRemoteNames` not empty, from config-read) is passed over; else `await readBlob(ctx, id)`, which throws `OBJECT_NOT_FOUND` or, in a partial clone, fetches. Read the promisor names only on such a miss. The design exempts every skip-worktree entry: git 2.56.1 does not. `ctx.promisor` is always wired, so it does not tell a partial clone. Sequential, in index order: git dies at the first;
  - `findLocalChanges` (634): `LocalChanges` gains `indexEntries` (`index.entries`) and `stagedPaths`, the paths of `diffIndexAgainstTreeKeyed(index, head).changes` (`newPath` of an add, `oldPath` of a delete, else `path`; none when `head` is undefined). `differsBeyondGitlinks` (618) computes that diff: share it;
  - `createStashCommits` (921): `refuseMissingBlobs(ctx, found.indexEntries, found.stagedPaths)` before `writer.index`; `refuseMissingBlobs(ctx, working.entries, unstaged)` between `projectWorkingTree` and `synthesizeTreeFromIndex`, where `unstaged` is the paths of `found.tracked` whose `state` is neither `unchanged` nor `occluded`. **`occluded`** is a path replaced by a directory: `projectEntry` keeps its index entry, so its tree is not rebuilt. The prototype counts it and refuses, a regression against main.
- EDIT `test/unit/application/commands/stash.test.ts`: `setupRepo`, `write`, `commitFile`, `refusalDataOf`, `replaceIndexEntries`, `stageGitlink`, `unstagePath`, `looseObjectIds`; blocks "stash push" (323) and "snapshotLocalChanges" (4968). Remove a blob with `ctx.fs.rm` of its loose path.
- EDIT `test/integration/stash-interop.test.ts` (`writeBoth`, `readBoth`, `pair`).
- EDIT `test/integration/merge-autostash-interop.test.ts` and `test/integration/rebase-autostash-interop.test.ts` (`shape`, `setUp`, `state`, `mergeBoth` and `rebaseBoth`, `refusalOf`).
- Breaking: a call that returned now throws, hence the `!`. A plain `merge` with a staged change beside a missing blob changes its error too (`WORKING_TREE_DIRTY` → `OBJECT_NOT_FOUND`): it falls out of `snapshotLocalChanges`, and is git's 128.
- Out, for the known-divergences row of the documentation phase (both tools fail, other debris, as on main): `stash push`, `push --keep-index`, `merge --autostash` and `rebase --autostash` with d/s/h missing, and d deleted or now a file. The same row names one more case, also as on main: a path staged then staged back to HEAD's version, whose directory git still rebuilds because its cached tree is gone; git refuses, tsgit saves.

### TDD steps

1. Pin the table on git 2.56.1: every row through `stash push` in the stash suite, the bold rows through the two autostash suites. Each asserts git's exit code and, after a refusal, that index and work file hold the change. Compare tsgit in the same rows. The 128 rows are RED: tsgit saves and goes on. The 0 rows are GUARDs, the replaced-directory ones above all.
2. RED unit: a blob missing in the edited file's own directory → `stashPush` throws `OBJECT_NOT_FOUND` with that id; no stash ref, the edit still on disk. Fails: it saves. GREEN the work tree's tree, same directory only.
3. RED: missing **above** the edited file. Fails: no refusal. GREEN the walk up.
4. RED: the edited file is **staged**; a new file staged; a file removed from the index. Fails: no refusal. GREEN `stagedPaths` and the index's tree.
5. RED: a skip-worktree sibling missing in a partial clone (`remote.o.promisor = true`) is passed over, with a `promisor` that throws when asked. Fails: it is asked. GREEN the exemption. GUARD: the same with no promisor remote refuses.
6. GUARD: missing below, and elsewhere (F6); a gitlink sibling; nothing changed; the `occluded` path; `snapshotLocalChanges` refuses as `stashPush` does.
7. Autostash twins of P5, in the two autostash suites, POSIX only: HEAD made executable upstream, a binary edit dirty in the work tree, then the same with a driver. GUARDs since Part 3: no stage 1-3 left, no marker file.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/commands/stash.test.ts test/unit/application/commands/merge.test.ts test/integration/stash-interop.test.ts test/integration/stash-apply-index-interop.test.ts test/integration/merge-autostash-interop.test.ts test/integration/rebase-autostash-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/commands/stash.ts test/unit/application/commands/stash.test.ts test/integration/stash-interop.test.ts test/integration/merge-autostash-interop.test.ts test/integration/rebase-autostash-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(stash)!: refuse to snapshot local changes beside a missing blob`

## Part 10 — a merge that fails part-way rewinds

### Context

R-1363, rows F1-F4 and L5. A failed write becomes a refusal, so `runStrategies` ends unhandled, `tryStrategies` calls `rewind`, and the caller gets the error it gets today.

- EDIT `src/application/commands/internal/reset-worktree.ts`: `WorktreeRefusal` (65) gains `readonly cause?: unknown`, "What stopped a write part-way, when no path is in the way."
- EDIT `src/application/primitives/internal/auto-merge-ref.ts`: new `recordAutoMerge(ctx, tree): Promise<() => Promise<void>>`: `readRootRef` of `AUTO_MERGE`, then `writeAutoMerge`, and returns the function that writes the old value back, or removes the ref when there was none.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: new `failedWrite(ctx, cause): WorktreeRefusal`: rethrows `cause` when `ctx.signal?.aborted`, else `{ kind: 'refused', localChanges: [], untracked: [], cause }`.
- EDIT `src/application/commands/merge.ts`:
  - `attemptMaterialiseAndApply` (1154): a throw of `attemptNonConflictTree` becomes `failedWrite`; one of `lock.commit` or `apply` stays a throw. Do **not** touch `attemptNonConflictTree` itself;
  - `writeConflictState` (1800): `Promise<void>` → `Promise<WorktreeRefusal | undefined>`. `recordAutoMerge` stays before the index lock, so a broken `AUTO_MERGE` still refuses with nothing written; a throw of `underIndexLock` → put the ref back, return `failedWrite`. `persistConflictState` (1777) returns that refusal;
  - `commitCleanAttempt` (903): `recordAutoMerge`; when the ending `isRefusal`, put it back (F4);
  - `unhandledMerge` (892): after the several-strategies line, a `cause` is what is thrown; `refusalAsError` (344) throws `cause ?? workingTreeDirty(outcome)`. Narrow `cause` by type, no cast: widen the return to `unknown`.
- EDIT `test/unit/application/commands/merge.test.ts`: block "merge — rewind and restore between strategies" (8584) has `diverged({ conflicting, twoSided })`, `directoryOverTrackedF`, `commitPath`, `readWork`, `refusalOf`. Remove theirs' loose blob to fail a write.
- EDIT `test/integration/auto-merge-interop.test.ts`: `setUp`, `dated`, `autoMerge`, `ROWS`.
- What it takes from Part 9: `snapshotBeforeStrategies` runs first and now throws when it cannot save a change whole, staged or not, so a rewind never resets a tree it cannot restore. A plain `merge` that throws there has written nothing and rewinds nothing. So a test that wants a *failed write* must remove a blob the index does not hold (theirs' new one): a blob of ours beside an edit is refused by the snapshot.
- All internal. Probed: 22 rows of local state around a failed merge (skip-worktree, assume-unchanged, staged, intent-to-add, replaced by a link or a repository) match git with this code.

### TDD steps

1. RED F1 clean: theirs changes `f`, its new blob is missing. The merge rejects with `OBJECT_NOT_FOUND` and that id; files and index as before; no `AUTO_MERGE`. Fails: `AUTO_MERGE` is left. GREEN `cause`, `failedWrite`, `attemptMaterialiseAndApply`, `recordAutoMerge`, `commitCleanAttempt`.
2. GUARD after step 1: F4, refused for an untracked file, clean merge → no `AUTO_MERGE`; F2, one left by an earlier pick keeps its value.
3. RED F1 conflict: modify/delete with theirs kept and its blob missing, a second conflict beside it. Fails: files half written, `AUTO_MERGE` left. GREEN `writeConflictState`.
4. GUARD after step 3, F3: another file edited and another deleted → both as the user left them, after the rewind. `AUTO_MERGE` is then the one `stash apply` writes: compare in interop only.
5. GUARD: two strategies → `NO_MERGE_STRATEGY_HANDLED`. RED: an aborted signal rewinds nothing and rethrows. Fails: rewound, while `failedWrite` ignores the signal. GREEN the rethrow. GUARD: a hook failing after the checkout leaves `AUTO_MERGE`.
6. Interop in "AUTO_MERGE interop": F1 conflict and clean, F2, F3, F4 compared on work tree, index, `AUTO_MERGE`; **L5**: any tracked `q` the merge leaves alone, replaced by a directory of untracked files, F1 → git exits 2, `q` is back and **the directory is deleted**, in both tools. A merge that succeeds keeps that directory, in both: the control.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/commands/merge.test.ts test/unit/application/commands/internal test/unit/application/commands/stash.test.ts test/integration/auto-merge-interop.test.ts test/integration/auto-merge-lifecycle-interop.test.ts test/integration/merge-interop.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/commands/merge.ts src/application/commands/internal src/application/primitives/internal/auto-merge-ref.ts test/unit/application/commands/merge.test.ts test/integration/auto-merge-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): rewind a merge whose write fails part-way`

## Part 11 — name the conflicted paths the merge keeps as ours

### Context

R-1359 and R-1360, the predicate. Nothing calls it before Part 12.

- CREATE `src/application/primitives/internal/left-alone.ts`:

  ```ts
  /** The conflicted paths whose merge result is the entry ours' tree already holds: git's checkout sees no change there. */
  export const pathsKeptAsOurs = async (
    ctx: Context, conflicts: ReadonlyArray<MergeConflict>, ours: ReadonlyMap<FilePath, FlatTreeEntry>,
  ): Promise<ReadonlySet<FilePath>>
  ```

  (The design's `TreeSide` does not exist; `FlatTreeEntry` of domain/diff/flat-tree does.) For each path of `conflictedPaths(conflict)`: the `ConflictFile` there against `ours.get(path)`, mode first, then id; two absences are equal. A `resolved-merged` file is named by `serializeAndHash` (serialize-and-hash.ts beside it, returns `{ id }`), which writes nothing: writing the blob would probe the object store, which a unit test about an unreadable alternate forbids. It reads **our tree**, never `conflict.ourId` (H24, H25).
- CREATE `test/unit/application/primitives/internal/left-alone.test.ts`; memory context as in sparse-movers.test.ts beside it (`buildSeededContext`).
- EDIT `src/domain/diff/index-diff.ts`: new `conflictedPaths(conflict: MergeConflict): ReadonlySet<FilePath>`, beside `recordedPaths` (218): `conflict.path` and the recorded paths. Internal: exported from `src/domain/diff/index.ts`, next to `recordedPaths`, which is not in the package entry.
- EDIT `src/application/primitives/internal/sparse-movers.ts`: its private `conflictedPaths` (47) goes; `moverCandidates` builds its set with the shared one. Keep the comment until Part 16.

### TDD steps

1. RED "pathsKeptAsOurs", `it.each` on hand-built conflicts: modify/delete with ours kept → kept; theirs kept → not; mode differs, id equal → not (binary with theirs' exec bit). Fails: no module. GREEN.
2. RED: `conflictContent` equal to our blob's bytes → kept; other bytes → not. The store holds no blob. Fails: the bytes have no id. GREEN `serializeAndHash`.
3. RED: distinct types with our link at `f` and their file at `f~side` → `f` kept, `f~side` not; a vacated rename source in neither tree → kept; file/directory with our file moved → neither. GREEN per path.
4. GUARD: H24 (our tree lacks the path) and H25 (our tree's id differs from `ourId`) → not kept; no conflict → empty.
5. REFACTOR sparse-movers. GUARD: its suite.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives/internal/left-alone.test.ts test/unit/application/primitives/internal/sparse-movers.test.ts test/unit/domain/diff test/unit/application/primitives/apply-merge-to-worktree.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives/internal src/domain/diff test/unit/application/primitives/internal/left-alone.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`refactor(merge): name the conflicted paths a merge keeps as ours`

## Part 12 — the writers leave a kept file alone

### Context

Rows H1, H2, H5, H6, H19, H21. A kept path is **still judged** for local changes here, so an edit still refuses: no edit is at risk between this part and the next.

- EDIT `src/application/primitives/apply-merge-to-worktree.ts`: `applyMergeToWorktree` computes `kept = await pathsKeptAsOurs(ctx, merged.conflicts, ours.entries)` and passes it to `materialiseConflict`, then to `writeConflictWorktree(ctx, outcomes, conflicts, changed)` → `(…, leftAlone: ReadonlySet<FilePath>)`, which drops those paths from `files`. `conflicts` stays whole for `createMergeResultWriter` (H21: a kept `.gitattributes` still governs the writes) and for `removeDisplacedFile`.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: `writeConflictingWorkingTree(ctx, outcomes, conflicts, changed, matcher)` → `(…, leftAlone: ReadonlySet<FilePath> = NOTHING_LEFT_ALONE)`. The default keeps octopus-worktree.ts as it is: `git-merge-one-file` writes these files. A group left empty is dropped.
- EDIT `src/application/commands/merge.ts`: `persistConflictState` (1777) computes the set from `result.ours` before `changedPaths`, calls it `unmoved` (`kept` is taken in `writeConflictState`), and passes it down to `writeConflictingWorkingTree`.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts`: `writeBlob`, `treeWith`, `indexEntry`, `index`, `readWork`. For a missing blob, put its computed id in the tree and never write it. **Breaks:** "Given both sides add the same path as distinct types (symlink ours, regular theirs)" (1651): put our link on disk in the fixture, the merge no longer writes it.
- EDIT `test/unit/application/commands/merge.test.ts`.
- EDIT `test/unit/application/commands/merge-leading-symlink.test.ts`. **Breaks:** "When applyMergeToWorktree writes a conflict whose sides are symlinks" (389): our link is kept, so nothing is written. Make ours a file and theirs a link, so that the merge writes the link.

### TDD steps

1. RED apply-merge suite, new block "held path", `it.each` over A1, K3, K2 with ours `B644` and theirs `A755`, two symlinks, modify/delete with ours kept, rename/delete with ours renamed, distinct types with our link; each with our blob **never written**: `conflict`, the stages, the file unchanged (H2). Fails: `OBJECT_NOT_FOUND`. GREEN the sequencer writer. K2 **changed** (ours `A644`, theirs `B755`), end to end: file and `AUTO_MERGE` hold `mergedId`, the stages their own ids: GUARD.
2. Those rows plus `binary` and a driver leaving our bytes, the work file deleted: it stays absent (H5). GUARD after step 1.
3. RED merge suite: H2 and H5 for A1, modify/delete, distinct types; one held path beside an ordinary conflict, which is still written. Fails: `OBJECT_NOT_FOUND`, file written. GREEN the merge writer.
4. GUARD: H6, a changed path clean or deleted is written; H19, a deleted kept file whose last sibling theirs deletes → the emptied directory is pruned; H21, `.gitattributes` conflicted and deleted on disk, `n.txt` still written CRLF. If H19 fails, the survivors must be read from the filtered `files`.
5. Repair the two broken tests.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/unit/application/commands/merge-leading-symlink.test.ts test/unit/application/commands/internal test/integration/merge-interop.test.ts test/integration/merge-octopus-interop.test.ts test/integration/cherry-pick-interop.test.ts test/integration/distinct-types-with-base-interop.test.ts test/integration/stash-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts src/application/commands/internal test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/merge-leading-symlink.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): leave a conflicted file alone when the result is our entry`

## Part 13 — a kept file is not judged for local changes

### Context

Rows H3, H4, H7, H17, H20, H24, H25. Safe only because Part 12 landed: check that both writers filter the kept paths before you start.

- EDIT `src/application/primitives/find-would-overwrite.ts`, `changedPaths(outcomes, conflicts, ours)` (84) → `(…, kept: ReadonlySet<FilePath> = NOTHING_KEPT)`: a conflict adds `conflictedPaths(conflict)` (from the diff barrel) minus `kept`. `displacesOurFile` goes. Correct the file's header comment.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts` and `src/application/commands/merge.ts`: pass the set of Part 12. octopus-worktree.ts passes none: its conflicts record no path of their own, so its set is the same.
- **Both callers in this one commit.** A caller without `kept` would judge the directory of a file/directory conflict and refuse.
- EDIT `test/unit/application/primitives/find-would-overwrite.test.ts`, block "changedPaths displaced file" (517). **Breaks:** "Given a file-directory conflict where theirs moved its file aside": pass `kept` holding `f`.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts` (block "held path") and `test/unit/application/commands/merge.test.ts`.

### TDD steps

1. RED `changedPaths`: a kept path is not listed, its sibling recorded path is. Fails: four parameters. GREEN.
2. RED "held path": every type of Part 12, the work file edited → `conflict`, the stages, **the edit kept** (H3). Fails: `would-overwrite`. GREEN the sequencer caller.
3. RED merge suite: H3 for A1, modify/delete, distinct types → `conflict`, never `WORKING_TREE_DIRTY`. GREEN the merge caller.
4. GUARD after step 2: distinct types with our link replaced: the replacement stays **and** their file is at `f~<theirs>`; an untracked file at a vacated rename source is kept.
5. GUARD, changed → refused on an edit, one row per reason: text markers; binary with theirs' exec bit; K2 changed; our file moved to `f~HEAD`; theirs kept; H24; H25; T2. GUARD: H17 (replaced by a directory), H20 (a staged change refuses, as today).

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/internal test/integration/merge-interop.test.ts test/integration/merge-octopus-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/stash-interop.test.ts test/integration/distinct-types-with-base-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts test/unit/application/primitives test/unit/application/commands/merge.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): keep local edits of a conflicted file the merge does not change`

## Part 14 — merge twins against git

### Context

Harness only, no source change: every row is green when written. One that is not is a defect of Parts 3 to 13: stop and report.

- EDIT `test/integration/merge-interop.test.ts`: `writeBoth`, `commitBothStaged`, `commitBoth`, `branchBoth`, `checkoutBoth`, `mergeBoth`, `readMaybe`; the block's `beforeEach` gives `pair` and `repo`. Build a conflict history in the peer and copy the directory when a step has no tsgit twin.
- EDIT `test/integration/merge-driver-interop.test.ts`: `configureDriverBoth`, `stageOf`, `headOf`, `read`, `setupDiverged` as the model.
- EDIT `test/integration/merge-strategy-options-interop.test.ts`: `SYMLINK`, `DELETED`, `writeEntry`, `mergeBoth`. `Scenario` needs an executable marker beside `SYMLINK`; `commitAll` runs `add -A`, so `writeEntry` must also `chmodSync`, and these rows are POSIX only.
- EDIT `test/integration/merge-renames-interop.test.ts`: `buildScenario`, `mv`, `put`, `chmodX`, `snapshot`.
- EDIT `test/integration/merge-octopus-interop.test.ts`: its pair runner.

### TDD steps

All GUARD. Compare index stages, files, result kind and exit status.

1. merge-interop, settled: P1, P2, P5 both ways; P15 (unlink A).
2. merge-interop, held: binary, modify/delete, two symlinks, A1: H3, H4, H5, and H2 but for binary; distinct types with our link: H3, H2; K3 and K2 held: H2; changed controls H7: text, and binary with theirs' exec bit.
3. merge-interop, **L2**: H3 then `merge --abort` in both tools: the file goes back to HEAD's and the edit is lost; the untracked file at a vacated rename source is deleted. git exits 0 and `status` is empty.
4. merge-driver: P4 and P5 (no marker file), P3, P12, A2; **control**: both contents differ → the driver runs and leaves its marker. Held: a driver exiting 1 and leaving our bytes: H3, H5; writing others: H7.
5. strategy options: P7, P8, P9, P11, K1, K2, K4, K5.
6. renames: rename/delete with ours renamed: H2, H3; 1to2: H3 at our destination, an untracked file at the source; H23, H25.
7. octopus: a binary mode/content row still conflicts, and a binary conflict deleted on disk, as git.

### Gate

```bash
./node_modules/.bin/vitest run test/integration/merge-interop.test.ts test/integration/merge-driver-interop.test.ts test/integration/merge-strategy-options-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/merge-octopus-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check test/integration && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`test(merge): pin mode-only and held-path merges against git`

## Part 15 — a kept skip-worktree file is checked out

### Context

Rows H10-H13, **L1**. This is git's own data loss, copied on purpose (D-4): an edited skip-worktree file outside the patterns is overwritten by our blob at the stop.

- EDIT `src/application/primitives/internal/left-alone.ts`: new

  ```ts
  /** The paths a stop does not write: those kept, but a skip-worktree file the merge checks out. */
  export const pathsLeftAlone = async (
    ctx: Context,
    stop: {
      readonly conflicts: ReadonlyArray<MergeConflict>;
      readonly kept: ReadonlySet<FilePath>;
      readonly index: () => Promise<GitIndex>;
      readonly sparse: SparseMatcher | undefined;
    },
  ): Promise<ReadonlySet<FilePath>>
  ```

  `conflicts` is first read in Part 17: add it there. Returns `kept` when it is empty, reading no index: a unit test forbids the read. Else, for each index entry at a kept path (`escapedPathOf(entry)`) with the skip-worktree bit, drop the path when nothing stands at it (`lstatIfPresent`, internal/fs-probes.ts; skip an escaped name), or when a file or link does and there is no matcher or the path is outside it. **A directory standing there is left alone**: git deletes it with all it holds, which no ruling covers.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`, `materialiseConflict` (498): after `mergeEntryKinds`, `leftAlone = await pathsLeftAlone(ctx, { kept, index: async () => currentIndex, sparse })`, where `sparse` is the judging matcher.
- EDIT `src/application/commands/merge.ts`, `writeConflictState`: the same, under the index lock, with `index: () => readIndex(ctx)` and `sparse: matcher`.
- EDIT `test/unit/application/primitives/internal/left-alone.test.ts`.
- EDIT `test/integration/sequencer-sparse-cone-writes-interop.test.ts`: `CONFLICT_ROWS`, `conflictRow({ id, prepare, gitArgs, operation, afterSparse })`, `enableSparse(dir, { cone })`, `tagged`, `listing`, `pick`, `mergeOther`, `advanceAndReset`.
- EDIT `test/integration/skip-worktree-present-files-stash-interop.test.ts`: `baseRepo`, `present`, `snapshotOf`; `gitIn`, `tagsOf`, `diskOf` are in skip-worktree-present-files-fixtures.ts.

### TDD steps

1. RED "pathsLeftAlone": kept, bit set, no matcher → dropped (H10, H11). Fails: no function. GREEN.
2. RED: bit set, matcher, outside → dropped; inside and absent from disk → dropped (H12). GUARD: inside and present → stays (H13); a directory at the path → stays, with its files; no bit → stays; `kept` empty → returned as is with an `index` that throws.
3. RED interop H10 for A1 and modify/delete, `merge` and `cherry-pick`: git writes the absent file. Fails: left absent.
4. RED interop **L1** (H11): the bit set by hand with no sparse checkout, and outside the patterns under `sparse.expectFilesOutsideOfPatterns`: git exits 1 and the file holds **our blob, the edit gone**; `merge` and `cherry-pick` here, `stash apply` in the stash suite. Fails: the edit is kept. GREEN both callers; steps 3 and 4 pass.
5. GUARD interop: H13.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts test/integration/skip-worktree-present-files-stash-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts test/unit/application/primitives/internal/left-alone.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts test/integration/skip-worktree-present-files-stash-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): check out a kept skip-worktree file at a conflict stop`

## Part 16 — a file left alone outside the patterns retires

### Context

Rows H14, H15, H16, H29. A retired file is removed only when clean (`notUpToDate` decides), so an edit stays.

- EDIT `src/application/primitives/internal/sparse-movers.ts`:
  - `RetirementScope` gains `readonly leftAlone?: ReadonlySet<FilePath>`; in `moverCandidates` (50) a conflicted path is a candidate when it is in `leftAlone`;
  - `removeRetired` (78) takes the conflicts: where the *result* at a path (`conflictFiles`) is a gitlink it goes by `removeGitlinkDirectory`, else by the entry's own mode as today (H29: our file stays, git removes a gitlink by `rmdir`);
  - the comment "A conflicted path is always written, so it never retires" is wrong now.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`: `materialiseConflict` passes `leftAlone` to `retireSparseMovers`. The comment of `isMaterialised` ("a conflict is always written") is wrong.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: `retireOnConflictStop(ctx, conflicts, kinds)` → `(…, leftAlone: ReadonlySet<FilePath> = NOTHING_LEFT_ALONE)`; octopus-worktree.ts stays as it is. The comment "Conflicted paths are materialised even when sparse-excluded" is wrong.
- EDIT `src/application/commands/merge.ts`: `writeConflictState` passes it.
- EDIT `test/unit/application/primitives/internal/sparse-movers.test.ts`: `entryOf`, `indexOf`, `writeWork`, `present`, `conflictAt`, `CONE`, `GITLINK_ID`.
- EDIT `test/integration/sequencer-sparse-cone-writes-interop.test.ts`: as in Part 15; `presentOutsideFile` gives a file outside the cone with no bit.

### TDD steps

1. RED: a clean out-of-pattern file at a conflicted path in `leftAlone` is removed and retired (H14). Fails: a conflicted path never retires. GREEN. GUARD: the same path, not in `leftAlone`, stays.
2. GUARD: edited → stays, `leftDirty` (H15).
3. RED H29: the result at the path is a gitlink, our entry a file → the file stays. Fails: it is removed. GREEN `removeRetired`.
4. RED interop H14 for A1 and modify/delete, `merge` and `cherry-pick`: git removes the file, stages the conflict and reads no blob. Fails: the file stays. GREEN the plumbing. GUARD interop: H15; H16, a present file whose bit the index load clears.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/unit/application/commands/internal test/integration/sequencer-sparse-cone-writes-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts src/application/commands/internal test/unit/application/primitives/internal/sparse-movers.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): remove a clean conflicted file outside the sparse patterns`

## Part 17 — a changed conflict outside the patterns is not written

### Context

R-1362, rows H26-H31 but L3.

- EDIT `src/application/primitives/internal/left-alone.ts`, `pathsLeftAlone`: `stop` gains `conflicts`. It returns `kept` at once only when that is empty **and** sparse is off. An entry with **no** bit, at a kept path or at a path of `conflictFiles`, and outside the patterns, is added (H14, H26, H27). Only paths of `conflictFiles`: a file a directory displaces is not retired. The doc comment gains "and those the patterns now hide".
- EDIT `src/application/primitives/apply-merge-to-worktree.ts` and `src/application/commands/merge.ts`: pass `conflicts`.
- EDIT `test/unit/application/primitives/internal/left-alone.test.ts` and `test/integration/sequencer-sparse-cone-writes-interop.test.ts`.
- EDIT `test/unit/application/primitives/apply-merge-to-worktree.test.ts`, block "Given sparse checkout selects b only" (3149): `configure`, `treeOf`, `skipped`, `exists`, `entryOf`. Its row "When a path outside the cone itself conflicts" (3526) may pin the old answer: when the entry has no bit, re-expect H26.

### TDD steps

1. RED interop, `merge` and `cherry-pick`: H26, H27, H29. Fails: the result is written.
2. RED apply-merge suite, H26: no bit, clean → conflict staged, file **removed**, result not written. H27: deleted → stays absent. Fails: the result is written.
3. RED "pathsLeftAlone": no bit, outside, the path of a conflict that changes it → added. Fails: only kept paths are looked at. GREEN, with both callers; steps 1 and 2 pass.
4. GUARD: bit set, outside, not kept → not added (H31, the result is written); no index entry (`f~HEAD`) → not added (H30); `kept` empty with sparse off reads no index; H28, edited → `would-overwrite`. H30 and H31 also as interop rows.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts test/integration/skip-worktree-present-files-stash-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts test/unit/application/primitives test/integration/sequencer-sparse-cone-writes-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): do not write a conflict the sparse patterns hide`

## Part 18 — a skip-worktree file outside the patterns is not judged

### Context

R-1362 (row **L3**) and R-1364 at a conflict stop. Both are git's own data loss, copied on purpose (D-4). State, in every row: `f` skip-worktree, outside the patterns, edited, kept by `sparse.expectFilesOutsideOfPatterns`.

| Theirs | git 2.56.1 | main |
|---|---|---|
| `f` itself conflicts (L3) | the result over the edit | refused |
| changes `f`, another path conflicts | the edit kept | refused |
| **deletes or renames** `f`, another path conflicts | **`f` deleted, the edit lost** | refused |
| any of these, the bit set by hand with **no** sparse checkout | refused | refused |

The conflict writers already remove a deleted path with no look at the patterns (`removeChangedOutcome`), so the third row needs only the judge. Part 19 does the clean merge; until then a clean `cherry-pick` leaves `f` untracked, edit kept.

- EDIT `src/application/primitives/find-would-overwrite.ts`, `findWouldOverwrite(ctx, paths, currentIndex, removed?, resultModes?)` (227) → `(…, sparse?: SparseMatcher)`: a tracked path with the skip-worktree bit, outside the matcher, at which **no directory stands** (`lstatIfPresent`), is not judged. No matcher → judged as today. The directory condition keeps the refusal of main: where theirs deletes the path git refuses too (a row main matches), and elsewhere git deletes the whole directory, which no ruling covers.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`: `loadSparseMatcher` and `mergeEntryKinds` move above `findWouldOverwrite`, which takes the judging matcher; hand the kinds to `materialiseConflict` instead of computing them twice.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: `findOverwriteRefusal(ctx, changed, outcomes)` → `(…, sparse?: SparseMatcher)`; octopus-worktree.ts passes none.
- EDIT `src/application/commands/merge.ts`: `persistConflictState` loads `loadConflictStopKinds` before the refusal, passes `kinds.matcher`, and hands `kinds` to `writeConflictState`.
- EDIT `test/unit/application/primitives/find-would-overwrite.test.ts`: `entryOf`, `indexOf`, `work`, `set`.
- EDIT `test/integration/sequencer-sparse-cone-writes-interop.test.ts`. No `skipOnWindows`: no link, no exec bit.

### TDD steps

1. RED "findWouldOverwrite": bit and outside, edited → nothing; the same path in `removed` → nothing. Fails: `localChanges`. GREEN the matcher.
2. GUARD, all `localChanges`: bit and inside; no bit and outside; bit and no matcher.
3. RED: bit and outside, a directory holding a file at the path → `localChanges`; in `removed` too → `untracked`. Fails: not judged. GREEN the directory condition.
4. RED interop **L3**: a content conflict at the file, `cherry-pick` and `merge`: git exits 1, stages 1-3, the file holds markers, **the edit is gone**. Fails: refused.
5. RED interop, another path conflicting, `cherry-pick` and `merge`: theirs changes the file → the edit kept; **theirs deletes it, and theirs renames it → the file is gone**. Fails: refused. GREEN both callers; steps 4 and 5 pass.
6. GUARD interop: theirs deletes or renames it, the bit set by hand with no sparse checkout → both tools refuse, the edit kept.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/unit/application/commands/internal test/integration/sequencer-sparse-cone-writes-interop.test.ts test/integration/skip-worktree-present-files-stash-interop.test.ts test/integration/merge-octopus-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts src/application/commands/internal test/unit/application/primitives/find-would-overwrite.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): judge no skip-worktree file outside the sparse patterns`

## Part 19 — a clean merge deletes a hidden file theirs deleted

### Context

R-1364 on a clean merge or pick: git deletes `f` (Part 18's state) when theirs deletes or renames it; tsgit leaves it behind, untracked.

**The writer that leaves it** is `planMaterialize` in materialize-tree.ts (369): under a sparse matcher it drops every skip-worktree entry from `indexForDiff`, so a path the target lacks never becomes a deletion. The module already knows deletions with no content check: `removalsOf` (729) turns entries into `delete` changes, skipping an absent path and a directory, and `CarriedOpts.removals` carries them to `withRemovals`.

- EDIT `src/application/primitives/materialize-tree.ts`:
  - `materializeTreeJudging(ctx, requested, staleRule)` → `(…, hidden: HiddenDeletions = 'leave')`, with the internal `type HiddenDeletions = 'leave' | 'remove'`, handed to `carryHeadAgreement`. **Not** an option of `MaterializeTreeOpts`: that type is public. Other callers (`checkout`, `reset`) keep the default, and `reset --hard` keeps the file, as git does;
  - `carryHeadAgreement` (840): under `'remove'` and a matcher, `removals` also takes `removalsOf` of the stage-0 entries with the bit, outside the matcher (`escapedPathOf`), that HEAD and the target do not agree on and the target lacks.
- EDIT `src/application/primitives/apply-merge-to-worktree.ts`: the clean branch (615) calls `materializeTreeJudging(ctx, …, 'oneway', 'remove')`, keeping only the public result's three fields.
- EDIT `src/application/commands/internal/merge-worktree-write.ts`: `attemptNonConflictTree(ctx, targetTree, headTree)` → `(…, hidden: HiddenDeletions = 'leave')`. octopus-worktree.ts keeps the default.
- EDIT `src/application/commands/merge.ts`: the `trees` of `attemptMaterialiseAndApply` and `materialiseAndApply` gain `readonly hidden: HiddenDeletions`. `'remove'` for a fast-forward (`fastForward`, `squashInto`), the trivial in-index merge and an ort result; `'leave'` for any other strategy: **`-s resolve` and `-s octopus` keep the file in git**, and tsgit matches today. `commitCleanAttempt` knows: `tried.autoMerge` is set for ort alone. It goes through `commitCleanMerge` to its three writes (`attemptSquashInto`, `stopBeforeCommit`, the commit).
- EDIT `test/unit/application/primitives/materialize-tree.test.ts`: block "Given a sparse switch and c skip-worktree in the index, deleted by the target" (2127): `buildFixture`, `flatTree`, `makeIndexEntry`, `indexOf`.
- EDIT `test/integration/sequencer-sparse-cone-writes-interop.test.ts`.

### TDD steps

1. RED interop, `merge`, `cherry-pick` and a fast-forward, no conflict: theirs deletes the edited file, and theirs renames it: git exits 0, **the file is gone, not left untracked**, in index and `status` too. Fails: it stands, untracked.
2. RED unit, `materializeTreeJudging` with `'remove'`: c present and edited → gone, and out of `newIndexEntries`. Fails: it stays. GREEN both source changes; step 1 passes.
3. GUARD unit: `'leave'` → c stays; c inside the patterns → unchanged from today; c absent → no failure; a directory at c → it stays, with its files; HEAD and the target agree on c → it stays.
4. GUARD interop: `merge -s resolve`, theirs deletes the file, the file clean → git keeps it, and so does tsgit. It goes red if `'remove'` reaches every strategy.
5. GUARD interop: the bit set by hand with no sparse checkout, clean merge and pick, deletion and rename → both refuse.

### Gate

```bash
./node_modules/.bin/vitest run test/unit/application/primitives test/unit/application/commands/merge.test.ts test/unit/application/commands/checkout.test.ts test/unit/application/commands/reset.test.ts test/unit/application/commands/internal test/integration/sequencer-sparse-cone-writes-interop.test.ts test/integration/checkout-skip-worktree-interop.test.ts test/integration/merge-octopus-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check src/application/primitives src/application/commands/merge.ts src/application/commands/internal test/unit/application/primitives/materialize-tree.test.ts test/integration/sequencer-sparse-cone-writes-interop.test.ts && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(merge): delete a hidden skip-worktree file the other side deleted`

## Part 20 — cherry-pick, revert and stash twins

### Context

Harness only: every row is green when written; one that is not is a defect of an earlier part, so stop and report.

- EDIT `test/integration/cherry-pick-interop.test.ts`: `writeWork`, `gitCommit`, `configGit`, `headHasBlob`.
- EDIT `test/integration/revert-interop.test.ts`: `writeWork`, `gitCommit`, `configGit`.
- EDIT `test/integration/stash-interop.test.ts`: `writeBoth`, `readBoth`.
- EDIT `test/integration/stash-apply-index-interop.test.ts`: `seed`, `put`.

### TDD steps

All GUARD. Text rows without a driver were green on main too.

1. cherry-pick: binary both ways, text, driver (no marker file), K2 (file and `AUTO_MERGE`). `B644` onto `B755` stops as an empty pick in both tools.
2. cherry-pick, held: binary, modify/delete, two symlinks, A1, distinct types with our link: H3, H5, and H2 but for binary; **L2**: H3 then `cherry-pick --abort`: the edit is lost in both tools, git exits 0.
3. revert: binary both ways, text, driver; held binary and modify/delete: H3, H5.
4. stash `apply` and `pop`: binary, text, driver; held binary and modify/delete: H3, H5. A stashed change that is the mode itself needs a real exec bit: POSIX only.
5. stash `apply --index`: binary, text.

### Gate

```bash
./node_modules/.bin/vitest run test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/stash-interop.test.ts test/integration/stash-apply-index-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check test/integration && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`test(merge): pin mode-only and held paths in cherry-pick, revert and stash`

## Part 21 — rebase twins and document corrections

### Context

The documentation phase, not this part, ticks the backlog and adds the known-divergences row Part 9 names.

- EDIT `test/integration/rebase-interop.test.ts`: a `build…` function beside `buildClean` (371); `writeWork`, `gitCommit`, `configGit`.
- EDIT `test/integration/rebase-merges-interop.test.ts`: a `Shape` beside `twoParentMerge`; `setUp`, `rebaseBoth`, `state`.
- EDIT `docs/use/commands/merge.md`: line 102 says "Every conflicted path is written", wrong since Parts 12, 16 and 17. The refusal paragraphs gain: a file the merge does not change is kept with its edits; git's losses L1, L3 and R-1364 (under `sparse.expectFilesOutsideOfPatterns` a merge deletes an edited skip-worktree file theirs deleted or renamed; write it without the ruling id); an abort can now discard edits the merge let stand (L2); a failed merge rewinds, and an untracked directory standing at a tracked file is deleted (L5). The paragraph on gitlink conflicts gains T1-T5.
- EDIT `docs/use/commands/cherry-pick.md`: line 79 (`skip` and `abort` follow `reset --merge`) and line 91 (the would-overwrite check): the same sentences on L1, L2, L3 and the deleted file.
- EDIT `docs/design/diff-and-merge.md`, section 8: the comment at line 673 leaves the mode-only short-circuit to the caller, and the "invoked iff" comment at 688 does not mention ids. The tree merge settles by id; the merger runs only when no two of the three ids agree.
- EDIT `reports/api.json` if `npm run docs:json` changes it: the pre-push hook checks it.

### TDD steps

1. GUARD rebase: binary both ways, text, driver; H1 for K2 held, upstream and the branch tip holding the same `f`. H2 cannot be reached through `rebase`: tsgit reads every blob for patch ids (out of scope).
2. GUARD rebase-merges: binary as a pick, and as the merge line itself; one driver row.
3. The three documents, then `npm run docs:json`.

### Gate

```bash
./node_modules/.bin/vitest run test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && ./node_modules/.bin/tsc --noEmit -p tsconfig.json && ./node_modules/.bin/biome check test/integration && npm run check:doc-links && npm run check:dead-code && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`docs(merge): describe the conflicted files a merge leaves alone`

## Unit tests rewritten or deleted

| Suite | Tests | Part |
|---|---|---|
| apply-merge-to-worktree: "writeMarkedConflict (direct)" 9, "conflictResultTree" 1 deleted; `survivingPathsOf` 2 adapted | 12 | 1 |
| merge: "materialiseConflictBytes" 15, "writeConflictToTree" 12, non-UTF-8 path 1 | 28 | 2 |
| merge-renames: "collidingSourceMerges" | 1 | 4 |
| find-would-overwrite: "resultModesOf" | 3 | 5 |
| three-way-tree: the gitlink rows | 8 | 6 |
| apply-merge-to-worktree: distinct types, symlink ours; merge-leading-symlink | 2 | 12 |
| find-would-overwrite: "changedPaths displaced file" | 1 | 13 |

The two "removeDisplacedFile" tests the prototype broke fail there only because it renamed the function; ours keeps its name.
