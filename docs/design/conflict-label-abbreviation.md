# Design — conflict label abbreviation

> Brief: the abbreviated ids tsgit writes into conflicted files, `AUTO_MERGE`, stash commits, the rebase todo help and `rebase-merge/patch` are fixed at 7 characters; git sizes them from `core.abbrev`, or from the packed object count when it is unset (backlog 32.113).
> Status: revised against R-1489–R-1492; one new candidate open (shapes of the patch file)

## Context

```
git cherry-pick x      core.abbrev = 12
  git    >>>>>>> a64bc15ca57f (x)     AUTO_MERGE 958352df…
  tsgit  >>>>>>> a64bc15 (x)          AUTO_MERGE d4d706e0…
```

Four places cut an id to 7 characters and the text reaches the disk:

| Locus | Reaches |
|---|---|
| `abbreviateOid`, `src/domain/merge/merge-labels.ts:19` — used by `replayLabels`, `revertLabels`, `mergeLabels`, and by `resolveAt`, `src/application/primitives/virtual-merge-base.ts:117` | conflict markers, a merge driver's `%S` `%X` `%Y`, `AUTO_MERGE` |
| `stashCommitWriter`, `src/application/commands/stash.ts:953` | the messages, so the ids, of the stash commits, and the `refs/stash` reflog |
| `shortOid`, `src/application/commands/rebase.ts:300` | the `# Rebase a..b onto c` line of `rebase-merge/git-rebase-todo.backup` |
| `shortOid`, `src/domain/diff/patch-serializer.ts:126` — through `renderPatch`, from `renderCommitPatch`, `src/application/commands/rebase.ts:534` | the `index` lines of `rebase-merge/patch` |

Correction to the backlog entry: the "stash base label" is the fixed text `Stash base` and holds no
id. The stash gap is in the stash commits, not in the markers of `stash apply`.

`abbreviateObjectId` (`src/application/primitives/abbreviate-object-id.ts`) already computes git's
length. `sequencer/todo`, `SQUASH_MSG`, the `--rebase-merges` labels and the archive placeholders use it.

Rulings that bind: R-1489 (every id written to disk has git's length), R-1490 (the eager gate refuses),
R-1491 (a fresh run abbreviates its todo first) and R-1492 (the patch file matches git) settle this change.
R-169 (fixed 7) and R-244 stay for display, so the public `renderPatch` keeps 7. R-249 keeps display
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
6. `rebase-merge/patch` has git's `index` lengths and lists top-level files only, at every stop that writes it.
7. No public option is added, and `computePatchId` returns what it returns today.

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

The label fix alone would leave state git does not leave. The gate is needed (R-1490).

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

### `rebase-merge/patch`

Same environment. Each row is a commit that also conflicts in the top-level file `c`; the whole file is
compared byte for byte. "proto" is this design's part 5.

**Which changes git lists**

| Shape in the stopped commit | git | main | proto |
|---|---|---|---|
| top-level modify, add, delete, symlink change, file ↔ symlink, mode + content | one block (type change: delete + add) | same | same |
| gitlink: bump, add, delete, file ↔ gitlink | one block, `Subproject commit <40>` | same | same |
| rename, copy; also with `diff.renames` = `true`, `false`, `copies` | **no detection**: delete + add | same | same |
| binary modify, add, delete | short ids, `Binary files … differ` | same | same |
| no newline at the end, CRLF | same as `git diff` | same | same |
| root commit; merge commit under `rebase -r` | 0 bytes | same | same |
| `d/y` modified | nothing | lists `d/y` | same |
| file → directory | the delete only | delete, and add of `f/x` | same |
| directory → file | the add only | add, and delete of `f/x` | same |
| rename into a directory | the delete only | delete + add | same |

`diff.noprefix`, `diff.mnemonicPrefix`, `diff.context`, `diff.interHunkContext`, `diff.orderFile`,
`diff.submodule`, `diff.ignoreSubmodules`, `diff.algorithm`, a driver's `command` and its `textconv` change
nothing in git's file. main ignores them too.

**`index` lengths**

| Setting | modify | add | delete | main | proto |
|---|---|---|---|---|---|
| unset, `auto`, 16383 packed | `d00491f..00750ed` | `0000000..8ba3a16` | `7898192..0000000` | same | same |
| 16384 packed | 8 and 8 | 8 zeros | 8 zeros | differs | same |
| 12 | 12 and 12 | 12 zeros | 12 zeros | differs | same |
| `no`, 40 | 40 and 40 | 40 zeros | 40 zeros | differs | same |
| 4 | `d004..0075` | `0000..8ba3` | `7898..0000` | differs | same |
| 4, a loose or a packed blob shares the new id | `d004..00750` | | | differs | same |
| 4, a blob shares the old id | `d0049..0075` | | | differs | same |
| 4, a blob `0000405…` exists | | `00000..8ba3` | `7898..00000` | differs | same |
| 4, the stopped merge itself wrote the rival blob | `d004..00750` | | | differs | same |

So each id has its own length, the zero id is abbreviated like any other, and the lookup happens at the
stop, after the merge wrote its blobs.

One edge stays apart. git keeps the listing of a loose fan-out directory for the whole process. When a todo
commit shares its first byte with a patch blob, and the stopped merge writes the rival, git says `0075` and
a lookup at the stop says `00750` (pinned). It needs both coincidences. R-1491 refused the listing cache
that would close it.

**Which stops write it**

| Stop | git | Render site today |
|---|---|---|
| conflict, plain rebase and `rebase -r` | patch | `persistStop`, `rebase.ts:643` |
| a merge in `rebase -r`; a root commit | 0 bytes | `persistStop` |
| interactive conflict, `edit`, empty pick, squash or fixup conflict, hook refusal | patch | `replayInstruction`, `rebase.ts:2422` |
| `break`, a failing `exec`, a line refused by an occupant | no file, and the previous one is gone | none (tsgit has no `break` or `exec`) |

`replayInstruction` renders before every line, clean ones included. 100 clean interactive picks of five
27 kB files: 977–1001 ms on main, 884–932 ms rendering at the stop only (3 runs each). All six callers of
`persistInteractiveStop` pass the stopped line's fields, so rendering moves there.

**Shapes where main differs beyond these two gaps** — found by the same matrix, default configuration
unless a key is named. `git diff` prints the same as the patch file for the first five.

| # | Shape | git | main |
|---|---|---|---|
| 1 | a function line above the hunk | `@@ -7,6 +7,6 @@ int main(void)` | `@@ -7,6 +7,6 @@` |
| 2 | empty file added or deleted | stops after `index` | also `--- /dev/null`, `+++ b/n` |
| 3 | mode change only | no `index` line | `index 7898192..7898192` |
| 4 | empty file becomes binary | `Binary files a/f and b/f differ` | `Binary files /dev/null and b/f differ` |
| 5 | path with a space; with a tab, quote, newline or byte ≥ 0x80 | a tab after the `---` and `+++` names; `"a/\303\251"`, `core.quotePath` honoured | bare; a newline throws `INVALID_DIFF_INPUT` |
| 6 | Latin-1 content | the byte `e9` | U+FFFD, the byte is lost |
| 7 | `-diff`, `binary`, `diff` attributes, `diff.<d>.binary` | honoured, `info/attributes` too | ignored |
| 8 | `diff=python` and other built-in drivers, `diff.<d>.xfuncname` | their heading (`def f(self):`) | none |
| 9 | `diff.suppressBlankEmpty = true` | empty line | one space |
| 10 | a file above `core.bigFileThreshold` | `Binary files …` | text |
| 11 | `submodule.<n>.ignore = all`, in `.gitmodules` or the config | gitlink not listed | listed |

These go to the user (candidate 1 below).

### Changes

**Part 1 — the eager gate** (R-1490)

- `config-read.ts`: `findFirstInvalidAbbrev(ctx): Promise<DiffKeyRefusal | undefined>`, beside
  `findFirstInvalidRenameLimit` (`:3072`): the first bad entry in file order, `numeric` or `valueless`,
  judged by `classifyAbbrev`. `assertValidAbbrevConfig` keeps its contract, because
  `repo.primitives.abbreviateObjectId` can run with no gate before it, and is rebuilt on the finder.
- `repo-state.ts`, `selectEagerCandidate`: one more candidate. The codes are the existing
  `CONFIG_BAD_NUMERIC_VALUE` and `CONFIG_MISSING_VALUE`.
- `config.worktree` is not gated: `readConfig` does not read `core.abbrev` there (ledger 32.62).

**Part 2 — domain labels** (R-1489)

```ts
replayLabels(abbrev: string, subject: string): MergeLabels
revertLabels(abbrev: string, subject: string): MergeLabels
```

- `abbreviateOid` and `ABBREV_LENGTH` go.
- `mergeLabels` goes: no `src` caller, and it would equal `mergeLabelsWithBase`.
- `src/domain/merge/index.ts` drops both names. `ReplayCommand.labels` (`replay-sequence.ts:101`) takes
  `string`.

**Part 3 — callers** (R-1489)

| Site | Change |
|---|---|
| `virtual-merge-base.ts:117` | `label: await abbreviateObjectId(ctx, only)`; covers merge, pull, `rebase -r` and inner merges |
| `replay-sequence.ts:261` `replayMerge` | the source's abbreviation goes into `command.labels` |
| `rebase.ts:450` `mergeUnderLock` | the same, into `replayLabels`; called at `:478`, `:2002`, `:2278` |
| `rebase.ts:1260` `backupHeaderOf` | becomes `async (ctx, …)`; two callers, `:1217` and `:2798`; `shortOid` goes |
| `stash.ts:211` `resolveBase` | `BaseState` gains `abbrev`; `stashCommitWriter` reads it |

**Part 4 — ids taken at the start** (R-1491)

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

**Part 5 — the patch file** (R-1492)

Domain, `src/domain/diff/patch-serializer.ts`:

```ts
/** Internal: not re-exported from `domain/diff/index.ts`. */
export function renderPatchAbbreviated(
  files: ReadonlyArray<PatchFile>,
  abbreviate: (id: string) => string,
): string;

interface RenderStyle extends PatchPathPrefix { readonly abbreviate: (id: string) => string }
```

- The block renderers already take `prefix: PatchPathPrefix`. That parameter becomes `style: RenderStyle`;
  only `modePreamble` and `twoPathIndexLine` gain one. `renderPatchWithBound` gets a last parameter,
  `abbreviate = shortOid`, so `renderPatch` keeps its signature and its bytes, and patch-id its output.
- `ZERO_OID_ABBREV` becomes `abbreviate('0'.repeat(peerId.length))`: 7 zeros by default, git's length here.
- `domain/diff/index.ts` must not name the new entry: `public-types.ts:32` re-exports the whole barrel.
  `rebase.ts` imports it from the file, as `materialise-patch-files.ts:3` does for `change-path.js`.
- Why a function: ids on `PatchFile` would widen a public type, an option breaks R-249, and rewriting the
  `index` lines of rendered text would parse what we just printed.

Application, `renderCommitPatch` (`rebase.ts:534`):

```ts
const diff = await diffTrees(ctx, parentTree, cData.tree);          // no `recursive`
const changes = diff.changes.filter((change) => !namesDirectory(change));
const files = await materialisePatchFiles(ctx, changes);
const abbreviations = await abbreviateAll(ctx, idsOf(changes));     // both sides and the zero id
return renderPatchAbbreviated(files, (id) => abbreviations.get(id) ?? id);
```

- A non-recursive `diffTrees` answers a changed sub-tree as an `add`, `delete` or `modify` whose mode is a
  directory. `namesDirectory` tests both modes with `isDirectory` (`src/domain/objects/file-mode.ts:38`).
  It runs before `materialisePatchFiles`, so no tree id reaches `readBlob`. A directory sorts as `name/`,
  so a tree and a file never pair: a change is a directory on every side it has, or on none, and
  file ↔ directory gives the pinned single block.
- The comment at `:538` says git recurses. It becomes: git lists the top-level files only, and skips a
  changed directory.
- The lookup is live and never uses part 4's map: that map holds commits taken before the merge.
- `StopFields` and `stoppedLineFields` (`:2525`) carry `cData` in place of `patch`; `ReplayedLine.patch`
  goes; `persistInteractiveStop` (`:2152`) renders. The `edit` stop then renders after its commit; the
  result is the same, since the patch is the original commit against its own parent.

### Public API and commit type

`abbreviateOid`, `replayLabels`, `revertLabels` and `mergeLabels` appear in `reports/api.json` because
typedoc reads `src/domain/index.ts`. No `package.json` export reaches the domain barrel (`.`,
`./primitives`, `./commands`, `./operators`, `./transport`, adapters), so removing them breaks no
compiled caller. No published signature changes, `renderPatch` included. `reports/api.json` must be regenerated.

The labels alone would be a plain `fix` (D-6). The eager gate makes returning methods throw on an invalid
`core.abbrev`, so the change is breaking (D-3): `fix(merge)!:`.

## Decisions

| Choice | Settled by |
|---|---|
| Every id written to disk has git's length; display stays with the caller | R-1489 |
| An invalid `core.abbrev` refuses in the eager gate, in every gated command; breaking | R-1490 |
| A fresh run abbreviates its whole todo first; `--continue` and `--skip` look up live | R-1491 |
| `rebase-merge/patch`: `index` lengths and top-level files only; the ledger entry goes | R-1492 |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | How far "the patch file matches git" reaches: shapes 1–11 above | **A.** Fold 1–7, record 8–11 in the ledger. **B.** Fold all eleven. **C.** Fold none, record 1–11 | A | R-1492 names two gaps, and the matrix its rows need exposes these (D-11). Shape 1 hits most stops in source code, so C leaves the file different from git in ordinary use. 1–7 were prototyped: about 60 lines, every row the same as git. 8–11 need a rare key or attribute, and 8 needs git's table of driver patterns |

What A adds, as a part 6 of its own:

- Shapes 1–5 are fixed in the shared renderer, so the public `renderPatch` moves to what `git diff` prints.
  1 reuses `findFuncLine` (`src/domain/range-diff/funcname.ts`), moved under `domain/diff`.
- 5 needs `core.quotePath` from the config and names decoded with `decodeEscapingInvalid`. The path guard
  goes, since a quoted name cannot forge a line; the prefix guard stays. Names that are
  not UTF-8 were not prototyped: macOS cannot hold them, so that row runs on Linux.
- 6 decodes with `decodeEscapingInvalid`, and `writeRebaseStop` writes `patch` through `encodeEscaped`, as
  it does `MERGE_MSG`. The public `renderPatch` string then holds lone surrogates where it held U+FFFD.
- 7 calls `materialisePatchFiles` with `{ applyTextconv: true, runTextconv: false }` and takes the numstat
  override, which already answers for the raw bytes.
- `computePatchId` hashes this text, so under A its value changes for shapes 2, 5 and 6. The value is never
  stored or returned (R-231). For 2 and 5, the commits that compare equal stay the same, and a path with a
  newline stops throwing. If its output must stay put, 2, 5 and 6 go behind the internal entry.
- 6 has the same cause as a lost commit in `rebase`, pinned below. A closes it with one more line:
  `computePatchId` hashes `encodeEscaped(…)` in place of `TextEncoder` (prototyped: tsgit then stops on the
  conflict, as git does).

```
base f=x    main f=\xe9 (é, Latin-1)    side f=\xe8 (è, Latin-1)    rebase main, on side
git    rc 1, conflict in f
tsgit  { kind: 'rebased', commits: [] }: both render as U+FFFD, the patch ids are equal, side's commit is dropped
```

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
| `test/integration/rebase-interop.test.ts` (patch bytes) | plain conflict, interactive conflict, `edit`, squash and fixup conflict, empty pick × 12, `no`, 16384 packed, 4 with a rival of the new id, the old id, the zero id, and one written by the stopped merge; one commit holds a modify, add, delete and mode + content |
| `test/integration/rebase-interop.test.ts` (patch shapes) | nested change beside a top-level one; nested only (0 bytes); file ↔ directory; rename into a directory; rename with `diff.renames = true`; binary; gitlink; no final newline; root commit. If candidate 1 is A: shapes 1–7, the newline path included |
| `test/integration/rebase-merges-interop.test.ts` (patch) | a pick that conflicts, under 12; a merge that conflicts (0 bytes) |

Fixture: one seed per file, copied per row; a `fast-import` helper in `interop-helpers.ts` adds N tiny
blobs (`index-pack-interop.test.ts:115` shows how to feed it). The colliding blob is found by hashing
counters (about 65,000 tries); store the found content as a constant.

Unit tests:

| Suite | Change |
|---|---|
| `test/unit/domain/diff/patch-serializer.test.ts` | `renderPatchAbbreviated`: one row per block kind (modify, mode + content, add, delete, binary add and delete, type change, rename, broken modify) with a function that gives each id its own length, the zero id included; the `renderPatch` rows stay as they are |
| `test/unit/application/commands/rebase.test.ts:407` | the test that pins the false recursion flips: the nested add is absent; add nested only ⇒ empty, and a clean interactive pick that reads no blob for a patch |
| `test/unit/application/primitives/patch-id.test.ts` | unchanged, and green |
| `test/unit/domain/merge/merge-labels.test.ts` | drop the `abbreviateOid` and `mergeLabels` blocks; the builders take text and return it verbatim, with a text that is not 7 long |
| `test/unit/application/primitives/virtual-merge-base.test.ts:132` | the label under `core.abbrev = 12` and with a rival object |
| `test/unit/application/primitives/abbreviate-object-id.test.ts` | `abbreviateAll` |
| `test/unit/application/primitives/config-read.test.ts` | `findFirstInvalidAbbrev`: numeric, valueless, first of two, none |
| `test/unit/application/primitives/internal/repo-state.test.ts` | the gate names `core.abbrev`; line order against another bad key |
| `cherry-pick.test.ts`, `revert.test.ts`, `rebase.test.ts`, `stash.test.ts`, `rebase-empty-pick.test.ts`, `internal/replay-sequence.test.ts` | one row each under `core.abbrev = 12`; the existing 7-character expectations stand (small stores) |

`patch-serializer.properties.test.ts` gains one property: `renderPatchAbbreviated` with the 7-character
cut equals `renderPatch`. No other part adds a parser, serializer or matcher. If candidate 1 is A, the path
quoting is a serializer: its property is that `unquoteCStyle` (`src/domain/storage/alternates.ts:47`) reads
back the bytes.

Docs: `docs/use/commands/{cherry-pick,revert,rebase,merge,stash}.md` state the length rule;
`docs/use/primitives/internals.md` for `virtual-merge-base.ts`; `docs/known-divergences.md:627`, the entry "`rebase-merge/patch` lists changes below the top level", is
removed with its example; R-169 already carries its superseded note.

## Out of scope

- **`~/.gitconfig`**: git honours a global `core.abbrev`; `readConfig` reads the repository file only, for every key.
- **`post-commit` on cherry-pick and revert**: git fires it, tsgit does not. Found by the hook probe; a hook gap, not a label one.
- **`computePatchId` on main**, unless candidate 1 is A: a path with a newline makes `rebase` throw
  `INVALID_DIFF_INPUT` before it starts, where git rebases; and the Latin-1 commit loss above.
- **`config.worktree`**: `core.abbrev` there is ignored, as ledger 32.62 records for every ungated key.
