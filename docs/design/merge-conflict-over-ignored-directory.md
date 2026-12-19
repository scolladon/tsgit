<!-- cspell:ignore lstat unlinks EACCES ENOSPC unpinned autocrlf smudge -->
# Design — merge-conflict-over-ignored-directory

> Brief: backlog 32.112 (row 4a4b). A conflict stop that writes a file where a directory holds
> only ignored files throws `DIRECTORY_NOT_EMPTY` from inside the write wave. git removes the
> ignored files and stops on the conflict.
> Status: revised against R-1403 to R-1407 and D-10; full matrix pinned for 11 consumers;
> self-reviewed ×3

## Context

```
base       ours (HEAD)     theirs         work tree before    git 2.56.1                 tsgit at cfb53d39
q/f = F    w = F'(line 1)  q = F'(line 8) q/secret (ignored)  rc=1, rename/rename         throws DIRECTORY_NOT_EMPTY
                                                              q = merged, stage 3        q/secret kept, index untouched,
                                                              w = merged, stage 2        no MERGE_HEAD, no AUTO_MERGE
                                                              q/f stage 1
                                                              q/secret removed
```

Every consumer the twin harness lists ends in one writer. That writer has two arms that treat a
directory occupant differently:

```
merge, pull, merge over a virtual base ─> writeConflictingWorkingTree ─┐  (commands/internal/merge-worktree-write.ts)
cherry-pick, revert ─┐                                                 │
stash apply, pop ────┴─> applyMergeToWorktree                          │
                          └> writeConflictWorktree ────────────────────┤  (primitives/apply-merge-to-worktree.ts)
rebase, rebase -r, pull --rebase: a checkout, then the same picks       │
                                                                       v
                    createMergeResultWriter -> createWorkingTreeWriter   (internal/write-converted-entry.ts)
                           │                                │
               writeBlob, regular, streamed     writeBytes / in-core conversion (autocrlf, smudge) / symlink
                           v                                v
               writeStreamedBlob                writeWorkingTreeEntry -> writeRegularFile
                 clearOccupant:                   rmIfExists: lstat, then fs.rm
                 a directory -> rmRecursive       a non-empty directory -> DIRECTORY_NOT_EMPTY
                 (git's checkout_entry)           (all three in internal/write-working-tree-file.ts)
```

- The pre-flight already rules as git does. `classifyAddedPath` in
  `src/application/primitives/internal/occupant-clash.ts` walks a directory at an added path with
  `holdsSurvivor`, and ignored files do not count. So an ignored-only `q/` reads as clear, an
  untracked `q/u` refuses (`untracked: ['q']`), and nothing is written in either case.
- The writer then splits by arm. A conflict file written by blob id with no in-core conversion
  goes through `writeStreamedBlob`, whose `clearOccupant` removes the directory. Merged bytes
  (`writeBytes`), an in-core conversion (`convertsInCore`: a smudge filter, or `crlf` `auto` /
  `auto-crlf`) and a symlink go through `writeWorkingTreeEntry` → `rmIfExists` → `fs.rm`, which
  throws on a non-empty directory. That is why the entry saw a one-sided rename and a
  rename/delete match git: their file is written by id and streamed.
- `clearDirectoryAt` in `src/application/primitives/apply-changeset.ts` (the brief's suggestion) is
  checkout's pre-write clearing step. It runs before the write wave, so checkout never hands a
  non-empty directory to the writer.

Rulings on the touched paths, and how this design relates to each:

| Ruling | What it settles | Relation |
|---|---|---|
| **R-1403** | Every writer arm removes a directory at the path it writes | The fix of this design (candidate 1, settled) |
| **R-1404** | One change covers every consumer; the full matrix runs for every consumer the harness lists | Shapes the pinned matrix and the test strategy (candidate 2, settled) |
| **R-1405** | `fix(merge):`, no `!` | Candidate 3, settled |
| **R-1406** | Every reproduced shape on the writer line is pinned, with a control row per streamed shape | Candidate 4, settled. Its rule also covers `rda` (below), which the full matrix found |
| **R-1407** | `removeHiddenDirectories` stays unless a surviving mutant proves it redundant | Candidate 5, settled |
| R-931, R-932 | A refused streamed write leaves git's empty file | Not touched: `writeStreamedBlob` stays as is |
| R-974 | No write through a leading symlink | Not touched: the scanner runs before any occupant is cleared |
| R-1013, R-1016 | Creation mode; buffering under 1 MiB | Not touched: `fs.write` options and `drainUpTo` stay as they are |
| R-1208 | An added gitlink yields to a directory | Not touched: `makeGitlinkDirectory` keeps a directory |
| R-1211, R-1212, R-1215 | Sparse conflict-stop writes and retirements | Not touched |
| R-1357, R-1359, R-1360, R-1362 | What a conflict writes, and when it leaves a file alone | Not touched: they choose *what* is written; this changes *how* an occupant is cleared |
| **R-1363** | A `merge` whose write fails part-way rewinds, `AUTO_MERGE` put back | The defect reaches this rewind (see "Half-way state"). After the fix this trigger no longer throws, so the rewind is not reached. The ruling is unchanged |
| **R-1366** | At a skip-worktree path outside the patterns, a conflict removes a directory or a repository and writes the file | Same git rule (`checkout_entry` removes the directory standing at a written file), for hidden paths. `removeHiddenDirectories` (`internal/left-alone.ts`) still does it, before the writer (R-1407). This change brings the same outcome to plain paths, where the pre-flight has left only ignored files |
| **R-1368** | A keeps-ours conflict removes a directory at a hand-set skip-worktree path, and an empty or ignored-only one under `sparse.expectFilesOutsideOfPatterns` | Same outcome, here for paths with no skip-worktree bit. Nothing in R-1368 is reopened |
| R-1390 to R-1402 | The previous run | Not reopened. R-1390/R-1362 give the content of `q` and `w`; this change only lets it reach the disk |

Doctrine that binds: D-2 and D-5 (every shape on the same writer line is folded), D-6 (a verdict
change is not breaking), D-10 (the full matrix for every consumer the harness lists).

Lessons that bind: 079 (probe each exempt path with an untracked file, an ignored file and a
directory, through both writers: the matrix does), 083 (the `clearOccupant` comment claims git's
`checkout_entry`; the rows pin it on hostile input: a nested ignored file, an ignored directory),
086 (do nothing extra when no directory is met).

## Requirements

1. Every expressible cell of the pinned matrix gives git's verdict, index stages, files, message,
   `AUTO_MERGE`, stash list and state files, for all 11 consumers the twin harness lists.
2. Both writers: `writeConflictingWorkingTree` (merge, merge over a virtual base, pull) and
   `writeConflictWorktree` (cherry-pick, revert, stash apply, stash pop, and the picks of rebase,
   `rebase -r` and pull `--rebase`).
3. An ignored-only directory at a written path is removed. An untracked file in it still refuses
   before any write, with today's refusal data.
4. No new refusal, no new error code, no signature or public type change.
5. A conflict stop that meets no directory does no extra syscall and loads no ignore matcher.

## Design

### Consumers

`test/integration/rename-twin-fixtures.ts` lists 11 consumers. `OVER_A_VIRTUAL_BASE` is a consumer,
not a shape modifier: it is a full `Consumer` (`{ ...MERGE, command: 'merge, over a virtual base',
build: crossed }`) with its own history, where git first merges two merge bases.

| # | Consumer (`command`) | Export | Build | Checked out | Writer |
|---|---|---|---|---|---|
| 0 | `merge` | `MERGE` | `forked` | `main` | `writeConflictingWorkingTree` |
| 1 | `merge, over a virtual base` | `OVER_A_VIRTUAL_BASE` | `crossed` | `main` | `writeConflictingWorkingTree` |
| 2 | `cherry-pick` | `REPLAYS[0]` | `forked` | `main` | `writeConflictWorktree` |
| 3 | `revert` | `REPLAYS[1]` | `reverted` | `main` | `writeConflictWorktree` |
| 4 | `rebase` | `REPLAYS[2]` | `forked` | `side` | checkout of `main`, then `writeConflictWorktree` |
| 5 | `rebase -r, at a pick` | `REPLAYS[3]` | `forked` | `side` | as 4 |
| 6 | `rebase -r, at a merge` | `REPLAYS[4]` | `recreated` | `main` (= `topic`) | checkout of `onto`, two picks, then the recreated merge |
| 7 | `stash apply` | `REPLAYS[5]` | `stashed` | `main` | `writeConflictWorktree` |
| 8 | `stash pop` | `REPLAYS[6]` | `stashed` | `main` | `writeConflictWorktree` |
| 9 | `pull` | `PULLS[0]` | `pulled` | `main` | `writeConflictingWorkingTree` |
| 10 | `pull --rebase` | `PULLS[1]` | `pulled` | `side` | as 4 |

**Which side renames.** A directory `q/` cannot stand in a work tree whose commit tracks a file
`q`. So each consumer runs the one side whose checked-out commit lacks `q`: `we rename` when
`main` is checked out, `they rename` when `side` is. The other side is not expressible for any
shape below: there the checked-out commit is the one holding `q`.

### Shapes and occupants

The rows use the twin harness's build of each command. `REST` adds `keep` and `z/keep` to every
commit.

| Shape | base | renaming side | other side | Occupants |
|---|---|---|---|---|
| rr: rename/rename(1to2), the reported case | `q/f` = F | `w` = F, line 1 edited | `q` = F, line 8 edited | all 7 |
| sc: clean line merge beside a conflict | `q/f`, `c` | `q/f` line 1, `c` = ours | `q` line 8, `c` = theirs | 6 (empty is n/a: `q/` already holds the tracked `q/f`) |
| rdl: symlink rename/delete | `q/f` → `target` | deletes it | `q` → `target` | all 7 |
| rrx: rr plus a clean change (half-way state) | as rr | as rr | as rr, plus `keep` edited and `zz` added | none, ign, unt |
| rd: rename/delete (streamed control) | `q/f` | deletes it | `q` line 8 | none, ign, unt |
| rdi, rdc: rd under `* ident`, `* text eol=crlf` (streamed control) | as rd | as rd | as rd | ign |
| **rda: rd under `core.autocrlf=true`** (in-core arm, new) | as rd | as rd | as rd | none, ign, unt |
| fd: modify/delete (streamed control) | `q` | deletes it | `q` line 8 | none, ign, unt |
| mv: rename/delete of another path (streamed control) | `a` | deletes it | `q` line 8 | none, ign, unt |
| ad: rename against delete-and-add (streamed control) | `q/f` | `w` line 1 | deletes `q/f`, adds `q` | none, ign, unt |
| lv: the `~<label>` move (R-1391/R-1394 family, streamed control) | `a` | `a` line 1, `n/x` | `n` line 8 | none, `n~side/secret`, `n~HEAD/secret` |

The 7 occupants of `q/`: none; `q/secret` ignored by `info/exclude` (ign); `q/d/secret` (nested);
`q/build/x` with `build/` (ign-dir); an empty `q/` (empty); `q/u` untracked (unt); `q/u` plus
`q/secret` (both).

43 expressible cells per consumer, 473 in all. 11 more (sc × empty × 11 consumers) are n/a for the
reason above.

### Pinned matrix: git 2.56.1

Throwaway repositories built by the twin harness itself (`runBoth`), `GIT_*` scrubbed through
`MERGE_ENV`, `HOME` isolated, no signing. git ran in one copy and tsgit in the other. Both were
compared with the harness's `stopState` (`pullState` for the pulls): HEAD, stages, every file on
disk including ignored ones, message, `AUTO_MERGE`, stash list and the state files.

Cell codes: `1c` = rc 1, stops on the conflict; `ok` = rc 0, clean merge; `R<n>` = refuses before
any write with rc n; `-` = git removed the ignored file; `+` = git kept it (it is not in the way).

| Consumer | rr: ign, nested, ign-dir | rr: none, empty | rr: unt, both | sc: ign, nested, ign-dir | sc: unt, both | rdl: ign, nested, ign-dir | rdl: unt, both | rrx: ign | rda: ign |
|---|---|---|---|---|---|---|---|---|---|
| merge | 1c- | 1c | R2 | 1c- | R2 | 1c- | R2 | 1c- | 1c- |
| merge, over a virtual base | 1c- | 1c | R2 | 1c+ | 1c, 1c+ | ok+ | ok, ok+ | 1c- | 1c- |
| cherry-pick | 1c- | 1c | R128 | 1c- | R128 | 1c- | R128 | 1c- | 1c- |
| revert | 1c- | 1c | R128 | 1c- | R128 | 1c- | R128 | 1c- | 1c- |
| rebase | 1c- | 1c | R1 | 1c- | R1 | 1c- | R1 | 1c- | 1c- |
| rebase -r, at a pick | 1c- | 1c | R1 | 1c- | R1 | 1c- | R1 | 1c- | 1c- |
| rebase -r, at a merge | 1c- | 1c | R1 | 1c- | R1 | 1c- | R1 | 1c- | 1c- |
| stash apply | 1c- | 1c | R128 | 1c- | R128 | 1c- | R128 | 1c- | 1c- |
| stash pop | 1c- | 1c | R128 | 1c- | R128 | 1c- | R128 | 1c- | 1c- |
| pull | 1c- | 1c | R2 | 1c- | R2 | 1c- | R2 | 1c- | 1c- |
| pull --rebase | 1c- | 1c | R1 | 1c- | R1 | 1c- | R1 | 1c- | 1c- |

The remaining cells, in every consumer:

- sc none, rdl none and empty, rrx none, rda none: `1c`, except rdl over a virtual base (`ok`).
- rrx unt and rda unt: the consumer's rr refusal.
- The streamed controls (rd, rdi, rdc, fd, mv, ad): `1c-` on ign and the consumer's rr refusal on
  unt, except ad over a virtual base, where git keeps `q/secret` (`1c+`) and stops on the conflict
  over `q/u` too (`1c`): the inner merge leaves no write at `q`.
- lv: `n~side/secret` is removed (`1c-`) only by `merge`, and kept (`1c+`) elsewhere.
  `n~HEAD/secret` is removed only by rebase, `rebase -r` at a pick and pull `--rebase`, whose
  conflict labels differ.

What each verdict leaves:

- **rr, rc=1.** For `merge`: `q` = merged blob `fbb227d` at stage 3, `w` = the same blob at stage 2,
  `q/f` = base at stage 1, `keep` at stage 0, both files holding the merged content; each consumer
  has its own labels and side, as `stopState` reads them. State files: `MERGE_HEAD` and
  `MERGE_MODE` (merge, over a virtual base, pull); `CHERRY_PICK_HEAD`; `REVERT_HEAD`;
  `REBASE_HEAD` plus `rebase-merge/{done,git-rebase-todo,message,stopped-sha}` (the rebases), with
  `MERGE_HEAD` and `MERGE_MODE` too at a recreated merge; none for stash apply and pop, which keep
  the stash. `AUTO_MERGE` is present in every rc=1 cell.
- **Refusals.** Before any write. HEAD, the index and the work tree stay as they were; no state
  file and no `AUTO_MERGE`, except the rebases, which have already started: `REBASE_HEAD` and
  `rebase-merge/{done,git-rebase-todo}` (at a recreated merge, the refusal comes at the third of 7
  steps). git prints `error: Updating the following directories would lose untracked files in
  them:` then `Aborting`, and per command `Merge with strategy ort failed.`, `fatal: cherry-pick
  failed`, `fatal: revert failed`, `error: could not detach HEAD` (rebase, pull `--rebase`), or
  nothing more (stash).
- **Over a virtual base.** The inner merge of the two bases changes the outer shape: sc keeps `q/f`,
  so the ignored file is not in the way; rdl merges cleanly. rr matched git at cfb53d39, so its
  write of `q` does not reach the throwing arm. Only rda does.
- **The rebases.** Their checked-out side lacks `q`, so the occupant first meets the checkout of
  the upstream (or, at a recreated merge, the checkout of `onto` and its picks), where the
  checkout's own clearing rules. All their cells matched git at cfb53d39.

### tsgit today, at the same cells

| Cells | Result |
|---|---|
| {rr, sc, rdl} × {ign, nested, ign-dir} + rrx × ign + rda × ign, for merge, cherry-pick, revert, stash apply, stash pop, pull (6 × 11 = 66) | throws `{ code: 'DIRECTORY_NOT_EMPTY', path: '<abs>/q' }` |
| rda × ign, over a virtual base (1) | throws, as above |
| every refusal cell (counted below) | same verdict as git: `WORKING_TREE_DIRTY { localChanges: [], untracked: ['q'] }`; `STASH_APPLY_WOULD_OVERWRITE { paths: ['q'], localChanges: [], untracked: ['q'] }` for stash apply and pop |
| `rebase -r, at a merge` × rdc × ign | stops as git does, but `keep` and `z/keep` differ (below) |
| the other 405 cells, refusals included | match git |

67 red cells, exactly the arms that reach `rmIfExists`: merged bytes (rr, sc, rrx), a symlink
(rdl) and an in-core conversion (rda). **Correction to the first draft:** it said no row reached
the in-core arm. `core.autocrlf=true` does (`crlf: 'auto-crlf'`, so `convertsInCore`), and it is
red in 7 consumers. The rdi and rdc rows stay on the streamed arm.

**The one cell that does not depend on the occupant.** `rebase -r, at a merge` × rdc
(`* text eol=crlf`): git leaves `keep` and `z/keep` with LF, tsgit writes CRLF. The same mismatch
shows with no occupant, at cfb53d39 and with the spike edit. `topic` holds no `.gitattributes`;
`onto` does. git does not rewrite an unchanged blob when it moves to `onto`; tsgit does. This is
outside the writer rule and outside the perimeter: reported to the caller, not folded. Candidate
7 settles how its matrix row is pinned.

### Half-way state (brief item 6)

The rrx shape puts a clean change beside rr: theirs also edits `keep` and adds `zz`.

| | merge (R-1363 rewind) | cherry-pick, revert, stash apply (no rewind) |
|---|---|---|
| `keep` | rewound to HEAD | left with theirs' bytes, index still HEAD's |
| `zz` (added) | **left on disk, untracked** | left on disk, untracked |
| `q/secret` | kept | kept |
| index, state files, `AUTO_MERGE` | untouched; `AUTO_MERGE` put back | untouched |
| next attempt | `WORKING_TREE_DIRTY`, `untracked: ['zz']` | `WORKING_TREE_DIRTY`, `localChanges: ['keep']`, `untracked: ['zz']` |

The rewind of R-1363 is `hardResetWorktreeToCommit(ourId)`. It resets what HEAD and the index
track. The failed wave added `zz` before the index was written, so neither knows `zz`, and the reset
leaves it. The replays have no rewind. This explains the entry's "the next attempt refuses its own
leftovers". The fix removes the throw, so neither path is reached by this trigger. No other trigger
was reproduced here (see Out of scope).

### The fix: one rule in the writer (R-1403)

`writeRegularFile` and the symlink arm of `writeWorkingTreeEntry` clear their occupant the way
`writeStreamedBlob` already does:

```ts
// before (writeRegularFile; the symlink arm alike)
await rmIfExists(ctx, fullPath);
// after: one occupant rule for every arm, hoisted above writeRegularFile
await clearOccupant(ctx, fullPath);   // a directory -> rmRecursive, anything else -> rm
```

- `rmIfExists` keeps its other callers: the cleanup after a failed streamed write, and
  `removeWorkingTreeFile`, which `sparse-movers.ts` and `stash.ts` use. Those remove a file, never a
  directory in the way of a write.
- `makeGitlinkDirectory` is unchanged (R-1208).
- It is safe because each caller judges before it writes, which is the premise of
  `clearOccupant`'s own comment:

| Writer consumer | What guarantees the directory holds nothing to keep | Behaviour change |
|---|---|---|
| merge, over a virtual base, pull: conflict stop | `findOverwriteRefusal` → `classifyAddedPath`/`holdsSurvivor` | throws today, clears after (the red cells) |
| cherry-pick, revert, stash apply, stash pop, the rebases' picks | `findWouldOverwrite` in `applyMergeToWorktree`, same judge | as above |
| checkout (`applyChangeset`), incl. the rebases' checkout of the upstream | `clearOccupants` runs first and leaves at most an empty directory, or the clash check refused | none: `fs.rm` of an empty directory and `rmRecursive` give the same result |
| stash untracked restore | `restoreVerdict` skips any occupied path (`EXISTS`) | none: the writer never sees an occupant |
| `checkOutSkippedChanges` (stash apply and pop, clean merge) | the stash pre-flight refuses a directory at the path first (pinned below) | none observable: the writer never meets a directory there |

**`checkOutSkippedChanges`, pinned.** `src/application/commands/internal/check-out-skipped-changes.ts`,
called from `settleCleanIndex` in `src/application/commands/stash.ts`, writes a skip-worktree path
the merge changed through `writeBlob`, with no pre-flight of its own. Under R-1403 its symlink and
in-core arms would remove a directory instead of throwing. The probe asked whether that is ever
reached.

Seed: `keep` and `p` committed; a stash whose work tree changes `p`; `update-index
--skip-worktree p`; `p` removed; then a directory at `p`. 4 arms × 4 occupants × {apply, pop}:

| Arm of `p` | Occupant of `p/` | git 2.56.1 | tsgit today | spike |
|---|---|---|---|---|
| symlink `a` → `b` (symlink arm) | ignored `p/secret`; untracked `p/u`; both; empty | rc=128, `Your local changes to the following files would be overwritten by merge: p`, `Aborting`. Nothing written, `p/` and its files kept, `p` still `S`, stash kept | `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'], localChanges: ['p'], untracked: [] }`; nothing written, same index and `p/` | same as today |
| regular, `core.autocrlf=true` (in-core arm) | the same 4 | as above | as above | as above |
| regular, `filter.x.smudge=cat` (in-core arm) | the same 4 | as above | as above | as above |
| regular, no conversion (streamed arm) | the same 4 | as above | as above | as above |
| each arm | none | rc=0, `p` written, bit cleared, plus an untracked `p.stash.<random>` copy | `applied`, `p` and index as git's; no `p.stash.<random>` | same as today |

git refuses before its unstage step in every directory sub-cell, and so does tsgit, today and
under the fix. `checkOutSkippedChanges` never meets a directory. No data loss, no new candidate.
The no-occupant row is a known divergence already in `docs/known-divergences.md` (the `stash` entry
on `f.stash.<random>`): only git leaves the copy, nothing is lost, and the random suffix cannot be
pinned byte for byte. The streamed arm, which already clears through `clearOccupant`, shares the
answer: it matches git today.

**Spike evidence.** A copy of `src/` with only this edit ran the 473 expressible cells through the
twin harness. 472 matched git on every field of `stopState`. The remaining one is the rdc mismatch
above, which is the same at cfb53d39. The 32 `checkOutSkippedChanges` cells matched git on
verdict, index and `p`.

**Performance.** `clearOccupant` reads `lstatIfPresent` (`tryLstat`, no exception on absence)
where `rmIfExists` read `lstat` in a try/catch. That is one probe either way, and `rm` either way.
`rmRecursive` runs only where today's code throws. No ignore matcher, no walk, no new pass, so D-7
does not apply.

### Return shape and refusals (brief item 4)

| Surface | Change |
|---|---|
| Error codes | none new. `DIRECTORY_NOT_EMPTY` stops being thrown from this path |
| Refusals | none new. The untracked refusal is the existing pre-flight's, unchanged |
| `ApplyMergeResult`, `MergeEnding`, `WorktreeRefusal` | unchanged |
| Exported signatures | unchanged. `findWouldOverwrite` and `applyMergeToWorktree` are not in `reports/api.json` |

A call that threw now returns `conflict`. Under D-6 this is a verdict change: `fix(merge):`, no
`!` (R-1405).

## Decision candidates

Settled:

| # | Choice | Ruling |
|---|---|---|
| 1 | Where the ignored-only directory is cleared | **R-1403:** option A, the writer rule. Refused: a pre-write step in both merge writers; the pre-flight reporting the directories to clear |
| 2 | One fix for every consumer, and how wide the pin is | **R-1404, against the first draft's recommendation:** one change in the shared writer; the full occupant matrix against git for all 11 consumers the harness lists (D-10). Refused: one seam per writer; the four named commands only; the four plus one row per other consumer |
| 3 | Is the commit breaking | **R-1405:** `fix(merge):`, no `!` (D-6) |
| 4 | Which reproduced shapes the change pins | **R-1406:** every shape on the writer line (rr, sc, rdl, and rda, which the full matrix found), with a control row per streamed shape (D-5) |
| 5 | `removeHiddenDirectories` under the writer rule | **R-1407:** it stays; removed only if a surviving mutant proves it redundant and every R-1366/R-1368 row stays green |

Open:

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 6 | How the 505 interop rows are laid out | **a.** Three files by consumer family: the eponymous suite (merge, over a virtual base, pull), `…-replays-interop.test.ts` (cherry-pick, revert, stash apply, stash pop, plus the 32 skip-worktree rows), `…-rebases-interop.test.ts` (rebase, `rebase -r` ×2, pull `--rebase`). **b.** One eponymous file holding every row. **c.** Fold the rows into `merge-file-directory-rename-interop.test.ts` | **a** | Rows run serially inside a file: `runTsgit` fakes `Date` globally, so `describe.concurrent` is unsafe. One file is 3 to 5 minutes serial (measured below), the long pole of the integration project. Three files run in parallel at about 1 to 1.7 minutes each. c makes a large suite larger and mixes two subjects |
| 7 | How the matrix pins `rebase -r, at a merge` × rdc, which mismatches git on `keep` and `z/keep` whatever the occupant | **a.** Keep the row; compare `stopState` without `keep` and `z/keep` for that row only, and record the gap in `docs/known-divergences.md`. **b.** Filter the row out of the array (never `skipIf`) and record the gap. **c.** Fold a fix of the rebase checkout into this change | **a** | a still pins what the row is for: the ignored file goes and the stop matches. The mismatch is outside the writer and outside the perimeter; until shown above the filing bar of R-1170, the ledger is its home. b loses the occupant pin for that cell. c is scope inflation: another seam, another behaviour, not on the writer line |

## Test strategy

Red first against git 2.56.1. Every interop row runs real git in a scrubbed environment beside
tsgit, so each row is its own pin. D-10 binds: every row runs for every consumer.

### Interop rows (`test/integration/`)

**Fixture changes in `test/integration/rename-twin-fixtures.ts`:**

- Export a `CONSUMERS` list: `[MERGE, OVER_A_VIRTUAL_BASE, ...REPLAYS, ...PULLS]`.
- Export `ignoredInside`, today private to `merge-file-directory-rename-interop.test.ts`, rather
  than copy it. The new occupants (nested ignored file, ignored directory, empty directory via
  `mkdirSync`, as `put` writes a file) sit beside it.
- A `whoFor(consumer)` helper: `consumer.checkout === 'side' ? 'they rename' : 'we rename'`.

**Rows.** `RenameCase` rows for the 12 shapes of the table above, each with the occupants listed
there (43 per consumer). rdl and the smudge rows need links or a `cat` filter, so they are
POSIX-only: `bothWays` already drops link rows off POSIX, and the smudge rows are filtered by
`POSIX` the same way. The row arrays are built with `flatMap` over `CONSUMERS` and filtered, never
gated with `describe.skipIf(...).each`, which `check:test-pyramid` does not read.

| File (candidate 6a) | Consumers | Rows |
|---|---|---|
| `merge-conflict-over-ignored-directory-interop.test.ts` | merge, over a virtual base, pull | 3 × 43 = 129 |
| `merge-conflict-over-ignored-directory-replays-interop.test.ts` | cherry-pick, revert, stash apply, stash pop | 4 × 43 = 172, plus 32 skip-worktree rows = 204 |
| `merge-conflict-over-ignored-directory-rebases-interop.test.ts` | rebase, `rebase -r` at a pick, `rebase -r` at a merge, pull `--rebase` | 4 × 43 = 172 |

505 rows in all. Each file carries its own `@proves` header (`bucket: cross-tool-interop`) with a
distinct `unique` line.

**Assertions per row.**

- `[result.exitCode, result.outcome]` equals the expected verdict: `[1, 'conflict']`; `[0, 'merge']`
  for rdl over a virtual base; or the consumer's refusal: merge and pull `WORKING_TREE_DIRTY` with
  rc=2; cherry-pick and revert `WORKING_TREE_DIRTY` with rc=128; stash apply and pop
  `STASH_APPLY_WOULD_OVERWRITE { paths: ['q'] }` with rc=128; the rebases `WORKING_TREE_DIRTY`
  with rc=1. Each refusal carries `untracked: ['q']`, `localChanges: []`.
- `stopState(ours)` equals `stopState(peer)` (`pullState` for the pulls). `stopState` →
  `twinState` lists every file on disk, ignored ones included, so a kept `q/secret` fails the row.
  Display is not compared (R-249).
- For the `-` cells, the ignored file is also asserted absent from the peer, so a row cannot pass
  by both tools keeping it.
- The rrx rows assert no residue: the half-way state.
- `rebase -r, at a merge` × rdc: as candidate 7 decides.

**The 32 skip-worktree rows** (stash apply and stash pop × 4 arms × 4 directory occupants). They
need their own build: `keep` and `p` committed, the stash stored as `stashTheSide` does, then
`update-index --skip-worktree p`, `p` removed, the occupant at `p/`. The seed and `flagPaths` of
`test/integration/skip-worktree-uptodate-interop.test.ts` are the pattern to follow. Each asserts
rc=128, `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'], localChanges: ['p'], untracked: [] }`, and
equal `stopState`. The no-occupant rows are not added: they are the recorded `p.stash.<random>`
divergence.

**Wall time.** Measured with a probe that drove the twin harness over all 484 cells (the 11 n/a
cells fail at once), 4 vitest workers, on this machine (macOS, git 2.56.1):

| Tree | 1-min load | Summed row time | Mean per row |
|---|---|---|---|
| cfb53d39 (67 rows throw early) | 6.0 | 180 s | 0.37 s |
| spike edit | 11.3 | 270 s | 0.56 s |

Per consumer the mean runs from 0.30 s (cherry-pick) to 0.79 s (`rebase -r, at a merge`); the
rebases and the pulls are the slow half. Estimate for 505 rows: 3 to 5 minutes serial in one file;
with candidate 6a, about 1 to 1.7 minutes per file, run in parallel. A row that times out under
foreign load is rerun alone before it is called red.

### Unit rows

**`test/unit/application/primitives/internal/write-working-tree-file.test.ts`** (the eponymous
suite, memory adapter). Given a directory holding a file at the path:

- When `writeWorkingTreeEntry` writes a regular entry → the directory and its child are gone and
  the bytes land.
- Same for a symlink entry → `lstat` reads a link with the target.
- An empty directory → replaced.
- Nothing at the path → the file lands, no error. Assert the file system state, not call counts
  (lesson 011).

Each assertion names the child path. That kills a mutant of the `isDirectory` branch, because
`rm` on a non-empty directory throws with `.data.code`. Existing occupant rows (around lines 619 and
837) stay as they are.

**Writer-level units** in `test/unit/application/primitives/apply-merge-to-worktree.test.ts` and
the merge-worktree-write suite: a conflict stop with an ignored-only directory at a written path
returns `conflict` and leaves no directory. One row per arm: merged bytes, symlink, and an in-core
conversion (`core.autocrlf=true`). Assert data, not error classes.

### Gates

- **Mutation:** one narrowed bucket, `write-working-tree-file.ts` against its eponymous suite,
  concurrency 1. Hand-verify each survivor and timeout over the full covering set. A survivor on
  `removeHiddenDirectories` follows R-1407.
- **Property tests:** none. No parser, decoder, matcher or serializer is touched. The round-trip and
  grammar lenses do not apply to an occupant-clearing step.
- **Coverage:** every new branch (directory, other occupant, absent) is reached by an example row
  above. No branch is reached only by a property test.

## Out of scope

- **The rewind leaves a file the failed wave added** (merge, R-1363), **and the replays have no
  rewind.** The proof is the half-way table, but only with this trigger, which the fix removes.
  Whether git leaves the same residue after an I/O failure part-way is unpinned. One line to
  prove it: make a directory the merge writes into `chmod 555` in both twins, run each command,
  compare `stopState`.
- **Octopus** (`octopus-worktree.ts`) uses `writeConflictingWorkingTree` and gets the writer rule
  for free. The twin harness lists no octopus consumer, so D-10 does not reach it.
- **The wording of git's refusal** ("Updating the following directories would lose untracked
  files in them") is display (R-249). The data (`untracked: ['q']`) already matches.
- **`rebase -r, at a merge` under `* text eol=crlf` rewrites unchanged files with CRLF** where git
  keeps their LF bytes. Occupant-independent, at cfb53d39 too. Reported outside the perimeter;
  candidate 7 covers only how its matrix row is pinned.
- **`p.stash.<random>`**: already in `docs/known-divergences.md`.
