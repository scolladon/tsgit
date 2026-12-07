# Design — merge a mode-only side

> Brief: backlog 32.43 — a path whose mode changed on one side and whose content changed on the
> other must merge as git's ort merges it: blob id and mode resolved separately, with no content
> merge and no driver call when the blob ids settle the content.
> Status: revised against R-1356–R-1359; no decision open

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
4. Sides of different kinds keep today's outcomes (distinct types, type change).
5. The `octopus` and `resolve` strategies keep today's outcomes: git's `git-merge-one-file`
   conflicts on these paths, and tsgit already matches it through other code.
6. A mode-clash conflict settled on the entry our tree holds at that path leaves the file alone: not
   judged for local changes, not written, its blob not read (R-1359). A skip-worktree file is the
   exception, as in git.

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

**The file of a mode-clash conflict (R-1359).** git's ort checks out HEAD's tree against the result's, and
an equal entry is no change: the file is neither checked nor written. Two groups follow:

- **held**: the settled entry equals ours. A1, K3, and K2 with ours `B644` / theirs `A755`;
- **changed**: it does not. K2 with ours `A644` / theirs `B755`.

210 rows: the settled blob present and missing; clean, edited, deleted and exec-bit-only work file;
`merge`, `cherry-pick`, `revert`, `stash apply`, `rebase`. Prototype: 199 match; the 11 others are named
below. tsgit on main: 44 match.

| Row | Group, work file, blob | git 2.56.1 | tsgit today | Prototype |
|---|---|---|---|---|
| H1 | held, clean, present | exit 1; the unmerged stages; file = ours; `AUTO_MERGE` = settled id at our mode; status `AA` (A1) or `UU` | same (K2: markers) | match |
| H2 | held, clean, **missing** | as H1 | `OBJECT_NOT_FOUND`, no stages | match, but `rebase` |
| H3 | held, **edited**, present or missing | as H1, **the edit is kept** | `WORKING_TREE_DIRTY`, nothing written | match |
| H4 | held, **exec bit only**, either | as H1, the file keeps its own bit | `WORKING_TREE_DIRTY` | match |
| H5 | held, **deleted**, either | as H1, **the file stays absent** | file written again; missing: `OBJECT_NOT_FOUND` | match |
| H6 | changed, clean or deleted, present | exit 1; stages 1-3; file = B at our mode | markers | match |
| H7 | changed, edited or exec bit only, either | refused, nothing written | refused when both blobs are present | match |
| H8 | changed, clean, **missing** | dies reading B | `OBJECT_NOT_FOUND` | refused too; git leaves other debris |
| H9 | `rebase`, held or changed, dirty | refused before it starts | same | match |

Unmerged stages carry no stat data in either tool, so there is none to compare. H2 under `rebase`: git
stops with the conflict; tsgit throws while computing patch ids, before it merges (see *Out of scope*).
The 11 rows are H2 and H8 under `rebase`, and the debris of H8.

Where the file would have to be put back or removed (`merge` and `cherry-pick`, some with
`stash apply`; all match in the prototype unless said):

| Row | State, held | git 2.56.1 |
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

When a missing blob does stop `merge` (H10, H12, H24), tsgit leaves an `AUTO_MERGE` that git clears;
that is so for any unreadable blob, today and after.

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

### `mergedId` (R-1357)

`MergeConflict` gains, beside `mergedMode`:

```ts
/** Blob settled without a content merge when only the modes clash; the file holds it, the stages keep their own. */
readonly mergedId?: ObjectId;
```

Readers, each `conflict.mergedId ?? conflict.ourId` where it reads `conflict.ourId` today, after the
`conflictContent` test:

- `src/application/commands/internal/merge-worktree-write.ts` `readOursBlob` — the file, for `merge`;
- `src/application/primitives/apply-merge-to-worktree.ts` `conflictBytes` (final arm) — the file, other consumers;
- the same file, `conflictBlobId` (final return) — `AUTO_MERGE` and the result's `.gitattributes`.

Without it the domain, which holds no bytes, cannot say "theirs' blob" when ours' id equals the
base's (K2, G2): those readers fall back to ours.

`conflictBytes` carries a Stryker marker claiming that skipping its final arm changes nothing, because
the file already holds ours. H6 makes the claim false: delete the marker.

### A file left alone (R-1359)

**Every reach for the blob, on the way to the conflict:**

| Step | Today | After |
|---|---|---|
| content merge, driver | reads both sides | not reached (R-1356) |
| `findWouldOverwrite` → `compareAndRefresh`, over `changed` | judges the file, so refuses H3 and H4 | path not in `changed` |
| `materialiseConflictBytes` → `readOursBlob` (`merge`) | reads it | conflict not handed to the write wave |
| `conflictBytes` (other commands) | reads it | same |
| `writer.writeBytes`: attributes, EOL, smudge | converts | same |
| `conflictResultTree` → `conflictBlobId` → `AUTO_MERGE` | id only; trees are written without reading blobs | unchanged |
| `createMergeResultWriter` → `resultAttributeLookup` | id only, unless the path is `.gitattributes` (H21, right as it is) | unchanged: keeps the **whole** conflict list |
| `withConflictStopStats` | stage 0 only | unchanged |
| `retireSparseMovers` | skips every conflicted path | skips only the written ones (H14) |
| `computePatchId` (`rebase`) | reads it | unchanged, out of scope |

**Change 1 — not judged.** `changedPaths` (`src/application/primitives/find-would-overwrite.ts`),
signature unchanged, skips such a conflict:

```ts
/** A mode clash settled on the entry ours' tree holds there: git's checkout sees no change. */
const leavesOurFile = (conflict: MergeConflict, ours: ReadonlyMap<FilePath, TreeSide>): boolean => {
  if (conflict.mergedId === undefined) return false;
  const held = ours.get(conflict.path);
  return held?.id === conflict.mergedId && held.mode === conflict.ourMode;
};
```

`TreeSide` names the existing inline `{ readonly id: ObjectId; readonly mode: FileMode }`. The test
reads **our tree at the path**, never `conflict.ourId`: H24 and H25 have equal ids and a file to write.

**Change 2 — not written.** New `src/application/primitives/internal/written-conflicts.ts`:

```ts
interface ConflictStop {
  readonly changed: ReadonlySet<FilePath>;
  readonly currentIndex: GitIndex;
  readonly sparse: SparseMatcher | undefined;
}

/** The conflicts whose file the stop writes: all but a mode clash our file already settles. */
export const writtenConflicts = (
  ctx: Context, conflicts: ReadonlyArray<MergeConflict>, stop: ConflictStop,
): Promise<ReadonlyArray<MergeConflict>>;
```

A conflict is written when:

1. `mergedId === undefined`, or `changed` holds its path; else
2. its index entry has the skip-worktree bit, and either `isExcluded` holds or there is no `sparse`
   (H10, H11); else
3. it has the bit and `lstatIfPresent` finds nothing at the path (H12).

Otherwise it is not (H2-H5, H13-H17). With no conflict past test 1 it returns `conflicts` before it
looks at the index. `sparse` is the judging matcher both writers already hold.

**Change 3 — the callers.**

| Caller | Change |
|---|---|
| `materialiseConflict` (`apply-merge-to-worktree.ts`) | computes `written` after `mergeEntryKinds`; passes it to `writeConflictWorktree` and as `retireSparseMovers`' `conflicts`. The path gate, `conflictResultTree` and `buildUnmergedIndex` keep `merged.conflicts` |
| `writeConflictWorktree` (private) | its `conflicts` become `{ recorded, written }`: `recorded` goes to `createMergeResultWriter`, `written` to everything else, `survivingPathsOf` included (H19) |
| `writeConflictState` (`merge.ts`) | computes `written` under the index lock; passes it to `writeConflictingWorkingTree` and `retireOnConflictStop`. `conflictResultTree`, `writeStopState` and `buildConflictIndexEntries` keep `result.conflicts` |
| `writeConflictingWorkingTree` (`merge-worktree-write.ts`) | same `{ recorded, written }` parameter |
| `writeOctopusConflict` (`octopus-worktree.ts`) | passes its `marked` list as both: it never builds a `mergedId` |

`writeConflictToTree`, `writeMarkedConflict`, `readOursBlob` and `conflictBytes` need nothing more than
`mergedId`: an unwritten conflict does not reach them. H11 needs no force flag, since the path is not
judged and the writer replaces what it finds.

Comments that become wrong: "a conflict is always written" (`isMaterialised`), "A conflicted path is
always written, so it never retires" (`conflictedPaths` in `sparse-movers.ts`), "Conflicted paths are
materialised even when sparse-excluded" (`writeConflictingWorkingTree`), and the header of
`find-would-overwrite.ts`.

The prototype of all three changes passes 4 932 of 4 933 unit tests (`test/unit/domain/merge`, the merge,
sequencer, stash and sparse suites); the one failure is the re-expected row named below.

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
| Result kinds | `conflict` → the clean kind on P2, P3, P9, P14, P16, K1, K4, G1, G3, R1-R4; a throw → clean on P12, P13, P15; a throw → `conflict` on H2-H5 and H11 |
| Work file | held mode clash: kept as found (H3-H5), removed when outside the sparse patterns (H14) |
| Local changes | a held mode clash no longer raises `WORKING_TREE_DIRTY` / `would-overwrite`; it does on K2 changed (H7), and whenever another path the merge changes is dirty |
| `conflicts[].type` | no new value; on K2, K3 and A1 the type stays `content` / `add-add` |
| `contentVerdict` | `'clean'` on every mode clash. Today a binary one says `'binary'` (or its type is `binary`). No code in `src` reads it |
| `conflictContent` | absent on a mode clash; readers fall back to `mergedId` |
| Public types | `mergedId?` added; no public signature changes |
| Cost | strictly fewer blob reads; one kind test and at most three string compares per path both sides hold and changed. A conflict stop holding a held mode clash reads the index once more; others read nothing more |

### Documents and tests that pin the old behaviour

- `test/unit/domain/merge/merge-renames.test.ts`, "Given a rename whose source the other side only
  made executable, onto its own addition" expects `mergedSource`. It is the only unit test of the
  merge families that fails under the prototype (1 120 others pass: `test/unit/domain/merge`,
  `merge.test.ts`, `apply-merge*`, `merge-colliding*`, `build-content*`). New expectation:
  theirs holds `{ id: ID_OTHER, mode: EXECUTABLE }`.
- `docs/design/diff-and-merge.md` section 8: the `ContentMergeContext` comment leaves the mode-only
  short-circuit to the caller, and the "invoked iff" comment does not mention ids. Correct both.
- `three-way-tree.ts`: the `resolveMode` precondition comment goes with the function.
- `reports/api.json`: regenerate with `npm run docs:json` (`mergedId` is on an exported type; the
  pre-push gate checks it).
- `docs/BACKLOG.md`: tick 32.43 and drop its release-order row.

## Decision candidates

None open. Settled:

| # | Choice | Ruling |
|---|---|---|
| DC1 | The short-circuit stands after the same-kind test, for any base | R-1356 |
| DC2 | Optional `MergeConflict.mergedId`, three readers | R-1357 |
| DC3 | A rename/add source settles by id and mode | R-1358 |
| DC4 | A held mode clash leaves the file alone and reads no blob | R-1359, against the recommendation (the ledger); D-5 amended |

R-1359 raised no new choice: git's answer is taken on every row, local edits (H3) and the overwritten
skip-worktree file (H11) included. Commit type `fix(merge):` without `!` (D-6).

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
| same | kind guard, one row each: base `A644`, ours `L:A`, theirs `A755` → distinct types; base of another id, ours gitlink `A`, theirs `A644` → type change | distinct-types groups |
| same | base-equality returns still needed: ours equals the base, theirs another kind with another id → theirs; mirrored | decision-table group |
| same, add/add group | A1 → `add-add`, `mergedId`, `contentVerdict: 'clean'`; same id, gitlink / regular → bare `add-add` | add/add group |
| `test/unit/domain/merge/three-way-tree.properties.test.ts` | see below | `arbitraries.ts` gains `arbMergeSides` |
| `test/unit/domain/merge/merge-renames.test.ts` | the pinned row above, re-expected; `collidingSourceMerges` lists nothing for a mode-only source, nor for equal ids; a source whose kind the other side changed keeps today's result | `tree`, `entry`, `RENAME`, `listed` |
| `test/unit/application/commands/merge.test.ts` | `materialiseConflictBytes` with `mergedId` reads that blob; with both, `conflictContent` wins | its existing `materialiseConflictBytes` rows |
| `test/unit/application/primitives/apply-merge-to-worktree.test.ts` | K2 end to end: the file and `AUTO_MERGE` hold `mergedId`, the stages their own ids | existing conflict rows |
| same suite, "held mode clash" (R-1359) | over A1, K3, K2 held, each with the settled blob never written to the store: `conflict`, stages, file bytes unchanged (H2); edited file kept (H3); deleted file absent (H5). K2 changed, edited → `would-overwrite` (H7) | `writeBlob`, `treeWith`, `indexEntry`, `index`, `readWork`; for a missing blob, put its computed id in the tree |
| `merge.test.ts`, the `merge` twin | the same rows through `merge`: result `conflict`, never `WORKING_TREE_DIRTY` or `OBJECT_NOT_FOUND`; and one held clash beside an ordinary conflict, which is still written | its conflict-stop rows |
| `find-would-overwrite.test.ts`, `changedPaths` | held → path absent from the set. One row per condition: no `mergedId` but ours' id → present; our tree lacks the path (H24) → present; `ourId` equals `mergedId` but our tree's id differs (H25) → present; tree mode differs from `ourMode` → present | `changedPaths` is imported there |
| `apply-merge-to-worktree.test.ts`, sparse | H10, H11, H12, H13, H14, H15; `merge.test.ts` repeats H10 and H14 | its sparse rows; they cover `written-conflicts.ts`, no new file |
| same | H19 (the directory goes); H21 (`.gitattributes` deleted on disk, `n.txt` still CRLF) | same |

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
| **held mode clash, writer 1**: `merge-interop.test.ts` | H2 (unlink the loose blob), H3, H4, H5 for A1; H2 for K3 and K2 held; H7 and H6 for K2 changed; H23, H25 in `merge-renames-interop.test.ts` | `writeBoth`, `commitBothStaged`, `branchBoth`, `mergeBoth`, `snapshot` |
| **held mode clash, writer 2**: `cherry-pick-interop.test.ts`, `revert-interop.test.ts`, `stash-interop.test.ts` | H2, H3, H5 for A1; H2 for K2 held. `rebase-interop.test.ts`: H1 only for K2 held, upstream and the branch tip holding the same `f` | as above, per suite |
| `sequencer-sparse-cone-writes-interop.test.ts`, `skip-worktree-present-files-stash-interop.test.ts` | H10, H11, H14, H15; `merge` and `cherry-pick` in the first, `stash apply` in the second | `gitIn`, `tagsOf`, `diskOf` of `skip-worktree-present-files-fixtures.ts` |
| `stash-apply-index-interop.test.ts` | `apply --index`: binary, text | `seed`, `put` |

Text rows without a driver are green today; they guard against a regression and are not the red step.
K2 and K3 need a symlink entry in the base: write it with `update-index --cacheinfo 120000`, then let the
side replace it, so no row creates a link on disk. H4, and any exec bit read from disk, are POSIX only.
Remove one loose object by exact path, with the commits made before any gc.
A stash or autostash whose *stashed* change is the mode needs a real exec bit: POSIX only.

After the change, run the whole interop families named above, then the scoped mutation run on
`three-way-tree.ts`, `settled-sides.ts`, `merge-renames.ts`, `find-would-overwrite.ts` (`changedPaths`)
and `written-conflicts.ts`.

### Parts

| Part | Content | Files |
|---|---|---|
| 1 | `settled-sides.ts`, `settleById` (R-1356); unit, property and merge/driver interop rows | `three-way-tree.ts` (`resolveBothPresent`, `resolveAddAdd`, `resolveMode`, `splitMode`, `splitContent`) |
| 2 | `mergedId` (R-1357). Part 1 alone would write ours' blob on K2, so it lands first or in the same commit | `merge-types.ts`, `merge-worktree-write.ts`, `apply-merge-to-worktree.ts`, `reports/api.json` |
| 3 | a file left alone (R-1359): `leavesOurFile`, `writtenConflicts`, the two writers; unit and interop rows H1-H25. Needs part 2 | `find-would-overwrite.ts` (`changedPaths`), new `internal/written-conflicts.ts`, `apply-merge-to-worktree.ts` (`materialiseConflict`, `writeConflictWorktree`), `merge.ts` (`writeConflictState`), `merge-worktree-write.ts` (`writeConflictingWorkingTree`), `octopus-worktree.ts` (`writeOctopusConflict`), `sparse-movers.ts` (comment) |
| 4 | rename/add (R-1358); rename interop rows, `chmodX` | `merge-renames.ts` (`sourceResult`, `threeWayMode`) |
| 5 | consumer interop twins; document corrections | the suites above |

Current signatures being changed: `resolveMode(base, our, their: FlatTreeEntry): FileMode` (removed),
`splitMode({ base, ours, theirs }: SplitRename): FileMode` (removed),
`threeWayMode(base, our, their: FlatTreeEntry): FileMode` (removed). `mergeTrees`,
`mergeEscapedTrees`, `ContentMerger`, `sourceResult` and `collidingSourceMerges` keep theirs.

Part 3, current signatures:

```ts
// find-would-overwrite.ts — unchanged
changedPaths(outcomes, conflicts, ours: ReadonlyMap<FilePath, { id; mode }>): ReadonlySet<FilePath>
// apply-merge-to-worktree.ts, private: conflicts → { recorded, written }
writeConflictWorktree(ctx, outcomes, conflicts, changed): Promise<void>
// merge-worktree-write.ts: conflicts → { recorded, written }; two callers: merge.ts, octopus-worktree.ts
writeConflictingWorkingTree(ctx, outcomes, conflicts, changed, matcher): Promise<void>
// unchanged; now given the written conflicts
retireOnConflictStop(ctx, conflicts, kinds): Promise<SparseRetirement>
retireSparseMovers(ctx, { currentIndex, conflicts, assumed }, rawSparse): Promise<SparseRetirement>
```

## Out of scope

- **Virtual merge bases.** On a criss-cross history git merges the bases first; tsgit takes one. One
  binary criss-cross row conflicts in tsgit for that reason, before and after this change.
- **`octopus` and `resolve` strategies.** Already match git.
- **The not-rewritten rule on other conflicts.** git applies it to every conflict whose result equals
  HEAD's entry: `binary`, binary add/add, two symlinks, modify/delete with ours kept. tsgit refuses an
  edited file, restores a deleted one, and needs the blob. R-1359 covers mode clashes only.
- **`rebase` reading blobs for patch ids.** `computePatchId` reads every blob of every commit on both
  sides; git compares headers first. So H2 cannot be reached through `rebase` in tsgit.
- **What a failed `merge` leaves.** `AUTO_MERGE` stays when a blob cannot be read; git clears it.
- **`mergeCollidingRenameSources` dropping `directoryRenames`.** Proved beside R6, not an id or mode rule.
- **Backlog 31.5 and the SIGPIPE flake in `alternates-stream-interop.test.ts`.** Excluded by the brief.
