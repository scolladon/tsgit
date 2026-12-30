# `rebase`

Replay the commits unique to the current branch on top of another base, faithful
to `git rebase` (the **merge backend**, default since git 2.26). HEAD is detached
at the new base, each commit is replayed as a cherry-pick (3-way merge through the
shared `applyMergeToWorktree` primitive — **source author preserved, current
committer**, single parent), then the branch is updated and HEAD reattached at
finish. Commits already present upstream (cherry-pick equivalents) are dropped by
patch-id. Conflicts stop under a byte-faithful, bidirectionally cross-tool
resumable `.git/rebase-merge/` state + `.git/REBASE_HEAD`. A rebase is in
progress while its state directory exists (`rebase-merge/`, or `rebase-apply/`
without `applying`); `REBASE_HEAD` is not the marker.

Interactive editing (`rebase -i`) is supported via the `interactive` field — see
[Interactive](#interactive-rebase--i) below.

Nested namespace: `repo.rebase.{run, continue, skip, abort}`.

## Signature

```ts
interface RebaseNamespace {
  run(input: {
    upstream: string; // revision peeling to a commit: the fork-point side (`git rebase <upstream>`; `-` is `@{-1}`)
    onto?: string; // --onto <newbase>: replay onto this base instead of `upstream`
    interactive?: ReadonlyArray<RebaseInstruction>; // present → `rebase -i`
    rebaseMerges?: boolean | 'rebase-cousins' | 'no-rebase-cousins'; // --rebase-merges[=<mode>]
    autostash?: boolean; // --autostash / --no-autostash; unset reads rebase.autostash
  }): Promise<RebaseResult>;

  continue(): Promise<RebaseResult>;
  skip(): Promise<RebaseResult>;
  abort(): Promise<{ head: ObjectId; headName: string }>;
}

interface RebaseInstruction {
  action: 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';
  oid: string; // any revision naming a commit, in or out of `onto..HEAD`; a merge only on `drop`
  message?: string; // reword (required) / squash (optional combined message)
}

type RebaseResult =
  | { kind: 'rebased'; commits: ReadonlyArray<{ source: ObjectId; created: ObjectId }> }
  | { kind: 'up-to-date' }
  | { kind: 'conflict'; commit: ObjectId; conflicts: ReadonlyArray<{ path: FilePath; type: ConflictType }>; remaining: number }
  | { kind: 'stopped'; commit: ObjectId; remaining: number } // an `edit` pause
  | { kind: 'empty'; commit: ObjectId; remaining: number }; // an interactive pick that came out empty
```

## Behaviour

- **Decision.** With `mergeBase = merge-base(upstream, HEAD)`: when `onto ===
  mergeBase` the branch already sits on `onto` → `{ kind: 'up-to-date' }` (no
  reflog, no state change); when `mergeBase === HEAD` it **fast-forwards** to
  `onto` (the rebase reflog dance, zero picks); otherwise it replays
  `mergeBase..HEAD` oldest-first.
- **Unrelated histories.** When `upstream` and `HEAD` share no common ancestor,
  `mergeBase` is empty and the **whole** `HEAD` history replays onto `onto` — the
  root commit against the empty-tree base (an add-add 3-way merge), faithful to
  `git rebase <unrelated>`.
- **`--onto`.** `run({ upstream: 'main', onto: 'newbase' })` replays
  `merge-base(main, HEAD)..HEAD` onto `newbase`.
- **Commit text.** A commit the replay creates holds the source commit's names and message converted to UTF-8 through its `encoding` header, as git does, and carries no `encoding` header. A byte that stays unconverted is [repaired](../primitives/create-commit.md#behaviour). The `message`, `author-script` and squash message files of `rebase-merge/` hold the converted text, and an unconverted byte stays that byte (see [`log`'s commit text](log.md#commit-text)); in the squash files, text taken from a commit already written is the repaired one.
- **Cherry-pick-equivalent drop.** A commit whose change is already upstream
  (compared by patch-id against `mergeBase..upstream`) is removed before the
  replay loop — git's default. It is never reapplied (no `rebase (pick)` reflog).
  The patches are compared over their exact bytes, ignoring only space, TAB, CR,
  LF and the missing-final-newline marker: a commit whose non-UTF-8 edit differs
  from upstream's is replayed, and a path holding a newline is accepted. A change
  is binary as its [attributes](diff.md#binary-vs-text-decision-diff--binary-attribute)
  say, an [ignored submodule](#the-patch-file) is left out, and the lines are
  matched with `myers` and no indent heuristic, whatever a driver or
  `diff.indentHeuristic` says.
- **Reflogs.** `HEAD`: `rebase (start): checkout <onto>` · `rebase (pick):
  <subject>` per commit · `rebase (continue): <subject>` (the resolved commit) ·
  `rebase (finish): returning to <branch>`. The branch ref gets a single
  `rebase (finish): refs/heads/<b> onto <onto-oid>`; abort writes **no** branch
  entry (the branch never moved during the detached replay).
- **Conflict.** Returns `{ kind: 'conflict', ... }`, leaving HEAD detached at the
  last good pick and writing the full `.git/rebase-merge/` state + `REBASE_HEAD`.
  Resolve with `repo.add(paths)` then `repo.rebase.continue()`.
- **Patch file.** A stop writes `rebase-merge/patch` as git does: see
  [The patch file](#the-patch-file).
- **Cut line.** Under `commit.cleanup` = `scissors`, the `# Conflicts:` block of a pick or octopus stop opens with git's cut line, in `MERGE_MSG` and `rebase-merge/message`.
- **`REBASE_HEAD` lifetime.** Deleted when each todo line starts and on `abort`,
  never at the finish: a rebase whose last line stopped leaves it after
  finishing, as git does. A `squash`/`fixup` group holding a `squash` that
  closes the todo also leaves it, naming the group's last member: git commits
  that group through its message editor, which writes `REBASE_HEAD`. A
  fixup-only group, or one followed by another line, leaves none.
- **Abbreviated ids.** The ids in conflict labels and in the todo backup header have [git's length](../primitives/abbreviate-object-id.md#length-rules): `core.abbrev`, or grown from the packed-object count when unset (never below 7 by default). A fresh run takes the ids of its todo before the first pick; `continue` and `skip` look each one up when they need it.
- **`AUTO_MERGE` in an interactive rebase.** It is removed as each todo line starts, `drop` lines included (a todo of drops only removes none), and after a group holding a `squash` is committed.
- **Raw path bytes.** The replay carries non-UTF-8 path names byte-exact through the merge, the index and the new commits; results report the U+FFFD view.
- **Sparse checkout.** Under an active sparse checkout (cone or non-cone; patterns fold ASCII case under `core.ignorecase`; a linked worktree uses its own patterns) a replay follows git. A clean replay leaves a path outside the patterns skip-worktree and unwritten. A conflict stop leaves some conflicted paths unwritten (see [local files at a conflict stop](merge.md#local-files-at-a-conflict-stop)), and a clean outcome outside the patterns, blob-backed or line-merged, stays unwritten and skip-worktree; the line-merged bytes are staged as a blob. An out-of-pattern file that is present in the work tree and up to date is removed and marked skip-worktree. One that is not up to date (content differs; a type or mode change; an occupant that is not a regular file or symlink; a path behind a symlinked leading directory) is kept, its entry unchanged, and one warning is logged through the logger: `The following paths are not up to date and were left despite sparse patterns:`, one tab-indented path per line, then ``After fixing the above paths, you may want to run `git sparse-checkout reapply`.`` The executable bit counts as a change only when `core.filemode` is not `false`; a symlink entry checked out as a file is not a type change when `core.symlinks` is `false`.
- **Conflict path safety.** Before any conflict is materialised, every
  outcome/conflict path the replay is about to write is checked in one pass
  against git's own index-entry name rules (absolute path; `.`, `..`, or empty
  segment; `.git`/`.gitmodules` alias) — a hostile path anywhere in the set
  refuses the whole write with `INVALID_INDEX_ENTRY`, atomically, before the
  first byte lands, whether or not it is the path a straightforward per-entry
  write would reach first.
- **Resume.** `continue` commits the resolution (preserved author from
  `author-script`, current committer, `rebase (continue)` reflog) and replays the
  rest; `skip` discards the conflicted commit and replays the rest; `abort`
  hard-resets the working tree + index to the pre-rebase tip and reattaches
  `head-name` (`rebase (abort): returning to <name>`). The `.git/rebase-merge/`
  state is byte-faithful to git, so a tsgit-started rebase can be finished with
  `git rebase --continue`, and vice-versa.
- **Detached HEAD.** Rebasing a detached HEAD records `head-name = detached HEAD`;
  finish leaves HEAD at the new tip (no `returning to` entry), abort returns HEAD
  to the original oid.
- **Gitlinks.** The pre-flight judges a staged gitlink change by its submodule
  ignore mode. A configured `none`, `dirty` or `untracked` refuses
  `WORKING_TREE_DIRTY` before HEAD moves, a gitlink removed from the index
  included; under `all`, or with no `.gitmodules` row, the change is let through
  and **carried**: the checkout of `onto` keeps it in the index and the replayed
  commit records it, a removal included. The ignore modes read by the pre-flight
  are kept for the whole run (git's in-process submodule config), so each pick
  judges the index by them even when `onto`'s `.gitmodules` differs.
- **Checkout of `onto`.** git's two-way rule decides what a staged path
  becomes: one HEAD and `onto` agree on is kept, one the index already holds as
  `onto` does is kept, anything else refuses `CHECKOUT_OVERWRITE_DIRTY
  { localChanges }` before HEAD moves, with nothing written.
- **First pick refused over a staged change.** When the todo opens with a pick, a
  staged change the pre-flight let through but the pick judges dirty (a gitlink
  move under only `diff.ignoreSubmodules = all`, which is porcelain-only) leaves
  git's rescheduled-pick state: `rebase-merge/` holding `done` (the refused pick
  included), `git-rebase-todo` with the pick, `end` and `msgnum`, no `message` or
  `author-script`, plus `REBASE_HEAD`, and the staged change is dropped by the
  hard reset of the detach. `continue` refuses `WORKING_TREE_DIRTY` again until
  the change is unstaged, then replays the pick, which `done` lists a second time
  as git's does; `skip` hard-resets and replays the rescheduled pick and the
  rest; `abort` restores the branch and hard-resets the index. A todo opening
  with a `label` or a `reset` (`--rebase-merges`) never refuses: the reset sets
  the index to `onto`'s tree, carried change included, before any pick runs.
- **Start checks out before HEAD moves.** `run` (flat or interactive, and the fast-forward onto `onto`) checks out `onto`'s tree as an unforced two-way checkout, before HEAD moves and before any rebase state is written. An untracked file or symlink in the way refuses (`untracked`; ignored ones are overwritten, including one beneath a directory an ignore rule excludes), leaving HEAD on the branch, the work tree, the absence of `rebase-merge/` and of `ORIG_HEAD` as they were; a recorded autostash is re-applied.
- **A hidden file `onto` deletes is deleted, edits included.** Under `sparse.expectFilesOutsideOfPatterns`, moving onto `onto`, a fast-forward included, deletes a skip-worktree file outside the patterns that `onto` lacks. **A local edit of it is lost**, as in git. When a directory of untracked files stands there the start refuses `WORKING_TREE_DIRTY`, listing the path under `untracked`.
- **Local files at a conflict stop.** A pick that conflicts at a skip-worktree file may write over its local edit, or **delete a directory standing there**, a whole repository included, as git does. The conditions are on [`merge`](merge.md#local-files-at-a-conflict-stop).
- **Interactive start builds git's list first.** An interactive `run` builds git's generated todo before HEAD moves. An object missing from the upstream side refuses with `OBJECT_NOT_FOUND`, leaving HEAD on the branch, no `ORIG_HEAD` and no `rebase-merge/`, as git exits 128.
- **`git-rebase-todo.backup`.** The first stop of a fresh rebase writes `rebase-merge/git-rebase-todo.backup` once, as git does: one `pick <oid> # <subject>` per commit of git's generated list (oldest first, upstream patch-identical commits excluded), under the `# Rebase <up>..<head> onto <onto> (<n> commands)` header (ids abbreviated as above) and the help block, whatever the interactive instructions say (verbs and order). `continue` and `skip` never rewrite it. A refused todo writes it too.
- **`# empty` mark.** A commit empty by origin carries git's ` # empty` after its subject in the backup, `done` and `git-rebase-todo`, flat, under `rebaseMerges` and interactive.
- **`abort`, `skip` and the `reset` step protect untracked files.** These reset like git's untracked-protecting hard reset: tracked paths are rewritten, an occupant is displaced as in [`reset`](reset.md#behaviour), and an untracked file or symlink where the reset adds a path (at the path or in a leading component), a directory holding an untracked file where it adds or deletes one, refuse with `WORKING_TREE_DIRTY`, every offending path listed in `untracked`. Ignored occupants are overwritten, including those beneath a directory an ignore rule excludes. A refused `abort` or `skip` keeps `rebase-merge/` and HEAD; a refused `reset <label>` step stays at the head of `git-rebase-todo` and at the end of `done`. The `skip` of an `edit` stop and of a rescheduled pick resets the same way. An unmerged path holding a directory with an untracked file refuses; a file there is overwritten.
- **`abort`, `skip` and the `reset` step refuse a not-uptodate skip-worktree file.** The reset refuses `WORKING_TREE_DIRTY` before any write when a skip-worktree or assume-unchanged entry it changes or drops has a work-tree file whose stat no longer matches its index entry (git's `Entry '<path>' not uptodate. Cannot merge.`); `abort` and `skip` list every such path in `localChanges`, and keep `rebase-merge/` and HEAD. Under an active sparse checkout a skip-worktree entry outside the patterns is exempt; an assume-unchanged entry is always checked. See [`reset`](reset.md#behaviour).
- **A refused line is rescheduled.** A `pick`, `edit`, `reword`, `squash` or `fixup` line whose merge or checkout an untracked occupant refuses (fast-forwards included; on `run`, `continue` and `skip`, flat or interactive) throws `WORKING_TREE_DIRTY` and leaves git's rescheduled state: HEAD stays on the last replayed commit, the line heads `git-rebase-todo` and is appended to `done` (`msgnum` counts `done`; `end` counts `done` plus the todo minus one), `REBASE_HEAD` names the line's commit and `author-script` holds its author, and `amend`, `message`, `patch` and `stopped-sha` are removed. Under `rebaseMerges` it also writes `refs-to-delete`, so a later `git rebase --abort` deletes `refs/rewritten/*`. Inside a squash/fixup group the group files (`current-fixups` with the refused member, `rewritten-pending`, `message-squash`, and `message-fixup` for a fixup-only group) take their place. `continue` refuses a staged change (`localChanges`) and otherwise retries the line, which a second refusal appends to `done` once more; `skip` resets as above and retries it. A `merge -C` line keeps throwing without rescheduling. A merge driver whose `%A` output cannot be read back reschedules the pick the same way (`rebase-merge/` state, `REBASE_HEAD`), as git does.
- **State files for the empty-commit policy and the rewrite list.** `drop_redundant_commits` is written on a flat start only (git's `--empty=drop` default) and is absent from an interactive start, whose policy is to stop; a resume leaves the file as the start wrote it. `rewritten-list` is written only once it holds a rewrite. A pick dropped as already upstream is not written to it.
- **Empty-pick policy on resume.** `continue` and `skip` (flat or interactive) read the policy back from git's start files: `keep_redundant_commits` (wins when both exist) commits a pick that came out empty; `drop_redundant_commits` drops it; neither stops on it with `{ kind: 'empty' }`. Under `drop`, an emptied `edit` line is dropped but the rebase still stops at it with nothing to amend (`{ kind: 'stopped' }`, no `amend` file, HEAD on the previous commit); an emptied `squash`/`fixup` member is dropped, its message still joins the group's combined message when a later member commits, and it is left out of `rewritten-list`. So a rebase started interactively keeps stopping on empty picks across every resume, and a flat one keeps dropping them.
- **Refusals.** A dirty index/working tree (`WORKING_TREE_DIRTY`), an operation
  already in progress (`OPERATION_IN_PROGRESS`; `run` checks its own state
  directory before the other pending markers, and refuses with operation `am`
  while `rebase-apply/applying` exists), an unborn branch
  (`NO_INITIAL_COMMIT`), no work tree (`WORK_TREE_REQUIRED`).

## The patch file

`rebase-merge/patch` holds the stopped commit against its parent, byte for byte as
git writes it. It is empty for a root commit and for a merge commit.

- **Files.** Only top-level files, symlinks and gitlinks are listed; a change
  inside a directory is absent, and a file turned into a directory shows as a
  delete. There is no rename or copy detection, whatever `diff.renames` says.
- **Ids.** `index` lines have [git's length](../primitives/abbreviate-object-id.md#length-rules)
  (`core.abbrev`, or grown from the packed-object count), measured once the
  stopped merge has written its blobs.
- **Names.** Unusual names are quoted as git quotes them, and non-UTF-8 bytes are
  kept. `core.quotePath = false` leaves high bytes unescaped.
- **Binary.** The `diff` and `binary` attributes decide first, then
  `diff.<driver>.binary` (`diff.default.binary` for a path with no known driver),
  then `core.bigFileThreshold` and the NUL sniff.
- **Hunk headings.** A driver's `xfuncname` / `funcname` picks the heading; a
  driver with no configured pattern uses git's built-in one, when it has one.
  `[diff "default"]` serves a path with no `diff` attribute, an unknown driver
  name, `diff=default` and the missing side of an add or delete. A known driver
  never falls back to it. With no pattern, a line starting with a letter, `_` or
  `$` heads the hunk.
- **Line matching.** A driver's `algorithm` applies (`diff.default.algorithm`
  only under `diff=default`; an unknown value is ignored), and so does
  `diff.indentHeuristic`. `diff.algorithm` is not read.
- **Blank context.** `diff.suppressBlankEmpty` writes an empty context line with
  no leading space.
- **Ignored submodules.** A submodule under `submodule.<name>.ignore = all`
  (repository config over `.gitmodules`) is left out. `.gitmodules` is read once
  per run. `diff.ignoreSubmodules` is not applied.
- **Not applied.** A driver's `textconv`, `command` and `wordRegex`, and the
  format keys such as `diff.context` and `diff.noprefix`.
- **Invalid heading pattern.** A pattern that does not compile, or ends on a `!`
  line, throws `INVALID_HUNK_HEADING_PATTERN` for any file git does not call
  binary, a mode-only change or an empty file included. The stop is written
  first, with no `amend` file; `continue`, `skip` and `abort` work from it.

## Autostash (`--autostash`)

With `autostash: true` (or `rebase.autostash`), a dirty tree is stashed as git's
`stash create "autostash"` does (`On <branch>: autostash`, logged `Created
autostash: <abbrev>`) and the tree reset before the rebase. The stash oid is kept in
`.git/rebase-merge/autostash` while the rebase is stopped. When the rebase finishes,
aborts, or turns out up to date, the stash is re-applied (`Applied autostash.`); a
conflicting or refused re-apply (any `TsgitError`, such as `MERGE_HAS_CONFLICTS` or
`STASH_APPLY_WOULD_OVERWRITE`) stores the stash in `refs/stash` with the reflog
message `autostash` and logs git's warning, carrying the refusal's `code` when
there was one. A start whose checkout of `onto` refuses re-applies the autostash too, as does any start refused before the autostash is recorded. An autostash with a change to a non-UTF-8 name that cannot be restored is not applied: it is stored in `refs/stash` in the same way, and the warning carries `UNSUPPORTED_OPERATION`. The autostash refuses with that code when its reset would replace a directory holding a tracked file with such a name (see [`stash`](stash.md#byte-exact-paths)). An intent-to-add entry whose path is present in the work tree refuses the autostash with `WORKING_TREE_DIRTY`, and a blob missing beside a local change refuses it with `OBJECT_NOT_FOUND`, as `stash push` does (see [`stash`](stash.md#throws)).

## Recreating merges (`--rebase-merges`)

`rebaseMerges: true` (git's default `no-rebase-cousins`) or `'rebase-cousins'`
runs git's `--rebase-merges` todo instead of flattening the branch:

- **Todo.** git's script, byte for byte: `label onto`, one block per merged
  branch tip and per `HEAD`, each opened by `reset <label>` (a blank line before
  it), `pick` lines, `label branch-point` on a commit with several children,
  `label <name>` on each merged tip (its `refs/heads/` name, else the name the
  merge subject quotes, sanitized), and `merge -C <oid> <label> # <subject>`.
  Commits already upstream are left out; an originally empty one is kept, its
  `pick` line ending in git's ` # empty` mark. A block
  rooted outside the range resets to that commit's abbreviation, unless
  `'rebase-cousins'` resets it `onto`.
- **Run.** A `label` names HEAD `refs/rewritten/<label>` (no reflog; the refs are
  deleted when the rebase finishes or aborts, `refs-to-delete` lists them on a
  stop). A `reset` moves HEAD (`rebase (reset): '<label>'`, no entry when HEAD
  does not move), the index following git's one-way merge: a staged gitlink
  change carried past the pre-flight becomes the label's entry, the submodule
  checkout left alone. A `pick` or `merge` whose parents are unchanged fast-forwards
  (`rebase: fast-forward`). Otherwise `merge -C` merges HEAD with the label and
  commits with the original message and author (`rebase (merge): <subject>`); a
  label HEAD already contains leaves the merge out. The merge runs over every
  merge base of HEAD and the label: with several (a criss-cross) they are merged
  into the same virtual base as in [`merge`](merge.md#merge-bases), labels
  included.
- **Merge conflict.** Stops with `MERGE_HEAD` (no line feed), `MERGE_MODE`
  (`no-ff`), `MERGE_MSG` and `message` holding the original message, an empty
  `patch`, and the merge recorded in `rewritten-list` against HEAD, as git does.
  `continue` commits the two-parent merge (`rebase (continue): <subject>`);
  `skip` drops it.
- **Octopus.** A `merge -C <oid> <label> <label> …` with more than two parents is
  recreated. Parents unchanged: it fast-forwards. Otherwise HEAD is merged with
  each label in order and one commit carrying every parent is made with the
  original message and author. A conflict in the last head stops with
  `MERGE_HEAD` holding one line per head; `continue` commits every `MERGE_HEAD`
  parent and `skip` drops the merge. A failure in an earlier head returns
  `{ kind: 'conflict', conflicts: [] }`, as git stops there with nothing to resolve.
- **Refusals.** `INVALID_OPTION` (`rebaseMerges`) alongside `interactive`.

## Interactive (`rebase -i`)

Passing `interactive` selects the interactive engine: the array **is** the
post-`$EDITOR` todo (a library has no editor — you supply the edited instruction
list as data). It is processed top-to-bottom, replacing the default
pick-everything todo. The non-interactive path (no `interactive` field) is
unchanged.

```ts
await repo.rebase.run({
  upstream: 'HEAD~3',
  interactive: [
    { action: 'pick',   oid: a },
    { action: 'reword', oid: b, message: 'clearer subject' },
    { action: 'squash', oid: c }, // melds into b's reworded commit
    { action: 'drop',   oid: d },
  ],
});
```

- **Verbs.** `pick` (replay), `reword` (replay + amend message), `edit` (replay
  then pause for amending), `squash` (meld into the previous commit, combining
  messages), `fixup` (meld keeping only the previous message), `drop` (skip).
- **Messages.** `reword` requires `message`; `squash` takes an optional
  `message` (the combined message), defaulting to git's combination template.
  In the template, a `squash` member's subject that opens with `squash!`,
  `fixup!` or `amend!` is commented out.
- **Fast-forward.** Unchanged leading picks fold into `rebase (start)` and any
  commit that linearly continues HEAD is fast-forwarded (original oid kept) — an
  all-`pick` `-i` is a byte-identical no-op, exactly like git.
- **`edit`.** Returns `{ kind: 'stopped', commit, remaining }` with HEAD detached
  at the produced commit and an `amend` marker on disk. Amend the tree (e.g.
  `repo.add(...)`), then `continue()` (an unchanged tree keeps the commit; a
  changed tree amends it). The amended commit takes its message from
  `rebase-merge/message`, hand edits included, with comment lines and surplus blank
  lines stripped, as git does. `skip()` drops the edit; `abort()` unwinds.
- **squash/fixup chains.** Reproduced faithfully — each member commits with the
  running combination template, cleaned only at the group's end (R-237).
- **Empty pick.** A `pick`, `reword` or `edit` whose clean replay leaves HEAD's
  tree unchanged, and whose commit was not empty by origin, stops as
  `git rebase -i` (`--empty=stop`) does: `{ kind: 'empty', commit, remaining }`.
  Nothing is committed for it; HEAD stays detached on the previous commit and
  the branch does not move. `rebase-merge/done` ends with the line, `message`
  and `MERGE_MSG` hold the commit's original message (a `reword` message is not
  used), `CHERRY_PICK_HEAD` and `REBASE_HEAD` name the commit, and no `amend`
  file is written. `continue` with nothing staged drops the pick, as `skip`
  does; staged changes are committed with the pick's message and author
  (`rebase (continue): <subject>`); `repo.commit({ allowEmpty: true, … })`
  before `continue` keeps it as an empty commit (`commit (rebase): <subject>`,
  the picked commit's author). `continue` and `skip` remove `MERGE_MSG` and
  `CHERRY_PICK_HEAD`. A commit empty by origin is kept. Flat runs still drop
  such a pick.
- **Empty meld.** A `squash`/`fixup` member whose clean meld would leave the
  group commit with its parent's tree also stops `{ kind: 'empty' }`, with git's
  group files (`amend`, `current-fixups`, `message-squash`, `rewritten-pending`,
  `message-fixup` for a fixup-only group), `MERGE_MSG`, `REBASE_HEAD` and
  `AUTO_MERGE`, the meld staged. `continue` amends the group commit to the empty
  tree; `skip` keeps it as it was.
- **Any commit may be named.** A line takes any commit git resolves, including
  one outside the range, an ancestor of `onto` (it stops empty), a tag (peeled)
  or a revision expression.
- **Refusals.** An empty list, a revision that is empty or holds whitespace or a NUL, a
  `reword` without a `message`, or a
  `reword`/`squash` whose `message` cleans to empty throw `INVALID_OPTION`,
  leaving nothing. git's todo faults (an unresolvable revision, a missing
  object, a non-commit by peeled type, a merge commit on any verb but `drop`, a
  `squash`/`fixup` before any applied line) throw `REBASE_TODO_INVALID` listing
  every faulty line (`faults`: a reason and a 1-based line number each), after
  `pre-rebase`, `ORIG_HEAD`, the detach at `onto` and `post-checkout`, leaving git's
  not-started state (the seven files; `autostash` kept). `abort()` is the exit.
  `continue` and `skip` re-refuse while the todo still has a fault; once
  `git-rebase-todo` is repaired (for example by `git rebase --edit-todo`) they
  replay it from HEAD. A revision on which git's parser itself dies (`@{u}` with
  no upstream, `@{N}` past the reflog) propagates that error instead, leaving
  `rebase-merge/` with HEAD still attached. A resumed `reword` or `squash`
  uses the commit's own message: the not-started state keeps no supplied
  message, so the route after a refusal that must keep a message is `abort()`
  then `run()` again. A resumed todo file left empty (zero bytes) refuses
  `REBASE_TODO_INVALID` with an empty `faults` list, as git's `no commits parsed` (a todo holding only comments or blank lines finishes, as in git);
  one repaired to hold `label`, `reset` or `merge` lines (or their aliases), a
  `fixup -C` or `fixup -c` line, or an `exec`, `break` or `update-ref` line,
  refuses `INVALID_OPTION` (`abort` still works; see [known divergences](../../known-divergences.md)).
  A resumed todo reads every line form git does (one-letter verbs, indentation,
  text after the object name, an unterminated last line), numbers a fault by its
  line in the file, and keeps each line and the comments before it as written in
  `done` and the todo. An all-`drop` list finishes with the branch at `onto`.
- **`post-rewrite amend`.** Each `squash` or `fixup` amends the group commit, so the `post-rewrite` hook also runs with `amend`, fed `<previous> <created>` for that commit, once per meld commit, besides the `rebase` call at the end. A `reword` amend, and the group re-commit that follows a skipped meld member, fire it too.

## Hooks the sequencer fires

| Step | Hooks, in order |
|------|-----------------|
| Rebase start (flat, `rebaseMerges`, interactive, a refused todo, `pull` rebasing), once the rebase state is written | `post-checkout` (`<orig head> <start> 1`) |
| `reword` amend | `pre-commit`, `prepare-commit-msg` (`COMMIT_EDITMSG commit HEAD`), `commit-msg`, `post-commit`, `post-rewrite amend` |
| Group re-commit after a skipped meld member | `prepare-commit-msg` (`COMMIT_EDITMSG commit HEAD`) … `post-commit`, `post-rewrite amend` |
| `continue` commit, including the amend of an `edit` stop | `prepare-commit-msg` (`COMMIT_EDITMSG message`) … `post-commit`, plus `post-rewrite amend` for the amend of an `edit` stop |
| Pick, flat or interactive (also the pick step of `edit` and `reword`) | `prepare-commit-msg` (`COMMIT_EDITMSG message`), `post-commit` |
| Recreated two-parent `merge -C` | `prepare-commit-msg` (`COMMIT_EDITMSG message`), `post-commit` |
| `fixup` / `squash` meld | `prepare-commit-msg` (`COMMIT_EDITMSG message`), `post-commit`, `post-rewrite amend` |
| Octopus merge | `pre-merge-commit`, `prepare-commit-msg` (`MERGE_MSG merge`), `commit-msg`, `post-merge 0` |

A pick, a recreated two-parent `merge -C` and a `fixup` / `squash` meld never run
`pre-commit` or `commit-msg`. A pick that fast-forwards fires nothing.

- **A refusing hook.** When a blocking hook exits non-zero (a `reword`, the group
  re-commit on `skip`, the `continue` commit, an octopus), the sequencer first
  writes git's stop state, then `run`, `continue` or `skip` throw `HOOK_FAILED`
  (`hook`, `exitCode`, `stderr`). `continue`, `skip` or `abort` resume it. A
  message hook that empties the message is a refusal too: the stop is written
  the same way, then `EMPTY_COMMIT_MESSAGE` is thrown. That is `commit-msg` on
  a `reword` and on an octopus, and `prepare-commit-msg` on the `continue`,
  `edit`-amend and group re-commit paths, which run no `commit-msg`.
  A refusing `prepare-commit-msg` on a pick or a `merge -C` stops as a conflict
  does, with no amend: a pick writes the plain message to `MERGE_MSG` and
  `rebase-merge/message` and records `CHERRY_PICK_HEAD`; a `merge -C` records
  `MERGE_HEAD` and `MERGE_MODE`; a meld writes the group files. `HOOK_FAILED`
  follows. A last `squash` whose hook empties the message throws
  `EMPTY_COMMIT_MESSAGE`; a pick, a `merge -C` or another meld commits an empty
  message. A failing `post-commit` is ignored.
- **`SQUASH_MSG` at a squash-group stop.** When the stopping member is the **last** line of a group that holds a `squash`, the stop writes git's `SQUASH_MSG` draft, the combined message beginning `# This is a combination of <n> commits.`. It is written at each stop of that member: a conflict, a refusing `prepare-commit-msg` hook and an empty meld. A member followed by another `squash` or `fixup` leaves none. `continue` removes it.
- **A staged change from `pre-merge-commit`.** The octopus is committed with the
  tree from before the hook; the change stays staged, and the next pick or real
  two-parent merge refuses with `WORKING_TREE_DIRTY` and is rescheduled. A next
  octopus is not rescheduled: it stops as git's failed merge does
  (`conflict` with no conflicts, `ORIG_HEAD` and `AUTO_MERGE` recorded, `AUTO_MERGE`
  naming the index tree, no `MERGE_HEAD`, no `MERGE_MSG`).
- **`COMMIT_EDITMSG`.** On the `reword` and squash-chain editor paths, and on the
  `continue` commit after a conflict, it holds the
  message only, without git's editor template ([known divergence](../../known-divergences.md)).
  A pick or a meld writes it only when a `prepare-commit-msg` hook exists (a custom
  `HookRunner` without the optional `find` counts as having one); `merge -C` and the
  last `squash` always write it.
- **The message after the hook.** It is read back verbatim, unless `commit.cleanup`
  is `strip` (comment lines removed) or `whitespace` / `scissors` (cleaned
  accordingly). Comment lines open with `core.commentChar` /
  `core.commentString` (`#` by default), except in a group's template, where
  they open with `#`. The last `squash` of a group is cleaned as `git commit`
  cleans an editor's text: `strip` when `commit.cleanup` is unset; `verbatim`
  keeps the whole template; `whitespace` keeps its comment lines; `scissors`
  also ends the text at a cut line. When its todo line carries a `message`, that
  text stands in for git's editor: the hook sees git's combined template, the
  given message then replaces the hook's text, and is cleaned the same way.
  A valueless `commit.cleanup` refuses `run`, `continue` and `skip` with
  `CONFIG_MISSING_VALUE` once work is due, where git dies: `run` after `pre-rebase` and the autostash
  is recorded (`rebase-merge/` then holds only `autostash`), `continue` after its
  unstaged and unmerged checks, `skip` after its hard reset (the stop's
  `AUTO_MERGE`, `CHERRY_PICK_HEAD` and `MERGE_MSG` are gone; `REBASE_HEAD`,
  `ORIG_HEAD` and the rest of `rebase-merge/` stay). `abort` still works.
- **A staged change from a hook.** It rides into the next pick's commit; there is no
  refusal, except where that pick writes the staged path (an addition, an edit or a
  deletion there): the pick is refused (`WORKING_TREE_DIRTY`, the path in `localChanges`)
  and left rescheduled, with `rebase-merge/`, `ORIG_HEAD`, `REBASE_HEAD` and the staged
  index kept, so `continue` retries it and `abort` restores. A recreated two-parent `merge -C` merges from HEAD's tree and ignores it: the
  merge result becomes the index, a staged edit or deletion of a path the merge leaves
  alone returns to the work tree as an unstaged change, and a staged addition counts as
  an untracked file, refused only where the merge writes that path (`WORKING_TREE_DIRTY`
  with the path in `untracked`; a work-tree edit of a path the merge changes lists it in
  `localChanges`). A refused `merge -C` keeps `rebase-merge/`, the index as it was, and
  records `MERGE_HEAD` (no line feed) and `MERGE_MODE`. An octopus refuses the change as
  a next octopus does, above.
- **Cross-stop messages (limitation).** Inline `reword`/`squash` messages are
  consumed during the single `run()` pass and are **not** carried across a stop.
  A `reword`/`squash` scheduled *after* a conflict or `edit` stop replays with
  its original / default message on `continue()`.

## Throws

- `WORKING_TREE_DIRTY` — `run` against a dirty index / working tree; `continue` while a refused first pick's staged change is still in the index.
- `WORKING_TREE_DIRTY` — also `abort` / `skip` and the `--rebase-merges` `reset` step against a not-uptodate skip-worktree or assume-unchanged file (`localChanges`, every path for `abort` / `skip`).
- `CHECKOUT_OVERWRITE_DIRTY` — the checkout of `onto` would overwrite a staged path HEAD and `onto` disagree on and the index does not hold as `onto` does (`localChanges`); nothing is written.
  An untracked occupant of a path the checkout adds refuses the same way (`untracked`).
- `INVALID_INDEX_ENTRY` — a conflicting replay's outcome or conflict path fails
  git's own index-entry name rules. Every path the conflict write is about to
  touch is checked in one pass before any of them is written, so a hostile
  path anywhere in the batch refuses the whole write, atomically.
- `OPERATION_IN_PROGRESS` — a rebase is already in progress, or an `am` is. A leftover `MERGE_HEAD`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` no longer refuses `run`, as in git; with unmerged entries it throws `WORKING_TREE_DIRTY`. A rebase is detected by its state directory, not
  by `REBASE_HEAD`; `run` reports `rebase` first when that directory exists,
  and `am` while `rebase-apply/applying` exists.
- `NO_INITIAL_COMMIT` — `run` on an unborn branch.
- `CONFIG_MISSING_VALUE` — a valueless `commit.cleanup` once `run`, `continue` or `skip` has work due (see [Hooks the sequencer fires](#hooks-the-sequencer-fires)); `run` keeps a recorded autostash and `skip` keeps its reset, as git does.
- `HOOK_FAILED` — a blocking hook the sequencer fires refused (see [Hooks the sequencer fires](#hooks-the-sequencer-fires)); git's stop state is already written.
- `REBASE_TODO_INVALID` — an interactive todo git's parser faults, or a resumed todo file left empty: `faults` lists every faulty line (reason, 1-based line number; empty for an empty todo). git's not-started state is left; `abort()` restores.
- `OBJECT_NOT_FOUND` — an interactive `run` whose generated todo meets an object missing from the upstream side; nothing is written.
- `WORK_TREE_REQUIRED` — `run`/`continue`/`skip`/`abort` against a repository with no work tree (bare, or opened without one).
- `NO_OPERATION_IN_PROGRESS` — `continue`/`skip`/`abort` with no rebase in progress.
- `MERGE_HAS_CONFLICTS` — `continue` while the index still has unmerged entries.
- `AMBIGUOUS_OID_PREFIX` — an abbreviated `upstream`/`onto` matched more than one object.
- `INVALID_OPTION` — an interactive todo with an empty `oid` or one holding whitespace or a NUL (nothing written), an empty list, a `reword` without a `message`, or a
  `reword`/`squash` whose `message` cleans to empty; a resumed todo holding `label`/`reset`/`merge`, `fixup -C`/`-c`, `exec`, `break` or `update-ref` lines.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` — the diff config the sequencer loads, read once `run` is past the up-to-date check and before an autostash is made (a dirty tree is left as it was, with no stash, as git's `Cannot autostash`), git's `basic` class: a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`); a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`); or a `diff.renameLimit` that is not an integer (`CONFIG_BAD_NUMERIC_VALUE`, `value: ''` when valueless). Raced by config line against the eager `core.*` keys, the lower line refused. `diff.renames`, `diff.algorithm` and `diff.ignoreSubmodules` are not read.
- `CONFIG_BAD_BOOLEAN_VALUE` — also a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar, raced by config line like the keys above; and a `core.quotePath` outside it, which every command that reads the core config refuses before any write.
- `CONFIG_INVALID_ENUM_VALUE` / `CONFIG_MISSING_VALUE` — an unknown or valueless `submodule.<name>.ignore` in the repository config, or a `path`, `url`, `update`, `branch` or `ignore` without a value on any row of the working `.gitmodules`, for a submodule the rebase meets; nothing is written.
- `INVALID_HUNK_HEADING_PATTERN` — a diff driver's heading pattern is invalid when a stop makes [the patch file](#the-patch-file); the stop is already written.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_UNKNOWN_VALUE` / `CONFIG_INVALID_ENUM_VALUE` — a pick or meld that stops empty (or a `continue` that commits) runs the `status` class check where git's `commit` child would, and a `continue` over a resolution committed by hand does not; see [`status`](status.md#behaviour).

See [`../errors.md`](../errors.md) for the canonical `TsgitError.data.code` list.

## See also

- Building block: [`cherryPick`](cherry-pick.md) (each replay is a cherry-pick)
- Primitives: [`mergeBase`](../primitives/merge-base.md), [`readObject`](../primitives/read-object.md)
