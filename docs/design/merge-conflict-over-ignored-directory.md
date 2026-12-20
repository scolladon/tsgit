<!-- cspell:ignore lstat unlinks EACCES ENOSPC unpinned autocrlf smudge nonrecursive seqr seqn autostashed rbar spset spdis mxspk mxpol spush mvok rootspk ncell ncells nbase nrootspk prevf rootbase nspk rbid oseed ocell driftstatus perfseed pseed pcell pgitonly wideb nwide aufresh skipabs setc reapc qseed qcell qbuild flagobs statobs lseed lcell deepign addc trackedign expmod audel narrowau nnarrowau deepdel hardc kseed kcell kbuild occc useed ucell ubuild gdel gdiff gsame gplain nexpmod blobcheck nnarrow nexp kabsau kpresau vbuild lbuild ublob wcell wbuild rawidx wobs blobw lcellw lwbuild forgeddef hmod -->
# Design — merge-conflict-over-ignored-directory

> Brief: backlog 32.112 (row 4a4b). A conflict stop that writes a file where a directory holds
> only ignored files throws `DIRECTORY_NOT_EMPTY` from inside the write wave. git removes the
> ignored files and stops on the conflict.
> Status: revised against R-1403 to R-1479, D-3, D-4, D-5, D-7, D-10, D-11 and D-12; full matrix pinned for 11 consumers;
> the R-1409 to R-1467 folds as before; candidates 1 to 62 settled (58 to 62 by R-1470, R-1469,
> R-1468, R-1471, R-1472); the four R-1473 folds re-run, traced, pinned with typed calls against git
> 2.56.1 and spiked on top of the R-1467 spike (edge S: a file a sparse verb brings back keeps its
> other flags, 32 cells; edge T: every writer that flags an unchanged entry out keeps that entry
> whole, 15 cells; edge U: a skip-worktree `.gitignore` absent from the work tree is read from the
> index by every caller of the ignore reader, 40 cells over 8 commands plus the 2 cone cells; edge V:
> under `sparse.expectFilesOutsideOfPatterns` a sparse verb leaves an entry that already carries the
> bit, 32 cells); the 21 held rows match on the spike, and so do the R-1428 conflict-stop cells, the
> 80-cell edge O matrix and the 172 R-1467 cells (nested `.git` artefacts aside); thirty-three
> commits, four with `!` (D-3); candidates 63 to 67 then open, since settled by R-1474 to R-1478, **63 and 64 first: data git destroys and the
> folds copy (63: edge V's modified skip-worktree file, 3 cells; 64: the files edge U reclassifies
> as ignored, 5 cells)**; 0 new edges; self-reviewed ×3 on the touched sections. Sixteenth round
> (R-1479, edge W): re-run, pinned against git 2.56.1 over 156 cells and 28 lesson-038 cells, traced
> and spiked on top of the R-1473 spike; git keeps the bit on disk (the ruling's `H` is git's read
> clear); commit 15 appended, thirty-four commits; 16 rows in the flag-out file (8 red); candidates
> 63 to 67 settled; **candidates 68 (open, first: data git destroys and the fold copies, 1 cell) and
> 69 open**; 0 new edges; self-reviewed on the touched sections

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
| **R-1408** | The occupant matrix rows sit in three interop files by consumer family | Candidate 6, settled |
| **R-1409** | A `rebase -r` leaves the files it does not change as git leaves them when the new base brings EOL attributes; the fix is folded, its row compares every file | Candidate 7, settled. Designed in "The folded rebase fix" |
| **R-1410** | The clean-tree write-back ships with no bench row | Candidate 8, settled |
| **R-1411** | git's write-the-index-if-able rule lives in one helper shared by `status` and the clean-tree check, moved first in a behaviour-preserving commit | Candidate 9, settled |
| **R-1412** | `rebase -i` and pull `--rebase=merges` are local consumers of the clean-tree refresh interop file | Candidate 10, settled |
| **R-1413** | A file a rebase pick adds is converted with the attributes git reads for it when a smudge filter has rewritten the work-tree `.gitattributes`; folded; the filter rows smudge every path | Candidate 11, settled. Designed in "The folded attributes fix". The traced cause is shared by every two-way write, not only rebase picks: candidate 12 |
| R-1414 to R-1416 | The reach, the interop file and the perf treatment of the attributes fix | Candidates 12 to 14, settled |
| **R-1417** | The checkout of a skip-worktree path that a stash apply changes reads `.gitattributes` from the work tree first, the index as fallback; folded | Candidate 15, settled. Designed in "The folded skipped-changes fix" |
| R-1418 to R-1420 | Where the skipped-changes rows live, and which autostash consumers get a row | Candidates 16 to 18, settled |
| **R-1421** | A stash apply that checks out a changed skip-worktree path leaves the file standing there aside as `<path>.stash.<six random characters>`; folded; the rows compare every file with only the random characters normalised | Candidate 19, settled. Designed in "The folded side copy" |
| R-1422 to R-1427 | How a side copy is reported (`movedAside` on `stash apply` and `stash pop` only, `feat(stash):`), git's order, sparse off only, the temporary-name helper, the present-file case, the row placement | Candidates 20 to 25, settled |
| **R-1428** | The skip-worktree bit a stash apply leaves is git's when the apply stops on a conflict elsewhere (kept) and after `stash apply --index` (cleared); both folded; the ledger entry 32.85 is closed | Candidate 26, settled. Designed in "The folded conflict-stop bit" and "The folded `--index` bit" |
| **R-1429** | A merge that stops on a conflict keeps the index stat data git keeps; folded with its rows | Candidate 27, settled. Designed in "The folded conflict-stop stat data" |
| R-1430, R-1431 | The conflict-stop bit rule is a private pure helper of the primitive; the conflict-stop and `--index` rows sit in the skipped-changes interop file | Candidates 28 and 29, settled |
| R-1432 to R-1434 | The stat fold's shared per-entry rule (a `refactor(merge):` commit first), its own interop file, its bench pair | Candidates 30 to 32, settled |
| **R-1435** | A merge and a cherry-pick refresh the index stat data at their start and write it back, as git does; an octopus conflict's markers carry git's temporary-file labels; both folded, the ledger entry 32.83 closed | Designed in "The folded start refresh" and "The folded octopus marker labels" |
| R-1263, R-960, R-1411 | A zero size never matches; `status` writes when it refreshed or the index is racy; that rule lives in `updateIndexIfAble` | Not touched: the start refresh pins a different write rule (no write for a racy index alone) and gets its own helper beside `updateIndexIfAble`, which keeps its rule and its callers |
| R-1262, R-1263, R-960 | The racy test compares whole seconds; a zero size on a non-empty blob never matches; `status` writes when it refreshed or an entry is racy | Not touched: the stat fold only feeds them real stat data. No ruling settled the zeroing it removes (`docs/RULINGS.md` searched for the writer's path, "zero" and "stat data") |
| R-1079, R-1085 | The abort and refusal callers of the checkout write; a replay refusal is a typed outcome | Not touched: the reset step and its refusal stay as they are; only the index it reads changes |
| R-1265 | The stat-check policy rides beside the executable-bit policy | Not touched: the clean-tree check keeps `compareAndRefresh` and its policies |
| R-931, R-932 | A refused streamed write leaves git's empty file | Not touched: `writeStreamedBlob` stays as is |
| R-974 | No write through a leading symlink | Not touched: the scanner runs before any occupant is cleared |
| R-1013, R-1016 | Creation mode; buffering under 1 MiB | Not touched: `fs.write` options and `drainUpTo` stay as they are |
| R-1208 | An added gitlink yields to a directory | Not touched: `makeGitlinkDirectory` keeps a directory |
| R-1211, R-1212, R-1215 | Sparse conflict-stop writes and retirements | Not touched |
| R-1357, R-1359, R-1360, R-1362 | What a conflict writes, and when it leaves a file alone | Not touched: they choose *what* is written; this changes *how* an occupant is cleared |
| **R-1363** | A `merge` whose write fails part-way rewinds, `AUTO_MERGE` put back | The defect reaches this rewind (see "Half-way state"). After the fix this trigger no longer throws, so the rewind is not reached. The ruling is unchanged |
| **R-1366** | At a skip-worktree path outside the patterns, a conflict removes a directory or a repository and writes the file | Same git rule (`checkout_entry` removes the directory standing at a written file), for hidden paths. `removeHiddenDirectories` (`internal/left-alone.ts`) still does it, before the writer (R-1407). This change brings the same outcome to plain paths, where the pre-flight has left only ignored files |
| **R-1368** | A keeps-ours conflict removes a directory at a hand-set skip-worktree path, and an empty or ignored-only one under `sparse.expectFilesOutsideOfPatterns` | Same outcome, here for paths with no skip-worktree bit. Nothing in R-1368 is reopened |
| R-1385, R-1388, R-1261, R-1262 | git's up-to-date check of flagged entries, whole-second stat compare | Not reopened: the edge O fix reuses that judgement (`verify-uptodate.ts`) for the sparse verbs; `notUptodatePaths` keeps its code and callers |
| R-1459 to R-1463 | `MV_SOURCE_CONFLICTED`, the `unmerged` report, the todo measurement, row placement, the edge O and P folds | Candidates 51 to 54 settled; designed in their sections |
| R-1464 to R-1467 | The stat-only sparse judgement, its interop file, the shared judge, the edge Q and R folds | Candidates 55 to 57 settled; edges Q and R designed in their sections |
| R-1468 to R-1473 | The cone cleanup arms, the `untrackedDirectories` field, the flag-out file, what a flagged-out entry keeps, the cone directory predicate, the four R-1473 folds | Candidates 58 to 62 settled; edges S, T, U and V designed in their sections |
| R-1474 to R-1479 | Edge V's arm, edge U's reach and rows, the ignore reader's index, edge T's rule, the edge W fold | Candidates 63 to 67 settled; edge W designed in its section; R-1474 not reopened: edge W reaches the same `alreadyFlagged` arm by another read |
| R-1236, R-1242, R-1247 | The skip-worktree bit of a present file is cleared at every index read | Not reopened: edge Q only changes the entry a sparse verb flags out; the read clear keeps its rule |
| R-989, R-1105 | The port removes an empty directory in one call; the walker's empty-directory report stays internal | Not reopened: edge R prunes through `pruneEmptiedDirectories` (R-989's `rmdir`) and reads directories with `readdir`, not the walker |
| R-1078 | A kept occupant warns through the logger | Not reopened: it covers the occupants the apply step keeps; the directories the cone cleanup keeps are reported by candidate 59 |
| R-1390 to R-1402 | The previous run | Not reopened. R-1390/R-1362 give the content of `q` and `w`; this change only lets it reach the disk |
| (no ruling; the `checkoutDirection` comment) | A path restore reads the work tree first, every other checkout the result index first | Not touched for a path restore: its `worktree-first` branch stays. The whole-tree branch now holds to its own comment for the paths HEAD and the target agree on |

Doctrine that binds: D-4 (git's side copy is copied even though it only duplicates the stashed
entry), D-2 and D-5 (every shape on the same writer line is folded; a folded fix gets
a pin per consumer of its seam), D-3 (a pinned refusal mismatch in an edited function is folded
even when breaking: none arises here), D-6 (a verdict or byte change is not breaking), D-7 (a perf
gate on work git itself does), D-10 (the full matrix for every consumer the harness lists), D-11
(a divergence the change's own rows expose is folded with its own pins; a row is never narrowed
around it).

Lessons that bind: 038 (every sibling caller of `buildAttributeProvider` is probed from the primitive, not assumed: the "Sibling attribute providers" table), 079 (probe each exempt path with an untracked file, an ignored file and a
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
4. No new error code but `MV_SOURCE_CONFLICTED` (R-1459), and no returning method starts throwing
   (D-3), except the cases requirements 19, 20, 21 and 23 name, whose commits carry `!`. No public
   signature or type change, except the optional `movedAside` result field on `stash apply` and
   `stash pop` (R-1422; D-6: `feat(stash):`, no `!`), the optional `unmerged` field on the
   sparse-checkout applied result (R-1460, `feat(sparse-checkout):`), and `MvSkipReason`'s new
   `'conflicted'` (R-1459).
5. A conflict stop that meets no directory does no extra syscall and loads no ignore matcher.
6. The clean-tree check that starts a rebase (every flavour) and a rebasing pull writes back the
   stat data it refreshed, as git does: before it refuses or goes on, and not at all when the index
   lock is held.
7. A rebase step that resets the work tree then leaves a file whose stat drifted but whose content
   did not with git's bytes, whatever converts it on the new base: `text eol=crlf`,
   `core.autocrlf=true`, `ident`, or a smudge filter.
8. A two-way write (a checkout that keeps what HEAD and the target agree on) converts each file it
   writes with the `.gitattributes` the result index holds, as git does, also for a `.gitattributes`
   HEAD and the target agree on. The work-tree copy stays the fallback where the index holds none
   (today's `index-first` fallback, unchanged and not re-pinned by this design). This
   covers a work-tree copy edited, deleted, or rewritten by its own smudge filter, for a smudge
   filter, `text eol=crlf` and `ident`, in every consumer of that write.
9. When a clean stash apply checks out a skip-worktree path the stash changed (stash apply, stash
   pop, and every command that applies an autostash: the 15 consumers of R-1419 and R-1420), the
   file is converted with the work-tree `.gitattributes` first and the merged index copy only where
   the work tree holds none, as git does: for a smudge filter (on named paths and on `*`),
   `text eol=crlf` and `ident`, also when the stash itself changes `.gitattributes`.
10. In the same step, when sparse checkout is off, the file the merge wrote at that path is first
    moved to `<path>.stash.<6 characters of [A-Za-z0-9]>`, a name no file or directory holds, as
    git does (R-1421): the side copy holds the entry written under the merged index's attributes,
    with the entry's type and mode, for an absent path and for a present clean one, for every
    path the step writes, in every consumer of requirement 9. Under sparse checkout no side copy
    is made. Every file is compared, with only the six random characters normalised.
11. When a conflict stop of the replay merge (`stash apply`, `stash pop`, an autostash apply that
    conflicts, cherry-pick, revert, a rebase pick, a `rebase -r` merge step) writes a stage-0
    entry over an entry that carried the skip-worktree bit, and sparse checkout is off, the entry
    keeps the bit, as git's `merged_entry` migrates it (R-1428). Under sparse checkout the patterns
    decide, as today.
12. A `stash apply --index` or `stash pop --index` clears the skip-worktree bit of every index
    entry whose path the stash's staged change touches before it merges, as git's `apply --cached`
    does (R-1428). The cleared index is written even when the merge then refuses. The index
    restore keeps a changed entry's bit from the entry the merge wrote, as git's one-way reset
    migrates it.
13. A conflict stop of `writeConflictingWorkingTree` (merge, a merge over a virtual base, pull
    merging, an octopus that stops) records git's stat data (R-1429): a stage-0 entry the stop
    wrote takes the stat of the file written; a stage-0 entry it did not write keeps the prior
    entry's stat data when its id and mode are unchanged (an untouched path, a skip-worktree or
    assume-unchanged entry, an entry whose file is absent); conflict stages and an entry with no
    prior counterpart stay zero. The flags stay the ones the stop computes today (sparse patterns,
    `withHandSetFlags`). So the autostash apply that `commit`, `merge --continue` or
    `merge --abort` runs after a conflicted `merge --autostash` is not refused over a present
    skip-worktree file, and real git's `diff-files` lists no stage-0 path the stop wrote or kept
    with fresh stat data (a stat drifted before the merge is requirement 14's).
14. A merge that does not end "Already up to date" or refuse before it reads the trees, a
    cherry-pick and a revert leave the index stat data of a file whose stat drifted but whose
    content did not refreshed, as git does (R-1435): a cherry-pick and a revert refresh and write
    the index when they start, before any refusal of the run (an unmergeable index, a merge commit
    with no mainline, a local change the pick would overwrite); a true merge (two heads or an
    octopus, `--squash`, `--no-commit`, `--no-ff`) writes the refresh before its strategies run; a
    fast-forward refreshes in memory and writes only with its result, so a refused fast-forward
    leaves the index as read. The write happens only when an entry was refreshed (a racy index
    alone is not written), and not at all when the index lock is held. Pull merging and
    `submodule update --merge` reach it through `mergeRun`.
15. A conflict an octopus merge's content merge leaves labels its marker lines `<<<<<<<`,
    `|||||||` (under `merge.conflictStyle=diff3` or `zdiff3`) and `>>>>>>>` with
    `.merge_file_<6 characters of [A-Za-z0-9]>`, a fresh draw per label, as git's
    `git-merge-one-file` does (R-1435). The three labels of one file are pairwise distinct: a draw
    equal to one already made for the file is redrawn (R-1440). This holds for every caller of the
    content merge git runs through `git-merge-one-file`: an octopus, `merge -s resolve` and the
    octopus step of `rebase -r`. An `ort` two-head merge keeps `HEAD`, the head's name and the
    abbreviated base. No result field carries a label.
16. A mixed reset (`reset({ mode: 'mixed' })`, with any revision) refreshes the stat data of the
    index it rebuilt before it writes it, as git does (R-1441): a file whose stat drifted but whose
    content did not is left clean in the index. The write stays unconditional, as git's is. With no
    work tree, only the write happens. `soft` and `hard` are unchanged.
17. A cherry-pick or a revert started over an index that holds unmerged entries refuses as git does
    (R-1441): after the start refresh (requirement 14), with today's index refusal
    (`WORKING_TREE_DIRTY`, the sequencer written first for a sequence), whatever `MERGE_HEAD`,
    `CHERRY_PICK_HEAD` or `REVERT_HEAD` stands; a sequence started over a sequencer in progress
    refuses `OPERATION_IN_PROGRESS` for the sequencer's command, after the refresh. An index with
    no unmerged entry follows requirement 20.
18. An add/add conflict that `git-merge-one-file` merges (an octopus's last head, `merge -s
    resolve`, a `rebase -r` octopus step) leaves our bytes in our mode, with no markers, when the
    object store does not hold the empty blob, as git does (R-1441, D-4: git's defect copied). When
    the store holds it, the path gets the markers of a merge over an empty base, labelled as
    requirement 15 says. The stages, the state files and the result are today's.
19. A merge (`merge.run`, every form: a fast-forward, a true merge, an octopus, `--squash`,
    `--no-commit`, `--autostash`, "already up to date", `--ff-only`) and a pull (merging or
    rebasing) over an index that holds an unmerged entry refuse before anything is written, as git
    does (R-1448): no file, index entry, stage, `ORIG_HEAD`, `AUTO_MERGE`, fetched ref, `FETCH_HEAD`
    or stash entry changes. The refusal is the existing `WORKING_TREE_DIRTY { localChanges: <the
    unmerged paths>, untracked: [] }` (R-1449), ahead of the in-progress check, so it is the same
    with or without `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` or a rebase in progress; `pull`
    makes the check itself before it fetches (R-1450). An index with no unmerged entry follows
    requirement 22. A merge that returned over unmerged entries (a fast-forward, "already up to
    date", an autostashed merge) now throws: `!` (D-3), in the first commit of the folds (R-1452).
20. A cherry-pick or a revert over an index with no unmerged entry runs whatever `MERGE_HEAD`,
    `CHERRY_PICK_HEAD` or `REVERT_HEAD` stands, as git's sequencer does (R-1448); a rebase in
    progress still refuses. A committing run removes `CHERRY_PICK_HEAD` and `MERGE_MSG` and keeps
    `MERGE_HEAD`, `MERGE_MODE` and `REVERT_HEAD`; its commits have one parent. A sequence refuses
    `OPERATION_IN_PROGRESS` for the command `sequencer/todo` names first, with or without a marker
    or an unmerged entry; a single pick or revert leaves a `sequencer/` it did not write. A sequence
    over a leftover `sequencer/todo` that returned now throws: `!` (D-3, R-1453).
21. A cherry-pick or a revert with no commit (`noCommit: true`) leaves git's state (R-1454, D-11:
    the ledger entry "(cherry-pick, revert) A fresh `--no-commit` run writes no `MERGE_MSG`" is
    closed whole): `MERGE_MSG` holds the last applied commit's message (the pick's message, with
    the `(cherry picked from commit …)` line under `recordOrigin`; a revert's `Revert "…"` draft),
    with git's `# Conflicts:` block when it stopped; a revert also writes `REVERT_HEAD`; a
    multi-commit run that stops on a conflict writes `sequencer/` (`head`, `abort-safety`, `opts`
    with `no-commit = true`, `todo` from the stopped commit), so `--abort`, `--skip` and
    `--continue` act as git's do; a clean multi-commit run leaves no `sequencer/`. The resumed run
    (R-1384) writes the same `-x` line (closing the ledger entry "(cherry-pick) A resumed
    `--no-commit` sequence run with `-x` …"). A no-commit sequence started over the `sequencer/`
    a conflicted no-commit sequence leaves, its conflict staged, refuses, which returned before:
    `!` (D-3).
22. `merge`, `pull`, `rebase`, `mv` and `sparse-checkout` refuse under a marker of an operation in
    progress only where git refuses (R-1454), from one policy table: `merge` refuses `MERGE_HEAD`
    and `CHERRY_PICK_HEAD`; `pull` refuses `MERGE_HEAD` before it fetches and leaves the rest to the
    merge or the rebase it runs after the fetch; `rebase` refuses an `am` and a rebase in progress,
    then its clean-tree check refuses unmerged entries `WORKING_TREE_DIRTY`; `mv` and every
    `sparse-checkout` verb refuse no marker (R-1455: with requirement 23, so no stage is lost);
    `add` keeps refusing none; a cherry-pick and a revert keep refusing a rebase in progress (their replay needs an
    attached `HEAD`). `commit` and a soft `reset` keep their own checks, which already match git.
    The order relative to the unmerged-entries guard of requirement 19 is unchanged. No call that
    returns today starts throwing.
23. `mv`, every `sparse-checkout` verb and `submodule add` keep every stage of every unmerged path
    they do not resolve, as git does (R-1455, edge M; index corruption on main): one domain rewrite
    that hands the writer merged entries only and keeps the unmerged ones by construction (D-12).
    `mv` of an unmerged path, or of a directory holding one, refuses `MV_SOURCE_CONFLICTED`; under
    `skipErrors` the file is skipped `'conflicted'` and a directory moves on disk with the member's
    stages left at the old path (D-4). The sparse verbs leave unmerged paths in place and report
    them in `unmerged` (R-1460). `mv` of an unmerged source that returned now throws: `!` (D-3, R-1459).
24. A rebase pick, clean or stopped, removes a leftover `MERGE_HEAD`, `CHERRY_PICK_HEAD` and
    `MERGE_MSG` before its merge, as git's does (R-1455, edge N); `MERGE_MODE` waits for the commit
    that concludes a stop; `REVERT_HEAD`, `SQUASH_MSG` and `sequencer/` stay; a rebase with no pick
    keeps every marker. The commit that concludes the stop no longer takes the leftover `MERGE_HEAD`
    as a parent.
25. `commit` with no message (`message: ''`) takes `MERGE_MSG` whenever it exists, with `SQUASH_MSG`
    prepended when present, whatever marker stands, as git does (R-1455, edge L); the hook source is
    `merge`. A call that threw `EMPTY_COMMIT_MESSAGE` now returns.
26. `sequencer/todo` names each commit by git's unique abbreviation (`core.abbrev`, or the automatic
    length, lengthened past any rival), as git writes it (R-1455, closing the ledger entry "(sequencer)
    `sequencer/todo` names each commit by its full id"); both forms keep reading. The `rebase-merge/`
    files already match (full ids).
27. Every `sparse-checkout` verb (`set`, `add`, `reapply`, `disable`; cone and non-cone) judges a file
    leaving the patterns as git's up-to-date check does (R-1463, edge O): by its cached stat data
    against `lstat`, ignoring the assume-unchanged and skip-worktree flags, reading the content only
    for a racy entry. A file whose stat data no longer match (a touch, a same-bytes rewrite, a
    changed executable bit, a staged or assume-unchanged entry touched) stays on disk without the
    skip-worktree bit and is listed in `retained`; a stat-clean file is removed and flagged even when
    its bytes changed (git's outcome, D-4, R-1464). An absent file, a lossy path, a gitlink,
    `force` and a file entering the patterns keep today's verdicts. No new field.
28. A rebase keeps a leftover `AUTO_MERGE` across a `drop` line, as git's sequencer does (R-1463,
    edge P): only a line that runs (`pick`, `reword`, `edit`, `squash`, `fixup`) removes it, so a
    todo of drops only keeps it. Every other remover of `AUTO_MERGE` keeps its rule.
29. Every `sparse-checkout` verb flags an entry out by setting the skip-worktree bit on the entry it
    has, as git's `apply_sparse_checkout` toggles the bit on the cache entry (R-1467, edge Q): the
    assume-unchanged and intent-to-add bits and the stat data stay, for a removed file and for an
    absent one; a lossy entry's `pathBytes` ride along as today. An entry entering the patterns and
    a retained entry keep today's records (an entering entry: requirement 31).
30. Every `sparse-checkout` verb removes the directories git removes (R-1467, edge R). (a) Cone and
    non-cone: the directory of an entry that gains the bit with its file already absent is pruned
    as the directory of a removed file is (removed when empty, then its parents while empty); an
    entry that already had the bit prunes nothing. (b) Cone mode only, when the index holds no
    unmerged entry after the update: every tracked directory outside the cone whose entries all
    carry the bit, and that stands on disk, is removed with all it holds, unless it holds an
    untracked file or symlink, or a nested repository, that is not ignored; ignored files, ignored
    directories, ignored nested repositories, empty directories and present skip-worktree files go
    with it (D-4, candidate 60). A directory kept for untracked content is listed in a new optional
    `untrackedDirectories` result field (candidate 59). (b) runs on `set`, `add` and `reapply`
    whatever the patterns change; `disable` and non-cone patterns never run it.
31. Every `sparse-checkout` verb that writes back a file entering the patterns records the entry
    it had, with the bit cleared and the stat data of the file just written: the assume-unchanged
    and intent-to-add bits stay (R-1473, edge S, R-1471's construction). An entering entry the verb
    does not write (a file already present, a path a leading file blocks) keeps today's record.
32. Every writer that flags out an entry whose id and mode equal those of the current stage-0
    entry at its path keeps that entry whole and sets the bit: its other flags and its stat data
    stay (R-1473, edge T). A path whose id or mode changes gets today's zeroed entry, as git builds
    a fresh one. Consumers: `checkout`, `reset --hard`, a fast-forward `merge` and `pull`, `stash
    push`, `stash apply` and `stash pop`, `rebase`, `cherry-pick` and `revert`, clean or stopped.
33. Every caller of the ignore reader reads the rules of a `.gitignore` that is absent from the
    work tree from its blob in the index when the index holds it at stage 0 with the skip-worktree
    bit; a present file is read from disk whatever the bit; an absent file without the bit gives no
    rules (R-1473, edge U). Callers: `status`, `isIgnored`, `add`, `stash push -u`, the occupant
    judges of `checkout`, `merge` and `pull` and the conflict-stop writer (R-1403), and the cone
    cleanup (R-1468) (D-4, candidate 64).
34. Under `sparse.expectFilesOutsideOfPatterns`, every `sparse-checkout` verb leaves an entry
    outside the patterns that already carries the bit: no work-tree change, no index change, not in
    `retained`, whatever the state of its file (R-1473, edge V). The cone cleanup then judges its
    directory as any other (D-4, candidate 63).
35. A `sparse-checkout` verb reads the index under the sparse config in force when it started
    (R-1479, edge W). From sparse off, `set` meets a present file whose bit was set by hand with its
    bit: outside the new patterns the entry is left (requirement 34's arm): the file, the bit on
    disk and the stat data stay, not in `retained`; the cone cleanup then judges its directory as
    any other (D-4, candidate 68). Sparse already on, the read clears the bit as today.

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
| `rebase -r, at a merge` × rdc × ign | stops as git does, but `keep` and `z/keep` differ (below; folded, R-1409) |
| the other 405 cells, refusals included | match git |

67 red cells, exactly the arms that reach `rmIfExists`: merged bytes (rr, sc, rrx), a symlink
(rdl) and an in-core conversion (rda). **Correction to the first draft:** it said no row reached
the in-core arm. `core.autocrlf=true` does (`crlf: 'auto-crlf'`, so `convertsInCore`), and it is
red in 7 consumers. The rdi and rdc rows stay on the streamed arm.

**The one cell that does not depend on the occupant.** `rebase -r, at a merge` × rdc
(`* text eol=crlf`): git leaves `keep` and `z/keep` with LF, tsgit writes CRLF. The same mismatch
shows with no occupant, at cfb53d39 and with the spike edit. Index stages are equal in both tools.
`topic` holds no `.gitattributes`; `onto` does. The first draft guessed that git does not rewrite
an unchanged blob when it moves to `onto`. The trace below refutes that guess: the cause is a stat
refresh tsgit does not write back. R-1409 folds the fix; it is designed in "The folded rebase fix".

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
The no-occupant row's `p.stash.<random>` copy is folded (R-1421, "The folded side copy"); it is
not a writer-rule cell. The streamed arm, which already clears through `clearOccupant`, shares the
answer: it matches git today.

**Spike evidence.** A copy of `src/` with only this edit ran the 473 expressible cells through the
twin harness. 472 matched git on every field of `stopState`. The remaining one is the rdc mismatch
above, which is the same at cfb53d39. The 32 `checkOutSkippedChanges` cells matched git on
verdict, index and `p`. With the writer edit and the rebase fix below together, the four rebase
consumers (rebase, `rebase -r` at a pick and at a merge, pull `--rebase`) ran their 172
expressible cells again: all 172 matched git, rdc at a merge included.

**Performance.** `clearOccupant` reads `lstatIfPresent` (`tryLstat`, no exception on absence)
where `rmIfExists` read `lstat` in a try/catch. That is one probe either way, and `rm` either way.
`rmRecursive` runs only where today's code throws. No ignore matcher, no walk, no new pass, so D-7
does not apply.

### The folded rebase fix: write back the clean-tree refresh (R-1409)

**Trace.** The probe re-ran the pinned cell (consumer 6, rdc, no occupant) on a copy of the base
source with a trace on the writer and on the stale-entry judge:

```
step of `git rebase -r onto`        tsgit at cfb53d39                             keep on disk
clean-tree check                    cleanWorkTreePreflight: keep is clean by       "keep\n"
 (rebase.ts:1117)                   content; the refreshed entry is dropped
                                    (clean-work-tree.ts:173), the index keeps
                                    the stale stat
checkout of onto (two-way)          keep unchanged in both trees: left alone       "keep\n"
label onto; reset onto              moveHead -> attemptProtectedResetWorktree-     "keep\r\n"
 (rebase-merges-steps.ts:113)        ToCommit: forced one-way merge;
                                    upgradeStaleNoops (stale-entries.ts:92-94)
                                    finds keep not up to date (inode differs)
                                    and turns the noop into an update; the
                                    writer streams it under `* text eol=crlf`
pick two, pick one, merge           keep not touched again                         "keep\r\n"
git 2.56.1, same history            the clean-tree check writes refreshed stat     "keep\n"
                                    data; the reset step finds keep up to date
```

- The traced symbol is `unstagedDirty` in
  `src/application/commands/internal/clean-work-tree.ts:155`. It calls `compareAndRefresh`
  (`src/application/primitives/compare-working-tree-entry.ts:427`), which returns `{ delta,
  refreshed }`, and keeps only `delta`. `cleanWorkTreePreflight` (same file, line 193) never writes
  the index. The rewrite happens later, in `upgradeStaleNoops`
  (`src/application/primitives/internal/stale-entries.ts:69`), reached from the reset step
  `resetToLabel` and from `fastForwardHead` (`rebase-merges-steps.ts:127`, `:140`), both through
  `moveHead`. That judge is right: a stale entry is not up to date, in git too (`reset --hard` after
  `touch` rewrites in both tools, below). What is wrong is the index it is given.
- The harness shows it because `buildHistory` (`test/integration/virtual-base-fixtures.ts:152`)
  copies the peer with `cp`. Every entry in tsgit's copy then has a new inode, ctime and mtime;
  git's copy is fresh. The same drift comes from any rewrite that keeps the bytes (`touch`, an
  editor save, a restored backup).
- **Why consumers 4, 5 and 10 match in the matrix.** `rebase` (4) and pull `--rebase` (10) have no
  `reset` step. Their checkout of the upstream is two-way and leaves a path both trees agree on
  alone, whatever its stat. `rebase -r, at a pick` (5) has a `reset onto` step and rewrites the
  stale files too. But in the `forked` build every commit carries the same `.gitattributes`, so the
  rewrite puts back the bytes already there. When only the upstream brings the attribute, 5 is red
  as well (matrix B).

**git's rule, pinned.** Real git 2.56.1, scrubbed `GIT_*`, signing off. History: `base` (`keep`,
`z/keep`), `onto` = `base` plus `onto` and the conversion, `one` and `two` off `base`, `topic` =
merge of `one` and `two`, checked out, no conversion. "fresh" = `update-index --refresh` after the
copy; "drifted" = fresh, then `touch -m` on `keep` and `z/keep` (content unchanged). Conversions:
`* text eol=crlf` in `onto`; `core.autocrlf=true` set after the checkout; `* ident` in `onto` with
`keep` = `keep $Id$`; `* filter=x` in `onto` with `filter.x.smudge = tr a-z A-Z`.

Matrix A, `keep` and `z/keep` after the command (4 conversions × 2 start states × 5 commands = 40
cells, each run in both tools):

| Command | fresh, any conversion | drifted, any conversion |
|---|---|---|
| `rebase -r onto` | both keep the bytes | git keeps the bytes; **tsgit rewrites** (CRLF, CRLF, `$Id: <oid> $`, `KEEP`) |
| `rebase onto` | both keep | both keep |
| `reset --hard onto` | both keep | both rewrite |
| `checkout --detach onto` | both keep | both keep |
| `merge onto` | both keep | both keep |

36 cells match, 4 do not: the drifted `rebase -r` row, one per conversion. Under the spike fix,
40 of 40 match.

Matrix B, the twin harness (cp-drifted tsgit copy), the upstream alone bringing the conversion;
the branch adds `s`. The eol column compares the whole `stopState` (`pullState` for the pulls).
The filter column, as first probed, compares `keep` alone; the whole state is compared below:

| Consumer | `* text eol=crlf` | `* filter=x`, `keep` |
|---|---|---|
| rebase | match | match |
| `rebase -r, at a pick` | **tsgit `keep\r\n`**, git `keep\n` | **tsgit `KEEP`**, git `keep` |
| pull `--rebase` | match | match |
| pull `--rebase=merges` | **tsgit `keep\r\n`**, git `keep\n` | **tsgit `KEEP`**, git `keep` |

Under the spike fix every cell matches on `keep`. On the whole state, the filter column has a
second difference in all four consumers, with another cause: `s` is `plain S` in git and `plain
s` in tsgit (the pulls included; `keep` is their only other difference). That is the R-1413 edge,
traced to `checkoutDirection` in "The folded attributes fix". With the writer edit, this fix and
the attributes fix together, the four consumers match git on the whole state under `* filter=x`.

What git does at the start, pinned:

- A `pre-rebase` hook that reads `git ls-files --debug keep` sees the touched mtime
  (`1893452400:0`, was `1797679664:…`). git has written the refreshed stat data before the hook
  runs: `require_clean_work_tree` refreshes the index and writes it back.
- It writes it back when it refuses, too. With `keep` drifted and `a` edited, `rebase -r onto`,
  `rebase onto`, `rebase -i onto` and `pull --rebase=merges` exit 1 or 128 (`Please commit or stash
  them.`). Then `git diff-files --name-only` lists `a` only; before the command it listed `a` and
  `keep`. `diff-files` reads stat data and writes nothing (it lists the same twice in a row).

So the rule: **every rebase flavour and a rebasing pull refresh the index stat data in their
clean-tree check and write it back, before they refuse or go on. A later reset step then finds an
unchanged file up to date and leaves its bytes, even when the new base converts it differently.**

**Classification** (proof: the probe scripts `seed.sh`, `run.sh`, `all.sh`, `hook.sh`,
`refuse.sh`, `refuse2.sh`, `p2.sh`, `p3.sh` and the vitest runners, kept in the session scratch
directory):

| Cell | git 2.56.1 | tsgit at cfb53d39 | Class | Impact |
|---|---|---|---|---|
| `rebase -r`, recreated merge, drifted, × 4 conversions (matrix A) | keeps the bytes | rewrites | confirmed | wrong-result |
| `rebase -r, at a pick` × eol, filter (matrix B) | keeps | rewrites | confirmed | wrong-result |
| pull `--rebase=merges` × eol, filter (matrix B) | keeps | rewrites | confirmed | wrong-result |
| the occupant-matrix cell, consumer 6 × rdc | keeps | rewrites | confirmed | wrong-result |
| refusal, drifted `keep` + edited `a`: `rebase -r`, `rebase`, `rebase -i` | `diff-files`: `a` | `diff-files`: `a keep` (index not written) | confirmed | edge |
| refusal, pull `--rebase=merges` | `diff-files`: `a` | same function (`pull.ts:303` → `assertCleanWorkTree`); its row goes red first | confirmed on the git side | edge |
| `rebase -r --continue` after a stop at `pick two`, `keep` drifted, then `reset onto`, eol | keeps | keeps | already-matches | none |
| `rebase -r --autostash`, drifted, eol | keeps | keeps | already-matches | none |
| `stash push`, drifted, `core.autocrlf=true` | keeps | keeps | already-matches | none |
| refusal with `index.lock` held, `rebase -r` | refuses, no write (`diff-files`: `a keep`), lock kept | the same | already-matches | none |
| `reset --hard`, `checkout --detach`, `merge`, plain `rebase` (matrix A) | | | already-matches | none |

Every confirmed cell has the one cause and the one fix. The probes found one more divergence with
another cause, the `s` cell; R-1413 folds it, and it is designed in "The folded attributes fix".

**The fix.** The clean-tree check keeps the refreshed entries and writes them back under an
optional index lock, as `status` already does with `updateIndexIfAble`
(`src/application/commands/status.ts:481`):

```ts
// clean-work-tree.ts
interface UnstagedScan {
  readonly dirty: ReadonlyArray<FilePath>;
  readonly refreshed: ReadonlyArray<IndexEntry>;
  readonly verified: IsVerified;           // the paths found unchanged, for the racy smudge
}
const scanUnstaged = async (ctx, stage0, indexMtime): Promise<UnstagedScan> => …  // was unstagedDirty

export const cleanWorkTreePreflight = async (ctx, headTree): Promise<WorkTreePreflight> => {
  const lock = await acquireOptionalIndexLock(ctx);  // held elsewhere -> undefined, no write
  try {
    const index = await readIndex(ctx);
    // … staged and unmerged checks as today …
    const unstaged = await scanUnstaged(ctx, stage0, index.indexMtime);
    await updateIndexIfAble(lock, index, unstaged.refreshed, unstaged.verified); // before refusing, as git
    refuseDirtyWorkTree([...unmerged, ...refused, ...unstaged.dirty]);
    return { modes, carried: carriedPast(headFlat, stage0, refused) };
  } finally {
    await lock?.release();
  }
};
```

- `updateIndexIfAble` writes when an entry was refreshed or the index has a racy timestamp, and
  only releases otherwise: git's `repo_update_index_if_able` rule, which `status` already follows.
  It moves to `src/application/commands/internal/refresh-index.ts`, beside
  `refreshAndWriteIndex`, with the signature `(lock: IndexLock | undefined, index, refreshed,
  verified)`; `status` and the clean-tree check both call it (R-1411).
- `unstagedChangePaths` (the `--continue` check, `rebase.ts:1496`) reads `scanUnstaged(…).dirty`
  and writes nothing, as today: that path already matches.
- `assertCleanWorkTree` (pull's check) is `cleanWorkTreePreflight`, so the pull gets the fix with no
  edit of its own. pull then runs the check a second time through `rebaseRun`, as git's pull and
  rebase each do.
- The optional lock is released before the checkout of `onto` takes the index lock.
- No new refusal, no new error code, no type change: `WorkTreePreflight` and every public signature
  stay. A held lock logs today's `REFRESH_SKIPPED` warning through `ctx.logger`, as `status` does.

**Spike.** A copy of the base source with only this edit ran matrix A (40 of 40 match), matrix B
(every cell), the refusal cell (`diff-files`: `a`, as git) and the pinned cell (consumer 6 × rdc: no difference). Together with the writer edit,
the four rebase consumers matched on all 172 cells.

**Performance.** No blob read, no conversion and no `lstat` per file is added: `compareAndRefresh`
already returns the refreshed entry, and the check only keeps it. Each run adds one
`writeExclusive` of `index.lock` and its removal. It writes the index once when an entry drifted or
the index is racy, which is the write git does. On a drifted tree, that write saves the reset
step's rewrite of every drifted file. It ships with no bench row (R-1410).

### The folded attributes fix: read a carried `.gitattributes` from the index (R-1413)

**Trace.** A copy of the base source with a trace on `buildAttributeProvider` re-ran the R-1413
cell (`rebase` and `rebase -r, at a pick`, the upstream bringing `* filter=x`). A clean pick does
not reach `createMergeResultWriter`: it goes through the clean arm of `applyMergeToWorktree`.

```
pick of `s` onto the upstream (clean)
applyMergeToWorktree                       apply-merge-to-worktree.ts:465, headTree = oursTree
 └> materializeTreeJudging                 materialize-tree.ts:1134
     ├> carryHeadAgreement                 :970 -> partitionCarry :786
     │    .gitattributes, keep, up: HEAD and the target agree -> kept, out of allTarget
     │    plan.target = [s]
     └> checkoutDirection(opts, plan)      :431
          index-first over attributeBlobLookup([...plan.target, ...plan.excluded])
          lookup('.gitattributes') = undefined          (trace: `index-first None`)
          -> falls back to the work-tree copy: `* FILTER=X`, no attribute named `filter`
          -> s written as the blob holds it: `plain s`
git 2.56.1: reads `.gitattributes` from the result index, which holds `* filter=x` -> `plain S`
```

The traced symbol is `checkoutDirection` in
`src/application/primitives/materialize-tree.ts:431` (lines 435-441, the whole-tree branch). Its
comment states git's rule ("every other checkout reads the result index first"), but its lookup
holds only the entries the write touches, not the result index. The entries `carryHeadAgreement`
keeps (the paths HEAD and the target agree on) are in the result index too:
`assembleIndexEntries` puts them back after the write. The conflict stop does not share the defect:
`createMergeResultWriter` builds its lookup from every outcome, `unchanged` included
(`resultAttributeLookup`, `apply-merge-to-worktree.ts:327`). A forced write (`reset --hard`, a
forced checkout) passes no `headTree`, keeps nothing, and is not affected.

The previous draft's note that the two pulls "also differ outside `keep`" is the same cell: on the
whole state, `pull --rebase` and pull `--rebase=merges` differ on `s` (`plain S` against `plain s`)
and, for the second, on `keep` (the R-1409 cause). No third field differs.

**git's rule, pinned.** Real git 2.56.1, scrubbed `GIT_*`, `HOME` isolated, signing off. Seed per
conversion and mode: `main` holds `.gitattributes`, `c` and `keep` (contents no conversion alters,
so only `s` can show a difference); `b` adds `s` = `s $Id$\n`; `cf` adds `s` and changes `c`
against `work`; `u` adds `up`; `t` adds `s`; `work` adds then deletes `s` and changes `c` and
`keep`; a stash adds `s`. Conversions: `* filter=x` (`smudge = tr a-z A-Z`), `* text eol=crlf`,
`* ident`. Modes, the disagreement set up after the start branch is checked out:

| Mode | Index copy of `.gitattributes` | Work-tree copy | Natural? |
|---|---|---|---|
| drops | the rule | `# none` (unstaged edit) | yes |
| adds | `# none` | the rule (unstaged edit) | yes |
| deleted | the rule | removed (unstaged deletion) | yes |
| self-smudged (filter only) | `* filter=x` | `* FILTER=X`, as the checkout smudged it | no: needs a filter that rewrites its own file |
| incoming (control) | the incoming commit changes `.gitattributes` and adds `s` in the same operation | the old copy | yes |
| incoming drop (control) | the incoming commit drops the rule and adds `s` | the old copy | yes |

Commands, from `work` unless named: `checkout b`; `reset --hard b`; `merge b`; `merge cf` (stops
on `c`); `cherry-pick b`; `cherry-pick cf` (stops); `revert HEAD` (brings `s` back); `stash
apply`; `stash pop`; `pull --no-rebase . b`; from `t`: `rebase u`, `rebase -r u`, `rebase -i u`,
`pull --rebase . u`. 13 seeds × 14 commands = 182 git cells, plus deleted × 3 conversions × 5
commands = 15. tsgit ran the same cells for every command except `pull`, `rebase -i` and pull
`--rebase` (no standalone runner: no transport, no generated todo): 158 cells, at cfb53d39 and
with the spike fix.

`s` after the command, git 2.56.1 (`S` = smudged, `crlf` = `\r\n`, `Id` = `$Id: <oid> $`, `raw` =
as the blob holds it):

| Command | drops, deleted, self-smudged | adds | incoming | incoming drop |
|---|---|---|---|---|
| checkout, merge, cherry-pick, revert, stash apply, stash pop, pull | converted | raw | converted | raw |
| `reset --hard` | converted | raw | converted | raw |
| merge, cherry-pick stopping on a conflict | converted | raw | converted | raw |
| rebase, `rebase -r`, `rebase -i`, pull `--rebase` | refuse, rc 1 (pull: 128): unstaged changes | refuse | converted | raw |

`revert` in the incoming modes is n/a (its `.gitattributes` does not change). Three cells are
artifacts and say nothing about the rule: under `* filter=x`, incoming drop makes git's merge,
pull, cherry-pick and the rebases stop on a conflict in `.gitattributes` itself, in both tools;
and the self-smudged rebase refuses in both tools when `.gitattributes` is racy, because the
check-in hashes the work-tree copy under work-tree attributes, where `* FILTER=X` names no filter.
In the R-1413 cell the self-smudged copy is written by the rebase's own checkout of the upstream,
so the start is clean and the pick runs.

So the rule: **every writing command reads `.gitattributes` from the index it is producing; the
work-tree copy does not decide while the index holds one.** That holds for a `.gitattributes` the
operation changes and for one HEAD and the target agree on, at a clean write and at a conflict
stop. A rebase refuses an edited or deleted copy as an unstaged change; only a copy that is
stat-clean yet different (the self-smudged one) reaches its picks. Two steps keep git's check-in
order instead, the work tree first: a path restore (`checkout -- <path>`), and the checkout of a
skip-worktree path a clean stash apply changed. Both are pinned below ("Sibling attribute
providers" and R-1417).

**tsgit at cfb53d39, the same cells.**

| Cells | tsgit | Class | Impact |
|---|---|---|---|
| drops, adds × 3 conversions × checkout, merge, cherry-pick, revert, stash apply, stash pop (36) | `s` converted by the work-tree copy | confirmed | wrong-result |
| deleted × 3 conversions × checkout, merge, cherry-pick, revert, stash apply (15) | `s` left raw | confirmed | wrong-result |
| self-smudged × the same 6 commands (6) | `s` raw | confirmed | wrong-result |
| incoming `* filter=x` × `rebase`, `rebase -r` (2): the R-1413 cell | `s` raw | confirmed | wrong-result |
| matrix B filter, whole state: `rebase`, `rebase -r, at a pick`, pull `--rebase`, pull `--rebase=merges` (4) | `s` raw | confirmed | wrong-result |
| `pull` (merge) × drops, adds, deleted, self-smudged | not run standalone; same write as merge (`attemptNonConflictTree`) | confirmed on the git side; its rows go red first | wrong-result |
| `rebase -i` × the R-1413 shape | not run standalone; same pick write as `rebase` | confirmed on the git side; its row goes red first | wrong-result |
| conflict stops, `reset --hard`, incoming and incoming drop except the R-1413 cell, the rebase refusals | as git | already-matches | none |

Every divergent cell differs on `s` alone: the index, HEAD and every other file match. No data is
lost: the blob is right and a later checkout of `s` writes git's bytes. A natural setup reaches it:
an unstaged edit or deletion of `.gitattributes`, then a branch switch, a clean merge or pull, a
cherry-pick, a revert or a stash apply that writes a file. So the impact tag is wrong-result, not
edge. All 59 standalone cells and the 4 harness cells share one cause and one fix.

**The fix.** The whole-tree branch of `checkoutDirection` builds its lookup over the result index:
the entries it writes, the excluded ones, and the carried ones.

```ts
// materialize-tree.ts
const checkoutDirection = (
  opts: MaterializeTreeOpts,
  plan: MaterializePlan,
  carried: ReadonlyArray<IndexEntry>,          // new: what carryHeadAgreement keeps
): AttributeDirection => {
  const { paths } = opts;
  if (paths === undefined) {
    return {
      kind: 'index-first',
      index: attributeBlobLookup([...plan.target, ...plan.excluded, ...carried]),
    };
  }
  // … the path-restore branch, unchanged …
};
// in materializeTreeJudging
    checkoutDirection(opts, plan, carried),
```

- `carried` is `carryHeadAgreement`'s `carried` (the kept stage-0 entries plus the surfaced ones),
  the same list `assembleIndexEntries` puts back. It is disjoint from `plan.target`, so the `Map`
  built by `attributeBlobMap` sees each path once. With no `headTree`, `carried` is empty and the
  lookup is today's.
- The comment of `checkoutDirection` stays true as written; no comment change is needed.
- `checkoutDirection` is private. No exported signature, type, refusal or error code changes.
- Not touched: `attributeBlobLookup`, `buildAttributeProvider`, the parser and the matcher. The
  fix chooses which entries feed the lookup; it does not change how a rule matches.

**Consumers whose observable behaviour changes** (every caller that passes `headTree`):

| Path | Commands |
|---|---|
| `materializeSwitch` (`commands/checkout.ts:424`, unforced) | checkout and switch of a branch or commit |
| `attemptNonConflictTree` (`commands/internal/merge-worktree-write.ts:82`) | every clean ending of merge (true merge, fast-forward, over a virtual base), pull (merge), octopus |
| `applyMergeToWorktree`, clean arm (`primitives/apply-merge-to-worktree.ts:465`) | cherry-pick, revert, stash apply and pop, every rebase pick (rebase, `-r`, `-i`, pull `--rebase`, pull `--rebase=merges`), a recreated merge |
| `attemptCheckoutWorktreeToCommit` (`commands/internal/reset-worktree.ts:150`) | the rebase's checkout of the upstream |

The change shows only where the work-tree `.gitattributes` differs from the index copy of a path
HEAD and the target agree on. Elsewhere both lookups find the same rules. Not affected: forced
checkout, `reset` in every mode, `merge --abort`, `worktree add`
(`materializeTree` with no `headTree`), the conflict writers.

**Spike.** A copy of the base source with only this edit: 158 of 158 standalone cells match git on
`s`, every other file and the index (59 red at cfb53d39). With the writer edit and the rebase fix
too, the four rebasing consumers of matrix B match git on the whole state under `* filter=x`. The
existing `materialize-tree*.test.ts`, `apply-merge-to-worktree.test.ts`,
`eol-conversion-interop.test.ts` and `filter-clean-smudge-interop.test.ts` pass unchanged (538 of
538).

**Performance.** No blob read, no attribute parse and no `lstat` is added per written file: the
provider still reads each directory's `.gitattributes` once, now from a blob where it read a file.
The one new cost is the `isAttributesPath` test over each carried entry while the lookup is built,
once per call. Measured in isolation: 0.76 ms median for 100,000 entries (Node, this machine). The
same function already makes several passes of that size over the carried entries
(`partitionCarry`, `keysOf`, `indexWithout`). git finds the file by a search of its index, with no
pass. It ships with no bench row (R-1416).

**Return shape.** No new refusal, error code or type: the fix changes work-tree bytes only. Under
D-6 it is not breaking: `fix(checkout):`, no `!`.

**Sibling attribute providers (lesson 038).** `checkoutDirection` is not the only caller of
`buildAttributeProvider` that picks a store order. Each sibling was probed against git 2.56.1 and
tsgit at the base, with the work-tree and index copies of `.gitattributes` disagreeing (index has
the rule and the work tree drops it; the work tree adds it; the work-tree copy deleted):

| Provider | Direction today | git's order, pinned | Cells | Class |
|---|---|---|---|---|
| `checkoutDirection`, whole-tree branch (`materialize-tree.ts:431`) | `index-first` over the written entries | the result index first | this section | confirmed, folded (R-1413) |
| `checkoutDirection`, path-restore branch (`paths !== undefined`) | `worktree-first` | the work tree first, the index as fallback: `checkout -- f` under index `* text eol=crlf` writes `a\n` when the work tree drops the rule, `a\r\n` when it adds it or is deleted | 4 (drops, adds, deleted, control) | already-matches. Already pinned by `eol-conversion-interop.test.ts`, describes `When f.txt is restored with index eol=crlf and work tree eol=lf` and `When the work tree .gitattributes is deleted and f.txt is restored` |
| `untrackedWriter` (`stash.ts`, near 1163-1175), the untracked restore | `index-first` over the stash's untracked tree only | the work-tree copy only | 3 | already-matches: the lookup holds no tracked `.gitattributes`, so it falls through to the work tree as git does. Not probed: an untracked set that itself holds a `.gitattributes` (how to prove: `stash push -u` of an untracked `.gitattributes` = `* text eol=crlf` beside an untracked file it converts, then `stash apply`, compared with git) |
| `buildContentMerger`, `merge=union` and `conflict-marker-size` (`build-content-merger.ts`, near 212) | none (work tree only) | the work-tree copy only, in merge, cherry-pick and stash apply | 21 (`* merge=union` and `* conflict-marker-size=20` × the 3 modes, plus a union cell with no index copy, × the 3 commands) | already-matches |
| `buildNormalizer`, `-X renormalize` (`build-content-merger.ts:86`) | `index-first` over `renormalizeAttributeLookup` (the root file of the three trees, merge-ort's pick) | the trees' copy first; the work-tree copy only when no tree holds one | 6 (below) | already-matches |
| `checkOutSkippedChanges` (`check-out-skipped-changes.ts:21-28`) | `index-first` over the merged index | the work tree first, the merged index as fallback | next section | confirmed, folded (R-1417) |

The `-X renormalize` cells: `f` = `a\r\nb\r\nc\r\n` at the base; `main` writes `A\nb\nc\n`; `side`
writes `a\r\nb\r\nC\r\n`; `merge -X renormalize side` from `main`. A clean result (`A\nb\nC\n`)
means `* text=auto` governed; a conflict means it did not.

| Trees' copy | Work-tree copy | git 2.56.1 | tsgit at the base |
|---|---|---|---|
| none tracked | none | conflict, rc 1 | same |
| none tracked | `* text=auto` (untracked) | clean | same |
| `main` holds `* text=auto` | `# none` | clean | same |
| `main` holds `* text=auto` | deleted | clean | same |
| `main` holds `* text=auto` | the same | clean | same |
| `main` holds `# none` | `* text=auto` | conflict, rc 1 | same |

### The folded skipped-changes fix: work tree first (R-1417)

**Trace.** A clean `stash apply` without `--index` ends in `settleCleanIndex`
(`src/application/commands/stash.ts:1501`), which calls `checkOutSkippedChanges(ctx,
newIndexEntries, currentIndex.entries)` (`:1512`). git's matching step is
`unstage_changes_unless_new` step 2: a path the merge changed but left skip-worktree is checked out
with `checkout_entry`, which reads attributes in git's default (check-in) direction.

```
settleCleanIndex                          stash.ts:1501
 └> checkOutSkippedChanges                commands/internal/check-out-skipped-changes.ts:51
     └> createWriter(ctx, merged)         :21
          buildAttributeProvider(ctx, { kind: 'index-first', index: attributeBlobLookup(merged) })   :24
          -> the merged index copy wins; the work-tree copy only where the index has none
git 2.56.1: the work-tree copy wins; the index copy only where the work tree has none
```

The traced symbol is `createWriter` in
`src/application/commands/internal/check-out-skipped-changes.ts:21-28`, line 24. The order git
uses is an existing kind: `worktree-first` in `AttributeDirection`
(`src/application/primitives/internal/read-gitattributes.ts:147-150`), which `dirReaderFor`
maps to `firstOf(workTreeDirReader, indexDirReader(index))`. It already serves the path-restore
branch of `checkoutDirection` and `buildCheckinAttributeProvider`. No new kind, no type change.

The same call is reached by every autostash apply: `applyAutostash` (`stash.ts:1367`) runs
`applyStashCommit` and so `settleIndex` → `settleCleanIndex`. Its callers are
`rebase --autostash` (`rebase.ts`), `merge --autostash` through `applyMergeAutostash` (`commit.ts`,
`merge.ts`) and `merge --abort` (`abort-merge.ts`).

**git's rule, pinned.** Real git 2.56.1, scrubbed `GIT_*`, `HOME` isolated, signing off. Seed per
cell: `.gitattributes`, `keep` = `keep\n` and `p` = `x $Id$\n` committed; `p` changed to
`y $Id$\n` and stashed (`stash push`); `update-index --skip-worktree p`; `rm p`; then the mode;
`update-index -q --refresh`; then `stash apply` or `stash pop`. `filter.x.smudge = tr a-z A-Z`
in the repository config. Conversions: `* text eol=crlf`, `* ident`, `p filter=x` (named path),
`* filter=x` (every path, `.gitattributes` included). Modes:

| Mode | Index copy | Work-tree copy |
|---|---|---|
| drops | the rule | `# none` (unstaged edit) |
| adds | `# none` | the rule (unstaged edit) |
| deleted | the rule | removed (unstaged deletion) |
| control | the rule | the same |
| stash adds | `# none`; the stash changes it to the rule together with `p` | as committed |
| stash drops | the rule; the stash changes it to `# none` together with `p` | as committed |

`p` after the command, git 2.56.1 (`S` = smudged `Y $ID$\n`, `crlf` = `y $Id$\r\n`, `Id` =
`y $Id: <oid> $\n`, `raw` = `y $Id$\n`), the same for `stash apply` and `stash pop`:

| Conversion | drops | adds | deleted | control | stash adds | stash drops |
|---|---|---|---|---|---|---|
| `* text eol=crlf` | raw | crlf | crlf | crlf | crlf | raw |
| `* ident` | raw | Id | Id | Id | Id | raw |
| `p filter=x` | raw | S | S | S | S | raw |
| `* filter=x` | raw | S | S | S | raw | refuse, rc 128 |

So the rule: **the checkout of a skip-worktree path that a stash apply changed reads each
directory's `.gitattributes` from the work tree first, and from the merged index only where the
work tree holds none. A `.gitattributes` the stash itself changes reaches it through the copy the
apply's merge has just written.** Two `* filter=x` cells follow from that and are not a second
rule: under stash adds, the merge writes `.gitattributes` through its own new rule, so the work
tree holds `* FILTER=X`, which names no filter, and `p` stays raw (the self-smudged copy of
R-1413). Under stash drops, the stash push's reset smudged `.gitattributes` to `* FILTER=X`, so
the start is dirty and both tools refuse with `STASH_APPLY_WOULD_OVERWRITE { paths:
['.gitattributes'] }`: that cell never reaches the step.

An autostash cannot carry an unstaged disagreement to the step: the edit or deletion is part of
the autostash itself and comes back with it. Two cells pin that, from `main` with a staged
`p` = `y $Id$\n`, `p` skip-worktree and absent, and an upstream `u` that adds a file; each runs
`merge --autostash u` and `rebase --autostash u`:

| Mode | git 2.56.1 | tsgit at the base |
|---|---|---|
| drops under `* text eol=crlf` (the autostash takes the work-tree edit) | raw, `.gitattributes` = `# none` | same |
| the staged change also sets `.gitattributes` to `* filter=x` | raw, `.gitattributes` = `* FILTER=X` | `S`: diverges |

**tsgit at the base, the same cells.**

| Cells | tsgit | Class | Impact |
|---|---|---|---|
| drops, adds × 4 conversions × stash apply, stash pop (16) | `p` converted by the index copy | confirmed | wrong-result |
| stash adds × `* filter=x` × stash apply, stash pop (2) | `p` smudged by the merged index copy | confirmed | wrong-result |
| the self-smudged autostash × `merge --autostash`, `rebase --autostash` (2) | `S` | confirmed | wrong-result |
| deleted, control × 4 conversions; stash adds and stash drops × the other three conversions; × stash apply, stash pop (28) | as git | already-matches | none |
| stash drops × `* filter=x` × stash apply, stash pop (2) | the same refusal | already-matches; does not reach the step | none |
| drops autostash × `merge --autostash`, `rebase --autostash` (2) | as git | already-matches | none |

These classes cover `p` alone. On `ls-files -s -v` (stages, ids, the cleared skip-worktree bit),
`.gitattributes`, `keep` and the stash list every cell matches. Every reaching cell (all but the
two refusals) also lacks git's `p.stash.<random>` side copy: that is R-1421's divergence, designed
in the next section, and not counted in this table. No data is lost: the blob is
right and a later checkout writes git's bytes. The setup is rarer than the carried case (a
skip-worktree path, a stash that changes it, and a disagreeing `.gitattributes`), but each part is
ordinary sparse-checkout use, so the tag stays wrong-result.

**Spike.** A scratch copy of the base `src/` with only line 24 edited to `kind: 'worktree-first'`:
52 of 52 cells match git on `ls-files -s -v`, `.gitattributes`, `keep` and the stash list (20 red
at the base). That comparison did not list every work-tree file, so it did not see git's side copy:
on every file, 0 of the 50 reaching cells match with this edit alone (only the 2 refusals do).
With the side copy of the next section added, the 48 stash cells match on every file; the 4
autostash cells were not spiked (the "Spike" paragraph there). The fix needs neither the writer rule, the attributes fix nor the rebase fix.

**The fix.**

```ts
// check-out-skipped-changes.ts
const createWriter = (ctx: Context, merged: ReadonlyArray<IndexEntry>): WorkingTreeWriter =>
  createWorkingTreeWriter(ctx, {
    provider: lazily(() =>
      buildAttributeProvider(ctx, { kind: 'worktree-first', index: attributeBlobLookup(merged) }),
    ),
    settings: lazily(() => readEolSettings(ctx)),
    limiter: limiterFor(ctx, 'cpuBound'),
  });
```

- One literal changes. `merged` stays the fallback lookup: it is the index the step produces, and
  git's fallback is the index in memory at that point.
- The doc comment of `checkOutSkippedChanges` names git's step and stays true. A why-comment on the
  direction is not needed: the kind's name says it, and the rows pin it.
- `checkOutSkippedChanges` keeps its signature; `createWriter` is private. No exported signature,
  type, refusal or error code changes. `reports/api.json` is untouched.

**Performance.** No pass, read or `lstat` is added per entry. The provider is still built lazily,
only when a skipped change is written, and still reads each directory's `.gitattributes` once; it
now tries the work-tree file before the blob, where it tried the blob first. The path runs only
when a stash apply changes a skip-worktree path, never on a hot path. No bench row: D-7's
counter-case (no per-entry work, once per command run) applies.

**Return shape.** Work-tree bytes only. Under D-6 it is not breaking: `fix(stash):`, no `!`.

### The folded side copy (R-1421)

```
git 2.56.1, stash apply, p skip-worktree and absent, sparse checkout off
  merge (ort checkout)   writes p        under the merged index's attributes   p = y\r\n
  unstage step 2         lstat(p) ok -> mkstemp("p.stash.XXXXXX") -> rename(p, p.stash.wt57d4)
  checkout_entry         writes p        under the work tree's attributes      p = y\n
  result                 p = y\n, p.stash.wt57d4 = y\r\n (untracked), bit cleared
tsgit at the base
  merge                  leaves p alone (the bit migrated)
  checkOutSkippedChanges writes p once                                         p = y\r\n
```

**git's rule, pinned by probe.** git 2.56.1, scrubbed `GIT_*`, `HOME` isolated. When a clean stash
apply without `--index` checks out a skip-worktree path the stash changed, and sparse checkout is
off, git's merge has already written the path (the hand-set bit migrated, the file was written
anyway). Before the checkout, git moves that file to `<path>.stash.<6 characters>` and only then
writes the path again. So the side copy holds the entry written under the merged index's
attributes (`index-first` over the merged index: the base tsgit's bytes for `p`), with the entry's
type and mode: a plain file 644, an executable 755, a symbolic link a link. The name is the path,
`.stash.`, then 6 characters drawn from `[A-Za-z0-9]`: 400 of 400 sampled names had 6 characters,
and together they used all 62. The name avoids every file and directory already there (`mkstemp`).
The side copy sits beside the path, in a parent the merge created if need be. Under sparse checkout
the merge writes no path outside the patterns, so no side copy is made. A path inside the patterns
loses its bit in the merge and never reaches the step. `stash apply` and `stash pop` print
`WARNING: Untracked file in way of tracked file!  Renaming\n            <path> -> <side copy>\n         to make room.\n`
on stdout. The 15 autostash consumers print nothing: the side copy is made silently.

Cells (each × `stash apply` and `stash pop`, same outcome for both; `S` = `y` smudged to `Y`):

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| (a) `p` absent, no attributes | `p` = `y\n`; `p.stash.R` = `y\n` | `p` = `y\n`, no side copy | confirmed | wrong-result |
| (a) index `* text eol=crlf`, work tree `# none` | `p` LF; side copy CRLF | `p` CRLF, none | confirmed (also R-1417) | wrong-result |
| (a) both copies `* text eol=crlf` | `p` CRLF; side copy CRLF | `p` CRLF, none | confirmed | wrong-result |
| (a) index `* ident`, work tree `# none` | `p` raw; side copy `$Id: <blob> $` | `p` expanded, none | confirmed (also R-1417) | wrong-result |
| (a) index `# none`, work tree `* ident` | `p` expanded; side copy raw | `p` raw, none | confirmed (also R-1417) | wrong-result |
| (a) index `p filter=x`, work tree `# none` | `p` raw; side copy `S` | `p` `S`, none | confirmed (also R-1417) | wrong-result |
| (a) the stash adds `p filter=x` | `p` `S`; side copy `S` | `p` `S`, none | confirmed | wrong-result |
| (b) `p` present and clean, bit set after a refresh | `p` = `y`; side copy = `y` (the merged bytes, not the old `x`) | `p` = `y`, none | confirmed (the ledger entry) | wrong-result |
| (b) the same, `p` executable | side copy 755 | none | confirmed | wrong-result |
| (b) the same, `p` a symlink `-> x`, stash `-> y` | side copy a link `-> y` | none | confirmed | wrong-result |
| (b) present, the bit set before a copy (stat stale) | rc 128, "would be overwritten by merge" | `STASH_APPLY_WOULD_OVERWRITE` `p` | already-matches | none |
| (b) present clean, index `eol=crlf`, work tree `# none` | rc 128, same refusal | same | already-matches | none |
| (c) present with other content (644 and 755) | rc 128, same refusal | same | already-matches | none |
| (d) `p` absent, a symlink entry | side copy a link `-> y` | none | confirmed | wrong-result |
| (d) `p` absent, executable entry | side copy 755 `y` | none | confirmed | wrong-result |
| (d) the stash changes only the mode to 755 | side copy 755 `x` | none | confirmed | wrong-result |
| (d) a directory with an untracked file at `p`; a symlink at `p` | rc 128, same refusal | same | already-matches | none |
| (d) a gitlink entry | `stash push` records no gitlink change without a checked-out submodule | n/a | not-expressible | none |
| (e) cone and non-cone, `s/p` outside the patterns, absent | `s/p` = `y`, bit cleared, no side copy | same | already-matches | none |
| (e) cone, `sparse.expectFilesOutsideOfPatterns=true` | same | same | already-matches | none |
| (e) patterns written by hand, `s/p` present without the bit | `s/p` removed and not rewritten, bit cleared, no side copy | same | already-matches | none |
| (e) a hand-set bit on a path inside the patterns | the merge writes `p` and clears the bit; no side copy | same | already-matches | none |
| (e) the same, index `eol=crlf`, work tree `# none` | `p` = `y\r\n` | `p` = `y\n` | confirmed, not this step: the attributes fix's two-way write (R-1414) | wrong-result |
| (f) `p.stash.AAAAAA`, a directory `p.stash.BBBBBB/` and `p.stash` planted | planted names untouched; one new side copy | none | confirmed | wrong-result |
| (f) `d/` read-only, `d/p` skipped | rc 128, `unable to create file d/p: Permission denied` (the merge's write fails before the step) | `PERMISSION_DENIED`, same state | already-matches | none |
| (g) `p` and `q` skipped and changed | two side copies | none | confirmed | wrong-result |
| (g) `d/e/p`, parents present; parents removed | `d/e/p.stash.R`; parents recreated | none | confirmed | wrong-result |
| (h) the 15 autostash consumers × {eol drops, staged filter} (30) | a side copy in all 30 (`y $Id$` and `Y $ID$`), no warning printed | none | confirmed | wrong-result |
| (h) the R-1417 matrix (48) | a side copy in the 46 reaching cells; the 2 refusals make none | none | 46 confirmed, 2 already-matches | wrong-result |
| (i) the stash leaves `p` unchanged | no side copy, `p` absent, bit kept | same | already-matches | none |
| (i) the apply stops on a conflict elsewhere | no side copy; `p` written, bit kept (`S`) | no side copy; bit cleared (`H`) | already-matches on the side copy; the bit is folded (R-1428, "The folded conflict-stop bit") | wrong-result |
| (i) `stash apply --index` (apply only) | no side copy; `p` written, bit cleared | no side copy; bit kept (`S`) | already-matches on the side copy; the bit is folded (R-1428, "The folded `--index` bit") | wrong-result |

Totals: 110 confirmed (17 new stash cells × 2 commands, 46 matrix cells, 30 autostash cells), 33
already-matches, 2 not-expressible, 0 premise-wrong. The 2 inside-pattern `eol` cells are confirmed
divergences of the attributes fix's seam, not of this step (candidate 25). No cell loses data: the
side copy only ever holds the stashed entry, and `p` holds it too. The tag stays wrong-result: an
untracked file git leaves is missing.

**The existing comment, by probe.** `checkOutSkippedChanges` says of a present entry the merge
hid: "git's merge already removed the file … so settling writes nothing". Cell (b) does not test
it: there the bit was set before the merge. Cell (e), patterns written by hand with `s/p` present
and no bit, does: git removes `s/p`, does not rewrite it, clears the bit and makes no side copy.
The comment is confirmed; tsgit matches; the move-aside never runs on that branch.

**Trace.**

```
settleCleanIndex                              stash.ts:1501
 └> checkOutSkippedChanges(ctx, merged, before)          check-out-skipped-changes.ts:51
      per changed skipped entry, not hidden-present:
        today:  writer.writeBlob(path)        index-first today; worktree-first after R-1417
        after:  setAside(path, entry)         sparse checkout off only
                  mergeWriter.writeBlob(path) index-first over merged: git's merge write
                  lstat(path)                 FILE_NOT_FOUND -> nothing to move
                  stageTempFile(`${abs}.stash.`, empty)   exclusive create, retried on FILE_EXISTS
                  fs.rename(abs, aside)       the side copy keeps the file's type and mode
                writer.writeBlob(path)        the checkout write
```

- tsgit's merge never writes a skip-worktree path: `keepsSkipWorktree`
  (`src/application/primitives/materialize-tree.ts:251`) migrates a hand-set bit only when sparse
  checkout is off, and then the entry is left unwritten. So the step replays git's merge write
  itself before it moves the file. Under sparse checkout every skipped entry in `merged` was marked
  by the patterns, which git's merge does not write either: no side copy.
- The name source exists: `stageTempFile(ctx, stem, data, leaf?)`
  (`src/application/primitives/internal/stage-temp-file.ts:65`) is git's `mks_tempfile`. It uses
  the same 62 characters and 6 draws (`SUFFIX_ALPHABET`, `SUFFIX_LENGTH`) and an exclusive
  `fs.writeExclusive`. It draws again on `FILE_EXISTS`, up to 8 times, then refuses `FILE_EXISTS`
  naming the template. It lives in the application layer and draws with `Math.random`, as
  `fetch-pack.ts` and `reftable-transaction.ts` do; the domain stays free of it. Tests make it
  deterministic with `vi.spyOn(Math, 'random')`, as `stage-temp-file.test.ts` does.
- The move is `FileSystem.rename` (`src/ports/file-system.ts:241`). A file or a symlink renamed over
  the empty reserved file replaces it on node and memory, as git's `rename(2)` over its `mkstemp`
  file does. A directory source refusing `NOT_A_DIRECTORY` (git: `die("Failed to move")`) is
  reachable only through a gitlink, which is not expressible (cell d).

**The fix** (R-1423 to R-1426; the reporting as R-1422 settles it).

```ts
// check-out-skipped-changes.ts
export interface MovedAside {
  readonly path: FilePath;
  /** `<path>.stash.<6 characters>`, relative to the work tree. */
  readonly to: FilePath;
}

export interface CheckedOutSkipped {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly movedAside: ReadonlyArray<MovedAside>;
}

const writerWith = (ctx: Context, direction: AttributeDirection): WorkingTreeWriter => …; // today's body
const checkoutWriter = (ctx, merged) => writerWith(ctx, { kind: 'worktree-first', index: attributeBlobLookup(merged) });
const mergeWriter    = (ctx, merged) => writerWith(ctx, { kind: 'index-first',    index: attributeBlobLookup(merged) });

/** git's merge wrote a skipped path only when sparse checkout is off (the bit migrated); under sparse checkout the patterns hid it. */
const mergeWroteSkipped = async (ctx: Context): Promise<boolean> => !(await readSparseConfig(ctx)).enabled;

/** git's unstage step: the file standing at a path about to be checked out is moved to `<path>.stash.XXXXXX`. */
const setAside = async (ctx, writer, entry): Promise<MovedAside | undefined> => …;

export const checkOutSkippedChanges = async (ctx, merged, before): Promise<CheckedOutSkipped> => …;
```

- `setAside` writes the entry through `mergeWriter`, reads `ctx.fs.lstat` on the joined path
  (`joinPath(requireWorkTree(ctx, 'stash apply'), path)`), returns `undefined` on `FILE_NOT_FOUND`
  (the writer wrote nothing: a path whose bytes are not UTF-8), and rethrows any other failure.
  Then it reserves ``stageTempFile(ctx, `${full}.stash.`, EMPTY)``, renames, and returns the
  relative pair. git reads `lstat` the same way; tsgit rethrows where git would skip, so no failure
  is swallowed.
- `mergeWroteSkipped` is read once per call, lazily (`lazily`), and only when a changed skipped
  entry is written. `readSparseConfig` reads config only: no pattern file, and none of the
  non-cone warning that `loadSparseMatcher` logs, which the merge has already logged once.
- Each writer keeps its own lazy provider, so the merged blobs and the work-tree `.gitattributes`
  are each read once per call.
- `settleCleanIndex` destructures `{ entries, movedAside }` and returns `movedAside`. `settleIndex`'s
  clean arm becomes `{ kind: 'clean', movedAside }`, and `reportApply`'s `applied` arm spreads
  `movedAside` only when it is not empty, as `reportOf` does for `untrackedNotRestored`. `stashPop`
  passes it through. `applyAutostash` ignores it: git prints nothing there. `reinstateIndex` (the
  `--index` path) is untouched: git makes no side copy there.
- `stash.ts` exports the pair type as `StashMovedAside`, beside `StashConflict`, and the
  internal `MovedAside` is that type (R-1422).

**Spike.** A scratch copy of the base `src/` with line 24 at `worktree-first` and this move-aside
(a rough `setAside`, sparse test included) ran 111 stash cells: the R-1417 matrix (48) and the new
cells above (63, `stash apply --index` included). It compared every file, its type, mode and bytes,
and `ls-files -s -v`, with only the 6 random characters normalised. 106 matched git. The other 5 are
the 2 inside-pattern `eol` cells (the attributes fix's seam), the 2 conflict cells and the
`--index` cell (the skip-worktree bit, not the side copy; both folded since by R-1428). In the matrix, git's
side copy equals the base tsgit's `p` byte for byte in all 46 reaching cells, and git's `p` equals
the spike's `p`. The autostash cells were not spiked; they reach the same `applyAutostash` →
`settleCleanIndex` call. The first spike guarded on the writer's returned stat and missed the symlink
cells (a symlink write returns no stat): hence the `lstat`.

**Performance.** For each changed skipped entry, when sparse checkout is off, the step adds a
second converted write, one exclusive create, one `lstat` and one `rename`. git does the same work.
Once per call it adds one config read. The path runs only when a stash apply changes a skip-worktree
path, which is not a hot path, so D-7's trigger is not met. No bench row.

**Return shape.** An optional `movedAside` on the `applied` arm of `StashApplyResult` and
`StashPopResult` (R-1422). It is an additive optional field, so D-6 makes it `feat(stash):`, no
`!`, and `reports/api.json` changes.

### The folded conflict-stop bit (R-1428, first case)

```
seed: keep = k, p = x committed; the stash changes keep -> "k stash", p -> y; a commit changes keep -> "k main";
      update-index --skip-worktree p; rm p
git 2.56.1  stash apply   rc 1, conflict on keep   p = y written   ls-files -v: S p
tsgit       stash.apply() conflict on keep         p = y written   ls-files -v: H p
```

**git's rule, pinned by probe.** git 2.56.1, scrubbed `GIT_*`, `HOME` isolated, signing off,
`merge.conflictStyle=merge`. On a conflict stop, git's merge has already checked the result out
through `unpack_trees`: a stage-0 entry it writes over an entry that carried the skip-worktree
bit keeps the bit (`merged_entry`: "Migrate old flags over"), and with sparse checkout off the
file is written anyway. The stash's unstage step never runs on a conflict, so the bit stays. An
entry the merge does not change keeps its old entry, flags included. Under sparse checkout the
patterns decide every bit, a hand-set bit inside the patterns included. Neither tool makes a side
copy on a conflict. The rule is the merge's, not the stash's: cherry-pick, revert, a rebase pick
and a `rebase -r` merge step leave the same `S`.

Cells (each × `stash apply` and `stash pop`; `stash pop` keeps the stash on the conflict in both
tools; every cell compares every file, `ls-files -s -v` and the stash list):

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| `p` absent, the stash changes it | `p` = `y`, `S p` | `p` = `y`, `H p` | confirmed | wrong-result |
| `p` present and clean, the bit set after a refresh | `p` = `y`, `S p` | `H p` | confirmed | wrong-result |
| `p` changed and absent, `q` skipped, absent, unchanged | `S p`, `S q`, `q` absent | `H p`, `S q` | confirmed | wrong-result |
| `p` present with an edit | rc 128, would be overwritten | `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'] }` | already-matches; the bit question does not arise | none |
| `q` skipped and absent, the stash leaves it alone | `S q`, absent | same | already-matches | none |
| the conflicted path `keep` itself skipped, absent or present | stages 1 to 3, the conflict file written | same | already-matches | none |
| cone and non-cone, `s/p` outside the patterns | `s/p` not written, `S` | same | already-matches | none |
| cone and non-cone, a hand-set bit on `p` inside the patterns | `p` written, `H` | same | already-matches | none |

The other callers of the conflict stop (`applyMergeToWorktree`'s conflict arm), one cell each,
`p` skipped and absent and changed by the incoming side, a conflict on `keep`:

| Consumer | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| cherry-pick | `S p`, `p` written | `H p` | confirmed | wrong-result |
| revert | `S p` | `H p` | confirmed | wrong-result |
| rebase, the pick changes `p` | `S p` | `H p` | confirmed | wrong-result |
| `rebase -r`, the recreated merge changes `p` | `S p` | `H p` | confirmed | wrong-result |
| rebase, the onto checkout changes `p`, the pick does not | `S p` | same | already-matches | none |
| merge (`writeConflictingWorkingTree`, not this seam) | `S p` | same: `withHandSetFlags` already migrates the bit | already-matches | none |
| cherry-pick and merge without a conflict (controls) | `S p` | same | already-matches | none |

The autostash applies (`applyAutostash` → `applyStashCommit` → the same conflict arm). Seed: a
staged `p` = `y`, `p` skipped and absent, an unstaged edit of `keep`; the upstream `u` changes
`keep`. git turns a conflicted autostash apply into a stash entry (`autostash`), leaves the
conflict stages and the conflict file, writes `p` and keeps `S p`, rc 0. Which commands can end on
a conflicted autostash apply, by probe: `merge --autostash`, `rebase --autostash`,
`rebase -i --autostash`, pull `--autostash` merging and rebasing, `commit` and `merge --continue`
after a conflicted `merge --autostash`, `rebase --continue` and `rebase --skip` after a conflicted
`rebase --autostash`: 9 of them. `merge --abort`, `rebase --abort` and the up-to-date rebase cannot:
HEAD is back at the autostash's base, so the apply is clean (git sets `p` aside and clears the
bit). The rebase and merge refused after they stashed are in the same position (HEAD unchanged;
not probed separately).

| Autostash consumer | tsgit at the base | Class | Impact |
|---|---|---|---|
| `merge --autostash`, `rebase --autostash`, `rebase --continue`, `rebase --skip` | `H p`; the rest as git | confirmed | wrong-result |
| `rebase -i --autostash`, pull `--autostash` merging and rebasing | not run by the probe (its harness could not drive them); same call | predicted confirmed | wrong-result |
| `commit`, `merge --continue` after a conflicted `merge --autostash` | `STASH_APPLY_WOULD_OVERWRITE` from the autostash apply: the stash is stored, nothing applied | confirmed; a second cause, folded by R-1429 ("The folded conflict-stop stat data") | refusal mismatch |

Totals: 14 confirmed (6 stash, 4 replay consumers, 4 autostash), 20 already-matches, 0
premise-wrong, 0 not-expressible; 3 autostash consumers predicted from the shared call; 2 cells
that also need the stat fold (R-1429).

**Trace.**

```
materialiseConflict                                   apply-merge-to-worktree.ts:392
 ├> buildUnmergedIndex(outcomes, conflicts, merged)   :296  stage 0 rebuilt from the outcomes: no flags,
 │                                                          the bit set only on a path the patterns exclude (:302-304)
 ├> withConflictStopStats(ctx, unmerged, currentIndex, materialised)   stat-conflict-index.ts:21
 │      a written path: the new entry with the file's stat, no bit (:33)
 │      an unwritten path holding the same content: the prior entry, flags included (:35-36)
 └> withRetiredSkipped(stated, retirement)            sparse-movers.ts:141 (sparse checkout only)
```

The divergence arises at `apply-merge-to-worktree.ts:409`: a stage-0 entry the stop wrote comes
back from `withConflictStopStats` without the prior entry's bit. Its callers: `mergeStash`
(`stash.ts:1555`: `stash apply`, `stash pop`, every autostash apply), `replay-sequence.ts:216`
(cherry-pick, revert, the picks of rebase, `rebase -i`, `rebase -r` and pull `--rebase`), and
`rebase-merges-steps.ts:212` (the `rebase -r` merge step). All of them take the stop's
`indexEntries` as the index to write. merge, a merge over a virtual base, pull and octopus stop
through `writeConflictingWorkingTree` and already migrate the bit with `withHandSetFlags`
(`merge-worktree-write.ts:414`, called at `merge.ts:1795`).

**The fix.**

```ts
// apply-merge-to-worktree.ts
/** git's merged_entry keeps the skip-worktree bit of the entry a write replaces; sparse patterns decide it otherwise. */
const keepingSkipWorktree = (
  entries: ReadonlyArray<IndexEntry>,
  currentIndex: GitIndex,
): ReadonlyArray<IndexEntry> => …;

// materialiseConflict
const stated = await withConflictStopStats(ctx, unmerged, currentIndex, materialised);
const flagged = stop.rawSparse === undefined ? keepingSkipWorktree(stated, currentIndex) : stated;
return { kind: 'conflict', conflicts, indexEntries: withRetiredSkipped(flagged, retirement) };
```

- `keepingSkipWorktree` collects the stage-0 paths of `currentIndex` that carry the bit
  (`indexPathKey`), returns `entries` as they are when there are none (lesson 086), and sets
  `flags.skipWorktree` on each stage-0 entry at one of those paths, keeping its stat:
  `{ ...entry, flags: { ...entry.flags, skipWorktree: true } }`. It must not use
  `skipWorktreeEntry`, which zeroes the stat: the first spike did, and the zeroed stat of an
  unwritten `p` made the autostash apply after `rebase --continue`, `--skip` and `--abort` refuse.
- `rawSparse` is `loadSparseMatcher`'s result: `undefined` exactly when sparse checkout is off, the
  same split as `keepsSkipWorktree` (`materialize-tree.ts:252`) and `withHandSetFlags`.
- Conflict stages stay unflagged: git's stages carry no bit, and the self-conflict cells match.
- The helper is private and pure. `applyMergeToWorktree`, `ApplyMergeResult` and every exported
  signature keep their shape. R-1430 settles where the rule lives.

**Spike.** A scratch copy of the base `src/` with the side copy, the work-tree-first order, this
fix and the `--index` fix: every cell above matches git on every file, `ls-files -s -v` and the
stash list (the autostash commit's id excluded: each tool creates it at its own clock), but the
`commit` and `merge --continue` cells and the 3 not run. With the stat fold (R-1429) added to the
same copy, the `commit` and `merge --continue` cells match too ("The folded conflict-stop stat
data", spike). The side copy's 67 cells,
re-seeded and re-run on the same copy, still match but the 2 inside-pattern `eol` cells (commit
3's seam, absent from this copy); the collision cell matched once its normalised names were
sorted.

**Performance.** One pass over the current index and one over the stop's entries, only on a
conflict stop, only with sparse checkout off and only when an entry carries the bit; git makes the
same pass. Not a hot path; once per stop. No bench row (D-7's counter-case).

**Return shape.** The index flag only. Under D-6 it is not breaking: `fix(merge):`, no `!`.

### The folded `--index` bit (R-1428, second case)

```
git 2.56.1 do_apply_stash with --index (builtin/stash.c)
  apply_cached(diff b..i)        rewrites each staged path's entry: the bit is gone   :681
  reset_head: reset -q --refresh back to HEAD; keeps a bit only where the entry still has it   :692
  merge_ort_nonrecursive(c, w, b) the path is plain: written (sparse off or inside the patterns),
                                  re-flagged by the patterns only if the merge changes it outside them
  on a refusal: stop here; the index written by the two steps above stays
  reset_tree(i_tree, update=0)   oneway_merge: same id and mode -> the merged entry, flags included;
                                  changed -> merged_entry migrates the merged entry's bit; no patterns
```

**git's rule, pinned by probe.** git 2.56.1, same environment. The step that clears the bit
without writing the file (ledger entry 32.85) is `apply --cached` of the stash's staged change: it
rebuilds the entry of every path the staged change touches (the stash's index tree differs from
its base there), and the reset that follows keeps a bit only where the entry still holds it. So
every `--index` restore of a skip-worktree path in the staged change clears its bit, before the
merge, even when the merge then refuses. The merge then treats the path as plain: with sparse
checkout off or inside the patterns it writes the file; outside the patterns it re-flags the path
only if it changes it. That is the 32.85 shape: the stash's work tree holds the base's bytes, so
the merge leaves the entry alone and git keeps it `H` with the file absent. A path the staged
change does not touch keeps its bit through the merge, and the final one-way reset carries the
merged entry's bit onto a changed entry. When the staged change does not apply, git refuses
(`conflicts in index. Try without --index.`, rc 128) before writing anything, so the bit stays.
`--index` makes no side copy.

Cells (each × `stash apply --index` and `stash pop --index`):

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| `p` staged, skipped and absent | `p` written, `H p` | `p` written, `S p` | confirmed | wrong-result |
| `p` staged, skipped, present and clean (bit set after a refresh) | `H p` | `S p` | confirmed | wrong-result |
| `p` staged, skipped, present with an edit (or with the staged bytes) | rc 128, would be overwritten; the index written with `H p` | the same refusal; the index untouched, `S p` | confirmed | wrong-result |
| `p` changed only in the work tree, `keep` staged | `p` written, `S p` (migrated by the one-way reset) | `H p` | confirmed | wrong-result |
| 32.85: cone sparse on `b`, `a/f` staged `f2`, the stash's work tree holding the base's `f0` | `a/f` absent, `H` | `S` | confirmed | wrong-result |
| `p` staged then edited in the work tree (`z`) | `p` = `z`, `H p` | same | already-matches | none |
| `p` staged, `q` skipped and unchanged | `S q` | same | already-matches | none |
| cone and non-cone, `s/p` (or `a/f`) outside the patterns, staged and changed in the work tree | not written, `S` | same | already-matches | none |
| cone, a hand-set bit on `p` inside the patterns | `p` written, `H` | same | already-matches | none |
| cone, `s/p` outside, changed only in the work tree; `keep` staged | `S s/p` | same | already-matches | none |
| a staged addition `n` removed from the work tree before the push | plain: `n` written, `H n`; `s/n` outside a cone: absent, `S s/n` | same | already-matches | none |
| the staged change does not apply | rc 128, nothing written, `S p` | `STASH_INDEX_CONFLICT { paths: ['keep'] }`, same state | already-matches; the bit question does not arise | none |
| the work-tree merge conflicts (`Index was not unstashed.`) | rc 1, `p` written, `H p` | `conflict`, same | already-matches | none |

Totals: 12 confirmed (6 cells × 2), 24 already-matches (12 × 2), 0 premise-wrong, 0
not-expressible. No cell loses data: only an index flag differs.

**Trace.**

```
applyUnderLock                          stash.ts:1434
 ├> judgeIndexSide -> stagedTree        :1261   refuses STASH_INDEX_CONFLICT before any write (matches)
 ├> mergeAndSettle(currentIndex, …)     :1468   the merge sees p still flagged: no git apply --cached step
 │    └> settleIndex                    :1483
 │         would-overwrite: return      :1490   writes nothing (git has written the unflagged index)
 │         clean -> settleCleanIndex -> reinstateIndex       :1338
 │                    keepingUnchanged  :1322   a changed entry takes the tree entry, dropping the donor's bit (:1329)
```

Two divergences on the same path, one cause (tsgit skips git's two index steps): the bit kept on
a staged path arises at `stash.ts:1434-1445` (the merge receives `currentIndex` unchanged) and at
`:1490` (the refusal writes nothing); the bit dropped on a changed, unstaged path arises at
`:1329`. `reinstateIndex` and `keepingUnchanged` have one caller, `settleCleanIndex`;
`applyUnderLock` is reached by `stash apply`, `stash pop` and `applyAutostash`, but only
`--index` (`restoreIndex: true`) yields a `stagedTree`, and no autostash apply passes it.

**The fix.**

```ts
// stash.ts
/** git's `apply --cached` rebuilds each entry the staged change touches: the skip-worktree bit does not survive it. */
const withoutSkipOnStaged = async (
  ctx: Context,
  app: StashApplication,
  index: GitIndex,
): Promise<GitIndex> => …;   // `index` itself when no flagged entry is touched

type SettleInputs = {
  readonly currentIndex: GitIndex;
  readonly stagedTree: ObjectId | undefined;
  /** The merge saw an index whose flags differ from the one on disk: a refusal writes it, as git's reset did. */
  readonly unflagged: boolean;
};

// applyUnderLock, after judgeIndexSide
const mergeIndex = stagedTree === undefined ? currentIndex : await withoutSkipOnStaged(ctx, app, currentIndex);
// mergeAndSettle receives currentIndex: mergeIndex and unflagged: mergeIndex !== currentIndex

// settleIndex
case 'would-overwrite':
  if (app.unflagged) await lock.commit(app.currentIndex.entries, 'replace');
  return merged;

// keepingUnchanged: a changed entry keeps the donor's bit
if (donor === undefined) return entry;
if (donor.id === entry.id && donor.mode === entry.mode) return donor;
return { ...entry, flags: { ...entry.flags, skipWorktree: donor.flags.skipWorktree } };
```

- `withoutSkipOnStaged` reads the index tree with `commitTreeOf(ctx, app.parsed.indexParent)` and
  the touched paths with the existing `pathsDifferingBetween(ctx, app.bTree, iTree)`
  (`stash.ts:1041`), keyed by `escapedPathOf`. It clears `flags.skipWorktree` and keeps every other
  field, stat included (git's reset refreshes it; `stashApply` has already refreshed and written
  the index at its start).
- `unstageOffHead` still receives the untouched `currentIndex`: it runs before the merge and
  resets to HEAD on its own terms.
- `keepingUnchanged`'s doc comment gains the migration: "a changed entry keeps the merged entry's
  skip-worktree bit, as git's `merged_entry` migrates it". A path with no merged entry keeps
  `buildIndexFromTree`'s entry, as today; no probed cell reaches that arm (in the staged-addition
  cells the stash's work tree holds `n` too), so it is left unchanged rather than guessed.
- `SettleInputs`, `withoutSkipOnStaged` and `keepingUnchanged` are private. No exported signature,
  type, refusal or error code changes; the refusal throws the same `STASH_APPLY_WOULD_OVERWRITE`
  with the same data, and now leaves git's index behind. `reports/api.json` is untouched.

**Spike.** The same scratch copy: the 36 cells match git on every file, `ls-files -s -v` and the
stash list. Order, by spike: this fix alone turns its 12 confirmed cells green and leaves every
other cell as it was. The conflict-stop fix alone turns the work-tree-conflict cell red (`S p`
where git has `H p`: the merge still sees the staged `p` flagged), so this fix lands first.

**Performance.** Only with `--index` and a staged change: one tree read and one tree diff, which
`judgeIndexSide` already pays for the same two trees, and one index write on a refusal that
cleared a bit; git writes the index there too. Not a hot path; once per command. No bench row.

**Return shape.** The index flag only. Under D-6 it is not breaking: `fix(stash):`, no `!`. No
returning method starts throwing (D-3).

### The folded conflict-stop stat data (R-1429)

```
seed: c = c, keep = k, p = x committed; u: c = theirs, n added; main: c = ours
      p = y staged, update-index --skip-worktree p, rm p
git merge --autostash u     rc 1, conflict on c; the autostash's reset writes p back (both tools)

index at the stop             git 2.56.1                  tsgit at the base
  keep (untouched)            stat kept                   all zero
  n (written from theirs)     stat of the file written    all zero
  p (S, present)              stat kept                   all zero
  c stages 1-3                zero                        zero
  real git's diff-files       c c                         c c keep n

then commit | merge --continue | merge --abort, which apply the autostash
  git     applied: conflicted after commit and --continue; clean, with p.stash.XXXXXX, after --abort
  tsgit   STASH_APPLY_WOULD_OVERWRITE { paths: ['p'] }: the stash is stored, nothing applied
```

**The pinned cell held on re-run.** git 2.56.1, scrubbed `GIT_*`, `HOME` isolated, signing off,
`merge.conflictStyle=merge`. The R-1428 probe's three cells (the stop itself, then `commit`, then `merge --abort`) and
`merge --continue` were re-seeded and re-run: tsgit at the base refuses the autostash apply in
all three follow-up commands, and its stop zeroes every stage-0 entry, as above.

**How the stat data is compared.** Two copies of a repository never share an inode or a ctime, so
no raw stat field is compared between the tools. Each row compares what the stat data makes
observable, every probe run by real git on each tool's result:

- `git ls-files --debug -s -v`, reduced per entry to zero or non-zero for ctime, mtime, dev, ino
  and size;
- `git diff-files --name-only`;
- `git update-index -q --refresh`, run on a copy, its output and `diff-files` after it;
- the next command: the autostash apply, `status`, a `commit`.

Every copy is refreshed with real git right after the copy (`update-index -q --refresh`): a copy
changes every file's stat, and without the refresh every cell reads as drifted.

**git's rule, pinned by probe.** One seed holds one entry of each kind: `keep` untouched, `a`
assume-unchanged, `s` skip-worktree and present, `sa` skip-worktree and absent, `gone` deleted from
the work tree, `m` a clean content merge, `t` taken from theirs, `n` added by theirs, `c` a
content conflict. At a conflict stop, git's index holds, per stage-0 entry, the stat of the file
when the stop wrote it (`m`, `t`, `n`), and the prior entry with its stat data when the stop did not
write the path (`keep`, `a`, `s`, `sa` and `gone`; an absent file keeps its prior stat too).
Conflict stages are zero. The flags are decided as today: sparse patterns, then the hand-set bits.
Under cone sparse checkout, a path outside the patterns keeps its prior stat. Its bit is `S`,
also when the bit was cleared by hand before the merge: git re-flags it from the patterns. The
rule is the same for merge, a merge over a virtual base, pull merging and an octopus stop. It is
also the rule the replay writer already follows through `withConflictStopStats`.

Cells:

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| merge: `keep`, `m`, `t`, `n` | stat kept or the file's; `diff-files` lists `c` only | all zero; `diff-files` lists `keep m n t` | confirmed | stat-observable: real git sees clean files as changed until a refresh |
| merge: `s` (skip-worktree, present) | stat kept | zero | confirmed | refusal mismatch when an autostash apply follows (below) |
| merge: `a`, `sa`, `gone` | stat kept | zero | confirmed | stat-observable through `ls-files --debug` only: `diff-files` skips flagged entries and lists `gone` in both |
| merge: the stages of `c` | zero | zero | already-matches | none |
| merge over a virtual base (criss-cross; `za`, `zb` too) | as merge | as merge | confirmed | as merge |
| octopus `u2 u`, stopping on `c` | as merge | as merge; the marker labels also differ | confirmed (stat) | as merge; the labels are ledger entry 32.83 (new edge, below) |
| pull merging | as merge | not run: the probe's harness has no `http-backend` remote | predicted confirmed: the same `persistConflictState` | as merge |
| cone sparse, `s/x` outside, flagged | `S`, stat kept | `S`, zero | confirmed | stat-observable |
| cone sparse, `s/x` outside, the bit cleared by hand | `S`, stat kept | `S`, zero | confirmed | stat-observable |
| a clean merge (`u3`, control) | stat kept | same | already-matches | none |
| cherry-pick, revert, a rebase pick, stash apply | stat kept or the file's | same: `withConflictStopStats` | already-matches | none |
| racy: after the stop, `keep` and `t` edited within the index's second, same size | `diff-files` lists `keep t` | tsgit's `status` and real git's `diff-files` list `keep t`; the stop's other entries zero, as merge | already-matches on the edited files (both directions); the rest as merge | none beyond merge's |

The autostash rows the fold unblocks, run with Part 6's seed (`.gitattributes` = C, `keep`,
`p` = `x $Id$`, `c`; `u` adds `n` and changes `c`; `main` changes `c`; the staged `p` = `y $Id$`,
flagged and removed), the change before the command as Part 6's two modes:

| Row | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| `commit` after a conflicted `merge --autostash` × eol drops, staged filter | rc 0, applied | `STASH_APPLY_WOULD_OVERWRITE`, stash stored | confirmed | refusal mismatch |
| `merge --abort` after it × the two modes | rc 0, applied, `p.stash.XXXXXX` | same refusal | confirmed | refusal mismatch |
| `merge --continue` after it × the two modes | rc 0, applied | same refusal | confirmed | refusal mismatch |
| the conflict-stop rows `commit`, `merge --continue` (R-1428 seed, the unstaged `keep` edit) | rc 0, a conflicted apply, an `autostash` stash entry, `S p` | same refusal | confirmed | refusal mismatch |

Totals: 14 confirmed (the merge, virtual-base, octopus and two sparse cells, plus the 8 autostash
rows and the re-run stop cell), 7 already-matches (the conflict stages, the clean merge,
4 replay consumers, the racy cell), 1 predicted (pull merging), 0 premise-wrong, 0
not-expressible. Nothing is lost on disk: the refusal stores the stash.

**Trace.**

```
persistConflictState                                        merge.ts:1746
 └> writeConflictState                                      merge.ts:1782
     ├> attemptConflictWorkTree -> writeConflictWorkTree    merge.ts:1806, :1825
     │    └> writeConflictingWorkingTree(...): void         merge-worktree-write.ts:265  (does not say what it wrote)
     ├> buildConflictIndexEntries(outcomes, conflicts, kept, merged)   merge-worktree-write.ts:459
     │      merged (the written line merges): passed as built, zero stat   :467-469
     │      unchanged, resolved-known: zeroStat(outcome.mode)              :481-486
     │      conflict stages: zeroStat                                      :491
     └> withHandSetFlags(ctx, entries, kept) -> lock.commit  merge.ts:1794-1795
writeOctopusConflict                                        octopus-worktree.ts:82
 └> writeConflictingWorkingTree, then buildConflictIndexEntries -> withHandSetFlags   :97, :100-101
```

The divergence arises at `merge-worktree-write.ts:481-486` (an entry the stop did not write is
rebuilt with zero stat in place of the prior entry's) and at `:467-469` with `:481-486` again for
the entries it wrote (zero stat in place of the written file's). Both are committed at
`merge.ts:1795` and `octopus-worktree.ts:101`.

Readers of the zeroed stat data:

- The autostash apply: `applyAutostash` → `applyStashCommit` → `settleIndex` →
  `findWouldOverwrite` (`find-would-overwrite.ts:282`) → `isLocalChange` (`:237`). A zero
  recorded size on a non-empty blob never matches (R-1263, `is-entry-stat-clean.ts:61`), so the
  flagged, present `p` reads as a local change and the apply refuses. This is the refusal
  mismatch.
- `status`: it re-hashes each zeroed entry, finds it clean and writes the refreshed stat back
  (R-960). The verdict is git's today; after the fix `status` hashes less.
- The racy test (whole seconds, R-1262; the index writer's racy smudge): the entries the stop
  writes fall in the index's second and stay racy for every reader, as in git. The racy cell
  pins both directions.
- The R-1363 rewind runs only when the write wave fails, before `buildConflictIndexEntries`. The
  new stat pass runs after the wave succeeded, so no rewind reaches it.
- The replay writer: `materialiseConflict` → `withConflictStopStats`
  (`stat-conflict-index.ts:21`) keeps the prior entry when the stop did not write the path and
  records the written file's stat. Its cells already match git (cherry-pick, revert, a rebase
  pick, stash apply). Merge's writer takes the same stat rule, but not its flags: the replay
  takes the prior entry whole, flags included. Done in merge, that drops the `S` the patterns
  give a path whose bit was cleared by hand. The spike took the prior entry whole first, and the
  second sparse cell turned red (`H s/x` where git has `S s/x`).

**The fix.**

```ts
// primitives/internal/stat-conflict-index.ts: the per-entry rule, moved out of withConflictStopStats unchanged
/** git's conflict-stop stat for one entry: the written file's stat, else the prior entry when it holds the same content. */
export const conflictStopStatOf = (
  ctx: Context,
  currentIndex: GitIndex,
  written: ReadonlySet<FilePath>,
): ((entry: IndexEntry) => Promise<IndexEntry>) => …;
export const withConflictStopStats = async (ctx, entries, currentIndex, written) =>
  Promise.all(entries.map(conflictStopStatOf(ctx, currentIndex, written)));

// commands/internal/merge-worktree-write.ts
/** The paths of the stage-0 entries the wave wrote: a write the patterns keep and the writer can name. */
export const writeConflictingWorkingTree = async (…same parameters…): Promise<ReadonlySet<FilePath>>;

/** git's merge conflict stop: the stat of each file it wrote, the prior entry's elsewhere; the stop's own flags stay. */
export const withConflictStopStatData = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  currentIndex: GitIndex,
  written: ReadonlySet<FilePath>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const statOf = conflictStopStatOf(ctx, currentIndex, written);
  return Promise.all(entries.map(async (built) => ({ ...(await statOf(built)), flags: built.flags })));
};

// merge.ts writeConflictState, under the lock (the index on disk is still the pre-stop one)
const built = buildConflictIndexEntries(outcomes, conflicts, kept, merged);
const entries = await withConflictStopStatData(ctx, built, await readIndex(ctx), written.paths);
await lock.commit(await withHandSetFlags(ctx, entries, kept), 'replace');
```

- `written` is what `writeConflictingWorkingTree` wrote, not what `changed` names: the paths of
  `touched.filter(isWrite)` that `isMaterialised` keeps and `isWritablePath` accepts. A deletion,
  a path the patterns exclude and a path holding escaped bytes are left out, so `lstat` only meets
  files the wave has just written. `writeConflictWorkTree` returns `{ leftDirty, written }`, and
  `attemptConflictWorkTree`'s `written` arm carries it as `paths`. The octopus stop keeps the
  returned set and calls the same helper before `withHandSetFlags`.
- Conflict stages and lossy entries pass through `conflictStopStatOf` as built (zero), as in the
  replay. An entry with no prior counterpart, or a different id or mode, stays as built.
- `buildConflictIndexEntries` stays pure and synchronous; its direct rows keep their shape. The
  `zeroStat` it applies is now the placeholder that the stat pass replaces where git has data.
- The flags come from the built entry, and `withHandSetFlags` still migrates the hand-set bits
  afterwards. A path whose prior entry differs in flags keeps today's flags, so the sparse cells
  keep their `S` and no flag cell moves.
- `conflictStopStatOf` is a pure extraction: `withConflictStopStats` keeps its signature, and
  `stat-conflict-index.test.ts` stays green unchanged. Candidate 30 settles the seam.
- No exported type, error code or refusal changes. `writeConflictingWorkingTree`,
  `withConflictStopStatData` and `conflictStopStatOf` are internal, not in `reports/api.json`.
  `lstat` runs only on files the wave has just written. A failure there would be a concurrent
  deletion, and it propagates as an I/O error, as the replay's own `lstat` already does. No
  refusal is added.

**Spike.** A scratch copy of the base `src/` with this fix alone (the spike's shape: the written
set taken from `changed` minus the excluded paths, flags restored from the built entries). Every
cell above matches git on every file, `ls-files -s -v`, the stash list and the stat observables.
The exceptions are the octopus marker labels (32.83) and pull merging (not run). The same fix added
to the previous spike (side copy, work tree first, both bit folds) turns the 8 autostash rows and
the 4 re-run cells green, stat observables included. The other cells of this change were not
re-run on it: none of them reaches a merge conflict stop (the stash, replay and rebase cells stop
through `applyMergeToWorktree`), and the fix edits nothing else. The fix alone matches git on
its own cells, so it needs no other commit of this change.

**Performance.** The fix adds one `lstat` per stage-0 file the stop wrote, and one index read per
stop. git does the same: it records the stat of each file it checks out. The index read is once
per command run, which R-1410's counter-case covers. The `lstat` is I/O per written entry, which
neither counter-case covers (R-1416 is for CPU-only passes). D-7 applies: candidate 32. It
removes no work. `status` after a stop re-hashes fewer files, but no gate claims that gain.

**Return shape.** Index stat data only. No verdict, refusal or type changes in merge itself; the
autostash apply that refused now applies (D-6: a verdict change is not breaking). `fix(merge):`,
no `!`.

### The folded start refresh (R-1435, first gap)

```
seed: keep, c, m, t, d on base; main = base + ours (c, m) + later (c); u: c = theirs, n added;
      u3: t = t3; ff: main + f
both copies: update-index --refresh, then touch -t 202001010000 keep (same bytes)

                       git 2.56.1: diff-files     tsgit at the base: diff-files
merge u3 (clean)       (none)                     keep
cherry-pick u          c c                        c c keep
cherry-pick u, c dirty c       (refused rc 128)   c keep   (refused WORKING_TREE_DIRTY)
merge base (up to date) keep                      keep
```

**The pinned cell held on re-run.** The previous round's three cells (a conflicted merge, a clean
merge, a conflicted cherry-pick) were re-seeded and re-run twice with new probe scripts, at the
base: real git's `diff-files --name-only` lists `keep` on tsgit's result and not on git's, in
both runs. `status` reports `keep` clean in both tools.

**git's rule, pinned by probe.** git 2.56.1, scrubbed `GIT_*`, `HOME` isolated, signing off. Each
cell seeds one repository, prepares any state with real git (a conflicted stop for
`--continue`/`--abort`/`--skip`, a stash, a staged change, a dirty file), copies it to a git copy
and a tsgit copy, refreshes both with real git, touches `keep` in both, then runs the command once
in each tool. The observable is real git's `diff-files --name-only` on each result; files,
`ls-files -s -v` and the state files are compared too. 58 cells (the `lock-` cells hold an empty
`index.lock` in both copies):

| Command | Outcome | git refreshes and writes? | tsgit at the base | Class | Impact |
|---|---|---|---|---|---|
| `merge` | fast-forward | yes, in memory, written with the result | no | confirmed | stat |
| `merge` | fast-forward refused (an untracked `f` in the way) | no write | no | already-matches | none |
| `merge` | `--ff-only` refused | no | no | already-matches | none |
| `merge` | true merge, clean; `--no-ff` of a fast-forwardable head | yes | no | confirmed | stat |
| `merge` | conflict; over a virtual base (criss-cross) | yes | no (also zeroed: R-1429) | confirmed | stat |
| `merge` | octopus, clean; octopus stopping on a conflict | yes | no | confirmed | stat |
| `merge` | `--squash` clean and conflicted; `--no-commit` | yes | no | confirmed | stat |
| `merge` | refused (a local change in the way), two heads, octopus, `--squash` | yes (masked) | yes (masked) | already-matches | none: both rewind with a hard reset, which rewrites `keep` |
| `merge` | `--autostash` over a dirty `c` | yes | yes: the autostash push refreshes | already-matches | none |
| `merge` | "Already up to date" | no | no | already-matches | none |
| `merge` | a merge in progress (refused before anything) | no | no | already-matches | none |
| `merge` | index lock held | no write, rc 128 | no write, `RESOURCE_LOCKED` | already-matches | none |
| `merge --abort`, `merge --continue` | | `--abort`: no; `--continue`: the commit refreshes | the same | already-matches | none |
| `cherry-pick`, `revert` | clean | yes, at the start | no | confirmed | stat |
| `cherry-pick`, `revert` | conflict | yes, at the start | no | confirmed | stat |
| `cherry-pick`, `revert` | refused (a local change in the way) | yes, written before the refusal | no | confirmed | stat |
| `cherry-pick` | a merge commit without a mainline (refused) | yes, written before the refusal | no | confirmed | stat |
| `cherry-pick` | a bad revision | no (refused before the refresh) | no | already-matches | none |
| `cherry-pick` | index lock held | no write, rc 128 | no write, `RESOURCE_LOCKED` | already-matches | none |
| `cherry-pick` | over unmerged files of an earlier stop | yes, then refuses "unmerged files" | refuses `OPERATION_IN_PROGRESS` before any refresh | confirmed, other cause | folded: R-1441, "The folded unmerged-files refusal" |
| `cherry-pick`, `revert` | `--continue`, `--abort`, `--skip` | `--continue`: the commit refreshes; `--abort`, `--skip`: no | the same | already-matches | none |
| `stash push`, `stash apply`, `stash pop` | clean; apply conflicted | yes | yes (`refreshAndWriteIndex`) | already-matches | none |
| `pull` | merging (clean, conflict); rebasing | yes | not run: tsgit has no `file://` transport | predicted confirmed (merging: `mergeRun`; rebasing: commit 4's clean-tree write-back) | stat |
| `checkout` | branch switch | yes | yes (`switchIndex`) | already-matches | none |
| `checkout` | path restore; refused switch | no | no | already-matches | none |
| `reset` | `--soft`, `--hard`, `--merge`, `--keep` | no (`--hard` rewrites `keep`) | the same | already-matches | none |
| `reset` | `--mixed` | yes, at the end | no | confirmed, other cause | folded: R-1441, "The folded mixed-reset refresh" |
| `commit` | | yes | yes | already-matches | none |
| `add`, `rm`, `mv` | | no | no | already-matches | none |

So the rule: **a cherry-pick and a revert refresh the index and write it when they start, before
anything can refuse the run; a merge that reaches its strategies writes the refresh before they
run; a fast-forward refreshes in memory and writes only with its result. "Already up to date"
and a refusal before the trees are read do neither.**

Two more pins:

- **No write for a racy index alone.** A cherry-pick refused over a dirty `c`, with the index
  file's inode and mtime read before and after, twice: nothing drifted, unwritten; a racy entry
  only (`k2` added within the index's second), unwritten; `keep` drifted, written. This is git's
  `SKIP_IF_UNCHANGED`: a write only when an entry was refreshed. `updateIndexIfAble` (R-1411)
  writes for a racy index too (git's `repo_update_index_if_able`, as `status` and the clean-tree
  check do), so the start refresh needs a sibling rule, not that helper (R-1436).
- **A held lock.** git's sequencer takes the lock without dying, skips the write, and fails later
  at the merge's own lock (rc 128). tsgit refuses `RESOURCE_LOCKED` at the same later lock. The
  start refresh takes the optional lock and skips the write, so the verdict stays.

Impact beyond `diff-files`: `status` re-hashes and reports `keep` clean, and the next refresh
writes the stat, so no data is lost. The stale stat is read again by the next forced reset: a
drifted file is not up to date, and `reset --hard` rewrites it in both tools (matrix A of "The
folded rebase fix"). After tsgit's merge or pick the file is still drifted, after git's it is not,
so a following `reset --hard` rewrites the file in tsgit's repository only. That changes bytes
when the conversion on disk differs from the current one (inferred from the two pinned rows, not
re-probed). Classed stat-observable, no refusal follows.

Totals over the 58 cells: 17 confirmed (merge 10: fast-forward, clean, `--no-ff`, conflict,
virtual base, octopus clean and conflicted, `--squash` clean and conflicted, `--no-commit`;
cherry-pick 4; revert 3), 3 predicted (the pulls), 2 confirmed with another cause (both folded by
R-1441, in their own sections), 36 already-matches, 0 premise-wrong, 0 not-expressible.
Confirmed commands: `merge`, `cherry-pick`, `revert`; predicted: `pull` (merging), and
`submodule update --merge`, which calls `mergeRun` in the child (not probed).

**Trace.**

```
cherryPickRun / revertRun                        cherry-pick.ts:308, revert.ts:276
 └> openReplayRun                                replay-sequence.ts:136   no refresh
     resolveSequencerRevisions                   :148  (git: setup_revisions dies before the refresh)
 └> assertIndexAcceptsRun -> runSequence         reads the index as written: the stale stat
mergeRun -> computeMerge -> twoHeadMerge         merge.ts:372, :508, :678
 ├> fastForwardOrSquash -> fastForward           :726, :1159
 │    └> attemptMaterialiseAndApply              :1198
 │         └> attemptNonConflictTree             merge-worktree-write.ts:82
 │              readIndex, then `refreshedIndex: true` (:100): a claim, no refresh is made (lesson 083)
 └> underAutostash -> snapshotBeforeStrategies   :705, :764
      └> snapshotLocalChanges                    stash.ts:843  (git's save_state: `stash create`)
           └> findLocalChanges -> classifyTracked -> classifyEntry
                compareAndRefresh(...)           stash.ts:383  returns { delta, refreshed }; refreshed dropped
manyHeadMerge -> underAutostash -> snapshotBeforeStrategies   merge.ts:1075, :1100
```

- The cherry-pick and revert locus is `openReplayRun`: git's `sequencer_pick_revisions` calls
  `read_and_refresh_cache` first, after `setup_revisions` resolved the commits (a bad revision
  refuses with no write: pinned).
- The true-merge locus is `classifyEntry`'s dropped `refreshed` (`stash.ts:383`): the snapshot
  already `lstat`s every stage-0 entry and refreshes it in memory, as R-1409's clean-tree scan
  did, then throws the result away. Keeping it costs no syscall (counts below).
- The fast-forward locus is `attemptNonConflictTree`, which passes `refreshedIndex: true` to the
  two-way judge without refreshing. git's `checkout_fast_forward` calls `refresh_index` in memory
  and writes only the result.

**The fix.**

```ts
// commands/internal/refresh-index.ts, beside refreshAndWriteIndex and updateIndexIfAble
/** git's `read_and_refresh_cache` (`SKIP_IF_UNCHANGED`): write the refreshed index only when an entry was refreshed; a held lock skips the write. */
export const refreshIndexIfChanged = (ctx: Context): Promise<void> =>
  withFilterProcessPool(ctx, async () => {
    const lock = await acquireOptionalIndexLock(ctx);
    if (lock === undefined) return;
    try {
      const index = await readIndex(ctx);
      await commitIfRefreshed(lock, index, await refreshedIndex(ctx, index));
    } finally {
      await lock.release();
    }
  });
/** The write half, shared with the merge snapshot, which already holds the lock and the scan. */
export const commitIfRefreshed = async (lock: IndexLock, index: GitIndex, scan: Pick<RefreshedIndex, 'refreshed' | 'verified'>): Promise<void> => {
  if (scan.refreshed.length === 0) return;
  await lock.commitRefresh(index, scan.refreshed, scan.verified);
};

// commands/internal/replay-sequence.ts openReplayRun, after resolveSequencerRevisions
await refreshIndexIfChanged(ctx);

// commands/stash.ts: IndexedEntry gains `readonly refreshed?: IndexEntry`, set by classifyEntry
// from compareAndRefresh; findLocalChanges also returns the GitIndex it read;
// snapshotLocalChanges, under the lock it already holds, after createStashCommits:
await commitIfRefreshed(lock, found.index, { refreshed: refreshedOf(found.tracked), verified: verifiedOf(found.tracked) });

// commands/internal/merge-worktree-write.ts
export type IndexBasis = 'as-written' | 'refreshed';   // git's checkout_fast_forward refreshes in memory
export const attemptNonConflictTree = async (ctx, targetTree, headTree, hidden = 'leave', basis: IndexBasis = 'as-written') => {
  const read = await readIndex(ctx);
  const currentIndex = basis === 'refreshed' ? (await refreshedIndex(ctx, read)).currentIndex : read;
  …
};
// merge.ts: MergeWrite gains `readonly basis?: IndexBasis`; fastForward and fastForwardOrSquash's
// squash pass 'refreshed'; attemptMaterialiseAndApply hands it on.
```

- `snapshotLocalChanges` has one caller, `snapshotBeforeStrategies`, which both true-merge paths
  run before their strategies. `stash push` does not use it (`refreshAndWriteIndex`, unchanged).
- The snapshot writes after `createStashCommits`, still under its lock: the stash commits read the
  work tree, not the index stat, and git's order inside this step is not observable.
- `verified` is the set of paths the scan found unchanged, so the writer's racy smudge skips them,
  as the clean-tree fix does.
- The two-way judge already reads `refreshedIndex: true` as "the index is refreshed": after the fix
  that claim holds on every path that passes it (the fast-forward refreshes; the true merge reads
  the index the snapshot wrote; the octopus clean write too).
- The R-1429 stop reads the prior index under its lock after the snapshot wrote it, so a kept
  entry keeps fresh stat data with no change to the stat fold.
- No new refusal, no error code, no exported type. `refreshIndexIfChanged`, `commitIfRefreshed`,
  `IndexBasis` and `attemptNonConflictTree` are internal, not in `reports/api.json`. A held lock
  logs the existing `REFRESH_SKIPPED` warning through `ctx.logger`; git prints nothing there, and
  a log line is not data (R-249).

**Spike.** Two scratch copies. The fix alone on the base source: 49 of the 58 cells match on
`diff-files` and on every file, index line and state file; the 4 merge conflict cells still list
the entries R-1429 zeroes. The fix on the stat fold's spike: 53 match. The 5 left are the 3 pulls
(not runnable) and the two cells R-1441 folds. (A previous round also reported `reset --keep` and
`reset --merge` cells here. They were not valid: `ResetMode` is `'soft' | 'mixed' | 'hard'`
(`reset.ts:44`), and the untyped probe's `mode: 'keep'` and `mode: 'merge'` fell through to the soft
path. Both forms are not expressible.)

**`lstat` counts.** A scratch vitest run counted the work-tree `lstat` and `stat` calls (the
node adapter's `fs/promises` and sync calls, wrapped) per command, on the seed plus 3,000 files
(about 3,006 index entries):

| Command | Base | Fix (snapshot write-back) | A separate start refresh in merge |
|---|---|---|---|
| merge, fast-forward | 5 | 3,019 | 3,012 |
| merge, true merge clean / `--no-commit` / `--squash` | 3,020 | 3,020 | 6,020 |
| merge, conflict | 3,017 | 3,026 (with the stat fold's `lstat` per written file) | 6,026 |
| merge, octopus clean | 3,027 | 3,027 | 6,027 |
| cherry-pick clean / conflict | 12 / 15 | 3,012 / 3,019 | (same) |
| revert clean | 10 | 3,012 | (same) |
| checkout, branch switch (reference) | 3,021 | 3,021 | |

The true merge does not grow: its snapshot already stats every entry, and the fix keeps what it
found. A separate start refresh would double it (refused by R-1437). The fast-forward, the
cherry-pick and the revert gain one `lstat` per index entry, the work git does there and the work
tsgit's switch already does. D-7 applies to those two paths: R-1438's two bench pairs.

**Return shape.** Index stat data only. No verdict, refusal, error code or type changes.
`fix(merge):`, no `!` (D-6).

### The folded octopus marker labels (R-1435, second gap)

```
main: c = c1 ours c3; u: c = c1 theirs c3; u2 adds o2          git merge u2 u (rc 1)

git 2.56.1                         tsgit at the base
c1                                 c1
<<<<<<< .merge_file_DVyN0r         <<<<<<< HEAD
ours                               ours
=======                            =======
theirs                             theirs
>>>>>>> .merge_file_HI75Nj         >>>>>>> u
c3                                 c3
```

**git's rule, pinned by probe.** git 2.56.1, the same harness, the label lines read from the
conflicted files, the rest compared byte for byte (`git-merge-one-file` unpacks ours, theirs and
the base to `mkstemp` files named `.merge_file_XXXXXX` and runs `git merge-file` on them, so the
labels are those names):

| Cell | git 2.56.1 | tsgit at the base | Class |
|---|---|---|---|
| octopus, content conflict on the last head, `merge` style | `<<<<<<< .merge_file_…`, `>>>>>>> .merge_file_…` | `HEAD`, `u` | confirmed |
| the same, `diff3` and `zdiff3` | the base line `\|\|\|\|\|\|\| .merge_file_…` too | base line `\|\|\|\|\|\|\| fd585bc` | confirmed |
| two conflicted files in one octopus (`c`, `m`) | each file its own labels | `HEAD`, `u` in both | confirmed |
| octopus, add/add conflict on the last head | no markers: `aa` holds ours, stages 2 and 3; `fatal: unable to read blob object e69de29…` | markers `HEAD` / `u` | confirmed, other cause: folded (R-1441, "The folded octopus add/add") |
| octopus, binary conflict | ours kept, no markers | the same | already-matches |
| octopus, rename against a change; modify/delete | no markers | the same | already-matches |
| a conflict before the last head; `-s octopus` with one head | refused rc 2, nothing written | refused, the same state | already-matches |
| two-head merge (control) | `HEAD`, `u` | the same | already-matches |

The name shape, from 25 runs of a `diff3` octopus stopping on two files (150 labels): every label
is `.merge_file_` plus 6 characters of `[A-Za-z0-9]`, all 62 seen; the 6 labels of one run were
always distinct (ours, base and theirs of a file, and across files). No `.merge_file_*` file is
left in the work tree. The index holds stages 1 to 3 as today, and an octopus writes no
`AUTO_MERGE` in either tool. No result field carries a label: `MergeResult`'s `conflicts` hold
path and type only, so the labels are work-tree bytes, data git writes.

**Trace.** `mergeOneFile` (`src/application/commands/internal/octopus-merge.ts:97`) builds
`mergeLabels(remoteName, base?.id)` (`:114`, from `src/domain/merge/merge-labels.ts:49`: `HEAD`,
the head's name, the abbreviated base) and hands them to `mergeContent` (`:115`).
`writeOctopusConflict` (`octopus-worktree.ts:82`) then writes the marked bytes. The random source
of R-1425 is `randomSuffix` in `src/application/primitives/internal/stage-temp-file.ts:13`
(private today; `SUFFIX_ALPHABET`, `SUFFIX_LENGTH = 6`, `Math.random`), used by `stageTempFile`.

**The fix (R-1440: redrawn until the three differ).**

```ts
// primitives/internal/stage-temp-file.ts: the draw stageTempFile already makes, exported unchanged
export const randomSuffix = (): string => …;

// commands/internal/octopus-merge.ts
const MERGE_FILE_STEM = '.merge_file_';
/** One more `mkstemp` name for the file, drawn again while it equals a name already drawn. */
const drawDistinct = (taken: ReadonlyArray<string>): string => {
  const label = `${MERGE_FILE_STEM}${randomSuffix()}`;
  return taken.includes(label) ? drawDistinct(taken) : label;
};
/** git's `git-merge-one-file` labels: the names of the three `mkstemp` files `git unpack-file` makes, which never coincide. */
const unpackedFileLabels = (): MergeLabels => {
  const ours = drawDistinct([]);
  const theirs = drawDistinct([ours]);
  return { ours, theirs, base: drawDistinct([ours, theirs]) };
};
// mergeOneFile: const labels = unpackedFileLabels();   in place of mergeLabels(remoteName, base?.id)
```

- The draw order is git's: `src1` (ours), `src2` (theirs), then `orig` (the base). A collision is
  about 1 in 5.7 × 10^10 per pair, so only a scripted `Math.random` reaches the redraw (a unit row
  below forces it).
- `mergeOneFile` has three callers, all of which git runs through `git-merge-one-file` too: the
  octopus strategy and `merge -s resolve` (`octopusAttempt`, `merge.ts:1451`, which hands both to
  `octopusMerge`), and the octopus step of `rebase -r` (`attemptOctopus`,
  `rebase-merges-steps.ts:317`). The previous draft named only the octopus. Each was pinned this
  round: git labels `merge -s resolve u` (merge and `diff3` styles) and a `rebase -r` octopus step
  with `.merge_file_` names; the base labels them `HEAD`/`u` and `HEAD`/the head's id; the spike
  matches all three (D-5: each gets its own row). At the base the `rebase -r` stop also lists
  `keep` and `m` in `diff-files`; the spike, which holds the start refresh and the stat fold,
  matches there too. The `ort` two-head paths (`merge.ts:1520`,
  `rebase-merges-steps.ts`'s two-head merge) keep `mergeLabelsWithBase`. `mergeOneFile`'s
  `remoteName` parameter then has no reader and is dropped from it.
- The `-s resolve` cells close the ledger entry "(merge -s resolve) A baseless add/add conflict
  under `-s resolve` labels its markers `HEAD` / `<rev>`" (`docs/known-divergences.md`, near line
  221): with the empty blob in the store, git labels that conflict with temporary names, and the
  spike matches (D-11: a ledger divergence the probes meet again).
- A clean octopus step drops the labels with the markers, so nothing changes there.
- No file is written for a label (R-1440): the three `mkstemp` files git makes are removed before
  the step ends.
- The add/add arm of "The folded octopus add/add" returns before the labels are drawn, as git's
  `merge-file` writes nothing there.
- No new refusal, error code or type. `randomSuffix` stays internal.

**Spike.** A scratch copy of the base source with this fix alone: every cell of the table matches
git on every file, index line and state file, with only the 6 characters after `.merge_file_`
normalised, except the add/add cell, which differs in both versions until the add/add fold. The
`-s resolve` and `rebase -r` cells were run this round on the start-refresh and stat spike plus
this fix: they match, and differ at the base.

**Return shape.** Work-tree bytes only. `fix(merge):`, no `!` (D-6).

### The folded mixed-reset refresh (R-1441, fold C)

```
the start-refresh seed; both copies refreshed with real git, then keep touched (same bytes)

                                   git 2.56.1: diff-files    tsgit at the base: diff-files
reset -q --mixed HEAD~1            c                         c keep
reset -q            (rev HEAD)     (none)                    keep
reset -q --mixed HEAD over a merge stop   c m                c keep m
```

**The pinned cell held on re-run**, with a typed call: `repo.reset({ mode: 'mixed', rev: 'HEAD~1' })`
(`ResetOptions`, `reset.ts:46`: `mode: ResetMode`, `rev: string`; `ResetMode` is `'soft' | 'mixed' |
'hard'`, `reset.ts:44`).

**git's rule.** `builtin/reset.c` of v2.56.1, read and then probed: a mixed reset rebuilds the
index from the tree (`read_from_tree`), then calls `refresh_index` (`REFRESH_QUIET` under `-q`, else
`REFRESH_IN_PORCELAIN`, which prints "Unstaged changes after reset:"), unless `--no-refresh` is given
or there is no work tree, then writes the index with `write_locked_index(COMMIT_LOCK)`: no
`SKIP_IF_UNCHANGED`, so it always writes. Probe: `git reset -q` on a refreshed index with nothing
drifted gives `.git/index` a new inode and mtime; `reset --soft HEAD` leaves both. So the write rule
is neither R-1436's (write only when an entry was refreshed) nor `updateIndexIfAble`'s: the write
already happens, in both tools, and only the refresh before it is missing.

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| `reset -q --mixed HEAD~1` | refreshes, then writes | writes without a refresh | confirmed | stat |
| `reset --mixed HEAD~1` (no `-q`) | the same; prints `Unstaged changes after reset:` / `M	c` | the same call | confirmed | stat; the list is display (below) |
| `reset -q` (the revision `HEAD`) | refreshes, then writes | no refresh | confirmed | stat |
| `reset -q --mixed HEAD` over a conflicted merge | stages dropped, refreshed | stages dropped, no refresh | confirmed | stat |
| `--soft HEAD~1` | index untouched | the same | already-matches | none |
| `--hard HEAD~1` | rewrites the drifted file | the same | already-matches | none |
| mixed, `index.lock` held | rc 128, nothing written | `RESOURCE_LOCKED`, nothing written | already-matches | none |
| `--no-refresh` | no refresh: `c keep` listed | no such option in `ResetOptions` | not-expressible | none |
| a pathspec, `reset -q HEAD~1 -- c` | resets `c` only, refreshes | no pathspec in `ResetOptions` | not-expressible | none |
| `-N` | intent-to-add entries for removed paths (not run) | no such option | not-expressible | none |

Totals: 4 confirmed, 3 already-matches, 3 not-expressible, 0 premise-wrong. `reset.refresh` is
not a key git 2.56.1 reads.

**The list git prints.** "Unstaged changes after reset" is the set of entries `refresh_index` found
changed in the work tree (`M c` here). tsgit's `ResetResult` (`reset.ts:51`) carries `mode`, `id`
and `branch`, so the list cannot be rebuilt from it; a caller rebuilds it from `status`, whose
unstaged modified paths read the same refreshed index (R-1447).

**Trace.** `reset` (`reset.ts:73`) → `rebuildIndexFromCommit` (`:109`): takes the lock, reads the
index, `buildIndexFromTree`, `withEntryKinds`, `applyResetSkipWorktree`, then
`lock.commit(newEntries, 'update')` (`:134`), unconditional. No refresh.

**The fix.**

```ts
// commands/reset.ts rebuildIndexFromCommit, in place of the unconditional commit
await commitRefreshed(ctx, lock, { ...currentIndex, entries: newEntries });

/** git's mixed reset refreshes the rebuilt index before its unconditional write; with no work tree it only writes. */
const commitRefreshed = (ctx: Context, lock: IndexLock, rebuilt: GitIndex): Promise<void> => {
  if (ctx.layout.workDir === undefined) return lock.commit(rebuilt.entries, 'update');
  return withFilterProcessPool(ctx, async () => {
    const { currentIndex, verified } = await refreshedIndex(ctx, rebuilt);
    await lock.commit(currentIndex.entries, 'update', { verified });
  });
};
```

- `refreshedIndex` (`refresh-index.ts:22`) is git's `refresh_index`: stat-only drift is refreshed,
  a content change or a flagged entry (skip-worktree, assume-unchanged) is left as read, as git's
  refresh skips them. The entries R-1241 and R-1245 settle (the bits of rebuilt entries) are
  carried through unchanged: the refresh only replaces stat data.
- No new lock and no new write: the write is the one `reset` already makes. Not R-1436's helper,
  which skips the write when nothing was refreshed (git's mixed reset never skips), and not
  `updateIndexIfAble`, which would take a second lock and write again (candidate 38).
- `withFilterProcessPool` wraps the refresh as `refreshAndWriteIndex` does: a racy entry is hashed
  through its clean filter.
- `verified` lets the commit's racy smudge skip the paths the scan found unchanged.
- No new refusal, error code or type; `commitRefreshed` is private.

**`lstat` counts.** The same counting harness, on the seed plus 3,000 files (about 3,006 entries),
`repo.reset({ mode: 'mixed', rev })`:

| Call | Base (work-tree `lstat` + `stat`) | Fix |
|---|---|---|
| `rev: 'HEAD~1'` | 5 | 3,007 |
| `rev: 'HEAD'` | 0 | 3,007 |

The fix adds one `lstat` per index entry, the work git does there. D-7's trigger matches (per-entry
I/O, not R-1410's once-per-run work, not R-1416's CPU-only pass): R-1443 ruled a bench pair.

**Spike.** A scratch copy holding the start-refresh and stat spikes, the labels and this fix: the
4 confirmed cells match git on `diff-files`, every file, `ls-files -s -v` and the state files; the
3 already-matches cells stay matched.

**Return shape.** Index stat data only. `fix(reset):`, no `!` (D-6).

### The folded unmerged-files refusal (R-1441, fold D)

```
a cherry-pick stopped on c (CHERRY_PICK_HEAD; c at stages 1 to 3; m, n staged); keep touched

                      git 2.56.1 (rc 128)                          tsgit at the base
cherry-pick u3        refresh + write; "Cherry-picking is not      OPERATION_IN_PROGRESS { cherry-pick },
                      possible because you have unmerged files"    no refresh
cherry-pick u3 u2     refresh; writes sequencer/; same refusal     the same, no sequencer/
```

**The pinned cell held on re-run**, with typed calls: `repo.cherryPick.run({ commits: ['u3'] })`
(`CherryPickRunInput`, `cherry-pick.ts:76`: `commits`, `recordOrigin?`, `allowEmpty?`,
`noCommit?`), `repo.revert.run({ commits: ['HEAD'] })` (`RevertRunInput`, `revert.ts:80`:
`commits`, `noCommit?`).

**git's rule.** `sequencer.c` and `builtin/revert.c` of v2.56.1, read and then probed:
`setup_revisions` resolves the arguments first (a bad revision dies with no write, pinned by the
start refresh); `sequencer_pick_revisions` then calls `read_and_refresh_cache` (refresh, write only
if an entry was refreshed). A single pick goes straight to `do_pick_commit`: an index that differs
from `HEAD` refuses through `error_dirty_index`, "<Action> is not possible because you have unmerged
files" when an entry is unmerged, else "your local changes would be overwritten"; under
`--no-commit`, `write_index_as_tree` refuses "your index file is unmerged". A sequence (several
revisions or a range) first runs `create_seq_dir`: a `sequencer/todo` already there refuses
"<its command> is already in progress"; otherwise it writes `sequencer/` (`head`, `todo`, `opts`)
and the first pick then refuses as above, leaving `sequencer/` behind. The sequencer reads no
`MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD`. Every refusal dies with rc 128.

States, each prepared with real git, then copied and `keep` touched: **cp** a single cherry-pick
stopped on `c`; **rv** a revert stopped on `c`; **seq** a cherry-pick sequence stopped
(`sequencer/` and `CHERRY_PICK_HEAD`); **mg** a merge stopped (`MERGE_HEAD`); **st** a stash apply
stopped (no marker); **rb** a rebase stopped (`rebase-merge/`, `HEAD` detached); **cpr**, **mgr**
cp and mg with the conflict undone to `HEAD` (marker kept, index clean); **none** the clean seed.
Commands: `cherry-pick u3` (`commits: ['u3']`), `cherry-pick u3 u2` (`['u3', 'u2']`), `revert
HEAD`, `cherry-pick -n u3` (`noCommit: true`), and `merge u3` (`repo.merge.run({ rev: 'u3' })`,
`MergeRunInput`, `merge.ts:167`).

| State | Command | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|---|
| cp, rv, mg | `cherry-pick u3`, `revert HEAD` | refresh; "unmerged files" | `OPERATION_IN_PROGRESS` (the marker's operation), no refresh | confirmed | refusal kind, stat |
| cp, rv, mg | `cherry-pick u3 u2` | refresh; `sequencer/` written; "unmerged files" | the same, no `sequencer/` | confirmed | refusal kind, state file, stat |
| cp | `cherry-pick -n u3` | refresh; "your index file is unmerged" | `OPERATION_IN_PROGRESS`, no refresh | confirmed | refusal kind, stat |
| seq | `cherry-pick u3`, `revert HEAD` | refresh; "unmerged files" | `OPERATION_IN_PROGRESS { cherry-pick }`, no refresh | confirmed | refusal kind, stat |
| seq | `cherry-pick u3 u2` | refresh; "cherry-pick is already in progress" | `OPERATION_IN_PROGRESS { cherry-pick }`, no refresh | confirmed | stat |
| st | the four commands | refresh; "unmerged files" (`-n`: "your index file is unmerged"; a sequence: `sequencer/` written) | `WORKING_TREE_DIRTY { localChanges: ['c'] }`, refreshed, `sequencer/` written for a sequence | already-matches | none |
| none | `cherry-pick u3` | picks | picks | already-matches | none |
| rb | `cherry-pick u3`, `cherry-pick u3 u2` | refresh; "unmerged files" (a sequence: `sequencer/`) | `OPERATION_IN_PROGRESS { rebase }` | not-expressible | tsgit's replay refuses a detached `HEAD` (`replay-sequence.ts:146`), which every rebase stop leaves |
| cpr, mgr | `cherry-pick u3`, `cherry-pick u3 u2`, `revert HEAD` | runs: rc 0, commits, `CHERRY_PICK_HEAD` cleared | `OPERATION_IN_PROGRESS` | confirmed, other cause | new edge F ("Out of scope") |
| cp, mg, rb | `merge u3` | "Merging is not possible because you have unmerged files", nothing written | `OPERATION_IN_PROGRESS`, nothing written | confirmed, other cause | new edge G |
| st | `merge u3` | the same | `WORKING_TREE_DIRTY { c }` after deleting `c` and its stages | confirmed, other cause | new edge H (data loss) |

Totals for the replay commands: 13 confirmed, 5 already-matches, 2 not-expressible, 5 confirmed
with another cause (F, folded by commit 5c), 0 premise-wrong; `merge`: 5 cells with another cause (G, H, folded by commit 1a). Only
`cherry-pick.ts` and `revert.ts` call `openReplayRun`; `pull` reaches `merge`'s check (G, H);
`stash apply` and `rebase` start through checks of their own, which this cause does not reach,
so they were not probed for it.

**Which tsgit refusal is git's "unmerged files".** It is already mapped, on the same two
commands: with no marker (state st), tsgit refuses `WORKING_TREE_DIRTY { localChanges, untracked:
[] }` through `assertIndexAcceptsRun` (`assertCleanIndex`: the unmerged paths plus the staged
changes; `assertNoUnmergedEntries` under `noCommit`), after writing the sequencer of a sequence,
and the matrix pins it as git's. The fix sends the marker cells to that refusal, so its data is
today's: `localChanges` lists the unmerged and the staged paths (`['c', 'm', 'n']` after state cp,
whose stop staged `m` and `n`). No new error code and no new data shape (R-1444; it refused
`MERGE_HAS_CONFLICTS`).

**Throw or return.** Every cell that threw still throws: the kind changes from
`OPERATION_IN_PROGRESS` to `WORKING_TREE_DIRTY`, or stays `OPERATION_IN_PROGRESS` (seq × a sequence;
rb). No returning call starts throwing and no throwing call starts returning, so D-3 does not
apply. A caller that matched `OPERATION_IN_PROGRESS` over a conflicted stop now sees
`WORKING_TREE_DIRTY`: a verdict change under D-6, `fix(cherry-pick):`, no `!`.

**Trace.** `cherryPickRun` (`cherry-pick.ts:308`) and `revertRun` → `openReplayRun`
(`replay-sequence.ts:136`): `requireWorkTree`, `assertNoPendingOperation` (`:142`;
`repo-state.ts:702`: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, then the rebase state, the
first found refuses), `assertEverySourceLoadable`, the detached refusal (`:146`),
`resolveHeadCommit`, `resolveSequencerRevisions`; commit 5 adds `refreshIndexIfChanged` after them.
Then `assertIndexAcceptsRun` (`:157`) refuses the index, through `stopThenRethrow`, which writes a
sequence's sequencer first.

**The fix.**

```ts
// commands/internal/replay-sequence.ts
/** git's sequencer reads none of these markers: over unmerged entries its index check refuses instead. */
const MARKERS_THE_SEQUENCER_IGNORES: ReadonlyArray<PendingOperation> = [MERGE, CHERRY_PICK, REVERT];

export const openReplayRun = async (ctx, command, commits) => {
  requireWorkTree(ctx, command.operation);
  const unmerged = holdsUnmergedEntry(await readIndex(ctx));
  await assertNoPendingOperation(ctx, unmerged ? { except: MARKERS_THE_SEQUENCER_IGNORES } : {});
  await assertEverySourceLoadable(ctx);
  // the detached refusal, HEAD's commit and the revisions: unchanged
  await refreshIndexIfChanged(ctx);                                   // commit 5
  if (unmerged && isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};

/** git's `create_seq_dir`: a new sequence refuses while `sequencer/todo` names a command. */
const assertNoSequenceInProgress = async (ctx: Context): Promise<void> => {
  const first = (await readSequencerTodo(ctx))?.[0];
  if (first !== undefined) throw operationInProgress(first.command === 'revert' ? REVERT : CHERRY_PICK);
};
```

- `holdsUnmergedEntry` is a private stage test (`reset.ts:106` keeps the same test private).
- The rebase marker stays checked first: its cells are not expressible (detached `HEAD`), and
  their verdict is unchanged.
- An index with no unmerged entry keeps today's order and refusals, so edge F's cells (commit 5c replaces this gate) and the
  unit rows that refuse a stray `MERGE_HEAD` over a clean index (`cherry-pick.test.ts`, "Given
  another operation already in progress"; the same row in `revert.test.ts`) stay as they are.
- `isSequence` (`sequencer-revisions.ts:81`) is the test `cherryPickRun` already uses for
  `multiPick`. `readSequencerTodo` and `TodoCommand` (`'pick' | 'revert'`) exist.
- The added index read happens once per run: D-7's counter-case R-1410, no bench row.
- No new error code, no type change; every new symbol is private.

**Spike.** The same scratch copy plus this fix: the 13 confirmed cells match git on the refusal
class (mapped as above), `diff-files`, every file, `ls-files -s -v` and the state files
(`sequencer/` included); the 5 already-matches cells stay matched; the rb, F, G and H cells are
unchanged.

**Return shape.** The refusal kind and the index stat data. `fix(cherry-pick):`, no `!` (D-6).

### The folded octopus add/add (R-1441, fold E)

```
main and u both add aa ("x\nours\n" / "x\ntheirs\n"); u2 adds o2; git merge u2 u

                 store without the empty blob           store with it (an empty file in base)
git 2.56.1       aa = "x\nours\n", no markers           aa = markers over an empty base,
                 stages 2, 3; rc 1                      labels .merge_file_XXXXXX; stages 2, 3; rc 1
tsgit (base)     markers HEAD / u                       markers HEAD / u
```

**The pinned cell held on re-run**, with a typed call: `repo.merge.run({ rev: ['u2', 'u'] })`
(`MergeRunInput`, `merge.ts:167`; `strategy?: string | ReadonlyArray<string>`, `merge.ts:225`, for
the `-s resolve` cells).

**git's rule.** `git-merge-one-file` of v2.56.1, case "Added in both, but differently":
`orig=$(git unpack-file $(git hash-object /dev/null))`. `hash-object` without `-w` stores nothing,
so when the store lacks the empty blob `unpack-file` dies ("unable to read blob object e69de29…")
and `orig` is empty; `git merge-file "$src1" "" "$src2"` then fails ("Could not stat"), `src1`
stays our bytes, and `checkout-index -f --stage=2` followed by `cat "$src1" > "$4"` leaves the path
with our bytes in our mode, no markers. The script forces a conflict for every add/add (`test -z
"$1"`), so the stop and its state are a normal conflict stop. When the store holds the empty blob,
`merge-file` merges over an empty base and writes markers labelled with the three temporary names.
The upstream defect is the missing `-w`; D-4 binds, tsgit copies it, and the ruling records it.

| Cell | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| octopus, add/add on the last head, no empty blob | ours, no markers; stages 2 and 3; `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` of a stop; rc 1 | markers | confirmed | work-tree bytes |
| the same under `diff3` | ours, no markers | markers with a base line | confirmed | bytes |
| added by two of three heads (`u2` and `u`; `main` lacks it) | ours (`u2`'s bytes), no markers | markers | confirmed | bytes |
| `commit` after the stop | refuses (unmerged), rc 128; `aa` ours | `MERGE_HAS_CONFLICTS`; `aa` markers | confirmed (bytes; the refusal already matches) | bytes |
| `merge -s resolve u`, add/add | ours, no markers, rc 1 | markers | confirmed | bytes |
| `rebase -r` over an octopus whose last head adds `aa` | ours, no markers, rc 1 | markers | confirmed | bytes |
| `merge --abort` after the stop | `HEAD` restored | the same | already-matches | none |
| the empty blob in the store; merge and `diff3` | markers, temporary-name labels (`diff3`: a base line too) | markers `HEAD` / `u` | already-matches once the labels land (R-1440) | none |
| `-s resolve` add/add with the empty blob in the store | markers, temporary-name labels | `HEAD` / `u` | already-matches once the labels land | none |
| our side an empty file (the store then holds the empty blob) | markers, labels | `HEAD` / `u` | already-matches once the labels land | none |
| binary on both sides | ours (`merge-file` refuses binary) | ours | already-matches | none |
| `main` and the first head `u2` add `aa` (a conflict before the last head) | rc 2, nothing written | `OCTOPUS_MERGE_FAILED`, nothing written | already-matches | none |

Totals: 6 confirmed, 6 already-matches (3 of them only with the labels), 0 premise-wrong, 0
not-expressible. Both stores are pinned and the spike matches each. The `-s resolve` add/add cell
closes the add/add shape of the ledger entry "(merge -s resolve) The `resolve` strategy
content-merges what git's `merge-one-file` leaves alone" (`docs/known-divergences.md`, near line
537; D-11); its symlink and gitlink shapes stay recorded there.

**What a caller observes.** `merge.run` returns today's `conflict` arm: `conflicts: [{ path: 'aa',
type: 'add-add' }]`, `mergeHead`, `origHead`. The state files are today's. `aa` holds our bytes
with no markers, and stage 3 keeps theirs. Nothing leaves the repository: theirs stays in stage 3
and in the head's commit. But a caller that stages `aa` as it stands records ours and drops theirs
with no marker to warn it. That is git's outcome (D-4); the ruling records it. Nothing is written
outside the repository, so no security sign-off is needed.

**Trace.** `octopusMerge` → `advance` → `mergeStep` → `mergePath` → `resolveOctopusEntry`
(`content`) → `mergeOneFile` (`octopus-merge.ts:97`): `blobBytes` reads an absent base as empty,
`mergeContent` marks the conflict, `contentConflict` types it `add-add`.
`writeOctopusConflict` (`octopus-worktree.ts:82`) writes `conflictContent`. Callers: `octopusAttempt`
(`merge.ts:1451`; octopus and `-s resolve`) and `attemptOctopus` (`rebase-merges-steps.ts:317`).

**The fix.**

```ts
// commands/internal/octopus-merge.ts mergeOneFile, after the blobs are read, before the labels
if (base === undefined && !(await storeHoldsEmptyBlob(ctx))) {
  return { kind: 'conflict', conflict: contentConflict(path, sides, ours) };
}

/** `git-merge-one-file` reads the empty blob it hashed without writing it: an add/add merges only when the store holds it. */
const storeHoldsEmptyBlob = (ctx: Context): Promise<boolean> =>
  hasObject(ctx, emptyBlobOid(ctx.hashConfig));
```

- The arm returns before the labels are drawn (git's `merge-file` writes nothing there); with
  the empty blob present the labels of R-1440 are drawn and used, the base label included under
  `diff3`. The two folds share `mergeOneFile` and nothing else.
- `mergedMode` stays `head.mode`: git checks out stage 2.
- `hasObject` (`has-object.ts`) is a local probe that never asks a promisor; `emptyBlobOid`
  (`object-id.ts:116`) follows the repository's hash (R-1445).
- One object probe per add/add path the content merge reaches, not per index entry: not a hot
  path, so no bench row (D-7's trigger is per-entry work on a hot path).
- No new refusal, error code or type.

**Spike.** The same scratch copy plus this fix: all 13 cells (12 rows) match git on every file (labels
normalised), `ls-files -s -v`, the state files and `diff-files`.

**Return shape.** Work-tree bytes only. `fix(merge):`, no `!` (D-6).

### The folded merge refusal over unmerged files (R-1448, edges H and G)

```
a stash apply stopped on c (stages 1, 2, 3; markers in c; no marker file); u3 adds n

                   git 2.56.1 (rc 128)                       tsgit at the base
merge u3           "Merging is not possible because you      WORKING_TREE_DIRTY { localChanges: ['c'] }
                   have unmerged files"; nothing written     c deleted, its 3 stages dropped,
                                                             ORIG_HEAD and AUTO_MERGE overwritten
merge ff (ff)      the same                                  returns fast-forward: HEAD moved, stages dropped
merge base         the same                                  returns up-to-date, ORIG_HEAD overwritten
```

**Trace, to the line** (scratch copy with probes in `rewind` and after the snapshot; the typed
call `repo.merge.run(input)`, `const input: MergeRunInput = { rev: 'u3' }`, `MergeRunInput` at
`src/application/commands/merge.ts:167`):

1. The missing guard: `computeMerge` (`merge.ts:508`) checks the pending markers
   (`assertNoPendingOperation`, `merge.ts:526`) and never the index's stages. git checks them first
   (`builtin/merge.c:1472`, `repo_read_index_unmerged` → `die_resolve_conflict("merge")`, before
   `MERGE_HEAD` at `:1474` and `CHERRY_PICK_HEAD` at `:1486`, before the `--squash` checks at
   `:1503`).
2. `twoHeadMerge` writes `ORIG_HEAD` (`merge.ts:689`), then `stagedChanges` → `indexDifferences`
   reports `c` as staged (`staged: ['c']`; traced). The ort strategy does not enter the trivial
   branch (`entersTrivialBranch` false), so no early refusal.
3. `snapshotBeforeStrategies` (`merge.ts:764`) → `snapshotLocalChanges` (`stash.ts:843`) stores a
   snapshot of the unmerged index (traced: an id is returned).
4. `runStrategies` (`merge.ts:847`) skips every strategy on the staged path (`:858`), so
   `tryStrategies` (`merge.ts:830`) calls `rewind` (`:840`).
5. **The destructive step**: `rewind` (`merge.ts:885`). `hardResetWorktreeToCommit` (`:890`)
   replaces the three stages with `HEAD`'s stage-0 `c` and the markers with `HEAD`'s bytes (traced
   index after it: `c:0`, `keep:0`), then `restoreSnapshot` (`:893`, `stash.ts:863`, an indexed
   apply) restores a snapshot whose index tree has no `c`, which deletes `c` from the index and the
   work tree.
6. `unhandledMerge` (`:897`) then throws `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: []
   }` (`code` `WORKING_TREE_DIRTY`), the refusal git's message maps to, after the damage.

The octopus (`manyHeadMerge`, `merge.ts:1110`) reaches the same `rewind`. A fast-forward
(`fastForwardOrSquash`, `:726`) never reaches it: it checks out the target over the unmerged index
and drops the stages. An up-to-date merge returns at `:692`/`:697`, after `writeOrigHead`.
`--autostash` (`underAutostash`, `:597`) commits a merge that leaves `c` deleted.

**Every caller of the destructive step.** `rewind` is private to `merge.ts`; its callers are
`tryStrategies` and `runStrategies`, reached from `twoHeadMerge` and `manyHeadMerge`, so from
`mergeRun`: `merge.run`, `pull` merging (`pull.ts:519`), `submodule update --merge`
(`submodule.ts:887`). `snapshotLocalChanges` and `restoreSnapshot` have no caller outside
`merge.ts`. `hardResetWorktreeToCommit` (`reset-worktree.ts:63`) has no other caller in
`src/application/commands`.

**git's rule, pinned** (git 2.56.1, scrubbed; states prepared with real git, each copied for both
tools; `scratchpad/r1448/seed.sh`, `cell.sh`, `cells.test.ts`; every work-tree file, `ls-files -s
-v`, `HEAD` and its parents, every ref, the stash list and the state files `MERGE_HEAD`,
`CHERRY_PICK_HEAD`, `REVERT_HEAD`, `AUTO_MERGE`, `ORIG_HEAD`, `MERGE_MSG`, `MERGE_MODE`,
`MERGE_AUTOSTASH`, `SQUASH_MSG`, `FETCH_HEAD`, `REBASE_HEAD`, `sequencer/`, `rebase-merge/`
compared). A merge over any unmerged entry dies rc 128, "Merging is not possible because you have
unmerged files", with nothing written, for every form and every marker: the check precedes every
other. A pull dies the same way ("Pulling is not possible …", rc 128) before it fetches: no
`FETCH_HEAD`, no remote-tracking ref.

States: **st** a stash apply stopped on `c` (no marker); **co** a `checkout -m` stopped on `c` (no
marker, `HEAD` moved to `x`); **cp** a cherry-pick stopped; **rv** a revert stopped; **mg** a merge
stopped; **rb** a rebase stopped (`HEAD` detached). Commands, typed: the ten merges `merge u3` (true,
unrelated to `c`), `merge u5` (touches `c`), `merge ff` (a fast-forward from `main`), `merge u3 u4`,
`--squash`, `--no-commit`, `--autostash`, `merge base` (up to date), `--ff-only u3`, `--ff-only ff`
(`MergeRunInput`: `rev`, `squash` `:204`, `commit` `:212`, `autostash` `:191`, `fastForward`
`:178`); `pull --no-rebase origin u3` and `pull --rebase origin u3` through the twin harness's
`backendTransport` (`test/integration/http-backend-transport.ts:51`; `PullOptions`, `pull.ts:65`:
`remote`, `ref` `:73`, `rebase` `:90`).

| States | Commands | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|---|
| st, co | `merge u3`, `merge u5`, `--no-commit`, `merge u3 u4`, `--squash`, pull merging; co: `merge ff` (a true merge from `x`) | refuses, nothing written | `c` deleted, its stages dropped, `ORIG_HEAD`/`AUTO_MERGE` overwritten; throws `WORKING_TREE_DIRTY` (`MERGE_STRATEGY_FAILED` for the octopus); pull also fetched | confirmed | **data loss** (13 cells) |
| st, co | `--autostash` | refuses | returns `merge`: a merge commit with `c` deleted | confirmed | **data loss** (2) |
| st | `merge ff`, `--ff-only ff` | refuses | returns `fast-forward`: `HEAD` moved, the three stages dropped, `c` kept | confirmed | **data loss** (stages; 2) |
| st, co | `merge base`; `--ff-only u3`; co: `--ff-only ff` | refuses | returns `up-to-date` or throws `NON_FAST_FORWARD`; `ORIG_HEAD` overwritten (`AUTO_MERGE` removed after up-to-date) | confirmed | state file, verdict (5) |
| st, co | pull rebasing | refuses before fetching | `WORKING_TREE_DIRTY`, nothing written | already-matches | none (2) |
| cp, rv, mg, rb | the ten merges, both pulls | "unmerged files", nothing written | `OPERATION_IN_PROGRESS` (the marker's operation), nothing written | confirmed | refusal kind (48; edge G) |

Totals: 70 confirmed (17 data loss), 2 already-matches, 0 premise-wrong, 0 not-expressible.

**The other commands over the same states (lesson 038, D-5).** st, co, cp and mg × `rebase u3`,
`cherry-pick u3`, `revert HEAD`, `stash push`, `stash apply`, `stash pop`, `checkout ff`, `reset
--hard`, `reset --mixed`, `commit`, `merge --abort`, `merge --continue` (`RebaseRunInput`
`rebase.ts:208`, `CherryPickRunInput` `cherry-pick.ts:76`, `RevertRunInput` `revert.ts:80`,
`StashPushInput` `stash.ts:164`, `StashApplyInput` `stash.ts:1123`, `CheckoutSwitchOptions`
`checkout.ts:96`, `ResetOptions` `reset.ts:46`, `CommitOptions` `commit.ts:65`; `merge.abort` and
`merge.continue` take none): 48 cells. None deletes, drops a stage or writes where git refuses:
every state matches git. The refusals are today's mappings (stash and `checkout`:
`MERGE_HAS_CONFLICTS`; `commit`: `MERGE_HAS_CONFLICTS`; `--abort`/`--continue` without
`MERGE_HEAD`: `NO_OPERATION_IN_PROGRESS`; both resets run, as git's). The cp/mg pick and revert
cells are fold D's. Two cells differ on the refusal kind only: cp, mg × `rebase` (git "cannot
rebase: You have unstaged changes", tsgit `OPERATION_IN_PROGRESS`): folded by the marker policy
(R-1454, "The folded marker policy"). **No further data-loss cell among these 48.**

**One guard covers H and G.** Both come from the same missing check at the same place; git's check
precedes the marker check, so a guard placed ahead of `assertNoPendingOperation` answers both:

```ts
// commands/merge.ts, computeMerge
const input = overBranchOptions(await branchMergeOptions(ctx, branch), given);
await assertNoUnmergedEntries(ctx);          // new: git's repo_read_index_unmerged, first
await assertSquashCompatible(ctx, input);
await assertNoPendingOperation(ctx);

// commands/pull.ts, planPull (R-1450)
const settled = await settleFastForward(ctx, given);
await assertNoUnmergedEntries(ctx);          // new: git's pull dies before it fetches
await assertNoPendingOperation(ctx);
```

- `assertNoUnmergedEntries` (`commands/internal/clean-work-tree.ts:255`) exists and is exported: it
  throws `workingTreeDirty({ localChanges: <unmerged paths>, untracked: [] })` through
  `refuseDirty`. It is the refusal the replay already throws for git's "your index file is unmerged"
  under `--no-commit`, so the refusal kind and data are an existing pair (R-1449).
- Placed before `assertSquashCompatible`, as git checks the stages before `--squash`/`--no-ff`.
  After the configuration checks, which git also makes first (`repo_config` at `merge.c:1400`).
- Nothing in the strategy loop, the snapshot, `rewind` (R-1363) or the fast-forward changes: the
  guard makes them unreachable over unmerged entries. R-1363 is not reopened.
- `mergeRun` covers `merge.run`, pull merging and `submodule update --merge` (predicted, not
  probed: it calls `mergeRun` in the submodule; a submodule with an unmerged index is the one-line
  proof).
- Pull needs its own call: after the merge guard alone, the pull cells keep a fetched
  `refs/remotes/origin/u3` and `FETCH_HEAD` that git never writes; R-1450 puts the call in commit 1a.
- One index read per run: D-7's counter-case R-1410 (once per command run), no bench row.

**What tsgit throws, and D-3.** After the fix, every cell above throws `WORKING_TREE_DIRTY {
localChanges: ['c'], untracked: [] }`. Six calls that **returned** now throw: st × `merge ff`,
`--ff-only ff`, `merge base`, `--autostash`; co × `merge base`, `--autostash`. Under D-3 the commit
is breaking: `fix(merge)!:`. The cells that threw `OPERATION_IN_PROGRESS`, `NON_FAST_FORWARD` or
`MERGE_STRATEGY_FAILED` change kind (D-6). An index with no unmerged entry keeps today's order and
refusals: the cpr/mgr merge and pull cells below still refuse `OPERATION_IN_PROGRESS`, as git does.

**Spike** (`scratchpad/r1448/spike-src`, on top of the R-1441 spike): every one of the 72 cells
matches git on every compared file, index line, ref, stash entry and state file, with git's refusal
class; the 48 other-command cells are unchanged.

### The folded leftover-marker pick (R-1448, edge F)

```
a cherry-pick stopped on c, then `checkout HEAD -- c`: CHERRY_PICK_HEAD + MERGE_MSG, index = HEAD

                git 2.56.1                                        tsgit at the base
cherry-pick u3  rc 0; one-parent commit; CHERRY_PICK_HEAD and     OPERATION_IN_PROGRESS { cherry-pick }
                MERGE_MSG removed
```

**Trace.** `openReplayRun` (`replay-sequence.ts:136`) calls `assertNoPendingOperation(ctx)`
(`:142`; `primitives/internal/repo-state.ts:702`: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
the rebase state, first found refuses) before anything else. Fold D (commit 5a) excepts the three
markers only over unmerged entries. Two more steps decide the state git leaves: the committed arm of
`cherryPickRun`'s loop (`cherry-pick.ts:195`) and of `revertRun`'s (`revert.ts:259`) keep a leftover
`CHERRY_PICK_HEAD` and `MERGE_MSG`; both runs end with `clearSequencer` (`cherry-pick.ts:207`,
`revert.ts:272`, `sequencer-state.ts:126`) even for a single pick, which deletes a `sequencer/` git
keeps.

**git's rule, pinned.** `sequencer.c` reads no `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD`
before it picks (fold D). A committing pick or revert writes one-parent commits (a leftover
`MERGE_HEAD` does not make a merge commit), then `CHERRY_PICK_HEAD` and `MERGE_MSG` are gone;
`MERGE_HEAD`, `MERGE_MODE` and `REVERT_HEAD` stay; `AUTO_MERGE` is rewritten. A single pick or
revert keeps a `sequencer/` it did not write. A sequence refuses "cherry-pick is already in
progress" (rc 128) while `sequencer/todo` stands, with or without a marker. Over a rebase in progress
git picks onto the detached `HEAD`; tsgit keeps `OPERATION_IN_PROGRESS { rebase }` (not expressible).

States (index clean): **cpr**, **mgr**, **rvr** a cherry-pick, a merge, a revert stopped then
undone to `HEAD`; **seqr** a cherry-pick sequence stopped then undone (`sequencer/` and
`CHERRY_PICK_HEAD`); **seqn** seqr with `CHERRY_PICK_HEAD` and `MERGE_MSG` removed (a leftover
`sequencer/` alone); **rbr** a rebase stopped then undone; **none**. Commands: `cherry-pick u3`,
`cherry-pick u3 u4`, `revert HEAD`, `cherry-pick -n u3` (`CherryPickRunInput`, `RevertRunInput`
above).

| States | Commands | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|---|
| cpr, mgr, rvr | pick, sequence, revert | rc 0, commits; `CHERRY_PICK_HEAD`, `MERGE_MSG` removed | `OPERATION_IN_PROGRESS` | confirmed | verdict, refs, files (9) |
| seqr | pick, revert | rc 0; `sequencer/` kept | `OPERATION_IN_PROGRESS` | confirmed | verdict, refs, files (2) |
| seqr | sequence | "already in progress" | `OPERATION_IN_PROGRESS { cherry-pick }` | already-matches | none (1) |
| seqn | pick, revert | rc 0; `sequencer/` kept | commits, deletes `sequencer/` | confirmed | state file (2) |
| seqn | sequence | "already in progress", nothing written | **returns** `picked`, two commits | confirmed | verdict, refs, files (1) |
| cpr, mgr, rvr, seqr | `-n` | rc 0; `MERGE_MSG` rewritten to the pick's message | `OPERATION_IN_PROGRESS`; after the fix it runs and leaves the old `MERGE_MSG` | confirmed | the ledger entry "(cherry-pick, revert) A fresh `--no-commit` run writes no `MERGE_MSG`", folded by R-1454 (commit 5e) (4) |
| rbr | the four | rc 0 on a detached `HEAD` | `OPERATION_IN_PROGRESS { rebase }` | not-expressible | tsgit's replay refuses a detached `HEAD` (4) |
| none | pick, sequence, revert | picks | picks | already-matches | none (3) |

Totals: 14 confirmed, 4 confirmed that need the no-commit fold (commit 5e), 4 already-matches, 4 not-expressible, 0
premise-wrong.

**The fix** (it replaces fold D's conditional):

```ts
// commands/internal/replay-sequence.ts
export const openReplayRun = async (ctx, command, commits) => {
  requireWorkTree(ctx, command.operation);
  await assertNoPendingOperation(ctx, { except: MARKERS_THE_SEQUENCER_IGNORES });
  await assertEverySourceLoadable(ctx);
  // the detached refusal, HEAD's commit, the revisions, refreshIndexIfChanged: unchanged
  if (isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};

// cherry-pick.ts and revert.ts, the committed arm of the loop, and the end of the run
if (outcome.kind === 'committed') {
  await clearPickStopState(ctx);           // clearCherryPickHead + clearMergeMsg
  ...
}
if (multiPick) await clearSequencer(ctx); // a single pick leaves a sequencer/ it did not write
```

- `clearCherryPickHead` (`internal/cherry-pick-state.ts:24`) and `clearMergeMsg`
  (`internal/merge-state.ts:131`) exist; `clearPickStopState` is a two-line helper in
  `replay-sequence.ts`, exported inside the application layer only. Over a clean
  start they are no-ops (both files absent), so every existing row keeps its state.
- `multiPick` is `cherryPickRun`'s existing `isSequence` flag; `revertRun` computes the same.
- fold D's index read in `openReplayRun` goes away: the except list no longer depends on it.
- `REBASE` stays checked: its cells are not expressible.
- The unit rows "Given another operation already in progress" in `cherry-pick.test.ts` and
  `revert.test.ts` (a stray `MERGE_HEAD` over a clean index refuses) encode the old refusal; this
  commit rewrites them to git's run.

**The other callers of `assertNoPendingOperation`** keep their call unchanged: `merge.ts:526`,
`pull.ts:370`, `rebase.ts:1111`, `commit.ts:120`, `add.ts:268`, `mv.ts:163`,
`sparse-checkout.ts:86`. Probed over cpr, mgr, rvr, seqr, rbr, none: `merge` (ten forms), both
pulls (not over seqr), `rebase u3`, `commit`, `mv keep keep2` (`MvOptions`, `mv.ts:82`): 78 cells, every tsgit
result identical before and after the spike. `commit` matches git in all 6. The rest split: merge
and pull under `CHERRY_PICK_HEAD` or `MERGE_HEAD` match git's refusal, except that git's pull fetches
before it refuses under `CHERRY_PICK_HEAD`; under `REVERT_HEAD` or a rebase git merges and pulls
where tsgit refuses; `rebase` and `mv` refuse markers git ignores. All are pre-existing and
unchanged by this fold; R-1454 folds them with `sparse-checkout` (ledger entry 32.61) in "The
folded marker policy", which replaces this list of calls with one table. `add` excepts all four
markers, as git checks none.

**Throw or return, D-3.** The F cells that threw now return (not breaking). The seqn sequence cell
**returned** and now throws `OPERATION_IN_PROGRESS { cherry-pick }`, as git refuses: a returning
call starts throwing, so the commit is breaking, `fix(cherry-pick)!:`.

**Spike.** The same scratch copy plus this fix: the 14 confirmed cells match git on every compared
file and state file, the 4 already-matches stay matched; the 4 `-n` cells run and differ only on
`MERGE_MSG`; with the no-commit fold (commit 5e) on top, all 4 and the none × `-n` control match
git (re-run this round on `scratchpad/r1454/spike-src`); the rbr cells are unchanged.

### The folded no-commit state (R-1454, fold 1)

```
none state (main = base, main, main2); u3 adds n, u4 adds o, x edits c (conflicts with main2)

                          git 2.56.1                                  tsgit at the base
cherry-pick -n u3         MERGE_MSG "u3\n"                            no MERGE_MSG
cherry-pick -n u3 x u4    stops on x: UU c, MERGE_MSG "x … # Conflicts",   stops on x: UU c, no MERGE_MSG,
                          sequencer/ (todo: x, u4; no-commit = true)  no sequencer/
  then --abort            rc 0, tree back to main2                    NO_OPERATION_IN_PROGRESS
revert -n HEAD            REVERT_HEAD + MERGE_MSG 'Revert "main2"'    neither
  then --continue         commits 'Revert "main2"'                    NO_OPERATION_IN_PROGRESS
```

**Re-run of the pinned cell.** The previous round's cell holds: `git cherry-pick -n u3` rewrites
`MERGE_MSG` to `u3`; `repo.cherryPick.run(input)`, `const input: CherryPickRunInput = { commits:
['u3'], noCommit: true }` (`CherryPickRunInput`, `cherry-pick.ts:76`), returns `no-commit` and
writes none (the 4 F `-n` cells and the none control, `scratchpad/r1454/nc.sh`).

**Trace.** `cherryPickRun` (`cherry-pick.ts:330`) and `revertRun` (`revert.ts:291`) hand a no-commit
run to `runNoCommitReplay` (`replay-sequence.ts:281`). It accumulates the replays under one lock and
commits the index, and nothing else: no `writeNoCommitMarkers`, no `stopSequence`. Its sibling
`resumeNoCommitReplay` (`:310`, R-1384) already writes both: the markers through
`ReplayCommand.writeNoCommitMarkers` (`:92`; cherry-pick's at `cherry-pick.ts:134` writes
`MERGE_MSG`, revert's at `revert.ts:131` writes `REVERT_HEAD` and `MERGE_MSG`), and the sequencer
through `stopSequence` (`:429`), which writes only for a multi-commit run. The `-x` gap of the
second ledger entry is in cherry-pick's `writeNoCommitMarkers`: it writes `cData.message`, never
`messageDraft(…, recordOrigin)` (`cherry-pick.ts:243`), because the hook gets no options.

**git's rule, pinned** (git 2.56.1, scrubbed, `core.editor=true`; `scratchpad/r1454/f1cell.sh`,
`f1cells.test.ts`, `f1cmp.sh`; every work-tree file, `ls-files -s -v`, `HEAD`, refs and the state
files compared). Typed calls: `repo.cherryPick.run` and `repo.revert.run` with `noCommit: true`
(`CherryPickRunInput` `cherry-pick.ts:76`, `recordOrigin` included; `RevertRunInput`
`revert.ts:80`); `continue`, `skip`, `abort` (`CherryPickNamespace`
`internal/cherry-pick-namespace.ts:18`, `RevertNamespace` `internal/revert-namespace.ts:18`);
`repo.add(['c'])` (`AddOptions` `add.ts:149`); `repo.commit({ message: '' })` and `{ message:
'given' }` (`CommitOptions` `commit.ts:65`).

- A no-commit run writes `MERGE_MSG` with the last applied commit's message, or the stopped one's
  with the `# Conflicts:` block. `-x` adds git's footer and a final newline.
- A cherry-pick writes no `CHERRY_PICK_HEAD`, so `--continue`, `--skip` and `--abort` after a single
  `-n` pick refuse ("no cherry-pick or revert in progress", rc 128). Today's
  `NO_OPERATION_IN_PROGRESS` already matches.
- A revert writes `REVERT_HEAD`, clean or conflicted. `--continue` then commits the draft, `--skip`
  and `--abort` reset to `HEAD`, as for a committing revert's stop.
- A multi-commit run that stops writes `sequencer/` with `todo` from the stopped commit, `opts`
  holding `no-commit = true`, `head` and `abort-safety`. `--abort` restores the pre-run tree,
  `--skip` drops the stopped commit and applies the rest without committing (R-1384's path),
  `--continue` after `add` refuses "your local changes would be overwritten" (tsgit
  `WORKING_TREE_DIRTY { localChanges: ['c', 'n'] }`, the same class). A clean multi-commit run
  leaves no `sequencer/`.
- A following `commit`: git takes `MERGE_MSG` (comments stripped with an editor, kept with
  `--no-edit`) and removes it and `REVERT_HEAD`. For a revert tsgit's `commit({ message: '' })`
  takes it too once `REVERT_HEAD` exists (requirement 21). For a cherry-pick, with no marker, tsgit
  refuses `EMPTY_COMMIT_MESSAGE`: new edge L, a different fix (`commit.ts:282` reads `MERGE_MSG`
  only under a marker). `commit({ message: 'given' })` matches in both. The rows run git's `commit`
  with `core.editor=true`, the form whose message tsgit's empty-message draft reproduces.

Cells (40): single and multi, clean and conflicted, cherry-pick and revert, `-x` (3), each alone
and then `commit`, `--continue`, `--skip`, `--abort`.

| Cells | git 2.56.1 | tsgit at the base | Class | Impact |
|---|---|---|---|---|
| the 8 runs alone and their `--continue`/`--skip`/`--abort`/`commit` followers (37) | state above | 2 match (`commit -m` after a clean single run); 35 differ: no `MERGE_MSG`, no `REVERT_HEAD`, no `sequencer/`, followers refuse `NO_OPERATION_IN_PROGRESS` or `EMPTY_COMMIT_MESSAGE` | confirmed | state files, verdict (35) |
| `-x` single, multi stopped, multi then `--continue` (3) | footer in `MERGE_MSG`; sequencer as above | no `MERGE_MSG`, no `sequencer/` | confirmed | state files (3) |

Totals: 38 confirmed, 2 already-matches, 0 premise-wrong, 0 not-expressible.

**The fix: the fresh run writes what the resumed run writes.**

```ts
// commands/internal/replay-sequence.ts
export interface ReplayCommand {
  // ...
  readonly writeNoCommitMarkers: (
    ctx: Context,
    replayed: Replayed,
    conflicts: ReadonlyArray<MergeConflict> | undefined,
    opts: SequencerOpts,                                   // new: recordOrigin reaches the draft
  ) => Promise<void>;
}

export const runNoCommitReplay = async (ctx, command, todo, resume: NoCommitResume) => {
  const lock = await acquireIndexLock(ctx);
  try {
    const replayed = await accumulateReplays(ctx, lock, command, todo);
    if (replayed.kind === 'conflict') {
      await command.writeNoCommitMarkers(ctx, replayed.replayed, replayed.conflicts, resume.opts);
      await stopSequence(ctx, command, { ...resume, remaining: todo.slice(replayed.at) }, resume.opts);
      return noCommitConflict(replayed, todo.length);
    }
    await lock.commit(replayed.index.entries, 'replace');
    if (replayed.last !== undefined)
      await command.writeNoCommitMarkers(ctx, replayed.last, undefined, resume.opts);
    return { kind: 'no-commit', sources: todo };
  } finally {
    await lock.release();
  }
};
```

- The two bodies now differ only by `resumeNoCommitReplay`'s closing `clearSequencer`. The shared
  part becomes one private `applyNoCommit(ctx, command, todo, resume)`; `runNoCommitReplay` returns
  it, `resumeNoCommitReplay` adds `clearSequencer` after a clean end. Each stays under 20 lines.
- `cherryPickRun` passes `{ seq, opts: { ...sequencerOptsOf(opts), noCommit }, currentHead: ourId
  }`; `revertRun` passes `{ seq, opts: { ...REVERT_SEQUENCER_OPTS, noCommit }, currentHead: ourId
  }`. Both values exist at the call already (`assertIndexAcceptsRun` takes them).
- Cherry-pick's `writeNoCommitMarkers` writes `withConflictBlock(noCommitDraft(cData.message,
  source, opts.recordOrigin), conflicts)`, where `noCommitDraft` adds the final newline git's file
  holds under `-x` (the spike missed it on the clean `-x` cell; the conflict block already ends
  with one). Revert's ignores `opts`. The resumed call passes `resume.opts`, which is how the `-x`
  resume ledger entry closes (that path was pinned by the entry itself and is not re-pinned here:
  it needs a `-x -n` sequence first refused on an unmerged index; the rows add it).
- The sequencer is written after the replays, where git writes it before the first one. The two
  orders leave the same files on every observable path: a run that cannot start fails in
  `assertIndexAcceptsRun`, which already writes it (`stopThenRethrow`).

**Throw or return, D-3.** The followers that threw `NO_OPERATION_IN_PROGRESS` (`revert.continue`,
`revert.skip`, `revert.abort` after a revert; `abort` and `skip` after a stopped multi-commit run)
and `commit({ message: '' })` after a revert now return: not breaking. One call that returned now
throws: a **no-commit** cherry-pick or revert sequence started over the `sequencer/` a conflicted
no-commit sequence now leaves, once the conflict is staged. It throws `OPERATION_IN_PROGRESS`
(R-1453's rule; git refuses "a cherry-pick or revert is already in progress"). Before, no
`sequencer/` was left, and a no-commit run accepts staged changes, so it ran. A committing
sequence there threw `WORKING_TREE_DIRTY` and now throws `OPERATION_IN_PROGRESS`, since the
sequencer check comes first (D-6). A single pick or revert still runs (R-1448). The commit is
breaking: `fix(cherry-pick)!:`. The fold also writes `REVERT_HEAD` where none was written. That
starts no throw once the marker policy (commit 5d) lands first: no row of the policy table
refuses `REVERT_HEAD`. Before 5d, `merge`, `pull`, `rebase`, `mv` and `sparse-checkout` refuse it.
Hence the order 5d, then 5e.

**Spike** (`scratchpad/r1454/spike-src`, on top of the R-1448 spike): 25 of the 40 cells match git
as probed (`commit --no-edit` as the follower). Two more are predicted to match under the design:
`revert -n HEAD~1`, `add`, then `commit`, whose only difference is the `# Conflicts:` lines git's
`--no-edit` keeps. git's editor form drops them, as tsgit's draft does (`scratchpad/r1454/edit.sh`).
The other is the clean `-x` cell, whose only difference is the final newline `noCommitDraft`
adds. That makes 27. The other 13 differ only through two edges
with another fix. New edge L: 4 cells, a cherry-pick then `commit({ message: '' })`. Ledger entry
"(sequencer) `sequencer/todo` names each commit by its full id": 9 cells, the stopped multi-commit
runs. Their rows wait for those edges, and are never narrowed (D-11). The 5 F `-n` rows held last
round match.

**What the fix covers of the ledger entry.** All of it: `MERGE_MSG` (clean, conflicted, `-x`),
`REVERT_HEAD`, the stopped multi-commit `sequencer/`, and `--abort` restoring the pre-run tree.
Nothing in the entry needs another fix. The documentation phase removes it and the `-x` resume
entry.

### The folded marker policy (R-1454, folds I, J, K and ledger 32.61)

```
a clean index; a leftover REVERT_HEAD (a revert stopped, then `checkout HEAD -- c`)

               git 2.56.1                 tsgit at the base
merge u3       merges, REVERT_HEAD kept   OPERATION_IN_PROGRESS { revert }
rebase u3      rebases                    OPERATION_IN_PROGRESS { revert }
mv keep keep2  moves                      OPERATION_IN_PROGRESS { revert }
```

**Re-run of the pinned cells.** The previous round's I, J and K cells hold with typed calls (the
table below): `merge` and `pull` under `REVERT_HEAD` or a rebase, `rebase` under the four
clean-index markers, `mv` under every marker. git's pull still fetches before it refuses under
`CHERRY_PICK_HEAD`. The refusal-kind cells of `rebase` over unmerged entries are 5, not 2: rv, seq
and mas join cp and mg.

**The guards** (every "operation in progress" check in `src/`):

| Command | Check today | Where |
|---|---|---|
| `merge` (and pull merging, `submodule update --merge`, through `mergeRun`) | `assertNoPendingOperation(ctx)` | `merge.ts:526` |
| `pull` | `assertNoPendingOperation(ctx)` before the fetch | `pull.ts:370` |
| `rebase` (and pull rebasing) | `amInProgress`, `rebaseStateExists`, then `assertNoPendingOperation(ctx)` | `rebase.ts:1109`–`1111` |
| `commit` | `assertNoPendingOperation(ctx, { except: allowedPendingOf(markers) })` | `commit.ts:120` |
| `add` | `assertNoPendingOperation(ctx, { except: [MERGE, CHERRY_PICK, REVERT, REBASE] })` (refuses none) | `add.ts:268` |
| `mv` | `assertNoPendingOperation(ctx)` | `mv.ts:163` |
| `sparse-checkout` (every verb: list, set, add, reapply, disable, through `assertSparseReady`) | `assertNoPendingOperation(ctx)` | `sparse-checkout.ts:86` |
| `cherry-pick`, `revert` (`openReplayRun`) | `assertNoPendingOperation(ctx, …)`, then a sequence's `sequencer/todo` check | `replay-sequence.ts:142` (commit 5c) |
| `reset --soft` | `MERGE_HEAD` or an unmerged entry: `OPERATION_IN_PROGRESS { merge }` | `reset.ts:103` |

`assertNoPendingOperation` is `primitives/internal/repo-state.ts:702`. Its markers
(`PENDING_MARKERS`, `:683`) are `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` and a rebase in
progress (`rebaseStateExists`, `:663`: `rebase-merge/`, or `rebase-apply/` without `applying`).
`sequencer/todo` is read only by the replay. tsgit models no `am` command beyond `amInProgress`
(`:671`), which only `rebase` reads, and reads no `BISECT_LOG`. `MERGE_AUTOSTASH` is read only by
the autostash apply.

**The matrix, pinned** (git 2.56.1, scrubbed; `scratchpad/r1454/seed2.sh`, `cell2.sh`,
`cells2.test.ts`, `cmp2.sh`, `classify.awk`; every work-tree file, `ls-files -s -v`, `HEAD` and its
parents, every ref, the stash list, the state files of the R-1448 matrix plus `BISECT_LOG`,
`BISECT_START`, `info/sparse-checkout`, `config.worktree` and the `extensions`/`core.sparse*`
keys). States, each built with real git and copied for both tools.

- Clean index: **none**, **mgr**, **cpr**, **rvr**, **seqr**, **seqn**, **rbr** (R-1448).
  **rbar**: `rebase --apply` stopped, then undone. **amr**: `am -3` stopped, then undone
  (`rebase-apply/applying`). **bis**: `bisect start` (`BISECT_LOG`, no checkout). **asr**: a
  conflicted `merge --autostash` with `MERGE_HEAD`, `MERGE_MODE` and `MERGE_MSG` removed (a
  leftover `MERGE_AUTOSTASH`).
- Unmerged index: **st**, **cp**, **rv**, **mg**, **rb** (R-1448). **seq**: a sequence stopped
  (`CHERRY_PICK_HEAD` and `sequencer/`). **rba**: `rebase --apply` stopped. **am**: `am -3` stopped.
  **mas**: a conflicted `merge --autostash` (`MERGE_HEAD` and `MERGE_AUTOSTASH`).

Commands (13), typed:

| Command | Typed tsgit call |
|---|---|
| `merge u3` | `repo.merge.run({ rev: 'u3' })` (`MergeRunInput` `merge.ts:167`) |
| `merge ff` | `repo.merge.run({ rev: 'ff' })` |
| pull merging, pull rebasing | `pull(ctx, { remote: 'origin', ref: 'u3', rebase })` (`PullOptions` `pull.ts:65`) |
| `rebase u3` | `repo.rebase.run({ upstream: 'u3' })` (`RebaseRunInput` `rebase.ts:208`) |
| `commit -m x` | `repo.commit({ message: 'x' })` (`CommitOptions` `commit.ts:65`) |
| `add keep` | `repo.add(['keep'])` (`AddOptions` `add.ts:149`) |
| `mv keep keep2` | `repo.mv(['keep'], 'keep2')` (`MvOptions` `mv.ts:82`) |
| `sparse-checkout set dir` | `repo.sparseCheckout.set({ patterns: ['dir'] })` (`SparseCheckoutSetInput` `sparse-checkout.ts:56`) |
| `sparse-checkout disable` | `repo.sparseCheckout.disable()` (`SparseCheckoutDisableInput` `sparse-checkout.ts:71`) |
| `cherry-pick u3`, `revert HEAD` | `CherryPickRunInput` `cherry-pick.ts:76`, `RevertRunInput` `revert.ts:80` |
| `reset --soft HEAD` | `repo.reset({ mode: 'soft', rev: 'HEAD' })` (`ResetOptions` `reset.ts:46`) |

The pull cells run both twins against one bare peer (the twin harness's `backendTransport`). The
merge message and `FETCH_HEAD` name the peer's URL, which differs between the twins (a path for
git, `https://example.com/peer.git` for tsgit). The rows compare them with the URL normalised, as
`pull-rebase-interop.test.ts` does.

**git's verdicts.** Where git refuses, it writes nothing, except the pull cells marked "after the
fetch".

| Command | Refuses under (clean index) | Over unmerged entries | What a run does to the leftover markers |
|---|---|---|---|
| `merge` | `MERGE_HEAD` ("You have not concluded your merge"), `CHERRY_PICK_HEAD` ("… your cherry-pick"); rc 128 | "not possible because you have unmerged files" first (R-1449) | removes `MERGE_MSG`; keeps `REVERT_HEAD`, `rebase-merge/`, `rebase-apply/`, `sequencer/`, `BISECT_LOG`; applies a leftover `MERGE_AUTOSTASH` |
| `pull` | `MERGE_HEAD` before the fetch; after the fetch, merging refuses `CHERRY_PICK_HEAD` (merge's check) and rebasing refuses a rebase or an `am` in progress (rebase's check) | refuses before the fetch (R-1450) | as `merge`, or as `rebase` |
| `rebase` | an `am` ("It looks like 'git am' is in progress"), a rebase ("already a rebase-merge/rebase-apply directory"); rc 128 | "cannot rebase: You have unstaged changes", rc 1 (after the two marker checks) | removes `CHERRY_PICK_HEAD`, `MERGE_HEAD` and `MERGE_MSG`; keeps `MERGE_MODE`, `REVERT_HEAD`, `sequencer/` |
| `commit` | none by marker: it resolves the marker it finds | "Committing is not possible because you have unmerged files" | today's |
| `add`, `mv`, `sparse-checkout set`/`disable` | none | none: runs, keeps every stage (`sparse-checkout` warns that the unmerged paths stay) | untouched |
| `cherry-pick`, `revert` | none (R-1448); on a rebase in progress it picks onto the detached `HEAD` | "not possible because you have unmerged files" (R-1444) | R-1448's rule |
| `reset --soft` | `MERGE_HEAD` | refuses | removes `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `MERGE_MSG`, `MERGE_AUTOSTASH` |

`BISECT_LOG`, a leftover `sequencer/todo` alone (seqn) and a leftover `MERGE_AUTOSTASH` refuse no
command.

**Where the tools differ** (the 260 cells, on the R-1448 spike; `r` runs, `X` refuses; tsgit's
code after the slash):

| Command | States | git | tsgit | Class | Impact |
|---|---|---|---|---|---|
| `mv`, `set`, `disable` | **st**, **am** | r, every stage kept | runs; **`mv` keeps stage 3 only, `set` and `disable` drop all three stages of `c`** (`c` untracked) | confirmed | **data loss (stages), new edge M** (6) |
| `mv`, `set`, `disable` | cp, rv, mg, rb, seq, rba, mas | r, stages kept | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (21); with the check removed alone, these become edge M's data loss |
| `mv`, `set`, `disable` | mgr, cpr, rvr, seqr, rbr, rbar | r | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (18) |
| `merge u3`, `merge ff` | rvr, rbr, rbar | r | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (6) |
| pull merging | rvr, rbr, rbar | r | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (3) |
| pull rebasing | cpr, rvr, seqr | r | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (3) |
| `rebase` | mgr, cpr, rvr, seqr | r | X / `OPERATION_IN_PROGRESS` | confirmed | refusal where git runs (4) |
| `rebase` | cp, rv, mg, seq, mas | X, "unstaged changes" | X / `OPERATION_IN_PROGRESS` | confirmed | refusal kind (5) |
| pull merging | cpr, seqr | X after the fetch | X / `OPERATION_IN_PROGRESS` before it | confirmed | `FETCH_HEAD`, remote-tracking ref (2) |
| pull rebasing | rbr, rbar | X after the fetch | X / `OPERATION_IN_PROGRESS { rebase }` before it | confirmed | `FETCH_HEAD`, remote-tracking ref (2) |
| `cherry-pick`, `revert` | rbr, rbar, rb, rba | picks on the detached `HEAD` or refuses unmerged | X / `OPERATION_IN_PROGRESS { rebase }` | not-expressible | tsgit's replay needs an attached `HEAD` (8) |
| every other cell | | | | already-matches | none (182) |

Totals: 70 confirmed (6 data loss), 182 already-matches, 8 not-expressible, 0 premise-wrong.
**Where tsgit runs and git refuses: no cell.** The data-loss cells are the reverse direction: both
run, and tsgit drops stages git keeps (new edge M, not this fix: `mv` writes
`Array.from(byPath.values())`, one entry per path, at `mv.ts:249`). `commit`, `add` and `reset
--soft` already match in every cell, as do `merge` and `pull` under `am`, `BISECT_LOG`, a leftover
`sequencer/todo` and a leftover `MERGE_AUTOSTASH`.

**Ledger 32.61, its full pinned outcome.** The entry's cell is mg × `sparse-checkout set`. git
exits 0. It warns that `c` stays despite the patterns, keeps `c`'s three stages, and writes
`core.sparseCheckout`, `info/sparse-checkout` and the cone config. tsgit throws
`OPERATION_IN_PROGRESS { merge }` and writes nothing. The warning is display (R-249). Its data are
the unmerged paths left outside the patterns. `SparseCheckoutAppliedResult` (`sparse-checkout.ts:49`)
carries `retained: FilePath[]`, the paths left despite the patterns, the list git's sibling warning
("not up to date … left despite sparse patterns") names. Today it is empty: tsgit drops the stages
instead of retaining the path (edge M). Whether the unmerged paths join `retained` or get a field
of their own is a question for edge M's design, since only that fix makes them retained. No field
is designed here. The refusal half of 32.61 is folded by the policy below; its stage half is edge
M, folded with R-1455 ("The folded stage-preserving index writes"), whose `unmerged` field
(R-1460) carries the unmerged paths.

**The policy, as data** (it replaces the per-command calls; `commit` and `reset --soft` keep their
own checks, which match git and depend on which marker they resolve):

```ts
// primitives/internal/repo-state.ts
export type MarkerGuardedCommand = 'merge' | 'pull' | 'rebase' | 'mv' | 'sparse-checkout' | 'add' | 'replay';

const MARKER_PRESENT: Readonly<Record<PendingOperation, (ctx: Context) => Promise<boolean>>> = {
  [MERGE]: markerProbe(MERGE_HEAD),
  [CHERRY_PICK]: markerProbe(CHERRY_PICK_HEAD),
  [REVERT]: markerProbe(REVERT_HEAD),
  [REBASE]: rebaseStateExists,
  [AM]: amInProgress,
};

/** git's per-command marker checks, in git's order; a command absent from git's checks refuses none. */
const REFUSING_MARKERS: Readonly<Record<MarkerGuardedCommand, ReadonlyArray<PendingOperation>>> = {
  merge: [MERGE, CHERRY_PICK],
  pull: [MERGE],
  rebase: [AM, REBASE],
  mv: [],
  'sparse-checkout': [],
  add: [],
  replay: [REBASE],
};

export const assertNoRefusingMarker = async (ctx: Context, command: MarkerGuardedCommand): Promise<void> => {
  const row = REFUSING_MARKERS[command];
  const present = await Promise.all(row.map((operation) => MARKER_PRESENT[operation](ctx)));
  const found = row.find((_, at) => present[at] === true);
  if (found !== undefined) throw operationInProgress(found);
};
```

- One call per command, at today's call site: `computeMerge` (`'merge'`, after R-1449's guard),
  `planPull` (`'pull'`, after R-1450's guard, before the fetch), `rebaseRun` (`'rebase'`, replacing
  the three lines at `rebase.ts:1109`–`1111`, before `resolveRunSides` and the clean-tree check),
  `addInScope` (`'add'`), `mv` (`'mv'`), `assertSparseReady` (`'sparse-checkout'`), `openReplayRun`
  (`'replay'`, replacing commit 5c's except list). The next guarded command is a row and a call.
- An empty row reads no marker (`Promise.all([])`), so `add`, `mv` and `sparse-checkout` pay
  nothing.
- Row order is check order: `rebase` checks `am` first, as git does (today's `OPERATION_IN_PROGRESS
  { am }` and `{ rebase }` keep their kinds). `merge` checks `MERGE_HEAD` before
  `CHERRY_PICK_HEAD`, as `PENDING_MARKERS` does today.
- After the fetch, pull merging and pull rebasing reach `mergeRun` and the rebase entry. Their
  rows then refuse `CHERRY_PICK_HEAD`, an `am` or a rebase, as git does.
- Codes and data: existing only. `OPERATION_IN_PROGRESS { operation }` (`error.ts:860`), with the
  same operation names; the rebase refusals over unmerged entries become the clean-tree check's
  `WORKING_TREE_DIRTY { localChanges, untracked }`, the pair st × `rebase` already throws. No new
  code, no new shape.
- The table and the function live beside `PENDING_MARKERS` in `primitives/internal/repo-state.ts`.
  The shim `commands/internal/repo-state.ts` (R-1454's path) re-exports that module, and its header
  asks new callers to import from it, so the shim is not extended.
- `assertNoPendingOperation` keeps its signature for `commit`, its last caller. `PENDING_MARKERS`
  keeps its order for it. The new table shares `markerProbe` and the two rebase probes with it.
- The `mv` and `sparse-checkout` rows are `[]` as git's are. Removing their check alone would turn
  21 refusals into edge M's index corruption, so the stage-preserving fix lands first (commit 1b,
  R-1455, candidate 47 settled). The `rebase` row is `[AM, REBASE]`; edge N's fix follows in commit
  5f (R-1455, candidate 48 settled).

**Verdict changes, by direction** (D-3):

- Throwing → returning (not breaking): `merge.run` under `REVERT_HEAD` or a rebase in progress (6
  cells); `pull` merging under the same (3); `pull` rebasing under `CHERRY_PICK_HEAD`,
  `REVERT_HEAD`, a stopped sequence (3); `rebase.run` under `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
  `REVERT_HEAD`, a stopped sequence (4); `mv` and every `sparse-checkout` verb under any marker
  (18 probed over a clean index, 21 over unmerged entries, with their stages kept by commit 1b).
- Throwing → throwing, another kind or later (D-6): `rebase.run` over unmerged entries under a
  marker throws `WORKING_TREE_DIRTY` in place of `OPERATION_IN_PROGRESS` (5). `pull` under
  `CHERRY_PICK_HEAD` (merging) or a rebase in progress (rebasing) still throws
  `OPERATION_IN_PROGRESS`, but after the fetch: `FETCH_HEAD` and the remote-tracking ref are now
  written, as git writes them (4).
- Returning → throwing: **none**. The commit carries no `!`.

**Spike** (`scratchpad/r1454/spike-src`: the R-1448 spike, the no-commit fold, and the policy with
`mv` and `sparse-checkout` relaxed). Of the 260 cells, 220 match git on every compared file, index
line, ref, stash entry and state file, and on the verdict class, the URL normalised in the pull
cells. 29 of the 55 refusal-where-git-runs cells now match, as do the 5 refusal-kind cells and
the 4 fetch-order cells. 8 stay not-expressible. 32 differ, through two edges with another fix:

- edge M, 27 cells: the 6 data-loss cells of the base and the 21 unmerged-with-marker `mv`/`set`/
  `disable` cells, now run and dropping stages;
- edge N, 5 cells: `rebase` over mgr, cpr, seqr, and pull rebasing over cpr, seqr keep the leftover
  `MERGE_HEAD` or `CHERRY_PICK_HEAD` git's committed picks remove.

The R-1448 cells these commands share (H and G: merge and pull over st, cp, rv, mg, rb; F: the picks
over cpr, mgr, rvr, seqr, seqn, none) are inside the 260 and match as before. Both edges are folded by R-1455: on the R-1455 spike the 27 edge M and 5 edge N cells match. No other cell moves.

### The folded stage-preserving index writes (R-1455, edge M)

```
index: c at stages 1, 2, 3 (a stopped `git stash apply`, no marker); keep, dir/d, other/o2 clean

                          git 2.56.1                        tsgit today
mv keep keep2             1 c, 2 c, 3 c kept                3 c only
sparse-checkout set dir   1 c, 2 c, 3 c kept, c on disk     no stage of c (c untracked)
submodule add … sub       1 c, 2 c, 3 c kept                3 c only
mv c c2                   rc 128 "conflicted", nothing      moves c; 3 c2 only
```

**Re-run of the pinned cells.** Edge M holds with typed calls (`scratchpad/r1455/`: `seed3.sh`,
`cell3.sh`, `cells3.test.ts`, `build*.sh`, `base.cmp`): `repo.mv(['keep'], 'keep2', options)`,
`const options: MvOptions = {}` (`MvOptions` `mv.ts:82`), keeps only stage 3 of `c`;
`repo.sparseCheckout.set(input)` (`SparseCheckoutSetInput` `sparse-checkout.ts:56`) and
`repo.sparseCheckout.disable(input)` (`SparseCheckoutDisableInput` `sparse-checkout.ts:71`) keep no
stage of `c`. The 9 unmerged states of the policy matrix give the same result. The previous seed
had no file outside the cone. This seed adds `dir/d` and `other/o2`, and its copies are refreshed
with real git in both twins (the cells ending in `R`), because a copy drifts the stat data and
`sparse-checkout` then meets edge O, folded since (R-1463, "The folded sparse up-to-date
judgement"). The unrefreshed cells are kept and land with that fold.

**Where the stages are lost.**

| Writer | The line | Shape |
|---|---|---|
| `mv` | `readIndexMap` (`mv.ts:340`–`347`) keys every entry by path, so the last stage wins; `executePlan` writes `Array.from(byPath.values())` (`mv.ts:249`) | a path-keyed map over all stages |
| every `sparse-checkout` verb (`set`, `add`, `reapply`, `disable`, through `applySparseCheckout`) | `index.entries.filter((entry) => entry.flags.stage === 0)` (`internal/apply-sparse-checkout.ts:270`), then `lock.commit(newEntries, 'update')` (`:280`) writes only what `assembleEntries` built from stage 0 | a stage-0 filter whose output replaces the index |
| `submodule add` (`stageSubmodule`) | `new Map(index.entries.map((e) => [indexPathKey(e), e]))` (`submodule.ts:657`), written as `[...entries.values()]` (`:675`) | a path-keyed map over all stages |

`submodule add` was found by the lesson-038 sweep below. It shares the cause and the fix, so it is
in scope: `repo.submodule.add(options)`, `const options: SubmoduleAddOptions = { url, path: 'sub' }`
(`SubmoduleAddOptions` `submodule.ts:567`), over the st state keeps only `3 c`; git keeps all three
(`scratchpad/r1455/sub.sh`, `sub.test.ts`). Class: confirmed. Impact: index corruption.

**Every index writer, checked from the primitive** (lesson 038: every `lock.commit` and
`commitRefresh` in `src/`, 40 call sites; each probed over the st seed where git runs the command).

| Writer (file:line) | Reached by | Entry list built from | Over an unrelated unmerged path | Class |
|---|---|---|---|---|
| `mv.ts:249` | `mv` | path-keyed map | drops stages 1, 2 | confirmed (edge M) |
| `internal/apply-sparse-checkout.ts:280` | `sparseCheckout.set`, `add`, `reapply`, `disable` | stage-0 filter | drops all stages | confirmed (edge M) |
| `submodule.ts:675` | `submodule.add` | path-keyed map | drops stages 1, 2 | confirmed (edge M) |
| `add.ts:807` | `add` (a path, `all`) | the read list, edited | keeps (`stk__add`); `all` resolves `c` as git does | already-matches |
| `rm.ts:149` | `rm`, `rm --cached` | a map of entry arrays (`.flat()`) | keeps | already-matches |
| `reset.ts:134`, `:191`, `internal/reset-worktree.ts:57` | `reset` mixed, hard | rebuilt from the tree | both tools drop `c`'s stages (git's reset resolves them) | already-matches |
| `checkout.ts:774`, `:801` | `checkout({ paths })`, with and without `source` | `materializeTreeJudging` over the read index | keeps (`stk__cop`, `stk__coh`) | already-matches |
| `status.ts:489`, `internal/refresh-index.ts:41` | `status`, the clean-tree and start refreshes | the read list, refreshed in place | keeps (`st__status`) | already-matches |
| `stash.ts:1117`, `:1285`, `:1349`, `:1493`, `:1514` | `stash push`, `apply`, `pop` | | both refuse over unmerged entries (`st__spush`) | already-matches |
| `checkout.ts:438`, `merge.ts:1209`, `:1795`, `pull.ts:444`, `internal/merge-worktree-write.ts:219`, `internal/octopus-worktree.ts:120`, `cherry-pick.ts:282`, `revert.ts:178`, `internal/replay-sequence.ts:220`, `:290`, `:325`, `internal/rebase-merges-steps.ts:243`, `:246`, `rebase.ts:377`, `internal/pull-into-void.ts:54` | branch switch, merge, pull, the replays, rebase | | each refuses over unmerged entries first (git too: `st__co`, R-1448, R-1441, the clean-tree check) | already-matches |
| `internal/write-index-cache-tree.ts:36`, `:40`, `:68` | `commit` | the read list | `commit` refuses unmerged entries (`st__commit`) | already-matches |
| `materialize-worktree-from-head.ts:27`, `worktree.ts:213` | `clone`, `init`, `worktree add` | a fresh index | no prior entry | not reachable |

`reset` has no pathspec in `ResetOptions` (`reset.ts:46`), so git's `reset -- <path>` over
unmerged entries is not-expressible.

**git's rule, pinned** (git 2.56.1, scrubbed; 86 cells, `scratchpad/r1455/root`).

- `mv` of a clean path over unmerged entries runs and keeps every stage of every unmerged path.
- `mv` of an unmerged path, or of a directory holding one, refuses: `fatal: conflicted, source=c,
  destination=c2`, rc 128, nothing written. The check sits where git's `mv` finds the source in the
  index: after "not under version control", "bad source" and "can not move directory into itself",
  before "destination exists".
- `mv -k` (`skipErrors`) skips an unmerged file source (rc 0, nothing moved). For a directory
  holding an unmerged member, git renames the whole directory on disk, moves the clean members'
  entries, and leaves the unmerged member's three stages at the old path, which no longer exists on
  disk (cell `stx__mvokR`). That is git's `-k` arm stranding an entry: copied (D-4, as R-1220 did for
  a failed rename).
- Every `sparse-checkout` verb (`set`, `add`, `reapply`, `disable`) runs, leaves every unmerged path
  with its three stages, without a skip-worktree bit, its work-tree file in place, inside or outside
  the patterns, and warns "The following paths are unmerged and were left despite sparse patterns"
  naming each one, for every verb and whether or not the path matches (cells `st__*R`, `sts__*R`,
  `stx__*R`). The clean entries follow the patterns as without the unmerged path.
- `submodule add` runs and keeps every stage.
- With a marker (cp, rv, mg, rb, seq, rba, am, mas) the rule is the same.

| Cells | git | tsgit today | Class | Impact |
|---|---|---|---|---|
| `mv keep keep2` over the 9 unmerged states, st with sparse on, stx (11) | runs, stages kept | runs and drops stages (st, am, sts, stx) or refuses a marker (7) | confirmed | **index corruption** |
| `set`, `disable` over the 9 unmerged states; `set`, `add`, `reapply`, `disable` over sts and stx (25) | runs, stages kept, warns | runs and drops every stage, or refuses a marker | confirmed | **index corruption** (`c` untracked) |
| `mv dir dir2` over st (1) | runs, `c` kept | drops stages 1, 2 | confirmed | **index corruption** |
| `mv c c2`, `mv other other2` over st, stx (2) | refuses "conflicted" | moves, writes `3 c2` | confirmed | **index corruption**, verdict |
| `mv -k c c2`, `mv -k other other2` (2) | skips; directory renamed, member left | moves | confirmed | **index corruption** |
| `submodule add` over st (1) | stages kept | `3 c` only | confirmed | **index corruption** |
| `add`, `add` with `all`, `rm`, `rm --cached`, `reset` mixed and hard, `checkout` paths, `status`, refusals of `stash push`, `checkout ff`, `commit`, `reset --soft` (13) | | same | already-matches | none |
| the same commands over a clean index (none, mgr, cpr; 12) | | same, but for edge O (folded, R-1463) and the marker refusals of the policy | already-matches | none |

Totals over the writer sweep: 42 confirmed, 25 already-matches, 0 premise-wrong, 1 not-expressible
(`reset -- <path>`).

**The fix: one stage-preserving rewrite, in the domain.**

```ts
// domain/git-index/stage-zero-rewrite.ts
/** A merged entry: the only kind a writer that does not resolve conflicts may build. */
export type StageZeroEntry = IndexEntry & { readonly flags: IndexEntry['flags'] & { readonly stage: 0 } };

export const isStageZero = (entry: IndexEntry): entry is StageZeroEntry => entry.flags.stage === 0;

/**
 * git's `add_index_entry` over an index with unmerged paths: the rewrite sees and returns merged
 * entries only; every unmerged entry of a path the result does not hold at stage 0 is kept as read.
 * A stage-0 entry at an unmerged path resolves it, as git's add does.
 */
export const rewriteStageZero = (
  read: ReadonlyArray<IndexEntry>,
  rewrite: (merged: ReadonlyArray<StageZeroEntry>) => ReadonlyArray<StageZeroEntry>,
): IndexEntry[] => {
  const merged = rewrite(read.filter(isStageZero));
  const resolved = new Set(merged.map(indexPathKey));
  return [...merged, ...read.filter((entry) => !isStageZero(entry) && !resolved.has(indexPathKey(entry)))];
};
```

- **By construction (D-12).** The writer's callback receives no unmerged entry and its return type
  admits none, so it cannot drop, reorder or rewrite one. The only way for a path's stages to leave
  the index is a stage-0 entry at that path, which is git's resolution. The index writer orders the
  entries (`domain/git-index/index-writer.ts`), so the appended stages land in git's order.
- `mv`: `readIndexMap` becomes `readIndexForMove`, returning `read` (the entries as read), `byPath`
  over the stage-0 entries, and `unmerged: ReadonlySet<IndexPathKey>`. `classifySource` and the
  directory scan take the unmerged paths too, so a source or member that is unmerged is tracked
  (git's "not under version control" does not fire) and `validateMove` returns the new skip reason
  `'conflicted'` after `sourceExistsOnDisk` and the into-self test, before `refuseDestination`. Under
  `skipErrors`, a file source is skipped `'conflicted'`; a directory's unmerged members join
  `retained` beside the lossy members, so the directory renames on disk and the members' stages stay
  at the old path (D-4). `executePlan` commits `rewriteStageZero(index.read, () =>
  Array.from(byPath.values()))`. The write stays conditional on a moved entry (R-1270).
- `sparse-checkout`: `applySparseCheckout` commits `rewriteStageZero(index.entries, (merged) =>
  assembleEntries(part, applied.writtenEntries))`, with `merged` in place of today's `stage0`
  (`partition`, `withEntryKinds` and the attribute lookup keep reading stage 0 only). The unmerged
  paths it leaves are reported in `unmerged` (R-1460).
- `submodule add`: `stageSubmodule` builds its map from `index.entries.filter(isStageZero)` and
  commits `rewriteStageZero(index.entries, () => [...entries.values()])`. A `.gitmodules` that is
  unmerged is resolved by the new stage-0 entry, as git's `add` does.
- Refusal: `mv` of an unmerged source throws the new `MV_SOURCE_CONFLICTED { source, destination }`,
  built beside `MV_BAD_SOURCE` (`domain/error.ts:736`), and `MvSkipReason` gains `'conflicted'`
  (R-1459). The refusal names the conflicted entry and its target, as git's message does.

**Verdict changes** (D-3): `mv` of an unmerged file or of a directory holding one returned and now
throws `MV_SOURCE_CONFLICTED`; under `skipErrors` it returns with the source skipped
`'conflicted'`. **Breaking** (R-1459: `fix(mv)!:`). No other call
changes verdict: the sparse verbs, `mv` of a clean path and `submodule add` keep returning, with the
stages kept.

**Spike** (`scratchpad/r1455/spike-src`: the R-1454 spike plus the helper's shape in the three
writers, `rootspk`). 73 of the 86 cells match git on every work-tree file, `ls-files -s -v`, ref,
state file and the verdict class. The spike threw `MV_BAD_SOURCE` as a stand-in for the refusal;
the code is `MV_SOURCE_CONFLICTED` (R-1459), and every row and unit row asserts that code and its
`{ source, destination }`. The 13 that differed were edge O only (unrefreshed copies,
`sparse-checkout set` removing a stat-drifted clean file git leaves); with the edge O fix all 86
match (`scratchpad/r1463/rx`). `submodule add` keeps
the three stages. The previous round's 27 policy rows of edge M, rebuilt fresh on its own seed
(`scratchpad/r1455/prev`), all match on the spike.

### The folded rebase marker clearing (R-1455, edge N)

```
a leftover MERGE_HEAD (merge stopped, then `checkout HEAD -- c`); rebase x stops on its first pick

                 git 2.56.1                         tsgit (policy relaxed)
at the stop      MERGE_HEAD gone, MERGE_MODE kept   MERGE_HEAD kept
add c; continue  commit with one parent             commit with a second parent: the leftover MERGE_HEAD
```

**Re-run.** The 5 cells hold with typed calls on the R-1454 spike: `repo.rebase.run({ upstream: 'u3'
})` (`RebaseRunInput` `rebase.ts:208`) over mgr, cpr and seqr keeps `MERGE_HEAD` or
`CHERRY_PICK_HEAD`; pull rebasing (`PullOptions` `pull.ts:65`) over cpr and seqr the same.

**git's rule, pinned** (54 cells: none, mgr, cpr, rvr, seqr, sqr × a clean rebase, an up-to-date
rebase, a rebase whose todo is empty (`rebase ff`), a stop on the first pick, the stop then
`--abort`, the stop then `add` and `--continue`, `rebase -i` with two picks, `rebase -i` with two
drops; `scratchpad/r1455/ncell.sh`, `ncells.test.ts`, `nbase*.cmp`). Typed calls:
`repo.rebase.run` with `RebaseRunInput` (`upstream`, `interactive` of `RebaseInstruction` `{ action,
oid }`, `rebase.ts:193`), `repo.rebase.abort()`, `repo.rebase.continue()` (`RebaseNamespace`
`internal/rebase-namespace.ts:19`), `repo.add(['c'], options)` (`AddOptions` `add.ts:149`).

- A pick, clean or stopped, removes `MERGE_HEAD`, `CHERRY_PICK_HEAD` and `MERGE_MSG` before its
  merge (a stop writes its own `MERGE_MSG`). `MERGE_MODE` stays until the commit that concludes a
  stop removes it. `REVERT_HEAD`, `SQUASH_MSG` and `sequencer/` stay.
- A rebase with no pick keeps every marker: up to date, an empty todo, a todo of drops only.
- `--abort` removes every marker in both tools.
- `rebase --apply` is not-expressible (`RebaseRunInput` has no backend option).

| Cells | git | tsgit on the R-1454 spike | Class | Impact |
|---|---|---|---|---|
| clean rebase, stop × mgr, cpr, seqr (6) | marker removed | kept | confirmed | state file |
| stop, `add`, `--continue` × mgr (1) | one parent | **second parent from the leftover `MERGE_HEAD`** | confirmed | **history corruption** |
| `rebase -i` picks × mgr, cpr, seqr, rvr, sqr (5) | `MERGE_MSG` (and the marker) removed | kept | confirmed | state file |
| pull rebasing × cpr, seqr (2, the R-1454 cells) | removed | kept | confirmed | state file |
| `rebase -i` drops × mgr, cpr, rvr, seqr, sqr (5) | `AUTO_MERGE` kept | removed | confirmed | state file: edge P, another fix, folded (R-1463) |
| every other cell (37) | | same | already-matches | none |

The continue cell is the stale-marker hazard candidate 48 named, now proven: the commit that
concludes a stop reads `readMergeHeads` (`rebase.ts:1457`) and takes the leftover `MERGE_HEAD` as a
parent. The fix below
removes the marker at the stop, so the continue reads none.

**The fix.** One step at the head of each pick, in the shared producer and in the flat loop:

```ts
// commands/internal/merge-state.ts
/** git's pick drops what a leftover merge or cherry-pick left; MERGE_MODE waits for the commit. */
export const clearLeftoverPickState = async (ctx: Context): Promise<void> => {
  await removeIfPresent(ctx, MERGE_HEAD_FILE);
  await removeIfPresent(ctx, CHERRY_PICK_HEAD_FILE);
  await clearMergeMsg(ctx);
};
```

- Called first in `produceOnto` (`rebase.ts:1974`, every `pick`, `reword`, `edit`, and the squash
  group's picks) and in the flat loop's pick (the loop that starts with `beginReplay`,
  `rebase.ts:1022`), before the fast-forward test, so a pick that
  fast-forwards clears too (unprobed corner, Out of scope). Not called for `drop`, `exec`,
  `break`, `label`, `reset`, nor when the todo is empty or the rebase is up to date.
- `removeIfPresent` removes a file and tolerates only its absence (`FILE_NOT_FOUND`); any other
  failure propagates. The planner reuses the removal `merge-state.ts` already has for its files if
  one fits, else adds this one there.
- No new error code, no type change. The `rebase` row of the policy stays `[AM, REBASE]` (R-1455,
  candidate 48 settled).

**Spike** (`scratchpad/r1455/nrootspk`): 43 of 48 cells match; the continue cell commits one
parent. The 5 left are edge P, folded in "The folded kept `AUTO_MERGE`". On the previous seed, the 5 policy rows of edge N (3 rebase, 2 pull,
the URL normalised) match.

### The folded commit draft (R-1455, edge L)

**Does the typed call model git's command?** Yes. `CommitOptions.message` is required
(`commit.ts:66`); an empty string means "no message given: take git's draft"
(`resolveCommitMessage`, `commit.ts:272`), and the draft is stripped of comment lines as git's
editor cleanup does. Its twin is `git commit` with `core.editor=true` (an editor that keeps the
template). `git commit --no-edit` keeps the `# Conflicts:` block, which tsgit's draft drops, so it
is not the twin; `-F` is a given message. The rows use the editor form, as R-1454's do.

**git's rule** (git 2.56.1, `builtin/commit.c` order, pinned on the f1 cells and the L states).
With no `-m`, `-F` or `-C`, git takes `MERGE_MSG` whenever the file exists, whatever marker stands,
with `SQUASH_MSG` prepended when it exists too; else `SQUASH_MSG` alone. The
`prepare-commit-msg` source is `merge` over `MERGE_MSG` (`squash` when `SQUASH_MSG` is prepended).
After the commit git removes `MERGE_MSG`, `SQUASH_MSG`, `MERGE_MODE`, `MERGE_HEAD`, `AUTO_MERGE`,
`CHERRY_PICK_HEAD` and `REVERT_HEAD`.

**Trace.** `commit.ts:129`–`135`: `resolvingPending` (a marker stands) gates both the `MERGE_MSG`
read (`usePendingDraft`, `:282`) and the `merge` hook source. With no marker the draft is
`SQUASH_MSG` or nothing, so `commit({ message: '' })` throws `EMPTY_COMMIT_MESSAGE`.

**The fix.** `usePendingDraft` becomes "`MERGE_MSG` exists" (one read, which `resolveCommitMessage`
already makes), and the hook source is `merge` when `MERGE_MSG` was read. The post-commit cleanup is
today's (the spike shows it already removes `MERGE_MSG` after a commit that read it).

| Cells | git | tsgit with 5e | Class | Impact |
|---|---|---|---|---|
| a no-commit pick (single, sequence, conflicted, `-x`), then `commit({ message: '' })` (4) | commits with `MERGE_MSG` | `EMPTY_COMMIT_MESSAGE` | confirmed | verdict |
| `commit({ message: 'given' })` in the same states (4) | `-m` wins | same | already-matches | none |

Totals: 4 confirmed, 4 already-matches. **Verdict change:** throwing → returning (not breaking,
D-3). Spike: the 2 clean cells match as probed; the 2 conflicted ones differ only by the
`# Conflicts:` lines git's `--no-edit` follower keeps (the harness's form), which the editor form
drops, as R-1454's predicted pair did.

### The folded abbreviated `sequencer/todo` ids (R-1455, closing a ledger entry)

The ledger entry is the one beginning "**(sequencer)** `sequencer/todo` names each commit by its
full id, where git writes its abbreviated id" (`docs/known-divergences.md`, line 227).

**git's rule, pinned** (`scratchpad/r1455/todo.sh`, `abbr-*`):

| File | git 2.56.1 | tsgit today |
|---|---|---|
| `sequencer/todo` | abbreviated: `pick c18f02b x` (default), `c18f02bbba64` (`core.abbrev=12`), `c18f` (`core.abbrev=4`), full (`core.abbrev=no`) | full, every case |
| `sequencer/head`, `sequencer/abort-safety` | full | full |
| `rebase-merge/git-rebase-todo`, `done`, `stopped-sha`, `rewritten-list`, `orig-head`, `onto` | full (git expands the todo) | full |

The abbreviation is git's unique-prefix rule (`find_unique_abbrev`): the `core.abbrev` length, or
the automatic length from the object count (floor 7), lengthened until no other object shares the
prefix. tsgit already has it: `abbreviateObjectId` (`primitives/abbreviate-object-id.ts:76`), which
reads `core.abbrev` and scans every object source for rivals. Reading back is unchanged:
`readSequencerTodo` resolves each id through `resolveOidPrefix`, so both forms keep reading.

**The fix.** `writeSequencerTodo` (`internal/sequencer-state.ts:59`) abbreviates each entry's id
with `abbreviateObjectId` before `serializeTodo`. Its callers pass full ids as today. No other
writer changes. No new pure function: the helper exists with its own suites.

| Cells | Class | Impact |
|---|---|---|
| the 9 stopped no-commit sequence cells held by R-1454 | confirmed | state file |
| every committing sequence that stops (cherry-pick, revert) | confirmed | state file (the entry's own cell) |
| `core.abbrev` 12, 4, `no` (3) | confirmed | state file |
| the rebase files (8) | already-matches | none |

**Cost (D-7).** One unique-prefix search per todo line, once per sequencer write: a fan-out lookup
per pack and one loose-directory read per object source, as git does for each line. No bench row
(R-1461): the change states one measurement (Test strategy, "Measurement of the todo
abbreviation"), and a bench pair is added only if that measurement shows a scan of the object store
per line.

**Spike:** the 9 held cells match (`scratchpad/r1455/prevf1.cmp`).

### The folded sparse up-to-date judgement (R-1463, edge O)

```
other/o2 leaves the patterns (`sparse-checkout set dir`); its entry is clean (bytes equal the index)

state of other/o2                          git 2.56.1                         tsgit at cfb53d39
stat fresh                                 removed, S                         removed, S
stat drifted: touch, same-bytes rewrite,   kept, H; "not up to date and       removed, S
  chmod +x, staged then touched            were left despite sparse patterns"
stat clean, bytes changed (mtime restored) removed, S                         kept, H (retained)
bytes and stat changed                     kept, H                            kept, H (retained)
```

**Re-run of the pinned cells** (`scratchpad/r1463/held.sh`, rebuilt fresh with `seed3.sh` and
`cell3.sh`; typed call `repo.sparseCheckout.set(input)`, `const input: SparseCheckoutSetInput = {
patterns: ['dir'] }`, `SparseCheckoutSetInput` `sparse-checkout.ts:56`). All 13 hold on the R-1455
spike: tsgit removes `other/o2` and sets `S`, git keeps it `H`. On main, 4 of the 13 reach the verb
(none, st, am, sts) and show the same gap; the other 9 refuse a marker until commit 5d.

**git's rule, pinned** (git 2.56.1, scrubbed; `scratchpad/r1463/oseed.sh`, `ocell.sh`, `o.test.ts`,
`o1.base.cmp`, `o2.spk.cmp`, `o3.base.cmp`). Each cell copies a seed for both tools, waits a second,
refreshes both copies with real git (fresh, non-racy stat), then prepares `other/o2` the same way in
both, then runs one verb. Typed calls: `set` (`SparseCheckoutSetInput` `:56`, `{ patterns: ['dir'] }`
and `{ patterns: ['/dir/'], cone: false }`), `add` (`SparseCheckoutAddInput` `:62`), `reapply`
(`SparseCheckoutReapplyInput` `:67`) after the pattern file is narrowed by hand, `disable`
(`SparseCheckoutDisableInput` `:71`).

- git does not refresh the index before a sparse verb. For each entry that gains the skip-worktree
  bit it compares the entry's cached stat data with `lstat`, ignoring the assume-unchanged and
  skip-worktree flags, and reads the content only when the entry is racy. A stat mismatch (mtime,
  ctime, inode, size, or the executable bit under `core.fileMode`) keeps the file, clears the bit and
  warns "not up to date and were left despite sparse patterns". A stat match removes the file even
  when its bytes differ. An absent file is up to date.
- A preceding `git status` refreshes and writes the index, so a touched file with equal bytes is
  then removed (cell `driftstatus`).
- A file entering the patterns: the index read already clears the bit of a present file (both
  tools, R-1236); git keeps an untracked or drifted file there and writes nothing over it.
- `sparse-checkout init` (cone and non-cone) is not-expressible: the namespace has no `init` verb.

| State of `other/o2` (× `set` cone, `set` non-cone, `reapply` cone, `reapply` non-cone) | git | tsgit at cfb53d39 | Class | Impact |
|---|---|---|---|---|
| fresh; racy (same bytes rewritten and refreshed in the index's second); modified; staged with fresh stat; assume-unchanged and modified; touched then `git status` (24) | removed `S`, or kept `H` when modified | same | already-matches | none |
| touched; same bytes rewritten a second later; `chmod +x`; staged then touched; assume-unchanged then touched (20) | kept, `H` (`h`), warns | removed, `S` | confirmed | work-tree file and bit (equal bytes: nothing lost) |
| bytes changed, same size, mtime restored, ctime in the refresh's second, default config; the same under `core.checkStat=minimal` and `core.trustctime=false` (8) | **removed**, `S` | kept, `H`, `retained` | confirmed, **reverse direction** | the fix removes a file whose bytes differ from the index, as git does (D-4; candidate 56) |
| assume-unchanged with fresh stat (4) | removed, `s` (both bits) | removed, `S` (assume-unchanged bit dropped) | confirmed, other cause | index flag: edge Q, folded since (R-1467) |
| deleted with no bit (4); hand-set skip-worktree and absent, cone verbs (2) | the empty `other/` removed | `other/` kept | confirmed, other cause | empty directory: edge R, folded since (R-1467) |
| hand-set skip-worktree and absent, non-cone verbs (2) | `other/` kept | same | already-matches | none |
| entering: absent, untracked other bytes, untracked same bytes, same bytes touched × `add`, `disable`, `set dir other`, `reapply` widened (16) | | same | already-matches | none |

Totals over 80 cells: 28 confirmed (edge O), 10 confirmed of another cause (edges Q and R), 42
already-matches, 0 premise-wrong; 2 verbs not-expressible (`init`).

**Trace.** `partition` (`commands/internal/apply-sparse-checkout.ts:103`) calls `isDirtyEntry`
(`:81`), whose last line decides by content what git decides by stat:

```ts
return stat.isDirectory || isDirty(absPath, entry.id);   // apply-sparse-checkout.ts:87
```

`isDirty` is `createWorkingTreeDirtyCheck` (`primitives/apply-changeset.ts:256`): `isDirtyUnder`
reads the work file and hashes it through its check-in conversion (`blobMatches`, `:224`), whatever
its stat says. The rulings were checked first: R-1261 and R-1262 (whole seconds), R-1385 (git's
up-to-date check for a forced one-way reset, flagged entries), R-1388, R-1236, R-1078. None settled
the sparse verbs' judgement; each is consistent with git's stat rule. No blocker.

**The fix: the sparse partition asks git's up-to-date question.**

```ts
// primitives/internal/verify-uptodate.ts
/** git's verify_uptodate for one present file: its cached stat settles it; a racy entry, its content. */
export const createUptodateJudge = (
  ctx: Context,
  indexMtime: IndexMtime | undefined,
): ((entry: IndexEntry, absPath: string, stat: FileStat) => Promise<boolean>) => { … };
```

- Built from the module's private `isNotUptodate` and the same lazy `Judgement` (executable-bit
  trust, stat check, `racyContentMatcher`) that `notUptodatePaths` uses; it returns `true` when the
  file is not up to date. `notUptodatePaths` and its caller (`materialize-tree.ts`, R-1385) are not
  edited.
- `partition` takes `index.indexMtime` from `applySparseCheckout` and builds the judge in place of
  `createWorkingTreeDirtyCheck`; `isDirtyEntry` keeps its gitlink (`false`) and directory (`true`)
  arms and passes the `FileStat` it already has. `force`, a lossy path and an absent file keep
  today's arms.
- `createWorkingTreeDirtyCheck`, `judgeMovers` and `notUpToDate` are not edited: checkout, merge,
  the fast-forward and the stash settle keep their content compare, which matches git there because
  git refreshes before those writes (`materializeTree`'s `refreshedIndex`).
- Report: `retained` already carries git's "not up to date and were left despite sparse patterns"
  list (`ApplySparseCheckoutResult.retained`, "dirty excludees left in place"). A kept stat-drifted
  path joins it, as a modified one does today. No new field; R-1460's `unmerged` is git's other list.

**Data safety.** With git's rule tsgit keeps 20 files it removes today (equal bytes: the safe
direction). The reverse: in 8 cells git removes a file whose bytes differ from the index because
its stat data still match (same size, mtime restored, ctime within the second the entry was
refreshed, or `core.checkStat=minimal`). tsgit keeps it today and, with the fix, removes it as git
does. No cell has git keep a file the fix removes. D-4 binds this; R-1464 settles it: copy git.

**Lesson 038.** The edited judge is a new export beside `notUptodatePaths`, which keeps its code.
The content judge's other callers stay as they are; their pinned behaviour holds on base and spike
over a hand-narrowed pattern file with `other/o2` fresh and touched (`scratchpad/r1463/o4seed.sh`,
`o4.base.cmp`, `o5.spk.cmp`, `o6`, `o7`): `repo.checkout({ rev: 'ff' })` (`CheckoutSwitchOptions`
`checkout.ts:96`), `repo.merge.run({ rev: 'ff' })` (`MergeRunInput` `merge.ts:167`, a fast-forward),
`repo.reset({ mode: 'hard', rev: 'HEAD' })` (`ResetOptions` `reset.ts:46`) match (6 cells);
`repo.cherryPick.run({ commits: ['ff'] })` (`CherryPickRunInput` `cherry-pick.ts:76`) matches on every
file and index line, and its commit id differs only because the probe's git twin ran without a fixed
committer date (2 cells, a probe artefact). The stash apply's sparse settle is not probed (Out of
scope, one line).

**Cost (D-7).** The fix removes work. 300 clean files leaving the patterns with fresh stat
(`scratchpad/r1463/perfseed.sh`, `perf.test.ts`, reads counted on `node:fs`): today 300 work-file
reads and 300 blob hashes; with the fix 0 and 0. The `lstat` per file stays. A racy entry still
reads its file, as git does. No bench row.

**Verdict changes:** none. No call starts or stops throwing; work-tree files, the skip-worktree bit
and `retained` change (D-6): `fix(sparse-checkout):`, no `!`.

**Spike** (`scratchpad/r1463/spike-src`: the R-1455 spike plus the judge and the edge P fix). 70 of
the 80 cells match git on every work-tree file, `ls-files -s -v`, ref, state file, the sparse files
and keys, and the verdict class; the 10 left are edges Q and R. The 13 held cells match. The R-1455
writer sweep (86 cells, `scratchpad/r1463/rx`) now matches in full (73 before); the R-1455 edge N
rebase cells (42, `nrx`) match.

### The folded kept `AUTO_MERGE` (R-1463, edge P)

```
a leftover AUTO_MERGE (a stopped merge, then `checkout HEAD -- c`); rebase -i u3, both lines dropped

                     git 2.56.1          tsgit
AUTO_MERGE           kept                removed
every other marker   kept                kept
```

**Re-run.** The 5 cells hold with typed calls (`scratchpad/r1463/held.sh`): `repo.rebase.run(input)`,
`const input: RebaseRunInput = { upstream: 'u3', interactive: [{ action: 'drop', oid: 'HEAD~1' },
{ action: 'drop', oid: 'HEAD' }] }` (`RebaseRunInput` `rebase.ts:208`, `RebaseInstruction` `:193`)
removes `AUTO_MERGE` over mgr, cpr, rvr, seqr and sqr on the R-1455 spike. On main, sqr shows it;
the other four refuse a marker until commit 5d.

**Trace.** `replayInstruction` (`rebase.ts:2386`) removes `AUTO_MERGE` before it looks at the line:

```ts
const inst = ic.todo[index]!;
await removeAutoMerge(ctx);                              // rebase.ts:2401
if (inst.action === 'drop') return { next: replay };     // rebase.ts:2402
```

**git's rule, pinned** (git 2.56.1, scrubbed; `scratchpad/r1463/pseed.sh`, `pcell.sh`, `p.test.ts`,
`pgitonly.sh`, `p1.prev.cmp`, `p2.spk.cmp`). States none, mgr, cpr, rvr, seqr, sqr and aml (only
`AUTO_MERGE` left), × an all-drop todo, an empty todo, drop then pick, a stop then `skip`
(`repo.rebase.skip()`, `RebaseNamespace` `internal/rebase-namespace.ts:17`), up to date, an empty
flat todo (`rebase ff`), up to date with `rebaseMerges: true`.

- git removes `AUTO_MERGE` at each todo line that runs: a pick (and `reword`, `edit`, `squash`,
  `fixup`), and, git-only, `exec`, `break`, `label` and `reset`. A `drop` or a `noop` line removes
  nothing. So a todo of drops only, or `noop`, keeps it; a stop writes its own.
- An empty interactive todo refuses "nothing to do" (rc 1) and keeps it, as tsgit does
  (`INVALID_OPTION`). An up-to-date rebase, plain or with `--rebase-merges`, removes it, as tsgit's
  `finishUpToDate` does; an empty flat todo keeps it in both.
- This agrees with the marker rule of edge N: the line that removes `MERGE_HEAD`,
  `CHERRY_PICK_HEAD` and `MERGE_MSG` is a pick; a drop removes none of them.
- `exec`, `break`, `label`, `reset` and `noop` are not-expressible: `RebaseTodoAction`
  (`domain/rebase/todo.ts:17`) has `pick`, `reword`, `edit`, `squash`, `fixup` and `drop` only.

| Cells | git | tsgit on the R-1455 spike | Class | Impact |
|---|---|---|---|---|
| all-drop todo × mgr, cpr, rvr, seqr, sqr, aml (6) | `AUTO_MERGE` kept | removed | confirmed | state file |
| all-drop × none; empty todo, drop then pick, stop then skip, up to date, empty flat todo, up to date with merges × the 7 states (43) | | same | already-matches | none |
| the other removers over aml: `merge base` (up to date), `cherry-pick u3`, `revert HEAD`, `stash push` with nothing to save, `reset` hard, mixed, soft, `checkout ff`, `commit -m given` with nothing staged (9) | | same | already-matches | none |
| `exec`, `break`, `label` + `reset`, `noop` todos (4, git only) | removed, removed, removed, kept | | not-expressible | none |

Totals: 6 confirmed, 52 already-matches, 0 premise-wrong, 4 not-expressible.

**Lesson 038.** `removeAutoMerge` (`primitives/internal/auto-merge-ref.ts:34`) is shared; its body
is not edited. Its callers: `rebase.ts` (the flat loop `:1025`, `finishUpToDate` `:1182`,
`replayInstruction` `:2401`, `dropMeldMember` `:2478`, the empty-pick drop `:920` and `:2634`, the
stop's commit `:2871`), `internal/replay-sequence.ts:579`, `internal/branch-state.ts:48` and `:76`
(reset and the branch switch), `internal/rebase-merges-steps.ts:559`. The nine no-op cells above
cover merge, cherry-pick, revert, stash, reset, checkout and commit: each matches git.

**The fix.** In `replayInstruction`, the `drop` test moves above `removeAutoMerge`:

```ts
const inst = ic.todo[index]!;
if (inst.action === 'drop') return { next: replay };
await removeAutoMerge(ctx);
```

The flat loop's call (`:1025`) stays: a flat todo holds picks only. No other remover changes. No new
error code, no type change.

**Verdict changes:** none; one state file kept (D-6): `fix(rebase):`, no `!`.

**Spike** (`scratchpad/r1463/spike-src`): all 58 cells match, the 5 held rows and the aml row
included (52 before the fix).

### The folded flag-out bits (R-1467, edge Q)

```
other/o2 clean, fresh, marked assume-unchanged; `sparse-checkout set dir`

                 git 2.56.1                        tsgit at cfb53d39 (and the R-1463 spike)
work tree        other/o2 removed                  other/o2 removed
ls-files -v      s other/o2   (both bits)          S other/o2   (assume-unchanged dropped)
stat data        kept (ctime, mtime, dev, ino,     all zero
                 size as refreshed)
```

**Re-run of the pinned cells** (`scratchpad/r1467/q1`, rebuilt with `qseed.sh`, `qcell.sh`,
`qbuild.sh`; typed call `repo.sparseCheckout.set(input)`, `const input: SparseCheckoutSetInput = {
patterns: ['dir'] }`, `SparseCheckoutSetInput` `sparse-checkout.ts:56`). All 4 `aufresh` cells hold
on main and on the R-1463 spike: git `s`, tsgit `S`. The R-1463 spike's own run of the 80-cell matrix
(`scratchpad/r1467/o80`) shows the same 4.

**git's rule, pinned** (git 2.56.1, scrubbed; `scratchpad/r1467/qseed.sh`, `qcell.sh`, `q.test.ts`,
`cmp2.sh`, `flagobs.sh`; `q1.base2.cmp` on main, `q1s.spk.cmp` on the spike). The seeds track
`keep`, `dir/d`, `other/o2` and `deep/sub/f`. Each cell copies a seed for both tools, waits a second,
refreshes both copies with real git, prepares the same state in both, runs one verb, and compares
every work-tree path (empty directories included: `dump.sh` lists each directory as a `D` line),
`ls-files -s -v`, the stat observables (`statobs.sh`: which stat fields are zero, `diff-files`, a
refresh on a copy), the raw `ce_flags` (`flagobs.sh`), refs, state files and the verdict. Typed
calls: `set` (`SparseCheckoutSetInput` `:56`: `{ patterns: ['dir'] }`, `{ patterns: ['/dir/'], cone:
false }`, `{ patterns: ['dir', 'other'] }`, `{ patterns: ['/dir/', '/other/'], cone: false }`), `add`
(`SparseCheckoutAddInput` `:62`: `{ patterns: ['other'] }`, `{ patterns: ['/other/'] }`), `reapply`
(`SparseCheckoutReapplyInput` `:67`, `{}`) after the pattern file is rewritten by hand, `disable`
(`SparseCheckoutDisableInput` `:71`, `{}`).

- git's `apply_sparse_checkout` sets or clears `CE_SKIP_WORKTREE` on the cache entry it already
  holds. Every other bit and the stat data stay, whether the file is removed, already absent, or
  left because it is not up to date.
- Leaving the patterns: assume-unchanged and fresh, or absent, gives `s` with the stat data kept;
  assume-unchanged and touched, or modified (another size), is kept (`h`) and warned, as edge O
  pinned. The forged cell (bytes changed, mtime restored) keeps it too (`h`, warned): the refresh
  the forge relies on skips an assume-unchanged entry, so its stat data stay stale.
- The assume-unchanged bit never protects a modified file here: the up-to-date check ignores it
  (`CE_MATCH_IGNORE_VALID`). A modified assume-unchanged file is kept in both tools whenever its stat
  data differ from the entry; it is removed only when they still match, which is R-1464's forged
  case, already copied. No new data-loss cell.
- Intent-to-add: a present `git add -N` file has zero stat data, so it is never up to date: kept,
  warned, listed in `retained` (both tools). An absent one is flagged and keeps its intent-to-add
  bit (`ce_flags` equal in both tools once the stat fix lands).
- Entering the patterns: git writes the file and keeps the assume-unchanged bit (`h`); tsgit writes
  it and drops the bit (`H`). Another line, another fix: edge S, folded (R-1473, "The folded
  entering bits").
- Staying in the patterns: the entry is untouched (both tools).
- The fsmonitor-valid bit: not-expressible (tsgit does not model it; `IndexEntryFlags`
  `index-entry.ts:4`).

| State (× `set` cone, `set` non-cone, `reapply` cone, `reapply` non-cone unless noted) | git | tsgit at cfb53d39 | Class | Impact |
|---|---|---|---|---|
| assume-unchanged, fresh (4) | removed, `s`, stat kept | removed, `S`, stat zero | confirmed | index flag, stat data |
| assume-unchanged, absent (4) | `s`, stat kept; empty `other/` removed | `S`, stat zero; `other/` kept | confirmed (edge Q and edge R) | index flag, stat data, empty directory |
| assume-unchanged, touched (4) | kept, `h`, warns | removed, `S` | confirmed, edge O (5i) | as edge O |
| assume-unchanged, modified; assume-unchanged, forged stat (8) | kept, `h`, warns | same bits; stat zero on the other flagged entries | already-matches on bits; confirmed on stat | stat data |
| intent-to-add present, absent; assume-unchanged, intent-to-add and modified assume-unchanged files that stay (20) | | same bits and flags; stat zero on the flagged entries | already-matches on bits; confirmed on stat | stat data |
| entering, absent, assume-unchanged × `add`, `disable`, `set dir other`, `reapply` widened, cone and non-cone (8) | written, `h` | written, `H` | confirmed, other cause | index flag: edge S (folded, R-1473) |
| entering, untracked same bytes, assume-unchanged × the same 8 verbs (8) | | same bits | already-matches on bits (6 confirmed on stat, 2 match) | stat data |

Totals over 56 cells: 8 confirmed on the bit (edge Q), 46 confirmed on the stat data alone or with
the bit (every cell where a verb flags an entry out), 4 of them owed to edge O as well, 8 confirmed
of another cause (edge S), 2 match outright, 0 premise-wrong. Every cell where tsgit flags an entry
out zeroes its stat data where git keeps it: 138 of the 140 `q1` cells.

**Trace.** `assembleEntries` (`commands/internal/apply-sparse-checkout.ts:242`) rebuilds a removable
entry from its path, id and mode alone:

```ts
for (const { entry } of part.removable) out.push(skipWorktreeEntry(entry));   // apply-sparse-checkout.ts:252
```

`skipWorktreeEntry` (`domain/git-index/index-entry.ts:144`) zeroes every stat field and builds the
flags from `STAGE0_FLAGS`, so the assume-unchanged and intent-to-add bits go with the stat data.

**Lesson 038: every other place that sets or clears the bit by rebuilding an entry**
(`scratchpad/r1467/lseed.sh`, `lcell.sh`, `l.test.ts`, `l1.base.cmp`: `other/o2` clean and marked
assume-unchanged, the pattern file narrowed by hand to `dir`, one command):

| Place | Command, typed call | git | tsgit | Class |
|---|---|---|---|---|
| `materialize-tree.ts:1130` (`plan.excluded.map(skipWorktreeEntry)`, built from the target tree) | `checkout ff`, `repo.checkout({ rev: 'ff' })` (`CheckoutSwitchOptions` `checkout.ts:96`) | `s`, stat kept | `S`, stat zero | confirmed, other cause: edge T (folded, R-1473) |
| the same | `reset --hard HEAD`, `repo.reset({ mode: 'hard', rev: 'HEAD' })` (`ResetOptions` `reset.ts:46`) | `s` | `S` | edge T (folded, R-1473) |
| the same | `merge ff` (fast-forward), `repo.merge.run({ rev: 'ff' })` (`MergeRunInput` `merge.ts:167`) | `s` | `S` | edge T (folded, R-1473) |
| the same, through the stash push reset | `stash push`, `repo.stash.push({})` (`StashPushInput` `stash.ts:164`); then `stash apply`, `repo.stash.apply({})` (`StashApplyInput` `stash.ts:1123`) | `s` | `S` | edge T (folded, R-1473) |
| `apply-merge-to-worktree.ts:303`, `sparse-movers.ts:147` (the replay conflict stop) | `cherry-pick cf` stopping on `keep`, `repo.cherryPick.run({ commits: ['cf'] })` (`CherryPickRunInput` `cherry-pick.ts:76`) | `s` | `S` | edge T (folded, R-1473) |
| `merge-worktree-write.ts:468` and the merge stop's flag helpers | `merge cf` stopping on `keep`, `repo.merge.run({ rev: 'cf' })` | `s`, stat kept | `s`, stat zero | already-matches on the bit; stat: commit 8 (R-1429), see edge T |
| `reset-skip-worktree.ts:47` (`reset --mixed`) | `reset --mixed HEAD`, `repo.reset({ mode: 'mixed', rev: 'HEAD' })` | `s` | `s` | already-matches |
| `clear-skip-worktree-from-present-files.ts:131`, `check-out-skipped-changes.ts:35`, `materialize-tree.ts:259` and `:696` | spread the entry's flags (`{ ...entry.flags, skipWorktree }`) | | keep the bit by construction | already-matches (by construction, read) |

The places of edge T build the flagged entry from the target tree (`TargetEntry`, a merge outcome),
which carries no flags and no stat data; matching git there needs the current index entry looked
up by path. That is another fix than the one-line change below: edge T, folded by R-1473 ("The
folded writer flag-out"). The `cherry-pick ff` cell is a probe artefact (`AUTHOR_UNCONFIGURED`: the probe's
environment, not the command) and is not counted.

**The fix: flag the entry the verb has.**

```ts
// domain/git-index/index-entry.ts
/** The entry with the skip-worktree bit set; every other bit and the stat data stay, as git's apply_sparse_checkout keeps them. */
export const withSkipWorktree = (entry: IndexEntry): IndexEntry =>
  entry.flags.skipWorktree ? entry : { ...entry, flags: { ...entry.flags, skipWorktree: true } };
```

- `assembleEntries` pushes `withSkipWorktree(entry)` for each removable entry (`:252`), beside
  `clearSkipWorktree` (`:232`), its mirror. Three of `skipWorktreeEntry`'s six other callers are
  edited by edge T (commit 13); the others build no flagged-out entry from a held one.
- The entry keeps the stat data of the file the verb removes. git reads no stat data of a
  skip-worktree entry until the bit is cleared again (R-1236's read clear, then a refresh), so the
  kept values change no verdict; they only make the index bytes git's (candidate 61).
- A lossy entry is flagged the same way: its `pathBytes` ride along unchanged.

**Verdict changes:** none. Index bits and stat data change (D-6): `fix(sparse-checkout):`, no `!`.

**Cost.** One object spread per flagged entry in place of one object build. No bench row (D-7,
R-1416's counter-case: no work added per entry).

**Spike** (`scratchpad/r1467/spike-src`: the R-1463 spike plus the edge Q and R fixes;
`spike.py`). On the 56 cells every bit, flag and stat observable matches git but the 8 cells of new
edge S. The 4 held `aufresh` cells of the edge O matrix match.

### The folded directory cleanup (R-1467, edge R)

```
cone `set dir`; `other/` tracks only `other/o2`

state of other/                                     git 2.56.1                  tsgit at cfb53d39
o2 deleted by hand (no bit)                         other/ removed              other/ kept, empty
o2 absent with a hand-set bit                       other/ removed              other/ kept, empty
o2 clean, plus an ignored other/x.log               other/ removed, x.log too   o2 removed, other/ and x.log kept
o2 clean, plus an untracked other/u                 other/u kept, warns         other/u kept
o2 clean, plus an ignored nested repository nr/     other/ removed, nr/ too     other/nr kept
non-cone `set --no-cone /dir/`, ignored x.log       other/x.log kept            same
```

**Re-run of the pinned cells** (`scratchpad/r1467/q1`; typed calls `repo.sparseCheckout.set({
patterns: ['dir'] })` and `repo.sparseCheckout.reapply({})`, `SparseCheckoutSetInput` `:56`,
`SparseCheckoutReapplyInput` `:67`). The 4 `deleted` cells and the 2 cone `skipabs` cells hold on
main and on the R-1463 spike (`o80`): git removes `other/`, tsgit keeps it.

**git's rule, pinned** (same harness; `q1`, `q3` and `q4` with `q3build.sh`, `q4build.sh`). Two
mechanisms, both after the index update:

- **(a) The removed-file prune, both modes.** An entry that gains the bit is handed to git's
  `unlink_entry` even when its file is already absent; `schedule_dir_for_removal` then removes its
  directory and each parent while they are empty. An entry that already had the bit is not handed
  over: non-cone `skipabs` keeps the empty `other/`.
- **(b) The cone cleanup, cone mode only.** After the index is written, git takes every tracked
  directory wholly outside the cone whose entries all carry the bit (the sparse-directory entries
  of an in-memory sparse index) and that exists on disk. If a walk of it with the standard excludes
  finds an untracked file, symlink or nested repository that is not ignored, git keeps it and warns
  "directory 'other/' contains untracked files, but is not in the sparse-checkout cone"; otherwise
  it removes the directory recursively. Ignored files, ignored directories, an ignored nested
  repository (its `.git` included), empty subdirectories and a present skip-worktree file all go.
  It runs on `set`, `add` and `reapply` whatever the patterns change: a hand-made `deep/` holding
  only an ignored file is removed by `add other` (`narrow_deepign__addc`). A directory the cone
  holds is never a candidate; an untracked directory no entry names (`zz/`) is never one.
- With any unmerged entry left in the index, (b) does not run (the in-memory sparse index cannot be
  built): `skipabs+ignored+unm` keeps `other/x.log` in cone mode.
- git reads the ignore rules of a skip-worktree `.gitignore` from the index:
  `other/.gitignore` (`*.tmp`, tracked, flagged out) makes the untracked `other/z.tmp` ignored, so
  git removes `other/` (`trackedign`, cone). tsgit reads `.gitignore` from disk only: edge U,
  folded (R-1473, "The folded skip-worktree `.gitignore`").
- Under `sparse.expectFilesOutsideOfPatterns`, a present, modified skip-worktree file in a sparse
  directory is deleted by (b) in cone mode, `mod` bytes included (`full_expmod__setc`,
  `wide_expmod__reapc`); non-cone keeps it, `S`. tsgit clears its bit and lists it in `retained`
  (`H`), so the directory is not sparse and stays: edge V, folded (R-1473, "The folded expected
  files outside the patterns"), which brings this arm within reach (candidate 63).

**Data loss git performs, copied by the fix (D-4, R-1468).** In cone mode git deletes, inside a
tracked directory outside the cone: ignored files (`x.log`, 14 cells), ignored directories
(`ig/y`, 8), ignored nested repositories with their history (`nr/.git`, 8). tsgit keeps all of them
today. After commit 5m it deletes them as git does. No cell has git delete an untracked file that
is not ignored, or a non-ignored nested repository. (The modified skip-worktree file of
`expmod` is git's fourth arm; commit 5o brings it within reach, candidate 63.)

| State of `other/` or `deep/` (× `set` cone, `set` non-cone, `reapply` cone, `reapply` non-cone unless noted) | git | tsgit at cfb53d39 | Class | Impact |
|---|---|---|---|---|
| `other/o2` deleted, no bit; `deep/sub/f` deleted (8) | emptied directories removed, leading ones too (`deep/sub`, `deep`) | kept | confirmed, (a) | empty directories |
| assume-unchanged `other/o2` absent (4, counted in edge Q's 56, not here) | `other/` removed | kept | confirmed, (a) (with edge Q) | empty directory, index flag |
| hand-set bit, absent: `other/o2`, `deep/sub/f`; `other/o2` with an ignored file, an empty subdirectory, an ignored directory, an ignored nested repository; `deep/sub/f` with an ignored file (cone: 2 × 7 = 14) | directory removed with its content | kept | confirmed, (b) | empty directories; **ignored files and repositories (D-4)** |
| `other/o2` clean, plus an ignored file, an ignored directory, an empty subdirectory, an ignored nested repository; `other/o2` deleted plus an ignored file; `deep/` plus an ignored file (cone: 2 × 6 = 12) | directory removed with its content | the tracked file removed, the rest kept | confirmed, (b) | **ignored content (D-4)**, empty directories |
| a hand-made `deep/` under narrow cone patterns: empty, an ignored file, an ignored directory, an ignored nested repository × `add other`, `set dir`, `reapply`, `set dir other` (16) | removed | kept | confirmed, (b) | **ignored content (D-4)**, empty directories |
| an untracked file, symlink or nested repository in `other/` or `deep/`, clean or absent `other/o2` × every verb (24) | kept; the 14 cone cells warn | kept, no report | already-matches on the work tree; the warning is candidate 59 | report |
| the 13 states of the two (b) rows × the non-cone verbs (26) | kept | same | already-matches | none |
| `zz/` untracked and empty at the root (4) | kept | same | already-matches | none |
| hand-set bit, ignored file, an unmerged `keep` (4) | kept (no cleanup); `keep`'s stages kept | kept; on main `keep`'s stages dropped | already-matches on the directory; stages: edge M, folded (1b) | none after 1b |
| `trackedign`: tracked `other/.gitignore` flagged out, untracked `other/z.tmp` (cone 2; non-cone 2) | cone: removed; non-cone: kept | kept | cone: confirmed, other cause; non-cone: already-matches | edge U (folded, R-1473) |
| `expmod`: `sparse.expectFilesOutsideOfPatterns`, modified skip-worktree `other/o2` (cone 2; non-cone 2) | cone: removed with `other/`; non-cone: kept, `S` | kept, `H`, `retained` | confirmed, other cause | edge V (folded, R-1473; candidate 63) |

Totals over 116 cells (`q1` 84 of the 140, `q3` 24, `q4` 8): 8 confirmed by (a), 42 confirmed by (b),
6 confirmed of another cause (edge U: 2 cone cells; edge V: 4), 60 already-matches on the work tree
(14 of them owe the report of candidate 59), 0 premise-wrong. 12 cells holding a nested repository differ only
inside the nested `.git` (each copy ran its own `git init` and commit at another second): a probe
artefact; the interop rows build the nested repository once in the seed.

**Trace.** Two gaps in `applySparseCheckout`:

- (a) `buildChangeset` (`apply-sparse-checkout.ts:209`) turns an absent removable entry into a
  `noop` (`:216`: `present ? deleteEntry(entry) : noopEntry(entry)`), and the delete wave prunes only
  from the paths it removed (`applyDeleteWave`, `primitives/apply-changeset.ts:650`, through
  `pruneEmptiedDirectories`, `primitives/internal/prune-emptied-directories.ts:84`).
- (b) Nothing in tsgit removes a directory no entry of the changeset names.

The R-1403 occupant clearing in the writer (`removeIgnoredBelow`, `apply-changeset.ts:838`) is
another seam (a directory standing at a written path) and is not touched.

**The fix.**

```ts
// commands/internal/apply-sparse-checkout.ts, after the changeset is applied
await pruneEmptiedDirectories(ctx, workdir, absentNewlyFlagged(part), survivingDirectoriesOf(writtenPaths));
// … lock.commit(…) …
const untrackedDirectories = await cleanSparseDirectories(ctx, workdir, committedEntries, opts.inConeDirectory);
```

- (a) `absentNewlyFlagged(part)`: the paths of the removable entries that are absent, carried no bit
  before, and are not lossy (a lossy entry's decoded name is another file, as `buildChangeset`
  already holds). The prune reuses git's climb (`pruneEmptiedDirectories`); the directories the
  application wrote survive. A second pass after the delete wave ends in the same state as git's
  single pass: a directory is removed iff it is empty once every unlink is done.
- (b) `cleanSparseDirectories`, private to the module, runs after the index is committed, as git
  runs it after `write_locked_index`. It returns `[]` when `inConeDirectory` is absent (non-cone,
  `disable`, a degraded cone file) or when an entry is unmerged. For each stage-0 entry it takes the
  highest leading directory outside the cone; a directory qualifies when every entry under it
  carries the bit. For each qualifying directory that `lstat` finds a directory, in path order: a
  depth-first walk (`ctx.fs.readdir`) skips tracked paths and ignored paths
  (`createIgnoreSession(ctx)`, `primitives/internal/ignore-evaluator.ts:120`), and stops at the first
  untracked file, symlink, or directory holding a `.git`; found, the directory is kept and listed;
  not found, `ctx.fs.rmRecursive` (`ports/file-system.ts:303`) removes it.
- `ApplySparseCheckoutOpts` gains `readonly inConeDirectory?: (directory: string) => boolean`.
  `applyAndPersist` and `sparseCheckoutReapply` (`commands/sparse-checkout.ts`) pass it in cone mode
  only, built by a new `coneDirectoryMatcher(spec, options)` in `domain/sparse/cone.ts` over the
  private `inCone` (`:80`) with the same `ignoreCase` folding as `coneMatcher` (candidate 62).
  `sparseCheckoutReapply` parses the pattern file as `list` does (`parseSparseCheckout`, `:118`) to
  get the spec; a degraded file is non-cone and passes nothing.
- Report: `ApplySparseCheckoutResult` and `SparseCheckoutAppliedResult` gain `readonly
  untrackedDirectories?: ReadonlyArray<FilePath>`, present only when non-empty, as R-1460's
  `unmerged` (candidate 59). `toApplied` carries it.

**Verdict changes:** none. No call starts or stops throwing. Directories and their ignored content
leave the disk (D-4, candidate 60); a new optional result field: `feat(sparse-checkout):`, no `!`
(D-6), for (b); `fix(sparse-checkout):` for (a).

**Cost (D-7).** (a) adds one `rmdir` attempt per directory of an absent entry the verb flags, which
git also makes. (b) adds one pass over the index entries (a leading-directory walk per entry, CPU
only) and one `lstat` per qualifying directory; the walk and the removal run only for a directory
that stands on disk, which a previous verb would have removed. R-1416's counter-case applies if the
planner's measurement of the pass is below 1 ms per 100,000 entries beside the index read; above
it, a bench pair with a floor twin.

**Spike** (`scratchpad/r1467/spike-src`, `spike.py`: the cone predicate probed through the file
matcher with a synthetic child path, which candidate 62 replaces). Over the 116 cells every
work-tree path outside nested `.git` directories, every bit, flag and stat observable and every
verdict match git, but the 2 cone `trackedign` cells (edge U) and the 4 `expmod` cells (edge V).
The 6 held cells of the edge O matrix (`deleted` × 4, cone `skipabs` × 2) match. The 80-cell edge O
matrix matches in full on the new spike (`o80.spk.cmp`). The 14 cone report cells return
`untrackedDirectories: ['other']` (or `['deep']`) exactly where git warns; the only other cells
that return it are the 2 cone `trackedign` cells, where tsgit takes `other/z.tmp` for untracked
(edge U).

### The folded entering bits (R-1473, edge S)

```
other/o2 flagged out with both bits by git (`s`), absent; `sparse-checkout add other`

                 git 2.56.1                         tsgit at cfb53d39 (and the R-1467 spike)
work tree        other/o2 written                   other/o2 written
ls-files -v      h other/o2   (assume-unchanged)    H other/o2   (assume-unchanged dropped)
stat data        the written file's                 the written file's
```

**Re-run of the pinned cells** (`scratchpad/r1473/v1`, `v1s`; `qseed3.sh`, `qcell3.sh`,
`vbuild.sh`, `q.test.ts`, `cmp2.sh`). Typed calls: `repo.sparseCheckout.add({ patterns: ['other'] })`
and `({ patterns: ['/other/'] })` (`SparseCheckoutAddInput`, `commands/sparse-checkout.ts:62`),
`repo.sparseCheckout.disable({})` (`SparseCheckoutDisableInput` `:71`),
`repo.sparseCheckout.set({ patterns: ['dir', 'other'] })` and `({ patterns: ['/dir/', '/other/'],
cone: false })` (`SparseCheckoutSetInput` `:56`), `repo.sparseCheckout.reapply({})`
(`SparseCheckoutReapplyInput` `:67`) after widening the pattern file. The 8 held `absent` cells
hold on main and on the R-1467 spike: git `h`, tsgit `H`.

**git's rule, pinned** (32 cells: the seeds `narrowau` and `nnarrowau` × the states below × the 4
verbs above, cone and non-cone). An entering entry is the cache entry git holds with the bit
cleared. A file git writes takes the written file's stat data into that entry; every other bit
stays. A file already present is not written ("already present" warning) and its entry keeps its
bits. A path a leading file blocks (`other` a file) is not written and keeps its bits.

| State of `other/o2` (× 4 verbs × cone and non-cone) | git | tsgit, R-1467 spike | Class | Impact |
|---|---|---|---|---|
| absent, flagged with both bits (8) | written, `h`, the written stat | written, `H` | confirmed | index flag |
| untracked, same bytes (8) | kept, `h` | same | already-matches (5k's 8 entering rows) | none |
| untracked, other bytes (8) | kept, `h`, not written | same | already-matches | none |
| `other` a file, blocking the path (8) | not written, warned, `h` | same | already-matches | none |

Totals: 8 confirmed, 24 already-match, 0 premise-wrong, 0 not-expressible.

**Trace.** `assembleEntries` (`commands/internal/apply-sparse-checkout.ts:242`) takes the writer's
fresh record for an included entry (`:250`, `writtenByPath.get(indexPathKey(entry))`). The writer
builds it from the stat of the file it wrote with `STAGE0_FLAGS` (`index-entry-from-stat.ts:57`),
so the prior entry's bits are lost.

**The fix: the entry the verb has, with the written stat.**

```ts
// commands/internal/apply-sparse-checkout.ts
/** git's entering entry: the cache entry it holds, the bit cleared, the stat of the file it wrote. */
const enteringEntry = (held: IndexEntry, written: IndexEntry): IndexEntry => ({
  ...written,
  flags: { ...held.flags, skipWorktree: false },
});
// assembleEntries
const written = writtenByPath.get(indexPathKey(entry));
out.push(written === undefined ? clearSkipWorktree(entry) : enteringEntry(entry, written));
```

- The written record's `pathBytes` and stat data stay; the flags are the held entry's with the
  bit cleared (R-1471's construction: the entry keeps everything but what the operation changes).
- The stage is 0 in both records, so taking the held flags changes no stage.

**Verdict changes:** none. Index bits only (D-6): `fix(sparse-checkout):`, no `!`.

**Cost.** One object spread per written entry. No bench row (D-7, R-1416's counter-case).

### The folded writer flag-out (R-1473, edge T)

```
other/o2 clean, marked assume-unchanged, the pattern file narrowed to `dir` by hand; one command

                 git 2.56.1                     tsgit at cfb53d39
ls-files -v      s other/o2   (both bits)       S other/o2
stat data        kept                           all zero
```

**Re-run of the pinned cells** (`scratchpad/r1473/l2`, `l2s`; `lseed.sh`, `lcell.sh`, `lbuild.sh`,
`l.test.ts`; the seed now sets `user.name` in the repository config, so the clean pick and revert
cells are expressible: the R-1467 round's `AUTHOR_UNCONFIGURED` was the probe's). The 7 held cells
hold on main: `S` and zero stat where git keeps `s` and the stat data; the merge conflict stop keeps
`s` and zeroes the stat.

**git's rule, pinned** (15 cells). `unpack_trees` keeps the cache entry of a path whose target id
and mode equal the index entry's, and `apply_sparse_checkout` sets the bit on it: the other bits
and the stat data stay. A path the command changes gets a fresh entry from the tree: `S`, stat
zero (`coc`: `checkout ffo`, which changes `other/o2`; `hardc`: `reset --hard ffo`).

**Lesson 038, from the primitive** (every call site that builds an entry with the bit set or
cleared; `grep` for `skipWorktreeEntry`, `STAGE0_FLAGS`, `skipWorktree: true`, `skipWorktree:
false` across `src/`):

| Call site | Consumers, typed call (options type) | git | tsgit at cfb53d39 | Class |
|---|---|---|---|---|
| `materialize-tree.ts:1130` (`assembleIndexEntries`: `plan.excluded.map(skipWorktreeEntry)`, reached through `materializeTree` and `materializeTreeJudging`, the clean replay's writer at `apply-merge-to-worktree.ts:465`) | `repo.checkout({ rev: 'ff' })` (`CheckoutSwitchOptions` `checkout.ts:96`); `repo.reset({ mode: 'hard', rev: 'HEAD' })` (`ResetOptions` `reset.ts:46`); `repo.merge.run({ rev: 'ff' })` (`MergeRunInput` `merge.ts:167`); `repo.stash.push({})` (`StashPushInput` `stash.ts:164`), then `repo.stash.apply({})` and `repo.stash.pop({})` (`StashApplyInput` `stash.ts:1123`); `repo.rebase.run({ upstream: 'ff' })` (`RebaseRunInput` `rebase.ts:208`); `repo.cherryPick.run({ commits: ['ff'] })` (`CherryPickRunInput` `cherry-pick.ts:76`); `repo.revert.run({ commits: ['HEAD'] })` (`RevertRunInput` `revert.ts:80`) | `s`, stat kept | `S`, stat zero | confirmed (9) |
| the same, `pull.ts:438` and `pull-into-void.ts:45` | `repo.pull({ remote: 'self', ref: 'ff' })` (`PullOptions` `pull.ts:60`) | `s` | `INVALID_URL` for a `file://` remote in the probe | not-expressible here; the same call site by trace; the interop row uses the harness's pull fixture |
| the same, a changed path | `repo.checkout({ rev: 'ffo' })`, `repo.reset({ mode: 'hard', rev: 'ffo' })` | `S`, stat zero | same | already-matches (2) |
| `apply-merge-to-worktree.ts:303` (`buildUnmergedIndex`) and `sparse-movers.ts:147` (`withRetiredSkipped`) | `repo.cherryPick.run({ commits: ['cf'] })` stopping on `keep`; the same stop serves revert, the rebase picks and `stash apply` | `s` | `S`, stat zero | confirmed (1) |
| `merge-worktree-write.ts:468`, `:476` | `repo.merge.run({ rev: 'cf' })` stopping on `keep` (merge, pull, octopus share the helper chain) | `s`, stat kept | `s`, stat zero | confirmed on the stat; fixed by commit 8 (R-1429) with `withHandSetFlags`: matches on the spike |
| `reset-skip-worktree.ts:47`, `build-index-from-tree.ts:124` | `repo.reset({ mode: 'mixed', rev: 'HEAD' })`; the stash rebuilds (`stash.ts:1283`, `:1344`) through the stash cells above | `s` | `s` | already-matches (by probe) |
| `worktree.ts:212` | `worktree add`: the new index is empty | | | not reachable (no held entry) |
| `materialize-tree.ts:259`, `:696`, `clear-skip-worktree-from-present-files.ts:131`, `check-out-skipped-changes.ts:35`, `apply-sparse-checkout.ts:233` | spread the entry's flags | | | already-matches by construction (read) |
| `synthetic-index-entry.ts:28`, `index-entry-from-stat.ts:57`, `unstage-changes-unless-new.ts:22`, `index-diff.ts:255`, `build-index-from-tree.ts:94`, `merge-worktree-write.ts:484` | build an entry with `STAGE0_FLAGS`, never flagged out | | | not reachable for this edge |

Totals over 15 cells: 10 confirmed (9 through `materialize-tree.ts:1130`, 1 through the replay stop),
1 confirmed on the stat and owed to commit 8, 3 already-match, 1 not-expressible, 0 premise-wrong.

**The fix: keep the held entry of an unchanged path.**

```ts
// domain/git-index/index-entry.ts
/** git keeps the cache entry of a path the operation leaves unchanged and sets its bit; a changed path gets a fresh one. */
export const flaggedOutEntry = (held: IndexEntry | undefined, target: SkipWorktreeTarget): IndexEntry =>
  held !== undefined && held.id === target.id && held.mode === target.mode
    ? withSkipWorktree(held)
    : skipWorktreeEntry(target);

// primitives/internal/flag-out.ts
/** The flag-out rule against the index a writer started from, its stage-0 entries keyed by path. */
export const flagOutAgainst = (current: GitIndex): ((target: SkipWorktreeTarget) => IndexEntry) => …;
```

- `SkipWorktreeTarget` names `skipWorktreeEntry`'s existing parameter type (`IndexPath & { id; mode
  }`), exported beside it.
- `assembleIndexEntries` (`materialize-tree.ts:1130`) maps `plan.excluded` through
  `flagOutAgainst(opts.currentIndex)`. `buildUnmergedIndex` (`apply-merge-to-worktree.ts:296`) gains
  the `currentIndex` it is called beside (`:408`) and flags excluded entries through it.
  `withRetiredSkipped` (`sparse-movers.ts:141`) gains the same `currentIndex`. The donor map is built
  once per call, only when an entry is flagged out (lesson 086).
- `merge-worktree-write.ts` is not edited: commit 8's stat pass and `withHandSetFlags` already give
  git's entry there (spike).
- Composition with the folds on the same functions: R-1428's `keepingSkipWorktree` (commit 12) runs
  only when sparse checkout is off, and `flagOutAgainst` only flags paths the patterns exclude, so
  the two never touch one entry; commit 13 lands after 12 and keeps its rows green. R-1429's stat
  pass (commits 7 and 8) is merge's writer, which this fix does not edit; the merge conflict stop
  cell needs commit 8, so commit 13 lands after it. Neither fold is subsumed.

**Verdict changes:** none. Index bits and stat data (D-6): no `!`.

**Cost (D-7).** One map over the stage-0 entries per write that flags an entry out, CPU only, which
git's `unpack_trees` replaces by walking the index it already holds. R-1416's counter-case applies
if the planner measures under 1 ms per 100,000 entries beside the index read; above, a bench pair
with a floor twin.

**Spike** (`scratchpad/r1473/spike-src`, `spike73.py`: the R-1467 spike plus S, T, U, V and R-1428's
`keepingSkipWorktree`). The 15 cells match but the pull cell (not-expressible). The R-1428 cells
re-run on the combined spike (`kseed.sh`, `kcell.sh`, `kbuild.sh`: `stash apply` and `stash pop`
over `p` flagged and absent or present, with and without assume-unchanged; 8 cells): all 8 match,
all 8 differ on main (`H`, zero stat).

### The folded skip-worktree `.gitignore` (R-1473, edge U)

```
other/.gitignore ("*.tmp") tracked, flagged skip-worktree, absent; untracked other/z.tmp and other/zd/a.tmp

command                         git 2.56.1                                   tsgit at cfb53d39
status -uall                    nothing untracked                            other/z.tmp, other/zd/a.tmp
check-ignore                    both ignored                                 neither
add other                       nothing added                                both added
add other/z.tmp                 refused, ignored                             added
stash push -u                   no local changes                             stashed, files removed
checkout occ (tracks z.tmp, zd) switches: z.tmp overwritten, zd/ removed     CHECKOUT_OVERWRITE_DIRTY
merge occ (fast-forward)        the same                                     WORKING_TREE_DIRTY
merge occc (conflict, adds zd)  stops on keep; zd/ and a.tmp removed         WORKING_TREE_DIRTY
```

**Which module.** Two files carry the name. `commands/internal/read-gitignore.ts` is a deprecated
re-export with no importer (`grep -rn "internal/read-gitignore" src`). Every consumer reaches
`primitives/internal/read-gitignore.ts` (`readGitignore`, `:19`) through
`primitives/internal/ignore-evaluator.ts` (`buildIgnoreEvaluator`, `:49`; `createIgnoreSession`,
`:120`; `buildRepoIgnorePredicate`, `:145`).

**Lesson 038, every caller of the reader:**

| Caller (file:line) | Command, typed call (options type) | Class |
|---|---|---|
| `status.ts:550` | `repo.status({})` (`StatusOptions` `status.ts:150`): `untracked` | confirmed |
| `is-ignored.ts:144` | `repo.primitives.isIgnored([{ path: 'other/z.tmp' }, { path: 'other/zd/a.tmp' }])` (`IsIgnoredQuery` `is-ignored.ts:37`) | confirmed |
| `add.ts:255`, `:1838` | `repo.add(['other'], {})`, `repo.add(['other/z.tmp'], {})` (`AddOptions` `add.ts:149`) | confirmed (2) |
| `stash.ts:705` | `repo.stash.push({ includeUntracked: true })` (`StashPushInput` `stash.ts:164`) | confirmed |
| `occupant-clash.ts:70` (`createIgnoredProbe`), through `find-would-overwrite.ts` and `left-alone.ts` | `repo.checkout({ rev: 'occ' })` (`CheckoutSwitchOptions` `checkout.ts:96`); `repo.merge.run({ rev: 'occ' })` (`MergeRunInput` `merge.ts:167`) | confirmed (2) |
| the same, through `apply-changeset.ts` and `merge-worktree-write.ts` (R-1403's writer) | `repo.merge.run({ rev: 'occc' })` | confirmed |
| `cleanSparseDirectories` (commit 5m, `createIgnoreSession`) | cone `set`, `reapply` (`trackedign`, `q3`) | confirmed (2 cells) |
| `clean` | no tsgit command | not-expressible |

**git's rule, pinned** (`scratchpad/r1473/u1`, `u1s`; `useed.sh`, `ucell.sh`, `ubuild.sh`,
`u.test.ts`; 5 states × the 8 commands = 40 cells, plus the 4 `trackedign` cells of `q3`). git
reads a `.gitignore` from disk; only when the file cannot be opened does it look the path up in the
index, and only an entry at stage 0 carrying the bit gives the rules of its blob. Every caller
above does so.

| State of `other/.gitignore` (× 8 commands) | git | tsgit at cfb53d39 | Class |
|---|---|---|---|
| flagged, absent (`gabs`, 8) | the index copy's rules: `z.tmp` and `zd/a.tmp` ignored | no rules | confirmed (8) |
| not flagged, absent (`gdel`, 8) | no rules | same | already-matches |
| flagged, present with other rules (`gdiff`, 8) | the disk copy's rules | same | already-matches |
| flagged, present and the same (`gsame`, 8) | the disk copy | same; the conflict stop differs on the stat only | already-matches (the stop: commit 8) |
| not flagged, present (`gplain`, 8) | the disk copy | same; the conflict stop differs on the stat only | already-matches (the stop: commit 8) |

Totals: 8 confirmed in 8 commands, 32 already-match, plus the 2 cone `trackedign` cells confirmed
(the non-cone pair already matches). 0 premise-wrong. **Eight commands change behaviour, all in one
direction: a file under a flagged, absent `.gitignore` turns from untracked to ignored.**

**Data git destroys, which the fix copies (D-4, candidate 64).** A file turned ignored becomes
expendable to every judge that removes ignored files. In the same cells git:

- `checkout occ` and `merge occ` (fast-forward): overwrites the untracked-turned-ignored
  `other/z.tmp` (bytes `u` lost, replaced by `T`) and removes `other/zd/` with `a.tmp` to write the
  file `other/zd`; tsgit refuses today and keeps both.
- `merge occc` (conflict stop, R-1403's writer): removes `other/zd/` with `a.tmp`; tsgit refuses today.
- Cone `set dir`, `reapply` (R-1468's cleanup, `trackedign`): removes `other/` with `z.tmp`; tsgit keeps
  it today and lists `other` in `untrackedDirectories`.

No cell has git store those bytes anywhere (`scratchpad/r1473/ublob.sh`: neither blob is in git's
store afterwards). `stash push -u` goes the other way: git stashes nothing
and leaves the files; tsgit stashes and removes them today (recoverable from the stash).

**The fix: where the rules are read, not how they match.**

```ts
// primitives/internal/read-gitignore.ts
/** The ids of the stage-0 `.gitignore` entries that carry the skip-worktree bit, by path. */
export const skippedGitignoreIds = (entries: ReadonlyArray<IndexEntry>): ReadonlyMap<string, ObjectId> => …;
/** A `.gitignore` blob read from the object store, capped as the file is, parsed as the file is. */
export const readGitignoreBlob = (ctx: Context, id: ObjectId, options: IgnoreParseOptions): Promise<IgnoreRuleset | undefined> => …;

// primitives/internal/ignore-evaluator.ts
export const buildIgnoreEvaluator = async (ctx, standard?, index?) => {
  const skipped = lazily(() => index === undefined ? readSkippedGitignoreIds(ctx) : Promise.resolve(skippedGitignoreIds(index.entries)));
  const loadDirRules = async (dir) =>
    (await readGitignore(ctx, dir, { caseFold })) ?? (await fromIndex(skipped, dir));
  …
};
```

- `loadDirRules` reads the disk first (one read per directory, as today); only an absent file looks
  the path up. The index is read lazily, as `buildCheckinAttributeProvider` reads it
  (`read-gitattributes.ts:358`, `readRawIndex`, the index-missing codes tolerated); a caller that holds
  the index passes it: `status`, `stash push`, `add` and `cleanSparseDirectories` (candidate 66).
  `createIgnoreSession` and `buildRepoIgnorePredicate` take the same optional `index`.
- A missing blob gives no rules (`undefinedWhenBlobAbsent`); a blob above `MAX_GITIGNORE_BYTES`
  throws `gitignoreFileTooLarge`, as the file does. The root `.gitignore` takes the same path.
- `readRawIndex` keeps the bit of a present file, which the in-memory clear would drop; a present
  file is read from disk anyway, so the two reads agree.
- No matcher, parser or rule order changes; the matcher's property suites stay as they are. No
  property lens of `.claude/workflow/property-testing.md` applies: the change chooses a source of
  bytes, it parses nothing new.
- The deprecated `commands/internal/read-gitignore.ts` shim is not touched (no importer).

**Verdict changes** (D-3, D-6): `checkout`, fast-forward `merge` and the conflicting `merge` throw
today and return after the fix (throwing → returning: not breaking). Returned values change in
`status`, `isIgnored`, `add` (a file moves from `added` to `ignored`) and `stash push`
(`saved` → `no-local-changes`). No returning call starts throwing: `fix(ignore):`, no `!`.

**Cost (D-7).** On 330 directories with an untracked file in 30 of them (`scratchpad/r1473/pseed.sh`,
`p.test.ts`, `repo.status({ refresh: false })`, 12 runs): 331 `.gitignore` reads before and after;
after, 1 index read added per session when the caller does not pass the index, 0 when it does, and
one map lookup per absent `.gitignore`. Median 23.09 ms and 26.53 ms on main, 22.55 ms and 24.70 ms
on the spike: within noise. git reads the same index entry from the index it holds. R-1416's
counter-case: no bench row; the change states the measurement.

**Spike.** All 40 cells match on every work-tree path, index line, stat observable and verdict, and
the 8 `gabs` results equal git's (`untracked: []`, `ignored: true` twice, `added: []`, `ignored:
['other/z.tmp']`, `no-local-changes`, the switch, the fast-forward, the conflict stop). The 2 held
cone `trackedign` cells match.

### The folded expected files outside the patterns (R-1473, edge V)

```
sparse.expectFilesOutsideOfPatterns=true; other/o2 flagged skip-worktree and present

state of other/o2     verb               git 2.56.1                              tsgit (R-1467 spike)
clean                 set --no-cone      kept, S                                 removed
drifted               set --no-cone      kept, S                                 kept, H, retained
modified              set --no-cone      kept, S                                 kept, H, retained
modified              set dir (cone)     other/ removed, `mod` bytes gone        kept, H, retained
clean + untracked u   set dir (cone)     other/ kept with o2 and u, warns        o2 removed, u kept
```

**Re-run of the pinned cells** (`scratchpad/r1473/v1`, `v1s`). The 4 held `expmod` cells hold on main
and on the R-1467 spike: git `S` (non-cone) or `other/` removed (cone); tsgit `H`, `retained`.
Typed calls: `repo.sparseCheckout.set({ patterns: ['dir'] })`, `({ patterns: ['/dir/'], cone: false
})`, `({ patterns: ['dir', 'other'] })`, `({ patterns: ['/dir/', '/other/'], cone: false })`
(`SparseCheckoutSetInput` `:56`), `repo.sparseCheckout.add({ patterns: ['other'] })`, `({ patterns:
['/other/'] })` (`SparseCheckoutAddInput` `:62`), `repo.sparseCheckout.reapply({})` (`:67`),
`repo.sparseCheckout.disable({})` (`:71`).

**git's rule, pinned** (32 cells). Under the config git's index read does not clear the bit of a
present file, and `apply_sparse_checkout` verifies only an entry that gains the bit. An entry that
already has it and stays outside the patterns is left: file, bits and stat data. Entering the
patterns (`add`, `disable`, a wider `set`): the bit is cleared and the present file is not written
("already present" warning), as without the config. In cone mode the cleanup of R-1468 then takes
the directory: all its entries carry the bit, so it is removed with the file unless an untracked
file that is not ignored stands in it.

| State (seeds × verbs) | git | tsgit, R-1467 spike | Class | Impact |
|---|---|---|---|---|
| clean, drifted, modified × non-cone `set`, `reapply` (6) | kept, `S`, stat kept | clean: removed; else `H`, `retained` | confirmed | index flag, `retained`, a clean file removed |
| drifted, modified × cone `set`, `reapply` (4) | `other/` removed | `H`, `retained`, `other/` kept | confirmed | **2 cells delete modified bytes (D-4)** |
| clean + untracked `u` × all 4 (4) | `o2` and `u` kept, `S`; cone warns | `o2` removed | confirmed | a clean file removed |
| narrow, present clean or modified × `reapply` cone and non-cone (4) | cone: `other/` removed; non-cone: kept, `S` | `H`, `retained` | confirmed | **1 cell deletes modified bytes (D-4)** |
| clean × cone `set`, `reapply` (2) | `other/` removed | the same end state | already-matches | none |
| narrow, present clean or modified × `add`, `disable`, `set` wider, cone and non-cone (12) | bit cleared, not written, warned | same | already-matches | none |

Totals: 18 confirmed, 14 already-match, 0 premise-wrong, 0 not-expressible.

**The data-loss arm, pinned exactly** (`full_expmod__setc`, `wide_expmod__reapc`,
`narrow_nexpmod__reapc`; `scratchpad/r1473/blobcheck.sh`). The directory qualifies for the cleanup
(every entry under `other/` carries the bit; the walk skips `other/o2` as tracked and finds nothing
untracked), so git removes `other/` recursively with the modified `other/o2`. The bytes `mod` are in
no object afterwards (`git cat-file -e` of their id fails in git's copy); git prints nothing and
exits 0. With an untracked `other/u` beside it, git keeps the directory and warns. Non-cone keeps
the file. R-1364 settled the neighbouring arm (a merge deletes an edited skip-worktree file outside
the patterns under the same config, as git does).

**Trace.** `partition` (`apply-sparse-checkout.ts:102`) judges every entry outside the patterns as
one leaving them: it `lstat`s it, finds it dirty or not, and either deletes it or retains it with
the bit cleared (`assembleEntries`, `:253`). Without the config the index read has cleared the bit
of every present file (R-1236), so an excluded entry with the bit is always absent and the same
judgement is harmless.

**The fix, for both answers of candidate 63.**

```ts
// partition: an entry that already carries the bit is git's, not to be verified
if (entry.flags.skipWorktree) {
  alreadyFlagged.push(entry);
  continue;
}
```

- `Partitioned` gains `alreadyFlagged: ReadonlyArray<IndexEntry>`; `assembleEntries` pushes them
  unchanged; `buildChangeset` gives them no changeset entry; the prune of 5l never sees them (it
  already skips entries flagged before). Without the config they are the absent flagged entries
  that today ride as `removable` no-ops, with the same index result.
- **Answer A (copy, recommended):** nothing more. 5m's cleanup removes the directory, the modified
  file included.
- **Answer B (keep modified bytes):** `holdsUntracked` (the 5m walk) also counts a tracked path whose
  entry carries the bit and whose file stands on disk and is not up to date by
  `createUptodateJudge` (R-1466); the directory is kept and listed in `untrackedDirectories`. 3 rows
  then assert git's removal as a divergence recorded in `docs/known-divergences.md`; the walk gains
  one `lstat` per tracked present path.

**Verdict changes:** none. `retained` and `removed` change on the 18 confirmed cells (D-6):
`fix(sparse-checkout):`, no `!`.

**Spike** (answer A). All 32 cells match on every path, bit, flag, stat observable and verdict.

### The folded hand-flagged file under `set` (R-1479, edge W)

```
sparse checkout off; keep, dir/d, other/o2 committed and refreshed;
`git update-index --skip-worktree other/o2` with the file present; then one `set`

state of other/o2        verb                git 2.56.1                              tsgit, R-1473 spike (all 33 commits)
clean                    set --no-cone /dir/ kept; on disk S (ls-files -v shows H)   removed, S
drifted, same bytes      set --no-cone /dir/ kept; on disk S; no warning             kept, H, retained
modified                 set --no-cone /dir/ kept; on disk S; no warning             kept, H, retained
forged (checkStat=min.)  set --no-cone /dir/ kept, bytes O2; on disk S               removed: O2 is in no object
drifted, same bytes      set dir (cone)      other/ removed (equal bytes)             kept, H, retained
modified                 set dir (cone)      other/ removed: the edit in no object   kept, H, retained
```

**Re-run of the pinned cell** (`scratchpad/r1479/w1`, `w1s`; seeds `r1473/qseed3.sh`, cells
`wcell.sh`, `wbuild.sh`, `q.test.ts`, `cmp.sh`). Typed call `repo.sparseCheckout.set(input)`,
`const input: SparseCheckoutSetInput = { patterns: ['/dir/'], cone: false }`
(`SparseCheckoutSetInput`, `commands/sparse-checkout.ts:56`). It holds on main and on the R-1473
spike: git keeps `other/o2`, tsgit removes `other/`.

**The premise, corrected.** git does not clear the bit. The `H` R-1479 cites is git's own read
clear at `ls-files` time, once `set` has turned sparse checkout on. The index on disk keeps it
(`rawidx.mjs` reads the file's bytes; `git -c sparse.expectFilesOutsideOfPatterns=true ls-files
-v`, which turns the read clear off, says the same):

```
                                    git ls-files -v    on disk
before set (sparse off)             S other/o2         -s-
after set --no-cone /dir/ (git)     H other/o2         -s-    file kept, keep flagged out (S)
after the same in tsgit today       S other/o2         -s-    other/ removed
```

The fix copies git: the file stays and its entry keeps the bit and the stat data. Every later
read clears the bit in memory in both tools (R-1236), so `ls-files -v`, `status` and every
command see what git's copy shows. R-1479's adopted outcome ("keeps the file … as git does")
holds; "clears the bit" describes git's read, not git's index. No blocker: the ruling names git
as the reference, and its wording is corrected in the Settled row.

**git's rule, pinned** (git 2.56.1, scrubbed; `scratchpad/r1479/wobs.sh`, `w1`, `w1s`, `w2s`).

- git's index read clears the bit of a present file only when `core.sparseCheckout` is true and
  `sparse.expectFilesOutsideOfPatterns` is unset (`wobs.sh`: `ls-files -v` prints `S` with sparse
  off, `S` with the config, `H` under `-c core.sparseCheckout=true`, `S` under both `-c`).
- `set` reads the index once, under the config in force when it starts, before it records the
  mode (observable: the bit on disk, and no warning in the drifted and modified cells). From sparse off, a hand-flagged present file therefore reaches `apply_sparse_checkout`
  with its bit. An entry that had the bit and stays outside the patterns is left: file, bits and
  stat data, no up-to-date check, no warning (the drifted and modified cells print nothing). An
  entry that had the bit and enters the patterns has it cleared and is not written ("already
  present" warning), as edge V pinned.
- Cone mode: the cleanup of R-1468 then removes `other/`, whose entries all carry the bit, with the
  present file. Modified bytes go with it, in no object, exit 0, nothing printed (`blobw.sh`).
- Sparse already on (seeds `wide`, `nonConeWide`): the read clears the bit first, so the file is a
  plain entry leaving the patterns and R-1464's up-to-date check decides it, in both tools.
- `add` and `reapply` refuse with sparse off (git `fatal`, rc 128; tsgit `INVALID_OPTION`).
  `disable` reads under sparse off too and keeps every file (matches).
- Beside R-1474: the config turns the read clear off for every read; sparse off turns it off for
  the one read `set` makes before it records the mode. Both reach `partition` as an entry that
  already carries the bit, so 5o's `alreadyFlagged` arm settles both. This fold does not touch the
  config's handling.

**The cells** (156; seeds `full` (sparse off), `wide`, `nonConeWide`, `narrow`, `nnarrow`; states:
the bit set by hand on `other/o2` clean, drifted (`touch -t`), same bytes rewritten a second later,
modified, forged under `core.checkStat=minimal`, absent; on `dir/d` clean and modified; and the
`sparse.expectFilesOutsideOfPatterns` states of edge V plus `dir/d` flagged under the config).
Typed calls: `set` (`SparseCheckoutSetInput` `:56`, `{ patterns: ['dir'] }`, `{ patterns: ['/dir/'],
cone: false }`, `{ patterns: ['dir', 'other'] }`, `{ patterns: ['/dir/', '/other/'], cone: false
}`), `add` (`SparseCheckoutAddInput` `:62`, `{ patterns: ['other'] }`, `{ patterns: ['/other/'] }`),
`reapply` (`SparseCheckoutReapplyInput` `:67`, `{}`), `disable` (`SparseCheckoutDisableInput`
`:71`, `{}`). Compared: every work-tree path and directory, `ls-files -s -v`, the stat columns,
`diff-files`, a refresh on a copy, the raw `ce_flags` through git and the bits read from the index
bytes, the verdict and the result fields.

| Cells | git | tsgit, R-1473 spike | Class | Impact |
|---|---|---|---|---|
| `full` × clean, same bytes, drifted, modified, forged × `set` non-cone (5) | kept, bit kept on disk | clean and forged removed; the others `H`, `retained` | confirmed | a clean file removed; **the forged bytes removed (tsgit only)**; bit; `retained` |
| `full` × same bytes, drifted, modified × `set` cone (3) | `other/` removed | kept, `H`, `retained` | confirmed | **1 cell (modified) git deletes the edit: candidate 68** |
| `full` × clean, forged × `set` cone (2) | `other/` removed | the same end state | already-matches (forged: R-1464 and 5m) | none |
| `full` × every state × `add`, `reapply` cone and non-cone (32) | refused | refused | already-matches | none |
| `full` × every state × `disable` (8); absent × `set` (2); `dir/d` flagged × `set` (4) | | same | already-matches | none |
| `wide`, `nonConeWide` × the 8 states × 4 verbs each (64) | read clears, then R-1464 | same | already-matches | none |
| `narrow`, `nnarrow` × `dir/d` flagged × 4 entering verbs (16) | | same | already-matches | none |
| the config states × `set` and `reapply` (20) | as edge V | same | already-matches (5o) | none |

Totals: 8 confirmed, 148 already-match, 0 not-expressible; the premise is wrong on the bit only.
On main, 88 of the 156 differ: the 8 above and 80 owed to commits 5i to 5o (each matches on the
R-1473 spike, which holds them).

**Trace.** `sparseCheckoutSet` records the mode first (`recordSparseMode`, `sparse-checkout.ts:162`
on main), then `applySparseCheckout` reads the index under the lock:

```ts
const index = await readIndex(ctx);   // apply-sparse-checkout.ts:269 on main
```

`readIndex` (`primitives/read-index.ts:187`) runs `clearSkipWorktreeFromPresentFiles`
(`primitives/internal/clear-skip-worktree-from-present-files.ts:134`), which reads the sparse
config now written (`:142`), finds it enabled and clears the bit of the present `other/o2`. The
entry reaches `partition` (`:102`) as a plain one leaving the patterns: after 5i the up-to-date
judge removes it when clean or forged and retains it otherwise; 5o's `alreadyFlagged` arm never
sees it. The divergence is that read: `:269` reads under the config `:162` has just written, where
git reads under the config it started with.

**The fix: the sparse verbs read the index under the config they started with.**

```ts
// primitives/internal/clear-skip-worktree-from-present-files.ts
/** The read clear under a given sparse config; `clearSkipWorktreeFromPresentFiles` reads the config and delegates. */
export const clearSkipWorktreeFromPresentFilesUnder = async (
  ctx: Context,
  index: GitIndex,
  sparse: Pick<SparseConfig, 'enabled' | 'expectFilesOutsideOfPatterns'>,
): Promise<GitIndex> => { … };

// commands/internal/apply-sparse-checkout.ts
export interface ApplySparseCheckoutOpts {
  …
  /** The sparse config in force when the verb started: git reads the index before `set` records the mode. Absent: the config now. */
  readonly startConfig?: SparseConfig;
}
// applySparseCheckout, in place of `await readIndex(ctx)`
const index = await readIndexUnder(ctx, opts.startConfig);

// commands/sparse-checkout.ts
interface PersistOptions { …; readonly startConfig: SparseConfig }
// sparseCheckoutSet and sparseCheckoutAdd pass the `sparse` they read before `recordSparseMode`
```

- `readIndexUnder` (private, `apply-sparse-checkout.ts`): no start config → `readIndex(ctx)`;
  else `clearSkipWorktreeFromPresentFilesUnder(ctx, await readRawIndex(ctx), startConfig)`.
- `clearSkipWorktreeFromPresentFiles` keeps its early returns (no work tree, no candidate) before it
  reads the config, then delegates; its callers and its cached-parse behaviour are unchanged.
- `applyAndPersist` hands `options.startConfig` to `applySparseCheckout`. `reapply` and `disable`
  pass none: they write no config before the read. `add` refuses unless sparse is on, so its start
  config is the one read now; it passes it to keep one shape.
- The entry then reaches 5o's `alreadyFlagged` arm, which leaves it whole. Nothing else changes in
  `partition`, `assembleEntries`, the prune of 5l or the cleanup of 5m.

**Data safety.** The fix keeps the file in the 5 non-cone cells, the safe side; one of them (forged)
is a deletion of changed bytes that commit 5i brings to the branch and git does not make (main
keeps the file, `retained`), so commit 15 removes it again before the PR merges. The reverse: in 3
cone cells git removes `other/`; in one (modified) the edit is in no object afterwards. tsgit keeps
it today and, with the fix and 5m, removes it as git does. That arm is candidate 68 (D-4). No cell
has git keep a file the fix removes.

**Lesson 038: every other consumer of the read clear** (`scratchpad/r1479/lw`, `lws`; `lseed.sh`,
`lcellw.sh`, `lwbuild.sh`, `l.test.ts`: sparse off, `other/o2` flagged by hand, clean and modified,
one command; typed calls as in "The folded writer flag-out": `checkout` (`CheckoutSwitchOptions`
`checkout.ts:96`), `reset` hard and mixed (`ResetOptions` `reset.ts:46`), `merge.run` fast-forward
and stopping (`MergeRunInput` `merge.ts:167`), `cherryPick.run` clean and stopping
(`CherryPickRunInput` `cherry-pick.ts:76`), `revert.run`, `rebase.run`, `stash.push`, `apply`, `pop`
(`StashPushInput` `stash.ts:164`, `StashApplyInput` `stash.ts:1123`), and `checkout`/`reset --hard`
to a commit that changes `other/o2`). None of them changes `core.sparseCheckout`, so each reads
under the config it acts under, as git does. 28 cells: on main 26 match and the 2 merge
conflict stops differ on stat data only (commit 8, R-1429); on the spike with this fix all 28 match,
including git's refusals over the modified file (`checkout ffo`: local changes; `reset --hard ffo`:
`WORKING_TREE_DIRTY`, git "not uptodate"). No other writer of `core.sparseCheckout` reads an index
with hand-set bits (`clone --sparse` and `worktree add` build a fresh one). New edges: 0.

**Verdict changes:** none. No call starts or stops throwing. Work-tree files, the on-disk bit and
`retained` change on the 8 confirmed cells (D-6): `fix(sparse-checkout):`, no `!`.

**Cost.** None added: the same raw parse and the same presence probe, under a config already read.

**Spike** (`scratchpad/r1479/spike-src`: the R-1473 spike plus the fix, `ed_w.py`). All 156 cells
match (`w2s`), the raw bits included. Nothing else moves: the 80-cell edge O matrix matches in full
(`o80`; its 3 timing-bound `forgeddef` cells, red on the R-1473 run, match here), the R-1467 matrices
`q1` (the same 12 nested `.git` artefacts as before, no other difference), `q3` (24) and `q4` (8),
and the 64 edge S and V cells (`v`) match as on the R-1473 spike.

### Commit plan

1. `fix(merge): …`, the writer rule (R-1403, R-1405), with its unit and interop rows.
1a. `fix(merge)!: refuse a merge or a pull over unmerged files before any write, as git does`
    (R-1448, edges H and G; data loss; R-1449 the refusal, R-1450 pull's own check before the
    fetch), red first with its unit rows and the 72 rows of its interop file (70 red; R-1451). `!`
    under D-3: six merges that returned now throw. First of the folds, in this change (R-1452).
1b. `fix(mv)!: keep every stage of an unmerged path when mv, sparse-checkout or submodule add rewrite
    the index, as git does` (R-1455, edge M; index corruption), red first with the `rewriteStageZero`
    unit and property rows, the writer unit rows and the writer-sweep interop rows (R-1462),
    plus the 6 edge M base rows of the policy matrix (st, am × `mv`, `set`, `disable`). `!` under D-3:
    `mv` of an unmerged source returned and now throws `MV_SOURCE_CONFLICTED` (R-1459).
1c. `feat(sparse-checkout): report the unmerged paths a sparse-checkout verb leaves despite the
    patterns` (R-1460), red first with its unit rows and the `unmerged` assertion added to the 9
    sparse rows of the writer-sweep file. No `!` (D-6: an
    optional result field).
2. `refactor(status): …`, moving `updateIndexIfAble` to `commands/internal/refresh-index.ts` with no
   change in behaviour (R-1411); the `status-refresh` suite stays green.
3. `fix(checkout): …`, the attributes fix (R-1413), red first with its unit rows and its interop
   file. No `!` (D-6).
4. `fix(rebase): …`, the write-back (R-1409), red first with the rows below and the
   `rebase -r, at a merge` × rdc row of the rebases occupant file. No `!` (D-6).
5. `fix(merge): refresh the index stat data when a merge, a cherry-pick or a revert starts, as git
   does` (R-1435, first gap), red first with its unit rows and the start-refresh interop file
   (its rows that need no conflict stop of `writeConflictingWorkingTree`; listed in the Test
   strategy). No `!` (D-6).
5a. `fix(cherry-pick): refuse a pick or a revert over unmerged files as git does, after the start
    refresh` (R-1441, fold D), red first with its unit rows and its 17 start-refresh rows (13 red).
    No `!` (D-6; D-3 does not apply).
5b. `fix(reset): refresh the index stat data at the end of a mixed reset, as git does` (R-1441,
    fold C), red first with its unit rows, its 6 rows (3 red) and its bench pair in
    `test/bench/reset.bench.ts` (R-1443). No `!` (D-6).
5c. `fix(cherry-pick)!: run a pick or a revert over a leftover marker on a clean index, as git
    does` (R-1448, edge F), red first with its unit rows (the two "another operation already in
    progress" rows rewritten) and its 18 rows in the start-refresh interop file (14 red). `!` under
    D-3: a sequence over a leftover `sequencer/todo` that returned now throws (R-1453).
5d. `fix(repo-state): refuse under an operation in progress only where git refuses, per command`
    (R-1454, folds I, J, K and ledger 32.61): the policy table and `assertNoRefusingMarker`, one
    call in `merge`, `pull`, `rebase`, `add`, `mv`, `sparse-checkout` and `openReplayRun`, red first
    with its unit rows and the policy interop file (candidate 49). Its rows: the 38 cells the
    policy alone turns green, red first, the 150 control cells, and the 21 edge M cells under a marker
    (red first: they refuse today, and commit 1b keeps their stages once they run); the 5 edge N rows
    are commit 5f's. No `!`: no returning call starts
    throwing (D-3); refusal kinds change (D-6).
5e. `fix(cherry-pick)!: leave git's no-commit state: the message, the revert marker and the stopped
    sequence` (R-1454, fold 1), red first with its unit rows, the no-commit interop rows
    (candidate 50; 27 of 40 cells, 25 red) and the 5 F `-n` rows held since commit 5c (5 red). `!`
    under D-3: a no-commit sequence over the `sequencer/` a conflicted no-commit sequence leaves
    (its conflict staged) now throws (R-1458).
5f. `fix(rebase): clear a leftover merge or cherry-pick marker at each rebase pick, as git does`
    (R-1455, edge N), red first with its unit rows, the 5 edge N rows of the policy matrix and its
    rebase rows (14 confirmed cells). No `!` (D-6: no call starts or stops throwing).
5g. `fix(commit): take MERGE_MSG as the draft whenever it exists, as git does` (R-1455, edge L), red
    first with its unit rows and the 4 no-commit rows held since 5e. No `!` (D-3: a refusal removed).
5h. `fix(cherry-pick): write the abbreviated ids git writes in sequencer/todo` (R-1455, closing the
    ledger entry), red first with its unit rows, the 9 no-commit rows held since 5e and its
    `core.abbrev` rows, and the measurement R-1461 asks for. No `!` (D-6).
5i. `fix(sparse-checkout): leave a file whose stat data drifted outside the patterns, as git's
    up-to-date check does` (R-1463, edge O), red first with its unit rows and the new interop file
    (R-1465: 70 matrix rows, 28 red; the 8 lesson-038 guards; the 13 held rows, red). No `!`
    (D-6).
5j. `fix(rebase): keep a leftover AUTO_MERGE across a dropped todo line, as git does` (R-1463,
    edge P), red first with its unit rows and 33 rows in the policy file (6 red; R-1462). No `!`
    (D-6).
5k. `fix(sparse-checkout): keep the assume-unchanged bit and the stat data of an entry a sparse
    verb flags out, as git does` (R-1467, edge Q), red first with its unit rows, 45 rows in the new
    flag-out file (42 red; the `reset --mixed` guard green) and the 4 held `aufresh` rows of the up-to-date file (red). No `!` (D-6).
5l. `fix(sparse-checkout): remove the directory an absent file leaves empty when a sparse verb flags
    it, as git does` (R-1467, edge R (a)), red first with its unit rows, 12 rows in the flag-out file
    (red) and the 4 held `deleted` rows of the up-to-date file (red). No `!` (D-6).
5m. `feat(sparse-checkout): remove the tracked directories outside the cone a cone verb leaves, as
    git does, and report the ones untracked files keep` (R-1467, edge R (b)), red first with its unit
    rows, the `coneDirectoryMatcher` property, 102 rows in the flag-out file (56 red: 42 cleanup cells,
    14 report cells) and the 2 held
    cone `skipabs` rows of the up-to-date file (red). No `!` (D-6: an optional result field).
5n. `fix(sparse-checkout): keep the flags of a file a sparse verb brings back, as git does`
    (R-1473, edge S), red first with its unit rows and 24 rows in the flag-out file (8 red: the held
    `absent` cells; 16 green). Needs 5k (the stat comparison) and 5m (the directory comparison of
    the cone rows). No `!` (D-6).
5o. `fix(sparse-checkout): leave an entry already flagged outside the patterns under
    sparse.expectFilesOutsideOfPatterns, as git does` (R-1473, edge V; candidate 63), red first with
    its unit rows and 32 rows in the flag-out file (18 red, the 4 held `expmod` cells among them; 14
    green). Needs 5k and 5m: 3 cone rows assert 5m's removal of the modified file under answer A, or
    the kept directory under answer B. No `!` (D-6).
6. `fix(merge): label a conflict git-merge-one-file leaves with git's temporary-file names` (R-1435,
   second gap; R-1440), red first with its unit rows (the forced redraw included) and its label
   rows: the octopus rows, the `merge -s resolve` rows and the `rebase -r` octopus row. No `!`
   (D-6).
6a. `fix(merge): leave our side of an add/add conflict git-merge-one-file cannot merge, as git does`
    (R-1441, fold E), red first with its unit rows and its 13 add/add rows (6 red). No `!` (D-6).
7. `refactor(merge): share the per-entry conflict-stop stat rule` (R-1432): `conflictStopStatOf`
   moved out of `withConflictStopStats` with no change in behaviour; `stat-conflict-index.test.ts`
   and the replay suites stay green.
8. `fix(merge): keep the index stat data a merge conflict stop keeps, as git does` (R-1429), red
   first with its unit rows, the stat interop file (R-1433; 13 rows, 8 red, the octopus row
   included), the 4 start-refresh rows that stop on a merge conflict, and the bench pair (R-1434).
   No `!` (D-6).
9. `feat(stash): …`, the side copy (R-1421) and its `movedAside` report (R-1422), red first with
   its unit rows and the interop file, which it creates with the rows the side copy alone turns
   green (61, listed in the Test strategy). Both writes stay `index-first` in this commit:
   `checkoutWriter` and `mergeWriter` read the same order until commit 10. No `!` (D-6).
10. `fix(stash): …`, the skipped-changes checkout reads the work tree first (R-1417), red first
    with its two unit rows and the 33 interop rows that need it. No `!` (D-6).
11. `fix(stash): clear the skip-worktree bit of a staged path an indexed apply restores, as git
    does` (R-1428, second case), red first with its unit rows and the 36 `--index` interop rows
    (12 red). No `!` (D-6).
12. `fix(merge): keep the skip-worktree bit at a replayed conflict stop, as git does` (R-1428,
    first case), red first with its unit rows and the 40 conflict-stop interop rows (21 red), plus
    4 rows with `p` also marked assume-unchanged (red; R-1473's combined spike). No `!` (D-6).
13. `fix(checkout): keep the flags and the stat data of an unchanged entry a writer flags out, as
    git does` (R-1473, edge T; candidate 67), red first with its unit rows and 14 rows in the
    flag-out file (11 red: 10 pinned and the pull row by trace; the merge conflict stop row green
    since commit 8; the two changed-path rows green). Needs 5k (`withSkipWorktree`), 8 (the merge stop row)
    and 12 (the same `materialiseConflict`; its rows stay green, the two rules never meet one
    entry). No `!` (D-6).
14. `fix(ignore): read a skip-worktree .gitignore absent from the work tree from the index, as git
    does` (R-1473, edge U; candidates 64 to 66), red first with its unit rows, the new
    `skip-worktree-gitignore-interop.test.ts` (40 rows: 8 red, 32 green) and the 2 held cone
    `trackedign` rows of the flag-out file (red). Needs 1 (the conflict stop's writer rule), 5m (the
    cone cleanup) and 8 (the stat of the two other conflict-stop rows). No `!` (D-3: no returning
    call starts throwing; D-6).
15. `fix(sparse-checkout): read the index under the sparse config the verb started with, as git does`
    (R-1479, edge W; candidates 68 and 69), red first with its unit rows and 16 rows in the flag-out
    file (8 red, 8 GUARD; "R-1479 rows"). Needs 5k (`flagOutState`, the kept stat data), 5m (the
    cone cleanup of the 3 red cone rows and the 2 cone guards) and 5o (the `alreadyFlagged` arm
    that leaves the entry once it keeps its bit). No `!` (D-3: no call starts or stops throwing;
    D-6).

The start refresh (commit 5) goes before the stat fold, so that the stat fold's rows need no
fixture shaping (D-11 as amended). The stat file's rows used to refresh each copy with real git
right after the copy, because a copy drifts every file's stat and tsgit's merge did not refresh:
that refresh stepped around the start-refresh edge. With commit 5 first, the rows copy the seed
and run the command on the drifted copy, as git and tsgit both then refresh. Commit 5 needs no
other commit: the fix alone matches git on every one of its rows on the base (spike), and its rows
that stop on a merge conflict (merge, over a virtual base, octopus, `--squash`) also need the stat
fold, so commit 8 writes them, red before its source change. The cherry-pick and revert conflict
rows stop through the replay writer, whose stat rule is already git's, so they land in commit 5.
Commit 5 reads nothing commits 1 to 4 change: it does not touch the writer arm, the attribute
lookup or the clean-tree check; pull `--rebase` is already refreshed by commit 4.

Requirements to commits: 1 to 3 and 5 → 1; 6 and 7 → 2, 4; 8 → 3; 9 → 10; 10 → 9; 11 → 12; 12 → 11;
13 → 7, 8; 14 → 5; 15 → 6; 16 → 5b; 17 → 5a; 18 → 6a; 19 → 1a; 20 → 5c; 21 → 5e; 22 → 5d; 23 → 1b, 1c;
24 → 5f; 25 → 5g; 26 → 5h; 27 → 5i; 28 → 5j; 29 → 5k; 30 → 5l, 5m; 31 → 5n; 32 → 13; 33 → 14;
34 → 5o; 35 → 15; 4 binds every commit. No commit
lacks a requirement.

The three R-1441 folds take the labels 5a, 5b and 6a, the R-1448 folds 1a and 5c, the R-1454
folds 5d and 5e, the R-1455 folds 1b, 1c, 5f, 5g and 5h, the R-1463 folds 5i and 5j, and the
R-1467 folds 5k, 5l and 5m, and the R-1473 folds 5n, 5o, 13 and 14, so every earlier reference to
commits 2 to 12 still holds. Thirty-three commits in all; 5n and 5o follow 5m in the flag-out file,
13 follows 12 and 14 follows 13, each red first with its own rows. 5k, 5l and 5m follow 5i in the same file and in that order: the (a) and (b) rows
compare the stat data 5k fixes, the 4 `audel` rows need 5k and 5l, and 5m's rows need 1b (an
unmerged `keep`) and 5i (drifted files). No commit is red in between: each fix lands with
its own rows red first. Until 5c, no commit changes an existing row known to this design (the
existing cherry-pick and revert rows that refuse a stray `MERGE_HEAD` hold a clean index, which
keeps today's path through 5a); 5c rewrites those two rows in the same commit as its source change.

Commit 15 (R-1479) comes last, after 14: thirty-four commits in all. It edits the read that 5o's
arm depends on and adds rows to the flag-out file; no planned commit or row changes. Its rows are
red at commit 14 and green with it alone; the spike runs it on top of all thirty-three.
The planner re-runs `reset.test.ts` and `reset-interop.test.ts` on 5b, the octopus and `rebase -r`
suites on 6a, and `merge*.test.ts`, `pull*.test.ts` and every merge and pull interop file on 1a,
before ordering them; a red there is a blocker, not a reorder.

**Commit 1a, the data loss, needs no other commit of this change** and sits first among the folds,
right after the writer rule, so a reviewer meets it first. Its guard runs before every other step of
`computeMerge` and `planPull`; its rows compare files, index lines, refs, the stash list, the state
files and the refusal class, which no other commit changes on a merge that refuses before it reads
a tree: no conflict is written (commit 1), no attribute is read (3), no rebase starts (4), no index
is refreshed or written, by git or by tsgit (5, 8). Its rows live in their own file with their own
seed (R-1451), so it does not wait for commit 5's file. It could ship alone; R-1452 keeps it in
this change, first of the folds.

**Commit 1b follows 1a and precedes 5d.** It needs no other commit: its base rows (st, am, sts,
stx, and `submodule add`) carry no marker tsgit refuses today, and they compare files, index lines,
refs and state files that no earlier commit changes for `mv`, the sparse verbs or `submodule add`.
It must precede 5d: 5d removes the marker check of `mv` and `sparse-checkout`, and without 1b the 21
cells under a marker would then run and drop stages. With 1b first, 5d's 21 rows turn green in 5d.
1c follows 1b because only 1b leaves an unmerged path in place to report. The planner re-runs the
`mv*`, `sparse-checkout*` and `submodule*` suites, unit and interop, on 1b; a red there is a
blocker, not a reorder.

**Commits 5f, 5g and 5h follow 5e.** 5f's rows need the `rebase` row of 5d (under these markers
tsgit refuses before 5d), so it cannot land before it; it needs no commit after 5d. Between 5d and
5f no row asserts a rebase under a leftover marker. 5g's four held rows and 5h's nine need 5e's
no-commit state; 5g's own rows (a hand-written `MERGE_MSG`, `merge --squash`) need nothing. 5g and
5h share no code. The planner re-runs `rebase*` and `pull*` on 5f, `commit*` on 5g, and the
`cherry-pick*`, `revert*` and `sequencer-state*` suites on 5h, whose unit rows that assert full ids in
`sequencer/todo` are rewritten in 5h.

**Commits 5i and 5j follow 5h.** 5i's matrix, guard and lesson-038 rows hold no unmerged entry
and no marker: the spike's other changes leave them as main does (`rewriteStageZero` is the
identity without an unmerged entry), so they need no earlier commit. Its 13 held rows need 1b (st,
sts and am keep their stages), 1c (the st and sts rows assert `unmerged`) and 5d (the 9 marker
states run). 5j's all-drop rows over mgr, cpr, rvr and seqr need 5d's `rebase` row; sqr and aml
run on main. 5f's clearing does not reach them (no pick), and 5j's drop-then-pick and skip rows
compare the markers 5f clears, so 5j follows 5f. 5i and 5j share no code. The planner re-runs the
`sparse-checkout*`, `mv*`, `checkout*` and `reset*` suites on 5i and `rebase*` and `pull*` on 5j; a
red there is a blocker, not a reorder.

**Commit 5c follows 5a**: it replaces 5a's conditional except list and `unmerged` gate in
`openReplayRun`, and its rows sit beside 5a's in the start-refresh file, on the same states
(R-1451). It needs no other commit: its committing cells reach no conflict and no drifted
stat beyond what commit 5 already refreshes, and the seqn and seqr cells compare state files and
refs. It follows 5b only to keep the label order; 5b and 5c share no code. Its four `-n` cells are
rows of commit 5e, which writes git's no-commit `MERGE_MSG` (R-1454): a row is never narrowed around a divergence
(D-11).

**Commit 5d follows 5c and 1a.** It replaces 5c's except list in `openReplayRun` with the
`replay` row and sits after 1a's unmerged guard in `computeMerge` and `planPull`, whose rows (the
unmerged states) it must leave green: they are inside its matrix and match on the spike. It
needs no other commit: its cells refuse before any tree is read or reach a merge, a rebase, a
move or a sparse write that commits 1 to 5c already make git's on these states (the spike holds
them all). Its pull rows use 1a's seed (the bare peer behind `backendTransport`). The planner
re-runs `merge*`, `pull*`, `rebase*`, `mv*` and `sparse-checkout*` suites, unit and interop, on 5d.
A red row that encodes the old refusal under a marker is rewritten in 5d, as the unit rows say.
Any other red is a blocker, not a reorder.

**Commit 5e follows 5d.** It writes `REVERT_HEAD` after a no-commit revert; before 5d, `merge`,
`pull`, `rebase`, `mv` and `sparse-checkout` refuse that marker, so 5e first would make calls that
return today throw, with no row or ruling for them. After 5d no row refuses `REVERT_HEAD`. It needs
no other commit: its states are the none seed and the four F states, its runs reach the replay
writer, whose stat rule is git's, and the start refresh (commit 5) is already in. Its 13 cells that
need new edge L or the todo ledger entry are held, not narrowed (D-11).

Commit 5a follows commit 5 because its rows compare the stat data a refusal leaves: git refreshes
before it refuses, and that refresh is commit 5's `refreshIndexIfChanged` in `openReplayRun`. Before
commit 5 the fix alone gets the refusal kind and the sequencer right and leaves the rows red on
`keep`. Its rows live in the file commit 5 creates (R-1439). It needs no other commit: its states
stop through the replay writer and a merge stop the rows prepare with real git.

Commit 5b needs no commit of this change: `reset` shares no code with the other folds. It follows 5a
so the refresh fixes sit together and, as R-1446 places them, its rows join the
start-refresh file commit 5 creates, with its seed and its stat helper.

Commit 6a follows commit 6. Its guards with the empty blob in the store compare markers whose labels
are R-1440's, so they are green only once commit 6 has landed; it edits the same `mergeOneFile`,
so the diff stays small. Its red rows (no empty blob) do not need commit 6, nor commits 7 and 8: they
compare files, index lines and state files, not stat data.

The octopus labels (commit 6) go before the stat fold for the same reason: the octopus stat row
compares every file, so it needs the labels, the start refresh and the stat fold; with commits 5
and 6 first it lands red in commit 8 and turns green there. Commit 6's own rows stop on an
octopus conflict but compare files, index lines and state files, not stat data, so they need
neither commit 5 nor 8. It follows commit 5 only to keep the merge-family commits together.

The commits 9 to 12 rows were not re-run on a spike that holds commit 5. Their merge path
reaches the snapshot only after `merge --autostash` has pushed the autostash, which refreshes and
writes the index (`refreshAndWriteIndex`, unchanged), so the snapshot finds nothing left to refresh
and writes nothing. The planner re-runs those rows on commit 5 before ordering them; a red there
is a blocker, not a reorder.

The stat fold (commits 7 and 8) goes before the side copy. Six of the autostash rows commits 9
and 10 add are `commit`, `merge --abort` and `merge --continue` after a conflicted
`merge --autostash` × eol drops and staged filter. Each needs both its own commit's fix and the
stat fold: at the base the autostash apply refuses on `p`'s zeroed stat before any side copy or
attribute order matters. With the stat fold first, they turn green in the commit Part 6 already
assigns them (the 3 eol-drops rows in commit 9, the 3 staged-filter rows in commit 10), and
commits 9 and 10 keep their red counts. The stat fold needs no other commit for its stat cells: alone on the base it matches git on
them (spike); its rows run on a drifted copy, which commit 5 refreshes, and the octopus row needs
commit 6's labels. It goes after commit 4, so the rows of commits 1 to 4 are unchanged: none of
them reads the stat data of a merge conflict stop. The two
conflict-stop rows (`commit`, `merge --continue`, R-1428 seed) need the stat fold and the
conflict-stop bit both. They are written into commit 12, red before its source change.

The side copy goes before the work-tree-first order because the other order cannot land green.
Every R-1417 row compares every file, and every reaching row lacks git's side copy, so no R-1417
row is green before the side copy exists. The side copy needs no commit of this change but the
stat fold (for the 6 rows above): its bytes are the base `index-first` write, which is what git's
side copy holds in all 46 reaching matrix cells. So commit 9's rows are exactly the cells whose
`p` is already right at the base, and commit 10 then turns the 33 cells whose `p` needs the work
tree first. Two commits, not one: each runs red before its own green, and their types
differ.

Commits 11 and 12 come after 9 and 10 and in that order. Their rows reach no side copy (git makes none
on a conflict or with `--index`) and no attribute rule, so they need neither commit 9 nor 10; they
go after them because they edit the same `settleIndex` and `SettleInputs`, so each diff stays
small. The `--index` fix goes first because the spike shows the other order is red: the
conflict-stop fix alone turns the `--index` work-tree-conflict row red (`S p` where git has
`H p`), since the merge still sees the staged `p` flagged; the `--index` fix alone turns its own
12 rows green and changes no other row. Commit 12 then turns its 21 rows green and leaves every
`--index` row green. Of the 21, the 2 rows `commit` and `merge --continue` after a conflicted
`merge --autostash` also need the stat fold of commit 8, which precedes them.

Neither commit has a row dependency on commits 1 to 6. Their rows reach no conflict (commit 1).
The bytes of `p` and of the side copy are the writes of `checkOutSkippedChanges`, so the carried
lookup of commit 3 decides none of them. The `rebase --autostash` rows start from a staged change
the autostash takes, with no drifted stat (commits 4 and 5). So they go last and land green alone.

The attributes fix comes before the rebase fix, not after it. The rebase fix's filter rows smudge
every path and compare the whole state (R-1413, D-11), so they need both fixes; placed third, the
attributes fix lets commit 4 land green. The attributes rows do not need the rebase fix: their
`prepare` refreshes the index in both copies, so no stat drift reaches a `reset` step.

### Return shape and refusals (brief item 4)

| Surface | Change |
|---|---|
| Error codes | one new: `MV_SOURCE_CONFLICTED { source, destination }` (R-1459). `DIRECTORY_NOT_EMPTY` stops being thrown from the writer path |
| Refusals | the untracked refusal is the existing pre-flight's, unchanged; the new and moved refusals are the folds' rows below |
| `ApplyMergeResult`, `MergeEnding`, `WorktreeRefusal` | unchanged |
| Exported signatures | unchanged. `findWouldOverwrite` and `applyMergeToWorktree` are not in `reports/api.json` |
| The rebase fix | no new refusal, no error code, no type change. `cleanWorkTreePreflight` and `WorkTreePreflight` are internal and keep their shape; `unstagedDirty` is private |
| The attributes fix | no new refusal, no error code, no type change. `checkoutDirection` is private; `materializeTree` and `MaterializeTreeOpts` keep their shape |
| The skipped-changes fix | no new refusal, no error code, no type change. `createWriter` is private; `checkOutSkippedChanges` keeps its signature; `AttributeDirection` gains no kind |
| The side copy | no new refusal, no error code. `checkOutSkippedChanges` (internal, not in `reports/api.json`) returns `CheckedOutSkipped` in place of the entry array; its one caller is `settleCleanIndex`. The optional `movedAside` joins the `applied` arm of `StashApplyResult` and `StashPopResult`, with the exported `StashMovedAside` (R-1422; `reports/api.json` changes) |
| The conflict-stop bit | no new refusal, no error code, no type change. `keepingSkipWorktree` is private; `ApplyMergeResult` keeps its shape; only the `skipWorktree` flag of stage-0 `indexEntries` changes |
| The `--index` bit | no new refusal, no error code, no type change; the same refusal now writes git's index first. `withoutSkipOnStaged`, `SettleInputs` and `keepingUnchanged` are private |
| The conflict-stop stat data | no new refusal, no error code, no exported type change. `writeConflictingWorkingTree` (internal) returns the set of paths it wrote in place of `void`; its two callers are `writeConflictWorkTree` and `writeOctopusConflict`. `withConflictStopStatData` and `conflictStopStatOf` are internal; `withConflictStopStats` keeps its signature. The autostash apply that refused `STASH_APPLY_WOULD_OVERWRITE` after a conflicted `merge --autostash` now applies |
| The start refresh | no new refusal, no error code, no exported type change. `refreshIndexIfChanged`, `commitIfRefreshed`, `IndexBasis` (`attemptNonConflictTree`'s new optional parameter) are internal; `IndexedEntry` (private) gains an optional `refreshed`. Index stat data only |
| The octopus labels | no new refusal, no error code, no type change. `randomSuffix` is exported inside the application layer, not from the package; `mergeOneFile` (private) drops its `remoteName` parameter; `drawDistinct` and `unpackedFileLabels` are private. Work-tree bytes only, for the octopus, `merge -s resolve` and a `rebase -r` octopus step |
| The unmerged-files refusal | no new error code, no new data shape. A cherry-pick or a revert over unmerged entries under `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` throws `WORKING_TREE_DIRTY { localChanges, untracked: [] }` (today's no-marker refusal) in place of `OPERATION_IN_PROGRESS`, after the start refresh and, for a sequence, the sequencer written. No returning call starts throwing, none stops |
| The mixed-reset refresh | no new refusal, no error code, no type change; `ResetResult` unchanged. Index stat data only |
| The octopus add/add | no new refusal, no error code, no type change; the `conflict` arm unchanged. Work-tree bytes only: our side, no markers, when the store lacks the empty blob (git's defect, D-4) |
| The merge refusal over unmerged files | no new error code, no new data shape (R-1449). `merge.run` and `pull` over unmerged entries throw `WORKING_TREE_DIRTY { localChanges: <the unmerged paths>, untracked: [] }` before any write, in place of `OPERATION_IN_PROGRESS`, `NON_FAST_FORWARD`, `MERGE_STRATEGY_FAILED` or a late `WORKING_TREE_DIRTY`. **Breaking (D-3):** a fast-forward, an up-to-date merge and an autostashed merge over unmerged entries returned and now throw; first commit of the folds (R-1452) |
| The leftover-marker pick | no new error code, no type change. `cherryPick.run` and `revert.run` over a clean index under `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` return their usual result in place of `OPERATION_IN_PROGRESS`. **Breaking (D-3, R-1453):** a sequence over a leftover `sequencer/todo` with no marker returned and now throws `OPERATION_IN_PROGRESS` |
| The marker policy | no new error code, no new data shape, no exported type change. `assertNoRefusingMarker` and `MarkerGuardedCommand` are internal (not in `reports/api.json`); `assertNoPendingOperation` keeps its signature. `merge.run`, `pull`, `rebase.run`, `mv` and the `sparseCheckout` verbs return under the markers git ignores, in place of `OPERATION_IN_PROGRESS`; `rebase.run` over unmerged entries under a marker throws `WORKING_TREE_DIRTY` in place of `OPERATION_IN_PROGRESS`; `pull` refuses `CHERRY_PICK_HEAD` (merging) and a rebase or an `am` (rebasing) after the fetch. No returning call starts throwing |
| The stage-preserving writes | **new error code** `MV_SOURCE_CONFLICTED { source, destination }`; `MvSkipReason` gains `'conflicted'` (`reports/api.json` changes). `rewriteStageZero` and `StageZeroEntry` are internal (domain, not exported from the package). `mv` of an unmerged source, or a directory holding one, returned and now throws: **breaking (D-3, R-1459)**; the errors page lists the new code (documentation phase). `mv` of a clean path, the sparse verbs and `submodule add` keep their verdicts; index stages only |
| The sparse report | `SparseCheckoutAppliedResult` gains an optional `unmerged: ReadonlyArray<FilePath>`, present only when non-empty (R-1460; `reports/api.json` changes; D-6, `feat`) |
| The sparse up-to-date judgement | no new refusal, no error code, no type change. `createUptodateJudge` is internal; `partition` (private) gains an `indexMtime` parameter. A kept stat-drifted path joins `retained`. Work-tree files and the skip-worktree bit only |
| The flag-out bits | no new refusal, no error code, no exported type change. `withSkipWorktree` is a domain helper (not exported from the package). Index bits and stat data only |
| The directory cleanup | no new refusal, no error code. `SparseCheckoutAppliedResult` gains an optional `untrackedDirectories: ReadonlyArray<FilePath>`, present only when non-empty (candidate 59; `reports/api.json` changes; D-6, `feat`). `ApplySparseCheckoutOpts.inConeDirectory` and `coneDirectoryMatcher` are internal (`coneDirectoryMatcher` stays out of the package's exports, as `coneMatcher` is). Work-tree directories and their ignored content only (D-4, candidate 60) |
| The entering bits | no new refusal, no error code, no type change. Index bits only |
| The writer flag-out | no new refusal, no error code, no exported type change. `flaggedOutEntry` and `SkipWorktreeTarget` are domain exports (not exported from the package); `flagOutAgainst` is internal; `buildUnmergedIndex` and `withRetiredSkipped` (internal) gain a `currentIndex` parameter |
| The skip-worktree `.gitignore` | no new refusal, no error code. `checkout`, a fast-forward `merge` and a conflicting `merge` return where they threw `CHECKOUT_OVERWRITE_DIRTY` or `WORKING_TREE_DIRTY` over a file the index copy ignores. `buildIgnoreEvaluator`, `createIgnoreSession` and `buildRepoIgnorePredicate` (internal) gain an optional `index` |
| The expected files outside the patterns | no new refusal, no error code, no type change. `retained` no longer names an entry that already carries the bit |
| The kept `AUTO_MERGE` | no new refusal, no error code, no type change. State file only |
| The rebase marker clearing | no new refusal, no error code, no type change. State files only, and the parents of the commit concluding a stop under a leftover `MERGE_HEAD` (one, as git's) |
| The commit draft | no new error code, no type change. `commit({ message: '' })` over a `MERGE_MSG` with no marker returns where it threw `EMPTY_COMMIT_MESSAGE` (not breaking, D-3) |
| The abbreviated todo ids | no new refusal, no error code, no type change. `writeSequencerTodo` (internal) stays asynchronous with the same signature. State file bytes only |
| The no-commit state | no new error code, no exported type change. `ReplayCommand.writeNoCommitMarkers` (internal) gains an `opts: SequencerOpts` parameter; `runNoCommitReplay` (internal) gains a `NoCommitResume` parameter. `NoCommitResult`, `CherryPickResult` and `RevertResult` are unchanged. State files only, plus the followers that threw `NO_OPERATION_IN_PROGRESS` or `EMPTY_COMMIT_MESSAGE` after a no-commit revert or a stopped no-commit sequence now return. **Breaking (D-3):** a no-commit sequence over the `sequencer/` a conflicted no-commit sequence leaves (its conflict staged) returned and now throws `OPERATION_IN_PROGRESS` |

A call that threw now returns `conflict`. Under D-6 this is a verdict change: `fix(merge):`, no
`!` (R-1405). The rebase fix changes work-tree bytes and index stat data only: `fix(rebase):`, no
`!` (D-6). The attributes fix changes work-tree bytes only: `fix(checkout):`, no `!` (D-6).
The skipped-changes fix changes work-tree bytes only: `fix(stash):`, no `!` (D-6). The side copy
adds a file and an optional result field: `feat(stash):`, no `!` (D-6, R-1422). The two bit folds
change an index flag only, and the `--index` refusal throws as before: `fix(stash):` and
`fix(merge):`, no `!` (D-6; D-3 does not apply). The stat fold changes index stat data, and turns
a refusal of the autostash apply into git's apply: a verdict change, `fix(merge):`, no `!` (D-6;
D-3 binds a refusal added, not one removed). The start refresh changes index stat data only and
the octopus labels change work-tree bytes only: `fix(merge):` each, no `!` (D-6). The
unmerged-files refusal changes a refusal's kind, with no call starting or stopping to throw:
`fix(cherry-pick):`, no `!` (D-6; D-3 does not apply). The mixed-reset refresh changes index stat
data only: `fix(reset):`, no `!`. The octopus add/add changes work-tree bytes only: `fix(merge):`,
no `!`. The marker policy turns refusals into runs and changes refusal kinds, with no call starting to
throw: `fix(repo-state):`, no `!` (D-3, D-6). The stage-preserving writes keep stages and refuse
`mv` of an unmerged source: `fix(mv)!:`. The sparse report adds an optional field: `feat(sparse-checkout):`
(D-6). The rebase marker clearing, the commit draft and the todo ids change state files, a
commit's parents or a refusal into a run: `fix(rebase):`, `fix(commit):`, `fix(cherry-pick):`, no
`!` (D-6). The sparse up-to-date judgement and the kept `AUTO_MERGE` change files, a flag, `retained`
and a state file: `fix(sparse-checkout):` and `fix(rebase):`, no `!` (D-6). Four commits are breaking, each because a returning call starts throwing (D-3): the
merge refusal over unmerged files, `fix(merge)!:` (R-1452); the stage-preserving writes,
`fix(mv)!:` (R-1459); the leftover-marker pick, `fix(cherry-pick)!:` (R-1453); the no-commit
state, `fix(cherry-pick)!:` (R-1458). The calls they turn from throwing to returning are not breaking on their own
(D-3).

## Decision candidates

Settled:

| # | Choice | Ruling |
|---|---|---|
| 1 | Where the ignored-only directory is cleared | **R-1403:** option A, the writer rule. Refused: a pre-write step in both merge writers; the pre-flight reporting the directories to clear |
| 2 | One fix for every consumer, and how wide the pin is | **R-1404, against the first draft's recommendation:** one change in the shared writer; the full occupant matrix against git for all 11 consumers the harness lists (D-10). Refused: one seam per writer; the four named commands only; the four plus one row per other consumer |
| 3 | Is the commit breaking | **R-1405:** `fix(merge):`, no `!` (D-6) |
| 4 | Which reproduced shapes the change pins | **R-1406:** every shape on the writer line (rr, sc, rdl, and rda, which the full matrix found), with a control row per streamed shape (D-5) |
| 5 | `removeHiddenDirectories` under the writer rule | **R-1407:** it stays; removed only if a surviving mutant proves it redundant and every R-1366/R-1368 row stays green |
| 6 | How the 505 interop rows are laid out | **R-1408:** three files by consumer family (merge, over a virtual base and pull; the replays with the skip-worktree rows; the rebases), so they run in parallel. Refused: one file; folding the rows into `merge-file-directory-rename-interop.test.ts` |
| 7 | The `rebase -r, at a merge` × rdc mismatch | **R-1409, against the previous draft's recommendation:** fold the fix into this change; the row compares every file (D-11). Refused: a narrowed comparison plus a ledger entry; dropping the row |
| 8 | Perf gate for the clean-tree write-back | **R-1410:** no bench row. Refused: a bench pair against a same-process floor twin; a gate against main |
| 9 | Where git's "write the index if able" rule lives | **R-1411:** one helper in `commands/internal/refresh-index.ts`, shared by `status` and the clean-tree check, moved first in a behaviour-preserving `refactor(status):` commit. Refused: a second copy in `clean-work-tree.ts`; rebuilding the clean-tree check on the status scan |
| 10 | Where `rebase -i` and pull `--rebase=merges` live | **R-1412:** local consumers of the clean-tree refresh interop file; the harness lists stay as they are. Refused: adding them to the harness lists (+86 occupant rows); leaving them without a pin |
| 11 | The smudged-attributes edge of a rebase pick | **R-1413, against the previous draft and the session's recommendation:** fold it into this change; the clean-tree fix's filter rows smudge every path (D-11). Refused: a ledger entry in `docs/known-divergences.md`; sizing it before deciding |
| 12 | How far the attributes fix reaches | **R-1414:** the shared seam; every two-way write reads a carried `.gitattributes` from the index, with a pin per consumer (D-2, D-5). Refused: the rebase picks only, behind a flag; dropping the fold |
| 13 | Where the attributes fix's interop rows live | **R-1415:** one new file, `test/integration/carried-attributes-interop.test.ts`, the 11 harness consumers plus `checkout`, `rebase -i` and pull `--rebase=merges` as local consumers. Refused: a split by consumer family; the eol and filter interop files |
| 14 | Perf gate for the attributes fix | **R-1416:** no bench row; the PR states the measurement (0.76 ms per 100,000 carried entries). Refused: a binary search of the carried entries; a bench pair |
| 15 | The skipped-changes checkout's attribute order | **R-1417:** fold it; the work tree first, the index as fallback, as git does. Refused: a ledger entry in `docs/known-divergences.md`; stopping to regroup before planning |
| 16 | Where the skipped-changes interop rows live | **R-1418:** a new file, `test/integration/check-out-skipped-changes-interop.test.ts`, with its own seed. Refused: the carried-attributes file; the replays file |
| 17 | Which autostash consumers the rows pin | **R-1419, against this draft's recommendation:** every one of the five commands named: `merge --autostash`, `rebase --autostash`, pull `--autostash`, and the autostash a conflicted merge's `commit` or `merge --abort` applies (D-5). Refused: the two probed commands only; none |
| 18 | The other callers that apply an autostash | **R-1420:** each gets its own row pair too: `merge --continue`, the rebase endings, the up-to-date rebase and a merge refused after it stashed (D-5: a command that reaches the seam through a shared helper is still a consumer). Refused: no row because a planned row already reaches the same call |
| 19 | git's `p.stash.<random>` side copy, which every skipped-changes row meets | **R-1421, against the session's recommendation:** fold it; the rows compare every file with only the random characters normalised (D-11). Refused: excluding the side copy from the rows and extending the ledger entry; dropping the skipped-changes fold |
| 20 | How tsgit reports a side copy | **R-1422:** an optional `movedAside` list of path and new name on the `applied` arm of `stash apply` and `stash pop`, present only when non-empty; the commands that apply an autostash report nothing, as git does; the commit is `feat(stash):` without `!`; `reports/api.json` changes. Refused: a logger warning; silent files |
| 21 | How the side copy's bytes are produced | **R-1423:** git's order: the entry written under the index's attributes, moved aside to a reserved name, then written again by the checkout. Refused: writing the converted bytes straight to the reserved name; copying the final file |
| 22 | How the step knows git's merge wrote the path | **R-1424:** the side-copy step runs only when sparse checkout is off. Refused: carrying the written paths from the merge; always making a side copy |
| 23 | Where the random characters come from | **R-1425:** the existing temporary-name helper, stubbed in tests. Refused: a new randomness port on the context; a counter-based name |
| 24 | The present-file case of the ledger entry | **R-1426:** folded by the same step; the ledger entry for it is closed by this change (D-11). Refused: keeping the present-file case in the ledger |
| 25 | Where the side-copy rows live | **R-1427:** the skipped-changes interop file; the row for a hand-set bit inside the sparse patterns in the carried-attributes file. Refused: every row in the skipped-changes file; the present-file rows in the up-to-date interop file |
| 26 | The skip-worktree bit after a conflicted apply and after `stash apply --index` | **R-1428, against the session's recommendation:** fold both; the `--index` fold closes the ledger entry 32.85. Refused: recording the first in the ledger and leaving the second there; folding the first only |
| 27 | The merge conflict-stop stat edge the conflict-stop probes exposed | **R-1429:** fold it into this change with its rows; a merge that stops on a conflict keeps the index stat data git keeps. Refused: record it in `docs/known-divergences.md` and drop the eight rows; stop and regroup |
| 28 | Where the conflict-stop bit rule lives | **R-1430:** a private, pure `keepingSkipWorktree` in `apply-merge-to-worktree.ts`, applied when sparse checkout is off. Refused: sharing merge's flag helper from the primitives layer; setting the bit inside the stat helper |
| 29 | Where the two bit folds' rows live | **R-1431:** the skipped-changes interop file, with its seed and its side-copy comparison. Refused: the replay rows in the replays file; a new file for the replay rows |
| 30 | The seam of the stat fold | **R-1432:** the per-entry rule `conflictStopStatOf` is shared by both conflict writers, moved in a behaviour-preserving `refactor(merge):` commit first; merge's writer returns the set of paths it wrote and keeps the flags it built. Refused: reusing the replay helper whole and restoring the flags by position; an asynchronous index builder |
| 31 | Where the stat fold's interop rows live | **R-1433:** their own file, `test/integration/merge-conflict-stop-stat-interop.test.ts`; the eight autostash rows stay in the skipped-changes file. Refused: the merge-family occupant file; the skipped-changes file |
| 32 | Perf treatment of the stat fold | **R-1434:** a bench pair: a stop that writes many files, a floor twin of today's stop plus a bare `lstat` per written path, and a defect twin (D-7). Refused: no bench row with a stated measurement; taking the stat from the shared writer |
| 33 | The start refresh's write rule | **R-1436:** a sibling helper beside the one `status` uses, `refreshIndexIfChanged` in `refresh-index.ts`, that writes only when an entry was refreshed, never for a racy entry alone. Refused: reusing `updateIndexIfAble`, which also writes for a racy index; giving it a policy flag |
| 34 | Where a true merge writes the refresh | **R-1437:** the local-change snapshot keeps the refreshed entries it already finds and writes them under the lock it holds, with no added `lstat`. Refused: a separate refresh pass at the start; a refresh in memory at each read site |
| 35 | Perf treatment of the start refresh | **R-1438:** two bench pairs, a fast-forward merge and a clean cherry-pick, each beside a floor twin (today's command plus a bare `lstat` per entry) and a defect twin (a second pass) (D-7). Refused: one pair at component level; no bench row |
| 36 | Where the start-refresh rows live | **R-1439:** their own file, `test/integration/start-refresh-interop.test.ts`; the stat comparison helper becomes a shared fixture. Refused: the conflict-stop stat file; rows spread over the merge and cherry-pick files |
| 37 | The octopus labels' random source | **R-1440, against the previous draft's recommendation:** option B, the temporary-name source, redrawn until the three labels of a file differ, with no file written. Refused: three plain draws; real temporary files, then removed |
| 38 | Where the mixed reset refreshes | **R-1442:** in memory inside `rebuildIndexFromCommit`, before the write `reset` already makes, as git does. Refused: a refresh after the reset through the start-refresh helper; through the helper of `status` |
| 39 | Perf treatment of the mixed-reset refresh | **R-1443:** a bench pair in a new bench file for `reset` (D-7). Refused: no bench row with the counts stated; a third command in the start-refresh pairs |
| 40 | The refusal a cherry-pick or a revert over unmerged files throws | **R-1444:** today's `WORKING_TREE_DIRTY`, whatever marker stands. Refused: `MERGE_HAS_CONFLICTS`; a new error code |
| 41 | How the add/add arm tests the store for the empty blob | **R-1445:** ask the object store (`hasObject`); our side with no markers when it is absent. Refused: read the blob and catch the missing-object error; look in the merged trees only |
| 42 | Where the R-1441 folds' rows live | **R-1446:** the pick refusal and mixed-reset rows in the start-refresh interop file; the add/add and resolve-strategy rows in the octopus interop file; the recreated-merge rows in the rebase-merges interop file. Refused: the reset rows in the reset interop file; one new file for all |
| 43 | Whether `reset` reports git's "Unstaged changes after reset" list | **R-1447:** no field; a caller reads it from `status`, and the interop row rebuilds git's list that way (R-249). Refused: an optional field on the reset result; returning the refreshed entries |
| 44 | What a merge and a pull throw over unmerged entries | **R-1449:** the existing `WORKING_TREE_DIRTY` refusal naming the unmerged paths, before any marker check and before any write or fetch. Refused: a refusal listing the staged paths too; `MERGE_HAS_CONFLICTS` |
| 45 | Whether `pull` gets its own unmerged guard before it fetches | **R-1450:** yes, in the same commit as the merge guard (D-5). Refused: report it as a new edge and hold the pull rows; guard the merge only and narrow the pull rows |
| 46 | Where the R-1448 rows live | **R-1451:** the merge guard's rows in a new interop file, so its commit lands alone; the leftover-marker pick's rows in the start-refresh file. Refused: every row in the start-refresh file; every row in the new file |
| — | How the merge guard ships | **R-1452:** inside this change, as the first commit of the folds, `fix(merge)!:`. Refused: ship it first as its own pull request |
| — | A sequence over a leftover `sequencer/todo` with no marker | **R-1453:** throws `OPERATION_IN_PROGRESS`, as git refuses; the commit is breaking (D-3). Refused: fold the run over a leftover marker without that refusal and record the mismatch |
| — | The no-commit message and the marker policy | **R-1454, against the session's recommendation:** fold all four: a no-commit pick or revert writes git's `MERGE_MSG` (closing its ledger entry), and `merge`, `pull`, `rebase` and `mv` refuse under an operation marker only where git refuses. Refused: fold the first and file the rest as one backlog row; fold the first and record the rest; record all four |
| 47 | Edge M under the marker policy | **R-1455:** fold edge M; `mv` and every `sparse-checkout` verb keep every stage of an unmerged path, so their rows ship as `[]`. Refused: fold the first two only; fold the first and narrow the marker policy; stop and regroup |
| 48 | Edge N under the marker policy | **R-1455:** fold edge N; a rebase clears the leftover marker git's picks clear, and the `rebase` row ships as `[AM, REBASE]` |
| — | Edge L and the `sequencer/todo` ids | **R-1455:** both folded: `commit` takes `MERGE_MSG` when no marker stands; `sequencer/todo` holds the abbreviated ids git writes, closing its ledger entry |
| 49 | Where the marker policy rows live | **R-1456:** their own interop file. Refused: split across the existing files per command; the merge guard's file |
| 50 | Where the no-commit rows live | **R-1457:** the cherry-pick and revert interop files. Refused: the start-refresh file; a new file |
| — | A no-commit sequence started over the `sequencer/` a stopped no-commit sequence leaves | **R-1458:** throws `OPERATION_IN_PROGRESS`, as git refuses; the commit is breaking (D-3). Refused: keep returning and record the mismatch |

| 51 | How the sparse verbs report the unmerged paths they leave | **R-1460:** an optional `unmerged` list on the applied result, present only when non-empty; `feat(sparse-checkout):`, no `!`. Refused: add them to `retained`; a logger warning |
| 52 | `mv` of an unmerged source | **R-1459:** a new `MV_SOURCE_CONFLICTED { source, destination }` and the skip reason `'conflicted'`; `fix(mv)!:` (D-3); `reports/api.json` changes; the errors page lists the code (documentation phase). Refused: reuse `MV_BAD_SOURCE`; move the three stages to the new name |
| 53 | Perf treatment of the abbreviated todo ids | **R-1461:** no bench row; the change states one measurement; a bench pair only if it shows a scan of the object store per line. Refused: a bench pair from the start; a cache of the object-source scan |
| 54 | Where the R-1455 rows live | **R-1462:** the index-writer rows in their own interop file, the rebase marker rows in the policy file, the commit-message and todo rows in the cherry-pick and revert files. Refused: every row in the policy file; each command's own file |
| — | Edges O and P | **R-1463:** both folded: a sparse verb leaves a file whose stat data drifted, as git does; a rebase that picks nothing keeps a leftover `AUTO_MERGE`. Refused: record both in the ledger and hold back their rows; stop and regroup |
| 55 | Where the edge O rows live | **R-1465:** their own interop file, `sparse-checkout-uptodate-interop.test.ts`. Refused: the file of the index writers over an unmerged path; the existing sparse-checkout file interop suite |
| 56 | The 8 cells where git removes a file whose bytes changed under clean stat data | **R-1464:** copy git: a sparse verb judges by stat data alone, reading content only for a racy entry; git 2.56.1 removes a modified file whose stat data were made to match the index, and the 8 forged rows sit in the interop file and assert the removal (D-4). Refused: keep reading stat-clean files and keep a changed one |
| 57 | Where the up-to-date judge of the sparse partition lives | **R-1466:** the judge the other writers already use, exported from its module (`createUptodateJudge`, `verify-uptodate.ts`). Refused: a private copy in the sparse module; a policy flag on the mover judge |
| — | Edges Q and R | **R-1467:** both folded: a sparse verb keeps the assume-unchanged bit of a file it flags out, and removes a directory it leaves empty where git removes it. Refused: record both in the ledger and hold back their rows; stop and regroup |
| 58 | Where the edge Q and R rows live | **R-1470:** their own file, `sparse-checkout-flag-out-interop.test.ts`; the 10 held rows stay in the up-to-date file. Refused: the up-to-date interop file; two new files |
| 59 | How a sparse verb reports a directory outside the cone it keeps for untracked files | **R-1469:** an optional `untrackedDirectories` list on the applied result, present only when non-empty; `feat(sparse-checkout):` without `!`. Refused: a logger warning; no report |
| 60 | git's cone cleanup deletes ignored files, ignored directories and ignored nested repositories inside a tracked directory outside the cone | **R-1468:** copy git, all three arms; the 30 cells are rows in the flag-out file and assert the removal (D-4). Refused: keep a directory that holds a nested repository; remove empty directories only and keep ignored content |
| 61 | What the flagged-out entry keeps | **R-1471:** everything but the bit: its other flags and its stat data (D-12). Refused: keep the flags and zero the stat data |
| 62 | Where the cone directory predicate lives | **R-1472:** a domain function over the cone patterns (`coneDirectoryMatcher`), passed to the apply engine. Refused: the file matcher asked about a made-up child path; the whole sparse specification passed into the engine |
| — | Edges S, T, U and V | **R-1473, against the session's recommendation for U and V:** all four folded: a file a sparse verb brings back keeps its flags, every writer that flags an unchanged entry out keeps it whole, a skip-worktree `.gitignore` is read from the index, and a sparse verb leaves an already flagged entry under `sparse.expectFilesOutsideOfPatterns`. Refused: fold the first two and record the others; record all four; stop and regroup |
| 63 | Edge V's data-destroying arm: a present, modified skip-worktree file under `sparse.expectFilesOutsideOfPatterns` | **R-1474:** copy git; the entry already flagged is left alone and the cone cleanup removes its directory, the file included (D-4, as R-1364 ruled the merge arm). Refused: keeping a directory that holds a flagged file which is not up to date |
| 64 | Edge U's reclassified files | **R-1475:** one source of ignore rules for every command; a skip-worktree `.gitignore` absent from the work tree is read from the index by the reporting commands and by the judges that overwrite or remove alike. Refused: the index copy for the reporting commands only |
| 65 | Where the edge U command rows live | **R-1476:** a new `skip-worktree-gitignore-interop.test.ts`; the two cone rows in the flagged-out file. Refused: every row in the flagged-out file; each command's own file |
| 66 | How the ignore reader gets the index | **R-1477:** an optional index from a caller that holds one, read lazily otherwise. Refused: always lazy; required from every caller |
| 67 | Where the edge T rule lives | **R-1478:** one domain function and one helper shared by the three writers. Refused: a private copy per writer; an optional held entry on the entry builder |
| — | Edge W | **R-1479:** folded: with sparse checkout off, a sparse-checkout verb that meets a present file whose skip-worktree bit was set by hand keeps the file, as git does, instead of removing it. Pinned since: git keeps the bit on disk too; the `H` git's `ls-files -v` prints is its own read clear once sparse is on, so the fix keeps the entry whole ("The folded hand-flagged file under `set`"). Refused: record the cell in the ledger and start implementing; stop and regroup |

Open (68 first: data git destroys and the fold copies):

| # | Choice | Options | Recommendation |
|---|---|---|---|
| **68** | **Edge W's data-destroying arm:** from sparse off, cone `set dir` over a present, MODIFIED file whose bit was set by hand, alone in a tracked directory outside the cone. git leaves the entry (it keeps its bit), then its cone cleanup removes `other/` with the file; the edit is in no object, git prints nothing, exit 0 (1 cell, `full_hmod__setc`; tsgit keeps it today, `retained`). With the fix and 5m, tsgit removes it as git does | **A. Copy git:** nothing more; the row asserts the removal and that no object holds the bytes (D-4, as R-1474 ruled the same arm under `sparse.expectFilesOutsideOfPatterns` and R-1364 the merge arm). **B. Keep modified bytes:** 5m's `holdsUntracked` also counts a tracked present path whose entry carries the bit and is not up to date by `createUptodateJudge`; the directory is kept and listed in `untrackedDirectories`; the row asserts git's removal as a divergence in `docs/known-divergences.md`. The walk cannot tell this state from R-1474's, so B also keeps R-1474's 3 cells and reopens that ruling | **A** (one rule with R-1474; the state needs a hand-set bit, the plumbing a user reaches for to hide a file) |
| 69 | Where the read under the start config is decided | **A. A start config passed down:** `set` and `add` hand the config they read before `recordSparseMode` to `applySparseCheckout` (`startConfig`), which reads the raw index and clears under it (`clearSkipWorktreeFromPresentFilesUnder`). **B. Record the mode after the apply:** the read sees the old config, but a refused update would no longer leave the config written, which git does (as the `applyAndPersist` comment records). **C. Read in the verb:** `set` reads the cleared index before it records the mode and passes it in; the read leaves the index lock, so another writer can change the index between the read and the apply | **A** |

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

| File (R-1408) | Consumers | Rows |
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
- `rebase -r, at a merge` × rdc compares every file, `keep` and `z/keep` included, like every other
  row (R-1409, D-11). It is red until the rebase fix lands, so commit 4 writes it, red first: commit 1
creates the file with 171 rows.

**The 32 skip-worktree rows** (stash apply and stash pop × 4 arms × 4 directory occupants). They
need their own build: `keep` and `p` committed, the stash stored as `stashTheSide` does, then
`update-index --skip-worktree p`, `p` removed, the occupant at `p/`. The seed and `flagPaths` of
`test/integration/skip-worktree-uptodate-interop.test.ts` are the pattern to follow. Each asserts
rc=128, `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'], localChanges: ['p'], untracked: [] }`, and
equal `stopState`. The no-occupant rows are not added here: the skipped-changes file pins that
step, side copy included (R-1418, R-1421).

**Wall time.** Measured with a probe that drove the twin harness over all 484 cells (the 11 n/a
cells fail at once), 4 vitest workers, on this machine (macOS, git 2.56.1):

| Tree | 1-min load | Summed row time | Mean per row |
|---|---|---|---|
| cfb53d39 (67 rows throw early) | 6.0 | 180 s | 0.37 s |
| spike edit | 11.3 | 270 s | 0.56 s |

Per consumer the mean runs from 0.30 s (cherry-pick) to 0.79 s (`rebase -r, at a merge`); the
rebases and the pulls are the slow half. Estimate for 505 rows: 3 to 5 minutes serial in one file;
with R-1408's three files, about 1 to 1.7 minutes per file, run in parallel. A row that times out under
foreign load is rerun alone before it is called red.

**The rebase fix rows: `test/integration/clean-work-tree-refresh-interop.test.ts`** (eponymous
with the edited module; its own `@proves` header, `bucket: cross-tool-interop`). They use
`runBoth` from the twin harness. The `prepare` callback runs in both copies: `git update-index -q
--refresh` (so both start from the same fresh index; without it tsgit's `cp` copy is drifted and
git's is not), then sets the start state. Consumers: `rebase`, `rebase -r, at a pick`,
`rebase -r, at a merge`, pull `--rebase` from the harness, plus `rebase -i` and pull
`--rebase=merges` as local consumers (R-1412).

| Rows | Start state | Count | Asserts |
|---|---|---|---|
| keep the bytes | `keep` and `z/keep` touched to one fixed later mtime; the upstream alone brings the conversion (in `main` for the `forked` and `pulled` builds; in `base` for `recreated`, whose `topic` holds none of `base`'s files): `* text eol=crlf`; `core.autocrlf=true` set in `prepare`; `* ident` with `keep` holding `$Id$`; `* filter=x` on every path, `.gitattributes` included, so the work-tree copy reads `* FILTER=X` (R-1413, D-11; `filter.x.smudge`/`clean` = `tr`, POSIX-filtered like the other filter rows) | 6 consumers × 4 conversions = 24: red today on `keep` for the three with a `reset` step (`rebase -r` ×2, pull `--rebase=merges`), green on `keep` for the other three (`rebase -i` runs git's generated todo, `sequence.editor=true`). Under `* filter=x` every consumer but `rebase -r, at a merge` is also red on the added `s` until the attributes fix lands (R-1413); commit 4 follows commit 3, so the rows land green | `[exitCode, outcome]` = `[0, 'rebased']`; `stopState` (`pullState` for the pulls) equal, every file compared; `keep` asserted equal to the bytes written at checkout (`keep\n`, `keep $Id$\n`), so a row cannot pass by both tools rewriting |
| write back before refusing | `keep` touched as above, `a` edited | 6 | git rc (1 for the rebases, 128 for pull `--rebase=merges`, the pull rc pinned per row) and `WORKING_TREE_DIRTY { localChanges: ['a'], untracked: [] }`; `git diff-files --name-only` equal in both copies and equal to `['a']` |
| a held lock | as the refusal rows, plus an `index.lock` created in both copies | 1 (`rebase -r`) | both refuse; `diff-files` equal to `['a', 'keep']` in both (git does not write either); the lock is still there in both |
| controls that already match | `rebase -r --autostash` and pull `--rebase=merges --autostash`, `keep` touched, `a` edited, eol | 2 | equal `stopState`; `keep` keeps `keep\n` |

33 rows. The held-lock row pins `acquireOptionalIndexLock` returning `undefined`. Its git side is
pinned: with `index.lock` present, `rebase -r onto` refuses (rc 1, `You have unstaged changes`),
`diff-files` still lists `a keep`, and the lock is still there. tsgit gives the same today and
under the spike, so that row passes before and after the fix: it guards the lock arm, it is not a
red row.

**The attributes fix rows: `test/integration/carried-attributes-interop.test.ts`** (R-1415;
its own `@proves` header, `bucket: cross-tool-interop`). They use `runBoth`. The row's history puts
the added file `s` = `s $Id$\n` on the incoming side and `.gitattributes` on both sides (or, for the
incoming controls, a changed `.gitattributes` on the incoming side). `prepare` runs in both copies:
`git update-index -q --refresh`, then sets the mode on the checked-out work tree, then asserts that
the work-tree copy differs from the index copy (so a row cannot pass with no disagreement).
Consumers: the 11 the harness lists, plus three local ones: `checkout` (`git checkout <incoming>`
beside `repo.checkout({ rev })`, asserting the written state only), `rebase -i` and pull
`--rebase=merges` (as in the clean-tree file).

| Mode | Index copy | Work-tree copy | Conversions | Rows per consumer |
|---|---|---|---|---|
| drops | the rule | `# none` | filter, eol=crlf, ident | 3 |
| adds | `# none` | the rule | the same | 3 |
| deleted | the rule | removed | the same | 3 |
| self-smudged | `* filter=x` | `* FILTER=X`: for the rebasing consumers the upstream brings `* filter=x` and the rebase's own checkout smudges it (the R-1413 cell); for the others `prepare` writes the smudged copy | filter | 1 |
| incoming (control) | the incoming side changes `.gitattributes` and adds `s` | the old copy | the same three | 3 |

14 consumers × 13 rows = 182, plus 6 controls beside a conflict (drops × 3 conversions × `merge`
and `cherry-pick`, with `c` changed on both sides): 188 rows. The smudge rows are POSIX-filtered as
the other filter rows are.

Assertions per row:

- `[exitCode, outcome]` equals git's: success for the writing consumers; the conflict stop for the
  controls; for the rebasing consumers in drops, adds and deleted, git's refusal (rc 1, pull
  `--rebase` and pull `--rebase=merges` rc 128) beside `WORKING_TREE_DIRTY` whose `localChanges`
  hold `.gitattributes`. git's message names no path, so the list is not compared with git; `s`
  joins it when the index entry is racy, in the probes, so the row asserts containment only.
- `stopState` equal (`pullState` for the pulls): every file, `.gitattributes` included, the index
  stages and the state files.
- `s` asserted equal to the bytes the index copy gives (`S $ID$\n`, `s $Id$\r\n`, `s $Id: <oid>
  $\n`, or `s $Id$\n` for adds), so a row cannot pass by both tools reading the work-tree copy.

Red at cfb53d39: drops, adds, deleted and self-smudged for the 8 consumers that accept the
edited tree (merge, over a virtual base, cherry-pick, revert, stash apply, stash pop, pull,
checkout), 80 rows; self-smudged for `rebase`, `rebase -r, at a pick`, pull `--rebase`, pull
`--rebase=merges` and `rebase -i`, 5 rows. The cells behind them are pinned for the consumers the
probes ran; over a virtual base, pull and `rebase -i` are expected red by the shared write. Green:
the incoming controls, the rebase refusals, the conflict controls, and `rebase -r, at a merge`
(it matched on `s` in matrix B), which guard the seam.

**The skipped-changes fix rows: `test/integration/check-out-skipped-changes-interop.test.ts`**
(R-1418; its own `@proves` header, `bucket: cross-tool-interop`, a distinct
`unique` line). Each row seeds one repository with `git` as the pinned matrix above does, copies it
to the peer and the tsgit directory, runs real git in the peer and tsgit in the other, then compares.
The seed and the skip-worktree setup follow `skip-worktree-uptodate-interop.test.ts`
(`update-index --skip-worktree`, the file removed); `stopState` comes from
`rename-twin-fixtures.ts`. `filter.x.smudge` is set in the seeded repository config, so both tools
read it.

| Rows | Consumers | Cells | Count |
|---|---|---|---|
| the stash matrix | `stash apply` (`repo.stash.apply()`), `stash pop` (`repo.stash.pop()`) | 4 conversions × 6 modes, as the pinned matrix | 2 × 24 = 48 |
| the autostash rows (candidate 17) | `merge --autostash u`, `rebase --autostash u` | drops under `* text eol=crlf`; the staged `* filter=x` | 2 × 2 = 4 |
| the named-autostash block (R-1419) | pull `--autostash` merging and rebasing, `commit` and `merge --abort` after a conflicted `merge --autostash` | the same two modes | 4 × 2 = 8 |
| the other autostash callers (R-1420) | `merge --continue`, `rebase --continue`, `--skip`, `--abort`, `rebase -i --autostash`, the up-to-date rebase, and the rebase, `rebase -i` and merge refused after they stashed | the same two modes | 9 × 2 = 18 |
| the side-copy rows (R-1421, R-1427) | `stash apply`, `stash pop` | (d) absent executable; (d) absent symlink; (b) present clean, flagged after the copy's refresh; (f) planted `p.stash.AAAAAA`, `p.stash.BBBBBB/` and `p.stash`; (g) `p` and `q`; (g) `d/e/p` with its parents removed; (e) cone with `s/p` outside the patterns; (e) patterns written by hand with `s/p` present and no bit | 2 × 8 = 16 |

94 rows. The consumer arrays, seeds and outcomes of the first four blocks are the plan's Part 6.
The side-copy rows use no `.gitattributes` rule (`# none`) and no filter. They cover type, mode,
present files, collisions, several paths, parents and sparse checkout. The attribute order is
already crossed by the matrix. The symlink row and every filter row are POSIX-filtered; the arrays
are filtered, never gated with `describe.skipIf(...).each`.

**Every file, with only the random characters normalised.** Each row names the paths it expects
to be set aside (`setAside: ['p']`, `['p', 'q']`, `['d/e/p']`, or `[]` for the sparse rows and the
refusal). Each state is taken as today (`stopState` or `pullState`, whose `files` lists every
work-tree file with its type, mode and bytes). Then one helper rewrites its `files` keys:

```ts
const SIDE_COPY = /^(.+)\.stash\.[A-Za-z0-9]{6}$/;
/** The paths each new side copy stands for, and the files with the 6 random characters replaced. */
const withSideCopiesNamed = (files: Files, planted: ReadonlySet<string>) => {
  const sides = Object.keys(files).filter((name) => !planted.has(name) && SIDE_COPY.test(name));
  const setAside = sides.map((name) => SIDE_COPY.exec(name)?.[1]).sort();
  const named = Object.fromEntries(
    Object.entries(files).map(([name, held]) =>
      sides.includes(name) ? [name.replace(SIDE_COPY, '$1.stash.XXXXXX'), held] : [name, held]),
  );
  return { setAside, files: named };
};
```

- Each tool's `setAside` must equal the row's list. A missing side copy, a second side copy of the
  same path, or one for an unexpected path fails there. It fails even when both tools agree, and
  even when two names would collapse onto one normalised key.
- A wrong name shape (5 or 7 characters, a character outside `[A-Za-z0-9]`, `.stash-`) does not
  match `SIDE_COPY`. It stays as it is, and both the row's list and the `files` comparison fail.
- `planted` holds every file name present before the command, the collision row's three among
  them. They are never normalised, so a tool that reused or removed one fails on `files`.
- The normalised `files`, the index (`ls-files -v` flags included) and the rest of the state are
  then compared as today. The side copy's bytes, type and mode are compared through `files`.
- The stash rows also assert git's stdout. tsgit's `movedAside` (R-1422) must rebuild git's
  warning block. With both names normalised it reads
  `WARNING: Untracked file in way of tracked file!  Renaming\n            <path> -> <path>.stash.XXXXXX\n         to make room.\n`,
  once per entry, in git's order. `movedAside` is absent when `setAside` is empty.

Assertions per row, beyond the side copy:

- `[exitCode, outcome]` equals git's: rc 0 and `applied` / `fast-forward` / `rebased` / the mapped
  kinds of the plan; for stash drops × `* filter=x`, rc 128 beside `STASH_APPLY_WOULD_OVERWRITE
  { paths: ['.gitattributes'], localChanges: ['.gitattributes'], untracked: [] }` (try/catch on
  `.data`).
- `p` asserted equal to the bytes the pinned matrix gives for the cell (`y $Id$\n`,
  `y $Id$\r\n`, `Y $ID$\n` or the `ident` expansion of `p`'s blob id). Its side copy is asserted
  equal to the `index-first` bytes, the base tsgit's `p` for the cell. So a row cannot pass by both
  tools reading the same wrong copy.
- In drops, adds and deleted, `prepare` asserts the work-tree copy differs from the index copy
  before the command, so a row cannot pass with no disagreement.

**Red and green per commit.** At the base, every row with a non-empty `setAside` is red on the side
copy: 76 of the first four blocks (all but the 2 refusals) and 12 side-copy rows. The 4 sparse rows
(2 cells × 2 commands) and the 2 refusals are GUARDs throughout.

| Commit | Rows it adds | Red before its source change | GUARDs |
|---|---|---|---|
| 9, the side copy | the matrix cells deleted and control × 4 conversions, stash adds × 3 conversions, stash drops × 4 (30); the 15 eol-drops autostash rows; the 16 side-copy rows (61) | 55: everything but the 2 refusals and the 4 sparse rows | 4 sparse rows, 2 refusals |
| 10, work tree first | drops and adds × 4 conversions × 2 (16); stash adds × `* filter=x` × 2 (2); the 15 staged-filter autostash rows (33) | all 33 (on `p`; their side copy is already right) | none |
| 11, the `--index` bit | the 36 `--index` rows below | 12 | 24 |
| 12, the conflict-stop bit | the 40 conflict-stop rows below | 21 | 19 |

The stat fold (commit 8) lands first, so the 6 autostash rows below turn green in commits 9 and 10:
`commit` and `merge --abort` after a conflicted `merge --autostash` (R-1419) and
`merge --continue` (R-1420), each × eol drops and staged filter. They were run with Part 6's
seed. Before the stat fold, all 6 refuse `STASH_APPLY_WOULD_OVERWRITE` at the base. With the stat
fold, the side copy and the work-tree-first order, all 6 match git on every file, the index, the
stash list and the stat observables. They count among the red rows of their commit (9 or 10): each
also needs that commit's own fix.

**The two bit folds' rows (R-1428; placed as candidate 29 option A recommends).** They reuse the file's
seed style: `keep` = `k\n` and `p` = `x\n` committed, the change to `p` stashed (or committed on
the incoming side), `update-index --skip-worktree p`, `p` removed unless the cell says present,
`update-index -q --refresh`; the conflict comes from a commit changing `keep` after the stash.
Every row compares every file (side-copy names normalised; `setAside: []` in all of them), the
index with `ls-files -s -v`, the stash list and the state files, and asserts `p`'s flag by name
(`S` or `H` as git's cell says) so a row cannot pass by both tools agreeing on a third state.

| Block | Consumers | Cells | Rows | Red at the base |
|---|---|---|---|---|
| conflict stop, stash | `stash apply`, `stash pop` (`[1, 'conflict']`) | `p` absent; `p` present and clean; `p` plus an unchanged skipped `q`; `q` alone; `keep` itself skipped, absent and present; cone and non-cone outside; cone and non-cone inside; `p` present with an edit (rc 128, `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'], localChanges: ['p'], untracked: [] }`) | 2 × 11 = 22 | 6 |
| conflict stop, replay consumers | cherry-pick, revert, rebase, `rebase -r` at a pick, `rebase -r` at a merge, pull `--rebase`; merge, merge over a virtual base and pull as guards of the other conflict writer | `p` absent and changed by the incoming side, conflict on `keep` | 9 | 6 (4 probed; `rebase -r` at a pick and pull `--rebase` predicted from `replay-sequence.ts:216`) |
| conflict stop, autostash | `merge --autostash`, `rebase --autostash`, `rebase -i --autostash`, pull `--autostash` merging and rebasing, `rebase --continue`, `rebase --skip` (`[0, …]`, an `autostash` stash entry) | the staged `p` and the unstaged `keep` edit of the probe | 7 | 7 (4 probed) |
| conflict stop, after the stat fold | `commit`, `merge --continue` after a conflicted `merge --autostash` (`[0, 'committed']`, a conflicted autostash apply, an `autostash` stash entry) | the same | 2 | 2 (refused today; green with commits 8 and 12) |
| `--index` | `repo.stash.apply({ restoreIndex: true })`, `repo.stash.pop({ restoreIndex: true })` | the 18 cells of "The folded `--index` bit" | 2 × 18 = 36 | 12 |

76 rows. The consumer arrays reuse Part 6's mapping (`repo.pull({ rebase, autostash: true })`,
`repo.rebase.continue()`, …). The refusal rows use try/catch on `.data`; the index-conflict row
asserts `STASH_INDEX_CONFLICT { paths: ['keep'] }` beside git's rc 128, and the refused `--index`
rows assert the index on disk (`H p`) after the throw.

**The stat fold rows: `test/integration/merge-conflict-stop-stat-interop.test.ts`** (as candidate
31 recommends; its own `@proves` header, `bucket: cross-tool-interop`, a distinct `unique` line).
The seed is the probe's. `keep`, `a`, `s`, `sa`, `gone`, `m` (5 lines), `c` and `t` are committed
on `base`. `u` changes `c`, line 5 of `m` and `t`, and adds `n`. `main` changes `c` and line 1 of
`m`. Then `update-index --assume-unchanged a` and `--skip-worktree s sa` run, and `sa` and `gone`
are removed (`gone` stays for the rebase row, whose clean-tree check would refuse it). The seed is
copied to the peer and the tsgit directory and the command runs on the copies as they are, every
file's stat drifted by the copy: no refresh before the command (D-11 as amended; commit 5 makes
both tools refresh at the start).

Each row compares every file, `ls-files -s -v`, the state files and the stash list, as `stopState`
does. It then compares the stat observables, all produced by real git on each tool's result:

```ts
/** What stat data makes observable, never the raw fields: two copies share no inode or ctime. */
const statObservables = (dir: string) => ({
  zeroes: zeroFieldsPerEntry(git(dir, 'ls-files', '--debug', '-s')), // { 'keep 0': 'ctime mtime dev ino size' non-zero flags }
  dirty: git(dir, 'diff-files', '--name-only'),
  refreshed: onCopy(dir, (copy) => [git(copy, 'update-index', '-q', '--refresh'), git(copy, 'diff-files', '--name-only')]),
});
```

| Row | Consumer | Red at the base |
|---|---|---|
| merge | `repo.merge.run({ rev: 'u' })` against `git merge --no-edit u` (rc 1) | yes |
| merge over a virtual base | the same, on criss-cross history (`za`, `zb` merged both ways before the edits) | yes |
| pull merging | the twin harness's `PULL` shape, copied locally as Part 6 does; `repo.pull({ rebase: false })` | yes (predicted from the shared call) |
| `merge --squash` | `repo.merge.run({ rev: 'u', squash: true })` against `git merge --squash u` (rc 1): the same `persistConflictState` (D-5 as amended) | yes (predicted; not probed) |
| cone sparse, `s/x` outside, flagged | merge | yes |
| cone sparse, `s/x` outside, the bit cleared by hand | merge | yes; it also guards the flag rule (`S s/x`) |
| racy | merge, then `keep` and `t` rewritten at the same size within the index's second, in both tools before any other command; the row asserts the second matches the index's, else it reruns once | yes: the base also leaves `m` and `n` zero, which real git's `diff-files` lists |
| octopus stopping on `c` | `repo.merge.run({ rev: ['u2', 'u'] })` against `git merge --no-edit u2 u` (rc 1) | yes |
| clean merge (control) | `repo.merge.run({ rev: 'u3' })` | GUARD (green from commit 5) |
| cherry-pick, revert, a rebase pick, stash apply | the replay writer, `withConflictStopStats` | GUARD × 4 (green from commits 4 and 5) |

13 rows, 8 red before commit 8's source change. The racy row also compares tsgit's `status`
(`keep` and `t` unstaged modified, `m`, `n`, `t` staged) with git's `status --porcelain=v2` lines
rebuilt from the fields (R-249). The octopus row compares `c` with only the random characters of
its labels normalised, by the helper below (commit 6's rows use it too).

**The start-refresh rows: `test/integration/start-refresh-interop.test.ts`** (R-1439; its own `@proves` header, `bucket: cross-tool-interop`, a distinct `unique` line). The
seed is the probe's: `keep`, `c`, `m`, `t`, `d` on `base`; `main` = `base` + `ours` (`c`, `m`) +
`later` (`c`); `u` changes `c` and `m` and adds `n`; `u2` adds `o2`; `u3` changes `t`; `ff` is
`main` plus `f`. Each row copies the seed to the peer and the tsgit directory, refreshes both with
real git, then runs `touch -t 202001010000 keep` in both (same bytes, drifted stat), so the only
drift is the one the row tests. It compares every file, `ls-files -s -v`, the state files, the
verdict, and the stat observables of R-1433's helper (moved to a shared fixture module, unchanged).

| Row | tsgit call against git | Red at the base |
|---|---|---|
| merge, fast-forward | `repo.merge.run({ rev: 'ff' })` / `git merge --no-edit ff` | yes |
| merge, clean | `rev: 'u3'` | yes |
| merge `--no-ff` of a fast-forwardable head | `rev: 'ff', fastForward: 'never'` | yes |
| merge, octopus clean | `rev: ['u2', 'u3']` | yes |
| merge `--squash`, clean | `rev: 'u3', squash: true` | yes |
| merge `--no-commit` | `rev: 'u3', commit: false` | yes |
| pull merging, clean | the twin harness's `PULL` shape over `u3`; `repo.pull({ rebase: false })` | yes (predicted: `mergeRun`) |
| `submodule update --merge` | the child of a superproject, the gitlink moved to `u3`, `keep` touched in the child | yes (predicted: `mergeRun` in the child) |
| cherry-pick, clean | `repo.cherryPick.run({ commits: ['u3'] })` | yes |
| cherry-pick, conflict | `commits: ['u']` (rc 1) | yes |
| cherry-pick refused over a dirty `c` | `commits: ['u']`, `WORKING_TREE_DIRTY { localChanges: ['c'] }` / rc 128 | yes |
| cherry-pick of a merge commit, no mainline | `CHERRY_PICK_MERGE_NO_MAINLINE` / rc 128 | yes |
| revert, clean; conflict; refused | `repo.revert.run({ commits: ['HEAD'] })`, `['HEAD~1']`, `['HEAD']` over a dirty `c` | yes × 3 |
| merge "Already up to date" | `rev: 'base'`: `keep` stays listed in both | GUARD |
| fast-forward refused over an untracked `f` | `WORKING_TREE_DIRTY { untracked: ['f'] }` / rc 1: `keep` stays listed | GUARD (fails a refresh written at the start of a fast-forward) |
| `--ff-only` refused | `NON_FAST_FORWARD` / rc 128 | GUARD |
| merge and cherry-pick, `index.lock` held | `RESOURCE_LOCKED` / rc 128, the lock kept, `keep` listed | GUARD × 2 |
| cherry-pick of a bad revision | `REF_NOT_FOUND` / rc 128, `keep` listed | GUARD (fails a refresh placed before the revisions resolve) |
| merge `--abort`, `--continue`; cherry-pick and revert `--continue`, `--abort`, `--skip` | after a conflicted stop prepared with real git in the seed | GUARD × 8 |
| pull `--rebase` | the `PULL` shape over `u3` | GUARD (green from commit 4; predicted) |

30 rows in commit 5, 15 red. Commit 8 adds 4 more, red before its source change: merge stopping on
a conflict, over a virtual base, an octopus stopping on `c`, and `--squash` stopping on `c`.

Commit 5a adds the unmerged-files rows. Each state is prepared with real git in the seed (a
cherry-pick, a revert, a cherry-pick sequence or a merge stopped on `c`; a stash apply stopped on
`c`), then copied and `keep` touched as above; each row compares the refusal (tsgit's code and data
against git's rc 128 and the class of its message), every file, `ls-files -s -v`, the state files
(`sequencer/` included) and the stat observables:

| Row | tsgit call against git | Red at the base |
|---|---|---|
| cp, rv, mg × `cherry-pick u3` | `repo.cherryPick.run({ commits: ['u3'] })`, `WORKING_TREE_DIRTY { localChanges: ['c', 'm', 'n'] }` (rv: `['c', 'm']`) / "unmerged files" | yes × 3 |
| cp, rv, mg × `revert HEAD` | `repo.revert.run({ commits: ['HEAD'] })` | yes × 3 |
| cp, rv, mg × `cherry-pick u3 u2` | `commits: ['u3', 'u2']`; `sequencer/` left in both | yes × 3 |
| cp × `cherry-pick -n u3` | `commits: ['u3'], noCommit: true`, `WORKING_TREE_DIRTY { localChanges: ['c'] }` / "your index file is unmerged" | yes |
| seq × `cherry-pick u3`, `revert HEAD` | the unmerged refusal, the sequencer kept as it was | yes × 2 |
| seq × `cherry-pick u3 u2` | `OPERATION_IN_PROGRESS { operation: 'cherry-pick' }` / "already in progress", after the refresh | yes (stat only) |
| st × the four commands | `WORKING_TREE_DIRTY { localChanges: ['c'] }` | GUARD × 4 |

17 rows in commit 5a, 13 red. The rb cells are not expressible and get no row; edge F's cells are
commit 5c's rows in this file, and the `merge` cells of edges G and H are commit 1a's rows in its own
file (R-1448, R-1451).

Commit 5b adds the mixed-reset rows (R-1446; same seed and observables):
`repo.reset({ mode: 'mixed', rev: 'HEAD~1' })` against `git reset --mixed HEAD~1`, whose row also
rebuilds git's "Unstaged changes after reset:" list from tsgit's `status` (unstaged modified paths,
R-249; R-1447); `rev: 'HEAD'` against `git reset -q`; `rev: 'HEAD'` over a merge stop prepared
in the seed; and the guards `--soft`, `--hard` and the held `index.lock` (`RESOURCE_LOCKED` / rc
128). 6 rows, 3 red.

57 rows through commit 8; commit 5c adds the 18 F rows and commit 5e the 5 `-n` rows (R-1448
rows below): 80 rows in all.

**The octopus label rows** (commit 6), in `test/integration/merge-octopus-interop.test.ts`, the
octopus file that already holds the octopus pins: a content conflict on the last head under
`merge`, `diff3` and `zdiff3` styles; two conflicted files; and guards for a binary
conflict, a rename against a change, a modify/delete, a conflict before the last head, `-s
octopus` with one head and a two-head merge (`HEAD`, `u`, the abbreviated base). 10 rows, 4 red
(the three styles and the two files). Each compares every file, `ls-files -s -v` and the state
files, through one helper:

```ts
const LABEL_LINE = /^(<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) \.merge_file_([A-Za-z0-9]{6})$/gm;
/** git's octopus labels are mkstemp names: only their 6 random characters are normalised. */
const withOctopusLabelsNamed = (files: Files): { files: Files; labels: string[][] } => …
// every `<<<<<<<`, `|||||||`, `>>>>>>>` line of a conflicted file must match LABEL_LINE whole
// (else the row fails, before any comparison); the 6 characters become `XXXXXX`; the labels of a
// file are returned in order so the row asserts they are pairwise distinct in each tool.
```

The normalisation cannot hide a wrong shape: a label line that is not `.merge_file_` plus exactly
6 characters of `[A-Za-z0-9]` (`HEAD`, a head name, an abbreviated id, 5 or 7 characters) fails
the anchored match and the row. It cannot hide a swapped pair either: the labels carry no side, so
what a swap would change is the order of the sides between the markers, which stays byte-compared
(ours above `=======`, theirs below, the base under `|||||||`). The two-head guard runs the same
helper and asserts it found no label line, so a fix that reached two-head merges fails there.

Commit 6 also writes the label rows of the other two callers of the content merge (D-5): `merge
-s resolve u` stopping on `c` under the `merge` and `diff3` styles (`repo.merge.run({ rev: 'u',
strategy: 'resolve' })`), in the octopus file, and a `rebase -r` over an octopus merge whose last
head conflicts on `c` (`repo.rebase.run({ upstream: 'main', rebaseMerges: true })`, `RebaseRunInput`,
`rebase.ts:208`), in `rebase-merges-interop.test.ts` (R-1446). 3 more rows, all red at the
base: 13 rows in commit 6, 7 red.

**The add/add rows** (commit 6a), through the same helper. Red at the base: the octopus add/add on
the last head with no empty blob in the store, under `merge` and `diff3`; the path added by two of
three heads; `commit` after the stop (`MERGE_HAS_CONFLICTS` / rc 128, `aa` holding ours); `merge -s
resolve u` add/add; and the `rebase -r` octopus step whose last head adds `aa` (in
`rebase-merges-interop.test.ts`). Guards: the empty blob in the store (an empty file in `base`),
under `merge` and `diff3`, and its `-s resolve` twin, all green from commit 6; our side an empty
file; binary on both sides; the first head conflicting (`OCTOPUS_MERGE_FAILED` / rc 2); `merge
--abort` after the stop. 13 rows, 6 red. A row with no empty blob asserts the store lacks it in
both copies before the merge (`git cat-file -e e69de29…` fails), so a seed that gains an empty file
fails the row, not the comparison.

### Unit rows

**`test/unit/application/primitives/materialize-tree.test.ts`**, in the `materializeTree carrying
staged changes (headTree)` describe (memory adapter, `writeBlob`/`writeTree`/`makeIndexEntry` as
the rows around line 1760 use them):

- Given HEAD and the target both hold `.gitattributes` = `*.txt eol=crlf`, the index holds it, the
  work tree holds `*.txt eol=lf`, and the target adds `f.txt` = `a\nb\n`, When `materializeTree`
  runs with `headTree`, Then `f.txt` reads `a\r\nb\r\n`.
- The same with the work-tree `.gitattributes` removed → `a\r\nb\r\n`.
- HEAD, the target and the index hold `# none` and the work tree holds `*.txt eol=crlf` →
  `a\nb\n`.
- The existing path-restore row (`When restoring paths [f.txt]` → LF, the work tree first) stays
  and guards the unchanged branch.

Removing `...carried` turns the first three red; each asserts the file bytes, not call counts
(lesson 011).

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

**`test/unit/application/commands/internal/clean-work-tree.test.ts`** (memory adapter; seed a
same-bytes rewrite later than the index as `status-refresh.test.ts` does). Through
`cleanWorkTreePreflight`:

- Given a committed file rewritten with the same bytes after the index, When the check runs, Then
  it returns and `readIndex` gives that entry the file's new mtime and size.
- Given the same drift plus an unstaged edit of another file, When the check runs, Then it throws
  `WORKING_TREE_DIRTY { localChanges: ['a'], untracked: [] }` (try/catch on `.data`) and the index
  on disk already carries the refreshed entry.
- Given `index.lock` present, When the check runs, Then it returns, the index bytes are unchanged
  and the lock file is still there.
- Given no drift and no racy entry, When the check runs, Then the index bytes are unchanged.
- Given an entry racy against the index mtime and unchanged content, When the check runs, Then the
  index is written as `status`'s racy write-back writes it (the same assertions as
  `status-refresh.test.ts`).
- The existing rows stay; `unstagedChangePaths` still reports and writes nothing (one row: drift
  plus no edit leaves the index bytes unchanged).

Assert the index and the files, not call counts (lesson 011). Under R-1411 the helper
gets its rows in `test/unit/application/commands/internal/refresh-index.test.ts` (written on a
refreshed entry, written on a racy index, released with no write otherwise, nothing at all with no
lock), and `status-refresh.test.ts` stays as it is.

**`test/unit/application/commands/internal/check-out-skipped-changes.test.ts`** (the eponymous
suite; memory adapter through `buildSeededContext`, its `writeBlob`, `entryOf`, `workPath` and
`readWork` helpers; a work-tree `.gitattributes` written with `ctx.fs.write(workPath(ctx,
'.gitattributes'), bytes)`), beside the existing `Given merged entries carrying a gitattributes
blob that sets eol=crlf` describe (line 195):

- Given the merged entries carry a `.gitattributes` blob = `* text eol=crlf\n` and the work tree
  holds `.gitattributes` = `# none\n`, When a skipped change `a/f` = `a\nb\n` is checked out, Then
  `a/f` reads `a\nb\n` (red today: `a\r\nb\r\n`).
- Given the merged entries carry a `.gitattributes` blob = `# none\n` and the work tree holds
  `* text eol=crlf\n`, When the same change is checked out, Then `a/f` reads `a\r\nb\r\n` (red
  today: `a\nb\n`).
- The existing row at line 195 (no work-tree copy, the merged blob sets `eol=crlf` → CRLF) stays
  and guards the index fallback.

Both new rows go green only with `worktree-first`: `index-first` turns both red, and the
empty-string literal mutant reaches no case of `dirReaderFor`, so no row can write the expected
bytes through it. Each asserts the file bytes, not call counts (lesson 011). In commit 10 they also
assert the side copy: `a/f.stash.999999` holds the `index-first` bytes (`a\r\nb\r\n` in the
first, `a\nb\n` in the second), so a mutant that hands both writes one order fails.

The side copy's rows (commit 9, same suite). `Math.random` is stubbed with
`vi.spyOn(Math, 'random').mockReturnValue(LAST)`, as `stage-temp-file.test.ts` does, so every name
is `<path>.stash.999999`. Each row asserts the work-tree files through `readWork` and
`ctx.fs.lstat`, and the returned `movedAside`, never call counts:

- Given a changed skipped entry absent from the work tree, When it is checked out, Then `a/f` and
  `a/f.stash.999999` both hold the blob, and `movedAside` is `[{ path: 'a/f', to:
  'a/f.stash.999999' }]`.
- Given a present clean file holding the old blob at a changed skipped path, Then the side copy
  holds the new blob, not the old one (git's merge overwrote it first).
- Given an executable entry, Then the side copy's mode is executable. Given a symlink entry (the
  existing describe at line 173), Then the side copy is a symlink to the target.
- Given the first drawn name already taken by a file (`mockReturnValueOnce(FIRST)` × 6, then
  `LAST`), Then the planted file is untouched and the side copy is at the second name.
- Given `core.sparseCheckout = true` in the seeded config, Then no side copy is made and
  `movedAside` is empty.
- Given two changed skipped entries, Then two pairs, in index order.
- Given a skipped entry whose path bytes are not UTF-8 (the writer writes nothing), Then no side
  copy and no pair: the `FILE_NOT_FOUND` arm.
- Given `ctx.fs.lstat` failing with `PERMISSION_DENIED` for the path, Then the error propagates
  with its data (try/catch on `.data`): nothing is swallowed.
- The existing rows for a present entry the merge hid (line 73), an unchanged entry (line 115)
  and a changed non-skipped entry (line 154) gain one assertion each: no `*.stash.*` file, and
  `movedAside` empty.

**`test/unit/application/commands/stash*.test.ts`** (R-1422): a clean apply whose skipped change
was set aside returns `applied` with `movedAside`; one with none returns no `movedAside` key;
`stashPop` passes the field through; an autostash apply logs `Applied autostash.` as today and
nothing more.

The `--index` bit (commit 11, the same suites, memory adapter, a stash built with a staged change
as the existing `restoreIndex` rows build it, then the entry flagged in the index):

- Given a staged `p` flagged and absent, When `stashApply(ctx, { restoreIndex: true })` runs,
  Then `readIndex` gives `p` without `skipWorktree` and the file holds the staged bytes (red today).
- Given `p` changed only in the stash's work tree and flagged, with another path staged, Then `p`
  keeps `skipWorktree` and the file holds the work-tree bytes (red today: the migration arm).
- Given a staged `p` flagged and present with other content, Then the call throws
  `STASH_APPLY_WOULD_OVERWRITE { paths: ['p'] }` (try/catch on `.data`) and the index on disk
  gives `p` without `skipWorktree` (red today: the refusal write).
- Given a staged `p` and a flagged `q` the stash leaves alone, Then `q` keeps `skipWorktree`.
- Given no flagged entry, When the same refusal happens, Then the index bytes are unchanged
  (`unflagged` false).

**`test/unit/application/primitives/apply-merge-to-worktree.test.ts`** (commit 12; memory
adapter, the conflict rows around the existing sparse conflict-stop describe):

- Given a flagged `p` the incoming side changes and a conflict on `keep`, sparse checkout off,
  When `applyMergeToWorktree` stops, Then the stage-0 `p` in `indexEntries` has `skipWorktree` and
  the stat of the file it wrote (red today).
- Given a flagged `p` the merge leaves alone, Then `p` is the prior entry, stat and flag included.
- Given the conflicted path itself flagged, Then its stages carry no `skipWorktree`.
- Given sparse checkout on and a hand-set bit inside the patterns, Then `p` has no
  `skipWorktree` (the `rawSparse` guard).
- Given no flagged entry, Then `indexEntries` equals today's (the empty-set early return).

Each asserts the entries' flags and stat fields, never call counts (lesson 011).

The stat fold (commits 7 and 8). No suite is eponymous with `merge-worktree-write.ts`;
`test/unit/application/commands/merge.test.ts` holds its direct rows (`buildConflictIndexEntries
(direct)`, `withHandSetFlags`), and the octopus stop has
`test/unit/application/commands/internal/octopus-worktree.test.ts`. Memory adapter. Commit 7 adds
no row: `stat-conflict-index.test.ts` covers `conflictStopStatOf` through
`withConflictStopStats` unchanged. Commit 8:

- `merge.test.ts`, Given an untouched `keep` with a refreshed entry and a conflict on `c`, When
  `merge.run` stops, Then `readIndex` gives `keep` with its prior stat fields (red today: zero).
- Given theirs adds `n` and changes `t`, Then each entry carries the `lstat` of the file written,
  size and mtime included (red today).
- Given a clean content merge of `m`, Then `m` carries the stat of the merged file (red today).
- Given `s` flagged and present, sparse off, Then `s` keeps its prior stat and `skipWorktree`
  (red today on the stat).
- Given `gone` deleted from the work tree and untouched, Then its prior stat stays (red today).
- Given cone sparse, `s/x` outside the patterns with its bit cleared by hand, Then `s/x` has
  `skipWorktree` and its prior stat. This row kills a fix that takes the prior entry whole (red
  today on the stat).
- Given the conflicted `c`, Then its stages keep zero stat (guard).
- `withConflictStopStatData` direct: Given a built entry flagged differently from its prior
  entry, Then the result keeps the built flags and the prior stat.
- `writeConflictingWorkingTree` direct: Given a write, a deletion, a path the matcher excludes and
  a path holding escaped bytes, Then the returned set holds the write only.
- `octopus-worktree.test.ts`, Given an octopus stop over an untouched entry and a path the last
  head adds, Then the first keeps its prior stat and the second carries its file's (red today).
- `merge.test.ts`, Given a conflicted `merge.run({ rev: 'u', autostash: true })` over a staged,
  flagged `p` and the autostash's reset having written `p` back, When `commit` runs, Then the
  autostash is applied and no stash entry is left (red today: `STASH_APPLY_WOULD_OVERWRITE`
  logged, the stash stored).

**The start refresh's unit rows** (commit 5; memory adapter, a file whose stat is rewritten with
the same bytes through the adapter, as `refresh-index.test.ts` and `status-refresh` do; each
asserts the index read back from disk, never call counts, lesson 011):

- `test/unit/application/commands/internal/refresh-index.test.ts`, `refreshIndexIfChanged`: Given
  a drifted entry, Then the index on disk carries the file's stat; Given nothing drifted but a
  racy entry, Then the index file is not rewritten (its bytes and checksum unchanged); Given the
  index lock held, Then it resolves, the index and the lock stay as they were; Given an unmerged
  index with a drifted stage-0 entry, Then the stage-0 entry is refreshed and the stages kept.
  `commitIfRefreshed`: an empty `refreshed` leaves the lock held for its caller.
- `replay-sequence.test.ts`, `openReplayRun`: Given a drifted entry and a resolvable commit, Then
  the index on disk is refreshed when it returns; Given an unknown revision, Then it refuses
  `REF_NOT_FOUND` and the index on disk is unchanged.
- `stash.test.ts`, `snapshotLocalChanges` (through `merge.test.ts`'s true-merge rows): Given a
  drifted clean entry and a dirty one, Then the snapshot commit is today's and the index on disk
  carries the drifted entry's fresh stat; Given nothing drifted, Then the index is not rewritten.
- `merge.test.ts`: Given a drifted entry, When a fast-forward runs, Then the index on disk
  carries its fresh stat; When a fast-forward is refused over an untracked file, Then the index on
  disk is the one read (the drifted stat kept). `merge-worktree-write.test.ts` (or the
  `attemptNonConflictTree` rows of `merge.test.ts`): `basis: 'refreshed'` against the default.

**The octopus labels' unit rows** (commit 6), `octopus-merge.test.ts`, with
`vi.spyOn(Math, 'random')` returning a scripted sequence (as `stage-temp-file.test.ts` does), so
the three labels are known: Given a content conflict on the last head, Then the marked bytes carry
`<<<<<<< .merge_file_<ours draw>` and `>>>>>>> .merge_file_<theirs draw>`; under `diff3`, the
base line carries the third draw; Given two conflicted files, Then each carries its own draws;
Given a clean step, Then no label reaches the bytes. The draw order (ours, theirs, base) is
asserted through the bytes. Given a scripted source whose second draw repeats the first, Then
theirs carries the third draw and the three labels differ; Given a base draw that repeats ours,
Then the base line carries the next draw. `merge.test.ts`'s `ort` two-head rows stay unchanged and
guard `HEAD`/`u`; one `merge.test.ts` row runs `strategy: 'resolve'` and asserts the scripted
labels.

**The unmerged-files refusal's unit rows** (commit 5a), `replay-sequence.test.ts`, `openReplayRun`
(memory adapter, an index holding stages 1 to 3 of a path, the index read back from disk): Given
unmerged entries and `CHERRY_PICK_HEAD`, `REVERT_HEAD` or `MERGE_HEAD` (one row each), Then it
returns (the marker is not read) and the index on disk carries a drifted entry's fresh stat; Given
unmerged entries and the rebase state, Then it refuses `OPERATION_IN_PROGRESS { rebase }`; Given
unmerged entries, a sequence and a `sequencer/todo` whose first command is `pick` (and one whose
first is `revert`), Then it refuses `OPERATION_IN_PROGRESS` for that command after the refresh;
Given unmerged entries, a single revision and a `sequencer/todo`, Then it returns; Given a clean
index and `CHERRY_PICK_HEAD`, Then it refuses `OPERATION_IN_PROGRESS { cherry-pick }` before the
refresh (the index unchanged). `cherry-pick.test.ts` and `revert.test.ts`: Given a conflicted stop,
When a pick of several revisions runs, Then it throws `WORKING_TREE_DIRTY` and `sequencer/todo`
holds the requested picks.

**The mixed-reset refresh's unit rows** (commit 5b), `reset.test.ts` (memory adapter, a file whose
stat is rewritten with the same bytes): Given a drifted entry the target tree keeps, When a mixed
reset runs, Then the index on disk carries the file's stat; Given a content change, Then the entry
keeps the target's stat as today and stays dirty; Given a skip-worktree entry, Then its stat and
bit stay as built; Given no work tree, Then the index is written and nothing is scanned (the
written entries carry the rebuilt stat).

**The octopus add/add's unit rows** (commit 6a), `octopus-merge.test.ts`: Given an add/add on the
last head and a store without the empty blob, Then the conflict carries our bytes, our mode and
type `add-add`; Given the same with the empty blob written to the store, Then it carries the marked
bytes with the scripted labels; under a SHA-256 repository, the same pair with its empty blob.

### R-1448 rows

**Interop, H and G** (`merge-unmerged-refusal-interop.test.ts`, R-1451; commit 1a). The seed
of "The folded merge refusal over unmerged files", built with real git; each row copies one stopped
state for both tools, runs the command, and compares every work-tree file (bytes and mode),
`ls-files -s -v`, `HEAD` and its parents, every ref, the stash list, the state files listed there
and the refusal class (git's "Merging/Pulling is not possible because you have unmerged files",
rc 128 ⇔ `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }`, asserted through try/catch on
`.data`):

- st, co × the ten merges and pull merging: 22 rows, red (17 of them the data loss).
- st, co × pull rebasing: 2 rows, green (control).
- cp, rv, mg, rb × the ten merges and both pulls: 48 rows, red on the refusal class.

The pull rows build their context as `pull-rebase-interop.test.ts` does (`createNodeContext` with
`backendTransport(peerRoot)`, the peer at `https://example.com/peer.git` for tsgit, its path for
git). Fixed dates through fake timers, as the start-refresh rows do.

**Interop, F** (`start-refresh-interop.test.ts`, beside fold D's rows; commit 5c). Same comparison,
on the start-refresh seed's stopped states undone to `HEAD`, plus seqn:

- cpr, mgr, rvr × `cherry-pick u3`, `cherry-pick u3 u2`, `revert HEAD`: 9 rows, red.
- seqr × pick, revert: 2 rows, red. seqn × pick, revert, sequence: 3 rows, red.
- seqr × sequence: 1 row, green. none × the three: 3 rows, green.

The four `-n` cells and none × `-n` are rows of commit 5e (R-1454), red until it lands; the rbr cells are not
expressible (detached `HEAD`) and get no row.

**Unit rows** (each guard condition in isolation; every refusal asserted on `.data` through
try/catch):

| Suite | Given / When / Then |
|---|---|
| `merge.test.ts` | Given an index with an unmerged entry and no marker, When a true merge runs, Then it throws `WORKING_TREE_DIRTY` with `localChanges` the unmerged path and `untracked: []`, and the index, the work tree, `ORIG_HEAD` and `AUTO_MERGE` are as they were |
| `merge.test.ts` | Given an unmerged entry and a fast-forward possible, When merge runs, Then it throws the same (it returned) and `HEAD` has not moved |
| `merge.test.ts` | Given an unmerged entry and the head already merged, When merge runs, Then it throws the same (it returned `up-to-date`) |
| `merge.test.ts` | Given an unmerged entry and `MERGE_HEAD`, When merge runs, Then it throws `WORKING_TREE_DIRTY`, not `OPERATION_IN_PROGRESS` |
| `merge.test.ts` | Given an unmerged entry, `squash: true` and `fastForward: 'never'`, When merge runs, Then it throws `WORKING_TREE_DIRTY`, not `INCOMPATIBLE_OPTIONS` |
| `merge.test.ts` | Given a clean index and `MERGE_HEAD`, When merge runs, Then it still throws `OPERATION_IN_PROGRESS { merge }` |
| `pull.test.ts` | Given an unmerged entry, When pull runs, Then it throws `WORKING_TREE_DIRTY` and no remote-tracking ref and no `FETCH_HEAD` is written |
| `pull.test.ts` | Given an unmerged entry and `MERGE_HEAD`, When pull runs, Then it throws `WORKING_TREE_DIRTY`, not `OPERATION_IN_PROGRESS` |
| `cherry-pick.test.ts` | Given a clean index and `MERGE_HEAD` (rewritten row), When a pick runs, Then it commits with one parent and `MERGE_HEAD` stays |
| `cherry-pick.test.ts` | Given a clean index and `CHERRY_PICK_HEAD` with `MERGE_MSG`, When a pick runs, Then it commits and both files are gone |
| `cherry-pick.test.ts` | Given a clean index and `REVERT_HEAD`, When a pick runs, Then it commits and `REVERT_HEAD` stays |
| `cherry-pick.test.ts` | Given a rebase in progress, When a pick runs, Then it throws `OPERATION_IN_PROGRESS { rebase }` |
| `cherry-pick.test.ts` | Given a `sequencer/todo` and no marker, When a sequence runs, Then it throws `OPERATION_IN_PROGRESS { cherry-pick }` and nothing is committed; When a single pick runs, Then it commits and `sequencer/` stays |
| `revert.test.ts` | The same five Givens for a revert (the `MERGE_HEAD` row rewritten); a `sequencer/todo` whose first command is `revert` refuses `OPERATION_IN_PROGRESS { revert }` |
| `replay-sequence.test.ts` | Given the stop-state helper over absent files, When it runs, Then nothing is written and no error is thrown |

### R-1454 rows

**Interop, the marker policy** (`pending-marker-policy-interop.test.ts`, candidate 49; commit 5d).
The seed of "The folded marker policy", built with real git. Each row copies one state for both
tools, runs one command, and compares every work-tree file (bytes and mode), `ls-files -s -v`,
`HEAD` and its parents, every ref, the stash list, the state files listed there, the sparse files
and keys, and the verdict class. git's marker refusals (rc 128) map to `OPERATION_IN_PROGRESS {
operation }`, "cannot rebase: You have unstaged changes" (rc 1) to `WORKING_TREE_DIRTY`, and both
are asserted through try/catch on `.data`. The pull rows normalise the peer URL in `FETCH_HEAD` and
in the merge message. The rows are the 260 cells minus the 8 not-expressible ones, minus the 20 the
merge-unmerged-refusal file already holds (st, cp, rv, mg, rb × `merge u3`, `merge ff`, both
pulls), minus the 12 F rows of the start-refresh file (the picks over cpr, mgr, rvr, seqr, seqn,
none): **220 rows**. The planner also drops any cell fold D's 17 rows already hold (the picks over
the stopped states, at most 14).

- 38 rows red today, green with commit 5d: `merge u3`/`merge ff` × rvr, rbr, rbar (6); pull merging
  × rvr, rbr, rbar (3); pull rebasing × rvr (1); `rebase` × rvr (1); `mv`, `set`, `disable` × mgr,
  cpr, rvr, seqr, rbr, rbar (18); `rebase` × cp, rv, mg, seq, mas (5, refusal kind); pull merging ×
  cpr, seqr and pull rebasing × rbr, rbar (4, the fetch first).
- 27 rows of edge M (`mv`, `set`, `disable` × st, am, cp, rv, mg, rb, seq, rba, mas): the 6 base rows
  (st, am) in commit 1b, the 21 under a marker in commit 5d, each red first. 5 rows of edge N
  (`rebase` × mgr, cpr, seqr; pull rebasing × cpr, seqr) in commit 5f, red first (R-1455). All 32
  match on the R-1455 spike, rebuilt fresh (the 2 pull rows with the peer URL normalised).
- 150 control rows, green before and after: `commit`, `add`, `reset --soft` everywhere; the
  markers git refuses; `am`, `BISECT_LOG`, seqn and asr under every command.

**Interop, the no-commit state** (`cherry-pick-interop.test.ts`, `revert-interop.test.ts`,
candidate 50; commit 5e). The none seed and the 40 cells of "The folded no-commit state". Each row
runs one no-commit run, alone or with one follower (`add c` first where it resolves), against git's
same steps (`commit` with `core.editor=true`), with the same comparison.

- 27 rows: 25 red today, 2 green (`commit({ message: 'given' })` after a clean single run).
- 13 cells held until their folds, not narrowed: 4 for edge L (a cherry-pick then
  `commit({ message: '' })`), written in commit 5g; 9 for the ledger entry "(sequencer)
  `sequencer/todo` names each commit by its full id" (the stopped multi-commit runs and their
  followers), written in commit 5h. All 13 match on the R-1455 spike (11 as probed with git's
  `--no-edit` follower, the 2 conflicted ones by the editor form the rows use).
- 1 row for the `-x` resume ledger entry: a `-x -n` sequence first refused on an unmerged index,
  then resolved and continued, which compares `MERGE_MSG`. It is pinned by the entry and is not
  re-run this round (red until 5e).
- The 5 F `-n` rows in `start-refresh-interop.test.ts` (cpr, mgr, rvr, seqr, none ×
  `cherry-pick -n u3`) move from held to commit 5e, red first.

Wall time: about 0.4 s per row on the dev machine (two process spawns, a copy, a dump). The policy
file's 220 rows take about 1.5 min in one file. The no-commit rows add about 15 s spread over two
files. Files run in parallel.

**Unit rows** (each condition in isolation; every refusal asserted on `.data` through try/catch):

| Suite | Given / When / Then |
|---|---|
| `repo-state.test.ts` | Given each `MarkerGuardedCommand` and each marker present alone, When `assertNoRefusingMarker` runs, Then it throws `OPERATION_IN_PROGRESS` with that operation exactly when the row names it (a parameterised sweep: 7 rows × 5 markers) |
| `repo-state.test.ts` | Given `MERGE_HEAD` and `CHERRY_PICK_HEAD` both present, When `'merge'` is checked, Then the refusal names `merge` (row order); Given an `am` and a rebase directory, When `'rebase'` is checked, Then it names `am` |
| `repo-state.test.ts` | Given no marker, When any command is checked, Then it returns; Given an empty row, When it is checked, Then no marker file is read (an in-memory file system with a failing `exists`) |
| `merge.test.ts` | Given a clean index and `REVERT_HEAD`, When a merge runs, Then it merges and `REVERT_HEAD` stays; Given a rebase in progress, Then the same |
| `pull.test.ts` | Given `CHERRY_PICK_HEAD`, When pull merges, Then it fetches, then throws `OPERATION_IN_PROGRESS { cherry-pick }`, and `FETCH_HEAD` is written |
| `rebase.test.ts` | Given `REVERT_HEAD`, When a rebase runs, Then it rebases; Given an unmerged entry and `CHERRY_PICK_HEAD`, Then it throws `WORKING_TREE_DIRTY`, not `OPERATION_IN_PROGRESS` |
| `mv.test.ts`, `sparse-checkout.test.ts` | Given `MERGE_HEAD` over a clean index, When the command runs, Then it runs (the existing "operation in progress" rows rewritten) |
| `replay-sequence.test.ts` | Given a fresh no-commit run that stops on its second of three commits, When it returns, Then `sequencer/` holds the stopped commit and the third, `opts` holds `no-commit = true`, and `MERGE_MSG` holds the stopped commit's message with the conflict block; Given a clean multi-commit run, Then no `sequencer/` is written and `MERGE_MSG` holds the last message |
| `cherry-pick.test.ts` | Given `recordOrigin`, When a clean no-commit pick runs, Then `MERGE_MSG` ends with the footer and one newline |
| `revert.test.ts` | Given a clean no-commit revert, When it returns, Then `REVERT_HEAD` names the reverted commit and `revert.continue` commits the draft |
| `cherry-pick.test.ts` | Given the `sequencer/` a conflicted no-commit sequence left and the conflict staged, When a no-commit sequence runs, Then it throws `OPERATION_IN_PROGRESS { cherry-pick }` (it returned); When a committing sequence runs, Then the same (it threw `WORKING_TREE_DIRTY`) |

### R-1455 rows

**Interop, the unmerged index writers** (`unmerged-index-writers-interop.test.ts`, R-1462;
commits 1b and 1c). Seed: `seed3.sh`'s states st, stk, sts and stx, built with real git, each copy
refreshed with real git in both twins after the copy, plus a bare
peer behind `backendTransport` for `submodule add`. Each row compares every work-tree file,
`ls-files -s -v`, refs, the state files and the sparse files and keys, and the verdict class; the
refusal is asserted on `.data` through try/catch.

- Red today, green with 1b (17): `mv keep keep2` × st, sts, stx; `mv dir dir2` × st; `mv c c2` and
  `mv other other2` (refuse `MV_SOURCE_CONFLICTED`); `mv -k c c2`, `mv -k other other2`; `set`,
  `disable` × st; `set other`, `add other`, `reapply`, `disable` × sts; `set`, `set other`,
  `disable` × stx; `submodule add` × st (the `.gitmodules` URL normalised).
- Red in 1c until its source change: the `unmerged` assertion added to the 9 sparse rows above
  (asserted on the result, not on display); no new row.
- The unrefreshed twins of `set` × st and `set other` × sts are rows of commit 5i, in the edge O file
  with the other 11 held cells (R-1465), not narrowed (D-11).
- Controls, green before and after (13): `add`, `add` with `all`, `rm`, `rm --cached`, `reset` mixed
  and hard, `checkout` paths from the index and from `HEAD`, `status`; the refusals of `stash
  push`, `checkout ff`, `commit`, `reset --soft`.

**Interop, the rebase marker clearing** (policy file, R-1456 and R-1462; commit 5f). The policy
seed's none, mgr, cpr, rvr, seqr and a leftover `SQUASH_MSG` state, × a clean rebase, up to date, an
empty todo, a stop, the stop then `abort`, the stop then `add` and `continue`, `interactive` picks:
42 rows, 12 red today on the R-1454 spike; the 3 clean-rebase rows over mgr, cpr and seqr are edge
N's rows above, which the 2 pull rows join: 39 new rows. The 5 all-drop rows are held for edge P and
are commit 5j's rows, not narrowed (D-11).

**Interop, the commit draft and the todo ids** (cherry-pick and revert files, R-1457; commits 5g,
5h). The 13 held rows above, plus: a hand-written `MERGE_MSG` with a staged change, then
`commit({ message: '' })` and `{ message: 'given' }`; a clean `merge --squash` (`SQUASH_MSG` and
`MERGE_MSG`), then the same two (4 rows, against `git commit` with `core.editor=true` and `-m`);
`cherry-pick x u3` stopped under `core.abbrev` 12, 4 and `no`, comparing `sequencer/todo` (3 rows).

**Measurement of the todo abbreviation (R-1461; commit 5h).** Before 5h's gates: a packed
repository with 1,000 commits and a few loose objects, a cherry-pick of the 1,000 stopped on its
first, so `writeSequencerTodo` writes 999 lines. Count, with and without the change, the object-store
reads one write makes (loose fan-out directory reads and pack index opens, through a counting
`FileSystem` in a scratch script) and time the write. The change states both numbers. If the count
grows with the number of lines by a read of the store per line (a loose-directory listing or a pack
index open per line, beyond the fan-out lookup), a bench pair is added in `test/bench/cherry-pick.bench.ts`:
the 999-line write, a floor twin writing full ids, a defect twin scanning the store per line (D-7).

**Unit rows:**

| Suite | Given / When / Then |
|---|---|
| `stage-zero-rewrite.test.ts` | Given an index with `c` at stages 1, 2, 3, When the rewrite returns the merged entries unchanged, Then the three stages follow in the result; Given the rewrite returns a stage-0 `c`, Then `c`'s stages are gone (resolution); Given the rewrite drops a merged path, Then only that path goes |
| `stage-zero-rewrite.properties.test.ts` | For any index and any rewrite of its merged entries: every unmerged entry whose path the result does not hold at stage 0 is in the output, once; no unmerged entry of a resolved path is; the merged output is the rewrite's, unchanged |
| `mv.test.ts` | Given an unmerged path beside the source, When `mv` runs, Then the stages stay; Given an unmerged source, Then it throws `MV_SOURCE_CONFLICTED` with source and destination; Given `skipErrors`, Then it is skipped `'conflicted'`; Given a directory holding an unmerged member and `skipErrors`, Then the directory moves and the member's stages stay at the old path |
| `apply-sparse-checkout.test.ts`, `sparse-checkout.test.ts` | Given an unmerged path inside and one outside the patterns, When each verb runs, Then both keep their stages, no skip-worktree bit, their files, and `unmerged` names them; Given none, Then `unmerged` is absent |
| `submodule.test.ts` | Given an unmerged path, When `submodule add` stages, Then its stages stay; Given an unmerged `.gitmodules`, Then the new stage-0 entry resolves it |
| `rebase.test.ts` | Given a leftover `MERGE_HEAD`, `CHERRY_PICK_HEAD` and `MERGE_MSG`, When a pick runs (clean; stopped), Then the three are gone and `MERGE_MODE` stays; Given a todo of drops only, an empty todo, an up-to-date rebase, Then every marker stays; Given the stop is resolved, When `continue` commits, Then the commit has one parent |
| `commit.test.ts` | Given `MERGE_MSG` and no marker, When `commit({ message: '' })` runs, Then the commit takes it, the hook source is `merge`, and `MERGE_MSG` is removed; Given `SQUASH_MSG` too, Then it is prepended; Given neither, Then `EMPTY_COMMIT_MESSAGE` as today |
| `sequencer-state.test.ts` | Given full ids, When `writeSequencerTodo` writes, Then each line holds `abbreviateObjectId`'s abbreviation (a scripted rival forcing a longer prefix; `core.abbrev` set); When the file is read back, Then the full ids return |

### R-1463 rows

**Interop, the sparse up-to-date judgement** (`sparse-checkout-uptodate-interop.test.ts`, R-1465;
commit 5i). Seeds built with real git: `full`, `wide` (cone `dir other`), `nwide` (non-cone
`/dir/ /other/`), `narrow` (cone `dir`), `wideb` (a branch `ff` and cone `dir other`), and the
`seed3.sh` states of the held cells. Each row copies a seed for both tools, waits one second,
refreshes both copies with real git, prepares `other/o2` the same way in both (as `ocell.sh` does),
runs one verb, and compares every work-tree file (bytes and mode), `ls-files -s -v`, refs, the state
files, the sparse files and keys, and the verdict; `retained` is asserted to name the paths git's
warning names (R-249: rebuilt, not compared as text).

- 70 matrix rows: 28 red (the 20 drifted and the 8 forged cells; the forged rows assert the
  removal, R-1464), 42 green. The 10 cells of edges Q and R are held at 5i and written by the
  R-1467 commits: 4 at 5k, 4 at 5l, 2 at 5m ("R-1467 rows").
- 8 lesson-038 guards (checkout, merge fast-forward, `reset --hard`, cherry-pick over a hand-narrowed
  pattern file × fresh and touched), green; fixed dates on both sides.
- The 13 held cells (`set dir` over none, st, am, cp, rv, mg, rb, seq, rba, mas, mgr, cpr on
  unrefreshed copies; `set other` over sts), red: on main 4 remove `other/o2` and 9 refuse a marker.

91 rows, 41 red.

**Interop, the kept `AUTO_MERGE`** (policy file, R-1462; commit 5j). The policy seed plus aml (a
stopped merge, `checkout HEAD -- c`, its `MERGE_HEAD`, `MERGE_MODE` and `MERGE_MSG` removed). The
all-drop todo × mgr, cpr, rvr, seqr, sqr, aml (6, red); drop then pick, the empty interactive todo
and a stop then `skip` × the same 6 states (18, green); the 9 other removers over aml (green). 33
rows, 6 red.

**Unit rows:**

| Suite | Given / When / Then |
|---|---|
| `verify-uptodate.test.ts` | Given an entry whose stat matches and is not racy, When the judge runs, Then up to date with no read; Given a touched file, Then not up to date; Given a racy entry with equal bytes, Then up to date after one content read; Given changed bytes under matching stat, Then up to date (git's outcome); Given the executable bit changed under a trusted `core.fileMode`, Then not up to date |
| `apply-sparse-checkout.test.ts` | Given a clean file leaving the patterns whose mtime drifted, When `set` runs, Then it stays, without the bit, in `retained`; Given its stat fresh, Then it is removed and flagged; Given `force`, Then it is removed; Given a gitlink and a directory, Then today's verdicts |
| `rebase.test.ts` | Given a leftover `AUTO_MERGE`, When an interactive todo of drops only runs, Then `AUTO_MERGE` stays; When a drop precedes a pick, Then the pick removes it |

### R-1467 rows

**Interop, what a sparse verb does to an entry it flags out and to its directory**
(`sparse-checkout-flag-out-interop.test.ts`, candidate 58; commits 5k, 5l, 5m). Seeds built with real
git as `qseed.sh` builds them: `full`, `wide` (cone `dir other deep`), `nwide` (non-cone `/dir/
/other/ /deep/`), `narrow` (cone `dir`), `narrowau` and `nnarrowau` (`other/o2` marked
assume-unchanged, then narrowed by git, cone and non-cone); the nested repository is built once in
the seed and copied, so both copies hold the same `.git`. Each row copies a seed for both tools,
waits one second, refreshes both with real git, prepares the state in both (as `qcell.sh` does),
runs one verb, and compares every work-tree path with empty directories (`D` lines, as `dump.sh`),
`ls-files -s -v`, the stat observables (`statobs.sh`), the raw `ce_flags` (`flagobs.sh`), refs,
state files, the sparse files and the verdict; `retained` and `untrackedDirectories` are asserted to
name the paths git's warnings name (R-249: rebuilt, not compared as text).

- 5k: 36 leaving rows (9 states × 4 verbs), 8 entering rows (untracked same bytes × 8 verbs), and
  the `reset --mixed` guard of lesson 038; 42 red, 3 green. The 8 entering-absent cells (edge S)
  and the 7 other lesson-038 cells (edge T) are held here and written by 5n and 13 ("R-1473 rows").
- 5l: 12 rows (`deleted`, `deepdel`, assume-unchanged absent × 4 verbs), red.
- 5m: 102 rows: the 19 other `q1` states × 4 verbs (76), the narrow `deep/` cells (20), the
  non-cone `trackedign` cells (2) and the untracked symlink × 4; 56 red (the 42 cleanup cells, the 14 cone report cells). The cone
  `trackedign` cells (edge U, 2) and the `expmod` cells (edge V, 4) are held here and written by 14
  and 5o ("R-1473 rows").
- The up-to-date file's 10 held rows: 4 at 5k, 4 at 5l, 2 at 5m, each red first.

159 rows in the new file, 110 red; 10 rows in the up-to-date file, red.

**Unit rows:**

| Suite | Given / When / Then |
|---|---|
| `index-entry.test.ts` | Given an entry with assume-unchanged, intent-to-add and stat data, When `withSkipWorktree` runs, Then only the skip-worktree bit changes; Given an entry already flagged, Then the same entry is returned |
| `apply-sparse-checkout.test.ts` | Given a clean assume-unchanged file leaving the patterns, When `set` runs, Then its entry keeps the bit and its stat data; Given an absent file with no bit leaving them, Then its emptied directory and parents are removed; Given an absent file with the bit, Then nothing is pruned; Given a lossy absent entry, Then nothing is pruned; Given cone patterns and a directory outside the cone holding only ignored content, Then it is removed; holding an untracked file, a symlink or a nested repository, Then it is kept and listed; Given an unmerged entry, Then nothing is cleaned; Given non-cone patterns or `disable`, Then nothing is cleaned; Given a directory whose entries are not all flagged (a retained file), Then it is not a candidate; Given the candidate path is a file, Then it is left |
| `cone.test.ts` | Given a cone spec, When `coneDirectoryMatcher` asks about a recursive directory, a parent, a child of a recursive directory and an outside directory, Then in, in, in, out; Given `ignoreCase`, Then case folds |
| `cone.properties.test.ts` | For every cone spec and directory `d`, `coneDirectoryMatcher(spec)(d)` equals `coneMatcher(spec)(d + '/f')` (the directory rule is the file rule of its children) |
| `sparse-checkout.test.ts` | Given cone `set`, `add` and `reapply`, Then `inConeDirectory` is passed; Given non-cone, a degraded cone file or `disable`, Then it is not; Given kept directories, Then `untrackedDirectories` is on the result, else absent |

### R-1473 rows

**Interop, in the flag-out file** (R-1470's file; seeds as `qseed3.sh` builds them, `qseed.sh` plus
`nnarrow`; the `l` seed as `lseed.sh` builds it; the same comparison as the R-1467 rows):

- 5n: 24 rows, `narrowau` and `nnarrowau` × `absent`, untracked other bytes, a blocking file × the 4
  entering verbs; 8 red.
- 5o: 32 rows, the four `exp*` states × `set` and `reapply`, cone and non-cone, and the two `nexp*`
  states × `add`, `disable`, a wider `set`, `reapply`, cone and non-cone; 18 red. The 3 data-loss
  rows assert git's removal and that no object holds the bytes (answer A) or the kept directory
  (answer B).
- 13: 14 rows, the `l` seed × `checkout`, `reset --hard`, fast-forward `merge`, `pull`, `stash
  push`, `stash apply`, `stash pop`, `rebase`, clean `cherry-pick`, `revert`, the stopped
  `cherry-pick` and `merge`, and the two changed-path guards; 11 red (the pull row, through the
  harness's pull fixture, red by trace).
- 14: the 2 held cone `trackedign` rows, red.

**Interop, the skip-worktree `.gitignore`** (`skip-worktree-gitignore-interop.test.ts`, candidate
65; commit 14). Seed as `useed.sh` builds it; each row copies it, prepares one of the 5 states and
runs one of the 8 commands in both tools, and compares every work-tree path, `ls-files -s -v`, the
stat observables, refs, the stash list, state files and the verdict; the returned `untracked`,
`ignored` and `added` lists are asserted against git's listing rebuilt from its porcelain (R-249).
40 rows, 8 red.

**Commit 12** gains 4 rows (`kabsau`, `kpresau` × `stash apply`, `stash pop`), red first.

**Unit rows:**

| Suite | Given / When / Then |
|---|---|
| `apply-sparse-checkout.test.ts` | Given an absent flagged file with assume-unchanged entering the patterns, When `add` writes it, Then its entry keeps the bit and takes the written stat; Given an entry that already carries the bit outside the patterns and present, When `set` runs, Then it is not deleted, not retained, and its entry is unchanged; Given it absent, Then the same |
| `index-entry.test.ts` | Given a held entry with the same id and mode, When `flaggedOutEntry` runs, Then the held entry with the bit; Given another id, Then a zeroed entry; Given another mode, Then a zeroed entry; Given no held entry, Then a zeroed entry |
| `flag-out.test.ts` | Given an index with a stage-0 and an unmerged entry at two paths, When `flagOutAgainst` flags each, Then only the stage-0 one is a donor |
| `materialize-tree.test.ts`, `apply-merge-to-worktree.test.ts`, `sparse-movers.test.ts` | Given an excluded unchanged path with assume-unchanged and stat data, When the writer flags it out, Then the entry keeps both |
| `read-gitignore.test.ts` | Given entries with a flagged stage-0 `.gitignore`, an unflagged one, an unmerged one and a nested one, When `skippedGitignoreIds` runs, Then the flagged stage-0 paths only; Given a blob above the cap, When `readGitignoreBlob` runs, Then `GITIGNORE_FILE_TOO_LARGE`; Given a missing blob, Then `undefined` |
| `ignore-evaluator.test.ts` | Given a flagged `.gitignore` absent from disk, When a directory's rules load, Then the blob's rules; Given it present, Then the disk's; Given an unflagged absent one, Then none; Given an index passed in, Then the index is not read; Given none passed and no index file, Then no rules and no error |

### R-1479 rows

**Interop, in the flag-out file** (commit 15; R-1470's file, its twin fixtures in
`test/integration/sparse-checkout-twin-fixtures.ts`, seeds `full`, `wide`, `nonConeWide`; the same
comparison as the R-1473 rows: exit, `resolved`, `sparseReport` = `gitReport`, `flagOutState(tsgit)`
= `flagOutState(git)`). `flagOutState` reads flags through git, whose read clears the bit of a
present file once sparse is on, so it cannot see the on-disk bit. Each row also asserts
`rawBits(tsgit)` = `rawBits(git)`: a new helper in the fixture module, the lines of
`git -c sparse.expectFilesOutsideOfPatterns=true ls-files -v` (the config turns git's read clear
off; pinned: it prints `S` where plain `ls-files -v` prints `H`). It is asserted by these rows only,
so no earlier row changes. New `STATES` (`O2` is `other/o2`; each starts with the bit set by hand):

| State | Steps |
|---|---|
| `handFlagged` | `update-index --skip-worktree other/o2` |
| `handFlaggedTouched` | the bit; `utimes(O2, DRIFT_DATE)` |
| `handFlaggedRewritten` | the bit; wait past the second; write `o2\n` |
| `handFlaggedModified` | the bit; write `modified\n` |
| `handFlaggedForged` | `core.checkStat minimal`; the bit; write `O2\n` with `O2`'s mtime restored |
| `handFlaggedInside` | `update-index --skip-worktree dir/d`; write `modified\n` to `dir/d` |

Rows (16):

| Rows | red at commit 14 |
|---|---|
| `full` × `handFlagged`, `handFlaggedTouched`, `handFlaggedRewritten`, `handFlaggedModified`, `handFlaggedForged` × `setNonCone` (5) | red: tsgit removes the clean and the forged file, or retains the others with the bit cleared on disk; git keeps each with the bit |
| `full` × `handFlaggedTouched`, `handFlaggedRewritten`, `handFlaggedModified` × `setCone` (3) | red: tsgit keeps `other/`, `retained`; git removes `other/` |
| `full` × `handFlagged`, `handFlaggedForged` × `setCone` (2) | GUARD: `other/` removed in both |
| `full` × `handFlaggedInside` × `setCone`, `setNonCone` (2) | GUARD: the bit cleared, not written, in both |
| `wide` × `handFlagged`, `handFlaggedModified` × `setCone`; `nonConeWide` × the same × `setNonCone` (4) | GUARD: sparse already on, the read clears the bit, R-1464 decides, in both |

8 red, 8 GUARD. The data-loss row (`full` × `handFlaggedModified` × `setCone`) and the forged cone
row also assert that no object holds the bytes in either copy (`git hash-object --stdin`, no `-w`;
`git cat-file -e` exits non-zero), as 5o's rows do (answer A of candidate 68; under answer B the
modified row asserts git's removal as a recorded divergence and tsgit's kept directory).

**Unit rows:**

| Suite | Given / When / Then |
|---|---|
| `clear-skip-worktree-from-present-files.test.ts` | Given a present flagged file, When `clearSkipWorktreeFromPresentFilesUnder` runs with sparse disabled, Then the bit stays; with sparse enabled, Then it is cleared; with sparse enabled and the expect config, Then it stays |
| `apply-sparse-checkout.test.ts` | Given sparse enabled on disk and a present flagged clean file outside the patterns, When `applySparseCheckout` runs with a start config that is disabled, Then the file stays, `retained` is empty and its entry is unchanged; Given no start config, Then the bit is cleared and the file removed (today's path) |
| `sparse-checkout.test.ts` | Given sparse off and a present hand-flagged clean file outside the new patterns, When `set` runs non-cone, Then the file stays and the raw index keeps the bit (`readRawIndex`); Given sparse already on, Then it is removed; Given sparse off, cone `set` and a modified hand-flagged file alone in its directory, Then the directory is removed (answer A of candidate 68) |

### Interop file ledger (whole change)

| File | Rows | Commits that write them |
|---|---|---|
| `merge-conflict-over-ignored-directory-interop.test.ts` | 129 | 1 |
| `merge-conflict-over-ignored-directory-replays-interop.test.ts` | 204 | 1 |
| `merge-conflict-over-ignored-directory-rebases-interop.test.ts` | 172 | 1 (171), 4 (1) |
| `merge-unmerged-refusal-interop.test.ts` | 72 | 1a |
| `unmerged-index-writers-interop.test.ts` | 30 | 1b (30); 1c adds an assertion to 9 |
| `carried-attributes-interop.test.ts` | 188 | 3 |
| `clean-work-tree-refresh-interop.test.ts` | 33 | 4 |
| `start-refresh-interop.test.ts` | 80 | 5 (30), 5a (17), 5b (6), 5c (18), 5e (5), 8 (4) |
| `pending-marker-policy-interop.test.ts` | 292 | 1b (6), 5d (209), 5f (5 + 39), 5j (33) |
| `cherry-pick-interop.test.ts`, `revert-interop.test.ts` | 48 | 5e (28), 5g (8), 5h (12) |
| `sparse-checkout-uptodate-interop.test.ts` | 101 | 5i (91), 5k (4), 5l (4), 5m (2) |
| `sparse-checkout-flag-out-interop.test.ts` | 247 | 5k (45), 5l (12), 5m (102), 5n (24), 5o (32), 13 (14), 14 (2), 15 (16) |
| `skip-worktree-gitignore-interop.test.ts` | 40 | 14 |
| `merge-octopus-interop.test.ts` | 24 | 6 (12), 6a (12) |
| `rebase-merges-interop.test.ts` | 2 | 6 (1), 6a (1) |
| `merge-conflict-stop-stat-interop.test.ts` | 13 | 8 |
| `check-out-skipped-changes-interop.test.ts` | 174 | 9 (61), 10 (33), 11 (36), 12 (44) |

1,849 new rows. The R-1446 recreated-merge rows, if the planner adds any beyond the two above, are
counted in 6a.

### Gates

- **Mutation:** one narrowed bucket at concurrency 1: `write-working-tree-file.ts`,
  `clean-work-tree.ts`, `refresh-index.ts` (R-1411) and `materialize-tree.ts`, the last limited to
  the lines of `checkoutDirection` and its call in `materializeTreeJudging`, and
  `check-out-skipped-changes.ts` (R-1417), each against its eponymous suites
  (`materialize-tree*.test.ts` for `materialize-tree.ts`, `check-out-skipped-changes.test.ts` for
  the last). The side copy adds `stash.ts`, limited to `settleCleanIndex`, the clean arm of
  `settleIndex`, the `applied` arm of `reportApply` and the return of `stashPop`, against
  `stash*.test.ts`. `check-out-skipped-changes.ts` stays whole, against its eponymous suite. The
  bit folds add, in the same bucket, `stash.ts` limited further to `applyUnderLock`,
  `withoutSkipOnStaged`, the `would-overwrite` arm of `settleIndex` and `keepingUnchanged`, and
  `apply-merge-to-worktree.ts` limited to `materialiseConflict` and `keepingSkipWorktree`, against
  `apply-merge-to-worktree*.test.ts`. The stat fold adds, in the same bucket,
  `stat-conflict-index.ts` whole against `stat-conflict-index.test.ts`, and
  `merge-worktree-write.ts` limited to `writeConflictingWorkingTree`'s returned set and
  `withConflictStopStatData`, against `merge.test.ts` and `octopus-worktree.test.ts`. `merge.ts`
  and `octopus-worktree.ts` are limited to the lines that hand the written set and the index to
  the helper, against the same two suites.
  The start refresh adds `refresh-index.ts` (already in the bucket, now with
  `refreshIndexIfChanged` and `commitIfRefreshed`), `replay-sequence.ts` limited to
  `openReplayRun` against `replay-sequence.test.ts`, `stash.ts` limited further to
  `classifyEntry` and `snapshotLocalChanges`, and `merge-worktree-write.ts` limited further to
  `attemptNonConflictTree`, with `merge.ts` limited to the `basis` hand-off in `fastForward`,
  `fastForwardOrSquash` and `attemptMaterialiseAndApply`, against `merge.test.ts` and
  `refresh-index.test.ts`. The octopus labels add `octopus-merge.ts` limited to `mergeOneFile`
  `unpackedFileLabels` and `drawDistinct`, against `octopus-merge.test.ts`; `stage-temp-file.ts` only
  changes an `export`, so its own suite stays as is. The R-1441 folds add `replay-sequence.ts`
  limited further to the new lines of `openReplayRun` and `assertNoSequenceInProgress`, against
  `replay-sequence.test.ts`, `cherry-pick.test.ts` and `revert.test.ts`; `reset.ts` limited to
  `rebuildIndexFromCommit` and `commitRefreshed`, against `reset.test.ts`; and `octopus-merge.ts`
  limited further to the add/add arm and `storeHoldsEmptyBlob`, against `octopus-merge.test.ts`.
  The R-1448 folds add `merge.ts` limited to the guard line in `computeMerge`, against
  `merge.test.ts`; `pull.ts` limited to `planPull`, against `pull.test.ts`; `replay-sequence.ts`
  limited further to `openReplayRun` and the stop-state helper, against `replay-sequence.test.ts`,
  `cherry-pick.test.ts` and `revert.test.ts`; `cherry-pick.ts` and `revert.ts` limited to the
  committed arm of the run loop and the closing `clearSequencer`, against their eponymous suites.
  The R-1454 folds add `primitives/internal/repo-state.ts` limited to `REFUSING_MARKERS`,
  `MARKER_PRESENT` and `assertNoRefusingMarker`, against `repo-state.test.ts`; the one call line
  in each of `merge.ts`, `pull.ts`, `rebase.ts`, `add.ts`, `mv.ts`, `sparse-checkout.ts` and
  `replay-sequence.ts`, against their eponymous suites; `replay-sequence.ts` limited further to
  `runNoCommitReplay`, `resumeNoCommitReplay` and their shared body, against
  `replay-sequence.test.ts`, `cherry-pick.test.ts` and `revert.test.ts`; `cherry-pick.ts` and
  `revert.ts` limited further to `writeNoCommitMarkers`, `noCommitDraft` and the no-commit call
  of the run.
  The R-1455 folds add `domain/git-index/stage-zero-rewrite.ts` whole against its example and
  property suites; `mv.ts` limited to `readIndexForMove`, `classifySource`, the conflicted test in
  `validateMove` and the commit line of `executePlan`, against `mv.test.ts`;
  `apply-sparse-checkout.ts` limited to `applySparseCheckout`, against its eponymous suite and
  `sparse-checkout.test.ts`; `submodule.ts` limited to `stageSubmodule`, against `submodule.test.ts`;
  `merge-state.ts` limited to `clearLeftoverPickState` and its two call lines in `rebase.ts`, against
  `rebase.test.ts`; `commit.ts` limited to the draft lines, against `commit.test.ts`;
  `sequencer-state.ts` limited to `writeSequencerTodo`, against `sequencer-state.test.ts`;
  `domain/error.ts` limited to the `MV_SOURCE_CONFLICTED` constructor, against `mv.test.ts`;
  `sparse-checkout.ts` limited to the `unmerged` hand-off, against `sparse-checkout.test.ts`.
  The R-1463 folds add `verify-uptodate.ts` limited to `createUptodateJudge`, against
  `verify-uptodate.test.ts`; `apply-sparse-checkout.ts` limited further to `partition` and
  `isDirtyEntry`, against its eponymous suite; `rebase.ts` limited to the first lines of
  `replayInstruction`, against `rebase.test.ts`. The R-1467 folds add `index-entry.ts` limited to
  `withSkipWorktree`, against `index-entry.test.ts`; `apply-sparse-checkout.ts` limited further to
  `assembleEntries`, the prune call, `cleanSparseDirectories` and its helpers, against its eponymous
  suite; `cone.ts` limited to `coneDirectoryMatcher`, against `cone.test.ts`; `sparse-checkout.ts`
  limited to the `inConeDirectory` and `untrackedDirectories` hand-offs, against
  `sparse-checkout.test.ts`. The R-1473 folds add `apply-sparse-checkout.ts` limited further to
  `enteringEntry` and the `alreadyFlagged` arm of `partition`; `index-entry.ts` limited to
  `flaggedOutEntry`, against `index-entry.test.ts`; `flag-out.ts`, against `flag-out.test.ts`;
  `materialize-tree.ts` limited to `assembleIndexEntries`, `apply-merge-to-worktree.ts` to
  `buildUnmergedIndex`, `sparse-movers.ts` to `withRetiredSkipped`, against their eponymous suites;
  `read-gitignore.ts` limited to `skippedGitignoreIds` and `readGitignoreBlob`, against
  `read-gitignore.test.ts`; `ignore-evaluator.ts` limited to `buildIgnoreEvaluator`, against
  `ignore-evaluator.test.ts`. The R-1479 fold adds `clear-skip-worktree-from-present-files.ts`
  limited to `clearSkipWorktreeFromPresentFiles` and `clearSkipWorktreeFromPresentFilesUnder`,
  against `clear-skip-worktree-from-present-files.test.ts`; `apply-sparse-checkout.ts` limited
  further to `readIndexUnder`, against its eponymous suite; `sparse-checkout.ts` limited further to
  the `startConfig` hand-offs in `applyAndPersist`, `sparseCheckoutSet` and `sparseCheckoutAdd`,
  against `sparse-checkout.test.ts`. The commit 1a guard helper
  (`clean-work-tree.ts`, `assertNoUnmergedEntries`) is already in the bucket.
- **Bench pairs (D-7):** R-1434's pair for the stat fold (a stop writing many files, its floor
  twin, its defect twin) in `test/bench/merge.bench.ts`. R-1438's two pairs: the fast-forward
  pair in `merge.bench.ts` and the clean cherry-pick pair in a new `cherry-pick.bench.ts`, each with a floor twin (today's command plus a bare `lstat` per index
  entry) and a defect twin (a second refresh pass), measured before the gates are set. The true
  merge gets none: its `lstat` count is unchanged (3,020 on 3,006 entries before and after).
  R-1443: the mixed-reset pair in a new `reset.bench.ts`, same
  shape. The unmerged-files refusal adds one index read per run (D-7's counter-case R-1410) and
  the add/add arm one object probe per add/add path: no bench row for either. The R-1448 guard
  adds one index read per merge and per pull run, and the leftover-marker fix removes fold D's:
  D-7's counter-case R-1410, no bench row. The marker policy reads at most two marker files per
  run, where today's check reads four, and none for an empty row; the no-commit state writes one
  to three small files per run: once per command run, no per-entry work, D-7's counter-case
  R-1410, no bench row. The stage-preserving rewrite makes one filter and one set over the index
  where the writers already make passes of the same size: no bench row (R-1416's case). The
  rebase marker clearing and the commit draft read or remove one to three small files per run: no
  bench row (R-1410). The todo abbreviation: no bench row unless its measurement shows a store scan
  per line (R-1461). The sparse up-to-date judgement removes a read and a hash per clean file
  leaving the patterns (300 to 0 measured) and keeps the `lstat`: no bench row. The kept
  `AUTO_MERGE` moves one call: no bench row.
  Hand-verify each survivor and timeout over the full covering set. A survivor on
  `removeHiddenDirectories` follows R-1407.
- **Property tests:** none. No parser, decoder, matcher or serializer is touched. The round-trip and
  grammar lenses do not apply to an occupant-clearing step, an index write-back, the choice of
  which index entries feed the attribute lookup, or the choice of which store a provider reads
  first: none has a grammar of its own. The attributes parser and matcher, which have property
  suites, are not edited. The side copy's name has a small grammar, but it comes from
  `stageTempFile`, which is reused unchanged and has its own example suite. The round-trip lens
  fails: nothing in `src/` parses the name back. The generator lens fails too: the only input is
  the path, which goes through as given. The interop helper `withSideCopiesNamed` is test code.
  No property sibling. The octopus labels' name has the same grammar and the same source
  (`randomSuffix`, reused unchanged, covered by `stage-temp-file.test.ts`). Nothing parses a label
  back (round-trip lens fails), and its only input is the random source, which the interop helper
  checks on every row (generator lens adds nothing a scripted `Math.random` row does not). No
  property sibling.
- **Property tests, R-1455:** `rewriteStageZero` is a small aggregator over arbitrary index lists
  (the invariant lens of `.claude/workflow/property-testing.md`): a property sibling proves that no
  unmerged entry is lost unless its path is resolved, and that the merged output is passed through.
  The abbreviation reuses `abbreviateObjectId` unchanged, with its own suites; nothing new parses or
  serialises an id (round-trip lens fails: `resolveOidPrefix` is reused), so no new property sibling
  there.
- **Coverage:** every new branch is reached by an example row above: directory, other occupant and
  absent in the writer; refreshed, racy, nothing to write and no lock in the write-back. The
  attributes fix adds no branch; its carried and empty-carried cases are both reached (the rows
  above, and every existing row with no `headTree`). The skipped-changes fix adds no branch; both
  arms of `firstOf` under `worktree-first` (a work-tree copy, none) are reached by its unit rows.
  The side copy's branches (sparse on and off, `lstat` present, `FILE_NOT_FOUND` and another
  failure, an empty and a non-empty `movedAside` in `reportApply` and `stashPop`) are each reached
  by a unit row above. The bit folds' branches (sparse on and off, a flagged set empty and not,
  `unflagged` true and false, a donor absent, equal and changed in `keepingUnchanged`) are each
  reached by a unit row above, the absent donor by the existing `restoreIndex` rows. The stat
  fold's branches (written or not, a prior entry absent, equal or changed, an excluded and an
  escaped path left out of the written set) are each reached by a unit row above. No branch is
  reached only by a property test. The start refresh's branches (refreshed or not, the lock held
  or taken, `basis` refreshed or as written, a `refreshed` entry present or not in `classifyEntry`)
  are each reached by a unit row above. The octopus labels add one branch, the redraw, reached by
  its scripted rows. The unmerged-files refusal's branches (unmerged or not, a sequence or not, a
  `sequencer/todo` present or absent, its first command `pick` or `revert`), the mixed reset's (a
  work tree or none) and the add/add arm's (a base or none, the empty blob present or absent) are
  each reached by a unit row above. None of the three touches a parser, decoder, matcher or
  serializer: no property sibling. The R-1448 folds add no branch in `computeMerge` or
  `planPull` (one call each; both outcomes of `assertNoUnmergedEntries` are reached by the unit
  rows); `openReplayRun` loses fold D's `unmerged` branch, and the committed arm and the closing
  `multiPick` test (a sequence or a single pick) are each reached by a unit row above. No parser,
  decoder, matcher or serializer: no property sibling. The R-1454 folds: the policy table is a
  small aggregator (lens 2 of `.claude/workflow/property-testing.md`: a row of markers reduced to a
  verdict), but its inputs are a small enum, 7 commands × 5 markers, which the document's
  exclusion sends to a parameterised example sweep: the unit sweep above covers all 35 pairs,
  so no property sibling. Lenses 1, 3 and 4 fail: nothing is parsed, compiled or serialised. The
  no-commit draft is a string the existing `appendCherryPickOrigin` builds (no parser), and the
  `sequencer/` writers are reused unchanged. Every new branch (a row empty or not, a marker found
  or not, the stop or the clean end of a fresh no-commit run, `recordOrigin` on or off) is reached
  by a unit row above. The R-1455 branches (a path resolved or not in `rewriteStageZero`; an
unmerged source, file or directory, with and without `skipErrors`; an empty and a non-empty
`unmerged`; a pick, a drop-only and an empty todo; `MERGE_MSG` present or not; an abbreviation that
needs a longer prefix) are each reached by a unit row above. The R-1463 branches (stat clean or not,
racy or not, the mode test; a drop before or after the call) are each reached by a unit row above;
no parser or matcher is touched, so no property sibling. The R-1467 branches (flagged or not;
absent, flagged before, lossy; cone or not, unmerged or not, all flagged or not, a directory or
not, untracked, ignored, symlink, nested repository) are each reached by a unit row above. The new
`coneDirectoryMatcher` is a matcher, so it gets one property in `cone.properties.test.ts`
(consistency with `coneMatcher`). The R-1473 branches (written or not; flagged before or not; a
held entry or none, the same id or not, the same mode or not, stage 0 or not; a `.gitignore` on disk
or not, flagged or not, stage 0 or not, the index passed or read, missing or capped) are each
reached by a unit row above. No matcher or parser changes, so no property sibling. The R-1479
branches (a start config or none; enabled or not; the expect config or not) are each reached by a
unit row in "R-1479 rows"; no parser or matcher, so no property sibling.

## Out of scope

- **The rewind leaves a file the failed wave added** (merge, R-1363), **and the replays have no
  rewind.** The proof is the half-way table, but only with this trigger, which the fix removes.
  Whether git leaves the same residue after an I/O failure part-way is unpinned. One line to
  prove it: make a directory the merge writes into `chmod 555` in both twins, run each command,
  compare `stopState`.
- **The wording of git's refusal** ("Updating the following directories would lose untracked
  files in them") is display (R-249). The data (`untracked: ['q']`) already matches.
- **The sibling attribute providers** are no longer a hunch: each was probed (the table "Sibling
  attribute providers"). `checkOutSkippedChanges` is folded (R-1417); the untracked restore, the
  content merger's `merge=union` and `conflict-marker-size`, `-X renormalize` and the path restore
  already match git and get no fix and no new row.
- **`p.stash.<random>`**: folded (R-1421, "The folded side copy"). The ledger entry for the
  present-file case at `docs/known-divergences.md:641` is removed by the documentation phase once
  the fix lands.
- **The skip-worktree bit after a conflicted stash apply** and **after `stash apply --index`**:
  folded (R-1428, "The folded conflict-stop bit" and "The folded `--index` bit"). Once the fixes
  land, the documentation phase removes the ledger entry 32.85 (`docs/known-divergences.md`,
  `stash apply --index` …), which the `--index` fold answers and closes, together with the
  `(stash)` present-file entry near line 641, which the side copy closes (R-1426).
- **The stat data at a merge conflict stop**: folded (R-1429, "The folded conflict-stop stat
  data").
- **The start refresh of a merge, a cherry-pick and a revert**: folded (R-1435, "The folded start
  refresh").
- **Unprobed corners of the stat fold.** A line merge outside the sparse patterns stays as built
  (zero) under the fix, and `merge -s resolve` stops through its own writer. One line to prove
  each: the stat seed with cone sparse on `d` and `m` under `s/`, and the same seed with
  `-s resolve`, comparing the stat observables.
- **Octopus marker labels**: folded (R-1435, "The folded octopus marker labels"). Once the fix
  lands, the documentation phase removes the ledger entry 32.83 (`docs/known-divergences.md`,
  "An octopus content conflict labels its markers …"), which it closes.
- **Octopus**: no longer only a free rider. It gets the writer rule and the attributes fix through
  the shared writers, and it is a consumer of three fixes with rows of their own: the stat fold
  (its stat row), the start refresh (octopus clean and conflicted rows) and the labels.
- **The mixed reset's end refresh**, **the unmerged-files refusal of a cherry-pick and a revert**
  and **the octopus add/add**: folded (R-1441, their own sections). Once they land, the
  documentation phase removes the add/add shape of the ledger entry "(merge -s resolve) The
  `resolve` strategy content-merges …" (near line 537; its symlink and gitlink shapes stay) and the
  whole entry "(merge -s resolve) A baseless add/add conflict under `-s resolve` labels its
  markers …" (near line 221), which the label fold closes.
- **Edges F, G and H** of the previous round: folded (R-1448, "The folded merge refusal over
  unmerged files" and "The folded leftover-marker pick"). No ledger entry recorded them.
- **New edge 1 and edges I, J, K** of the previous round: folded (R-1454, "The folded no-commit
  state" and "The folded marker policy"), with the ledger entry 32.61 (`sparse-checkout` during a
  merge) as a cell of the policy matrix. Once commits 5d and 5e land, the documentation phase
  removes the ledger entries "(cherry-pick, revert) A fresh `--no-commit` run writes no
  `MERGE_MSG`" and "(cherry-pick) A resumed `--no-commit` sequence run with `-x`", and 32.61's
  refusal half (its stage half goes with edge M, R-1455).
- **Edges M, N and L and the `sequencer/todo` ledger entry** of the previous round: folded (R-1455,
  "The folded stage-preserving index writes", "The folded rebase marker clearing", "The folded
  commit draft", "The folded abbreviated `sequencer/todo` ids"), with `submodule add`, which shares
  edge M's cause, and the history corruption of a rebase `continue` under a leftover `MERGE_HEAD`,
  which shares edge N's. Once commits 1b and 5h land, the documentation phase removes the stage half
  of ledger entry 32.61 and the entry "(sequencer) `sequencer/todo` names each commit by its full
  id, where git writes its abbreviated id" (line 227).
- **Edges O and P**: folded (R-1463, "The folded sparse up-to-date judgement" and "The folded kept
  `AUTO_MERGE`"). No ledger entry recorded them.
- **Edges Q and R**: folded (R-1467, "The folded flag-out bits" and "The folded directory
  cleanup"). No ledger entry recorded them.
- **Edges S, T, U and V**: folded (R-1473, "The folded entering bits", "The folded writer
  flag-out", "The folded skip-worktree `.gitignore`", "The folded expected files outside the
  patterns"). No ledger entry recorded them. Their 21 held rows are written by 5n, 5o, 13 and 14.
  Edge V's data-loss arm is candidate 63; edge U's is candidate 64.
- **Edge W**: folded (R-1479, "The folded hand-flagged file under `set`"). No ledger entry recorded
  it. Its data-loss arm (git's cone cleanup deletes a modified hand-flagged file) is candidate 68.
- **Unprobed corners of the R-1479 fold.** A hand-flagged gitlink or symlink outside the patterns
  under `set` from sparse off: one line to prove each: `update-index --skip-worktree` on a
  submodule path or a tracked symlink in the `full` seed, `set --no-cone /dir/`, compare the raw
  bits and the work tree. `sparse-checkout init` stays not-expressible (no verb).
- **Unprobed corners of the R-1473 folds.** A flagged `.gitignore` whose blob is missing (a partial
  clone) or above the cap, and an unmerged `.gitignore` (git looks up stage 0 only): one line to prove
  each: the `u` seed with the blob deleted from the store, a 101 MiB rule file, or a conflicted
  `.gitignore`, compared under `git status --porcelain -uall`. `submodule update`, which reaches
  `materializeWorktreeFromHead` (`submodule.ts:789`, `:953`), shares edge T's call site but is not
  probed: the `l` seed inside a submodule, against `repo.submodule.update`. An intent-to-add entry a
  writer flags out keeps its bit under the fix, as an assume-unchanged one does; one line: `git add
  -N other/n`, the pattern file narrowed, `checkout ff`, compare `ls-files --debug`.
- **Unprobed corners of the R-1467 folds.** A gitlink inside a tracked directory outside the cone:
  git's in-memory sparse index may refuse to collapse it, which would keep the directory. One line to
  prove it: a submodule under `other/`, cone `set dir`, an ignored file beside it, compare the work
  tree. A file standing where the sparse directory is expected (`other` a file): the fix leaves it.
  One line: replace `other/` by a file after flagging, `reapply`, compare. A lossy entry's directory
  is not pruned by (a). One line: a non-UTF-8 name under `other/`, deleted, cone `set dir`, compare.
- **Unprobed corners of the R-1463 folds.** `sparse-checkout init` is not-expressible (no verb). The
  stash apply's sparse settle over a drifted file leaving the patterns is not probed; one line to
  prove it: the `wideb` seed with a stash of `keep`, the pattern file narrowed by hand, `other/o2`
  touched, `git stash apply` against `repo.stash.apply()`, compare `ls-files -v` and the files.
  `exec`, `break`, `label`, `reset` and `noop` todo lines are not-expressible (`RebaseTodoAction`);
  git removes `AUTO_MERGE` at the first four and keeps it at `noop` (`scratchpad/r1463/pgitonly.sh`).
- **Unprobed corners of the R-1455 folds.** A rebase pick that fast-forwards (`cData.parents[0] ===
  head`) clears the markers under the fix, as the design places the call before that test; git's
  rule there is unpinned. One line to prove it: `rebase -i base` with `pick main`, `pick main2`
  under mgr, compare the state files. The automatic abbreviation length past 16,384 objects and a
  forced 8-character prefix are `abbreviateObjectId`'s own rows, not re-pinned against
  `sequencer/todo`. One line: a repository whose two commit ids share 7 hex digits (searched with a
  loop over `commit-tree`), then `cherry-pick` both stopped, compare `sequencer/todo`.
- **Unprobed corners of the R-1448 folds.** `submodule update --merge` over a submodule whose index
  holds an unmerged entry reaches the merge guard through `mergeRun` (predicted). A merge into an
  unborn branch over an unmerged index: git's check still comes first. A pull that would
  fast-forward over unmerged entries reaches the pull guard (predicted). One line to prove each:
  the H seed inside a submodule, on an orphan branch, and with the peer's `main` ahead, against the
  same typed calls.
- **Unprobed corner of the start refresh.** `merge -s resolve` and other strategies that allow
  git's trivial in-index merge reach `tryTrivialMerge` before the snapshot, so a trivial merge
  that succeeds writes no refresh. One line to prove it: the start-refresh seed with
  `-s resolve` on a merge the in-index path handles, comparing `diff-files`.
- **Assume-unchanged at the replay conflict stop**: probed on R-1473's combined spike (`kseed.sh`,
  `kcell.sh`): `stash apply` and `stash pop` over `p` flagged with and without assume-unchanged,
  absent or present, match git once commit 12 lands; the 4 assume-unchanged cells are rows of
  commit 12. The cherry-pick stop is edge T (commit 13).
- **A gitlink entry the stash changes under a skip-worktree bit**: not expressible with the seed
  used (`git stash push` records no gitlink change without a checked-out submodule). One line to
  prove it: build the stash in a repository with a real submodule, then flag and remove it; git is
  expected to `die("Failed to move")` when renaming the directory its merge made.
- **Withdrawn: the `reset --keep` / `reset --merge` note** a previous round recorded here. It was
  false: `ResetMode` is `'soft' | 'mixed' | 'hard'` (`reset.ts:44`), and the untyped probe's modes
  fell through to the soft path.
- **Unprobed corners of the R-1441 folds.** A partial clone whose promisor holds the empty blob:
  git's `unpack-file` would fetch it and merge with markers; `hasObject` asks no promisor (candidate
  41). One line to prove it: a `--filter=blob:none` clone whose history has an empty file, then the
  add/add octopus. A `sequencer/` with no `todo`: git fails to create the directory (rc 128, another
  message); tsgit falls through to the index refusal. One line to prove it: the seq state with
  `sequencer/todo` removed, then `cherry-pick u3 u2` in both tools.
- **Hunch, not proven this round: the symlink and gitlink shapes of the ledger entry "(merge -s
  resolve) The `resolve` strategy content-merges …"** sit in the function fold E edits
  (`mergeOneFile`). They were pinned when the entry was written and not re-run here. One line to
  prove they still hold: the entry's two seeds under `merge -s resolve`, compared with the add/add
  fold's helper.
