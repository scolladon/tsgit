# `checkout`

Switch branches or restore working-tree files from a tree-ish or the index. Two modes, selected by the option shape.

## Signature

```ts
repo.checkout(opts: CheckoutOptions): Promise<CheckoutResult>;

type CheckoutOptions = CheckoutSwitchOptions | CheckoutPathsOptions;

interface CheckoutSwitchOptions {
  readonly rev?: string;                         // omitted: HEAD
  readonly detach?: boolean;
  readonly force?: boolean;
  readonly createBranch?: CheckoutCreateBranch;  // git's `checkout -b`
  readonly guess?: boolean;                      // git's `--[no-]guess`; omitted: `checkout.guess`
}

interface CheckoutCreateBranch {
  readonly name: string;
  readonly track?: BranchTrack;                  // `--track[=direct|inherit]`
  readonly noTrack?: boolean;                    // `--no-track`
}

interface CheckoutPathsOptions {
  readonly paths: ReadonlyArray<string>;
  readonly source?: 'index' | string;            // 'index', or a revision naming a commit or a tree
}

interface CheckoutResult {
  readonly branch: RefName | undefined;
  readonly id: ObjectId;
  readonly detached: boolean;
  readonly changedPaths: number;
  readonly createdBranch?: BranchCreateResult;   // { name, id, upstream? }, as branch.create returns
}
```

`createdBranch` is set when the checkout wrote a branch ref: by `createBranch`, or by the remote-branch guess. It is absent otherwise, an unborn `createBranch` (no ref written) included. It carries the upstream the branch recorded, so a caller can rebuild git's `branch '<name>' set up to track '<remote>/<branch>'.` and `Switched to a new branch '<name>'` lines.

## Modes

| Mode | Triggered by | Effect |
|---|---|---|
| **Switch** | `{ rev }` (an omitted `rev` means HEAD) | Materialise `rev`'s tree onto the working tree, commit a new index, move HEAD. Atomic per-file. |
| **Restore from index** (default) | `{ paths }` (no `source` or `source: 'index'`) | Restore staged content into the working tree. Takes `index.lock` and writes the index (restored entries' stat data refreshed), as git's `checkout_paths` does. |
| **Restore from a revision** | `{ paths, source: <revision> }` | Restore content from the tree of a commit or tree-ish: a branch or tag name, `HEAD`, an object id or an expression such as `HEAD~1`. Index entries for the listed paths are also rewritten. |
| **Create and switch** | `{ rev, createBranch }` | Create `createBranch.name` at `rev` (with `track` / `noTrack` as [`branch.create`](branch.md) takes them), then switch to it. Refuses an invalid name (`INVALID_REF`), then a name already taken (`BRANCH_EXISTS`), then `detach` (`INVALID_OPTION`), before the work tree moves. |
| **Create from a remote-tracking ref (guess)** | `{ rev: <name> }` that no revision answers | When exactly one remote tracks `<name>`, create the local branch `<name>` from that remote-tracking ref and switch to it, as `{ rev: <ref>, createBranch: { name } }` does. See [Remote-branch guess](#remote-branch-guess). |
| **Restore a path argument** | `{ rev: <path> }` that no revision answers and no guess takes | Read `rev` as a pathspec and restore its tracked paths from the index, as `{ paths: [rev] }` does. |
| **Create on an unborn branch** | `{ createBranch }` (no `rev`) | Points HEAD at `refs/heads/<name>` and touches nothing else: no ref, index, work tree, reflog or `post-checkout`. `id` is the null object id. |

## Behaviour

- **The branch lookup runs first, whatever `detach` says.** Switch mode reads `rev` as `refs/heads/<rev>` before anything else, the way git's own branch-argument parse does. A name a branch carries attaches HEAD to that branch — or checks out the same commit detached when `detach: true`. A name no branch carries goes down git's revision ladder instead and **detaches** HEAD onto what it finds: a full object id first, then the tag and remote-tracking namespaces in gitrevisions order, then an unambiguous abbreviated id. So `detach` decides only whether a *branch* name attaches; it no longer decides how `rev` is resolved, and a tag or a remote-tracking name checks out detached without it.
- **Branch names are bytes.** `rev`, `createBranch.name` and the result's `branch` may hold escapes for bytes that are not UTF-8; see [names that are not UTF-8](../primitives/resolve-ref.md#names-that-are-not-utf-8). `HEAD` stores the bytes of such a name. On the files backend of a host whose file names cannot hold the byte (macOS, Windows, the browser), you can switch to such a branch only when `packed-refs` holds it. Writing the branch itself throws `UNSUPPORTED_OPERATION` there, so `createBranch` cannot create one.
- **The reflog entry echoes the argument you passed.** `checkout: moving from <old> to <rev>` carries `rev` verbatim — the branch name, the tag, or the object id exactly as you spelled it — where it used to abbreviate an id to seven characters. git echoes the argument it was handed.
- **`-` is `@{-1}`.** A lone `-` as `rev` names the branch the previous switch left, and the reflog entry echoes it as spelt.
- **A switch target must peel to a commit.** A tag peels to the commit it names; a tree refuses `CHECKOUT_NON_COMMIT`.
- **A `rev` no revision answers and no guess takes is a pathspec.** It is restored as `{ paths: [rev] }` restores it, from the index, under the index lock, with `post-checkout`'s file flag: its tracked paths are rewritten (local changes to them are overwritten, as git does), an unmerged match refuses `MERGE_HAS_CONFLICTS`, and nothing matched refuses `PATHSPEC_NO_MATCH`. `force` routes to the same plain restore, so an unmerged match refuses where git's `checkout -f <path>` skips it with a warning (see [known divergences](../../known-divergences.md)). The refusals run in git's order: a pathspec that cannot be read (`PATHSPEC_OUTSIDE_REPO`, `EMPTY_PATHSPEC`) first, then `createBranch` (`CHECKOUT_START_POINT_NOT_COMMIT`), then `detach` (`CHECKOUT_DETACH_PATH_ARGUMENT`), and only then the restore.
- **Dirty-tree guard.** Switch mode refuses to overwrite tracked modifications or to clobber untracked paths that would collide. Use `force: true` to override. The "is something already here?" probe does not follow symbolic links, so a **dangling** symlink at a target path counts as occupying it and refuses, rather than being silently replaced.
- **Refusal classes match git's.** Without `force`, `CHECKOUT_OVERWRITE_DIRTY` carries two arrays. `localChanges` holds an update or delete beneath a regular file, an update at a directory, and a delete at a directory that holds no untracked file. `untracked` holds an add at a file or symlink (unless ignored, which includes an occupant beneath a directory an ignore rule excludes, see [`isIgnored`](../primitives/is-ignored.md)), an add beneath an untracked file or symlink (the obstructing component, once per entry, unless the switch removes it or it is ignored), and a delete at a directory that holds an untracked file. A path beyond a symlinked directory is judged by its cached stat.
- **An exec-bit-only local change refuses.** With the bit trusted (`core.fileMode` unset or `true`, read from local config over an active `config.worktree`), a switch that rewrites a tracked regular file whose only local change is its exec bit refuses `CHECKOUT_OVERWRITE_DIRTY` with the path in `localChanges`, as git does; under `core.fileMode = false` the bit is no change and the switch proceeds. A directory standing at a tracked file's path counts as a local change here.
- **An assume-unchanged file with a drifted stat refuses.** An index entry flagged assume-unchanged (`assumeValid`) is trusted over its content, but a switch that would overwrite it refuses `CHECKOUT_OVERWRITE_DIRTY` when its stat drifted from the cached one, compared on git's `match_stat_data` fields (whole-second times; `core.trustctime` and `core.checkstat` shape the set). Content is not read.
- **`force` displaces what git displaces.** A regular file or symlink in a leading path is replaced by a directory, and a directory at the path of an added or updated entry (not a gitlink) is removed with its content. A delete beneath a regular file removes nothing. A delete at a path that is now a directory leaves the directory in place, logs git's `unable to unlink '<path>'` warning and succeeds; the index drops the entry either way.
- **A gitlink's path is only removed when it is an empty directory.** When the switch drops a gitlink, a populated directory, a regular file or a symlink at its path stays; git's `unable to rmdir '<path>'` warning is logged through `logger.warn`, naming `Directory not empty` or `Not a directory`, and the index drops the entry either way.
- **An added gitlink never counts a directory at its path as an untracked occupant.** The directory is the submodule's and is left as it is; a regular file or symlink there still refuses `untracked`.
- **A forced switch rewrites what is not up to date, whatever the target.** `force: true` — including a switch to the current commit or `HEAD` — rewrites every tracked path whose work-tree file is not up to date with the index: content or mode edits, deleted files, and an occupant in the way (a symlink where a directory is tracked). A conflicted path is reset to the target. A clean file is not rewritten, and an entry flagged assume-unchanged keeps the flag when its rewrite changes nothing.
- **A bare `HEAD` or `@` stays attached.** A switch whose `rev` is `HEAD` or `@`, with no `detach` and no `createBranch`, keeps HEAD attached to its branch and writes no reflog entry. When a branch literally named `HEAD` exists, `refs/heads/HEAD` is attached instead, as for any branch name.
- **A detached HEAD that already names the commit is left alone.** Neither `HEAD` nor its reflog is written; `post-checkout` still runs.
- **A file whose stat still matches is left in place.** A file whose stat matches the index entry in whole seconds (a same-second `chmod`, or a ctime change the config tells git to ignore) is not rewritten, as `git checkout -- <path>`, a forced switch and `reset --hard` leave it.
- **An unforced switch refreshes cached stats.** A path the switch touches whose content is unchanged gets the stat of its work-tree file in the new index, as git's does.
- **Staged changes are carried, as git's two-way merge does.** Without `force`, a switch keeps staged edits, new files and deletions on paths the switch does not change. When the target would overwrite a staged change it refuses `CHECKOUT_OVERWRITE_DIRTY` with `localChanges`. `force` keeps overwriting. Staged changes on sparse-excluded paths are kept.
- **File modes and index stats.** Files are created with git's mode (`0666` / `0777` under the process umask, no `chmod`), and each index entry is built from the written file's stat. The index `TREE` extension is repaired as git's `unpack_trees` does.
- **Writes never follow a symlink.** A write never goes through a symlink in its leading path: links are written first, and leading directories are created one component at a time. An add beyond an untracked symlink is refused naming the link.
- **Lossy entries stay off disk.** An entry whose name is not valid UTF-8 is never written or unlinked; it reads as deleted in [`status`](status.md), as git does on macOS.
- **Pruning.** Directories a checkout leaves empty are removed, as git does.
- **A switch from an unborn branch.** Once an index exists, the empty tree is the old side: staged additions are carried, a staged path the target changes refuses `CHECKOUT_OVERWRITE_DIRTY` with `localChanges`, and an untracked occupant refuses even when its content is identical. The reflog's old id and `post-checkout`'s first argument are the null object id.
- **A staged file or directory the target needs the place of.** A staged path that neither HEAD nor the target has leaves the carry when the target writes a file or a directory there. A staged directory's files are judged like deletions. A staged file in the way of a target directory blocks as an untracked occupant, unless `core.ignoreCase` is set and the file is unchanged since it was staged. While a sparse pattern is active this rule changes: in every file/directory collision between a staged path and a target path, the directory side stays in the index and the file side leaves it. A work-tree file under an in-pattern target directory is replaced without a content check; a path outside the pattern is never written or removed on disk.
- **File and directory swaps.** A path may change between file and directory. A directory being replaced by a file lets ignored occupants go (with `force`, every occupant) and refuses untracked ones; an occupant counts as ignored also when only a rule on a leading directory excludes it, so every file such a rule ignores is deleted with the directory. Without `force`, a directory holding a tracked file whose name is not UTF-8 (Linux) is not replaced: the switch refuses `CHECKOUT_OVERWRITE_DIRTY` (see [known divergences](../../known-divergences.md)).
- **Atomicity.** Per-file (matches canonical git). The index commit is atomic; working-tree writes are not all-or-nothing if power is cut mid-write.
- **Sparse checkout.** Switch mode honours the active sparse pattern on the target branch. Under it a file and a directory that collide keep the directory in the index (see the staged file or directory bullet above). A dirty out-of-pattern file the switch would hide is kept in the work tree and one warning is logged (`The following paths are not up to date and were left despite sparse patterns:`; one tab-indented path per line, then ``After fixing the above paths, you may want to run `git sparse-checkout reapply`.``) instead of refusing. The patterns fold ASCII case under `core.ignorecase`.
- **A hidden file the target deletes is deleted, edits included.** Under `sparse.expectFilesOutsideOfPatterns`, a switch deletes a skip-worktree file outside the patterns that HEAD has and the target lacks. **A local edit of it is lost**, as in git. When a directory of untracked files stands at that path the switch refuses `CHECKOUT_OVERWRITE_DIRTY`, listing the path under `untracked`; a directory of ignored files is left. `force: true` leaves the file or the directory where it stands. `changedPaths` counts each hidden path the target deletes, whether or not a file stood there.
- **`createBranch` alone on the current commit is git's no-merge path.** `{ createBranch }` with no `rev`, `force`, `detach`, `track` or `noTrack` on a born HEAD makes the branch and moves HEAD, and merges nothing: the index file is not written, so a skip-worktree bit the index read cleared (see [`readIndex`](../primitives/read-index.md)) is not stored, and an unmerged index is passed rather than refused. With a `rev` it is a real switch and refuses an unmerged index as before.
- **A held config lock stops a branch creation that records an upstream** (`createBranch` or the guess), with `RESOURCE_LOCKED`. The branch exists without its upstream, the index and the work tree are switched, and `HEAD` has not moved.
- **Sparse patterns judge a path level by level, as git does.** A non-cone directory-only rule (`dir/`) matches only a directory, and a path no rule decides inherits its nearest decided directory. A checked-out gitlink, or a directory standing at a tracked file's path, counts as a directory. The same matcher serves `reset`, the sequencer, `stash`, `merge` and `sparseCheckout`.
- **Path restore takes the index lock.** Both path-restore sources lock the index first and refuse `RESOURCE_LOCKED` when it is held. Entries of other paths keep their conflict stages. An index entry that collides file/directory with a restored entry is dropped: a tracked `d` when `d/x` is restored, tracked `d/*` when `d` is restored.
- **A skip-worktree file with a drifted stat refuses too.** Without `force`, a switch that would overwrite an entry flagged skip-worktree treats a stale stat (a rewrite with the same bytes included) as a local change, like the assume-unchanged case above; a skip-worktree entry outside the sparse patterns is exempt. A fast-forward and a merge judge it the same way.
- **`force` refuses a not-uptodate skip-worktree or assume-unchanged file.** With `force`, a switch whose target changes or drops an entry flagged skip-worktree or assume-unchanged, and whose work-tree file no longer matches the index entry, refuses `CHECKOUT_OVERWRITE_DIRTY` before any write, as git's `Entry '<path>' not uptodate. Cannot merge.`; `localChanges` names only the first such path. Under an active sparse checkout a skip-worktree entry outside the patterns is exempt; an assume-unchanged entry is always checked.
- **A written entry keeps its skip-worktree bit.** With sparse checkout off, a switch keeps the skip-worktree bit of every entry it writes; a path-scoped restore (`checkout <rev> -- <paths>`) still clears it, as below.
- **Skip-worktree paths.** A path restore leaves skip-worktree paths out of its universe: they are never written and keep their bit, so a pathspec that matches only such paths refuses `PATHSPEC_NO_MATCH` (every unmatched spelling in `patterns`) and restores nothing. With a tree source, a skip-worktree path whose tree entry (mode, id) differs from its index entry is restored and its bit cleared.
- **Path restore from the index refuses an unmerged match.** When a matched path is unmerged, the restore refuses `MERGE_HAS_CONFLICTS { count, paths }` and leaves the index and the work tree as they were. A pathspec that matches nothing is refused first (`PATHSPEC_NO_MATCH`). A restore from a revision is not refused: the tree's entry replaces the stages.
- **Path restore replaces a symlinked leading directory.** `checkout -- <paths>` and `checkout <rev> -- <paths>` rewrite an entry that lies beyond a symlinked leading directory, replacing the link. A forced switch and `reset --hard` instead keep a link whose target stat matches.
- **Path restore via globs.** `paths` accepts the same pathspec syntax as [`add`](add.md#pathspec-syntax) (git's pathspec glob; a `\` is a matching escape on POSIX and refused `PATHSPEC_OUTSIDE_REPO` under Windows path syntax). Scope is matched on raw path bytes, so a literal never restores a lossy entry through its U+FFFD view. An empty string among `paths` refuses `EMPTY_PATHSPEC` before any other pattern is read.
- **`checkout.guess` is validated on every checkout**, path restores included, and whatever `guess` says. A value no boolean reads refuses `CONFIG_BAD_BOOLEAN_VALUE` keyed `checkout.guess`; between it and the config keys every command validates (`core.*`, `branch.autoSetupMerge`, …) the one on the lower config line is refused. A repository with no work tree refuses `WORK_TREE_REQUIRED` before any of these checks.
- **`diff.ignoreSubmodules` is validated on every checkout** (switch, `-b`, path restore, `switch`, `restore`), as git's checkout callback parses it. A valueless entry refuses `CONFIG_MISSING_VALUE` and a value outside `none` / `untracked` / `dirty` / `all` refuses `CONFIG_INVALID_ENUM_VALUE`, raced by config line against `checkout.guess` and `core.ignorecase` (the lower line wins). No other `diff.*` key is read: a malformed `[diff "<driver>"]` key or `diff.renames` never refuses a checkout.

## Remote-branch guess

git's `checkout <name>` DWIM: a name no revision answers may create the local branch one remote tracks under that name.

- **When it runs.** Switch mode, when `rev` is answered by no branch, tag, remote-tracking ref or object id, and no `createBranch` is given. `guess` turns it on or off for the call; omitted, `checkout.guess` decides (the last entry wins, a valueless key is true, unset is true). `detach` and `force` do not turn it off. A lone `-` is searched as `@{-1}`, not as the branch it stands for. A `rev` holding a wildcard (`*`, `?`, `[`, `\`) is never guessed, and nothing is read for it.
- **`<remote>/<name>` is not guessed.** It resolves as a remote-tracking ref and checks out detached, as before.
- **The path probe comes first.** A `rev` no revision answers is probed as a work-tree path (any file type, a directory or a dangling symlink included) before anything judges it, `createBranch` and `detach` included; a stat failure such as `PATH_TOO_LONG` surfaces there.
- **Matching.** For each remote, in config order, the first positive fetch refspec that maps `refs/heads/<name>` gives the candidate ref, and the remote matches when that ref resolves. As in git, a negative refspec `^refs/heads/<name>` does not exclude the name.
- **Choosing.** One matching remote wins. Among several, the one `checkout.defaultRemote` names wins (compared case-sensitively); otherwise the guess refuses `CHECKOUT_REMOTE_BRANCH_AMBIGUOUS` with every matching remote, in config order. A chosen ref whose name is also a work-tree path refuses `CHECKOUT_PATH_OR_TRACKING_BRANCH`. A path with several matching remotes and no default reports the ambiguity.
- **What it writes.** The request becomes `{ rev: <ref>, createBranch: { name } }`, with every rule of that form: the track mode comes from `branch.autoSetupMerge`, `branch.<name>.remote` / `.merge` are written, the branch reflog reads `branch: Created from <ref>` (the full mapped ref), the HEAD reflog reads `checkout: moving from <old> to <name>`, and `createdBranch` reports the branch. `detach` with a guessed branch refuses `INVALID_OPTION`; a refusal of the work-tree move (`CHECKOUT_OVERWRITE_DIRTY`) leaves no branch behind.
- **No guess falls through.** When no remote matches, or the guess is off, `rev` is restored as a path argument (above).
- **Config read on the guess path only.** A valueless `checkout.defaultRemote` refuses `CONFIG_MISSING_VALUE`. The remote configuration is read as git reads it: a valueless string key under a remote (`url`, `pushurl`, `push`, `fetch`, `receivepack`, `uploadpack`, `proxy`, `proxyauthmethod`, `vcs`, `serveroption`), `remote.pushdefault`, a branch's `remote` / `merge` / `pushremote`, or a URL rewrite's `insteadOf` / `pushInsteadOf` refuses `CONFIG_MISSING_VALUE`; a remote's `mirror`, `skipDefaultUpdate`, `skipFetchAll`, `prune` or `pruneTags` holding a value no boolean reads refuses `CONFIG_BAD_BOOLEAN_VALUE`. The entry on the lower line is refused; keys outside a subsection are ignored.

## Examples

```ts
// Switch branches (or to any commit)
await repo.checkout({ rev: 'main' });
await repo.checkout({ rev: '<oid>' });

// Restore a file from the index
await repo.checkout({ paths: ['src/foo.ts'] });

// Restore a file from HEAD's tree
await repo.checkout({ paths: ['src/foo.ts'], source: 'HEAD' });

// Restore a file from another revision
await repo.checkout({ paths: ['src/foo.ts'], source: 'HEAD~1' });

// Create a branch at a start point and switch to it
await repo.checkout({ rev: 'origin/main', createBranch: { name: 'topic' } });

// Create `feat` from the one remote that tracks it, and switch to it
const { createdBranch } = await repo.checkout({ rev: 'feat' });
// createdBranch: { name: 'refs/heads/feat', id, upstream: { remote: 'origin', merges: ['refs/heads/feat'], rebase: false } }

// Turn the guess off: `feat` is read as a path argument
await repo.checkout({ rev: 'feat', guess: false });

// Force-switch through a dirty tree
await repo.checkout({ rev: 'main', force: true });
```

## Throws

- `CONFIG_BAD_BOOLEAN_VALUE` — `core.fileMode` or `core.trustctime` holds a value git refuses, in local config or an active `config.worktree`; `checkout.guess` holds one (every checkout, the lower config line winning against the other validated keys); or, on the guess path, a remote's `mirror`, `skipDefaultUpdate`, `skipFetchAll`, `prune` or `pruneTags` does. A bad `core.checkstat` refuses `CONFIG_INVALID_ENUM_VALUE` (valueless: `CONFIG_MISSING_VALUE`).
- `CONFIG_INVALID_ENUM_VALUE` — `diff.ignoreSubmodules` holds a value outside `none` / `untracked` / `dirty` / `all` (every checkout, as described above; valueless: `CONFIG_MISSING_VALUE`).
- `CONFIG_MISSING_VALUE` — on the guess path, `checkout.defaultRemote` or a remote string key the guess reads (see [Remote-branch guess](#remote-branch-guess)) has no value.
- `CHECKOUT_REMOTE_BRANCH_AMBIGUOUS { name, remotes }` — several remotes track `name` and no `checkout.defaultRemote` picks one; `remotes` lists them in config order.
- `CHECKOUT_PATH_OR_TRACKING_BRANCH { name }` — the guess chose a remote-tracking ref and `name` is also a work-tree path.
- `CHECKOUT_DETACH_PATH_ARGUMENT { argument }` — `detach` with a `rev` no revision answers and no guess takes.
- `CHECKOUT_OVERWRITE_DIRTY` — switch without `force` against a dirty working tree (an exec-bit-only change under a trusted `core.fileMode` and an assume-unchanged or skip-worktree file with drifted stat included), or with `force` against a not-uptodate skip-worktree or assume-unchanged file the target changes or drops (`localChanges` holds the first path), or whose target would overwrite a staged change (`localChanges`).
- `CHECKOUT_NON_COMMIT` — switch mode where `rev` names a tree.
- `CHECKOUT_START_POINT_NOT_COMMIT` — `createBranch` whose start point names no revision, including any start point on an unborn HEAD; `revision` and `branch` carry both.
- `BRANCH_EXISTS` — `createBranch.name` is already a branch.
- `INVALID_OPTION` — `createBranch`, or a guessed branch, combined with `detach`; checked after the name and existing-branch refusals.
- `INVALID_REF` — `createBranch.name` is `HEAD` or starts with `-` (`reason: 'branch name must not be HEAD'` / `'branch name must not start with -'`), checked before the existing-branch and `detach` refusals, on a born and an unborn HEAD alike; or `rev` cannot be spelled as a ref name and does not resolve as an object id.
- `AMBIGUOUS_OID_PREFIX` — an abbreviated `rev` matches more than one object.
- `NO_INITIAL_COMMIT` — switch mode on an unborn HEAD with no `rev` and no `createBranch`. A path restore from the index on an unborn branch succeeds, as git's does: `id` is the null object id, also passed twice to `post-checkout`.
- `MERGE_HAS_CONFLICTS { count, paths }` — a path restore from the index (a `rev` read as a path argument included, forced or not) matched an unmerged path; nothing is restored.
- `PATHSPEC_NO_MATCH { pattern, patterns }` — a positive path pattern, literal or glob (or a `rev` read as a path argument), matched nothing. The refusal is atomic and lists every unmatched positive pathspec in command-line order in `patterns` (`pattern` is the first); nothing is restored.
- `EMPTY_PATHSPEC` — an empty string among `paths`, or an empty `rev` read as a path argument; refused before any other pattern is read.
- `WORK_TREE_REQUIRED` — the repository has no work tree (bare, or opened without one); refused before any config check.

## Smudge filter drivers (`filter=<name>`)

When a path carries a `filter=<name>` attribute in `.gitattributes` and
`[filter "<name>"].smudge` is configured, `checkout` runs the smudge command over
the committed blob bytes before writing to the working tree — the file on disk
holds the **smudged** content.

- **Smudge is a stdin → stdout transform.** The blob bytes are fed to the
  command's stdin; the captured stdout is written to the working tree file.
- **Symlinks and gitlinks are not smudged.** Only regular-file content is
  passed through the smudge command, as git does.
- **Clean-only (no smudge key) ⇒ identity smudge.** If `[filter "<name>"].clean`
  is set but `smudge` is absent, the blob bytes are written verbatim — the file
  on disk is identical to the committed bytes.
- **`required` failure semantics.** If the smudge command exits non-zero:
  - `filter.<name>.required = true` — the checkout is **refused**: `checkout`
    throws `SMUDGE_FILTER_FAILED` (`{ path, filter, exitCode }`). The file is not
    written to the working tree.
  - `required` absent or `false` — the failure is a warning; raw blob bytes are
    written and `checkout` succeeds (git's fallback behaviour).
- **Named-but-unconfigured driver.** If `filter=<name>` is set but no `[filter
  "<name>"]` section (or no `smudge` key) exists in the config, blob bytes are
  written verbatim — identity smudge.
- **Independent of `diff=`.** Clean/smudge and textconv are orthogonal. A path
  with `filter=<name>` only is diffed against raw committed bytes; textconv only
  applies to paths carrying `diff=<name>`.
- **A malformed `required` value throws.** `filter.<d>.required` set to a
  value git's boolean grammar refuses throws `CONFIG_BAD_BOOLEAN_VALUE` —
  checked across every `[filter "<d>"]` section whenever `checkout` writes a
  regular file's content, even a file whose own `filter=` attribute names a
  different, unaffected driver.

**Node.** The smudge command runs through the `CommandRunner` port (same trust
model as merge drivers and hooks). In the browser / memory adapters, or in Node
with `openRepository({ command: false })`, no driver is wired and blob bytes are
written raw (identity smudge). See the [RUNBOOK](../../../RUNBOOK.md) "Operating filter
and textconv drivers" section.

## See also

- Primitives: [`materializeTree`](../primitives/internals.md#materializetree), [`buildIndexFromTree`](../primitives/internals.md#buildindexfromtree), [`synthesizeTreeFromIndex`](../primitives/internals.md#synthesizetreefromindex), [`readIndex`](../primitives/read-index.md)
- Related commands: [`reset`](reset.md), [`add`](add.md), [`rm`](rm.md), [`sparseCheckout`](sparse-checkout.md)
- Recipes: [clone + checkout](../recipes.md#clone-and-checkout)
- Rulings: [R-018](../../RULINGS.md), [R-019](../../RULINGS.md), [R-020](../../RULINGS.md), [R-1346](../../RULINGS.md)
