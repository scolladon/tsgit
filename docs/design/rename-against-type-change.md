<!-- cspell:ignore gitlink gitlinks typechange typechanged unmerged renormalize filemask ISREG strcmp -->
# Design — rename-against-type-change

> Brief: backlog 32.109. One side renames `a` to `n`; the other turns `a` into another kind of
> entry. git leaves the other side's entry at `a` and stops on a modify/delete at `n`. tsgit
> carries that entry to `n`.
> Status: accepted. The candidates are settled by R-1390 to R-1394. Two rulings widen
> the brief to a renamed file blocked by a directory: its source deleted (R-1391, change 5), or still
> held by both sides (R-1394, change 6).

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

A third gap sits beside them. tsgit settles a rename/delete and a rename/rename(1to2) as *forced*
conflicts, which skip the directory check every other path gets. git has no such shortcut: both go
through the directory check of `process_entry`.

A fourth gap is next to it. A path both sides hold never meets the directory check either:
`resolveBothPresent` does not read `blockers`. A rename makes that possible. It carries the other
side's `a` to `n`, where that side also has `n/x`.

Rulings that bind: R-226 (faithful), R-1356, R-1358, R-1361, R-1375, R-1390 to R-1394. No pinned row
contradicts them.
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
| L2, `a` L → G | L | git aborts on an assertion | distinct types, kept (R-1392) |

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
merged content of `b` is missing from `m` and `n`. Both differ on main. Change 4 settles them (R-1390).

**Forced conflicts beside a directory** (R-1391; no type change; 72 runs, 46 differ today)

"Label" is `HEAD` when ours renames, the merged branch when theirs does.

| Row | Renaming side / other side | git | Today |
|---|---|---|---|
| K1 | `a` → `n`, pure / deletes `a`, adds `n/x` | `n/x` stays; `n~HEAD` holds stages 1, 2; rc=1 | throws: `NOT_A_DIRECTORY` (ours renames) or `WORKING_TREE_DIRTY` (theirs renames) |
| K2, K3 | same, edited / mode 755 | same; stage 2 is the edit / 755 | throws |
| K4, K5 | same, `a` is a symlink / a gitlink | same | throws |
| K6 | `a` → `d/n`, pure / deletes `a`, adds a file `d` | `d/n` stages 1, 2; the file moves to `d~side`, stage 3 | throws |
| K7 | same, edited | same | same as git |
| K8 | `a` → `a/n` / `a` becomes `a/x` | rename/delete at `a/n`; nothing moves | same as git |
| K9 | K2 with `n~HEAD` already tracked | the file goes to `n~HEAD_0` | throws |
| K10 | K2, but `n/x` is old and the renaming side deleted it | no directory is left; stages 1, 2 at `n` | same as git |
| K11 | K10, the other side edited `n/x` | modify/delete at `n/x`; file at `n~HEAD` | throws |
| R1, R2 | `a` → `d/n` / renames `d` to `e`, deletes `a`, adds `e/n/x`; `directoryRenames=conflict` or `true` | `e/n~HEAD` stages 1, 2 | throws |
| R1, R2 | same, `false` | rename/delete at `d/n` | same as git |
| S1 | `a` → `n` / `a` → `m`, adds `n/x` | stage 1 at `a`, 3 at `m`, 2 at `n~HEAD` | throws |
| S2, S3 | S1, both edited, clean / conflicting | the merged content is at both `m` and `n~HEAD`, markers included | throws |
| S4 | both destinations blocked | `n~HEAD` and `m~side` | throws |
| S5 | split into `n` and `m`, one side adds `a/x` | **no stage 1 at `a`**; `MERGE_MSG` omits `a` | stage 1 at `a` beside `a/x` |
| S6 | `a` → `d/n` / `a` → `m`, adds a file `d` | `d~side` stage 3 | same as git |
| S7, S8 | split into `a/n` and `m`, pure / edited | no stage 1 at `a` | stage 1 at `a` |

`merge.renormalize=true` changes nothing in K1 and K2. A rename/delete never becomes a clean delete.

| Work tree before K1 or K2 | git | Today |
|---|---|---|
| ours renamed, `n` edited | refuses, lists `n`, rc=2 | same |
| ours renamed, untracked `n~HEAD`, a file or a directory with files | refuses, lists `n~HEAD`, rc=2 | same |
| theirs renames, untracked `n~side` | refuses, lists `n~side`, rc=2 | refuses, but lists `n` |
| theirs renames, `n/x` edited or an untracked `n/y` | conflict at `n~side`; the local file is left alone | refuses |

**A live rename beside a directory** (R-1394)

One side renames `a` to `n`. The other keeps `a`, changed, and adds `n/x`. `n/x` stays at stage 0 and
every row but B12 stops with rc=1. Stages are for ours renaming. When theirs renames, the one clean
stage is 3 and the file is `n~side`. "Clean" means the content merged: git then keeps **one stage
only**, the renaming side's, with the merged blob and mode.

| Row | Renaming side / other side at `a` | git at `n~HEAD` | Today |
|---|---|---|---|
| B1 | edit / edit elsewhere | stage 2 only, merged content | throws |
| B2 | edit / edit on the same line | stages 1, 2, 3; markers `HEAD:n` and `side:a` | throws |
| B3 | pure / edit | stage 2 = the other side's edit | throws |
| B4 | both make the same edit | stage 2 | throws |
| B5 | pure / mode 755; 755 / edit; edit / edit and 755 | stage 2, mode 755 | throws |
| B6 | edit / same line and 755 | stages 1, 2, 3, each side's own mode | throws |
| B7 | binary, both edited / one edited | stages 1, 2, 3, ours' bytes in the file / stage 2 | throws |
| B8 | pure symlink / new target | stage 2 = the new target | throws |
| B9 | L / G, or G / L | distinct types: `n~HEAD~HEAD` stages 1, 2 and `n~HEAD~side` stage 3 | throws, or merges **clean** |
| B10 | G / another commit | stage 2 = the other commit | merges **clean** |
| B11 | edit / unchanged | stage 2 | same as git |
| B12 | `n/x` is old and the renaming side deleted it | clean merge at `n`, rc=0 | same as git |
| B13 | B12, the other side edited `n/x` | modify/delete at `n/x`; B1 at `n~HEAD` | throws |
| B14 | `n~HEAD` is tracked, B1 / B2 | `n~HEAD_0` | throws |
| B15 | rename into `d/n` / edit, adds a file `d` | `d/n` clean, `d~side` stage 3 | same as git |
| B16 | edit / edit, and a rename of its own puts `n/y` there | as B1 | throws |
| B17 | F / L, pure or edited (type change) | L at `a`; `n~HEAD` stages 1, 2 | throws, or distinct types |
| B18 | rename into `d/n` / moves `d` to `e`, has `e/n/x`; `directoryRenames=conflict` or `true` | B1, B2, B3 at `e/n~HEAD`; a file location adds no stage | throws, or file location at `e/n` |
| B19 | B2 with `-X ours` / `-X theirs` | stage 2 = ours' line / theirs' line | throws |
| B20 | B7 with `-X ours` / `-X theirs` | stage 2 = that side's blob | throws |
| B21 | B9 with `-X` | as B9 | throws, or merges **clean** |
| B22 | B1, B2, B3 and an end-of-line edit, `merge.renormalize=true` | as without it | throws |
| B23 | `.gitattributes`: `/n merge=union` / `/n~* merge=union` on B2 | conflict / clean union | throws |

B23 shows that git looks attributes up at the **moved** path. The markers still carry the paths the
sides had (B2), and the width and style are the usual ones (`diff3` checked).

Not reachable: an add/add or a rename/add at a blocked path, and a type change whose other side has
its own entry at `n`. Each needs one side to hold both `n` and `n/x`. Two edits of a symlink are not
paired as a rename, so git gives a modify/delete at `a` and a one-sided `n~HEAD`, as tsgit does.

| Work tree before B1, B2 or B9 | git | Today |
|---|---|---|
| ours renamed, `n` edited (B1, B2) | refuses, lists `n` | same |
| ours renamed, `n` deleted on disk | conflict at `n~HEAD` | throws / clean for B9 |
| theirs renames, `a` edited (B1, B2) | refuses, lists `a` | same |
| untracked `n~<label>`, a file or a directory with files; not B9, whose file goes to `n~HEAD~HEAD` and which git answers with a conflict | refuses, lists it | fails over `n` or `n/x` instead |
| theirs renames, `n/x` edited or an untracked `n/y` | conflict at `n~side`; the local file is left alone | refuses / clean for B9 |
| B10, untracked `n~<label>` | refuses, lists it | merges clean |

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
| cherry-pick, revert, rebase, `rebase -r` pick, stash apply, stash pop | K1, K2, K6, S1, S2, S3, S8 | all differ | same, the one exception aside |
| virtual base | the same seven rows | 24 of 42 runs differ | same; K1 and K2 park the base entry at `n~Temporary merge branch N`, S2 and S3 the merged content |
| cherry-pick, revert, rebase, `rebase -r` pick, stash apply, stash pop | B1, B2, B3 | all differ | same, the one exception aside |
| virtual base | B1, B2, B3, B5, B7, B9 | 24 of 36 runs differ | same; the merged content, markers included, is parked at `n~Temporary merge branch N`; B9 parks the base entry there |
| octopus | F → L, pure and edited | same | same: it detects no rename |

The exception is `rebase-merge/patch` when a directory stands in the way of a file. It differs with
no rename at all, so it is out of scope.

The prototype was a copy of `src` outside the repository. With changes 1 to 6, every merge row above
matched but the abort row (R-1392). All earlier rows ran again: none regressed, and the rename/delete
control beside `n/x` turned right. The merge, distinct-types, rebase, stash, cherry-pick,
revert, pull and auto-merge interop suites passed (44 files, 2 813 tests). Three unit tests failed;
they are listed under Test strategy.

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

### Change 4 — a split rename whose destination is taken (R-1390)

```
b -> m (ours), b -> n (theirs), ours also has n

today                          git
m = ours' b                    m = merge of b
n = add/add(ours n, theirs b)  n = merge at n of (ours n, merge of b), never clean
```

- `renameRename` records `rename-rename` at a destination the opposite side holds (T4, T7). This line
  ships in P2 with the rest of the path conflicts.
- The merged content of `b` must be stored before the merge at `n`, as a rename/add source is today.
  `takenSplits`, a separate internal function of `merge-renames.ts`, lists these splits next to
  `collidingSourceMerges`, and `mergeCollidingRenameSources` hands the result to both renames as
  `mergedSource`. Two ids that settle need no content merge. A binary conflict
  that keeps ours leaves each side as it is, as `isOursUntouched` does now.
- Eight more rows pin it: both destinations taken, a content conflict, a binary, a mode-only change.

### Change 5 — forced conflicts meet the directory check (R-1391)

`resolvePaths` turns a forced conflict straight into an outcome. It now asks `scope.blockers` first:

```
forced conflict at p                       no directory at p     directory at p
holds one side (rename/delete, a split)    as today              file-directory, moved to p~<label>
holds the base alone (a split's source)    as today              dropped: no stage 1
```

- **Blocked file.** The outcome is a `file-directory` conflict at `n`, with `ourPath` or `theirPath`,
  and `basePath` when there is a base. A modify/delete beside a directory is already reported this way
  by `stepAside`. `fileDirectoryConflict` is reused, so `uniquePath` gives the `_0` suffix of K9.
- **Blocked source.** git clears the file mask of a base-only path when a directory stands there.
- **Blocking file.** A pure rename/delete at `d/n` equals its base, so `isKept` says it leaves no
  directory. `directoryBlockers` takes a predicate that also keeps `rename-delete` paths (K6).
- **Merged content.** A split's content can be bytes (S2, S3). The conflict keeps its
  `conflictContent`. `stageSplitRenameBlobs` writes it for `file-directory` too, and
  `settleFileDirectory` uses it in a virtual base.

Rename/delete and rename/rename(1to2) share one root cause and one seam, so one fix covers both. It
does not depend on changes 1 to 4: alone on main, it matches all 72 runs of the new table.

### Change 6 — a live rename meets the directory check (R-1394)

`resolvePaths` handles a path where both sides hold an entry and `scope.blockers` has the path:

```
moved = uniquePath(n, label of the renaming side)      n~HEAD
settle the same three entries at `moved`               resolvePath, as for any path
   settled clean  -> file-directory at n: one side id = merged blob, its mode, <side>Path = moved
   conflict       -> that conflict, whose path is `moved`, plus `resolved-deleted` at n
```

- **Which side.** The renaming side is the one whose `sidePaths` entry is the path itself. git takes
  the side with no directory (`df_file_index`), and that is the same side.
- **Settling at the moved path** gives git's attribute lookup (B23) and git's second suffix
  (`n~HEAD~side`, B9) with no extra code. The merger gets the `sidePaths` of `n`, so the marker
  labels do not change.
- **The type rule of change 2** holds there too: B9 is distinct types even when one side is pure.
- **Clean content** is the `clean_merge && df_conflict` arm of `process_entry`: the file mask shrinks
  to one side. Bytes travel as `conflictContent`, as in change 5, and the same writer stores them.
- **`path`.** A conflict that stays in conflict reports `n~HEAD`, where its stages and file are. git
  names the same path in its message. A clean one reports `n` with `ourPath` or `theirPath`, as every
  `file-directory` conflict does.
- **No public type changes.** Both shapes exist today.

### Size

Shipped, in `src`: 704 lines added and 151 removed over 11 files (the prototype's 159 added and 25
removed covered changes 1 to 6 only; the review rulings below account for the rest). Files:
`merge-renames.ts`, `three-way-tree.ts`, `directory-renames.ts`, `file-directory.ts`,
`virtual-ancestor.ts`, `merge-types.ts`, `merge-colliding-rename-sources.ts`, `split-rename-blobs.ts`,
`detect-merge-renames.ts`, `build-content-merger.ts`, `find-would-overwrite.ts`.

### Folded beside the brief

| Row | Why it belongs here | Size |
|---|---|---|
| L → G and G → L | same rule as a symlink at `n`, which the brief needs | 0 lines |
| renames in old-path order | T1 | about 5 lines |
| T6, file location with renormalize | change 1 would leave them wrong | change 3 |
| T4, T5, T7, T8 | R-1390 | change 4 |
| K1 to K11, R1, R2 | R-1391 | change 5 |
| S1 to S8 | same root cause as K1: a forced conflict skips the directory check | change 5 |
| B1 to B23 | R-1394: the same check, missed by a path both sides hold | change 6 |

### Breaking verdict

- Return shapes and public types: **none**. `ConflictType` and `MergeConflict` keep their members.
  `RenamedMergeInput` and `applyMergeRenames` are not exported from the package.
- Returned values change inside the union: `distinct-types` or a clean result becomes
  `modify-delete`, `content`, or clean. D-6 makes that a plain `fix:`.
- One row trips D-3: ours renamed, an untracked file stands at `a`. `merge.run` returns today and
  will throw `WORKING_TREE_DIRTY`, as git refuses. D-3 says such a commit is breaking.
- So the commit that brings change 1 is **`fix(merge)!:`** (R-1393), for that row.
- Change 6 trips D-3 too: B10 with an untracked `n~<label>` merges today and will throw, as git
  refuses. Its commit is **`fix(merge)!:`** as well. D-3 decides it, so no ruling is needed.
- Change 5 adds no refusal in any pinned row. It replaces throws with conflicts, and
  `rename-delete` or `rename-rename` with `file-directory`. Under D-6 it is a plain `fix:`.

### Cost

The sort and the kind test run per detected rename, never per path. The two rules in change 2 add one
`Map.has` per path that has both sides changed, or one side missing.

## Decision candidates

All settled. None is open.

| # | Choice | Settled as | Ruling |
|---|---|---|---|
| DC1 | A split rename whose destination the other side holds (T4, T5, T7, T8) | (a) fold change 4 whole | R-1390 |
| — | A rename/delete blocked by a directory, which the draft left out | fold it: change 5 | R-1391 |
| DC2 | L → G with a symlink added at `n`: git 2.56.1 aborts on an assertion in `handle_content_merge` | (a) keep the distinct-types conflict, record it in `docs/known-divergences.md` | R-1392 |
| — | A live rename blocked by a directory, which the second draft left out | fold it: change 6 | R-1394 |
| — | An untracked file at the path our rename left | refuse with `WORKING_TREE_DIRTY`; the commit is breaking | R-1393 |

## Parts

Each part is one red-to-green slice, one atomic commit, and leaves the tree green. Each carries its
own unit tests and its interop rows for every consumer. Line numbers are at 7652ee51.

```
P1 directory check          alone; P3 extends its predicate
P2 recorded path conflicts  alone
P3 type change              after P2: without it, T6 would merge clean
P4 taken split              after P3: its rows T4 and T5 are type changes
P5 live rename beside a     after P1 and P3: P1 stores and settles a file-directory conflict that
   directory                holds bytes, P3 brings the type rule B9 needs; free of P4
```

The draft shipped the type change first. That made T6 merge clean until the next part. P2 now comes
before it.

**P1 — forced conflicts meet the directory check (change 5).** `fix(merge):`
- Red: K1 (pure, `n/x`), both directions, throws.
- `src/domain/merge/three-way-tree.ts`: `fileDirectoryConflict(path, base, present, which, scope):
  MergeOutcome` (587), `uniquePath(reserved, base, label)` (333), `mergeTrees` (795, the `blockers`
  field), `resolvePaths(plan, forcedConflicts, merger, scope)` (857, the `forced !== undefined` arm).
- `src/domain/merge/file-directory.ts`: `directoryBlockers(rows): DirectoryBlockers` (40) gains the
  predicate; `isKept` (29) stays.
- `src/application/primitives/internal/split-rename-blobs.ts`: `stageSplitRenameBlobs` type filter.
- `src/domain/merge/virtual-ancestor.ts`: `settleFileDirectory`.
- `src/domain/merge/merge-types.ts`: the comments on `ourPath`, `theirPath` and `basePath` say
  "`distinct-types` only"; add `file-directory`.
- Interop: `test/integration/merge-file-directory-rename-interop.test.ts`, and
  `test/integration/merge-virtual-base-settle-interop.test.ts` for the virtual base.

**P2 — a path conflict outlives a clean result (change 3, without the file-location rule).** `fix(merge):`
- Red, interop: T7. `n` resolves today; git leaves it unmerged and lists it in `MERGE_MSG`. This part
  turns the verdict at `n`. `m` keeps its own content until P4, so the row asserts `n` and
  `MERGE_MSG` here, and the whole state in P4.
- Red, unit: `mergeTrees` given the rename `a` → `n`, with `a` deleted and the same blob at `n` on the
  other side, returns no conflict today; it must return `rename-delete`. A twin run cannot show it:
  with those trees both tools stay clean. T6 shows it in P3.
- `src/domain/merge/merge-renames.ts`: `renameAdd(moving, rename, original): void` (142),
  `renameRename` (162, `forceUnlessAdded`),
  `RenamedMergeInput`, `Moving`, `Shared`, `sharedMoving`, `applyMergeRenames` (247).
- `three-way-tree.ts`: `asFileLocation(outcome, path, entries)` (655) becomes `asPathConflict`,
  `TreeMergePlan`, `planTreeMerge` (833), `resolvePaths` (857).
- `virtual-ancestor.ts`: `SETTLERS['rename-delete']` and `settleRenameRename` use `mergedId` first.
- The comments on `MergeConflict.mergedId` and `mergedMode` in `merge-types.ts` name the conflicts
  that carry them; add `rename-delete` and `rename-rename`.
- `test/unit/domain/merge/merge-renames.properties.test.ts`: the expected value lists every field, so
  it gains `pathConflicts`.

**P3 — type change (changes 1 and 2, and change 3's file-location rule).** `fix(merge)!:`
- Red: F → L, pure, both directions.
- `merge-renames.ts`: `handlerFor(moving, rename): RenameHandler` (201), `bothRenamedAlike(moving,
  rename, original): void` (217), `applyMergeRenames(base, ours, theirs, renames): RenamedMergeInput`
  (247), `sideCollisions(trees, renames): CollidingSourceMerge[]` (325).
- `three-way-tree.ts`: `resolveOneSideAbsent(path, base, present, which, blobUnchanged)` (155),
  `resolveBothPresent(path, base, our, their, contentMerger, scope)` (297), `PathScope` (578),
  `resolveSoleSide` (619), `asPathConflict`, `mergeTrees` (795).
- The predicate P1 gave `directoryBlockers` also keeps an unchanged renamed path.
- Helpers: `kindOf`, `isSameKind` (`src/domain/diff/mode-kind.ts`), `sortByPath`
  (`src/domain/diff/path-compare.ts`).
- Changes 1 and 2 cannot be split. With change 1 alone a pure rename deletes `n`.
- The two unit tests that change verdict (see Test strategy) change here.
- `docs/known-divergences.md` gains the abort row (R-1392).

**P4 — taken split (change 4).** `fix(merge):`
- Red: the whole state of T7, then T8 and T5. T4 already matches after P3 and stays green.
- `merge-renames.ts`: `renameRename` (162), `recordSplit` (182), `collidingSourceMerges` (344),
  `takenSplits`, `CollidingSourceMerge`, `MergeRename.mergedSource`.
- `src/application/primitives/merge-colliding-rename-sources.ts`: `mergeSource`,
  `mergeCollidingRenameSources(ctx, trees, renames, contentMerger)`.

**P5 — a live rename beside a directory (change 6).** `fix(merge)!:`
- Red: B1 and B2, both directions, throw.
- `three-way-tree.ts`: `resolvePaths` (857) gains the arm; a new `resolveBlockedPair` next to
  `fileDirectoryConflict` (587); `resolvePath` (633) is reused with the moved path; `uniquePath`
  (333); `sideIdsAt`; `PathScope` (578), for the type rule at the moved path. `withSidePaths` looks
  paths up by `ctx.path`, so the new function passes `sidePaths` itself.
- `SidePaths` comes from `merge-renames.ts`. No change there, nor in `split-rename-blobs.ts` and
  `virtual-ancestor.ts`: P1 did both.
- It is last because P1 and P3 come first and nothing depends on it. It is not merged into P1: P1
  would then need P3's type rule.
- Interop: `merge-file-directory-rename-interop.test.ts`, whose header comment covers the mirror case
  (B15).

**Fixtures.** Extend `test/integration/merge-twin-fixtures.ts`, which builds histories by blob and
mode, and `test/integration/merge-renames-interop.test.ts` (`buildScenario`, `copyOf`, `snapshot`,
`autoMergeOf`).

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
- **Unit, change 5.** `three-way-tree.test.ts`: each side blocked alone, with and without a base; a
  base-only path with and without a directory; a taken `n~<label>`; a split holding an id and one
  holding bytes. `file-directory.test.ts`: the predicate alone keeps a path. `virtual-ancestor.test.ts`:
  `settleFileDirectory` with bytes, from each side.
- **Unit, change 6.** `three-way-tree.test.ts`: clean by id, clean by bytes, content conflict, mode
  clash, distinct types, each from each side; the merger sees the moved `path` and the old
  `sidePaths`; a directory that merges away leaves `n` alone; a taken `n~<label>`.
- **Interop.** Every matrix row for `merge`, in both directions. For each other consumer: the pure and
  edited F → L rows, an entry at `n`, T6, K1, K6, S2, S8, B1 and B2. Compare verdict,
  stages, files, `AUTO_MERGE`, `MERGE_MSG` and the state files. The virtual base is read through stage 1 of the outer merge.
- **Platforms.** Symlink files and mode changes skip on Windows. Gitlinks go in by `update-index
  --cacheinfo`. `rebase -r` rows need a pinned clock.

## Added in review

- R-1395: a rename source is content-merged for a taken destination on the trees directory renames
  already moved (`merge-colliding-rename-sources.ts` runs `applyDirectoryRenames` first).
- R-1396: a conflict in a file both sides renamed to one path labels its markers without a path
  (`build-content-merger.ts`). The marker-label divergence of B18 is gone.
- R-1397: a rename destination both sides held alike takes our stage with no content merge: clean for
  a rename/add, still in conflict for a split rename.
- R-1398: two conflicting symlinks in the inner merge of a virtual base settle to the base
  (`virtual-ancestor.ts`).
- R-1399: a directory rename leaves an addition where it is and stops the merge when a directory
  stands at its new path (`directory-renames.ts`).
- R-1400: a file a directory rename sends back to its own old path moves there as a file location
  conflict, instead of counting its source as in the way.
- R-1401: the moved name `<path>~<label>` avoids every file and directory of the three trees, as git's
  `unique_path` does, so it never lands on a tracked directory.
- R-1402: an untracked file standing where our side renamed or deleted a path refuses the merge,
  cherry-pick or stash apply that would put something else there, instead of being removed
  (`find-would-overwrite.ts`). Breaking.

## Out of scope

- **`rebase-merge/patch` beside a file/directory conflict.** git leaves the blocked path out of the
  patch; tsgit writes it. It differs with no rename.
- **Rename detection.** git and tsgit paired the same renames in every row.
