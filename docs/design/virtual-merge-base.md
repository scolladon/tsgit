# Design — virtual merge base

> Brief: backlog 32.107 — a two-head merge whose heads have several best merge bases must merge
> them pairwise, oldest first, into a virtual base, as git's ort does, and merge against that. Today
> `merge` (and `pull`) and `rebase --rebase-merges` keep one base and commit a wrong result.
> Status: rulings R-1370..R-1378 applied; U1–U8 pinned

## Context

A criss-cross history (two long-lived branches that each merged the other) has two or more best
merge bases. git's `merge_ort_recursive` first merges the bases into one *virtual* base, one call
depth down, then merges the heads against it. tsgit asks for one base and drops the rest.

Two call sites derive a merge base and run an ort merge:

| Call site | Commands | Base today |
|---|---|---|
| `src/application/commands/merge.ts` `twoHeadMerge` (:687) → `twoHeadStrategy` → `twoHeadAttempt` (:950) → `ortAttempt` (:982) → `computeMergeTreeResult` (:1507) | `merge`, `pull` (`ort`, `recursive`, `subtree`) | `tryMergeBasesOf(ctx, [ourId, theirId])` (:703), no `all`: one base, the first the walk pops |
| `src/application/commands/internal/rebase-merges-steps.ts` `recreateTwoHead` (:434) → `mergeLabelInto` (:498) → `mergeTreesUnderLock` → `applyMergeToWorktree` | `rebase --rebase-merges`, `pull --rebase=merges` | `mergeBasesOf(ctx, [step.head, theirs.id])` (:437), no `all` |

The same `tryMergeBasesOf` list also feeds `tryTrivialMerge` (:1020), which declines when
`bases.length !== 1`. Without `all` the list never has two entries, so the in-index merge of
`-s resolve` runs over the newest base on a criss-cross, where git skips it (pinned below, row T1).

Every other ort consumer passes an explicit base and is out by design (lesson 038 table, below).
`merge -s resolve` and octopus compute their own `{ all: true }` bases in
`src/application/commands/internal/octopus-merge.ts` (:225).

Existing pieces this change builds on:

- `ContentMergeContext.extraMarkerSize` (`src/domain/merge/merge-types.ts:96`), added to the path's
  `conflict-marker-size` in `build-content-merger.ts:188`; today `1` for a rename/rename(1to2)
  (`three-way-tree.ts:749`) and `SOURCE_MERGE_EXTRA_MARKER_SIZE` (`merge-renames.ts:317`).
- `mergeLabels(revName, base)` (`src/domain/merge/merge-labels.ts:49`): the base label is the
  7-character abbreviation, `''` with no base.
- `mergeBasesOf(ctx, commits, { all: true })` (`src/application/primitives/merge-base.ts:723`)
  returns the reduced set in `git merge-base --all` order: newest date first, equal dates in paint
  order. `commits[0]` is `one`; the rest act as one hypothetical merge.

Constraints: R-226 (faithfulness), R-947 (ort rename detection), R-956 (renormalization covers every
ort consumer), R-1356-R-1363 (the previous merge run; untouched: they apply inside the inner merge
as they do outside), DOCTRINE D-2 (fold a shared primitive's second consumer), D-4 (copy git's
data-destroying arms), D-5 (fold a divergence in an edited seam), D-6 (verdict change ships as
`fix(merge):` without `!`), D-7 (perf gate on work git does).

## Requirements

1. A two-head ort merge (`merge`, `pull`, `rebase --rebase-merges`) asks for every merge base
   (`{ all: true }`). With one base nothing changes. With several, the base tree is the virtual
   base defined in *Inner merge*; with none, there is no base tree.
2. The fold is git's: the bases in reverse `merge-base --all` order (oldest first), folded left;
   each fold merges the accumulated virtual base (branch 1) with the next base (branch 2) one depth
   down, over the merge base(s) of the two, recursively. Those bases come from git's walk with the
   accumulated base as `one` and the next base as the only `two`; past the first fold `one` is a
   synthetic virtual commit (R-1372's red branch, proven by U8).
3. An inner merge at depth `d` labels its sides `Temporary merge branch 1` / `2`, sizes markers
   `conflict-marker-size + 2·d` (plus any per-path extra), ignores `-X ours`/`-X theirs`, skips
   directory renames whatever `merge.directoryRenames` says, keeps file renames with the outer
   rename settings, renormalizes and shifts (`subtree`) as the outer merge does, uses
   `merge.<driver>.recursive` when set, and settles every conflict into one tree entry (table
   *Inner settle*). It writes the inner blobs and the virtual tree, no commit (R-1370).
4. The base label is the base's abbreviation with one base, `merged common ancestors` with several,
   `empty tree` with none, at every depth: in `|||||||` sections and in the driver's `%S`.
5. Fast-forward, already up to date and unrelated-history answers are unchanged.
6. `-s resolve` and the trivial in-index merge decline on several bases, as git does.
7. `AUTO_MERGE`, `MERGE_MSG`, conflict weight and stage layout follow from the outer merge as today;
   stage 1 holds the virtual base's entry.
8. No row that matches git today stops matching.

## Design

### Pinned matrix

git 2.56.1 against tsgit at 2782e4ab (esbuild bundle of `src/index.node.ts`), each in a `mktemp -d`
repository: every `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off,
`merge.conflictStyle=merge` unless a row says otherwise. Probes in `<scratch>/vb/*.sh`, not committed.

Criss-cross fixture (`s1`): `O: f = 1/base/3`; `dev: D = 1/D/3`; `main: M = 1/M/3`;
`main: merge -s ours dev` (keeps M); `dev: merge -s ours main~1` (keeps D). `merge-base --all main dev`
→ both M and D, newest first. "M-older": M committed before D; "D-older": the reverse.

**Headline (H)** — `git merge dev` on main / `git merge main` on dev.

| Row | Order, direction, kind | git | tsgit today |
|---|---|---|---|
| H1 | M-older, on main, text | rc=1; stages 1/2/3; `f = 1 / <<<<<<< HEAD / M / ======= / D / >>>>>>> dev / 3` | `merge`, clean, `f = 1/M/3` at stage 0 |
| H2 | M-older, on dev, text | rc=1; `<<<<<<< HEAD / D / ======= / M / >>>>>>> main` | clean, `f = 1/M/3` |
| H3 | D-older, on main, text | rc=1; as H1 | clean, `f = 1/D/3` |
| H4 | D-older, on dev, text | rc=1; as H2 | clean, `f = 1/D/3` |
| H5-H8 | H1-H4 with `f = \0<x>\n` (binary) | rc=1; stages 1/2/3; work file = ours' bytes | clean, the older side's bytes |

tsgit takes the newest base, so the result is always the older side. Stage 1 in git (H1):

```
1
<<<<<<<<< Temporary merge branch 1
M
=========
D
>>>>>>>>> Temporary merge branch 2
3
```

D-older swaps `M` and `D` inside it: branch 1 is the **older** base. Binary (H5-H8): stage 1 is
`O`'s blob (`\0base\n`), whatever the order.

**Four outcomes (O)** — fixture `s2`: `O: f = 1/base/3`; `dev: D` adds `g`; `main: M` sets
`f = 1/X/3` (delete case: adds `n = 1/X/3`); both cross-merges are ordinary merges; then revert:
dev sets `f` back to `base`; delete: dev removes `n`; edit: main sets `f = 1/Y/3`. Both orders, both
directions, text and binary: git gives the same answer in all eight cells of each outcome.

| Row | Outcome | git (all 8 cells) | tsgit, M-older (D newest) | tsgit, D-older |
|---|---|---|---|---|
| O1 | revert | rc=0, `f = base` | clean, `f = X` (revert undone) | match |
| O2 | delete | rc=0, `n` absent | clean, `n = X` (file back) | match |
| O3 | edit | rc=0, `f = Y` | `conflict`, stages 1/2/3 at `f` | match |

Merge commit reflog note on both: `merge dev: Merge made by the 'ort' strategy.`

**Trivial and resolve (T)** — `s2`, M-older, on main, `-s resolve`.

| Row | Outcome | git | tsgit today |
|---|---|---|---|
| T1 | delete | rc=0, `n` absent, `Merge made by the 'resolve' strategy.` | `n = X`, `In-index merge` |
| T2 | revert | rc=1, `f` stages 2/3 | clean, `f = X`, `In-index merge` |
| T3 | edit | rc=0, `f = Y`, `resolve` | match |

**Fold order (F)** — fixture `s7`: three bases `a`, `b`, `c` off `O`, merged `-s ours` into both tips;
tips then set `f` to `MT` / `DT`; `merge.conflictStyle=diff3` for F3.

| Row | Dates | `merge-base --all` | git stage 1 of `f` |
|---|---|---|---|
| F1 | c < a < b | `b a c` | `<<<<<<<<< T1 / <<<<<<<<< T1 / c / ========= / a / >>>>>>>>> T2 / ========= / b / >>>>>>>>> T2` |
| F2 | all equal | `a b c` | same shape, `c`, `b`, then `a` |
| F3 | F1, diff3 | — | each fold's `\|\|\|\|\|\|\|\|\| d9c8bb9` (abbreviated `O`): the second fold's base is `O` alone |

(T1/T2 = `Temporary merge branch 1/2`.) So the fold is the reverse of `merge-base --all`, and every
fold of the same list runs at the same depth (9-character markers for both).

**Nested and missing bases (N, E)**

| Row | Fixture | git |
|---|---|---|
| N1 | `s4`: two criss-cross rounds; outer bases `A3`, `B3`, whose own bases are `A1`, `B1` | rc=1; stage 1 = 9-char markers `A3` / `B3` |
| N2 | N1, diff3 | stage 1: `\|\|\|\|\|\|\|\|\| merged common ancestors` then an 11-char block `<<<<<<<<<<< Temporary merge branch 1 / B1 / \|\|\|\|\|\|\|\|\|\|\| d9c8bb9 / O / =========== / A1 / >>>>>>>>>>> Temporary merge branch 2` |
| E1 | `s5`: roots `R1` (main), `R2` (dev, orphan), cross-merged `--allow-unrelated-histories -s ours` | rc=1; stage 1 = `1 / <<<<<<<<< Temporary merge branch 1 / R1 / ========= / R2 / >>>>>>>>> Temporary merge branch 2 / 3` |
| E2 | E1, diff3 | stage 1: whole-file block, `\|\|\|\|\|\|\|\|\| empty tree` |
| E3 | `s9`: plain unrelated merge `--allow-unrelated-histories`, diff3 | `\|\|\|\|\|\|\| empty tree` |

tsgit today: N1, E1 clean (one base); E3 prints `|||||||` with an empty label.

**Labels (L)**

| Row | Case | git |
|---|---|---|
| L1 | H1 with `merge.conflictStyle=diff3` in the global config | outer `\|\|\|\|\|\|\| merged common ancestors`; inside it the inner block with `\|\|\|\|\|\|\|\|\| 061dfe4` (abbreviated `O`) |
| L2 | H1, `zdiff3` from config | same base label as L1 |
| L3 | driver `merge.drv.driver` logging `%L %S %X %Y`, exit 1 | inner call: `L=9 S=1fe6035 X=Temporary merge branch 1 Y=Temporary merge branch 2`; outer: `L=7 S=merged common ancestors X=HEAD Y=dev` |

**Inner settle (I)** — fixture `s3`: `O`, then `M` on main, `D` on dev, cross-merged `-s ours`, so the
outer merge is `M`'s tree against `D`'s tree over the virtual base. The new loose objects after the
merge reveal the virtual tree. D is committed before M (branch 1 = D) unless the row says.

| Row | Bases `M` / `D` over `O` | Virtual base entry | git outer result | tsgit today |
|---|---|---|---|---|
| I1 | content `M` / `D` | markers (9 chars), mode merged | rc=1, stage 1 = markers | clean `D` |
| I2 | modify / delete | `O`'s blob | rc=1, stages 1 (`O`), 2 | clean, `f` gone |
| I3 | gitlink `222…` / `333…` over `111…` | `O`'s gitlink `111…` | rc=1, stages 1/2/3 | clean `333…` |
| I4 | add/add text, no `f` in `O` | two-way markers, 9 chars | rc=1, stage 1 = markers | clean `D` |
| I5 | add/add binary | **empty blob** `e69de29` | rc=1, stage 1 = empty blob | clean `D` |
| I6 | binary `M` / `D` over `O` | `O`'s blob | rc=1 (H5) | clean |
| I7 | content conflict, `M` 755 over 644 | markers at **755** | rc=1, stage 1 at 100755 | clean `D` 644 |
| I8 | same content, `M` 755 / `D` 644, no base | branch 1's mode (`D`, 644) | rc=0, `f` 755 | match |
| I9 | file `M` / symlink `D`, no base | **absent** | rc=1, `f` stage 3 (link), `f~HEAD` stage 2 | clean link |
| I10 | file `M` / symlink `D` over file `O` | `O`'s file | rc=1, `f~HEAD` stages 1/2, `f` stage 3 | clean link |
| I11 | file `f` (`M`) / directory `f/x` (`D`) | `f/x` kept, file at `f~Temporary merge branch 2` | rc=1, `f` stages 1/2 | clean `f/x` |
| I12 | `M` renames `f`→`g`, `D` edits `f` | `g` with `D`'s edit (renames detected) | rc=0, `f` = **unedited** content | clean, `f` edited |
| I13 | `M` renames dir `a`→`b`, `D` adds `a/new` | `a/new`, `b/x`, `b/y` (**no** directory rename) | rc=0, `a/x`, `a/y` only | `a/new` kept |
| I14 | `M` renames `f`→`g`, `D` deletes `f` | `g` (`M`'s tree) | rc=0, `k` only | match |
| I15 | `M` renames `f`→`g`, `D` renames `f`→`h` | both `g` and `h` | rc=0, `k` only (both copies gone) | `h` kept |
| I16 | `f merge=drv`, driver writes `DRV`, exit 1 | `DRV` (the driver's output, despite the failure) | rc=1, stage 1 = `DRV` | clean `D` |
| I17 | `f merge=union` | union of `M` and `D` | rc=0, union | clean `D` |
| I18 | `f merge=binary` | `O`'s blob | rc=1, stage 1 = `O` | clean `D` |
| I19 | `merge.drv.recursive=binary` | `O`'s blob; outer driver only | rc=1 | — |
| I20 | `merge.drv.recursive=text` | I1's markers (`7af5670`); outer driver only | rc=1 | — |
| I21 | `merge.drv.recursive=union` | I17's union (`ec79a4e`) | rc=1 | — |
| I22 | `merge.drv.recursive=other` (another external driver) | `other`'s output; `other` logged `L=9 X=Temporary merge branch 1` | rc=1 | — |

**Strategy options (X)** — `s8`, M-older, on main.

| Row | Options | git | Reading |
|---|---|---|---|
| X1 | `-X theirs`, text and binary | rc=0, `D` | inner ignores the variant: with it, the base would be `D` and the result `M` |
| X2 | `-X ours`, text and binary | rc=0, `M` | consistent with X1 |

tsgit today: X1 gives `M` (base `D`, theirs unchanged).

**State files and objects (S)** — H1.

| Row | Observable | git |
|---|---|---|
| S1 | `AUTO_MERGE`'s `f` | the outer markers, 7 chars, as with one base |
| S2 | `MERGE_MSG` | `Merge branch 'dev'` / blank / `# Conflicts:` / `#\tf` |
| S3 | new loose objects | the inner blob, the virtual tree, the `AUTO_MERGE` blob and tree; **no commit** |
| S4 | I2, I8, I14 (virtual tree equal to an existing tree) | no extra object |

**Rebase (R)** — proved first, as the brief asked. Fixture `s6`: `O`, `U` on main; `side: D` adds `g`;
`topic: M` sets `f = X`, ordinary cross-merges, `topic: E` sets `f = Y`, then `topic` merges `side`
(git: clean, `f = Y`). `merge-base --all HEAD^1 HEAD^2` → `M D`. Then `rebase -r main` on `topic`.

```
git:   Successfully rebased and updated refs/heads/topic.   rc=0
       100644 b6ddd0c4… 0  f      f = 1/Y/3      last commit: Merge branch 'side' into topic
tsgit: tsgit: conflict
       UU f
       100644 1d0bd2a8… 1  f      (base)
       100644 b6ddd0c4… 2  f      (Y)
       100644 f081db64… 3  f      (X)
       f = 1 / <<<<<<< HEAD / Y / ======= / X / >>>>>>> refs/rewritten/side-2 / 3
       .git/rebase-merge left; HEAD at E
```

The rebase half reproduces: same defect, same fix, second consumer.

### Pinned after rulings (U)

Same harness, tsgit at 8c103c33 (no `src/` change since 2782e4ab). New fixtures: `s10` subtree
(`dev` root `R: f = 1/base/3`; `main` root `T: t`, then `R` read in under `sub/`; `M` edits `sub/f`,
`D` edits `f`, cross-merged `-s ours`); `s11` (`main: O, A`; orphan `side: R2`, `side` merges `main`
`-s ours`; `topic` from `A` merges `R2` `-s ours` = `TM`; `up = TM + U`; `topic: E (f = Y)`, merges
`side`, resolved; `rebase -r --onto up TM`); `s12` (three bases `b1 b2 b3`, each `merge -s ours` of
`X1`/`X2` in a given parent order, all dates equal). "tsgit today" is always the one-base defect.

| Row | Case | git | tsgit today | Verdict |
|---|---|---|---|---|
| U1 | `s10`, `merge -s subtree dev`, both orders | rc=1; `sub/f` stages 1/2/3, stage 1 = 9-char markers; virtual tree has branch 1's shape (M-older: `{sub/f, t}` `fe04cea`; D-older: `{f}` `0ab1919`) | clean, `sub/f` = the older side | folded, Part 6 (+ DC10) |
| U2 | `s3` scenario: `* text=auto`, `M` = CRLF with line 1 `A`, `D` = LF with line 5 `E`; `-X renormalize` or `merge.renormalize=true` | rc=0, `f = a b c d e`; virtual blob `084d8dd` = `A b c d E` (LF, clean) | clean, `f = a b c d E` | folded, Part 6 |
| U2' | same, no renormalize | rc=1; virtual blob `0c458a2` = 9-char markers `a…E` / `A^M…e^M` | clean, `f = a b c d E` | folded, Part 6 |
| U3 | I12 with `-X no-renames` or `merge.renames=false` | rc=1, `f` stages 1 (`71ac1b5` = `O`), 3; virtual tree `81ba335` = `{f: O, g: O}` (inner modify/delete, no rename) | clean, `f` edited | folded, Part 6 |
| U3' | `ren2` (`M` renames and edits line 1, `D` edits line 8), `-X find-renames=95%` | rc=1, virtual tree `2898aef` = `{f: O, g: M's}` | clean | folded, Part 6 |
| U3'' | `ren2`, default or `find-renames=50%` | rc=0, `f` unedited; virtual tree `ae6794a` = `{g: merged}` | clean, `f` edited | folded, Part 6 |
| U4 | I13 with `merge.directoryRenames=true` (and `conflict`) | rc=0, `a/x`, `a/y`; virtual sub-tree `a` = `{new}` only, `b/x`, `b/y` kept: same objects as I13 | `a/new` kept | folded, Part 3 / 6 |
| U5 | `s11`, `merge.conflictStyle=diff3` | rc=1, stop on the recreated merge; literal below | `rebased`, clean, `f = Y` | folded, Part 7 |
| U6 | `s3`+`rr21`: `M` renames `a`→`c`, `D` renames `b`→`c` (and `rr21e`, each also edits) | rc=1; virtual tree `70846fc` = `{c: 9-char two-way markers, branch 1's content first, k}`, no `a`, no `b`; outer `c` stages 1/2/3, `a`, `b` back at stage 0 | clean, `c` = `D`'s | folded, Part 1 / 6 |
| U7 | H1 (both orders) after `git commit-graph write --reachable` | identical to H1/H3: stage 1 `24e2456` / `7af5670` | as H1/H3 | folded, Part 6 (graph cell) |
| U8 | `s4`, all dates equal; `s12` with and without a commit-graph | git's walk: `one` = branch 1 (a real base, then a virtual commit), `two` = next; table below | no fold today; the former `mergeBasesOf([next, ...folded])` call is red (table below) | **R-1372 red branch**: synthetic virtual commit, Part 4 |

`file-location` inside: unreachable, U4 shows no directory rename even with `true`.

U5, stage 1 and work file (`f`):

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

f: <<<<<<< HEAD / 1 / Y / 3 / ||||||| merged common ancestors / <stage 1 above> / ======= / 1 / R2 / 3 / >>>>>>> refs/rewritten/side
Could not apply b5d5860... side # Merge branch 'side' into topic          rc=1, UU f
```

U8, `s4` (`merge-base --all main b` → `A3 B3`; `A3 B3` → `A1 B1`; `B3 A3` → `B1 A1`; tsgit's
`mergeBasesOf` gives the same three lists):

```
<<<<<<<<< Temporary merge branch 1
B3
||||||||| merged common ancestors
<<<<<<<<<<< Temporary merge branch 1
A1
||||||||||| 8bb21da
O
===========
B1
>>>>>>>>>>> Temporary merge branch 2
=========
A3
>>>>>>>>> Temporary merge branch 2
```

Fold `[B3, A3]`; the depth-2 branch 1 is `A1`, so git walked `merge-base B3 A3` (`one` = the
accumulated base). The doc's earlier `mergeBasesOf([next, ...folded])` = `[A3, B3]` → `A1 B1` →
branch 1 `B1`: **red**. `s12` (`merge-base --all main dev` → `b3 b2 b1`, fold `[b1, b2, b3]`), branch 1
of each depth-2 block; digits = first parent of `b1 b2 b3`:

| `s12` | 1st fold, git | `[b2, b1]` | 2nd fold, git, no graph | 2nd fold, git, graph | `[b3, b1, b2]` |
|---|---|---|---|---|---|
| 112 | `X2` | `X2` | `X2` | `X1` | `X1` (✗ no graph) |
| 121 | `X2` | `X1` ✗ | `X2` | `X2` | `X2` |
| 211 | `X1` | `X2` ✗ | `X1` | `X2` | `X2` (✗ no graph) |
| 221 | `X1` | `X1` | `X1` | — | `X2` (✗ no graph) |

Reading: the first fold is `merge-base b1 b2` (`one` = the older base; `mergeBasesOf([b1, b2])`
matches git in all eight `s12` variants, with and without a graph). From the second fold on,
`one` is git's virtual commit (parents `[accumulated, next]`, date 0, generation infinite: outside
any graph). Without a commit-graph every commit compares at infinite generation, so the virtual
commit pops last and `b1`'s parent order decides; with a graph it pops first and `b3`'s does. No
call over real commits reproduces both, so R-1372's red branch applies: the walk takes a synthetic
`one`.

### Inner merge

```
virtualBase(bases)                        bases in merge-base --all order
  0 bases  → { tree: none,             label: 'empty tree' }
  1 base   → { tree: treeOf(b),        label: abbreviate(b) }
  n bases  → { tree: fold(reverse(bases), depth 1), label: 'merged common ancestors' }

fold([b1, b2, …, bn], d)
  acc = { tree: treeOf(b1), one: b1 }                                   one: a real commit
  for next in b2..bn:
    inner   = mergeBasesFrom(acc.one, next, { all: true })              (U8, R-1372)
    base    = inner.length > 1 ? fold(reverse(inner), d + 1) as 'merged common ancestors'
                               : virtualBase(inner)                     ('empty tree' / abbrev)
    acc     = { tree: innerMerge(acc.tree, treeOf(next), base, d),
                one:  virtual({ parents: [acc.one, next] }) }          date 0, generation ∞
  return acc.tree
```

`mergeBasesFrom(one, next)` is git's `get_merge_bases(one, next)`: with a real `one` it is
`mergeBasesOf([one, next])`; with a virtual `one` the paint reads it as a synthetic commit (its
parents as given, committer date 0, generation infinite whether or not a commit-graph covers the
rest), so it pops last without a graph and first with one, as in git (U8, U7). The set equals the
hypothetical-merge reading; only the equal-date order needs the synthetic node.

`innerMerge` is the ort pipeline the outer merge runs, with:

| Setting | Outer | Inner (depth d ≥ 1) | Pin |
|---|---|---|---|
| labels | `HEAD`, `<rev>`, base label | `Temporary merge branch 1`, `… 2`, base label | H1, L1, L3 |
| marker size | `size + extra` | `size + 2·d + extra` | H1, N2, L3 |
| variant | `-X ours`/`theirs` | none | X1 |
| binary (auto or `merge=binary`) | conflict, ours' bytes | **clean, base bytes** (empty blob with no base) | I5, I6, I18 |
| driver | `merge.<d>.driver` | `merge.<d>.recursive` if set (`binary`, `text`, `union` or a driver name), else `driver`; its output kept whatever its exit | I16, I19-I22 |
| conflict style | config | config (inner `\|\|\|\|\|\|\|\|\|` blocks) | L1, N2 |
| file renames | detected | detected, same settings: `no-renames`, `merge.renames=false`, `find-renames=<n>` all apply | I12, U3 |
| directory renames | config | none, whatever `merge.directoryRenames` says | I13, U4 |
| renormalize | `-X renormalize` / `merge.renormalize` | same setting | U2 |
| subtree shift | `-s subtree` / `-X subtree[=<p>]` | same setting; branch 2 and the base shifted against **branch 1** | U1 |
| diff algorithm | settings | same settings | — |
| merge-base walk | — | `one` = branch 1 (real, then synthetic virtual commit), `two` = branch 2 | U8, U7 |
| result | tree + conflicts | tree only; each conflict settled per *Inner settle* | I1-I22, U6 |

**Inner settle** — the pure mapping from a `TreeMergeResult` to entries (new
`src/domain/merge/virtual-ancestor.ts`, `settleVirtualAncestor`):

| Outcome / `ConflictType` | Entry in the virtual tree |
|---|---|
| `unchanged`, `resolved-known`, `resolved-merged`, `resolved-deleted` | as today |
| `content`, `add-add` (text) | `conflictContent`, or `mergedId` when the ids settled the content (R-1357), at `mergedMode`, else `ourMode` (branch 1's: I7, I8) |
| rename/rename(2to1) (a one-base 2to1 in tsgit today stages the target 2/3 only, two-way markers, no source: git's bytes and stages, so the settle reads it as `add-add`; Part 1 confirms the type in a unit row) | the two-way markers, branch 1's content first; no source path kept (U6) |
| `content` from a driver | the driver's bytes (I16) |
| `binary` | cannot occur: the inner content merger returns the base clean (I5, I6, I18) |
| `modify-delete`, `gitlink`, `type-change`, `distinct-types` | the base's entry at the path; none without a base (I2, I3, I9, I10) |
| `file-directory` | the file at its recorded path (`f~Temporary merge branch N`) (I11) |
| `rename-delete` | the renamed path with its content (I14) |
| `rename-rename` (1to2) | both destinations with the merged content (I15) |
| `file-location` | unreachable: no directory renames inside, even with `merge.directoryRenames=true` (I13, U4) |

### Shape

```ts
// new src/application/primitives/virtual-merge-base.ts
export interface MergeBaseTree {
  readonly tree: ObjectId | undefined;
  /** git's ancestor label: an abbreviation, `merged common ancestors`, or `empty tree`. */
  readonly label: string;
}
export const resolveMergeBaseTree = (
  ctx: Context,
  bases: ReadonlyArray<ObjectId>,          // merge-base --all order
  strategy: OrtStrategyOptions,            // merge: ortSettings(); rebase -r: config defaults, as applyMergeToWorktree reads them
): Promise<MergeBaseTree>;
```

`strategy` carries every setting the inner merge keeps: rename options (U3), `renormalize` (U2),
`subtreeShift` (U1), diff algorithm; the inner merge drops only `variant` and forces
`directoryRenames: 'none'` (U4).

Changes by file (paths under `src/`):

| File | Symbol | Today → after |
|---|---|---|
| `domain/merge/merge-types.ts` | `ContentMergeContext` | unchanged; inner depth rides in the content merger's settings, not per path |
| `application/primitives/build-content-merger.ts` | `ContentMergeSettings` | + `readonly depth?: number` (absent = 0). At depth > 0: marker size `+ 2·depth`, `variant` ignored, binary → base bytes clean, driver → `recursive` choice |
| `application/primitives/resolve-merge-driver.ts` | `resolvePathMergeSpec` | + the `recursive` value, resolved like `driver` (built-in `binary`/`text`/`union` or a section name) |
| `application/primitives/detect-merge-renames.ts` | `detectMergeRenames(ctx, base, ours, theirs, overrides)` | `OrtRenameOptions` gains `directoryRenames?: 'none'`; the inner merge passes it |
| `application/commands/merge.ts` | `writeNestedTree`, `synthesiseMergedTree`, `collectLeaves` | moved to a primitive (`primitives/write-merged-tree.ts`), the inner merge writes its tree with them (primitives cannot import commands) |
| `application/primitives/merge-base.ts` | `mergeBasesOf`, `paint` | + `mergeBasesFrom(ctx, one: ObjectId \| VirtualCommit, next, { all })`, `VirtualCommit = { parents: readonly [ObjectId \| VirtualCommit, ObjectId] }`; a real `one` delegates to `mergeBasesOf([one, next])`; a virtual one is read through an overlay of the paint's `ReadCommit` as date 0, generation infinite, keyed apart from every real id. `mergeBasesOf` itself is unchanged |
| `application/primitives/shift-merge-side.ts` | `shiftMergeSide` | unchanged; the inner merge calls it with branch 1 as `ours` (U1). Spliced-tree writes: DC10 |
| `domain/merge/virtual-ancestor.ts` (new) | `settleVirtualAncestor(result): ReadonlyArray<VirtualLeaf>` | table above; `VirtualLeaf = { path, mode, id } \| { path, mode, bytes }` |
| `domain/merge/merge-labels.ts` | `mergeLabels(revName, base: ObjectId \| undefined)` | `mergeLabels(revName, baseLabel: string)`; + `MERGED_COMMON_ANCESTORS`, `EMPTY_TREE_LABEL`, `INNER_LABELS`. `octopus-merge.ts:114` passes `abbreviateOid(base)` or `''` (its own path, unchanged) |
| `application/commands/merge.ts` | `twoHeadMerge` :703 | `tryMergeBasesOf(ctx, [ourId, theirId], { all: true })` |
| same | `twoHeadAttempt` :956, `ortAttempt(…, baseId, …)` | `ortAttempt(…, bases, …)`; resolves the base tree after `ortSettings` |
| same | `MergeTreeInput.baseId`, `readMergeSides`, `computeMergeTreeResult` | `baseId` → `base: MergeBaseTree`; `readMergeSides` flattens `base.tree`; labels from `base.label` |
| `application/commands/internal/rebase-merges-steps.ts` | `recreateTwoHead` :437, `mergeLabelInto` | `mergeBasesOf(…, { all: true })`; `[first] = bases` for the up-to-date check; `mergeLabelInto(ctx, head, theirs, base: MergeBaseTree)` |

`tryTrivialMerge` needs no edit: it already declines on `bases.length !== 1`; it now receives the
full list (T1, T2). `-s resolve` then runs `octopusAttempt`, whose `octopus-merge.ts` asks for every
base itself.

### Failures inside an inner merge

The inner merges read objects and config and write only objects; they touch neither the index nor
the work tree, and run inside `ortAttempt` before `persist` or `commitCleanAttempt`. A refusal they
raise (`MERGE_DRIVER_MISSING_COMMAND`, `CONFIG_MISSING_VALUE`, `OBJECT_NOT_FOUND`) leaves the
repository as the same refusal from the outer merge does today, so R-1363's rewind is not involved.
Each ort-family attempt of `-s ort -s recursive` recomputes the virtual base; the repeat is not
observable, since the inner merge writes only content-addressed objects.

### Fast-forward, up to date, unrelated

`[base] = bases` keeps its meaning. `theirId` is a base only if it is an ancestor of `ourId`, and
then it is the only base; likewise for `ourId`. So `base === theirId` (up to date) and
`base === ourId` (fast-forward) give the same answers whatever `all` is. `assertRelated` reads
`bases.length === 0`, the same with `all`. `tryMergeBasesOf` still answers `undefined` on a parse
failure. Regression rows G1-G4 below.

### Consumers (lesson 038)

Callers of the primitives the change touches, `mergeEscapedTrees` and `mergeBasesOf`:

| Caller | Base | Verdict |
|---|---|---|
| `merge.ts` `computeMergeTreeResult` (merge, pull) | merge-base | **folded** |
| `rebase-merges-steps.ts` `recreateTwoHead` → `applyMergeToWorktree` | merge-base | **folded** (R row) |
| `replay-sequence.ts:185` → `applyMergeToWorktree` (cherry-pick, revert, rebase pick) | the commit's parent | out: git's `do_pick_commit` uses one explicit base |
| `stash.ts:1550` → `applyMergeToWorktree` (stash apply/pop, autostash) | the stash's base | out: explicit base |
| `octopus-merge.ts:225` (octopus, resolve, rebase -r octopus) | `{ all: true }` already | unchanged |
| `rev-parse.ts:375`, `rebase-revisions.ts:87`, `rebase-replay.ts:45`, `rebase-fast-forward.ts:16`, `fork-point.ts:39`, `symmetric-bases.ts:41`, `pull.ts:324`, `merge.ts:1087` | merge-base, no tree merge | out: not a merge |

### Performance

The single-base path changes only in `{ all: true }`: `paint` no longer stops at the first base it
pops (`merge-base.ts:236`, the `findAll` test at :408).
git's `merge` always walks with `all`. The virtual base costs one ort merge and one merge-base walk
per extra base, only on a criss-cross. Gate: R-1376.

Bench trio (`test/bench/merge.bench.ts`, 200-commit shared history). Both scratches, the criss-cross
with two bases and a single-base twin of the same depth and files, are built once in `setup`; a
sample restores `main` (`checkout --force` + `branch.create({ force: true })`) and merges, so the
timed body holds no history building. Same process, bench config (transpile hook, no Node type
stripper), scratch under `$TMPDIR` with the `tsgit-bench` prefix, removed by `teardown`.

| Row | Median of 9 runs (ms) | Per-run medians (ms) |
| --- | --- | --- |
| New work: restore + `merge.run` over the criss-cross | 8.61 | 8.32 to 8.84 |
| Floor twin: restore + `merge.run` over the single base + one `mergeBase({ all: true })` walk over the criss-cross | 8.65 | 7.79 to 9.11 |
| Defect twin: the floor + `resolveMergeBaseTree` a second time (virtual base paid twice) | 8.51 | 8.30 to 9.11 |

Machine load average (1 minute) at the start of each of the 9 runs: 6.5, 6.2, 6.2, 6.3, 6.0, 5.9,
5.6, 5.3, 5.2 (below the 8 limit; no foreign Stryker run). Ratios over the 9 runs: new / floor 1.004
(0.913 to 1.072), defect / floor 1.003 (0.925 to 1.074).

The defect twin does not separate from the new work on this fixture: one `resolveMergeBaseTree`
costs 0.18 ms (20 extra calls added 3.6 ms to a 8.6 ms sample), 2% of a sample, under the 8%
run-to-run spread. The disjoint-file bases make the inner merge nearly free, so the gate cannot sit
between the two ratios. Gate, recorded not asserted: a new-work median above 1.10 times the floor
twin's (the highest new / floor ratio observed is 1.072), in the same process, flags a regression
of at least 0.9 ms per merge, such as an extra ort merge over large bases; a virtual base paid
twice on small bases (+2%) stays below what this pair can see.

### Split proposal

One mechanism: `resolveMergeBaseTree` plus the inner settings of the content merger and the
synthetic-commit walk. Two thin consumers (`merge.ts`, `recreateTwoHead`), each a base-list change
and a label change. **No split** (R-1378).

## Rulings applied

| Former candidate | Ruling | Lands in |
|---|---|---|
| DC1 objects the inner merge writes | R-1370: inner blobs + virtual tree, no commit | Part 3, 5 |
| DC2 where inner-depth rules live | R-1371: `settleVirtualAncestor` post-pass + content-merger `depth` | Part 1, 2 |
| DC3 fold-step merge bases | R-1372: every-base walk, U8 red → synthetic virtual commit | Part 4 |
| DC4 `empty tree` label | R-1373: `empty tree` / `merged common ancestors` | Part 5 |
| DC5 `merge.<driver>.recursive` | R-1374 | Part 2 |
| DC6 committed-content drops (I12, I14, I15) | R-1375: copy git | Part 1 |
| DC7 perf gate | R-1376: bench pair | Part 8 |
| DC8 unpinned rows | R-1377: pinned above, red rows folded | Parts 1-7 |
| DC9 split | R-1378: one change | — |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC10 | Spliced trees a subtree shift writes. git's `shift_tree_object` writes the spliced side tree as a loose object (U1: `71e366e` = `{sub: <dev's root tree>, t}`, from the outer shift of `dev`; in M-older the inner shift of `D` gives the same tree); tsgit's `shiftMergeSide` shifts flat trees in memory and writes none, already today on a one-base conflicting `merge -s subtree` (git: 4 new objects, tsgit: 3, `71e366e` missing) | (a) fold: `shiftMergeSide` writes the spliced tree git writes, outer and inner; (b) inner and outer both left to `docs/known-divergences.md`; (c) write it inside the inner merge only | **(a)** | D-5: `readMergeSides` is an edited seam and the inner merge reuses it; R-1370 covers the inner blobs and virtual tree, not a shift's splice, so the write needs a ruling; (c) leaves the two depths disagreeing |

Settled without a decision: commit type `fix(merge):` without `!` (D-6; `mergeLabels` is internal,
no public signature changes); R-947, R-956, R-1356-R-1363 apply unchanged inside the inner merge.

## Test strategy

Red first, per row. Titles Given/When/Then, AAA, `sut`. No call-count spy (lesson 011). A row that
says "driver not run" uses a driver writing a marker file.

### Unit

| Suite | Rows | Extends |
|---|---|---|
| new `test/unit/domain/merge/virtual-ancestor.test.ts` | `it.each`, one row per settle-table line: each conflict type with and without a base → exact leaf list; clean outcomes pass through; rename/rename(2to1) result (U6) → one leaf at the target, no source | `entry`, `tree`, `ID_*` from `three-way-tree.test.ts` fixtures |
| `test/unit/domain/merge/merge-labels.test.ts` | `mergeLabels` with an abbreviation, `merged common ancestors`, `empty tree` | existing |
| `test/unit/application/primitives/build-content-merger.test.ts` | depth 1 and 2: marker run 9 / 11 (and 10 / 12 with a split-rename extra of 1); `variant: 'theirs'` ignored; binary, auto and attribute → base bytes clean, empty with no base; diff3 inner block | existing `memory` context helpers |
| `test/unit/application/primitives/resolve-merge-driver.test.ts` | `recursive` = `binary`, `text`, `union`, a section name, absent | existing |
| `test/unit/application/primitives/detect-merge-renames.test.ts` | `directoryRenames: 'none'` override skips I13's move, keeps I12's rename | existing |
| `test/unit/application/primitives/merge-base.test.ts` | `mergeBasesFrom`: real `one` equals `mergeBasesOf([one, next])`; virtual `one` over `s4` and `s12` with equal dates gives git's order (U8 table), without and with a commit-graph (virtual pops last / first); the set equals the hypothetical-merge set | existing graph fixtures |
| new `test/unit/application/primitives/virtual-merge-base.test.ts` | 0, 1, 2, 3 bases (label, tree); fold order F1, F2; nested N1 (depth-2 markers); no inner base E1; S4 (tree equal to an existing one, nothing new); strategy passed inside: `no-renames` (U3), `renormalize` (U2), `subtreeShift` against branch 1 (U1), `directoryRenames` forced `none` with config `true` (U4) | `memory` repository builders |
| `test/unit/application/commands/merge.test.ts` | T1, T2 (`In-index merge` no longer committed); G1-G4 | existing |

Property lens 2 (aggregator with invariant), `numRuns` 100, on `settleVirtualAncestor`: no two
leaves share a path; every non-conflict outcome's entry is kept as is.

### Interop

New `test/integration/merge-virtual-base-interop.test.ts` (helpers from `interop-helpers.ts`:
`makePeerPair`, `runGit`, `runGitEnv`, `lsStage`; committer dates set per commit, as `s1`). Each row
compares result kind / rc, index stages, work files, `AUTO_MERGE` tree and reflog note with git.

| Rows | Cells |
|---|---|
| H1-H8 | 2 orders × 2 directions × text/binary |
| O1-O3 | each 2 orders × 2 directions × text/binary (24 cells) |
| T1-T3 | `-s resolve`, M-older |
| F1-F3, N1, N2, E1, E2, E3 | fold order, nested, missing base, labels under diff3 |
| L1-L3 | diff3, zdiff3, driver `%L %S %X %Y` |
| I1-I22 | inner settle; I16-I22 with `configureDriverBoth`-style helpers from `merge-driver-interop.test.ts` |
| X1, X2 | `-X theirs`, `-X ours` |
| S1-S3 | `AUTO_MERGE`, `MERGE_MSG`; S3 counts new loose objects of type commit (none) |
| U1 | `s10` `-s subtree`, both orders |
| U2, U2' | `-X renormalize`, `merge.renormalize=true`, none |
| U3, U3', U3'' | `-X no-renames`, `merge.renames=false`, `find-renames=95%` / `50%` / default |
| U4 | I13 with `merge.directoryRenames=true` |
| U6 | `rr21`, `rr21e` |
| U7 | H1, H3 after `git commit-graph write --reachable` |
| U8 | `s4` and `s12` (112, 121, 211, 221), equal dates, without and with a commit-graph |
| G1 | fast-forward over a history with a criss-cross behind it |
| G2 | already up to date (`theirs` an ancestor) on the same history |
| G3 | unrelated histories refused; G4 allowed (`--allow-unrelated-histories`), stage 1 absent |

`test/integration/rebase-merges-interop.test.ts`: row R (fixture `s6`), its conflict twin (H1's
fixture behind a recreated merge: stop, stages, `MERGE_MSG`, `rebase-merge/` files), and U5
(`s11`, diff3: stop, stage 1 with `||||||||| empty tree`, `refs/rewritten/side` label).

### Parts

| Part | Content | Files |
|---|---|---|
| 1 | `settleVirtualAncestor` + unit + property rows, 2to1 row (U6) | new `domain/merge/virtual-ancestor.ts` |
| 2 | content-merger `depth` (markers, variant, binary base) and the `recursive` driver | `primitives/build-content-merger.ts`, `primitives/resolve-merge-driver.ts` |
| 3 | `directoryRenames: 'none'` override; tree writer moved to a primitive | `primitives/detect-merge-renames.ts`, `domain/merge/strategy-options.ts`, new `primitives/write-merged-tree.ts`, `commands/merge.ts` |
| 4 | `mergeBasesFrom` with the synthetic virtual commit (U8, U7) | `primitives/merge-base.ts` |
| 5 | `resolveMergeBaseTree` (strategy kept inside: U1-U4) and the label change | new `primitives/virtual-merge-base.ts`, `domain/merge/merge-labels.ts`, `commands/internal/octopus-merge.ts` (+ `primitives/shift-merge-side.ts` if DC10 = a) |
| 6 | `merge` / `pull` consumer: H, O, T, F, N, E, L, I, X, S, G, U1-U4, U6-U8 rows | `commands/merge.ts`, `reports/api.json` if the label export lands in it |
| 7 | `rebase -r` consumer: R rows, U5 | `commands/internal/rebase-merges-steps.ts` |
| 8 | bench pair (R-1376) | `test/bench/merge.bench.ts` |

## Out of scope

- Abbreviation length: git extends a base label past 7 characters when ambiguous; tsgit's
  `abbreviateOid` is fixed at 7 everywhere. Pre-existing, unrelated to the base count.
- cherry-pick, revert, rebase pick, stash: one explicit base by design (consumer table).
- `merge-recursive`'s older behaviour: `-s recursive` is ort in git 2.56.
