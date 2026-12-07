# Design — merge a mode-only side

> Brief: backlog 32.43 — a path whose mode changed on one side and whose content changed on the
> other must merge as git's ort merges it: blob id and mode resolved separately, with no content
> merge and no driver call when the blob ids settle the content.
> Status: draft → self-reviewed ×3 → awaiting decisions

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
DOCTRINE D-2 and D-5 (fold whole), D-6 (a verdict change ships as `fix(merge):` without `!`).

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
| K2 | `L:A`; `A644`/`B755` or `A755`/`B644`, both ways | conflict, stages 1-3; file and `AUTO_MERGE` = **B**, no markers, at **ours' mode** | conflict, file = markers or driver output | match, needs DC2 |
| K3 | `L:A`; `B644`/`B755`, `A644`/`A755` | conflict, stages 1-3; file = that blob at ours' mode | same; with a driver, its output | match |
| K4 | `A644` or `A755`; `L:A` / `L:B`, both ways | clean, `L:B` | `content` conflict | match |
| K5 | K4 with `-X ours` (`L:A` ours) or `-X theirs` (`L:A` theirs) | clean, `L:B` | `L:A` | match |
| K6 | K1 and K2 with `-X` favouring the `A` side | as K1, K2 | `A` kept | match, K2 half needs DC2 |
| G1 | gitlink `A`; `A644`/`B644` | as K1 | as K1 | match |
| G2 | gitlink `A`; `A644`/`B755` | as K2 | as K2 | match, needs DC2 |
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
| R6 | rename/add: rename + mode to `g` / edit of `f` + add of `g`, both ways | stage of the renamed side = `B755` | binary: stage holds `A` (one way); driver: runs, stage holds its output | match, needs DC3 |
| R7 | rename/add: rename + edit / mode-only `f` + add of `g`; and `B755`/`B644` | as R6 | driver: runs | match, needs DC3 |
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

### The short-circuit in `three-way-tree.ts`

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
and modes (`sideIdsAt`), `contentVerdict: 'clean'`, `mergedId: id` (DC2), and neither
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

### `mergedId` (DC2)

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

### rename/add source (DC3)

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
| Result kinds | `conflict` → the clean kind on P2, P3, P9, P14, P16, K1, K4, G1, G3, R1-R4; a throw → clean on P12, P13, P15 |
| `conflicts[].type` | no new value; on K2, K3 and A1 the type stays `content` / `add-add` |
| `contentVerdict` | `'clean'` on every mode clash. Today a binary one says `'binary'` (or its type is `binary`). No code in `src` reads it |
| `conflictContent` | absent on a mode clash; readers fall back to `mergedId` |
| Public types | `mergedId?` added (DC2); no signature changes outside the module |
| Cost | strictly fewer blob reads; one kind test and at most three string compares per path both sides hold and changed |

### Documents and tests that pin the old behaviour

- `test/unit/domain/merge/merge-renames.test.ts`, "Given a rename whose source the other side only
  made executable, onto its own addition" expects `mergedSource`. It is the only unit test of the
  merge families that fails under the prototype (1 120 others pass: `test/unit/domain/merge`,
  `merge.test.ts`, `apply-merge*`, `merge-colliding*`, `build-content*`). New expectation:
  theirs holds `{ id: ID_OTHER, mode: EXECUTABLE }`.
- `docs/design/diff-and-merge.md` section 8: the `ContentMergeContext` comment leaves the mode-only
  short-circuit to the caller, and the "invoked iff" comment does not mention ids. Correct both.
- `three-way-tree.ts`: the `resolveMode` precondition comment goes with the function.
- `reports/api.json`: regenerate with `npm run docs:json` (DC2 touches an exported type; the
  pre-push gate checks it).
- `docs/BACKLOG.md`: tick 32.43 and drop its release-order row.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC1 | Where the short-circuit stands | **A** after the same-kind test, for any base (none, same kind, another kind). **B** only when base and both sides are of one kind, the backlog's fix shape | **A** | B leaves A2, K1, K3 with a driver, K4, K5, G1, G3 and R8 red. A is the same function, one call earlier, and is where git has it (D-2, D-5) |
| DC2 | The file's content when ids settle and modes clash with ours at the base's id (K2, G2) | **A** optional `MergeConflict.mergedId`, three readers. **B** do not settle that case: today's markers stay, recorded in `docs/known-divergences.md` | **A** | Pinned difference in the file and in `AUTO_MERGE`, inside the function under change; additive type, not breaking (D-6). B saves a field and three `??` |
| DC3 | rename/add source (R6, R7), in `merge-renames.ts` | **A** fold: four lines in `sourceResult` plus the shared helper. **B** ledger | **A** | Same rule, same cause; in R6 the binary stage holds the wrong blob (D-2) |
| DC4 | A mode-clash conflict (A1, K3) whose blob is missing from the store: git stops with the conflict, since the file already holds it; tsgit throws `OBJECT_NOT_FOUND`, today and after the change | **A** ledger row in `docs/known-divergences.md`. **B** skip the file write when the settled entry equals ours | **A** | Corrupt store plus a mode-clash conflict; B changes how both writers treat a conflicted file, for that one case |

Already decided, not candidates: commit type `fix(merge):` without `!` (D-6).

## Test strategy

Red first, per row. Titles Given/When/Then, AAA, `sut`.

A row that says "no content merge" passes a `ContentMerger` that **throws**; the interop twin uses a
driver that writes a marker file. No call-count spy (lesson 011).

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
| `stash-apply-index-interop.test.ts` | `apply --index`: binary, text | `seed`, `put` |

Text rows without a driver are green today; they guard against a regression and are not the red step.
A stash or autostash whose *stashed* change is the mode needs a real exec bit: POSIX only.

After the change, run the whole interop families named above, then the scoped mutation run on
`three-way-tree.ts`, `settled-sides.ts` and `merge-renames.ts`.

### Parts

| Part | Content | Files |
|---|---|---|
| 1 | `settled-sides.ts`, `settleById`, DC1; unit, property and merge/driver interop rows | `three-way-tree.ts` (`resolveBothPresent`, `resolveAddAdd`, `resolveMode`, `splitMode`, `splitContent`) |
| 2 | `mergedId`, DC2. Part 1 alone would write ours' blob on K2, so it lands first or in the same commit | `merge-types.ts`, `merge-worktree-write.ts`, `apply-merge-to-worktree.ts`, `reports/api.json` |
| 3 | rename/add, DC3; rename interop rows, `chmodX` | `merge-renames.ts` (`sourceResult`, `threeWayMode`) |
| 4 | consumer interop twins; document corrections | the suites above |

Current signatures being changed: `resolveMode(base, our, their: FlatTreeEntry): FileMode` (removed),
`splitMode({ base, ours, theirs }: SplitRename): FileMode` (removed),
`threeWayMode(base, our, their: FlatTreeEntry): FileMode` (removed). `mergeTrees`,
`mergeEscapedTrees`, `ContentMerger`, `sourceResult` and `collidingSourceMerges` keep theirs.

## Out of scope

- **Virtual merge bases.** On a criss-cross history git merges the bases first; tsgit takes one. One
  binary criss-cross row conflicts in tsgit for that reason, before and after this change.
- **`octopus` and `resolve` strategies.** Already match git.
- **Skipping the rewrite of a conflicted file that already holds the result.** See DC4.
- **`mergeCollidingRenameSources` dropping `directoryRenames`.** Proved beside R6, not an id or mode rule.
- **Backlog 31.5 and the SIGPIPE flake in `alternates-stream-interop.test.ts`.** Excluded by the brief.
