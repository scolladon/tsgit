# Design — conflict label abbreviation

> Brief: the abbreviated ids tsgit writes into conflicted files, `AUTO_MERGE`, stash commits and the rebase todo help are fixed at 7 characters; git sizes them from `core.abbrev`, or from the packed object count when it is unset (backlog 32.113).
> Status: settled by R-1489–R-1491, R-1493 and R-1497; no open candidate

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

The pins exposed one more defect: `rebase` drops a commit whose non-UTF-8 edit differs from upstream's
(`patch-id.ts`). A fourth place, the `index` lines of `rebase-merge/patch`, ships on its own
([rebase-patch-file](rebase-patch-file.md)).

`abbreviateObjectId` (`src/application/primitives/abbreviate-object-id.ts`) already computes git's
length. The "stash base label" of the backlog entry is the fixed text `Stash base`; it holds no id.

Rulings that bind: R-1489 (every id written to disk has git's length), R-1490 (eager gate), R-1491 (a fresh
run abbreviates its todo first), R-1493 (patch ids over exact bytes, its own commit), R-1497 (the patch file
ships on its own). R-169 stays for display. R-249 forbids a public option. R-231: a patch id is an
equivalence key, never stored. Doctrine D-3, D-5, D-6, D-8, D-10, D-12 apply.

## Requirements

1. Every id in a conflict label, a stash message and the todo backup header has git's length.
2. A `core.abbrev` value git refuses is refused before any write, in every command git refuses it in.
3. `rebase` drops no commit git replays, in the plain, interactive and `-r` forms.
4. The domain stays pure, no public option is added, and no store git can read is refused.

## Design

### Labels and messages

git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, fixed dates, throwaway
directories. "proto" is a scratch copy of `src` with this design applied. Each comparison covers the file
bytes, index stages, state refs, todo files, reflogs, HEAD and **every object id in the store**.

| `core.abbrev` | cherry-pick, rebase | revert | merge base | stash, todo backup | main | proto |
|---|---|---|---|---|---|---|
| unset or `auto`; unset with 16383 packed objects | `a64bc15` | `74a4251` | `fd3fd4f` | `74a4251` | same | same |
| 12 | `a64bc15ca57f` | `74a4251b8ab9` | `fd3fd4f98f45` | `74a4251b8ab9` | differs | same |
| `no` | 40 characters | 40 | 40 | 40 | differs | same |
| 4 | `a64b` | `74a4` | `fd3f` | `74a4` | differs | same |
| 4, a loose or a packed blob shares the prefix | `a64bc` | `74a42` | longer too | `74a42` | differs | same |
| unset, 16384 packed objects | `a64bc15c` | `74a4251b` | `fd3fd4f9` | `74a4251b` | differs | same |

- `AUTO_MERGE` (cherry-pick): `d4d706e0` (7), `6a9af23f` (8), `958352df` (12), `759af3c7` (`no`). Stash commit:
  `04654c73`, `9c77373b`, `2ded6379`, `032559e8`.
- Same with the proto under 12: `-n`, a range, a detached stash, both `--autostash`, `edit`, a merge recreated by
  `-r`, a driver's `%S|%X|%Y`, and the nested base marker of a criss-cross merge (`resolveAt` is recursive).
- Not affected: `stash apply`, and octopus merges, whose labels hold no id.
- 16384 blobs through `git fast-import` cost 0.10 s and need no repack.

**Invalid `core.abbrev`.** `2`, `3`, `0`, `-1`, `abc`, `99999999999` and a valueless key exit 128 while git loads the
config, before any write. Empty, `off`, `1k`, `40` and `41` mean full length. 70 commands gave the same exit
codes and writes as with a bad `core.checkstat`, so the key belongs to the class of `assertEagerConfigValid`
(`src/application/primitives/internal/repo-state.ts`). The first bad key in the file is named. With the label
fix alone, `merge` would refuse **after** a write.

**When git computes the id** (seen through its listing of `objects/<xx>`, with a `post-commit` hook as clock):

```
rebase, cherry-pick range:    [list all] HOOK y1 HOOK y2 …
cherry-pick --continue:       [list all left] HOOK y1 …
rebase --continue, --skip:    [list y1] HOOK y1  [list y2] HOOK y2 …
interactive, a commit outside the default todo:  … HOOK y2  [list it] HOOK it
```

git is eager, and a fresh run lists its whole todo before the first pick. With `core.abbrev = 4` and the blob of
pick 1 colliding with pick 2, git says `b3a4` where a lookup at each pick says `b3a40` (rebase, cherry-pick,
`sequencer/todo`). Stash has the same trap: git abbreviates before it writes the index tree, tsgit writes
first, in `findLocalChanges` (`stash.ts:673`): `74a4` against `74a42`.

**Cost.** 39–53 µs per id, 101–129 µs with 25,600 loose objects. 201 clean picks: 1224–1334 ms on main,
1250–1342 ms with one id per pick. So eager, with no bench pair (R-1461).

**Store faults.** Same as git with the proto: a missing alternate, a garbage `.idx` or `multi-pack-index`, a
file in place of `objects/pack` or a fan-out directory, a partial clone. No new refusal, no lazy fetch.

### Patch ids

`computePatchId` has one consumer, `walkRebaseRange` in `src/application/commands/internal/rebase-replay.ts`,
which feeds the plain run, the interactive default todo and `-r`. Pinned in all three forms:

```
base f=x    main f=\xe9 (é, Latin-1)    side f=\xe8 (è, Latin-1)    rebase main, on side
git, all forms      rc 1, f unmerged; the backup todo lists side's commit
main, plain and -r  { kind: 'rebased', commits: [] }: the commit is lost
main, interactive   the explicit todo replays it, but the backup todo lists 0 commits
```

| Row (upstream against side) | git | main | proto |
|---|---|---|---|
| two different Latin-1 edits | conflict | side dropped | same |
| the same Latin-1 edit | dropped | same | same |
| a path with a newline, other or same edit | replayed; dropped | throws `INVALID_DIFF_INPUT` | same |
| the same edit, one side without the final newline | dropped | conflict | same |
| the same edit, plus `chmod +x` on side | replayed | same | same |
| a path with a newline, other edit that conflicts | stops, normal conflict state | throws `INVALID_DIFF_INPUT` | not run: pin it first |

The rows R-1493 does not name are in the function it changes: D-5 folds them. Three more, which need the diff
driver verdicts and the hidden gitlinks, are in [rebase-patch-file](rebase-patch-file.md).

### Changes

Every part is green alone. Sizes are changed lines, tests included.

| # | Part | Commit | Size |
|---|---|---|---|
| 1 | Eager gate: `core.abbrev` (R-1490) | `fix(config)!:` | 150 |
| 2 | Labels take text; merge, pick, revert and rebase callers (R-1489) | `fix(merge):` | 220 |
| 3 | Stash messages, todo backup header (R-1489) | `fix(stash):` | 150 |
| 4 | Ids taken at the start (R-1491) | `fix(rebase):` | 170 |
| 5 | Patch id over exact bytes (R-1493) | `fix(rebase):` | 190 |

Total: about 880 lines.

**Part 1.** `config-read.ts`: `findFirstInvalidAbbrev(ctx): Promise<DiffKeyRefusal | undefined>`, beside
`findFirstInvalidRenameLimit` (`:3072`), judged by `classifyAbbrev`; `assertValidAbbrevConfig` (`:1647`) is
rebuilt on it and stays, because `repo.primitives.abbreviateObjectId` runs with no gate. `repo-state.ts`,
`selectEagerCandidate`: one more candidate. Codes: `CONFIG_BAD_NUMERIC_VALUE`, `CONFIG_MISSING_VALUE`.
`config.worktree` stays ungated (ledger 32.62).

**Part 2.** `replayLabels(abbrev: string, subject: string)`, `revertLabels` alike. `abbreviateOid`,
`ABBREV_LENGTH` and `mergeLabels` (no `src` caller) go, with their names in `src/domain/merge/index.ts`.
Callers: `virtual-merge-base.ts:117` (`await abbreviateObjectId(ctx, only)`); `replay-sequence.ts:101` and
`:261`; `rebase.ts:450` `mergeUnderLock`, called at `:478`, `:2002`, `:2278`.

**Part 3.** `rebase.ts:1260` `backupHeaderOf` becomes async (callers `:1217`, `:2798`) and `shortOid` goes.
`stash.ts:211` `resolveBase`: `BaseState` gains `abbrev`, computed before `findLocalChanges` writes a tree.

**Part 4.** `abbreviateAll(ctx, ids): Promise<ReadonlyMap<ObjectId, string>>` in `abbreviate-object-id.ts`,
internal; a lookup is `known.get(id) ?? (await abbreviateObjectId(ctx, id))`. A fresh rebase builds the map
in `freshStopOf` (`rebase.ts:562`) and carries it in `ReplayContext` and the interactive context.
`--continue` and `--skip` carry none. Cherry-pick and revert build it before the first replay and in
`openReplayResume` (`replay-sequence.ts:593`); `replayMerge` and `writeSequencerTodo`
(`internal/sequencer-state.ts:65`) read it.

**Part 5.**

- `patch-id.ts`: `canonicalise` also drops the lines starting with `\ `; the text is hashed with
  `encodeEscaped` (`src/domain/objects/encoding.ts`) in place of `TextEncoder`.
- `patch-serializer.ts`, `stripTrailingLf`: `decodeEscapingInvalid`. `writeRebaseStop`
  (`internal/rebase-state.ts:261`) writes `patch` with `encodeEscaped`, as it does `MERGE_MSG`.
- New `src/domain/path/quote-path.ts`: `quoteCStyle(name, { highBytes })`, the inverse of `unquoteCStyle`
  (`src/domain/storage/alternates.ts:47`). `computePatchId` quotes the names before it renders, so the guard
  never fires and a name cannot forge an `index` line. The patch-file change uses the same function in the serializer.
- `renderCommitPatch` (`rebase.ts:534`) quotes the names the same way. Without it, a commit whose path holds a
  newline passes the patch id and then throws at a conflict stop, after the merge wrote. The exact form of the
  quoted header lines ships with [rebase-patch-file](rebase-patch-file.md).

### Public surface

- `renderPatch`: a lone surrogate stands where U+FFFD stood for a byte that is not UTF-8; `TextEncoder` still
  gives U+FFFD. No signature or option changes.
- Breaking (D-3): part 1, because returning commands start to throw on a bad `core.abbrev`.
- `abbreviateOid`, `mergeLabels` and the label signatures reach no `package.json` export. `reports/api.json` is
  regenerated.

## Decisions

| Choice | Settled by |
|---|---|
| Every id written to disk has git's length; display stays with the caller | R-1489 |
| An invalid `core.abbrev` refuses in the eager gate; breaking | R-1490 |
| A fresh run abbreviates its whole todo first; `--continue` and `--skip` look up live | R-1491 |
| Patch ids over exact bytes, own commit; the neighbour rows go with it | R-1493, D-5 |
| The patch file ships on its own, after this change | R-1497 |

## Test strategy

Interop rows, written red first. `core.abbrev` ∈ {12, `no`, 4 with a colliding blob, unset with 16384
packed objects} for each consumer (D-10):

| File (`test/integration/`) | Rows |
|---|---|
| `conflict-marker-size-and-labels-interop.test.ts` | merge (diff3 base), cherry-pick, revert, rebase, driver `%S %X %Y`: bytes and `AUTO_MERGE`; criss-cross nested label; 16383 objects as the lower bound |
| `stash-interop.test.ts` | the three commit ids and the reflog; an index tree sharing HEAD's prefix under 4; `stash apply` unchanged |
| `rebase-todo-backup-interop.test.ts`, `rebase-merges-interop.test.ts` | the header per setting; a recreated merge that conflicts |
| `cherry-pick-interop.test.ts`, `rebase-interop.test.ts` | the run's own blob collides with a later pick (last, middle, range) |
| new `core-abbrev-config-interop.test.ts` | `core.abbrev` = `2`, `abc`, valueless: both refuse, nothing written; two bad keys in both orders |
| new `rebase-patch-id-interop.test.ts` | every row of the patch-id table × plain, interactive default todo, `-r` |

Fixtures: one seed per file, copied per row; a `fast-import` helper in `interop-helpers.ts` adds N tiny blobs.

| Unit suite | Change |
|---|---|
| `application/primitives/patch-id.test.ts` | one row per patch-id row |
| `merge-labels`, `virtual-merge-base:132`, `abbreviate-object-id`, `config-read`, `repo-state`, `cherry-pick`, `revert`, `stash`, `replay-sequence` | the new signatures, finders and one row under `core.abbrev = 12` |

Property: `unquoteCStyle` reads back `quoteCStyle`.

Docs: `docs/use/commands/{cherry-pick,revert,rebase,merge,stash}.md`, `docs/use/primitives/internals.md`.

## Out of scope

- **`rebase-merge/patch`**: [rebase-patch-file](rebase-patch-file.md).
- **`~/.gitconfig`**: `readConfig` reads the repository file only, for every key. **`config.worktree`**: ledger 32.62.
- **`post-commit` on cherry-pick and revert**: git fires it, tsgit does not; a hook gap.
