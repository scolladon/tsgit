<!-- cspell:ignore gitlink gitlinks typechange typechanged unmerged renormalize filemask ISREG strcmp -->
# Design — rename-against-type-change

> Brief: backlog 32.109. One side renames `a` to `n`; the other turns `a` into another kind of
> entry. git leaves the other side's entry at `a` and stops on a modify/delete at `n`. tsgit
> carries that entry to `n`.
> Status: draft, self-reviewed ×3. Decision candidates DC1–DC2 open.

## Context

```
base        ours          theirs          git 2.56.1                 tsgit today
a = file    n = file      a = symlink     a = symlink (stage 0)      n = symlink, clean,
                                          n = file (stages 1, 2)     the file's bytes are gone
                                          rc=1, modify/delete
```

Every tree merge but the octopus goes through one seam:

```
merge · pull · virtual base ─┐
cherry-pick · revert · rebase├─> mergeTreeSides ─> detectMergeRenames
rebase -r merge step · stash ┘                 ─> mergeCollidingRenameSources  (stores a source's merge)
                                               ─> mergeEscapedTrees
                                                    applyDirectoryRenames
                                                    applyMergeRenames          (moves entries)
                                                    directoryBlockers, resolvePath (settles each path)
```

`handlerFor` in `src/domain/merge/merge-renames.ts` picks what a rename does. It never compares the
kind of the other side's entry with the kind of the renamed one. So a type change is moved to the
new path as if it were an edit.

git's contract is `process_renames` in `merge-ort.c`:

- `type_changed` is true when the source is not deleted and exactly one of the two entries is a
  regular file: `S_ISREG(other at old) != S_ISREG(renamed at new)`.
- The base moves to the new path. The other side's entry stays at the old path.
- With an entry of the other side already at the new path, git clears `collision`. That entry is
  then the other half of a normal rename.
- Renames run in old-path order, both sides mixed (`STABLE_QSORT`, `strcmp`). Today tsgit runs all
  of ours, then all of theirs.

Then `process_entry` settles the new path with `match_mask` unset. Two shortcuts that tsgit takes at
any path are therefore wrong at a path whose base came from a rename:

- a lone side equal to the base is a modify/delete, not a clean delete;
- two sides of different kinds conflict, even when one equals the base.

Rulings that bind: R-226 (faithful), R-1356, R-1358, R-1361, R-1375. No pinned row contradicts them.
R-1358 covers rename/add sources that did not change type; a type change is no longer one.

## Requirements

1. Every row of the matrix gives git's exit verdict, index stages, files, `AUTO_MERGE` tree,
   `MERGE_MSG` bytes and state files.
2. The rows hold for merge, pull, pull --rebase, cherry-pick, revert, rebase, the `rebase -r` merge
   step, stash apply, stash pop and the inner merge of a virtual base.
3. The result does not depend on which side renames.
4. No signature and no public type changes.

## Design

### Pinned matrix

git 2.56.1, throwaway repositories, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, no
signing, `merge.conflictStyle=merge`. Both tools ran on copies of one repository. Every row ran with
ours renaming and with theirs renaming. Stages are for ours renaming; theirs renaming swaps stages 2
and 3. "Today" is tsgit at 7652ee51. "F" is an eight-line file, "F'" the same with one line edited,
"L" a symlink, "G" a gitlink.

**Type changes** (merge and cherry-pick, both directions, 32 runs: all differ today)

| Base → other side at `a` | Renamed as | git: `a` | git: `n` | Today |
|---|---|---|---|---|
| F → L | F | L stage 0 | F stages 1, 2; modify/delete, rc=1 | clean, `n` = L |
| F → L | F' | L stage 0 | F 1, F' 2; modify/delete | distinct types at `n`, `n~HEAD` |
| F → G | F / F' | G stage 0 | as above | as above |
| L → F | L | F stage 0 | L 1, 2; modify/delete | clean, `n` = F |
| F → L | F, mode 755 | L stage 0 | 644 stage 1, 755 stage 2; modify/delete | distinct types |
| F 755 → L | F 755 | L stage 0 | 755 stages 1, 2; modify/delete | clean, `n` = L |
| G → F | G | F stage 0 | G 1, 2; modify/delete | clean, `n` = F |
| L → G, G → L (not a type change for git) | same | gone | distinct types: `n~HEAD` 1, 2 and `n~side` 3 | clean, `n` = other side |
| G → G' (control) | G | gone | G' | same as git |

For the pure rename git prints `CONFLICT (modify/delete): n deleted in side and modified in HEAD.
Version HEAD of n left in tree.` It prints no rename/delete line. `MERGE_MSG` lists `#	n` only.

**`S_ISREG` or `isSameKind`.** `S_ISREG` decides which handler runs. The L → G row proves it: git
carries the gitlink to `n` and leaves nothing at `a`. With `isSameKind` the gitlink would stay at
`a`. `isSameKind` stays the test for two sides meeting at one path.

**The other side also has an entry at `n`** (`a` becomes L)

| Other side's `n` | Renamed as | git | Today |
|---|---|---|---|
| same bytes / edited / unrelated | F | clean, `n` = other side's | distinct types |
| same bytes, 755 | F | clean, `n` = 755 | distinct types |
| edited apart | F' | clean content merge | distinct types |
| edited on the same line, or unrelated | F' | content conflict, stages 1, 2, 3, labels `HEAD:n` / `side:n` | distinct types |
| L2 | F or F' | distinct types: `n` = L2 stage 3, `n~HEAD` 1, 2 | add/add |
| G | F' | distinct types | distinct types, other stages |
| edited, `a` becomes G | F' | clean content merge | throws `OBJECT_NOT_FOUND`: reads the gitlink as a blob |
| L2, `a` L → F | L | clean, `n` = L2 | distinct types |
| F2, `a` L → F | L | distinct types | add/add |
| L2, `a` L → G | L | git aborts on an assertion | distinct types (see DC2) |

**Directories**

| Case | git | Today |
|---|---|---|
| `a` becomes `a/x` (control) | rename/delete: the source is deleted | same as git |
| other side adds `n/x` | `n/x` stays; `n~HEAD` holds stages 1, 2, pure or edited | pure: throws `WORKING_TREE_DIRTY`; edited: distinct types, or throws |
| rename into `a/n` | `a/n` stages 1, 2; L moves to `a~side` stage 3 | pure: clean |
| directory `d` → `e` holds `d/a`, changed in place to L | `d/a` = L; `e/a` stages 1, 2 | clean |
| rename into `d/n`, other side moved `d` to `e`, pure, `merge.directoryRenames=conflict` | `e/n` stages 1, 2; only `CONFLICT (file location)` | file location, other stages |
| same, edited | `e/n` stages 1, 2; file location and modify/delete | distinct types |
| same, `directoryRenames=true` / `false` | modify/delete at `e/n` / `d/n` | pure: clean |
| renaming side's new `d/a` would land on the source | implicit dir rename refused; `e/a` = L; `e/n` 1, 2 | conflict with an empty list |

**Two renames into `n`** (`a` becomes L on the other side, which renames `b` to `n`)

| Row | Renaming side and `b` | git | Today |
|---|---|---|---|
| T1 | `b` becomes L too | clean; the rename of the last old path gives the base; L at `a` and `b` | clean, `n` = L, both files gone |
| T3 | edits `b` in place | clean: `b`'s merge, then a three-way merge at `n` | distinct types |
| T6 | deletes `b` | rename/delete, `n` stages 1, 2, 3, the file holds the settled blob | distinct types |
| T4 | renames `b` to `m` | rename/rename, `n` unmerged with stages 1, 2, 3 | distinct types at `n` |
| T5 | renames `b` to `m`, all edited | as T4; `b`'s merged content is staged at both `m` and `n` | each side's own content |

T5 has a twin with no type change. T7: `b` splits into `m` and `n` and the `m` side adds `n` with the
same bytes; today `n` resolves, git leaves it unmerged. T8: both edited and `n` unrelated; today the
merged content of `b` is missing from `m` and `n`. Both differ on main. See DC1.

**Work tree** (pure and edited)

| State before the merge | git | Today |
|---|---|---|
| ours renamed, untracked file at `a` | refuses, `a` listed, rc=2, nothing written | pure: merges clean; edited: conflict; no refusal |
| ours renamed, `n` edited, not staged | modify/delete, the edit stays | refuses |
| ours renamed, `n` deleted on disk | modify/delete, `n` stays deleted | clean / distinct types |
| ours renamed, `n` staged | refuses | same |
| theirs renames, untracked `n`, even with the same bytes | refuses | same |
| theirs renames, link at `a` edited or deleted | modify/delete, `a` left alone | refuses / clean |
| theirs renames, `a` is a gitlink with files inside | modify/delete, files left alone | distinct types |

**Options**

| Option | git | Today |
|---|---|---|
| `-X ours`, `-X theirs`, no entry at `n` | still modify/delete | clean / distinct types |
| `-X ours`, `-X theirs`, same line edited at `n` | clean, that side's line | distinct types |
| `-X ours`, `-X theirs`, L2 at `n` | distinct types | clean |
| `-X no-renames` | modify/delete at `a` | same |
| `merge.renormalize=true`, pure or end-of-line-only edit | **clean: `n` is deleted**, `a` = L | clean, `n` = L / distinct types |
| same, edit or mode change | modify/delete | distinct types |
| same, pure, into a directory moved under `directoryRenames=conflict` | file location, `e/n` stages 1, 2 | file location, other stages |

The renormalize delete loses the file. It is git's outcome, so it is copied (D-4).

### Consumers: one fix covers all that reach the seam

| Consumer | Rows run | Today | With the prototype |
|---|---|---|---|
| merge | every row above | differs | same |
| cherry-pick, revert, rebase | type changes, entry at `n`, directories, T4–T6 | differs | same, `REBASE_HEAD` and `rebase-merge/` included (one exception below) |
| `rebase -r`, pick and merge step | type changes, entry at `n` | differs | same, but for dates |
| stash apply, stash pop | type changes to and from a symlink, entry at `n` | differs | same; pop keeps the stash |
| pull, pull --rebase | F → L, pure and edited | differs | same |
| virtual base | type changes, entry at `n`, directories, T1, T4–T8 | differs | same; the base entry stands at `n`, the other side's at `a` |
| octopus | F → L, pure and edited | same | same: it detects no rename |

The exception is `rebase-merge/patch` when a directory stands in the way of a file. It differs with
no rename at all, so it is out of scope.

The prototype was a copy of `src` outside the repository. With it, every row but the abort row and
the out-of-scope rows matched. The merge, distinct-types, rebase, stash, cherry-pick and revert
interop suites passed (2 704 tests). Three unit tests failed; they are listed under Test strategy.

### Change 1 — the rename arm (`merge-renames.ts`)

```ts
/** ort's `type_changed`: exactly one of the two entries is a regular file. */
const changesType = (kept: FlatTreeEntry | undefined, renamed: FlatTreeEntry): boolean =>
  kept !== undefined && isRegular(kept.mode) !== isRegular(renamed.mode);

// handlerFor, after the two arms for a source both sides renamed
if (changesType(moving.other.get(rename.oldPath), renamed)) return moveBase;
```

- `moveBase` is today's `bothRenamedAlike` without `vacated.add`: the base leaves the old path, stands
  at the new one, and `sidePaths` records `{ base: old, ours: new, theirs: new }`.
  `bothRenamedAlike` becomes `vacated.add` plus `moveBase`.
- The other side's entry is not touched. With an entry at the new path, the ordinary three-way merge
  follows.
- `sideCollisions` skips a source for which `changesType` holds. Without that the gitlink row still
  reads a gitlink as a blob.
- `applyMergeRenames` applies both sides' renames in old-path order (`sortByPath`). T1 needs it.

### Change 2 — settling a path whose base came from a rename (`three-way-tree.ts`)

`renamed.sidePaths` already names exactly these paths. Two rules read it:

```
sides of different kinds            -> distinct types, before the "one side unchanged" shortcuts
a lone side equal to the base       -> modify/delete, unless renormalize is on
   ... and renormalize is on,
       but the path has a conflict  -> still a conflict (git's `path_conflict`)
```

- The first rule goes at the top of `resolveBothPresent`. It also settles L → G and G → L.
- The second goes in `resolveOneSideAbsent`, through one predicate `keepsUnchanged(path)` on
  `PathScope`.
- `directoryBlockers` takes the same predicate. Otherwise a pure rename into `a/n` does not count as
  a directory at `a`.

### Change 3 — a conflict recorded on the path (`path_conflict`)

`RenamedMergeInput` gains `pathConflicts: ReadonlyMap<FilePath, 'rename-delete' | 'rename-rename'>`.
`planTreeMerge` joins it with today's `fileLocations` (type `file-location`). `asFileLocation` takes
the type and becomes `asPathConflict`.

- `renameAdd` records `rename-delete` when the source is deleted. Without it T6 would turn from a
  conflict into a clean merge. That would be a regression made by change 1.
- An outcome that settled clean becomes a conflict of that type. It holds every side's id and mode,
  and the settled blob in `mergedId`.
- An unchanged lone side at a `file-location` path keeps the type `file-location`, as git prints no
  modify/delete line for it. An edited one is `modify-delete`.
- `virtual-ancestor.ts`: the `rename-delete` and `rename-rename` settlers use `mergedId` first. The
  virtual T4 row needs it.

### Change 4 — a split rename whose destination is taken (DC1)

```
b -> m (ours), b -> n (theirs), ours also has n

today                          git
m = ours' b                    m = merge of b
n = add/add(ours n, theirs b)  n = merge at n of (ours n, merge of b), never clean
```

- `renameRename` records `rename-rename` at a destination the opposite side holds (T4, T7).
- The merged content of `b` must be stored before the merge at `n`, as a rename/add source is today.
  `collidingSourceMerges` also lists these splits, and `mergeCollidingRenameSources` hands the result
  to both renames as `mergedSource`. Two ids that settle need no content merge. A binary conflict
  that keeps ours leaves each side as it is, as `isOursUntouched` does now.
- Eight more rows pin it: both destinations taken, a content conflict, a binary, a mode-only change.

### Size

The prototype adds 66 production lines for changes 1 to 3 and 40 for change 4, before formatting. Files: `merge-renames.ts`, `three-way-tree.ts`, `file-directory.ts`,
`virtual-ancestor.ts`, and for change 4 `merge-colliding-rename-sources.ts`.

### Folded beside the brief

| Row | Why it belongs here | Size |
|---|---|---|
| L → G and G → L | same rule as a symlink at `n`, which the brief needs | 0 lines |
| renames in old-path order | T1 | about 5 lines |
| T6, file location with renormalize | change 1 would leave them wrong | change 3 |
| T4, T5, T7, T8 | DC1 | change 4 |

### Breaking verdict

- Return shapes and public types: **none**. `ConflictType` and `MergeConflict` keep their members.
  `RenamedMergeInput` and `applyMergeRenames` are not exported from the package.
- Returned values change inside the union: `distinct-types` or a clean result becomes
  `modify-delete`, `content`, or clean. D-6 makes that a plain `fix:`.
- One row trips D-3: ours renamed, an untracked file stands at `a`. `merge.run` returns today and
  will throw `WORKING_TREE_DIRTY`, as git refuses. D-3 says such a commit is breaking.
- So the rules already in force give **`fix(merge)!:`**, for that row alone. No decision is needed.

### Cost

The sort and the kind test run per detected rename, never per path. The two rules in change 2 add one
`Map.has` per path that has both sides changed, or one side missing.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC1 | A split rename (`b` to `m` and to `n`) whose destination the other side already holds: T4, T5, and the twins T7, T8 that differ with no type change | (a) fold change 4 whole, as its own part; (b) record the path conflict only: T4 turns right, T5, T7, T8 stay wrong; (c) leave `renameRename` alone: all four stay wrong | (a) | D-2: T4 and T5 are type-change rows, and half a fix leaves them red. (b) edits `renameRename`, so D-5 then asks for T8 too. The cost is about 40 lines in a run sized S. (c) is the choice that keeps the run S |
| DC2 | L → G with a symlink added at `n`: the pinned git 2.56.1 build aborts on an assertion in `handle_content_merge` and merges nothing | (a) keep today's distinct-types conflict, record the case in the ledger; (b) refuse the merge with an error | (a) | There is no git outcome to copy. The conflict loses nothing |

## Parts

Each part is one red-to-green slice. Line numbers are at 7652ee51.

**P1 — type change, changes 1 and 2.**
- `src/domain/merge/merge-renames.ts`: `handlerFor(moving, rename): RenameHandler` (201),
  `bothRenamedAlike(moving, rename, original): void` (217), `applyMergeRenames(base, ours, theirs,
  renames): RenamedMergeInput` (247), `sideCollisions(trees, renames): CollidingSourceMerge[]` (325).
- `src/domain/merge/three-way-tree.ts`: `resolveOneSideAbsent(path, base, present, which,
  blobUnchanged)` (155), `resolveBothPresent(path, base, our, their, contentMerger, scope)` (297),
  `PathScope` (578), `resolveSoleSide` (619), `mergeTrees` (795).
- `src/domain/merge/file-directory.ts`: `directoryBlockers(rows): DirectoryBlockers`, `isKept`.
- Helpers: `kindOf`, `isSameKind` (`src/domain/diff/mode-kind.ts`), `sortByPath`
  (`src/domain/diff/path-compare.ts`).
- Change 2 is needed for change 1 to be right. A pure rename alone would delete `n`.

**P2 — path conflicts, change 3.**
- `merge-renames.ts`: `renameAdd` (142), `RenamedMergeInput`, `Moving`, `sharedMoving`.
- `three-way-tree.ts`: `asFileLocation(outcome, path, entries)` (655), `planTreeMerge` (833),
  `resolvePaths` (857).
- `src/domain/merge/virtual-ancestor.ts`: `SETTLERS`, `settleRenameRename`, `settleBase`.
- The comments on `MergeConflict.mergedId` and `mergedMode` in `merge-types.ts` name the conflicts
  that carry them; add the two types.
- Ship P1 and P2 in one change: P1 alone makes T6 merge clean.

**P3 — taken split, change 4 (DC1).**
- `merge-renames.ts`: `renameRename` (162), `recordSplit` (182), `collidingSourceMerges` (344),
  `CollidingSourceMerge`, `MergeRename.mergedSource`.
- `src/application/primitives/merge-colliding-rename-sources.ts`: `mergeSource`,
  `mergeCollidingRenameSources(ctx, trees, renames, contentMerger)`.

**P4 — interop per consumer.** Extend `test/integration/merge-twin-fixtures.ts`, which builds
histories by blob and mode, and `test/integration/merge-renames-interop.test.ts` (`buildScenario`,
`copyOf`, `snapshot`, `autoMergeOf`).

## Test strategy

- **Unit, `test/unit/domain/merge/merge-renames.test.ts`.** One test per side of `changesType`:
  file to link, link to file, link to gitlink (no), source deleted, source renamed by both. Each with
  and without an entry at the new path. Old-path order with two renames into one path, in both orders.
- **Two unit tests change verdict.** Lines 697 and 721, "the other side turned a source into a
  symlink …", pin that the source is content-merged. They must expect an empty list.
- **Property, `merge-renames.properties.test.ts`.** Its expected value lists every field, so it gains
  `pathConflicts`. Add the symlink mode to its entry generator. "The moved trees swap too" then covers
  the old-path order.
- **Unit, `three-way-tree.test.ts`, `file-directory.test.ts`, `virtual-ancestor.test.ts`.** Each rule
  of change 2 alone, with and without renormalize, with and without a file location; each settler with
  `mergedId`.
- **Interop.** Every matrix row for `merge`, in both directions. For each other consumer: the pure and
  edited F → L rows, an entry at `n`, and T6. Compare verdict, stages, files, `AUTO_MERGE`,
  `MERGE_MSG` and the state files. The virtual base is read through stage 1 of the outer merge.
- **Platforms.** Symlink files and mode changes skip on Windows. Gitlinks go in by `update-index
  --cacheinfo`. `rebase -r` rows need a pinned clock.

## Out of scope

- **A rename whose source is deleted, with a directory at its new path.** `renameDelete` forces its
  conflict and skips the directory check, so tsgit throws. It differs with no type change, and
  `renameDelete` is not edited.
- **`rebase-merge/patch` beside a file/directory conflict.** git leaves the blocked path out of the
  patch; tsgit writes it. It differs with no rename.
- **Rename detection.** git and tsgit paired the same renames in every row.
