# Design — conflict label abbreviation

> Brief: the abbreviated ids tsgit writes into conflicted files, `AUTO_MERGE`, stash commits and the rebase todo help are fixed at 7 characters; git sizes them from `core.abbrev`, or from the packed object count when it is unset (backlog 32.113).
> Status: draft → self-reviewed ×3

## Context

```
git cherry-pick x      core.abbrev = 12
  git    >>>>>>> a64bc15ca57f (x)     AUTO_MERGE 958352df…
  tsgit  >>>>>>> a64bc15 (x)          AUTO_MERGE d4d706e0…
```

Three places cut an id to 7 characters and the text reaches the disk:

| Locus | Reaches |
|---|---|
| `abbreviateOid`, `src/domain/merge/merge-labels.ts:19` — used by `replayLabels`, `revertLabels`, `mergeLabels`, and by `resolveAt`, `src/application/primitives/virtual-merge-base.ts:117` | conflict markers, a merge driver's `%S` `%X` `%Y`, `AUTO_MERGE` |
| `stashCommitWriter`, `src/application/commands/stash.ts:953` | the messages, so the ids, of the stash commits, and the `refs/stash` reflog |
| `shortOid`, `src/application/commands/rebase.ts:300` | the `# Rebase a..b onto c` line of `rebase-merge/git-rebase-todo.backup` |

Correction to the backlog entry: the "stash base label" is the fixed text `Stash base` and holds no
id. The stash gap is in the stash commits, not in the markers of `stash apply`.

`abbreviateObjectId` (`src/application/primitives/abbreviate-object-id.ts`) already computes git's
length. `sequencer/todo`, `SQUASH_MSG`, the `--rebase-merges` labels and the archive placeholders use it.

Rulings that bind: R-169 (fixed 7) is what this change supersedes in part; R-249 keeps display
abbreviation with the caller; R-1373 fixes `empty tree` and `merged common ancestors`; R-1435 fixes the
octopus labels (temporary file names, no id); R-1455 and R-1461 cover `sequencer/todo`. Doctrine D-3,
D-5, D-6, D-8, D-10, D-11 and D-12 apply.

## Requirements

1. Every id in a conflict label has git's length: under `core.abbrev` set, `no`, `auto` or unset, and
   longer when another object shares the prefix.
2. The same holds for the stash commit messages and the todo backup header, so stash commit ids match git.
3. A `core.abbrev` value git refuses is refused before any write, in every command git refuses it in.
4. The domain label builders stay pure: they take the abbreviated text.
5. No new refusal on a store git can still read.

## Design

### Pinned matrix

git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, fixed dates,
`merge.conflictStyle=diff3`, throwaway directories. The "proto" column is a scratch copy of `src` with
this design applied. Each comparison covers the file bytes, index stages, state refs, `MERGE_MSG`, the
todo files, the stash reflog, HEAD, and **every object id in the store**.

Fixture: `base` (`fd3fd4f98f45…`), `main` (`74a4251b8ab9…`), `x` (`a64bc15ca57f…`), one conflicting line.

| `core.abbrev` | cherry-pick, rebase | revert | merge base | stash, todo backup | main | proto |
|---|---|---|---|---|---|---|
| unset or `auto`, small store | `a64bc15` | `74a4251` | `fd3fd4f` | `74a4251` | same | same |
| 12 | `a64bc15ca57f` | `74a4251b8ab9` | `fd3fd4f98f45` | `74a4251b8ab9` | differs | same |
| `no` | 40 characters | 40 | 40 | 40 | differs | same |
| 4 | `a64b` | `74a4` | `fd3f` | `74a4` | differs | same |
| 4, a loose or a packed blob shares the prefix | `a64bc` | `74a42` | longer too | `74a42` | differs | same |
| unset, 16383 packed objects | 7 | 7 | 7 | 7 | same | same |
| unset, 16384 packed objects | `a64bc15c` | `74a4251b` | `fd3fd4f9` | `74a4251b` | differs | same |

`AUTO_MERGE` follows the bytes: for cherry-pick `d4d706e0` (7), `6a9af23f` (8), `958352df` (12),
`759af3c7` (`no`). Stash commits: `04654c73` (7), `9c77373b` (8), `2ded6379` (12), `032559e8` (`no`).

- `stash apply`: the same bytes in every row, on main too.
- Also the same with the proto, under `core.abbrev = 12`: a pick with `-n`, a pick range, a detached
  stash, `rebase --autostash`, `merge --autostash`, an interactive `edit` stop, `rebase -r` stopping in a
  recreated merge, and a driver's `%S|%X|%Y`
  (`'parent of a64bc15ca57f (x)'|'HEAD'|'a64bc15ca57f (x)'`).
- **Criss-cross merge**: the outer base label is `merged common ancestors`, but the inner merge of the two
  bases has one base, so its nested marker `||||||||| e307d9ca2b0d` holds an id. `resolveAt` is recursive,
  so the one edit covers it.
- An octopus merge holds no id in its labels: not affected.

**Fixture cost.** 16384 blobs through `git fast-import`: 0.10 s, one 660 kB pack. fast-import keeps a
pack above its unpack limit of 100 objects, so no repack is needed.

### Invalid `core.abbrev`

| Value | git |
|---|---|
| `2`, `3`, `0`, `-1` | `error: abbrev length out of range: 2`, `fatal: bad config variable 'core.abbrev'…`, 128 |
| `abc` | `fatal: bad numeric config value 'abc' … invalid unit`, 128 |
| `99999999999` | the same, `out of range`, 128 |
| no `=` | `error: missing value for 'core.abbrev'`, 128 |
| `core.abbrev =` (empty), `off`, `1k`, `40`, `41` | full length, accepted |

git dies while loading the config: nothing is written. 70 git commands were run with `core.abbrev = 2`,
`core.checkstat = bogus` and `core.ignorecase = bogus` in turn: **the exit codes and the writes were
identical in all 70**. So `core.abbrev` belongs to the class tsgit's eager gate
(`assertEagerConfigValid`, `src/application/primitives/internal/repo-state.ts`) already models. Two bad
keys race by line: the first in the file is named.

| Command, `core.abbrev = 2` | git | main | label fix alone | label fix + eager gate |
|---|---|---|---|---|
| cherry-pick, `-n`, revert, rebase, stash push | refuses, untouched | runs | refuses, untouched | refuses, untouched |
| merge | refuses, untouched | runs | **refuses after a write** | refuses, untouched |
| stash apply, status | refuses, untouched | runs | runs | refuses, untouched |

The label fix alone would leave state git does not leave. The gate is needed (candidate 2).

### When git computes the id

A regular file at `objects/<xx>` makes git print `unable to open` when it lists that directory, which it
does only to abbreviate (the objects are packed). A `post-commit` hook gives the time axis.

```
rebase, 5 clean picks:        [list y1..y5] HOOK y1  HOOK y2 … HOOK y5
cherry-pick range:            [list y1..y5] HOOK y1  HOOK y2 … HOOK y5
cherry-pick --continue:       [list all left] HOOK y1 …
rebase --continue:            [list the stopped one] HOOK y1  [list y2] HOOK y2  [list y3] HOOK y3
rebase --skip:                [list y2] HOOK y2  [list y3] HOOK y3
interactive, a commit outside the default todo:  … HOOK y2  [list it] HOOK it
```

1. git is **eager**: a clean pick, revert, merge and stash all compute the id.
2. A fresh run abbreviates the whole todo before the first pick, and keeps the listing.

Point 2 is visible when the run itself writes an object sharing the prefix. Pinned with
`core.abbrev = 4`, the merged blob of pick 1 colliding with pick 2:

| Row | git | live lookup at each pick | ids taken at the start |
|---|---|---|---|
| rebase, pick 2 is the last commit | `b3a4` | `b3a40` | `b3a4` |
| rebase, pick 2 is a middle commit | `b3a4` | `b3a40` | `b3a4` |
| cherry-pick range (label and `sequencer/todo`) | `b3a4` | `b3a40` | `b3a4` |
| rebase, a hook packs 16384 objects between picks | 7 | 7 (the pack list is cached) | 7 |

A run writes such an object by chance once in 65,536 objects at length 4, once in 268 million at 7.

**Stash has the same trap at every run.** git abbreviates before it writes the index tree; tsgit writes
it first, in `findLocalChanges` (`stash.ts:673`). With an index tree sharing HEAD's 4 first characters git
says `WIP on main: 74a4 m` and a one-line fix says `74a42`, so the stash id differs. Computing the id in
`resolveBase`, before `findLocalChanges`, matches. git's order settles this; it is not a candidate.

### Cost: eager

Measured on the built bundle, warm, 2000 calls × 5:

| Store | µs per call |
|---|---|
| a few loose objects | 39–49 |
| 16,384 objects in 1 pack | 39–51 |
| 20,000 objects in 50 packs | 41–53 |
| 25,600 loose objects | 101–129 |

A rebase of 201 clean picks: 1224–1334 ms on main, 1250–1342 ms with one abbreviation per pick (4 runs
each). The difference is inside the noise; a pick costs about 6 ms. Lazy labels would save nothing
measurable, would thread thunks through `MergeLabels`, and would read the store after the merge has
written to it. **Eager.** No bench row: R-1461 is the precedent, and the PR states these numbers.

### Store faults

Same as git with the proto, `core.abbrev = 12`: a missing alternate, a garbage `.idx` (pick, merge,
rebase, stash), `objects/pack` being a file, a fanout directory being a file, a garbage
`multi-pack-index`, and a partial clone holding the blobs the merge reads. An alternate whose
multi-pack-index has the wrong hash version stops git and main alike, for `stash push` and `cherry-pick`.
`assertEverySourceLoadable` therefore adds no refusal; cherry-pick, revert, merge and rebase already call
it before any write. Abbreviation reads names, never object content, so no lazy fetch is triggered.

### Changes

**Part 1 — the eager gate** (candidate 2)

- `config-read.ts`: `findFirstInvalidAbbrev(ctx): Promise<DiffKeyRefusal | undefined>`, beside
  `findFirstInvalidRenameLimit` (`:3072`): the first bad entry in file order, `numeric` or `valueless`,
  judged by `classifyAbbrev`. `assertValidAbbrevConfig` keeps its contract, because
  `repo.primitives.abbreviateObjectId` can run with no gate before it, and is rebuilt on the finder.
- `repo-state.ts`, `selectEagerCandidate`: one more candidate. The codes are the existing
  `CONFIG_BAD_NUMERIC_VALUE` and `CONFIG_MISSING_VALUE`.
- `config.worktree` is not gated: `readConfig` does not read `core.abbrev` there (ledger 32.62).

**Part 2 — domain labels**

```ts
replayLabels(abbrev: string, subject: string): MergeLabels
revertLabels(abbrev: string, subject: string): MergeLabels
```

- `abbreviateOid` and `ABBREV_LENGTH` go.
- `mergeLabels` goes: no `src` caller, and it would equal `mergeLabelsWithBase`.
- `src/domain/merge/index.ts` drops both names. `ReplayCommand.labels` (`replay-sequence.ts:101`) takes
  `string`.

**Part 3 — callers**

| Site | Change |
|---|---|
| `virtual-merge-base.ts:117` | `label: await abbreviateObjectId(ctx, only)`; covers merge, pull, `rebase -r` and inner merges |
| `replay-sequence.ts:261` `replayMerge` | the source's abbreviation goes into `command.labels` |
| `rebase.ts:450` `mergeUnderLock` | the same, into `replayLabels`; called at `:478`, `:2002`, `:2278` |
| `rebase.ts:1260` `backupHeaderOf` | becomes `async (ctx, …)`; two callers, `:1217` and `:2798`; `shortOid` goes |
| `stash.ts:211` `resolveBase` | `BaseState` gains `abbrev`; `stashCommitWriter` reads it |

**Part 4 — ids taken at the start** (candidate 3, option A)

- New `abbreviateAll(ctx, ids): Promise<ReadonlyMap<ObjectId, string>>` in
  `abbreviate-object-id.ts`, internal. A lookup is `known.get(id) ?? (await abbreviateObjectId(ctx, id))`.
- rebase: a fresh start builds the map from the default todo where it builds the backup header
  (`freshStopOf`, `rebase.ts:562`) and carries it in `ReplayContext` and the interactive engine's context.
  `--continue` and `--skip` carry none, so they look up live, as git does. An interactive line outside
  the default todo is looked up live, as pinned.
- cherry-pick and revert: a fresh run builds it from the todo before the first replay;
  `openReplayResume` (`replay-sequence.ts:593`) builds it from the todo on disk. `replayMerge` and
  `writeSequencerTodo` (`internal/sequencer-state.ts:65`) read it.

`merges-script.ts:68` keeps its `?? oid.slice(0, 7)`: `rebase-merges-todo.ts` fills the map for every id
the script abbreviates, and no pinned row reached the fallback.

### Public API and commit type

`abbreviateOid`, `replayLabels`, `revertLabels` and `mergeLabels` appear in `reports/api.json` because
typedoc reads `src/domain/index.ts`. No `package.json` export reaches the domain barrel (`.`,
`./primitives`, `./commands`, `./operators`, `./transport`, adapters), so removing them breaks no
compiled caller. No published signature changes. `reports/api.json` must be regenerated.

The labels alone would be a plain `fix` (D-6). The eager gate makes returning methods throw on an invalid
`core.abbrev`, so the change is breaking (D-3): `fix(merge)!:`.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | R-169's fixed 7 for ids that reach the disk | **A.** Supersede it for on-disk text: conflict labels, driver placeholders, stash messages, todo backup header. Display stays with the caller (R-249). **B.** Supersede it for conflict labels only. **C.** Keep it and record a divergence | A | R-169 was about rendering. These bytes are hashed into `AUTO_MERGE` and the stash commits. B leaves stash ids and a state file wrong in files the change edits (D-5) |
| 2 | Where an invalid `core.abbrev` refuses | **A.** In the eager config gate, for every gated command; breaking. **B.** Only in the commands that now abbreviate; breaking. **C.** At the first abbreviation | A | git's die set equals that of keys already in the gate, 70 commands of 70. B leaves `status` and `stash apply` running where git dies. C makes `merge` refuse after a write (D-3, D-8) |
| 3 | When a run abbreviates its commits | **A.** A fresh run takes the ids of its whole todo at the start; `rebase --continue` looks up live. **B.** Live at each pick, with a ledger entry. **C.** A per-run cache of the store listing | A | Matches the three pinned rows at the cost of one map in two contexts and no added lookup in a completed run. B is wrong when the run writes a colliding object, which D-12 rejects even when rare. C alone misses the middle-commit and range rows |

## Test strategy

Interop rows, written red first. `core.abbrev` ∈ {12, `no`, 4 with a colliding blob, unset with 16384
packed objects} for each consumer (D-10):

| File | Rows |
|---|---|
| `test/integration/conflict-marker-size-and-labels-interop.test.ts` | merge (diff3 base), cherry-pick, revert, rebase, driver `%S %X %Y`: file bytes and `AUTO_MERGE`; criss-cross nested base label under 12; 16383 packed objects as the lower bound |
| `test/integration/stash-interop.test.ts` | `stash push` with untracked files: the three commit ids and the reflog; an index tree sharing HEAD's prefix under 4; `stash apply` bytes unchanged |
| `test/integration/rebase-todo-backup-interop.test.ts` | the header line per setting; an interactive stop under 12 |
| `test/integration/rebase-merges-interop.test.ts` | a recreated merge that conflicts, under 12 |
| `test/integration/cherry-pick-interop.test.ts`, `rebase-interop.test.ts` | the run's own merged blob collides with a later pick (last, middle, range) |
| new `test/integration/core-abbrev-config-interop.test.ts` | `2`, `abc`, valueless × cherry-pick, revert, rebase, merge, stash push, stash apply, status: both refuse, both repositories untouched; `core.ignorecase` and `core.abbrev` both bad, in both orders |

Fixture: one seed per file, copied per row; a `fast-import` helper in `interop-helpers.ts` adds N tiny
blobs (`index-pack-interop.test.ts:115` shows how to feed it). The colliding blob is found by hashing
counters (about 65,000 tries); store the found content as a constant.

Unit tests:

| Suite | Change |
|---|---|
| `test/unit/domain/merge/merge-labels.test.ts` | drop the `abbreviateOid` and `mergeLabels` blocks; the builders take text and return it verbatim, with a text that is not 7 long |
| `test/unit/application/primitives/virtual-merge-base.test.ts:132` | the label under `core.abbrev = 12` and with a rival object |
| `test/unit/application/primitives/abbreviate-object-id.test.ts` | `abbreviateAll` |
| `test/unit/application/primitives/config-read.test.ts` | `findFirstInvalidAbbrev`: numeric, valueless, first of two, none |
| `test/unit/application/primitives/internal/repo-state.test.ts` | the gate names `core.abbrev`; line order against another bad key |
| `cherry-pick.test.ts`, `revert.test.ts`, `rebase.test.ts`, `stash.test.ts`, `rebase-empty-pick.test.ts`, `internal/replay-sequence.test.ts` | one row each under `core.abbrev = 12`; the existing 7-character expectations stand (small stores) |

No property test: the change adds no parser, serializer or matcher, and `classifyAbbrev` is unchanged.

Docs: `docs/use/commands/{cherry-pick,revert,rebase,merge,stash}.md` state the length rule;
`docs/use/primitives/internals.md` for `virtual-merge-base.ts`; R-169 gets its superseded note.

## Out of scope

- **`.git/rebase-merge/patch`**: its `index` lines are also fixed at 7 where git follows `core.abbrev`
  (12: `index de980441c3ab..0c02cccd4ca0`; tsgit: `index de98044..0c02ccc`). The cause is
  `src/domain/diff/patch-serializer.ts`, the renderer R-244 and R-249 cover. The brief excludes it; it is
  reported as an impact. It is on-disk state, so D-11 may lead the user to fold it.
- **`~/.gitconfig`**: git honours a global `core.abbrev`; `readConfig` reads the repository file only, for every key.
- **`post-commit` on cherry-pick and revert**: git fires it, tsgit does not. Found by the hook probe; a hook gap, not a label one.
- **`config.worktree`**: `core.abbrev` there is ignored, as ledger 32.62 records for every ungated key.
