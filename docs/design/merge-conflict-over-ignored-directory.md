<!-- cspell:ignore lstat unlinks EACCES ENOSPC unpinned -->
# Design — merge-conflict-over-ignored-directory

> Brief: backlog 32.112 (row 4a4b). A conflict stop that writes a file where a directory holds
> only ignored files throws `DIRECTORY_NOT_EMPTY` from inside the write wave. git removes the
> ignored files and stops on the conflict.
> Status: draft → self-reviewed ×3

## Context

```
base       ours (HEAD)     theirs         work tree before    git 2.56.1                 tsgit at cfb53d39
q/f = F    w = F'(line 1)  q = F'(line 8) q/secret (ignored)  rc=1, rename/rename         throws DIRECTORY_NOT_EMPTY
                                                              q = merged, stage 3        q/secret kept, index untouched,
                                                              w = merged, stage 2        no MERGE_HEAD, no AUTO_MERGE
                                                              q/f stage 1
                                                              q/secret removed
```

Both conflict writers end in one writer, and that writer has two arms that treat a directory
occupant differently:

```
merge ─────────────────> writeConflictingWorkingTree ─┐   (src/application/commands/internal/merge-worktree-write.ts)
cherry-pick, revert ─┐                                │
stash apply ─────────┴─> applyMergeToWorktree         │
                          └> writeConflictWorktree ───┤   (src/application/primitives/apply-merge-to-worktree.ts)
                                                      v
                          createMergeResultWriter -> createWorkingTreeWriter   (internal/write-converted-entry.ts)
                                 │                                │
                     writeBlob, regular, streamed     writeBytes / in-core conversion / symlink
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
- The writer then splits by arm. A conflict file written by blob id goes through
  `writeStreamedBlob`, whose `clearOccupant` removes the directory. Merged bytes (`writeBytes`), an
  in-core conversion and a symlink go through `writeWorkingTreeEntry` → `rmIfExists` → `fs.rm`,
  which throws on a non-empty directory. That is why the entry saw a one-sided rename and a
  rename/delete match git: their file is written by id.
- `clearDirectoryAt` in `src/application/primitives/apply-changeset.ts` (the brief's suggestion) is
  checkout's pre-write clearing step. It runs before the write wave, so checkout never hands a
  non-empty directory to the writer.

Rulings on the touched paths, and how this design relates to each:

| Ruling | What it settles | Relation |
|---|---|---|
| R-931, R-932 | A refused streamed write leaves git's empty file | Not touched: `writeStreamedBlob` stays as is |
| R-974 | No write through a leading symlink | Not touched: the scanner runs before any occupant is cleared |
| R-1013, R-1016 | Creation mode; buffering under 1 MiB | Not touched: `fs.write` options and `drainUpTo` stay as they are |
| R-1208 | An added gitlink yields to a directory | Not touched: `makeGitlinkDirectory` keeps a directory |
| R-1211, R-1212, R-1215 | Sparse conflict-stop writes and retirements | Not touched |
| R-1357, R-1359, R-1360, R-1362 | What a conflict writes, and when it leaves a file alone | Not touched: they choose *what* is written; this changes *how* an occupant is cleared |
| **R-1363** | A `merge` whose write fails part-way rewinds, `AUTO_MERGE` put back | The defect reaches this rewind (see "Half-way state"). After the fix this trigger no longer throws, so the rewind is not reached. The ruling is unchanged |
| **R-1366** | At a skip-worktree path outside the patterns, a conflict removes a directory or a repository and writes the file | Same git rule (`checkout_entry` removes the directory standing at a written file), for hidden paths. `removeHiddenDirectories` (`internal/left-alone.ts`) still does it, before the writer. This change brings the same outcome to plain paths, where the pre-flight has left only ignored files |
| **R-1368** | A keeps-ours conflict removes a directory at a hand-set skip-worktree path, and an empty or ignored-only one under `sparse.expectFilesOutsideOfPatterns` | Same outcome (an ignored-only directory at a written conflict path goes), here for paths with no skip-worktree bit. Nothing in R-1368 is reopened |
| R-1390 to R-1402 | The previous run | Not reopened. R-1390/R-1362 give the content of `q` and `w`; this change only lets it reach the disk |

Lessons that bind: 083 (the `clearOccupant` comment claims git's `checkout_entry`; the new rows pin
it on hostile input: a nested ignored file, an ignored directory), 086 (do nothing extra when no
directory is met).

## Requirements

1. Every cell of the pinned matrix below gives git's verdict, index stages, files, `AUTO_MERGE`,
   `MERGE_MSG` and state files, for `merge`, `cherry-pick`, `revert` and `stash apply`.
2. Both writers: `writeConflictingWorkingTree` (merge) and `writeConflictWorktree`
   (cherry-pick, revert, stash apply).
3. An ignored-only directory at a written path is removed. An untracked file in it still refuses
   before any write, with today's refusal data.
4. No new refusal, no new error code, no signature or public type change.
5. A conflict stop that meets no directory does no extra syscall and loads no ignore matcher.

## Design

### Pinned matrix: git 2.56.1

Throwaway repositories, `GIT_*` scrubbed, `HOME` isolated, `GIT_CONFIG_NOSYSTEM=1`, no signing,
`merge.conflictStyle=merge`. Every tree also holds `keep`. The repository was copied before the
command, git ran in one copy and tsgit in the other. Both were compared with `ls-files -s`, the hash
of every file, the state files, `AUTO_MERGE` and `MERGE_MSG`.

The rows use the twin harness's build of each command: `revert` reverts the commit holding the
base, and its parent holds theirs; `stash apply` stores `side`'s tree as the stash over `side^`.

**Shape rr: rename/rename(1to2), the reported case.** Base `q/f` = F. Ours renames it to `w` and
edits line 1. Theirs renames it to `q` and edits line 8. The occupant is in ours' work tree; ours
has no `q`.

| Occupant of `q/` | merge | cherry-pick | revert | stash apply |
|---|---|---|---|---|
| none (control) | rc=1 | rc=1 | rc=1 | rc=1 |
| `q/secret`, ignored by `info/exclude` | rc=1, secret removed | rc=1, removed | rc=1, removed | rc=1, removed |
| `q/d/secret`, nested ignored file | rc=1, removed | rc=1, removed | rc=1, removed | rc=1, removed |
| `q/build/x`, ignored directory `build/` | rc=1, removed | rc=1, removed | rc=1, removed | rc=1, removed |
| empty directory `q/` | rc=1 | rc=1 | rc=1 | rc=1 |
| `q/u`, untracked | rc=2, refused | rc=128, refused | rc=128, refused | rc=128, refused |
| `q/u` and `q/secret` | rc=2, refused, both files kept | rc=128 | rc=128 | rc=128 |

Every rc=1 cell leaves the same state: `q` = merged blob `fbb227d` at stage 3, `w` = the same blob
at stage 2, `q/f` = base at stage 1, `keep` at stage 0. Both files hold the merged content. The
state file is `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, or none for stash apply (stash kept).
`AUTO_MERGE` is present in every cell. The conflict line is `CONFLICT (rename/rename): q/f renamed
to w in HEAD and to q in side.` with each command's label.

Every refused cell refuses before any write. HEAD, the index (`keep`, `w` at stage 0) and the work
tree stay as they were, and there is no state file and no `AUTO_MERGE`. git prints:

```
error: Updating the following directories would lose untracked files in them:
	q

Aborting
```

then `Merge with strategy ort failed.` (merge), `fatal: cherry-pick failed` / `fatal: revert
failed`, or nothing more (stash apply).

**Other shapes that write a file at `q`** (`q/secret` ignored, unless the row says otherwise; all
four commands, each also run with no occupant and with an untracked `q/u`)

| Shape | git, 4 commands | Write arm in tsgit | tsgit today |
|---|---|---|---|
| sc: ours edits `q/f` and `c`, theirs renames `q/f` to `q` (clean line merge) and edits `c` | rc=1, content conflict in `c`; `q` = merged, stage 0; secret removed | clean `resolved-merged` → `writeBytes` | **throws** `DIRECTORY_NOT_EMPTY` |
| rdl: base `q/f` is a symlink, ours deletes it, theirs renames it to `q` | rc=1, rename/delete; `q` symlink stages 1, 3; secret removed | symlink arm of `writeWorkingTreeEntry` | **throws** `DIRECTORY_NOT_EMPTY` |
| rd: ours deletes `q/f`, theirs renames it to `q`, edited | rc=1, rename/delete and modify/delete; secret removed | `writeBlob`, streamed | matches |
| rd with `* ident` or `* text eol=crlf` | as rd | `writeBlob` | matches |
| fd: base `q` file, ours deletes it, theirs edits it | rc=1, modify/delete; secret removed | `writeBlob`, streamed | matches |
| mv: ours deletes `a`, theirs renames `a` to `q`, edited | rc=1, rename/delete; secret removed | `writeBlob`, streamed | matches |
| ad: ours renames `q/f` to `w`, theirs deletes it and adds `q` | rc=1, rename/delete, `q` clean; secret removed | `writeBlob`, streamed | matches |
| file/directory move (R-1391/R-1394 family): ours edits `a`, adds `n/x`; theirs renames `a` to `n`; ignored `n~side/secret` or `n~HEAD/secret` | rc=1, `n~side` written over the ignored directory | `writeBlob`, streamed | matches |

The untracked `q/u` refuses in every shape, in both tools, with the same data as the rr row.

**tsgit today, at the same copies.** The tsgit run went through the public `Repository` facade on
the node adapter.

| Cells | Result |
|---|---|
| rr × {ignored, nested ignored, ignored directory} × 4 commands; sc × ignored × 4; rdl × ignored × 4 | throws `{ code: 'DIRECTORY_NOT_EMPTY', path: '<abs>/q' }` |
| rr × untracked, untracked + ignored × merge, cherry-pick, revert | `{ code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['q'] }`, matches git |
| the same × stash apply | `{ code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['q'], localChanges: [], untracked: ['q'] }`, matches git |
| every other cell (empty directory, none, rd, fd, mv, ad, the moves) | matches git |

So the red cells are exactly the arms that reach `rmIfExists`: merged bytes (rr, sc) and a symlink
(rdl). By the code, an in-core conversion of a blob goes through `writeWorkingTreeEntry` too. The rd
rows with `ident` and `crlf` still matched, so they did not reach that arm. No row was found that
does, so none is pinned. The fix covers that arm through the same line.

### Half-way state (brief item 6)

One added variant puts a clean change beside rr: theirs also edits `keep` and adds `zz`.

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

### The fix: one rule in the writer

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
| merge conflict stop | `findOverwriteRefusal` → `classifyAddedPath`/`holdsSurvivor` | throws today, clears after (the red cells) |
| cherry-pick, revert, stash apply stop | `findWouldOverwrite` in `applyMergeToWorktree`, same judge | as above |
| checkout (`applyChangeset`) | `clearOccupants` runs first and leaves at most an empty directory, or the clash check refused | none: `fs.rm` of an empty directory and `rmRecursive` give the same result |
| stash untracked restore | `restoreVerdict` skips any occupied path (`EXISTS`) | none: the writer never sees an occupant |
| `check-out-skipped-changes` | calls `writeBlob` only; its regular arm already streams through `clearOccupant` | the in-core and symlink arms now agree with the streamed one |

**Spike evidence.** A copy of `src/` with only this edit ran over fresh copies of 76 cells: rr ×
7 occupants, plus sc, rdl, rd and rr-with-`keep`/`zz`, each × {none, ignored, untracked}, all × 4
commands. All 76 matched git's index, file hashes and state files. `AUTO_MERGE` and `MERGE_MSG`
matched on the 16 ignored-occupant cells of rr, sc and rdl.

**Performance.** `clearOccupant` reads `lstatIfPresent` (`tryLstat`, no exception on absence)
where `rmIfExists` read `lstat` in a try/catch. That is one probe either way, and `rm` either way.
`rmRecursive` runs only where today's code throws. No ignore matcher, no walk, no new pass, so D-7
does not apply. The other candidates (below) each add work.

### Return shape and refusals (brief item 4)

| Surface | Change |
|---|---|
| Error codes | none new. `DIRECTORY_NOT_EMPTY` stops being thrown from this path |
| Refusals | none new. The untracked refusal is the existing pre-flight's, unchanged |
| `ApplyMergeResult`, `MergeEnding`, `WorktreeRefusal` | unchanged |
| Exported signatures | unchanged. `findWouldOverwrite` and `applyMergeToWorktree` are not in `reports/api.json` |

A call that threw now returns `conflict`. Under D-6 this is a verdict change: `fix(merge):`, no
`!`.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Where the ignored-only directory is cleared | **A.** In the writer: `writeRegularFile` and the symlink arm use `clearOccupant`, as the streamed arm already does. **B.** As the brief suggests: a pre-write step in both merge writers that `lstat`s each written path and runs `removeIgnoredBelow` on a directory (like `clearDirectoryAt`/`displaceIgnoredLeadingFiles`). **C.** The pre-flight returns the added paths where it judged a directory clear, carried through `ConflictStop`/`materialiseConflict` to both writers, which `rmRecursive` exactly those | **A** | The defect is an asymmetry inside one file: two arms of one writer disagree on a directory occupant. A gives them one rule, git's. It adds no syscall and no matcher, covers both writers and every arm (merged bytes, symlink, in-core conversion) in one place, and the 76-cell spike is green. B adds an `lstat` per written path to every conflict stop. On meeting a directory, it walks it a second time (the pre-flight already did) and builds a second ignore predicate, and its two call sites must stay in step. C adds nothing at run time but changes an internal return shape and threads it through 4 files. A's cost is its reach: three more writer consumers. The table above shows each is already guarded, or already behaves this way on its streamed arm |
| 2 | One fix for the four commands, or one per command (the user's decision point) | **a.** One change at the shared seam, with an interop pin per command. **b.** One seam per writer (merge, then the primitive) | **a** | Pinned: all four commands reach the same `createMergeResultWriter` → `writeWorkingTreeEntry` line. merge goes through `writeConflictingWorkingTree`; cherry-pick and revert go through `replay-sequence` → `applyMergeToWorktree` → `writeConflictWorktree`; stash apply goes through `stash.ts` → `applyMergeToWorktree`. The spike turned every red cell of all four green with one edit. Under 1B or 1C it needs one call site per writer |
| 3 | Is the commit breaking | **a.** `fix(merge):`, no `!`. **b.** `fix(merge)!:` | **a** | No new refusal, code, or type. A throw becomes git's conflict result (D-6). The untracked refusal already exists and keeps its data. Under 1C the shape change stays internal (not in `reports/api.json`), so still a |
| 4 | Which reproduced shapes the change pins | **a.** rr, plus sc (clean merged bytes in a conflict stop) and rdl (symlink rename/delete): all red today, same line. **b.** rr only | **a** | Same seam, same throw, same fix (D-2, D-5). Under 1A they turn green whether pinned or not; a row each keeps them green. The streamed shapes (rd, fd, mv, ad, the `~<label>` moves) already match; one control row each guards against a regression of the arm the change touches |
| 5 | If Stryker shows `removeHiddenDirectories` (R-1366) is redundant under 1A | **a.** Leave it and triage per the equivalent-mutant policy: remove the redundant call only if every R-1366/R-1368 row stays green. **b.** Remove it now as part of the fix | **a** | Under 1A the writer also removes a directory at a hidden written path, so the earlier call may become an equivalent mutant. Whether it does is a mutation result, not something to assume. Removing code the fix does not need is scope inflation until a survivor proves it |

## Test strategy

Red first against git 2.56.1. Every interop row runs real git in a scrubbed environment beside
tsgit, so each row is its own pin.

**Interop: new eponymous suite `test/integration/merge-conflict-over-ignored-directory-interop.test.ts`.**
It is built on `test/integration/rename-twin-fixtures.ts`:

- `RenameCase` rows: `{ base: { 'q/f': lines() }, renaming: { w: lines({ 1: 'ours 1' }) }, other:
  { q: lines({ 8: 'theirs 8' }) }, exitCode: 1, stages: { q: '3', 'q/f': '1', w: '2' } }`, and the
  sc and rdl rows. rdl's `link('target')` makes it POSIX-only through `isPosixOnly`. Only `who: 'we
  rename'` (ours holds `w`) leaves room for a directory at `q`, so each occupant row picks that
  side through `Local.who`.
- `Local` rows with `put`. The occupants are `q/secret` plus `.git/info/exclude`; `q/d/secret`;
  `q/build/x` with `build/`; `q/u` (`refuses: untracked('q')`); `q/u` plus `q/secret`; an empty
  `q/` (`mkdirSync`, as `put` writes a file). `ignoredInside`, which is private to
  `merge-file-directory-rename-interop.test.ts`, moves to `rename-twin-fixtures.ts` as an export
  rather than being copied.
- Consumers: `MERGE` and `REPLAYS` filtered to `cherry-pick`, `revert` and `stash apply` (the four
  gates). Expected refusal per consumer: merge `WORKING_TREE_DIRTY` with git rc=2, cherry-pick and
  revert `WORKING_TREE_DIRTY` with rc=128, stash apply `STASH_APPLY_WOULD_OVERWRITE` with rc=128.
  The rest of `REPLAYS` (rebase, `rebase -r`, stash pop) and `PULLS` reach the same writer. Their
  rows cost one entry each. The plan adds them if the user wants the wider pin.
- Assertions: `[exitCode, outcome]`, then `stopState(ours)` equal to `stopState(peer)`.
  `stopState` → `twinState` lists every file on disk, ignored ones included (`namesUnder`), so
  `q/secret` must be absent in both. Display is not compared (R-249).
- The rr-with-`keep`/`zz` row asserts the absence of residue. This is the half-way state the entry
  reports.
- One control row per streamed shape (rd, fd) × ignored, so a regression of the other arm shows.

**Unit: `test/unit/application/primitives/internal/write-working-tree-file.test.ts`** (the
eponymous suite, memory adapter). Given a directory holding a file at the path:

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
returns `conflict` and leaves no directory. Assert data, not error classes.

**Mutation:** one narrowed bucket, `write-working-tree-file.ts` against its eponymous suite,
concurrency 1. Hand-verify each survivor and timeout over the full covering set.

**Property tests:** none. No parser, decoder, matcher or serializer is touched. The round-trip and
grammar lenses do not apply to an occupant-clearing step.

**Coverage:** the new branch is reached by the example rows above. No property-only branch.

## Out of scope

- **The rewind leaves a file the failed wave added** (merge, R-1363), **and the replays have no
  rewind.** The proof is the half-way table, but only with this trigger, which the fix removes.
  Whether git leaves the same residue after an I/O failure part-way is unpinned. One line to
  prove it: make a directory the merge writes into `chmod 555` in both twins, run each command,
  compare `stopState`.
- **Octopus** (`octopus-worktree.ts`) uses `writeConflictingWorkingTree` and gets the writer rule
  for free. No octopus row was probed. It is not one of the four commands.
- **The wording of git's refusal** ("Updating the following directories would lose untracked
  files in them") is display (R-249). The data (`untracked: ['q']`) already matches.
- **rebase, stash pop, pull** reach the same writer, but no row was probed here. They are left to
  decision 2 / the plan.
