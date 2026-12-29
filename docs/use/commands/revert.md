# `revert`

Record new commits that **undo** the changes introduced by existing commits —
the inverse of `cherry-pick`, faithful to `git revert`. Each revert is a new
**single-parent** commit whose **author and committer are the current identity**
(not the reverted commit's author), with the default message
`Revert "<subject>"` / `This reverts commit <oid>.` (`Reapply "<subject>"` when
the reverted commit is itself a revert: reverting `Revert "x"` gives
`Reapply "x"`). The patch is the **reverse**
3-way merge (`base = C`, `ours = HEAD`, `theirs = parent(C)`). Conflicts stop
under a dedicated `REVERT_HEAD` state machine; a range / multi-arg run uses a
git-byte-faithful, bidirectionally cross-tool-resumable `.git/sequencer/`
work-list (`revert <oid> <subject>` lines).

Nested namespace: `repo.revert.{run, continue, skip, abort}`.

## Signature

```ts
interface RevertNamespace {
  run(input: {
    commits: ReadonlyArray<string>; // commit-ish (ref/oid/abbrev/tag) or `A..B` range, in argv order
    noCommit?: boolean; // -n: apply to index + working tree only, never commit
  }): Promise<RevertResult>;

  continue(): Promise<RevertResult>;
  skip(): Promise<RevertResult>;
  abort(): Promise<{ head: ObjectId; branch: RefName; rewound: boolean }>;
}

type RevertResult =
  | { kind: 'reverted'; commits: ReadonlyArray<{ source: ObjectId; created: ObjectId }> }
  | { kind: 'no-commit'; sources: ReadonlyArray<ObjectId> } // -n
  | { kind: 'conflict'; commit: ObjectId; conflicts: ReadonlyArray<{ path: FilePath; type: ConflictType }>; remaining: number }
  | { kind: 'empty'; commit: ObjectId; remaining: number };
```

## Behaviour

- **Single vs range.** `commits: ['HEAD']` reverts one commit; `commits:
  ['main..HEAD']` expands the range **newest-first** (to undo a span you revert
  its tip first — the opposite of cherry-pick). Arguments follow git's
  `setup_revisions`: `^X` exclusions are accepted, `A...B` still refuses
  `INVALID_OPTION`, a left-out range side reads as `HEAD`, and only the first argument may be `-`. With no
  exclusion each named commit is taken once, in argument order. A named object
  that peels to no commit refuses `CANNOT_PICK_NON_COMMIT`; arguments that
  resolve to no commit at all refuse `EMPTY_COMMIT_SET`.
- **Commit text.** The `<subject>` goes into the title as it is, with nothing escaped. It is converted through the reverted commit's `encoding` header, as git does (see [`log`'s commit text](log.md#commit-text)). The new commit carries no `encoding` header, and a byte that stays unconverted is [repaired](../primitives/create-commit.md#behaviour).
- **Cleanup.** `commit.cleanup` cleans the message as for
  [`cherryPick`](cherry-pick.md#behaviour); unset, the default message is
  committed as built.
- **Name resolution.** Each argument is read as git's `get_oid_basic` reads it:
  the first candidate namespace whose ref resolves wins (`refs/tags/<name>` before
  `refs/heads/<name>`, so a tag `x` shadows a branch `x`), whatever object it
  holds. A first candidate whose object does not read refuses `BAD_OBJECT`
  (`INVALID_REVISION_RANGE` on a range side), and one that reads but peels to no
  commit (a tag of a tree, a tag whose target is missing) refuses
  `CANNOT_PICK_NON_COMMIT` with that object's own `type`; a later candidate is
  never tried. Nothing is written before either refusal. As git does, every
  name is read twice, once to collect the arguments and once to check each
  pick, so a name ambiguous between namespaces logs `refname '<name>' is
  ambiguous.` on `ctx.logger.warn` twice; a name refused on its first read
  logs it once.
- **Conflict.** Returns `{ kind: 'conflict', ... }`, writing `REVERT_HEAD`, a
  `MERGE_MSG` draft (the `Revert "…"` message plus a `# Conflicts:` block),
  stage-1/2/3 index entries, and `<<<<<<<` markers. Under `commit.cleanup` =
  `scissors` the block opens with git's cut line. Resolve with
  `repo.add(paths)` then `repo.revert.continue()` (or `repo.commit()` — both keep
  a single parent and write a plain `commit:` reflog).
- **Ids in conflict markers.** The abbreviated id in a label has [git's length](../primitives/abbreviate-object-id.md#length-rules): `core.abbrev`, or grown from the packed-object count when unset (never below 7 by default). `run` takes the ids of the whole todo before the first replay; `continue` and `skip` take those of the remaining todo before they replay.
- **Sparse checkout.** Under an active sparse checkout (cone or non-cone; patterns fold ASCII case under `core.ignorecase`; a linked worktree uses its own patterns) a replay follows git. A clean replay leaves a path outside the patterns skip-worktree and unwritten. A conflict stop leaves some conflicted paths unwritten (see [local files at a conflict stop](merge.md#local-files-at-a-conflict-stop)), and a clean outcome outside the patterns, blob-backed or line-merged, stays unwritten and skip-worktree; the line-merged bytes are staged as a blob. An out-of-pattern file that is present in the work tree and up to date is removed and marked skip-worktree. One that is not up to date (content differs; a type or mode change; an occupant that is not a regular file or symlink; a path behind a symlinked leading directory) is kept, its entry unchanged, and one warning is logged through the logger: `The following paths are not up to date and were left despite sparse patterns:`, one tab-indented path per line, then ``After fixing the above paths, you may want to run `git sparse-checkout reapply`.`` The executable bit counts as a change only when `core.filemode` is not `false`; a symlink entry checked out as a file is not a type change when `core.symlinks` is `false`.
- **Conflict path safety.** Before any conflict is materialised, every
  outcome/conflict path the revert is about to write is checked in one pass
  against git's own index-entry name rules (absolute path; `.`, `..`, or empty
  segment; `.git`/`.gitmodules` alias) — a hostile path anywhere in the set
  refuses the whole write with `INVALID_INDEX_ENTRY`, atomically, before the
  first byte lands, whether or not it is the path a straightforward per-entry
  write would reach first.
- **Empty.** `git revert` has no `--allow-empty`. A revert that yields no net
  change stops as `{ kind: 'empty' }` with **no** `REVERT_HEAD`: a single revert
  writes only `MERGE_MSG`, holding the `Revert "…"` message as git leaves it, and a
  multi-revert also persists the sequencer. `skip` and
  `continue` drop the empty and proceed; to keep it, resolve with
  `repo.commit({ allowEmpty: true })`.
- **Range resume.** A mid-range stop persists `.git/sequencer/{head,todo,
  abort-safety,opts}`. `opts` holds the cleanup mode the sequence started with
  as `default-msg-cleanup`; on resume it wins over `commit.cleanup`.
  `continue` finishes the rest; `skip` drops the current revert
  and resumes; `abort` resets the working tree, index, and branch to the
  pre-sequence `HEAD` (with git's `reset: moving to <oid>` reflog), unless `HEAD` has moved (below). The sequencer
  is byte-faithful to git, so a tsgit-started range can be finished with
  `git revert --continue`, and vice-versa.
- **A failed revert keeps the sequencer.** In a multi-commit sequence, any revert
  that fails keeps `sequencer/` (git's bytes), so `continue`, `skip` and `abort`
  work. That includes a dirty or unmerged index refusing the first revert, and a
  merge driver whose `%A` output cannot be read back. **Breaking** for callers
  relying on the old refusals, which left no `sequencer/`.
- **`continue` after a stop with no `REVERT_HEAD`.** It drops the stopped entry
  and runs the rest, as git does, instead of replaying it; a staged change
  refuses.
- **`--no-commit` runs.** A fresh run writes git's `MERGE_MSG` draft (the pick's message, with the `(cherry picked from commit …)` footer under `-x`, and a `# Conflicts:` block on a stop) and, for `revert`, `REVERT_HEAD`. A multi-pick run that stops on a conflict keeps `sequencer/`, so `--abort` restores the pre-run tree. A `--no-commit` sequence over the `sequencer/` a conflicted no-commit run leaves now throws `OPERATION_IN_PROGRESS` (**breaking**).
- **`--no-commit` sequences.** One refused by an unmerged index keeps the
  sequencer with its no-commit option. `skip` and `continue` then apply the
  remaining picks to the index and work tree without committing, leave `MERGE_MSG`
  and `REVERT_HEAD` and remove `sequencer/`. **Breaking:** this used to refuse.
- **`abort` over a moved `HEAD`.** When a sequence's `sequencer/abort-safety` does not name `HEAD`, `abort` removes `sequencer/` only, resets nothing and returns `rewound: false` with the current `HEAD` (**breaking**). The file names the `HEAD` a stop was left on. A `continue` or `skip` that fails on its first replay leaves it there, unless the failure is one git returns from (dirty work tree, held lock, a missing root tree), which moves it to the current `HEAD`.
- **`skip` of a committed step.** With no `REVERT_HEAD`, a `sequencer/todo` headed by a `revert` line and an `abort-safety` that does not name `HEAD` (or is absent), `skip` refuses `NOTHING_TO_SKIP` (**breaking**).
- **`skip` and `abort` follow `reset --merge`.** A path whose index entry equals
  the target keeps its occupant or local change; every other path is checked as an
  unforced checkout is. A refusal is `WORKING_TREE_DIRTY` naming only the first
  offending path in path order, and leaves the work tree, index, HEAD, `ORIG_HEAD`,
  the operation's head file and `sequencer/` as they were. `ORIG_HEAD` is written
  only after the reset succeeds.
- **Merge commits.** Reverting a merge commit (≥2 parents) without a mainline
  refuses with `REVERT_MERGE_NO_MAINLINE`; in a range, earlier reverts are
  committed and the sequence stops at the merge (git-faithful partial-apply).
- **Refusals.** Detached HEAD (`UNSUPPORTED_OPERATION`), unborn branch
  (`NO_INITIAL_COMMIT`), staged changes (`WORKING_TREE_DIRTY`; the index must match HEAD, except a gitlink difference its submodule ignore mode hides),
  and an operation already in progress (`OPERATION_IN_PROGRESS`). Unstaged
  changes do not refuse, as in git: the merge's would-overwrite check guards
  the paths it touches (an exec-bit-only change counts only while `core.fileMode` is trusted; under `false` it does not), and that check also refuses an untracked file or
  symlink standing in a leading path of a path the revert adds (`untracked`
  names the obstructing component). `--no-commit` refuses only on unmerged entries.
  Which local files a conflict stop keeps, and which **it overwrites or deletes**, is
  the same as for [`merge`](merge.md#local-files-at-a-conflict-stop).
- **Index-cut commit.** The commit is cut from the index git leaves after the
  merge, so a staged change the pre-flight let through (a gitlink under
  `ignore = all`, a staged addition) rides into the reverted commit, and the
  `empty` verdict compares that index tree rather than the bare merge result.

## Throws

- `UNSUPPORTED_OPERATION` — `run`/`continue`/`skip`/`abort` with a detached HEAD.
- `NO_INITIAL_COMMIT` — `run` on an unborn branch (no commit yet).
- `WORKING_TREE_DIRTY` — `run` against staged changes (the index differs from HEAD).
- `INVALID_INDEX_ENTRY` — a conflicting revert's outcome or conflict path fails
  git's own index-entry name rules. Every path the conflict write is about to
  touch is checked in one pass before any of them is written, so a hostile
  path anywhere in the batch refuses the whole write, atomically.
- `OPERATION_IN_PROGRESS` — a rebase is in progress, or a `sequencer/todo` is left with no `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` marker beside it, or `continue` finds the other command's lines in `sequencer/todo` (**breaking**). A leftover marker over a clean index no longer refuses a new run. Over unmerged entries a run throws `WORKING_TREE_DIRTY` (the unmerged paths in `localChanges`, `untracked: []`) whichever marker stands.
- `NO_OPERATION_IN_PROGRESS` — `continue`/`skip`/`abort` with nothing in progress; `skip` with no `REVERT_HEAD` and no `revert` line heading `sequencer/todo`.
- `NOTHING_TO_SKIP { operation }` — `skip` when the stopped step is already committed (see [Behaviour](#behaviour)).
- `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_MISSING_VALUE` — an unusable or valueless `core.abbrev`, refused before any write (**breaking**).
- `CONFIG_MISSING_VALUE` — a valueless `commit.cleanup`, on `run`, `continue`, `skip` and `abort`, before anything is touched (**breaking**).
- `CONFIG_INVALID_ENUM_VALUE` / `CONFIG_MISSING_VALUE` — on `continue` or `skip`, a `default-msg-cleanup` in `sequencer/opts` that git does not know, or that has no value (**breaking**). `default` reads as `strip`. `continue` changes nothing; `skip` has already reset.
- `INVALID_OPTION` — an unsupported revision form (`A...B`).
- `BAD_OBJECT` — a plain argument or a `^X` exclusion names an object that does not read.
- `INVALID_REVISION_RANGE` — a side of an `A..B` range names an object that does not read; `expression` is the whole range.
- `CANNOT_PICK_NON_COMMIT` — a named object reads but peels to no commit.
- `EMPTY_COMMIT_SET` — the arguments resolve to no commit.
- `REVERT_MERGE_NO_MAINLINE` — reverting a merge commit (≥2 parents) without `-m`.
- `AMBIGUOUS_OID_PREFIX` — an abbreviated commit-ish matched more than one object.
- `INVALID_SEQUENCER_TODO` — a corrupt `.git/sequencer/todo` on resume.
- `MERGE_HAS_CONFLICTS` — `continue` while the index still has unmerged entries.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` — the diff config the sequencer or stash loads, git's `basic` class: a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`); a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`); or a `diff.renameLimit` that is not an integer (`CONFIG_BAD_NUMERIC_VALUE`, `value: ''` when valueless). Raced by config line against the eager `core.*` keys, the lower line refused. `diff.renames`, `diff.algorithm` and `diff.ignoreSubmodules` are not read.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_UNKNOWN_VALUE` / `CONFIG_INVALID_ENUM_VALUE` — a pick that stops empty runs the `status` class check (see [`status`](status.md#behaviour)) after the stop state (``CHERRY_PICK_HEAD`, `sequencer/``) is written, as git's `commit` child does; the refusal leaves that state in place. A conflict stop does not run it. `continue` runs it where it commits; over a resolution committed by hand it does not run, as git spawns no `commit` child there.

See [`../errors.md`](../errors.md) for the canonical `TsgitError.data.code` list.

## See also

- Inverse: [`cherryPick`](cherry-pick.md)
- Primitives: [`mergeBase`](../primitives/merge-base.md), [`readObject`](../primitives/read-object.md)
