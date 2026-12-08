# Design — merge a mode-only side

> Brief: backlog 32.43 — a path whose mode changed on one side and whose content changed on the
> other must merge as git's ort merges it: blob id and mode resolved separately, with no content
> merge and no driver call when the blob ids settle the content.
> Status: revised against R-1356–R-1362; one decision open (DC8)

## Context

`mergeTrees` (`src/domain/merge/three-way-tree.ts`) resolves every path of every ort-style merge.
Two call sites reach it, both through `mergeEscapedTrees`:

| Call site | Commands |
|---|---|
| `src/application/commands/merge.ts` `computeMergeTreeResult` | `merge`, `pull` (`ort`, `recursive`, `subtree`) |
| `src/application/primitives/apply-merge-to-worktree.ts` `applyMergeToWorktree` | `cherry-pick`, `revert`, `rebase`, `rebase --rebase-merges`, `stash apply`/`pop`, merge and rebase autostash |

`resolveBothPresent` settles a path without merging only when a side equals the base in id **and**
mode (`entriesEqual`). A side that changed only its mode therefore reaches the `ContentMerger`,
which:

- conflicts on a binary file, or under `-merge` / `merge=binary` (`mergeBinary` never compares bytes);
- takes the wrong blob for a binary file under `-X ours` / `-X theirs`;
- runs the external merge driver, and dies if the driver has no command;
- applies renormalization to the result;
- reads blobs git never reads.

Plain text merges right today, because `mergeContent` compares the bytes itself.

git's `handle_content_merge` does, in order, once both sides have the same file type:

1. `merge_modes`: `ours == theirs` or `ours == base` → theirs' mode; else ours' mode, **clean only
   when theirs equals the base's mode**.
2. Trivial oid merge: `ours == theirs` or `ours == base` → theirs' oid; `theirs == base` → ours' oid.
3. Only then a content, symlink or submodule merge.

Step 2 precedes the `two_way` (base of another type) handling. Section *Pinned matrix* confirms it.

The same rule already exists in this codebase in three copies: `splitContent` + `splitMode`
(rename/rename 1to2) and `resolveMode` in `three-way-tree.ts`, `threeWayMode` in
`merge-renames.ts`.

Constraints: R-226 (faithfulness), R-947 (ort rename detection), R-956 (renormalization covers every
ort consumer — unchanged: a path settled by id has no content merge to renormalize, as in git),
DOCTRINE D-2 and D-5 (fold whole, however rare the state), D-6 (a verdict change ships as `fix(merge):` without `!`).

## Requirements

1. When both sides hold the same kind of entry and two of the three blob ids agree as in step 2, the
   content is that id. No `ContentMerger` call, so no blob read, no driver, no renormalization, no
   merge-config refusal.
2. The mode is ort's. It is unclean only when the sides' modes differ from each other and both from
   the base's — reachable only with no base, or a base of another kind.
3. Clean id and clean mode → `resolved-known`, in every consumer.
4. Sides of different kinds are always a distinct-types conflict, gitlinks included (R-1361).
5. The `octopus` and `resolve` strategies keep today's outcomes: git's `git-merge-one-file`
   conflicts on these paths, and tsgit already matches it through other code.
6. A conflicted path whose merge result equals our tree's entry leaves the file alone, whatever the
   conflict type: not judged for local changes, not written, its blob not read (R-1359, R-1360). A
   skip-worktree file is the exception, as in git.
7. A rename/rename(1to2) edited on both sides, and a changed conflict outside the sparse patterns, end
   as in git (R-1362).
8. No row that matches git today stops matching. So a `merge` whose write fails ends as git's: rewound,
   `AUTO_MERGE` as it was found.

## Design

### Pinned matrix

git 2.56.1 against tsgit at c34566f7, scrubbed environment, twin repositories. Compared: index
stages, work files and exec bits, exit status / result kind, driver marker (the driver appended to
`.git/MARK` and wrote `DRV`). A and B are contents, `644`/`755` the modes, `L:` a symlink. "Both
ways" means the sides were also swapped. The proposed change was prototyped in a throwaway copy;
the last column is that run.

**Same-kind base (`A644` unless said).** git exits 0 with the settled entry and no driver, on every row.

| Row | Sides | git | tsgit today | Prototype |
|---|---|---|---|---|
| P1 | `A755` / `B644`, both ways, text, no attribute or `merge=union` | `B755` | same | match |
| P2 | P1, binary, no attribute or `merge=union` | `B755` | `binary` conflict, stages 1-3 | match |
| P3 | P1, text and binary, `-merge` or `merge=binary` | `B755` | `binary` conflict | match |
| P4 | P1, text and binary, `merge=<driver>` | `B755`, driver not run | driver runs, its output committed | match |
| P5 | `B755` / `B644`, both ways | `B755` | as P1-P4 for each attribute | match |
| P6 | base `A755`: `A644`/`B755`; `B644`/`B755`; base `A644`: `A755`/`B755`, driver set | `B` at the changed mode | driver runs | match |
| P7 | binary, `-X ours`, `A755` / `B644` | `B755` | `A755`: theirs' content lost | match |
| P8 | binary, `-X theirs`, `B644` / `A755` | `B755` | `A755`: our content lost | match |
| P9 | binary, `-X renormalize` | `B755` | `binary` conflict | match |
| P10 | `-X ours` / `theirs` / `renormalize` with a driver | `B755`, driver not run | driver runs | match |
| P11 | `-X renormalize`, `f text`, `A755` / CRLF blob at 644 | the CRLF blob | an LF blob | match |
| P12 | `merge=<name>` whose section has no `driver` | `B755` | `MERGE_DRIVER_MISSING_COMMAND` | match |
| P13 | a valueless `merge.zz.driver` elsewhere in config | `B755` | `CONFIG_MISSING_VALUE` | match |
| P14 | binary, `core.fileMode=false`, both ways | `B755` | `binary` conflict | match |
| P15 | blob A missing from the store (either direction), or `B755`/`B644` with B missing | `B755` | `OBJECT_NOT_FOUND` | match |
| P16 | `-s recursive`, `-s subtree`, binary | `B755` | `binary` conflict | match |

**No base (add/add).**

| Row | Sides | git | tsgit today | Prototype |
|---|---|---|---|---|
| A1 | `A644` / `A755`, both ways, text and binary, no driver (`-merge`, union, `-X` included) | add/add, stages 2-3, file = A at ours' mode | same | match |
| A2 | A1 with `merge=<driver>` | same as A1, driver not run; `AUTO_MERGE` holds A | driver runs; file and `AUTO_MERGE` hold its output | match |
| A3 | `A644` / `L:A` | distinct types | same | match |

**Base of another kind.** `A` is also the base's blob id. Artificial for a gitlink (a commit id equal
to a blob id); plausible for a symlink (a checkout without symlink support that commits the link
text as a file).

| Row | Base, sides | git | tsgit today | Prototype |
|---|---|---|---|---|
| K1 | `L:A`; `A644` / `B644`, both ways | clean, `B644` | `content` conflict (with a driver: driver output committed) | match |
| K2 | `L:A`; `A644`/`B755` or `A755`/`B644`, both ways | conflict, stages 1-3; file and `AUTO_MERGE` = **B**, no markers, at **ours' mode** | conflict, file = markers or driver output | match |
| K3 | `L:A`; `B644`/`B755`, `A644`/`A755` | conflict, stages 1-3; file = that blob at ours' mode | same; with a driver, its output | match |
| K4 | `A644` or `A755`; `L:A` / `L:B`, both ways | clean, `L:B` | `content` conflict | match |
| K5 | K4 with `-X ours` (`L:A` ours) or `-X theirs` (`L:A` theirs) | clean, `L:B` | `L:A` | match |
| K6 | K1 and K2 with `-X` favouring the `A` side | as K1, K2 | `A` kept | match |
| G1 | gitlink `A`; `A644`/`B644` | as K1 | as K1 | match |
| G2 | gitlink `A`; `A644`/`B755` | as K2 | as K2 | match |
| G3 | `A644`; gitlink `A` / another gitlink | clean, the other gitlink | `type-change` conflict | match |
| — | `A644`; `L:A` / `A755` or `B644`. `L:A`; `A644` / `L:B`. | distinct types | same | match |
| — | `L:A`; `B644` / `C644` (no two ids agree) | two-way content merge | same | match |

Every conflict type git names here (`content`, `add/add`) is the type tsgit already reports.

**Renames.** Text without a driver matches today in every row below.

| Row | Shape | git | tsgit today | Prototype |
|---|---|---|---|---|
| R1 | mode-only `f` / rename + edit to `g`, both ways | `g` = `B755` | binary: conflict; driver: runs | match |
| R2 | mode + rename to `g` / edit of `f`, both ways | `g` = `B755` | same as R1 | match |
| R3 | both rename to `g`, one mode-only, one edit | `g` = `B755` | same as R1 | match |
| R4 | one directory renamed with an edit, the other side mode-only inside it | moved, `B755` | same as R1 | match |
| R5 | rename/rename(1to2), one mode-only | both destinations staged with `B` at 755 | same | match |
| R6 | rename/add: rename + mode to `g` / edit of `f` + add of `g`, both ways | stage of the renamed side = `B755` | binary: stage holds `A` (one way); driver: runs, stage holds its output | match |
| R7 | rename/add: rename + edit / mode-only `f` + add of `g`; and `B755`/`B644` | as R6 | driver: runs | match |
| R8 | directory rename landing an addition on an equal blob of another mode | as A1 | driver: runs | match |
| R9 | mode-only / deletion; mode-only / pure rename | modify/delete; clean | same | match |

**Consumers.** `cherry-pick`, `revert`, `rebase`, `rebase --rebase-merges` (as a pick, and as the
merge line itself), `stash apply`, `stash apply --index`, `stash pop`, `merge --autostash`,
`rebase --autostash`; each with `A755`/`B644`, `B644`/`A755`, `B755`/`B644`, `B644`/`B755`; 120 rows.
Binary: 40 differ today. Text with a driver: 40 differ. Text without: 40 match. Prototype: 120 match.
An autostash conflict today leaves stages 1-3 behind a successful merge or rebase. `cherry-pick` and
`revert` of `B644` onto `B755` stop as an empty pick in both tools.

**Merge strategies that are not ort.** `octopus` with two heads, and `-s octopus` / `-s resolve` with
one: git conflicts with stages 1-3; tsgit matches today and in the prototype. They go through
`octopus-entry.ts`, which this change does not touch. `-s ours` matches.

**Which conflicted paths are held (R-1359, R-1360).** git's ort checks out HEAD's tree against the
result's, the tree `AUTO_MERGE` names. A path with an equal entry is no change: neither checked, written
nor read. Such a path is **held**; any other is **changed**. 490 rows: 58 shapes, summed up below, through `merge`
and `cherry-pick`, work file clean, edited, deleted, exec bit only, and our blob missing where git
reads none. main matches 291, the prototype 478; of the 12 others, 8 are two gitlinks and 4 the debris of a
missing blob (H8).

| Conflict | Held path | Changed path |
|---|---|---|
| content with markers; add/add text | none | the path |
| binary, `-merge`, with or without a base | the path, when the merged mode is ours | the path, when theirs alone set the exec bit |
| driver exiting non-zero | the path, when the driver left our bytes | the path, when it wrote others |
| mode clash (A1, K3, K2 with ours `B644` / theirs `A755`) | the path | K2 with ours `A644` / theirs `B755` |
| two symlinks, any base | the path | none |
| modify/delete | ours kept, regular, executable or link | theirs kept |
| distinct types (file, symlink) | our **link** at `f`; their file still goes to `f~<theirs>` | our **file**: it moves to `f~HEAD` |
| rename/delete | ours renamed, edited or not | theirs renamed |
| rename/rename 1to2 | our destination, when the merged blob and mode are ours; the vacated source | their destination; ours when theirs edited or changed the mode |
| rename/add | the path, when binary | the path, when text (markers) |
| rename/rename 2to1, text | none | the path |
| rename and content | the path, when ours renamed and the merge is binary | otherwise |
| file/directory | none | our file moves to `f~HEAD`: refused when edited. Their file to `f~<theirs>` |
| file location | none | both spellings |
| gitlink modify/delete | a gitlink is never judged: same before and after | same |
| distinct types with a gitlink | see T1-T5 | see T1-T5 |
| two gitlinks | ours | tsgit refuses the type (`UNSUPPORTED_OPERATION`), before and after |

A vacated rename source is in neither tree, so an untracked file there no longer refuses; git keeps it.
Of a distinct-types conflict one path may be held and the other not, so the rule is per path.

360 more rows: `revert`, `stash apply`, skip-worktree and sparse states, `--abort`, `--autostash`,
renormalization, `-s resolve`, `-s octopus`. main matches 184, the prototype 352; the 8 others are `-s resolve`. And the
210 rows of the mode clash alone: main 44, the prototype 204; the 6 others are `rebase` (H2, H8).

| Row | Held path: work file, blob | git 2.56.1, all held types | tsgit today | Prototype |
|---|---|---|---|---|
| H1 | clean, present | exit 1; the unmerged stages; file = ours; `AUTO_MERGE` = our entry at the path | same (K2: markers) | match |
| H2 | clean, **missing** | as H1 | `OBJECT_NOT_FOUND`, no stages | match, but `rebase` |
| H3 | **edited**, present or missing | as H1, **the edit is kept** | `WORKING_TREE_DIRTY`, nothing written | match |
| H4 | **exec bit only**, either | as H1, the file keeps its own bit | `WORKING_TREE_DIRTY` | match |
| H5 | **deleted**, either | as H1, **the file stays absent** | file written again; missing: `OBJECT_NOT_FOUND` | match |
| H6 | changed path, clean or deleted | exit 1; stages; file = the result | same (K2: markers) | match |
| H7 | changed path, edited or exec bit only | refused, nothing written | same when the blobs are present | match |
| H8 | changed path, blob **missing** | fails reading it | `OBJECT_NOT_FOUND` | match, but `rebase` and distinct types with our file, where git leaves other debris |
| H9 | `rebase`, dirty | refused before it starts | same | match |

Unmerged stages carry no stat data in either tool. git reads both sides of a binary or driver merge, so
H2 concerns the other held types. H2 under `rebase`: git stops; tsgit throws while computing patch ids,
before it merges (see *Out of scope*).

Where the file would have to be put back or removed (`merge` and `cherry-pick`, some with
`stash apply`; all match in the prototype unless said). H10-H16 hold for every held type:

| Row | State, held path | git 2.56.1 |
|---|---|---|
| H10 | skip-worktree bit, no sparse checkout, or a path outside the patterns; file absent | file **written**; blob missing → refused |
| H11 | as H10, the file present and edited (bit set by hand, or `sparse.expectFilesOutsideOfPatterns`) | file **overwritten**, no refusal |
| H12 | skip-worktree bit, path back inside the patterns, file absent | file written; blob missing → refused |
| H13 | as H12, present and edited (`sparse.expectFilesOutsideOfPatterns`) | kept |
| H14 | outside the patterns, no bit; file clean | file **removed**, conflict staged, no blob read |
| H15 | as H14, edited or deleted | left as it is |
| H16 | present file whose bit the index load clears | as H14, H15 |
| H17 | replaced by a directory or symlink; under a file; under a symlink (`cherry-pick`) | left as it is, conflict staged |
| H18 | under a symlinked directory, `merge` | dies before the merge; tsgit refuses too, today and after |
| H19 | deleted file, and theirs deletes its last sibling | the emptied directory is pruned |
| H20 | staged change or removal at the path | refused, as today |
| H21 | the conflict is `.gitattributes`, whatever its file or blob; another path is written | that path is converted by the **result's** attributes, or the fallback when the blob is missing |
| H22 | touched file, blob missing, `core.autocrlf` or `text=auto` | as H2 |
| H23 | directory rename brings their `d/n` onto our `e/n` | held: as H1-H5 |
| H24 | directory rename brings our `d/n` onto their `e/n` | `e/n` written: HEAD has no `e/n`. Missing → refused |
| H25 | rename/add: we moved `f` to `g`; theirs edits `f` to B and adds `g` = B at 755 | **changed**: our *side* is B, HEAD's `g` is A. Edited `g` → refused |

**A changed conflict outside the sparse patterns (R-1362).** Pinned for content, modify/delete, distinct types and a
gitlink, through `merge`, `cherry-pick`, `revert` and `stash apply`: 672 rows, main 392, the prototype 637. The 35 others
differ on main too, and are clean changes (*Out of scope*).

| Row | Index entry, work file | git 2.56.1 | tsgit today | Prototype |
|---|---|---|---|---|
| H26 | no skip-worktree bit, clean | conflict staged, the file **removed**, the result not written | result written | match |
| H27 | H26, deleted | conflict staged, the file stays absent | result written | match |
| H28 | H26, edited | refused | same | match |
| H29 | H26, the result at the path is a gitlink | our file stays: git removes a gitlink by `rmdir` | gitlink directory written | match |
| H30 | no entry (`f~HEAD`, `f~side`) | written, inside or outside | same | match |
| H31 | bit set, clean, or absent | result written | same | match |
| **L3** | bit set, **edited**, kept by `sparse.expectFilesOutsideOfPatterns` | result written over the edit | refused | match |

The same test judges a *clean* change: under L3's state git leaves the file and stops nothing; tsgit refused.

**A gitlink against a file or a symlink (R-1361).** 792 rows: base none, file, executable, gitlink, symlink; the gitlink
ours or theirs; the other side a file, an executable, a symlink; `merge`, `cherry-pick`, `revert`, `stash apply`; our
file clean, edited, deleted, or replaced by a directory (empty, with files, a repository); our submodule directory
empty, absent, with files, a repository, or replaced by a file. main matches 316, the prototype 770; the 22 others
differ on main too (*Out of scope*). 22 more (nested path, `-X`, `rebase`, an occupant at the moved path): 0, then 22.

| Row | Sides | git 2.56.1 | tsgit today |
|---|---|---|---|
| T1 | ours gitlink, theirs a file | our gitlink stays at `f`, **held**: its directory, whatever it holds, is untouched. Their file goes to `f~<theirs>` | all stages at `f`, their file nowhere |
| T2 | ours a file, theirs gitlink | our file goes to `f~<ours>`, from the store; `f` becomes the submodule's empty directory. An edited `f` is refused, and one replaced by a directory | all stages at `f`, our file stays |
| T3 | ours gitlink, theirs a symlink | **both** move: an empty directory `f~<ours>`, their link at `f~<theirs>`. `f` leaves the index; its directory goes **only if empty**, else it stays, untracked | all stages at `f` |
| T4 | ours a symlink, theirs gitlink | both move, as T3; our link leaves `f`. Edited → refused | all stages at `f` |
| T5 | base gitlink, a file and a symlink | as any file and symlink: the file moves | `type-change`, all stages at `f` |

The base's stage 1 goes **beside the side of its own kind** (an executable is a file); a base of a third kind has
**no stage**. This is also what R-318 gives files and symlinks. `AUTO_MERGE` holds each side where it was recorded.
The labels are the ones of every distinct-types conflict (`HEAD`, `side`, `Updated upstream`, `Stashed changes`,
`<sha> (<subject>)`), and `-X` changes nothing. `-s resolve` and `-s octopus` move nothing.

No row deletes or overwrites a populated submodule directory. Two gitlinks over a base of another kind keep today's
outcome, which is git's: `type-change`, stages 1-3 at `f`. They are the one producer of that `ConflictType` left,
so the member stays and no public type breaks.

**Rename/rename(1to2) edited on both sides (R-1362).** 178 rows, sparse twins of T1-T5 and F5's directories included: main 84, the prototype 178.

| Row | Content merge | git 2.56.1 | tsgit today |
|---|---|---|---|
| S1 | conflicts, and its result is **our blob at our mode**: binary, `-merge`, a driver exiting 1 and leaving our bytes | each destination keeps its own side's blob and mode | our blob at both (`cherry-pick`: in the files and `AUTO_MERGE` only) |
| S2 | S1, theirs alone set the exec bit | our blob at both, at 755 | same |
| S3 | any other: clean, markers, a driver's bytes | the merged blob staged at both | `merge` same; `cherry-pick`, `revert`, `stash apply` stage each side's own |

**A `merge` that fails part-way.** git checks the result out, then writes `AUTO_MERGE`; when the checkout fails (a blob
it cannot read) the strategy has failed, and `restore_state` resets to HEAD and re-applies the local changes it saved.
tsgit writes `AUTO_MERGE` first, then throws with the files half written. So four `merge` rows that match today, because
the content merge threw before any write, would stop matching: K2 changed with its blob missing, and H10 and H12.

| Row | State | git 2.56.1 | tsgit today | Prototype |
|---|---|---|---|---|
| F1 | a blob to write is missing; conflict or clean merge; `--no-commit` | fails; work tree as before, **no `AUTO_MERGE`** | `AUTO_MERGE` left, files half written | match |
| F2 | F1, an `AUTO_MERGE` left by an earlier pick | kept as it was | replaced | match |
| F3 | F1, another file edited or deleted | restored; `AUTO_MERGE` is the one `stash apply` writes | as F1 | match |
| F4 | refused for an untracked file, clean merge | no `AUTO_MERGE` | left | match |
| F5 | our blob missing, **and an edited file in the same or a deeper directory** | refused before the merge: `stash create` rebuilds that tree and checks its blobs | refused, by the content merge | match |
| F6 | as F5, the edited file elsewhere | the merge runs (H2) | refused | match |

252 rows, with `cherry-pick` (git rewinds nothing there) and two strategies: main 77, the prototype 177. The 75 others differ
on main too: `cherry-pick`, `-s resolve` and distinct types with our file leave other debris (*Out of scope*). F5 is a row the change would
lose without its fix: on main the content merge reads the blob, in the prototype nothing does.

**Local edits: what stops being protected.** Today tsgit refuses every row of this table but L4 and L5.

| Row | git 2.56.1, and tsgit after | Edits |
|---|---|---|
| H3, H4, every held type, every command; an untracked file at a vacated rename source | stops with the conflict | **kept** |
| H13, H15, H17 | stops with the conflict | **kept** |
| **L1** = H11: a skip-worktree file present and edited, with no sparse checkout, or outside the patterns under `sparse.expectFilesOutsideOfPatterns` | overwritten by our blob at the stop | **lost** |
| **L3**, above: the same file, the conflict changed, through every command | overwritten by the conflict's result at the stop | **lost** |
| **L2**: H3 followed by `merge --abort` or `cherry-pick --abort` | the file goes back to HEAD's; the untracked file at the vacated source is deleted | **lost at the abort** |
| **L4**, as today: T2 or T4, our tracked `f` replaced by a directory of files or a repository, `merge` | refused, and `restore_state` puts `f` back: **the directory is deleted** | **lost**, 30 rows; `cherry-pick`, `revert` and `stash apply` keep it |
| **L5**: F1, and any tracked `q` the merge leaves alone, replaced by a directory of untracked files | the rewind puts `q` back: **the directory is deleted** | **lost**; tsgit keeps it today, as it rewinds nothing |

Proofs: L1, 16 rows (binary, add/add binary, driver, symlinks, modify/delete, distinct types,
rename/delete, rename/rename; each with the bit set by hand and out of the patterns) through both commands;
git exits 1 and the file holds our blob, `loc\n` gone. L3, `cherry-pick` of a content conflict: git exits 1, stages 1-3, the file
holds markers, `loc\n` gone; 8 of the 360 rows, and its twins through `revert` and `stash apply`. L2, 6 shapes through both commands; git exits 0,
`status` is empty, the file holds HEAD's blob. All are copied from git (D-4). L5: 4 rows, git exits 2, `q/u` gone.
The abort code does not change; only the state it can now meet is new. `merge` saves the edits in an unreachable stash commit before it starts, as git does.

**`AUTO_MERGE` after a refused `merge`.** It holds the *edited* file, in git and in tsgit alike: git's
`restore_state` runs `stash apply --index` after the failed strategy, and that merge writes `AUTO_MERGE`.
tsgit's `rewind` does the same. `cherry-pick` restores nothing and leaves none, in both. Not a defect.

### The rule, shared

New `src/domain/merge/settled-sides.ts`, pure, no new dependency:

```ts
/** ort's trivial oid merge: an unchanged side yields the other, and equal sides are one. */
export const settledId = (
  base: ObjectId | undefined, our: ObjectId, their: ObjectId,
): ObjectId | undefined => {
  if (our === their || our === base) return their;
  return their === base ? our : undefined;
};

/** git's `merge_modes`: a side that kept the base mode yields the other's; else ours stands. */
export const settledMode = (
  base: FileMode | undefined, our: FileMode, their: FileMode,
): FileMode => (our === base ? their : our);

/** `merge_modes` unclean: the sides' modes differ, and neither is the base's. */
export const modesClash = (
  base: FileMode | undefined, our: FileMode, their: FileMode,
): boolean => our !== their && our !== base && their !== base;
```

`settledMode` replaces `resolveMode` (and its Stryker marker: the marked fast path disappears),
`splitMode`, and `threeWayMode`. `settledId` replaces the two lines in `splitContent`.

### The short-circuit in `three-way-tree.ts` (R-1356)

```ts
function settleById(
  path: FilePath, base: FlatTreeEntry | undefined, our: FlatTreeEntry, their: FlatTreeEntry,
): MergeOutcome | undefined {
  if (!isSameKind(our.mode, their.mode)) return undefined;
  const id = settledId(base?.id, our.id, their.id);
  if (id === undefined) return undefined;
  if (modesClash(base?.mode, our.mode, their.mode)) return modeClashConflict(path, base, our, their, id);
  return { status: 'resolved-known', path, id, mode: settledMode(base?.mode, our.mode, their.mode) };
}
```

`modeClashConflict` yields `type: base === undefined ? 'add-add' : 'content'`, the three sides' ids
and modes (`sideIdsAt`), `contentVerdict: 'clean'`, `mergedId: id` (R-1357), and neither
`conflictContent` nor `mergedMode` — the file takes ours' mode by the existing fallback.

Placement:

| Function | Change |
|---|---|
| `resolveBothPresent` | keeps its three base-equality returns (they also cover sides of different kinds); its `entriesEqual(our, their)` return is replaced by `settleById(path, base, our, their)`, which subsumes it |
| `resolveAddAdd` | its leading `entriesEqual` return is replaced by `settleById(path, undefined, our, their)`, which subsumes it |
| `resolveKindDispatch`, `resolveKindChangedBase`, `mergeBaseless` | same flow; they now only see sides whose ids do not settle. `resolveMode(...)` becomes `settledMode(...)` |

The kind guard stands where git's `S_IFMT(ours) != S_IFMT(theirs)` test stands, so the short-circuit
precedes the gitlink, symlink and kind-changed arms but never a distinct-types or type-change path.

`applyMergeToWorktree` runs `rejectUnsupported` over the conflicts; a settled path is no longer one.

### The file a conflict leaves, in one place

Today six functions in two writers each restate which blob and mode a conflict leaves at which path. The
held test needs that same answer, so it gets one home, `src/domain/merge/conflict-files.ts` (pure, not in
the public barrel):

```ts
/** What a checkout of the merge result writes: a named blob, or bytes the domain cannot name. */
export type ConflictFile = Extract<MergeOutcome, { status: 'resolved-known' | 'resolved-merged' }>;

const knownFile = (path?: FilePath, id?: ObjectId, mode?: FileMode): ReadonlyArray<ConflictFile> =>
  path === undefined || id === undefined || mode === undefined
    ? []
    : [{ status: 'resolved-known', path, id, mode }];

/** The entries a conflict leaves in the merge result. */
export const conflictFiles = (conflict: MergeConflict): ReadonlyArray<ConflictFile> => {
  const { path, ourId, theirId, ourMode, theirMode, conflictContent: bytes } = conflict;
  if (recordsOwnPaths(conflict)) {
    return [
      ...knownFile(conflict.ourPath, ourId, ourMode),
      ...knownFile(conflict.theirPath, theirId, theirMode),
    ];
  }
  const mode = conflict.mergedMode ?? ourMode ?? theirMode;
  if (bytes !== undefined && mode !== undefined) {
    return [{ status: 'resolved-merged', path, bytes, mode }];
  }
  return knownFile(path, conflict.mergedId ?? ourId ?? theirId, mode);
};
```

A `ConflictFile` is a `MergeOutcome`, so the writers of clean outcomes write it and the index-entry
builders name it:

| Reader | Becomes |
|---|---|
| `conflictResultTree` (`AUTO_MERGE`) | `blobBackedEntries([...outcomes, ...files])`, `merged`, `mergedBlobEntries(ctx, files)` |
| `resultAttributeLookup` | the attribute filter over `[...outcomes, ...files]` |
| `writeConflictWorktree` (`apply-merge-to-worktree.ts`) | `writeChangedOutcome` per file |
| `writeConflictingWorkingTree` (`merge-worktree-write.ts`) | one `WaveWrite` per conflict, running `writeOutcomeToTree(file, undefined, …)` over its files **in order**: our file reaches `f~HEAD` before `f` is replaced. No matcher: a conflict is written outside the patterns too |
| `survivingPathsOf` | takes the files for the conflicts; a vacated rename source keeps no directory alive |

Deleted: `conflictBytes`, `writeMarkedConflict`, `writeValidatedConflict`, `gitlinkSurvivorId`,
`conflictBlobId`, `distinctTypesLeaves`, `conflictLeaves`, both `SURVIVOR_CONFLICT_TYPES`, `conflictWave`,
`writeConflictToTree`, `readOursBlob`, `READ_BLOB_OPTS`, `materialiseMarkedOrOurs`,
`materialiseConflictBytes`, and `write-distinct-types-sides.ts`, with their Stryker markers. The prototype
of the whole change is about 120 lines shorter than main. One row changes: `merge -X renormalize` of a `-merge`
file now writes the normalized bytes, as git does; it wrote our raw blob.

### `mergedId` (R-1357)

Still needed, for K2 and G2 **changed** only: there the result is *theirs'* blob at *our* mode, our id
equals the base's, and the domain, which holds no bytes, cannot say so in `conflictContent`. Held clashes
would do without it (`ourId` is the settled id). `MergeConflict` gains, beside `mergedMode`:

```ts
/** Blob settled without a content merge when only the modes clash; the file holds it, the stages keep their own. */
readonly mergedId?: ObjectId;
```

One reader, `conflictFiles`. It takes no part in the held test.

### A file left alone (R-1359, R-1360)

New `src/application/primitives/internal/left-alone.ts`, two functions.

**1. The predicate**, before the local-change judgment:

```ts
/** The conflicted paths whose merge result is the entry ours' tree already holds: git's checkout sees no change there. */
export const pathsKeptAsOurs = async (
  ctx: Context, conflicts: ReadonlyArray<MergeConflict>, ours: ReadonlyMap<FilePath, TreeSide>,
): Promise<ReadonlySet<FilePath>>;
```

For each path of `conflictedPaths(conflict)` — `conflict.path` and its recorded paths — it compares the
`ConflictFile` there with `ours.get(path)`: mode first, then id; two absences are equal. No type list, and
the mode clash is one case. It reads **our tree**, never `conflict.ourId`: in H24 and H25 the ids agree and
there is a file to write.

A `resolved-known` file has its id. A `resolved-merged` one (`binary`, whose bytes are ours', and a driver's
output) is named by `serializeAndHash`, reading and writing nothing. Writing the blob here instead would
probe the object store before the first file is written, which a unit test about an unreadable alternate
forbids.

**2. The sparse exceptions**, at the stop:

```ts
/** The paths a stop does not write: those kept, but a skip-worktree file the merge checks out; and those the patterns now hide. */
export const pathsLeftAlone = async (
  ctx: Context,
  stop: {
    readonly conflicts: ReadonlyArray<MergeConflict>;
    readonly kept: ReadonlySet<FilePath>;
    readonly index: () => Promise<GitIndex>;
    readonly sparse: SparseMatcher | undefined;
  },
): Promise<ReadonlySet<FilePath>>;
```

It returns `kept` at once when that is empty and sparse is off (a unit test forbids the index read otherwise). Else, per
index entry at a kept path or at a path of `conflictFiles`:

- bit set: drops the path when outside the patterns, or without any (H10, H11), or absent from disk by
  `lstatIfPresent` (H12);
- no bit, outside the patterns: adds it, kept or not (H14, H26, H27). Only paths of `conflictFiles`, so a file a
  directory displaces is not retired.

`sparse` is the judging matcher both writers already hold.

**Callers:**

| Caller | Change |
|---|---|
| `changedPaths` (`find-would-overwrite.ts`) | takes `kept`, a fourth parameter that defaults to the empty set; a conflict adds `conflictedPaths(conflict)` minus `kept`. `displacesOurFile` goes |
| `conflictedPaths` | the private helper of `sparse-movers.ts` moves beside `recordedPaths` (`src/domain/diff/index-diff.ts`), per conflict |
| `applyMergeToWorktree` | `kept` before `changedPaths`; passed to `materialiseConflict` |
| `materialiseConflict` | `leftAlone` after `mergeEntryKinds`; passed to `writeConflictWorktree` and `retireSparseMovers` |
| `persistConflictState`, `writeConflictState` (`merge.ts`) | the same, `leftAlone` computed under the index lock |
| both writers | gain `leftAlone`, and filter the files they write. `conflicts` stays whole for `createMergeResultWriter` (H21) and `removeDisplacedFile` |
| `retireSparseMovers`, `retireOnConflictStop` | gain `leftAlone`: such a path may retire (H14, H26). `removeRetired` takes the conflicts, and goes by `rmdir` where the *result* is a gitlink (H29) |
| `findWouldOverwrite` | gains `sparse`, last and optional: a tracked path with the bit, outside the patterns, is not judged (L3). `applyMergeToWorktree` loads the matcher and `mergeEntryKinds` before it; `persistConflictState` does so with `loadConflictStopKinds`, and passes the matcher to `findOverwriteRefusal` |
| `writeOctopusConflict` | no `kept`, an empty `leftAlone`: `git-merge-one-file` writes these files, and tsgit matches it |

`validateMergeWritePaths`, the unmerged index, `AUTO_MERGE` and `withConflictStopStats` are unchanged.

Comments that become wrong: "a conflict is always written" (`isMaterialised`), "A conflicted path is
always written, so it never retires" (`sparse-movers.ts`), "Conflicted paths are materialised even when
sparse-excluded" (`writeConflictingWorkingTree`), and the header of `find-would-overwrite.ts`.

### Distinct types (R-1361)

`three-way-tree.ts`. `resolveKindDispatch` and `resolveAddAdd` start with the one test git makes:

```ts
if (!isSameKind(our.mode, their.mode)) return distinctTypesConflict(path, base, our, their, scope);
```

Below it both sides are of one kind: gitlinks (`gitlinkConflict` when the base is one too, else
`typeChangeConflict`; `addAddConflict` without a base), symlinks, files. `distinctTypesConflict` becomes:

```ts
const ourMoves = isRegularKind(our.mode) || !isRegularKind(their.mode);
const theirMoves = !isRegularKind(our.mode);
// moved → uniquePath(reserved, path, label), else path; ours' label first
// basePath: ourPath when isSameKind(base, our), theirPath when isSameKind(base, their), else absent
```

`baseId` and `baseMode` stay on the conflict when `basePath` is absent; `distinctTypesEmissions` already stages a
base only where it has a path.

`removeDisplacedFile` (`apply-merge-to-worktree.ts`) tests the file/directory type. It becomes: the conflict records its
own paths, ours has one, and no `conflictFiles` entry is at `conflict.path`. That covers file/directory and T3, T4. A
gitlink goes by `removeGitlinkDirectory` (`apply-changeset.ts`), which removes an empty directory only, and an escaped
name is skipped. This is the line that must not delete a populated submodule.

`resultModesOf` (`find-would-overwrite.ts`) reads `conflictFiles` for a conflict, so a gitlink moved to `f~<label>`
yields to a directory there (R-1208); `conflictTreeMode`, `treeModeOf` and `pathOf` go.

### Rename/rename(1to2) (R-1362)

- **S1.** `ContentMergeResult`'s `conflict` arm gains `readonly id?: ObjectId`: ours' blob, when the marked bytes are its
  own, as the `clean` arm's `id` names its own. `buildContentMerger` sets it where the bytes equal ours' raw blob.
  `settleSplitRenames` leaves both conflicts as they are when the result conflicts, `result.id === ours.id` and
  `settledMode(...) === ours.mode`: that is ort's `was_binary_blob`.
- **S3.** `stageSplitRenameBlobs` moves from `merge.ts` to a new `src/application/primitives/internal/split-rename-blobs.ts`,
  which exports what both callers need; `applyMergeToWorktree` calls it on the result of `mergeEscapedTrees`, before
  `rejectUnsupported`.

### A `merge` that fails part-way

A failed write becomes what a refused one already is, so `runStrategies` ends `unhandled`, `tryStrategies` rewinds, and
the caller gets the error it gets today:

| Function | Change |
|---|---|
| `WorktreeRefusal` (`reset-worktree.ts`) | `readonly cause?: unknown` |
| `failedWrite(ctx, cause)`, new, `merge-worktree-write.ts` | `{ kind: 'refused', localChanges: [], untracked: [], cause }`; rethrows when `ctx.signal` is aborted |
| `attemptMaterialiseAndApply` (`merge.ts`) | a throw of `attemptNonConflictTree` becomes `failedWrite`; not one of `apply`, which runs after the checkout |
| `writeConflictState` | a throw under the index lock: `AUTO_MERGE` put back, `failedWrite`. The pre-flight throws of `persistConflictState` stay throws: nothing was written |
| `commitCleanAttempt` | on a refusal, `AUTO_MERGE` put back (F4) |
| `recordAutoMerge(ctx, tree)`, new, `auto-merge-ref.ts` | reads the ref, writes the tree, returns the function that puts the ref back. The write stays before the first file, so a broken `AUTO_MERGE` still refuses with nothing written |
| `unhandledMerge`, `refusalAsError` | throw `cause` when there is one; several strategies still end in `NO_MERGE_STRATEGY_HANDLED` |

**F5**, `createStashCommits` (`stash.ts`), before it writes the work tree's tree: for each entry not a gitlink and not
skip-worktree, in a directory holding a changed path or above one, `hasObject(ctx, id, { mode: 'recheck' })`; on a miss
`readBlob`, which throws `OBJECT_NOT_FOUND` or, in a partial clone, fetches. `stash push` and an autostash refuse the same way, as git does.

### rename/add source (R-1358)

`src/domain/merge/merge-renames.ts`, `sourceResult(rename, original, kept, renamed)`:

```ts
if (sameEntry(kept, original)) return renamed;
if (sameEntry(renamed, original)) return kept;
const id = isSameKind(kept.mode, renamed.mode)
  ? settledId(original.id, kept.id, renamed.id)
  : undefined;
if (id !== undefined) return { id, mode: settledMode(original.mode, kept.mode, renamed.mode) };
return rename.mergedSource;
```

`collidingSourceMerges` lists a source only when `sourceResult` is `undefined`, so a settled source
never reaches the driver. The kind guard keeps today's result when the other side changed the
source's type. Argument order is immaterial: a rename keeps its source's kind, so modes cannot clash.

### What callers see

| Surface | Change |
|---|---|
| Result kinds | `conflict` → the clean kind on P2, P3, P9, P14, P16, K1, K4, G1, G3, R1-R4; a throw → clean on P12, P13, P15; a throw → `conflict` on H2-H4, H11, H13, H15, L3. `OBJECT_NOT_FOUND` from `stash push` and an autostash on F5 |
| Work file | held path: kept as found (H3-H5), removed when outside the sparse patterns (H14), overwritten when skip-worktree (L1). Changed path: not written on H26, H27; overwritten on L3. Gitlink conflicts: T1-T5. A failed `merge`: rewound |
| Local changes | a held path no longer raises `WORKING_TREE_DIRTY` / `would-overwrite`; a changed one does (H7). An `--abort` can now discard edits the merge let stand (L2): say so in the `merge` and `cherry-pick` docs |
| `conflicts[].type` | no new value; on K2, K3 and A1 the type stays `content` / `add-add`. T1-T5: `type-change` and `add-add` → `distinct-types`, with `ourPath`, `theirPath` and, for a base of a side's kind, `basePath` |
| `contentVerdict` | `'clean'` on every mode clash. Today a binary one says `'binary'` (or its type is `binary`). No code in `src` reads it |
| `conflictContent` | absent on a mode clash |
| Public types | `MergeConflict.mergedId?` and the `id?` of a conflicting `ContentMergeResult` added; no public signature changes, no `ConflictType` removed |
| Cost | strictly fewer blob reads; one kind test and at most three string compares per path both sides hold and changed. A conflict whose bytes are in memory is hashed once more; a `merge` stop with a held path reads the index once more. A snapshot of local changes probes the store once per file beside a changed one |

### Documents and tests that pin the old behaviour

- Unit tests, from the prototype (merge, sequencer, stash, sparse suites; the 1 830 interop tests of those families all pass). 37 call a deleted function directly (`materialiseConflictBytes`,
  `writeConflictToTree`, `writeMarkedConflict`): one table over `conflictFiles` replaces them. Also:
  - `merge-renames.test.ts`, "Given a rename whose source the other side only made executable, onto its
    own addition": theirs now holds `{ id: ID_OTHER, mode: EXECUTABLE }`;
  - `apply-merge-to-worktree.test.ts`, "distinct types (symlink ours, regular theirs)": put our link on
    disk in the fixture, the merge no longer writes it;
  - `conflictResultTree`, "a type whose path no side survives": a state no merge builds; delete it;
  - `merge-leading-symlink.test.ts`, "writes a conflict whose sides are symlinks": our link is held, nothing is written.
    Make ours a file;
  - `three-way-tree.test.ts`, the rows of "resolves as type-change (regression pin)" (but two gitlinks, kept), "ours
    gitlink and theirs regular and base gitlink" and its mirror, "one or both added entries is not a regular file" (gitlink
    rows), "not a distinct-types combination" (gitlink rows): distinct types now;
  - `find-would-overwrite.test.ts`, `resultModesOf`, "every side shape": give the fixtures ids.
- `find-would-overwrite.test.ts`, "where theirs moved its file aside": pass `kept` holding the directory's path.
- `docs/use/commands/merge.md`: "Every conflicted path is written" is wrong since H14 and H26; the paragraph on refusals gains L1 and L3.
- `docs/design/diff-and-merge.md` section 8: the `ContentMergeContext` comment leaves the mode-only
  short-circuit to the caller, and the "invoked iff" comment does not mention ids. Correct both.
- `three-way-tree.ts`: the `resolveMode` precondition comment goes with the function.
- `reports/api.json`: regenerate with `npm run docs:json` (`mergedId` and `id` are on exported types; the
  pre-push gate checks it).
- `docs/BACKLOG.md`: tick 32.43 and drop its release-order row.

## Decision candidates

Settled:

| # | Choice | Ruling |
|---|---|---|
| DC1 | The short-circuit stands after the same-kind test, for any base | R-1356 |
| DC2 | Optional `MergeConflict.mergedId` | R-1357 |
| DC3 | A rename/add source settles by id and mode | R-1358 |
| DC4 | A held mode clash leaves the file alone and reads no blob | R-1359; D-5 amended |
| DC5 | So does any conflict whose result is our entry | R-1360 |
| DC6 | A gitlink against a file is distinct types, as in git; no guard | R-1361 |
| DC7 | 1to2 edited on both sides, and a changed conflict on a sparse file, as in git | R-1362 |

Open:

| # | Choice | Options |
|---|---|---|
| DC8 | What a `merge` whose write fails leaves | (a) **recommended**, and designed here: git's rewind, so F1-F4 match and L5 loses a directory (D-4). (b) put `AUTO_MERGE` back and read the blob before removing the old file, no rewind: keeps the four rows that match today, keeps L5's directory, and leaves the files already written when the failure comes later, as today |

Commit type `fix(merge):` without `!` (D-6): `stash push` and `merge` already throw `OBJECT_NOT_FOUND`.

## Test strategy

Red first, per row. Titles Given/When/Then, AAA, `sut`.

A row that says "no content merge" passes a `ContentMerger` that **throws**; the interop twin uses a
driver that writes a marker file. A row that says "no blob read" **removes the blob from the store**.
No call-count spy (lesson 011).

### Unit

| Suite | Rows | Extends |
|---|---|---|
| `test/unit/domain/merge/three-way-tree.test.ts`, "mode handling" | `it.each` with the throwing merger over P1 both ways, P5 both ways, P6: exact `resolved-known` outcome and `cleanMerge: true` | `entry`, `tree`, `ID_*`; new `throwingMerger` beside `noopMerger` |
| same | K1, K4, G1, G3 → `resolved-known`; K5: the variant does not pick the side | the base-symlink and both-symlink groups |
| same | K2, K3 both ways → `content` conflict with every id, mode, `mergedId`, `contentVerdict: 'clean'`, no `conflictContent` | same |
| same | kind guard: base `A644`, ours `L:A`, theirs `A755` → distinct types | distinct-types groups |
| same, distinct types | `it.each`, whole conflict expected: T1-T5, with a base of our kind, of theirs, of a third kind, none; an executable base beside a file; both moved onto taken names; two gitlinks over a file base stay `type-change` | same |
| same, split rename | S1 (a merger conflicting with `id` = ours), S2, S3; `id` absent; `id` another's | the split-rename rows |
| same | base-equality returns still needed: ours equals the base, theirs another kind with another id → theirs; mirrored | decision-table group |
| same, add/add group | A1 → `add-add`, `mergedId`, `contentVerdict: 'clean'`; same id, gitlink / regular → distinct types | add/add group |
| `test/unit/domain/merge/three-way-tree.properties.test.ts` | see below | `arbitraries.ts` gains `arbMergeSides` |
| `test/unit/domain/merge/merge-renames.test.ts` | the pinned row above, re-expected; `collidingSourceMerges` lists nothing for a mode-only source, nor for equal ids; a source whose kind the other side changed keeps today's result | `tree`, `entry`, `RENAME`, `listed` |
| new `test/unit/domain/merge/conflict-files.test.ts` | one `it.each` row per source: marked bytes at the merged mode; `mergedId` over `ourId`; ours alone; theirs alone; a side with no mode → none; distinct types, both paths and one; file/directory | — |
| `test/unit/application/primitives/apply-merge-to-worktree.test.ts` | K2 end to end: the file and `AUTO_MERGE` hold `mergedId`, the stages their own ids | existing conflict rows |
| same suite, "held path" | `it.each` over A1, K3, K2 held, two symlinks, modify/delete, rename/delete, distinct types with our link, each with our blob **never written to the store**: `conflict`, stages, file unchanged (H2). Over those plus `binary` and a driver leaving our bytes: edited kept (H3), deleted absent (H5) | `writeBlob`, `treeWith`, `indexEntry`, `index`, `readWork`; for a missing blob, put its computed id in the tree |
| same | changed → `would-overwrite` on an edit, one row per condition: text markers; binary with theirs' exec bit (mode differs, id equal); K2 changed; our file moved to `f~HEAD`; theirs kept; our tree lacks the path (H24); our tree's id differs from `ourId` (H25); T2 | same |
| same | distinct types with our link edited: the link's replacement stays **and** their file is at `f~<theirs>` | same |
| same | an untracked file at a vacated rename source is kept | same |
| same, gitlinks | T1: a populated directory stays; T3: an empty one goes, **a populated one and a file there stay**; T4; S3 stages | `treeEntry(FILE_MODE.GITLINK, …)` |
| `build-content-merger.test.ts` | a binary conflict, and a driver leaving our bytes, name ours; markers, and renormalized bytes, name nothing | existing |
| `find-would-overwrite.test.ts` | L3: bit and outside → nothing; bit and inside, no bit and outside, bit and no matcher → `localChanges` | existing |
| same, sparse (apply-merge suite) | H26-H31, L3; H10, H11 (L1), H12, H13, H14, H15; H19; H21 (`.gitattributes` deleted on disk, `n.txt` still CRLF) | its sparse rows; they cover `left-alone.ts` |
| `merge.test.ts`, the `merge` twin | H2, H3, H5 for A1, modify/delete, distinct types: result `conflict`, never `WORKING_TREE_DIRTY` or `OBJECT_NOT_FOUND`; one held path beside an ordinary conflict, which is still written; H10, H14; our file reaches `f~HEAD` before `f` is replaced (our blob missing → `f` intact) |
| `merge.test.ts`, failed write | F1 conflict and clean (the error's `code` and `id`, files, index, no `AUTO_MERGE`), F2, F3, F4; two strategies → `NO_MERGE_STRATEGY_HANDLED`; an aborted signal rewinds nothing; a hook failing after the checkout keeps `AUTO_MERGE` | `memory` context, blobs never written |
| `stash.test.ts` | F5: blob missing in the same directory, above, below (F6: no refusal), elsewhere; a skip-worktree and a gitlink sibling refuse nothing; nothing changed → no probe | existing | its conflict-stop rows |

Property lens 2 (an aggregator with an invariant), `numRuns` 100. For arbitrary sides of one kind in
which two of the three ids agree:

- with the throwing merger, `mergeTrees` resolves;
- swapping ours and theirs leaves a clean outcome unchanged, and leaves `cleanMerge` unchanged;
- the settled id is the one that differs from the base, if any does.

The helpers in `settled-sides.ts` are covered through these suites; no new test file
(`check:test-pyramid`).

### Interop

Each row compares index stages, files and result with real git. Set the executable bit with
`git update-index --chmod=+x` **and**, on POSIX, `chmodSync`, then commit without a later `add -A`:
`add -A` re-reads the work file's mode and undoes `--chmod` (proved: 100755 after `--chmod`, 100644
after `add -A`). `merge-renames-interop.test.ts`'s `chmodX` has this defect, so its "rename with a
mode change" row tests no mode change; fix the helper in this change, since R1-R6 need it.

| Suite | Rows | Helpers |
|---|---|---|
| `merge-interop.test.ts` | P1, P2, P5 both ways; P15 (unlink A's loose object) | `writeBoth`, `commitBothStaged`, `branchBoth`, `mergeBoth`, `snapshot` |
| `merge-driver-interop.test.ts` | P4, P5 with a driver: no marker, git's blob; P3; P12; A2; **control**: both contents differ → the driver does run and leaves its marker | `configureDriverBoth`, `stageOf`, `headOf`; `setupDiverged` as model |
| `merge-strategy-options-interop.test.ts` | P7, P8, P9, P11; K1, K2, K4, K5 (its `SYMLINK` entries) | `buildScenario`, `mergeBoth`, `snapshot`; `Scenario` needs an executable marker next to `SYMLINK` |
| `merge-renames-interop.test.ts` | R1-R4 binary, R6 binary (stage oid), R6 with a driver | `buildScenario`, `mv`, `put`, `chmodX` (fixed), `snapshot` |
| `merge-octopus-interop.test.ts` | one binary mode/content row: still a conflict, as git | its existing pair runner |
| `cherry-pick-interop.test.ts` | binary both ways; text; driver; K2 (file and `AUTO_MERGE`) | `writeWork`, `gitCommit`, `configGit` |
| `revert-interop.test.ts` | binary both ways; text; driver | `writeWork`, `gitCommit` |
| `rebase-interop.test.ts` | binary both ways; text; driver | a `build…` function beside `buildClean` |
| `rebase-merges-interop.test.ts` | binary as a pick, and as the merge line itself; one driver row | a `Shape` beside `twoParentMerge`; `rebaseBoth`, `state` |
| `merge-autostash-interop.test.ts`, `rebase-autostash-interop.test.ts` | HEAD made executable upstream, binary edit dirty in the work tree; a driver twin | `shape`, `setUp`, `mergeBoth` / `rebaseBoth`, `state` |
| `stash-interop.test.ts` | `apply` and `pop`: binary, text, driver | `seed`, `writeBoth`, `readBoth` |
| **held path, writer 1**: `merge-interop.test.ts` | binary, modify/delete, two symlinks, A1: H3, H4, H5, and H2 but for binary (unlink the loose blob); distinct types with our link: H3, H2; K3 and K2 held: H2; changed controls H7: text, binary with theirs' exec bit; **L2**: H3 then `abort` | `writeBoth`, `commitBothStaged`, `branchBoth`, `mergeBoth`, `snapshot` |
| `merge-driver-interop.test.ts` | a driver that exits 1 leaving our bytes: H3, H5; writing others: H7 | `configureDriverBoth` |
| `merge-renames-interop.test.ts` | rename/delete with ours renamed: H2, H3; rename/rename 1to2: H3 at our destination, and an untracked file at the source; H23, H25 | `buildScenario`, `mv`, `put`, `snapshot` |
| **held path, writer 2**: `cherry-pick-interop.test.ts` | the same shapes as writer 1: H3, H5, H2; **L2** | `writeWork`, `gitCommit`, `configGit` |
| `revert-interop.test.ts`, `stash-interop.test.ts` | binary and modify/delete: H3, H5. `rebase-interop.test.ts`: H1 for K2 held, upstream and the branch tip holding the same `f` | as above, per suite |
| `sequencer-sparse-cone-writes-interop.test.ts`, `skip-worktree-present-files-stash-interop.test.ts` | H10, H11 (**L1**), H14, H15 for A1 and modify/delete; `merge` and `cherry-pick` in the first, `stash apply` in the second | `gitIn`, `tagsOf`, `diskOf` of `skip-worktree-present-files-fixtures.ts` |
| `merge-octopus-interop.test.ts` | a binary conflict, deleted on disk: as today | its existing pair runner |
| `stash-apply-index-interop.test.ts` | `apply --index`: binary, text | `seed`, `put` |
| `distinct-types-with-base-interop.test.ts` | T1-T5: `merge` with every base; `cherry-pick`, `revert`, `stash apply` with a file base; T2 edited → refused; T1 and T3 with files in the submodule's directory | its pair runner; gitlinks by `update-index --cacheinfo 160000` |
| `merge-renames-interop.test.ts`, `cherry-pick-interop.test.ts` | S1 binary and driver, S2, S3 (stages and `AUTO_MERGE`) | as above |
| `sequencer-sparse-cone-writes-interop.test.ts` | H26, H27, H29, **L3**, for `merge` and `cherry-pick` | as above |
| `auto-merge-interop.test.ts` | F1 conflict and clean, F2, F3, F4, F5, F6 | `unlinkSync` of one loose object by exact path |

Text rows without a driver are green today; they guard against a regression and are not the red step.
K2 and K3 need a symlink entry in the base: write it with `update-index --cacheinfo 120000`, then let the
side replace it, so no row creates a link on disk. The two-symlinks and distinct-types rows do create one,
so they are POSIX only. H4, and any exec bit read from disk, are POSIX only.
Remove one loose object by exact path, with the commits made before any gc.
A stash or autostash whose *stashed* change is the mode needs a real exec bit: POSIX only.

After the change, run the whole interop families named above, then the scoped mutation run on
`three-way-tree.ts`, `settled-sides.ts`, `merge-renames.ts`, `conflict-files.ts`, `left-alone.ts`,
`split-rename-blobs.ts`, `find-would-overwrite.ts`, `sparse-movers.ts`, `auto-merge-ref.ts`, the two writers, and the
functions changed in `merge.ts` and `stash.ts`.

### Parts

Each part is one green, atomic commit. Paths are under `src/`; `primitives/` is `application/primitives/`.

| Part | Content | Files |
|---|---|---|
| 1 | `conflict-files.ts`, without `mergedId`: both writers, `AUTO_MERGE` and the attribute lookup read it; the 37 direct tests become its table. Behaviour-preserving but for the renormalize row, its red step | new `domain/merge/conflict-files.ts`; `primitives/apply-merge-to-worktree.ts`, `application/commands/internal/merge-worktree-write.ts`; delete `primitives/internal/write-distinct-types-sides.ts` |
| 2 | `settled-sides.ts`, `settleById` (R-1356) **and** `mergedId` (R-1357), one commit: without `mergedId` K2 would write ours' blob. Unit, property and merge/driver interop rows | `domain/merge/three-way-tree.ts` (`resolveBothPresent`, `resolveAddAdd`, `resolveMode`, `splitMode`, `splitContent`), `merge-types.ts`, `conflict-files.ts`, `reports/api.json` |
| 3 | distinct types (R-1361): rows T1-T5, unit and interop. Before part 5, which would otherwise hold T2's file | `three-way-tree.ts` (`resolveKindDispatch`, `resolveAddAdd`, `distinctTypesConflict`), `apply-merge-to-worktree.ts` (`removeDisplacedFile`), `find-would-overwrite.ts` (`resultModesOf`) |
| 4 | 1to2 (R-1362): S1-S3 | `three-way-tree.ts` (`splitContent`, `settleSplitRenames`), `merge-types.ts` (`ContentMergeResult`), `primitives/build-content-merger.ts`, new `primitives/internal/split-rename-blobs.ts`, `merge.ts` (`settleMergeTree`), `apply-merge-to-worktree.ts`, `reports/api.json` |
| 5 | a file left alone (R-1359, R-1360): rows H1-H9, H17-H25, L2 | new `primitives/internal/left-alone.ts` (`pathsKeptAsOurs`); `find-would-overwrite.ts` (`changedPaths`), `domain/diff/index-diff.ts` (`conflictedPaths`), `apply-merge-to-worktree.ts`, `merge.ts` (`persistConflictState`, `writeConflictState`), `merge-worktree-write.ts`, `octopus-worktree.ts` |
| 6 | the sparse half: rows H10-H16, H26-H31, L1, L3 (R-1360, R-1362) | `left-alone.ts` (`pathsLeftAlone`), `primitives/internal/sparse-movers.ts`, `find-would-overwrite.ts` (`findWouldOverwrite`), and the callers of part 5 |
| 7 | a `merge` that fails part-way: F1-F6 | `merge.ts`, `merge-worktree-write.ts`, `internal/reset-worktree.ts` (`WorktreeRefusal`), `primitives/internal/auto-merge-ref.ts`, `stash.ts` (`createStashCommits`) |
| 8 | rename/add (R-1358); rename interop rows, `chmodX` | `domain/merge/merge-renames.ts` (`sourceResult`, `threeWayMode`) |
| 9 | consumer interop twins; document corrections | the suites above |

Until part 6, a kept skip-worktree path is left alone (H10-H13 red, not asserted); until part 7, the four rows of F1
and those of F5 differ. Neither is pinned before its part, and all ship in one PR.

Parts 2 and 8, signatures removed: `resolveMode(base, our, their: FlatTreeEntry): FileMode`,
`splitMode({ base, ours, theirs }: SplitRename): FileMode`,
`threeWayMode(base, our, their: FlatTreeEntry): FileMode`. `mergeTrees`, `mergeEscapedTrees`,
`ContentMerger`, `sourceResult` and `collidingSourceMerges` keep theirs.

Other parts, signatures today → after:

```ts
// unchanged; conflicts.flatMap(conflictFiles) inside
conflictResultTree(ctx, outcomes, conflicts, merged): Promise<ObjectId>
createMergeResultWriter(ctx, outcomes, conflicts): Promise<WorkingTreeWriter>
// part 1
survivingPathsOf(outcomes, conflicts) → survivingPathsOf(outcomes, files: ReadonlyArray<ConflictFile>)
// part 3
distinctTypesConflict(path, our, their, labels, reserved, base?) → (path, base | undefined, our, their, scope: PathScope)  // private
removeDisplacedFile(ctx, conflict): Promise<void>          // unchanged
resultModesOf(outcomes): ReadonlyMap<FilePath, FileMode>   // unchanged
// part 4
stageSplitRenameBlobs(ctx, conflicts): Promise<ReadonlyMap<MergeConflict, MergeConflict>>   // merge.ts → split-rename-blobs.ts, private
stagingSplitRenames(ctx, result: TreeMergeResult): Promise<Pick<TreeMergeResult, 'outcomes' | 'conflicts'>>  // new
// part 5
changedPaths(outcomes, conflicts, ours) → (…, kept: ReadonlySet<FilePath> = NOTHING_KEPT)
writeConflictWorktree(ctx, outcomes, conflicts, changed) → (…, leftAlone)            // private
writeConflictingWorkingTree(ctx, outcomes, conflicts, changed, matcher) → (…, leftAlone)  // merge.ts, octopus-worktree.ts
// part 6
retireOnConflictStop(ctx, conflicts, kinds) → (…, leftAlone)                         // merge.ts, octopus-worktree.ts
findWouldOverwrite(ctx, paths, currentIndex, removed?, resultModes?) → (…, sparse?: SparseMatcher)
findOverwriteRefusal(ctx, changed, outcomes) → (…, sparse?: SparseMatcher)           // octopus passes none
retireSparseMovers(ctx, { currentIndex, conflicts, assumed }, rawSparse) → { …, leftAlone }
// part 7
writeConflictState(…): Promise<void> → Promise<WorktreeRefusal | undefined>          // private
recordAutoMerge(ctx, tree: ObjectId): Promise<() => Promise<void>>                   // new
```

Traps: `merge.ts` `writeConflictState` already has a local named `kept`. `lstatIfPresent` is in
`internal/fs-probes.ts`. `ctx.promisor` is always wired by `openRepository`, so it does not tell a partial clone.
`attemptNonConflictTree` is shared with `rebase-merges-steps.ts`: do not turn its throws into refusals there.

## Out of scope

- **Virtual merge bases.** On a criss-cross history git merges the bases first; tsgit takes one. One
  binary criss-cross row conflicts in tsgit for that reason, before and after this change.
- **`octopus` and `resolve` strategies.** Outcomes unchanged: 42 rows, the same verdict before and after.
- **Two gitlinks that conflict over a gitlink base.** tsgit throws `UNSUPPORTED_OPERATION`, before and after. R-1361 does
  not give it for free: git also looks inside a checked-out submodule for a commit that contains both.
- **`--abort` over our submodule's populated directory** (8 rows). git keeps the directory; tsgit refuses the abort with
  `WORKING_TREE_DIRTY`, on main too, from the reset code this change does not touch.
- **`-s resolve` over a gitlink and a file** (8 rows), or two symlinks: `octopus-entry.ts`, as on main.
- **A clean change at a skip-worktree path with no sparse checkout.** git keeps the bit, tsgit clears it, as on main.
- **`rebase` reading blobs for patch ids.** `computePatchId` reads every blob of every commit on both
  sides; git compares headers first. So H2 cannot be reached through `rebase` in tsgit.
- **What a failed `cherry-pick` leaves**, and a failed `-s resolve`. Other debris than git's, before and after.
- **`mergeCollidingRenameSources` dropping `directoryRenames`.** Proved beside R6, not an id or mode rule.
- **Backlog 31.5 and the SIGPIPE flake in `alternates-stream-interop.test.ts`.** Excluded by the brief.
