# Plan — virtual merge base

> Source: design doc `docs/design/virtual-merge-base.md` (@41260959) · Rulings R-1370..R-1379
> (also binding on these paths: R-226, R-947, R-956, R-1356..R-1369; DOCTRINE D-2, D-4, D-5, D-6, D-7)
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

## How the design's Parts table maps here

The design's eight parts are re-cut so every interop row that is red before the `merge`
switch ships in a part that turns it green, and no part exceeds 6 files:

| Here | Design part | Content |
|---|---|---|
| 1 | 1 | `settleVirtualAncestor` (domain post-pass) + 2to1 type guard |
| 2 | 2 (half) | content merger `depth`: marker size, `-X` side dropped |
| 3 | 4 | `mergeBasesFrom` + synthetic virtual commit (U8 red branch) |
| 4 | 5 (DC10 = a, R-1379) | `shiftMergeSide` writes the spliced tree (outer, one base) |
| 5 | 5 | `resolveMergeBaseTree` core: fold, nesting, labels, written virtual tree |
| 6 | 7 | `rebase --rebase-merges` consumer (R, its conflict twin, U5) |
| 7 | 6 (headline) | `merge` / `pull` consumer: H, O, T, F, N, E, L, S, G, X, U7, U8 |
| 8 | 2 (other half) | inner binary → base bytes, `merge.<driver>.recursive`; I rows, U6 |
| 9 | 3 + 5 | `directoryRenames: 'none'`, rename options, renormalize, subtree inside; I13, U1–U4 |
| 10 | 8 | bench pair (R-1376, D-7) |

The design's "tree writer moved to `primitives/write-merged-tree.ts`" is replaced by the
existing primitive `synthesizeResultTree` (see DC-A); that drops the move entirely.

## Decision candidates

Load-bearing choices not settled by R-1370..R-1379. The plan is written to each
recommendation; the "if not" column says what changes.

| # | Choice | Alternatives (≤3) | Recommendation | Why / if not |
|---|---|---|---|---|
| DC-A | How the inner merge writes the virtual tree | (a) reuse `synthesizeResultTree` (src/application/primitives/synthesize-tree-from-index.ts:273, "a merge's result tree, written as git's ort writes it", already used by `conflictResultTree` for `AUTO_MERGE`) over `stage0Entry` leaves; (b) the design's move of `writeNestedTree`/`collectLeaves`/`synthesiseMergedTree` out of merge.ts into a new `primitives/write-merged-tree.ts` (moves ~200 lines and the `writeNestedTree (direct)` block of merge.test.ts:2925–3217); (c) a third writer local to the new primitive | **(a)** | Same depth bound and tree bytes, zero code moved, no duplicate writer for jscpd to flag. If (b): insert a refactor part before Part 5 (4 files: new primitive + test, merge.ts, merge.test.ts) and Part 5 imports it instead |
| DC-B | Floor twin of the bench pair (Part 10) | (a) floor = `merge.run` of a same-size **single-base** twin (same files, same edits, no criss-cross) + `repo.primitives.mergeBase([main, dev], { all: true })` over the criss-cross tips, in one `sut`; (b) floor = (a) without the walk (ratio then also absorbs the walk); (c) floor = the criss-cross merge under `-s ours` (walk + commit, no tree merge) | **(a)** | D-7: the floor is the command's settled cost plus only the work no implementation avoids; git always walks with `all`, so the walk belongs in the floor and the ratio isolates the virtual-base merge. (b) hides a walk regression; (c) drops the outer tree merge the sut also pays |
| DC-C | Label API for a string base label | (a) additive `mergeLabelsWithBase(revName, baseLabel: string)` in merge-labels.ts, with `mergeLabels(revName, base?)` re-expressed over it (octopus keeps calling it, unchanged); (b) the design's signature change `mergeLabels(revName, baseLabel: string)` (forces octopus-merge.ts and merge.ts edits into Part 6 → 7 files) | **(a)** | Behaviour identical; keeps Part 6 at 5 files. If (b): Part 6 also edits octopus-merge.ts:114 (`base === undefined ? '' : abbreviateOid(base.id)`) and merge.ts:1514 (transitional abbreviation), and must drop its unit file to stay ≤6 |
| DC-D | Settle of the two types the design calls unreachable inside (`binary`, `file-location`) — the pure function must still be total and 100 % covered | (a) `binary` → the base's entry (none without base), `file-location` → like `content` (`conflictContent` bytes, else `mergedId`, at `mergedMode ?? ourMode`); (b) both throw `invalidMergeInput('unreachable …')`; (c) `binary` → empty blob, `file-location` → base entry | **(a)** | (a) is what git's ort leaves in the tree for those outcomes at depth > 0 (`ll_binary_merge` with `virtual_ancestor` keeps the base; a file-location move keeps the file at its new path), and it makes H5–H8 match even before Part 8. (b) is a reachable throw if a later change re-enables directory renames inside; if (b), H5–H8 and the binary X cells move from Part 7 to Part 8 |

Notes (not decisions):
- I3's OUTER result (gitlink conflict, git rc=1 stages 1/2/3) hits tsgit's existing
  `UNSUPPORTED_OPERATION "conflict type 'gitlink' not supported in v1"` refusal — already a
  recorded known divergence (docs/known-divergences.md, "(merge) Two sides that move the same
  submodule are refused"). Part 8 pins that row as the known divergence; the I3 virtual-tree
  entry (O's gitlink) is proven in Part 1 / Part 5 units.
- No new PUBLIC symbol: every new export (`settleVirtualAncestor`, `VirtualLeaf`,
  `mergeBasesFrom`, `VirtualCommit`, `resolveMergeBaseTree`, `MergeBaseTree`, the label
  constants, `mergeLabelsWithBase`) is consumed only inside `src/` and none is re-exported
  from `src/index*.ts` (the domain merge barrel is not re-exported). So no `reports/api.json`
  regeneration, no facade, no doc-coverage page. Commits are `fix(...)` without `!` (D-6).
- Exports land one or two parts before their consumer (Parts 1, 3 → used in Part 5);
  `check:dead-code` only runs at the phase gate, after Part 5, so this is expected.

## Requirement map

| Req | Parts |
|---|---|
| R1 every base asked; 0/1/n handling | 5 (primitive), 6 (rebase -r), 7 (merge, pull) |
| R2 fold order, `one` = accumulated / synthetic | 3, 5 |
| R3 inner settings + settle + writes | 1, 2, 4, 5, 8, 9 |
| R4 base labels at every depth | 5, 6, 7 |
| R5 ff / up-to-date / unrelated unchanged | 6, 7 (G1–G4) |
| R6 resolve / trivial decline | 7 (T1–T3) |
| R7 AUTO_MERGE, MERGE_MSG, stage 1 | 7 (S1–S3), 8 |
| R8 no regression | every part's GUARD rows + phase `npm run validate` |

## Part 1 — settle an inner merge's conflicts into virtual-base entries

### Context

Files this part creates/edits:
- `src/domain/merge/virtual-ancestor.ts` (new) — pure, zero outward deps beyond domain.
- `test/unit/domain/merge/virtual-ancestor.test.ts` (new)
- `test/unit/domain/merge/virtual-ancestor.properties.test.ts` (new) — property lens 2
  (aggregator with invariant), `numRuns: 100`; layout/budget per .claude/workflow/property-testing.md.
- `test/unit/domain/merge/three-way-tree.test.ts` — one GUARD row (2to1 type).

Shape to add (R-1371, design "Inner settle"):

```ts
export type VirtualLeaf =
  | { readonly path: FilePath; readonly mode: FileMode; readonly id: ObjectId }
  | { readonly path: FilePath; readonly mode: FileMode; readonly bytes: Uint8Array };
export const settleVirtualAncestor = (result: TreeMergeResult): ReadonlyArray<VirtualLeaf>;
```

Input types (read-only, src/domain/merge/merge-types.ts): `MergeOutcome` (statuses
`unchanged` / `resolved-known` {path,id,mode}, `resolved-merged` {path,bytes,mode},
`resolved-deleted` {path}, `conflict` {conflict}), `MergeConflict` (type, path, base/our/their
Id+Mode, `conflictContent`, `mergedMode`, `mergedId`, `ourPath`, `theirPath`, `basePath`),
`ConflictType` union: content, add-add, distinct-types, file-directory, modify-delete,
rename-delete, type-change, rename-rename, file-location, gitlink, binary. Iterate
`result.outcomes` (conflicts appear there as `{ status: 'conflict' }`).

Settle table (write it as one dispatch per conflict type; keep each function <20 lines;
use an exhaustive switch or a `Record<ConflictType, …>` so the compiler catches a new type):

| Outcome / type | Leaf |
|---|---|
| unchanged, resolved-known | `{ path, mode, id }` as is |
| resolved-merged | `{ path, mode, bytes }` as is |
| resolved-deleted | none |
| content, add-add, file-location (DC-D a) | `conflictContent` → bytes leaf, else `mergedId` → id leaf, else `ourId`; mode = `mergedMode ?? ourMode` (branch 1's mode: I7 755 merged, I8 → branch 1's 644) |
| modify-delete, gitlink, type-change, distinct-types, binary (DC-D a) | base entry at `conflict.path` (`baseId`/`baseMode`); none when no base (I2, I3, I9, I10) |
| file-directory | the file side at its recorded path: `theirPath` with `theirId`/`theirMode` when set, else `ourPath` with `ourId`/`ourMode` (I11: `f~Temporary merge branch 2`); the directory side's own outcomes already carry its files |
| rename-delete | the renamed path: `conflict.path` with whichever of `ourId`/`theirId` is set (+ its mode) (I14) |
| rename-rename (1to2) | `conflict.path` with `conflictContent` bytes when set, else the side id the split staged there (`ourId` on the ours destination, `theirId` on the theirs one) (I15: both destinations kept). Read `settleSplitRenames` (src/domain/merge/three-way-tree.ts:764) for which id each destination carries |

The 2to1 shape: tsgit's one-base rename/rename(2to1) stages the target 2/3 with two-way
markers and no source (design, U6) — the design reads it as `add-add`. The GUARD row below
proves the type via `mergeTrees` (src/domain/merge/three-way-tree.ts:797, signature
`mergeTrees(base, ours, theirs, contentMerger, labels?, renames?, variant?, blobUnchanged?)`;
renames type `MergeRenames` { ours, theirs: MergeRename[] {oldPath,newPath}, directoryRenames }
from merge-renames.ts). Fixture helpers in three-way-tree.test.ts: `ID_A..ID_D` (:23–26),
`entry(id, mode)` (:28), `tree(pairs)` (:32), `noopMerger`, `spyMerger(result)` (:47).
If the GUARD shows another type, that is a design contradiction: stop and escalate
`{ unit: Part 1, reason, options }`.

Pinned bytes the leaves feed (later parts assert them end to end): I5 add/add binary → empty
blob e69de29 comes from the content merger (Part 8), not from the settle.

### TDD steps

1. RED `virtual-ancestor.test.ts` — `it.each` over clean outcomes (unchanged, resolved-known,
   resolved-merged, resolved-deleted) → exact leaf list. Fails: module does not exist.
2. RED — content / add-add / file-location rows: conflictContent → bytes leaf at `mergedMode`;
   mergedId → id leaf; no mergedMode → `ourMode`; neither content nor mergedId → `ourId`.
   Fails: no conflict handling yet (leaf missing).
3. RED — base-entry types (modify-delete, gitlink, type-change, distinct-types, binary) with
   a base → base leaf at `conflict.path`; without a base → no leaf (one row per type, base
   and no-base isolated). Fails: conflicts still dropped.
4. RED — file-directory (theirPath and ourPath variants), rename-delete (our and their
   variants), rename-rename (bytes and each id variant). Fails: those types unmapped.
5. GREEN — implement the dispatch; REFACTOR into one small function per row family.
6. GUARD `virtual-ancestor.properties.test.ts` — arbitrary `TreeMergeResult` (unique paths):
   no two leaves share a path; every non-conflict, non-deleted outcome appears unchanged.
   Passes: step 5's dispatch maps each outcome to at most one leaf at its own or recorded
   path. Required by the property policy (lens 2).
7. GUARD `three-way-tree.test.ts` — Given base {a: A, b: B, k: C}, ours {c: A, k: C} with
   ours rename a→c, theirs {c: B, k: C} with theirs rename b→c, When `mergeTrees` with a
   conflicting merger, Then the outcome at c is a conflict of type `add-add` with two-way
   content and no outcome at a or b. Passes: today's engine already stages 2to1 as add-add.
8. REFACTOR — names, early returns; no `any`, no casts beyond the existing brands.

### Gate

`npx vitest run test/unit/domain/merge/virtual-ancestor.test.ts test/unit/domain/merge/virtual-ancestor.properties.test.ts test/unit/domain/merge/three-way-tree.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/virtual-ancestor.ts test/unit/domain/merge/virtual-ancestor.test.ts test/unit/domain/merge/virtual-ancestor.properties.test.ts test/unit/domain/merge/three-way-tree.test.ts && npm run check:spelling`

(If the rtk hook rewrites `npx vitest` into a full-suite run, call `./node_modules/.bin/vitest run` with the same arguments. Applies to every part.)

### Commit

`fix(merge): settle an inner merge's conflicts into the entries of git's virtual base`

## Part 2 — content merger depth: wider markers, no `-X` side inside

### Context

Files this part edits:
- `src/application/primitives/build-content-merger.ts`
- `test/unit/application/primitives/build-content-merger.test.ts`

Current shapes (build-content-merger.ts):

```ts
export interface ContentMergeSettings {
  readonly variant?: OrtVariant;
  readonly lineKey?: LineKey;
  readonly diffAlgorithm?: DiffAlgorithm;
  readonly renormalize?: RenormalizeSettings;
}
export const buildContentMerger = (ctx: Context, labels: MergeLabels = DEFAULT_MERGE_LABELS,
  settings: ContentMergeSettings = {}): ContentMerger
// inside: const markerSize = spec.markerSize + (mergeCtx.extraMarkerSize ?? 0);
// favorFor(driverKind, settings): 'union' for union, else settings.variant ?? 'none'
// binary driver: mergeBinary(ours, theirs, settings.variant)
```

Change (R-1371; design table "Setting / Inner"): add `readonly depth?: number` (absent = 0,
the outer merge) to `ContentMergeSettings`. At depth d:
- marker size = `spec.markerSize + 2 * d + (mergeCtx.extraMarkerSize ?? 0)` — feeds both the
  built-in markers and the external driver's `%L` (L3: inner `L=9`, outer `L=7`);
- `variant` ignored when d > 0 (git's `merge_3way` zeroes `ll_opts.variant` at
  `call_depth > 0`): both in `favorFor` and in the binary branch. Use a named constant for
  the per-depth growth (`MARKER_GROWTH_PER_DEPTH = 2`), no magic numbers.
Binary-to-base and the `recursive` driver are Part 8 (they own I5/I19–I22's red rows).
Why this file is split across Parts 2 and 8: the marker depth is needed by Part 5's unit
literals, while binary-to-base and `recursive` are red only through the `merge` consumer's
interop rows (I5, I19–I22), which exist from Part 7 on.

Test helpers in build-content-merger.test.ts: `enc`, `dec`, `blob(ctx, content)`,
`mergeCtxFor(ctx, { base?, ours, theirs, path? })` (:26), `createMemoryContext()`,
`MemoryCommandRunner` for driver rows; the external-driver rows already set
`[merge "<name>"] driver` via config writes — reuse their pattern. Conflict style comes from
config (`merge.conflictStyle`), read lazily — the diff3 row writes `merge.conflictStyle=diff3`.

Pinned literals (design H1 stage 1, L3):

```
1
<<<<<<<<< Temporary merge branch 1
M
=========
D
>>>>>>>>> Temporary merge branch 2
3
```
Depth 2 runs are 11 characters (N2). A split-rename extra of 1 gives 10 / 12.

### TDD steps

1. RED — Given labels `Temporary merge branch 1/2` and `{ depth: 1 }`, When merging
   1/M/3 vs 1/D/3 over 1/base/3, Then the bytes equal the 9-char literal above. Fails:
   today's run is 7 characters.
2. RED — depth 2 → 11-char runs; depth 1 with `extraMarkerSize: 1` → 10; depth 2 with
   extra 1 → 12. Fails: no depth term.
3. RED — Given `{ depth: 1, variant: 'theirs' }` over the same overlap, Then markers, not
   D's line (and `'ours'` likewise, isolated row each). Fails: today the variant settles
   the overlap.
   (binary content at depth is Part 8's: it asserts base bytes whatever the variant).
4. RED — external driver at depth 1 receives `%L` = 9 (driver echoes `%L` into the
   result via `MemoryCommandRunner`). Fails: `%L` is 7.
5. GREEN — depth term + variant drop. GUARD — depth 0 rows keep 7-char markers and honour
   `variant` (existing rows already pass; add one explicit depth-0 + variant row only if
   none exists). GUARD — `merge.conflictStyle=diff3` at depth 1 renders a 9-char `|||||||||`
   base line with the given base label (passes once GREEN lands: style is read as today).
6. REFACTOR.

### Gate

`npx vitest run test/unit/application/primitives/build-content-merger.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/build-content-merger.ts test/unit/application/primitives/build-content-merger.test.ts && npm run check:spelling`

### Commit

`fix(merge): grow inner-merge conflict markers by two per depth and drop the -X side inside`

## Part 3 — a fold step's merge bases from git's synthetic virtual commit

### Context

Files this part edits:
- `src/application/primitives/merge-base.ts`
- `test/unit/application/primitives/merge-base.test.ts`

R-1372's red branch is proven (design U8): from the second fold on, git's `one` is a virtual
commit (parents `[accumulated, next]`, committer date 0, generation infinite, outside any
commit-graph). Add (internal export, consumed by Part 5):

```ts
export interface VirtualCommit {
  readonly parents: readonly [ObjectId | VirtualCommit, ObjectId];
}
/** git's get_merge_bases(one, next) with FIND_ALL, one possibly a virtual commit. */
export const mergeBasesFrom = (
  ctx: Context, one: ObjectId | VirtualCommit, next: ObjectId,
): Promise<readonly ObjectId[]>;
```

(The design sketches an `{ all }` option; every caller asks for all bases, so the function
always walks with FIND_ALL — no option, YAGNI.)

- Real `one` → `mergeBasesOf(ctx, [one, next], { all: true })` (merge-base.ts:723, unchanged).
- Virtual `one` → the same `mergeBasesMany(read, oneKey, [next], { findAll: true, topoCeiling })`
  (merge-base.ts:474) over an overlay `ReadCommit`: each `VirtualCommit` (recursively, its
  virtual parents too) gets a synthetic key that can never equal a real id (e.g. a
  `virtual:<n>` string branded once at the boundary, commented why), and the overlay answers
  `{ parents: [parentKey, next], tree: emptyTreeOid(ctx.hashConfig) (the walk never reads it),
  committerDate: 0, generation: GENERATION_INFINITY, source: 'object' }` for it, delegating every other id to
  `makeReadCommit(ctx, createObjectTypeTable())` (merge-base.ts:164). `topoCeiling` as in
  `mergeBasesOf` (`topoCeilingFor(await correctedCommitDatesEnabled(ctx))`). A virtual key
  never reaches the result (no real commit reaches it), so no output filtering is needed.
- Paint internals to respect: `ReadCommit = (id) => Promise<CommitMeta>` (:44); `CommitMeta`
  { parents, tree, committerDate, generation, source } (internal/read-commit-meta.ts:24);
  pop order `byGenerationThenDate` (:198) then `byDate` then insertion — so with no graph
  (all generations infinite) the virtual commit's date 0 pops it last; with a graph real
  commits carry finite generations and the infinite virtual pops first (design U8/U7).

Fixtures in merge-base.test.ts: `commitWith(ctx, treeId, ts, parents)` (:82),
`commitNamed` (:67), `emptyTree(ctx)` (:62), `buildSeededContext` and `writeCommitGraph`
(from test/unit/application/primitives/fixtures.ts:256, :691; see the existing describe at
:667 "Given a commit-graph covering every commit in a criss-cross reduction" for usage).

Pinned expectations (design U8; all dates equal — use one timestamp for every commit):

s4: O; A1, B1 off O; A3 = parents [A1, B1]; B3 = parents [B1, A1]; tips main = [A3, B3],
b = [B3, A3]. `mergeBasesOf([main, b], all)` → A3 B3; `[A3, B3]` → A1 B1; `[B3, A3]` → B1 A1.
Fold is `[B3, A3]` (reverse), so the walk is `mergeBasesFrom(B3, A3)` → `B1 A1` (its last =
the depth-2 branch 1 = A1, matching git's literal). Verify your built fixture reproduces the
three listed orders first (sanity assertion), since equal-date order is insertion-driven.

s12: X1, X2 off O; b1, b2, b3 each a commit with parents {X1, X2} in the order the digits
give (digit = first parent of b1 b2 b3; e.g. "121": b1 = [X1, X2], b2 = [X2, X1],
b3 = [X1, X2]). The fold is `[b1, b2, b3]`. "Branch 1" below = the LAST element of the
returned list (the fold reverses it, so it becomes depth-2 branch 1):

| s12 | `mergeBasesFrom(b1, b2)` last | `mergeBasesFrom({parents:[b1,b2]}, b3)` last, no graph | same, with graph |
|---|---|---|---|
| 112 | X2 | X2 | X1 |
| 121 | X2 | X2 | X2 |
| 211 | X1 | X1 | X2 |
| 221 | X1 | X1 | — (not pinned) |

Wrong calls the tests must distinguish (design's ✗ columns): `[b2, b1]` gives X1 for 121 and
X2 for 211; `[b3, b1, b2]` gives X1 for 112 (no graph), X2 for 211 and 221 (no graph).

### TDD steps

1. RED — Given s4 (equal dates), When `mergeBasesFrom(B3, A3)`, Then `[B1, A1]` (and the
   sanity rows for the three `mergeBasesOf` orders, GUARD). Fails: `mergeBasesFrom` is not
   exported.
2. GREEN — real-`one` delegation.
3. RED — `it.each` over s12 112/121/211/221, first fold (real `one` = b1) → table column 1;
   second fold with `{ parents: [b1, b2] }`, no commit-graph → column 2. Fails: a virtual
   `one` is not handled (type error / throws).
4. GREEN — overlay read with synthetic keys.
5. GUARD — the same second-fold rows after `writeCommitGraph` over every real commit →
   column 3 (112 → X1, 121 → X2, 211 → X2). Passes: step 4 gives the virtual commit
   generation ∞ while the graph gives real commits finite ones, so it pops first.
6. RED — nested virtual `one` (`{ parents: [{ parents: [b1, b2] }, b3] }` against a fourth
   base b4) returns the reduced set of real ids and contains no synthetic key. Fails if
   nested parents are not keyed recursively.
7. REFACTOR — keep `paint`/`mergeBasesMany` signatures unchanged; overlay helpers <20 lines.

### Gate

`npx vitest run test/unit/application/primitives/merge-base.test.ts test/unit/application/primitives/merge-base.properties.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/merge-base.ts test/unit/application/primitives/merge-base.test.ts && npm run check:spelling`

### Commit

`fix(merge): walk a fold step's merge bases from git's synthetic virtual commit`

## Part 4 — a subtree shift writes the spliced tree git writes

### Context

Files this part edits:
- `src/application/primitives/shift-merge-side.ts`
- `test/unit/application/primitives/shift-merge-side.test.ts`
- `test/integration/merge-strategy-options-interop.test.ts`

R-1379 (the design's DC10 option a): git's `shift_tree_object` → `splice_tree`
(match-trees.c) writes the spliced side tree as loose objects — one rewritten tree per level of
the prefix, from the innermost level up to the root — whenever the shift is an `add`
(the side is grafted under a prefix of ours). An `extract` (`get_tree_entry`) writes nothing.
Today `shiftMergeSide` re-roots flat maps only and writes none (design: on a one-base
conflicting `merge -s subtree`, git writes 4 new objects, tsgit 3; missing `71e366e` =
`{sub: <dev's root tree>, t}`).

Current code (shift-merge-side.ts):

```ts
export const shiftMergeSide = async <Tree extends FlatTree, Side extends Tree | undefined>(
  ctx: Context, ours: { readonly tree: ObjectId; readonly flat: Tree },
  side: ShiftableTree<Side>, subtreeShift: string): Promise<Tree | Side>
// shift = subtreeShift === '' ? shiftTree(list, ours.tree, side.tree)
//                              : shiftTreeBy(list, ours.tree, side.tree, subtreeShift)
// applyShift(shift, ours.flat, side.flat): 'none' | 'add' (spliced) | else extracted
```

Change: when `shift.kind === 'add'`, also write the spliced tree OBJECTS by walking the real
trees, as `splice_tree` does: read ours' tree at each prefix segment (`readTree`, already
imported; reuse the per-call `cachedLister`), replace the entry named by the segment with
the rewritten child (the innermost one is the side's tree id, or `emptyTreeOid(ctx.hashConfig)`
from src/domain/objects/object-id.ts:105 when the side is absent — a flat map cannot express
an empty subtree, so do not derive the objects from `spliced(...)`), and `writeTree` each
level (src/application/primitives/write-tree.ts; `writeObject` freshens an existing object,
so an already-present tree writes nothing new). Keep the in-memory flat result unchanged.
Callers today: src/application/commands/merge.ts:1558–1559 (`readMergeSides` shifts theirs and
the base); Part 9 adds the inner-merge caller — no edit to callers here.

Interop harness in merge-strategy-options-interop.test.ts: `buildScenario`, `copyOf`,
`mergeBoth(scenario, options, strategy?)` (:157), `snapshot(dir)` (:147), scenario
`SUBPROJECT` (rows at :450–453, :469–484). Add a loose-object helper local to the file:
list `.git/objects/??/*` ids before and after each tool's merge and compare the new-id sets
(both tools must create the same new objects; the sets include the merge commit on a clean
merge — commit bytes already match, `snapshot.head` proves it).

### TDD steps

1. RED `shift-merge-side.test.ts` — Given a memory store holding a host tree with
   `lib/sub` and a side tree, and the spliced root id computed by hashing (not writing) the
   host entries with `lib` replaced by a tree whose `sub` entry is the side tree, When
   `shiftMergeSide` with `subtree=lib/sub` (an `add`), Then `readObject` of that id returns
   the spliced tree (and of the rewritten `lib` level likewise). Fails: nothing written —
   `readObject` rejects with code `OBJECT_NOT_FOUND` (assert the code in a try/catch, not a
   type-only check).
2. RED — guessed shift (`''`) that resolves to `add` writes the same objects; absent side
   (`tree: undefined`) writes a root whose prefix entry is the empty tree id. Fails: no
   write.
3. GUARD — an `extract` shift (side contains the host under a prefix) writes no new tree
   (count objects before/after). Passes: extraction never wrote.
4. GREEN — splice writer.
5. RED interop — `describe.each` over `['subtree', ['subtree']]` and `['-s subtree', []]` on
   `SUBPROJECT`: Then the new loose objects each tool writes are the same set. Fails today:
   git writes the spliced side and base trees, tsgit does not.
6. GREEN is step 4 (no further code); REFACTOR.

### Gate

`npx vitest run test/unit/application/primitives/shift-merge-side.test.ts test/integration/merge-strategy-options-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/shift-merge-side.ts test/unit/application/primitives/shift-merge-side.test.ts test/integration/merge-strategy-options-interop.test.ts && npm run check:spelling`

### Commit

`fix(merge): write the spliced tree a subtree shift builds, as git does`

## Part 5 — fold several merge bases into a written virtual base tree

### Context

Files this part creates/edits:
- `src/application/primitives/virtual-merge-base.ts` (new)
- `test/unit/application/primitives/virtual-merge-base.test.ts` (new)
- `src/domain/merge/merge-labels.ts` — additive constants only.

Shape (design "Shape", R-1370):

```ts
export interface MergeBaseTree {
  readonly tree: ObjectId | undefined;
  /** git's ancestor label: an abbreviation, merged common ancestors, or empty tree. */
  readonly label: string;
}
export const resolveMergeBaseTree = (
  ctx: Context,
  bases: ReadonlyArray<ObjectId>,        // merge-base --all order (newest first)
  strategy: OrtStrategyOptions,
): Promise<MergeBaseTree>;
```

Algorithm (design "Inner merge"; R-1372 red branch):

```
0 bases → { tree: undefined, label: EMPTY_TREE_LABEL }
1 base  → { tree: treeOf(b), label: abbreviateOid(b) }
n bases → { tree: fold(reverse(bases), depth 1), label: MERGED_COMMON_ANCESTORS }
fold([b1..bn], d): acc = { tree: treeOf(b1), one: b1 }
  for next in b2..bn:
    inner = await mergeBasesFrom(ctx, acc.one, next)          // Part 3
    base  = inner.length > 1 ? { tree: fold(reverse(inner), d + 1), label: MERGED_COMMON_ANCESTORS }
                             : single/none as above
    acc   = { tree: innerMerge(acc.tree, treeOf(next), base, d), one: { parents: [acc.one, next] } }
  return acc.tree
```

`innerMerge` = the ort pipeline merge.ts runs (read merge.ts `computeMergeTreeResult`
:1507–1534 and `contentSettings` :1502 — do not import from commands; primitives cannot):
`flattenEscapedTree` (src/application/primitives/flatten-tree.ts:36) ×3 →
`detectMergeRenames(ctx, base, b1, b2)` (config-driven in this part; Part 9 adds the
strategy's rename overrides and forces `directoryRenames: 'none'`) →
`buildContentMerger(ctx, { ...INNER_LABELS, base: base.label }, { diffAlgorithm, lineKey, depth: d })`
(no `variant`, no `renormalize` here — Part 9) → `mergeCollidingRenameSources(ctx, trees,
detected, merger)` (src/application/primitives/merge-colliding-rename-sources.ts:41) →
`mergeEscapedTrees(base, b1, b2, merger, labels, renames, undefined, undefined)`
(src/domain/merge/three-way-tree.ts:785) → `settleVirtualAncestor(result)` (Part 1) → bytes
leaves written as blobs with `writeObject` (src/application/primitives/write-object.ts) →
`stage0Entry(path, id, mode)` (src/application/primitives/internal/synthetic-index-entry.ts:25)
→ `synthesizeResultTree(ctx, entries)` (src/application/primitives/synthesize-tree-from-index.ts:273)
per DC-A. Commit tree reads: `readObject` + narrow on `type === 'commit'`, refusing with
`unexpectedObjectType('commit', obj.type, id)` as merge.ts `getTree` (:1943) does. Writes:
inner blobs and the virtual tree only, never a commit (R-1370, S3).

Why merge-labels.ts is split across Parts 5 and 6: Part 5 adds only the inner constants its
primitive uses; Part 6 adds the consumer-facing `mergeLabelsWithBase` with its first caller.

Constants to add in merge-labels.ts (internal; do not add them to the domain barrel unless a
sibling needs it — import from merge-labels.js):

```ts
export const MERGED_COMMON_ANCESTORS = 'merged common ancestors';
export const EMPTY_TREE_LABEL = 'empty tree';
export const INNER_LABELS = { ours: 'Temporary merge branch 1', theirs: 'Temporary merge branch 2' } as const;
```

Unit fixtures: memory context (`createMemoryContext` from src/adapters/memory/memory-adapter.ts),
blobs via `writeObject`, trees via `writeTree`, commits via `createCommit`
(src/application/primitives/create-commit.ts) with explicit committer timestamps; read the
result tree back with `flattenEscapedTree`/`readObject`. Model the builders on
merge-base.test.ts `commitWith` (:82). Keep `strategy` minimal: `{ renames: {} }`.

Pinned bytes (design): H1 stage 1 (9-char, branch 1 = older base); F1 (dates c < a < b,
`merge-base --all` → b a c, fold c, a, b):

```
<<<<<<<<< Temporary merge branch 1
<<<<<<<<< Temporary merge branch 1
c
=========
a
>>>>>>>>> Temporary merge branch 2
=========
b
>>>>>>>>> Temporary merge branch 2
```
F2 (all equal, `merge-base --all` → a b c): same shape, c, b, then a. Every fold of one list
runs at the same depth. F3 (F1 under diff3): each fold's `|||||||||` line carries the
abbreviated O, the second fold's base is O alone. N2 (s4, diff3): outer-virtual block
`||||||||| merged common ancestors` then an 11-char inner block
`<<<<<<<<<<< Temporary merge branch 1 / B1 / ||||||||||| <abbrev O> / O / =========== / A1 / >>>>>>>>>>> Temporary merge branch 2`
(dated s4; with equal dates U8 gives A1 first — see Part 3). E1 (s5, unrelated roots R1/R2 →
no inner base): `1 / <<<<<<<<< Temporary merge branch 1 / R1 / ========= / R2 / >>>>>>>>> Temporary merge branch 2 / 3`;
E2 under diff3: whole-file block with `||||||||| empty tree`.

### TDD steps

1. RED — 0 bases → `{ tree: undefined, label: 'empty tree' }`; 1 base → its commit's tree
   and the 7-char abbreviation. Fails: module missing.
2. GREEN.
3. RED — two bases M (older), D (newer), both off O on `f` → virtual tree's `f` = the H1
   9-char literal (branch 1 = M); swapping dates swaps M and D inside; label
   `merged common ancestors`. Fails: n-base path unimplemented.
4. GREEN — fold of two (real `one`), inner merge, settle, write.
5. RED — three bases, F1 dates and F2 equal dates → the F1/F2 nested literals; nested
   bases (s4 with B1 committed before A1, so the depth-2 branch 1 is B1) under
   `merge.conflictStyle=diff3` → the N2 11-char block and `merged common ancestors` label; unrelated bases (E1) → E1
   literal, and under diff3 the `||||||||| empty tree` line. Fails: only one fold step /
   no recursion yet.
6. GREEN — loop with `mergeBasesFrom` and the synthetic `one`; recursion at d + 1.
7. GUARD — S4: two bases whose inner merge equals an existing tree (I8 shape: same
   content, modes 755 / 644, no base) → the returned tree id is branch 1's tree and the
   store gains no new object (compare object counts). Passes: `writeObject` freshens an
   existing object instead of writing it.
8. RED — `-X` variant in `strategy` (`variant: 'theirs'`) leaves the virtual base the H1
   markers (X1's reading). Passes already if step 4 never forwarded `variant` → GUARD.
9. REFACTOR — functions <20 lines; consider `npm run check:duplicates` locally (jscpd) since
   the inner pipeline mirrors merge.ts; factor shared steps into the primitive rather than
   copying blocks.

### Gate

`npx vitest run test/unit/application/primitives/virtual-merge-base.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/virtual-merge-base.ts test/unit/application/primitives/virtual-merge-base.test.ts src/domain/merge/merge-labels.ts && npm run check:spelling`

### Commit

`fix(merge): fold several merge bases into a virtual base tree, oldest first`

## Part 6 — `rebase --rebase-merges` recreates a criss-cross merge over the virtual base

### Context

Files this part edits:
- `src/application/commands/internal/rebase-merges-steps.ts`
- `test/unit/application/commands/internal/rebase-merges-steps.test.ts`
- `test/integration/rebase-merges-interop.test.ts`
- `src/domain/merge/merge-labels.ts`
- `test/unit/domain/merge/merge-labels.test.ts`

Current code (rebase-merges-steps.ts):

```ts
const recreateTwoHead = async (ctx: Context, step: MergeStep): Promise<MergeStepOutcome> => {
  const theirs = await lookupLabel(ctx, step.labels[0]!);
  if (keepsOriginalParents(step, [theirs.id])) return keepOriginal(ctx, step);
  const [base] = await mergeBasesOf(ctx, [step.head, theirs.id]);       // :437
  if (base === theirs.id) return keepUpToDate(ctx, step);
  ...
  const merged = await mergeLabelInto(ctx, step.head, theirs, base);
const mergeLabelInto = async (ctx, head: ObjectId,
  theirs: { readonly id: ObjectId; readonly name: string }, base: ObjectId | undefined)
  => mergeTreesUnderLock(ctx, { baseTree: base !== undefined ? await treeOf(ctx, base) : undefined,
       ours: head, theirsTree: await treeOf(ctx, theirs.id),
       labels: mergeLabels(theirs.name, base), indexAs: 'head-tree' });   // :498–509
```

Change (R-1370, R-1378):
- `const bases = await mergeBasesOf(ctx, [step.head, theirs.id], { all: true });`
  `const [first] = bases; if (first === theirs.id) return keepUpToDate(...)` — keep the
  first-base semantics for the up-to-date check (design "Fast-forward, up to date").
- After the staged-refusal check, `const base = await resolveMergeBaseTree(ctx, bases,
  await sequencerOrtStrategy(ctx))` and `mergeLabelInto(ctx, head, theirs, base: MergeBaseTree)`
  with `baseTree: base.tree`, `labels: mergeLabelsWithBase(theirs.name, base.label)`.
- `sequencerOrtStrategy(ctx): Promise<OrtStrategyOptions>` (local helper): what the
  sequencer's outer merge reads — `{ renames: {}, renormalize: (await readMergeRenormalize(ctx)) ?? false,
  ...(diffAlgorithm === undefined ? {} : { diffAlgorithm }) }` with `readUiDiffAlgorithm` /
  `readMergeRenormalize` from src/application/primitives/internal/merge-rename-config.ts
  (:95, :116) — mirrors applyMergeToWorktree's own reads (apply-merge-to-worktree.ts:435–446).
  No `-X` exists on this path.
- merge-labels.ts (DC-C a): add `mergeLabelsWithBase(revName: string, baseLabel: string):
  MergeLabels` and re-express `mergeLabels(revName, base)` as
  `mergeLabelsWithBase(revName, base !== undefined ? abbreviateOid(base) : '')`; octopus
  (src/application/commands/internal/octopus-merge.ts:114) keeps calling `mergeLabels`.
  Update the interface doc comment ("v1 writes no diff3 base marker" is stale).

Interop harness (rebase-merges-interop.test.ts): `DATED_ENV` (:68, one fixed EPOCH),
`dated(dir, …args)` (:97), `commitFile` (:100), `setUp(label, shape)` (:190) builds the same
`Shape` in `<label>-ours` and `<label>-theirs`, `state(dir)` (:223) snapshot (log, reflogs,
rewritten refs, MERGE_* / AUTO_MERGE / REBASE_HEAD files, index, stop files), `tsgitAt(dir)`
(:243, fakes Date at EPOCH), `rebaseBoth(dirs, gitArgs, input)` (:249). Add a local
`datedAt(dir, seconds, ...args)` running git with GIT_AUTHOR_DATE/GIT_COMMITTER_DATE =
`<seconds> +0000` so each commit can carry its own date (both orders). Scrubbed env:
`runGitEnv()` from test/integration/interop-helpers.ts.

Unit harness (rebase-merges-steps.test.ts): memory context + `init`, `commit`, `branchCreate`,
`checkout`, `mergeRun`, `createCommit` imports already present (:1–26); build the criss-cross
with `createCommit` at explicit timestamps and drive `rebaseRun({ rebaseMerges: true, … })`
the way the existing two-head rows do.

Pinned rows (design R, U5):
- R (fixture s6): main: O, U; side: D adds g; topic: M sets f = 1/X/3; ordinary cross-merges
  of topic and side; topic: E sets f = 1/Y/3; topic merges side (clean, f = Y). Sanity:
  `git merge-base --all HEAD^1 HEAD^2` on topic's tip → `M D`. `rebase -r main` on topic:
  git `Successfully rebased and updated refs/heads/topic.` rc=0, f = 1/Y/3 at stage 0, last
  commit `Merge branch 'side' into topic`. tsgit today: conflict, UU f, stages 1/2/3
  (base / Y / X), rebase-merge dir left — red.
- R conflict twin: the s1 criss-cross behind a recreated merge (O: f = 1/base/3; side: D
  sets f = 1/D/3; topic: M sets f = 1/M/3; topic merges side keeping M, side merges M keeping
  D, both `-s ours`; topic then merges side — a conflict at fixture time, committed by
  hand with f = 1/M/3; main advances with an unrelated file; rebase -r main) — git stops
  with f stages 1/2/3 and stage 1 = the 9-char Temporary-merge-branch block: compare stop
  state, stages, MERGE_MSG and the rebase-merge files with `state()`.
- U5 (s11, `merge.conflictStyle=diff3`): main: O, A; orphan side: R2; side merges main
  `-s ours`; topic from A merges R2 `-s ours` = TM; up = TM + U; topic: E (f = Y), merges
  side (resolved); `rebase -r --onto up TM`. git rc=1, stop on the recreated merge, UU f,
  `Could not apply <abbrev>... side # Merge branch 'side' into topic`; stage 1 of f:

```
<<<<<<<<< Temporary merge branch 1
1
A
3
||||||||| empty tree
=========
1
R2
3
>>>>>>>>> Temporary merge branch 2
```
  work file f: `<<<<<<< HEAD / 1 / Y / 3 / ||||||| merged common ancestors / <stage 1 above> / ======= / 1 / R2 / 3 / >>>>>>> refs/rewritten/side`.

### TDD steps

1. RED `merge-labels.test.ts` — `mergeLabelsWithBase('dev', 'merged common ancestors')` →
   `{ ours: 'HEAD', theirs: 'dev', base: 'merged common ancestors' }`; `mergeLabels` keeps
   today's two rows. Fails: function missing.
2. GREEN.
3. RED unit — Given a memory criss-cross behind a two-head label merge (R's shape), When
   `rebaseRun` with `rebaseMerges`, Then the recreated merge commits cleanly with f = Y.
   Fails: today one base → conflict.
4. RED interop — row R (both orders: M-older and D-older via `datedAt`), the conflict
   twin, and U5. Fail today as listed above.
5. GREEN — `{ all: true }`, `resolveMergeBaseTree`, `MergeBaseTree` through
   `mergeLabelInto`, `sequencerOrtStrategy`.
6. GUARD — the existing rebase-merges interop and unit rows (single base, up to date,
   octopus, refused staged) stay green; up-to-date reads `[first]`.
7. REFACTOR.

### Gate

`npx vitest run test/unit/domain/merge/merge-labels.test.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-merges-steps.ts src/domain/merge/merge-labels.ts test/unit/domain/merge/merge-labels.test.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

Phase-gate note: the primitive now reaches the bundle; `check:size` may move — before
trusting a red, `rm -rf dist .wireit`, rebuild, then raise the cap in a separate
`chore(size): …` commit (never ask; read every failing row).

### Commit

`fix(rebase): recreate a criss-cross merge over the virtual merge base`

## Part 7 — `merge` and `pull` merge over the virtual base of every merge base

### Context

Files this part creates/edits:
- `src/application/commands/merge.ts`
- `test/unit/application/commands/merge-virtual-base.test.ts` (new)
- `test/integration/virtual-base-fixtures.ts` (new helper, reused by Parts 8–9)
- `test/integration/merge-virtual-base-interop.test.ts` (new)

merge.ts call chain today (line numbers at 2782e4ab + earlier parts):
- `twoHeadMerge` (:688): `const bases = await tryMergeBasesOf(ctx, [ourId, theirId]);` (:703)
  → `[base] = bases`; `base === theirId` up to date; `assertRelated(opts, bases)`;
  `base === ourId` fast-forward; `tryTrivialMerge(ctx, commit, theirId, bases)` (:1021,
  declines on `bases.length !== 1` — no edit needed); `twoHeadStrategy(..., bases)`.
- `twoHeadAttempt` (:950): `ortAttempt(ctx, commit, remote.id, bases[0], strategy)` (:956).
- `ortAttempt(ctx, commit, theirId, baseId: ObjectId | undefined, strategy)` (:982):
  `settings = await ortSettings(ctx, strategy, opts)` then
  `computeMergeTreeResult(ctx, { ourId, theirId, baseId, strategy: settings }, opts.rev)`.
- `interface MergeTreeInput { ourId; theirId; baseId: ObjectId | undefined; strategy }` (:1494).
- `computeMergeTreeResult` (:1507): `labels = mergeLabels(revName, input.baseId)`.
- `readMergeSides` (:1542): `baseTreeId = baseId !== undefined ? await getTree(ctx, baseId) : undefined`.

Change (R-1370, R-1373, R-1378):
- :703 → `tryMergeBasesOf(ctx, [ourId, theirId], { all: true })`; keep `[base] = bases`
  for up to date / fast-forward / `assertRelated` (design: with `all`, a head that is a
  base is the only base).
- `twoHeadAttempt` passes `bases`; `ortAttempt(..., bases: ReadonlyArray<ObjectId>, strategy)`
  resolves `base = await resolveMergeBaseTree(ctx, bases, settings)` after `ortSettings`.
- `MergeTreeInput.baseId` → `base: MergeBaseTree`; `readMergeSides` uses `base.tree` directly
  (no `getTree`); labels `mergeLabelsWithBase(revName, input.base.label)`.
- `mergeLabels` import from merge.ts goes away if unused (octopus keeps its own).
- `pull` needs no edit: src/application/commands/pull.ts:519 calls `mergeRun`.
- Inner refusals (`MERGE_DRIVER_MISSING_COMMAND`, `CONFIG_MISSING_VALUE`,
  `OBJECT_NOT_FOUND`) surface from `ortAttempt` before any persist — no rewind change.

Interop fixture helper (`virtual-base-fixtures.ts`), modelled on
test/integration/merge-twin-fixtures.ts `commitFiles`/`buildTwins` (plumbing:
`hash-object -w --stdin`, `read-tree --empty`, `update-index --add --index-info`,
`write-tree`, `commit-tree -p …`; entries carry mode 100644 / 100755 / 120000 / 160000):
- `commitAt(dir, files, parents, seconds, message)` with GIT_AUTHOR_* / GIT_COMMITTER_* from
  `runGitEnv()` + per-commit date `<seconds> +0000` (identity `Ada <ada@example.com>`);
  `files` values are text or bytes (binary rows use NUL bytes; pass `Uint8Array` input).
- `buildCrissCross(pair, spec)` → builds O, M, D, the cross merges (`-s ours` =
  `commit-tree` with the first parent's tree and parents `[M, D]` / `[D, M]`, or explicit
  trees for "ordinary" merges), branch refs, `reset --hard`, optional config, then
  `cp(peer, ours, { recursive: true, verbatimSymlinks: true })`.
- `mergeBoth(pair, { checkout, rev, strategy?, options?, message? })`: git `merge` (no `-m`
  unless given, so MERGE_MSG is git's default) under the dated env via
  `tryRunGitWithExit`; tsgit `openRepository({ cwd: ours })` →
  `repo.merge.run({ rev, strategy, strategyOptions, author, committer })`, result kind or
  `errorDataCode`. Returns exit code, tsgit outcome.
- `looseObjects(dir)` / new-object diff (same as Part 4's helper — move it here only if you
  want one copy; otherwise keep a local one).
Reuse from merge-twin-fixtures.ts: `twinState(dir)` (head, `ls-files --stage`, files,
`stopped`, MERGE_MSG, AUTO_MERGE `ls-tree -r`), `stagesOf`, `entryIn`, `onDisk`. Assert
`expect(twinState(ours)).toEqual(twinState(peer))` plus git's rc ↔ tsgit kind, and for
rows the design pins a literal, assert the literal on the PEER too (proves the fixture).
Header: copy the `@proves` block shape of merge-driver-interop.test.ts (surface
`repo.merge.run`, bucket `cross-tool-interop`, interopSurface `merge`). Scrubbed env only.

Fixtures (design):
- s1 (H, X, U7, S): O: f = 1/base/3; D (dev) f = 1/D/3; M (main) f = 1/M/3;
  main = `-s ours` merge [M, D]; dev = `-s ours` merge [D, M]. "M-older": M committed before
  D; "D-older": the reverse. On main merge dev / on dev merge main. Binary: f = NUL + x + LF.
- s2 (O rows): O: f = 1/base/3; dev: D adds g; main: M sets f = 1/X/3 (delete case: M adds
  n = 1/X/3); ordinary cross-merges (trees {f: X, g} — delete case also n); then revert:
  dev sets f back to base; delete: dev removes n; edit: main sets f = 1/Y/3.
- s7 (F): bases a, b, c off O (each sets f to its own name), each merged `-s ours` into both
  tips; tips then set f to MT / DT.
- s4 (N), s5 (E1/E2: roots R1 on main, R2 orphan on dev, cross-merged
  `--allow-unrelated-histories -s ours`), s9 (E3: plain unrelated, `--allow-unrelated-histories`),
  s12 (U8, Part 3's description; tips = two octopus commits over b1, b2, b3).

Rows and git's answers (copy into the tests; tsgit today is the one-base defect):

| Row | Case | git |
|---|---|---|
| H1–H4 | s1 text: M-older on main / on dev, D-older on main / on dev | rc=1; stages 1/2/3; work f = `1 / <<<<<<< HEAD / M / ======= / D / >>>>>>> dev / 3` (on dev: D first, `>>>>>>> main`); stage 1 = Part 5's H1 literal (D-older swaps M and D) |
| H5–H8 | s1 binary, same four cells | rc=1; stages 1/2/3; work file = ours' bytes; stage 1 = O's blob |
| O1–O3 | s2 revert / delete / edit × 2 orders × 2 directions × text/binary (24 cells) | O1 rc=0 f = base; O2 rc=0 n absent; O3 rc=0 f = Y; reflog `merge dev: Merge made by the 'ort' strategy.` |
| T1–T3 | s2 M-older on main, `-s resolve` | T1 delete rc=0 n absent `Merge made by the 'resolve' strategy.`; T2 revert rc=1 f stages 2/3; T3 edit rc=0 f = Y (already matches: GUARD) |
| F1–F3 | s7 | Part 5's literals (F3 under diff3) |
| N1, N2 | s4 | N1 rc=1 stage 1 = 9-char A3/B3; N2 Part 5's literal |
| E1–E3 | s5, s9 | E1/E2 Part 5's literals; E3 `\|\|\|\|\|\|\| empty tree` (7-char) |
| L1, L2 | H1 with global `merge.conflictStyle=diff3` / `zdiff3` | outer `\|\|\|\|\|\|\| merged common ancestors`, inner `\|\|\|\|\|\|\|\|\| 061dfe4` (abbrev O) |
| L3 | H1, `f merge=drv`, `merge.drv.driver` logging `%L %S %X %Y`, exit 1 | inner `L=9 S=1fe6035 X=Temporary merge branch 1 Y=Temporary merge branch 2`; outer `L=7 S=merged common ancestors X=HEAD Y=dev` (compare the logs of both tools; abbreviations are fixture-specific) |
| X1, X2 | s1 M-older on main, `-X theirs` / `-X ours`, text and binary | X1 rc=0 D; X2 rc=0 M |
| S1–S3 | H1 | AUTO_MERGE f = outer 7-char markers; MERGE_MSG `Merge branch 'dev'` / blank / `# Conflicts:` / `#\tf`; new loose objects = inner blob, virtual tree, AUTO_MERGE blob and tree, **no commit** |
| U7 | H1, H3 after `git commit-graph write --reachable` (in the peer, before the copy) | as H1/H3 (stage 1 `24e2456` / `7af5670`) |
| U8 | s4 and s12 (112, 121, 211, 221), equal dates, with and without commit-graph | stage 1 per Part 3/5 (s4: the U8 literal with A1 first, 8bb21da = abbrev O) |
| G1 | fast-forward over a history with a criss-cross behind it | same as git (ff) |
| G2 | theirs an ancestor of ours on that history | `up-to-date` |
| G3, G4 | unrelated refused / `--allow-unrelated-histories` | refusal data / merge with stage 1 absent |

Unit (`merge-virtual-base.test.ts`, memory context; reuse the builder style of
test/unit/application/commands/merge-strategy.test.ts `commitFile`/`repo()` (:34–60) or
`createCommit` with explicit dates): kills the `{ all: true }` and `bases` plumbing mutants
that interop rows cannot (Stryker runs unit suites): H1 shape → `conflict` with stage-1 blob
= the 9-char literal; T1 (`-s resolve`, delete) → `merged` with note `Merge made by the
'resolve' strategy.` not `In-index merge`; G2 up to date; G3 refusal data
(`errorDataCode` + data, not `toThrow(Class)`).

### TDD steps

1. RED unit — H1 shape conflict; T1/T2 strategy note; each fails today (one base: clean
   `M`, `In-index merge`).
2. RED interop — H1–H8, O1–O3, T1–T2, F1–F3, N1–N2, E1–E3, L1–L3, X1–X2, S1–S3, U7, U8
   (`describe.each` tables over fixture specs; each compares twin states). All red today
   except T3/G rows.
3. GUARD — T3, G1–G4 (unit G2/G3 and interop G1–G4): pass today and must keep passing.
4. GREEN — the merge.ts change above.
5. REFACTOR — `ortAttempt` stays <20 lines (extract `mergeTreeInput` if needed).

### Gate

`npx vitest run test/unit/application/commands/merge-virtual-base.test.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/merge-strategy.test.ts test/integration/merge-virtual-base-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/merge.ts test/unit/application/commands/merge-virtual-base.test.ts test/integration/virtual-base-fixtures.ts test/integration/merge-virtual-base-interop.test.ts && npm run check:spelling`

Phase-gate notes: same `check:size` procedure as Part 6. No api.json change (no public
symbol). Turn budget: the interop tables are data-driven — if ~100 tool calls are reached,
commit what is green as this part's commit only if the gate is green; otherwise hand back
with the next red row named.

### Commit

`fix(merge): merge over the virtual base of every merge base in merge and pull`

## Part 8 — inner binary content takes the base, and `merge.<driver>.recursive` runs inside

### Context

Files this part creates/edits:
- `src/application/primitives/build-content-merger.ts`
- `src/application/primitives/resolve-merge-driver.ts`
- `test/unit/application/primitives/build-content-merger.test.ts`
- `test/unit/application/primitives/resolve-merge-driver.test.ts`
- `test/integration/merge-virtual-base-settle-interop.test.ts` (new; uses Part 7's
  virtual-base-fixtures.ts read-only)

Binary at depth > 0 (R-1371, design table "binary"): git's `ll_binary_merge` with
`virtual_ancestor` returns the base clean (empty with no base). In `buildContentMerger`
(depth from Part 2): the `binary` driver branch and an auto-binary `mergeContent` result
(`conflictType: 'binary'`, three-way-content.ts:162–169 / :185) both become
`{ status: 'clean', bytes: base ?? new Uint8Array(0) }` when depth > 0. Text and union are
unchanged.

`recursive` driver (R-1374): read `driver.recursive` from the merge section
(`readConfig(ctx).merge?.get(name)` → `{ name?, driver?, recursive? }`, config-read.ts:170).
Current resolver (resolve-merge-driver.ts):

```ts
export type MergeDriverChoice = { kind: 'text' } | { kind: 'union' } | { kind: 'binary' }
  | { kind: 'external'; command: string; name?: string } | { kind: 'missing-command'; name: string };
const namedChoice = async (ctx, name): Promise<MergeDriverChoice>      // section first, then built-ins by name
const driverFromMergeValue = (ctx, value: AttributeValue)               // false → binary; true/unspecified → text
export interface PathMergeSpec { readonly driver: MergeDriverChoice; readonly markerSize: number }
export const resolvePathMergeSpec = async (ctx, provider, path): Promise<PathMergeSpec>
```

Change: give `resolvePathMergeSpec` a role argument instead of a boolean (named type, e.g.
`type DriverRole = 'outer' | 'inner'`, default `'outer'`); for `'inner'` and a named
attribute whose section sets `recursive`, resolve the choice as `namedChoice(ctx, recursive)`
(git: `find_ll_merge_driver(driver->recursive)` — built-in `binary` / `text` / `union` or
another section). `buildContentMerger` passes `'inner'` when depth > 0. The driver's output
is kept whatever its exit (I16): `runMergeDriver` already returns the bytes as a conflict;
the settle (Part 1) stores `conflictContent` — no change needed, the row is a GUARD.

Interop rows (fixture s3: O, then M on main, D on dev, cross-merged `-s ours`; D committed
before M — branch 1 = D — unless stated; merge dev on main). Compare twin states and the new
loose-object sets (they reveal the virtual tree):

| Row | M / D over O | Virtual base entry | git outer |
|---|---|---|---|
| I1 | content M / D | 9-char markers, mode merged | rc=1, stage 1 = markers |
| I2 | modify / delete | O's blob | rc=1, stages 1 (O), 2 |
| I3 | gitlink 222… / 333… over 111… | O's gitlink | rc=1 stages 1/2/3 — tsgit: known divergence `UNSUPPORTED_OPERATION` "conflict type 'gitlink' not supported in v1"; assert each tool's own answer explicitly |
| I4 | add/add text, no f in O | two-way 9-char markers | rc=1, stage 1 = markers |
| I5 | add/add binary | **empty blob e69de29** | rc=1, stage 1 = empty blob — RED until this part |
| I6 | binary over O | O's blob | rc=1 |
| I7 | content conflict, M 755 over 644 | markers at 755 | rc=1, stage 1 at 100755 |
| I8 | same content, M 755 / D 644, no base | 644 (branch 1) | rc=0, f 755 |
| I9 | file M / symlink D, no base | absent | rc=1, f stage 3 (link), f~HEAD stage 2 |
| I10 | file M / symlink D over file O | O's file | rc=1, f~HEAD stages 1/2, f stage 3 |
| I11 | file f (M) / directory f/x (D) | f/x kept, file at f~Temporary merge branch 2 | rc=1, f stages 1/2 |
| I12 | M renames f→g, D edits f | g with D's edit | rc=0, f = unedited content |
| I14 | M renames f→g, D deletes f | g | rc=0, k only |
| I15 | M f→g, D f→h | both g and h | rc=0, k only |
| I16 | f merge=drv, driver writes DRV, exit 1 | DRV | rc=1, stage 1 = DRV |
| I17 | f merge=union | union of M and D | rc=0, union |
| I18 | f merge=binary | O's blob | rc=1, stage 1 = O |
| I19 | merge.drv.recursive=binary | O's blob; outer driver only | rc=1 — RED |
| I20 | merge.drv.recursive=text | I1's markers (7af5670); outer driver only | rc=1 — RED |
| I21 | merge.drv.recursive=union | I17's union (ec79a4e) | rc=1 — RED |
| I22 | merge.drv.recursive=other (external) | other's output; other logged `L=9 X=Temporary merge branch 1` | rc=1 — RED |
| U6 | rr21: M renames a→c, D renames b→c; rr21e: each also edits | virtual {c: 9-char two-way markers, branch 1 first, k}, no a, no b (70846fc) | rc=1, c stages 1/2/3, a and b at stage 0 |

"Outer driver only" = a driver that appends a line to a log file (see
merge-twin-fixtures.ts `MARKING_DRIVER`) runs once, at the outer merge; compare the logs.
Driver config on both tools: `git -C <dir> config merge.drv.driver …` for peer and ours
(as merge-driver-interop.test.ts `configureDriverBoth`, :103).

### TDD steps

1. RED unit `build-content-merger.test.ts` — depth 1: auto-binary (NUL bytes) → clean base
   bytes; no base → empty bytes; `merge=binary` attribute → base bytes; depth 1 with
   `variant: 'theirs'` on binary → still base bytes. Fails: conflict with ours' bytes
   today. Isolated row each. Why this file returns after Part 2: see Part 2's context.
2. RED unit `resolve-merge-driver.test.ts` — `'inner'` role with `recursive` = `binary`,
   `text`, `union`, a section name with a driver, and absent (falls back to the section's
   own driver); `'outer'` ignores `recursive`. Fails: no role argument.
3. RED interop — I5, I19–I22 (fail today: absent entry / outer driver run inside).
4. GREEN — binary-to-base at depth; role-aware resolver wired from the merger.
5. GUARD interop — I1–I4, I6–I12, I14–I18, U6 (green since Parts 1/2/5/7; I3 pinned as the
   known divergence).
6. REFACTOR.

### Gate

`npx vitest run test/unit/application/primitives/build-content-merger.test.ts test/unit/application/primitives/resolve-merge-driver.test.ts test/integration/merge-virtual-base-settle-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/build-content-merger.ts src/application/primitives/resolve-merge-driver.ts test/unit/application/primitives/build-content-merger.test.ts test/unit/application/primitives/resolve-merge-driver.test.ts test/integration/merge-virtual-base-settle-interop.test.ts && npm run check:spelling`

### Commit

`fix(merge): take the base for binary content and run the recursive driver in a virtual base`

## Part 9 — the inner merge keeps the outer rename, renormalize and subtree settings

### Context

Files this part creates/edits:
- `src/application/primitives/detect-merge-renames.ts`
- `test/unit/application/primitives/detect-merge-renames.test.ts`
- `src/application/primitives/virtual-merge-base.ts`
- `test/unit/application/primitives/virtual-merge-base.test.ts`
- `test/integration/merge-virtual-base-strategy-interop.test.ts` (new; uses
  virtual-base-fixtures.ts read-only)

detect-merge-renames.ts today:

```ts
export const detectMergeRenames = async (ctx, base: EscapedFlatTree | undefined,
  ours: EscapedFlatTree, theirs: EscapedFlatTree, overrides: OrtRenameOptions = {}): Promise<MergeRenames>
// config = await readMergeRenameConfig(ctx); detect = overrides.detect ?? config.detect;
// shared.directoryRenames = config.directoryRenames; returns { ours, theirs, directoryRenames: config.directoryRenames }
```

Change 1: widen the parameter to a local interface
`export interface MergeRenameOverrides extends OrtRenameOptions { readonly directoryRenames?: 'none' }`
(keeps `OrtRenameOptions` in src/domain/merge/strategy-options.ts untouched — no `-X` exists
for it) and use `overrides.directoryRenames ?? config.directoryRenames` in both places.
`DirectoryRenameMode` = 'apply' | 'conflict' | 'none' (src/domain/merge/directory-renames.ts:14).

Change 2 (virtual-merge-base.ts inner merge, design table): pass
`{ ...strategy.renames, directoryRenames: 'none' }` to `detectMergeRenames` (I13, U4, U3);
`renormalize`: when `strategy.renormalize`, build
`{ attributes: renormalizeAttributeLookup(base, b1, b2) }`
(src/application/primitives/internal/renormalize-attributes.ts:27) into the content settings
and `buildBlobUnchanged(ctx, renormalize)` (build-content-merger.ts) as the last
`mergeEscapedTrees` argument (U2); `subtreeShift`: when defined, shift branch 2 and the base
against **branch 1** with `shiftMergeSide(ctx, { tree: b1Tree, flat: b1 }, { tree, flat }, shift)`
(which now also writes the spliced trees — Part 4), exactly as merge.ts `readMergeSides`
(:1542) does with ours (U1). Variant stays dropped.

Unit rows (memory, virtual-merge-base.test.ts): U3 (`renames: { detect: false }` → inner
modify/delete, virtual {f: O, g: O}), U3' (threshold 95 % → {f: O, g: M's}), U3''
(default → {g: merged}), U4 (`merge.directoryRenames=true` in config → no directory
rename inside), U2 (`* text=auto`, `renormalize: true` → clean LF `A b c d E`) and U2'
(no renormalize → 9-char markers), U1 (subtree: branch 1 shape kept). Detect unit rows:
`directoryRenames: 'none'` override skips I13's move and keeps I12's file rename.

Interop rows (design U table; each compares twin states + new loose objects):

| Row | Case | git |
|---|---|---|
| I13 | M renames dir a→b, D adds a/new | virtual a/new, b/x, b/y (no dir rename); rc=0, a/x, a/y only |
| U1 | s10: dev root R: f = 1/base/3; main root T: t, then R read in under sub/; M edits sub/f, D edits f, cross-merged `-s ours`; `merge -s subtree dev`, both orders | rc=1; sub/f stages 1/2/3, stage 1 = 9-char markers; virtual tree = branch 1's shape (M-older {sub/f, t} fe04cea; D-older {f} 0ab1919); spliced 71e366e = {sub: dev's root tree, t} written |
| U2 | s3 with `* text=auto`, M = CRLF with line 1 A, D = LF with line 5 E; `-X renormalize` and `merge.renormalize=true` | rc=0, f = a b c d e; virtual blob 084d8dd = A b c d E (LF) |
| U2' | same, no renormalize | rc=1; virtual blob 0c458a2 = 9-char markers a…E / A^M…e^M |
| U3 | I12 with `-X no-renames` and with `merge.renames=false` | rc=1, f stages 1 (71ac1b5 = O), 3; virtual 81ba335 = {f: O, g: O} |
| U3' | ren2 (M renames and edits line 1, D edits line 8), `-X find-renames=95%` | rc=1, virtual 2898aef = {f: O, g: M's} |
| U3'' | ren2, default and `find-renames=50%` | rc=0, f unedited; virtual ae6794a = {g: merged} |
| U4 | I13 with `merge.directoryRenames=true` (and `conflict`) | rc=0, a/x, a/y; same objects as I13 |

### TDD steps

1. RED `detect-merge-renames.test.ts` — `directoryRenames: 'none'` with config `true`: the
   I13 shape keeps a/new (no move) and the result's `directoryRenames` is `'none'`; I12's
   file rename still detected (GUARD within the same describe). Fails: override ignored.
2. GREEN change 1.
3. RED unit `virtual-merge-base.test.ts` — U3, U3', U4, U2, U1 rows above. Fail: the inner
   merge ignores the strategy (config-driven renames and directory renames, no renormalize,
   no shift). GUARD — U3'' (default / 50 %: same as config defaults) and U2' (no
   renormalize): pass already.
4. RED interop — I13, U1, U2, U3, U3', U4. GUARD interop — U2', U3''.
5. GREEN change 2.
6. REFACTOR — inner pipeline functions <20 lines; run `npm run check:duplicates` locally
   (the shift/renormalize steps mirror merge.ts `readMergeSides` / `computeMergeTreeResult`).

### Gate

`npx vitest run test/unit/application/primitives/detect-merge-renames.test.ts test/unit/application/primitives/virtual-merge-base.test.ts test/integration/merge-virtual-base-strategy-interop.test.ts test/integration/merge-strategy-options-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/detect-merge-renames.ts src/application/primitives/virtual-merge-base.ts test/unit/application/primitives/detect-merge-renames.test.ts test/unit/application/primitives/virtual-merge-base.test.ts test/integration/merge-virtual-base-strategy-interop.test.ts && npm run check:spelling`

### Commit

`fix(merge): keep the rename, renormalize and subtree settings inside the virtual base`

## Part 10 — bench pair for the every-base merge walk

### Context

Files this part creates/edits:
- `test/bench/merge.bench.ts`
- `test/bench/support/write-scratch.ts`
- `docs/design/virtual-merge-base.md` — Performance section: measured numbers and the gate.

R-1376 + DOCTRINE D-7: one bench row for the new work and a floor twin in the same process;
measure both before the ratio is set; put the gate between the measured ratio and the ratio
of the defect it guards; never gate against main. Precedent: R-1267's racy-window pair
(test/bench/status-racy-window.bench.ts) and test/bench/ignore-leading-directory.bench.ts
(`sessionScenario` + `floorScenario` both registered in one file). The gate is recorded,
not asserted (R-1267 refused an automated ratio row).

Existing: merge.bench.ts runs one `benchScenario(given, when, factory)` that builds
`buildMergeScratch()` (write-scratch.ts:125) inside `sut` (merges mutate state) and
`merge.run({ rev: 'side', fastForward: 'never', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR })`;
teardown `disposeSync()`. `benchScenario` from test/bench/support/bench-dsl.ts.

Add (per DC-B a):
- `buildCrissCrossMergeScratch()` in write-scratch.ts: a shared history deep enough that the
  every-base walk paints past its first base (e.g. a few hundred commits with merged side
  lines), then the s2 "edit" criss-cross (two bases; git merges it clean, O3), so the outer
  merge commits — sized so the merge's median is well above timer noise. And
  `buildSingleBaseMergeScratch()` with the same files and edits but one base.
- Row "new work": `merge.run` over the criss-cross scratch.
- Floor twin: in one `sut`, `merge.run` over a fresh single-base scratch plus
  `repo.primitives.mergeBase([mainTip, devTip], { all: true })` over a criss-cross scratch
  built ONCE in the factory (the walk is read-only; facade: src/repository.ts:1037).
- Each `sut` builds exactly one fresh scratch of the same history depth and file count
  (criss-cross for the new-work row, single-base for the floor), so the build cost cancels
  in the ratio.

Run on a quiet machine (check `uptime` load and no foreign Stryker/vitest processes first):
`npx vitest bench --run --config vitest.bench.config.ts test/bench/merge.bench.ts`, median of
≥ 9 runs per row. Record in the design's Performance section: both medians, the measured
ratio, the defect ratio computed from measured parts (e.g. a second full walk per attempt,
which `-s ort -s recursive` would pay if the base were recomputed wastefully), and the gate
between them.

### TDD steps

1. GUARD — the existing merge bench row still runs (`vitest bench --run` on the file).
2. RED — the two new rows do not exist (bench file run lists one row); add the scratch
   builders and both rows. GREEN — both rows report medians.
3. Measure, record numbers + gate in the design; no ratio assertion in code.
4. REFACTOR — named constants for history depth and file counts.

### Gate

`npx vitest bench --run --config vitest.bench.config.ts test/bench/merge.bench.ts && npm run check:types && ./node_modules/.bin/biome check test/bench/merge.bench.ts test/bench/support/write-scratch.ts && npm run check:spelling`
(bench files are not picked up by `vitest run`; the bench run is this part's test command)

### Commit

`test(bench): gate the every-base merge walk against a same-process floor twin`
