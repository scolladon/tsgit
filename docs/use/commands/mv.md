# `mv`

Rename or move tracked paths, updating **both** the index and the working tree —
faithful to `git mv`. The working file is renamed as-is and the source's index
entry (blob id + mode) is copied to the destination, so an unstaged edit travels
with the file while the staged content is preserved.

Each moved entry is refreshed at its new path, as git's `rename_index_entry_at` does. An
entry whose content is unchanged takes the stat the rename left. An entry whose content
differs keeps the stat it was read with, so a later comparison still sees it as changed, and
the index write smudges it (records size 0) when it is racy and its stat still matches. A
skip-worktree entry is left as it is. `mv` therefore reads, and hashes, a moved file whose
stat changed.

A submodule moves too, named alone or inside a directory (see [Submodules](#submodules)).

Every `(source → target)` pair is planned before the first rename. A refusal met while planning
moves nothing (unless `skipErrors`). A refusal met by a later step stops there: a refused rename,
`.gitmodules`, a `.git` file, a config. It undoes nothing and leaves the index unwritten, as
`git mv` does.

## Signature

```ts
repo.mv(
  sources: ReadonlyArray<string>,
  destination: string,
  opts?: {
    force?: boolean;
    dryRun?: boolean;
    skipErrors?: boolean;
  },
): Promise<MvResult>;

interface MvMove {
  readonly from: FilePath;
  readonly to: FilePath;
}

type MvSkipReason =
  | 'source-not-tracked'
  | 'source-directory-empty'
  | 'bad-source'
  | 'destination-exists'
  | 'into-self'
  | 'destination-beyond-symlink'
  | 'conflicted'
  | 'destination-directory-missing'
  | 'multiple-sources-same-target'
  | 'rename-failed';

interface MvResult {
  readonly moved: ReadonlyArray<MvMove>; // one per moved index entry, sorted by `from`
  readonly skipped: ReadonlyArray<{ readonly source: FilePath; readonly reason: MvSkipReason }>;
}
```

An existing **directory** takes each source under it, keeping its basename. A destination ending
in `/` that names a symbolic link to a directory is such a directory. Otherwise the call is a
single rename:

- Several sources need an existing directory (`MV_DESTINATION_NOT_DIRECTORY`).
- A source that is a directory, or a link to one, takes an absent destination written with a
  final `/` as its new name. A submodule is such a source.
- A file or a link to a file refuses that destination (`MV_DESTINATION_DIRECTORY_MISSING`).

A target that the index holds and the disk does not is free without `force`, merged or not. The
entry it replaces leaves the index.

A directory moves in one step on the node and memory adapters, so a refused rename leaves it
untouched. On the browser adapter it moves entry by entry, and a failure midway can leave it
partially moved.

Case-only renames: under `core.ignorecase=true` a **file** whose destination differs only in
ASCII case moves. A directory or a submodule whose destination exists by case is refused
whatever the setting.

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `force` | `boolean` | `false` | Overwrite a file or a link at the destination (a file source only), never a directory. This includes one reached through a symbolic link, where the file behind the link is overwritten. |
| `dryRun` | `boolean` | `false` | Validate and report the plan without touching index or working tree. |
| `skipErrors` | `boolean` | `false` | Skip refused source pairs, and pairs whose working-tree rename the file system refuses (collected in `skipped`), instead of aborting. |

> Breaking a stale `.git/index.lock` is repository-environment policy, set once on `openRepository({ config: { breakStaleLockMs } })` — not a per-call option. It applies to every index-mutating command.

## Examples

```ts
// Rename a file (index + working tree)
await repo.mv(['a.txt'], 'b.txt');

// Move files into an existing directory
await repo.mv(['a.txt', 'b.txt'], 'src');

// Rename a directory (every tracked entry under it is reparented)
await repo.mv(['old'], 'new');

// Overwrite a file or a link at the destination
await repo.mv(['a.txt'], 'keep.txt', { force: true });

// Preview without mutating anything
const { moved } = await repo.mv(['a.txt'], 'b.txt', { dryRun: true });

// Best-effort: skip bad pairs, move the rest
const { moved, skipped } = await repo.mv(['a.txt', 'ghost.txt'], 'dir', { skipErrors: true });
```

## Submodules

```ts
// d/s1 is a submodule
await repo.mv(['d'], 'e'); // .gitmodules: path = e/s1, staged; e/s1/.git and core.worktree rewritten
```

A moved submodule takes with it:

- its gitlink in the index, listed in `moved`;
- the `path` of its section in `.gitmodules`, and that file is staged (`moved` does not list it);
- its `.git` file and the `core.worktree` of its repository, both written for the new place;
- the same two pointers of every active nested submodule, at any depth.

The repository is the one the `.git` file names. It keeps its place and its name. When that directory
belongs to a linked worktree, `mv` reads the config `commondir` leads to and writes in the named
directory alone.

Left alone:

- A moved submodule whose `.git` is a directory, or a link to one: `.gitmodules` is rewritten, the
  repository is not, and nothing nested is visited. A `.git` link to a pointer file inside the
  superproject is written through.
- A submodule that is not checked out (an empty directory): `.gitmodules` is rewritten.
- A file or a link standing at the gitlink: it moves as a file, and `.gitmodules` is not read.
- A nested submodule that is not active, or that has no row in the nested `.gitmodules`.
- A `.gitmodules` absent from the work tree: nothing is staged.

Three cases copy git into a state its own `status` cannot read. A nested submodule without a row is
left with its old pointers. An active nested submodule that was never cloned still gets a `.git`
file and a module `config`. A `.git` file that names a repository inside the moved checkout keeps
naming its old place, which is made again and holds a `config` alone.

An untracked `.gitmodules` is rewritten and staged.

A warning goes to the repository logger, and the move goes on, when `.gitmodules` has no section
for the path, when its lock is held, or when the section holds `path` twice. In each case
`.gitmodules` is left as it is and not staged. A section name that holds a backslash is not read
(see [known divergences](../../known-divergences.md)).

Before anything moves, `mv` refuses a working `.gitmodules` that differs by content from its staged
entry, or a link or a directory in its place (`GITMODULES_NOT_STAGED`), and a `.git` file that leads
to no repository. A skip-worktree entry is taken as up to date. `force` and `dryRun` meet both
refusals. `skipErrors` does not cover them, nor any write refused after a rename. It does collect an
unmerged gitlink (`'conflicted'`).

## Skipping errors deletes data as git does

`skipErrors` mirrors `git mv -k`, including its data loss:

- A refused **file** rename leaves the file where it is, in the index and on disk.
- A refused **directory** rename still moves its tracked entries in the index, then deletes the
  source directory with everything in it: untracked files, and anything another source of the
  same call moved into it.

Both are reported in `skipped` with reason `'rename-failed'`; a directory's members also appear
in `moved`. A missing destination parent is such a refused rename for a directory, so the
directory is deleted as git deletes it. The `.git` files of its submodules are written at the new
place first. If one cannot be written, the call stops and the directory stays.
A submodule named alone whose rename is refused is skipped, and nothing is written for it. On the
entry-by-entry adapter, a move failing partway under `skipErrors` also removes what it placed at the
destination; without `skipErrors` the partial move stays.

A directory whose destination lies beyond a symbolic link is still renamed through the link: its
file members stay in the index under the source and are reported in `skipped` one by one with
reason `'destination-beyond-symlink'`, so the work tree then lacks them, as git's does. A checked-out
submodule, a member or named alone, moves through the link and is listed in `moved`. A file is
skipped and nothing is written. A destination that already exists behind a link is not this case: it is an
existing destination, refused as `MV_DESTINATION_EXISTS` or, with `force`, overwritten when it is a file or a link.

`force` deletes data too, as `git mv -f` does. Two named files bound for one existing target do not
refuse. With `mv(['a', 'x/a'], 'keep', { force: true })` and a file at `keep/a`, `x/a` overwrites
`a` there, and the content of `a` is lost.

Index replacement: once the moves are applied, an entry at a leading directory of a new path (a
file the index holds where a directory is now needed) and every entry beneath a new path (what a
file now replaces) leave the index, as `git mv` does. This includes a tracked link that the
moved path now passes through; `moved` lists only the moves, never what they replaced.

Index write: the index is written only when at least one entry moved, as `git mv` does. A call
whose every source is skipped under `skipErrors` leaves the index file as it was, and creates
none in a repository that has none.

## Skip reasons

| Reason | The source was skipped because |
|---|---|
| `source-not-tracked` | it is on disk and not in the index |
| `source-directory-empty` | it is a directory with no tracked member |
| `bad-source` | it, or a member, is missing from disk, or cannot be addressed |
| `destination-exists` | the destination is taken, or a directory stands there under `force` |
| `into-self` | it would move into itself |
| `destination-beyond-symlink` | a leading directory of the destination is a symbolic link |
| `conflicted` | it is unmerged, or a member is |
| `destination-directory-missing` | the parent of the destination is not a directory (a file, found while planning) |
| `multiple-sources-same-target` | an earlier source already takes the same target |
| `rename-failed` | the working-tree rename was refused |

## Windows paths

On a POSIX host `\` is an ordinary byte of a name, except where the file-system guard of `openRepository`, which reads it as a separator, takes the path for one outside the repository (`..\x`: `PATHSPEC_OUTSIDE_REPO`).

Under Windows path syntax (node runtime on win32, whatever filesystem the caller passes) a source or destination containing `\` is refused `PATHSPEC_OUTSIDE_REPO`. A moved directory member whose tracked name holds `\` is refused `INVALID_INDEX_ENTRY` with reason `backslash rejected under Windows path syntax`, as git for Windows does; parsing an index, `write-tree` and `archive` do not refuse it.

## Byte-exact paths

A directory source selects its members by raw path bytes. A lossy member (a non-UTF-8 name) is a bad source (`MV_BAD_SOURCE`), or skipped under `skipErrors`, since lossy entries are never touched on disk. A directory holding a lossy member keeps its source, and a partial move of it stays at the destination. Every moved path is re-validated against git's index-entry rules before the index is written.

## Throws

- `MV_SOURCE_NOT_TRACKED` — a source present on disk is not in the index.
- `MV_SOURCE_DIRECTORY_EMPTY` — a source is a directory (not a symbolic link) holding no tracked member: only untracked files, or nothing.
- `MV_BAD_SOURCE` — a source is missing from the working tree, tracked or not; or a member of a directory source is (a skip-worktree member is not: it moves in the index alone). Also when a directory stands where the index holds a file; that one throws under `skipErrors` too.
- `MV_DESTINATION_EXISTS` — the destination already exists and `force` was not set, or the source is a directory or a submodule. `force` overwrites a file or a link only: a directory at the destination still refuses, before anything moves.
- `MV_INTO_SELF` — a source is moved onto itself or into its own subtree.
- `MV_DESTINATION_NOT_DIRECTORY` — multiple sources but the destination is not a directory.
- `MV_DESTINATION_DIRECTORY_MISSING` — the destination's parent is not a directory once symbolic links are followed (`mv` never creates it). Met while planning for a file, and at the rename for a directory or a submodule: sources renamed before it stay moved, the index unwritten.
- `MV_MULTIPLE_SOURCES_SAME_TARGET` — two files, named or members of a directory, resolve to the same destination path. Nothing is moved. Two named files whose destination exists do not refuse under `force`: the second overwrites the first, and the content of the first is lost.
- `DIRECTORY_NOT_EMPTY` — a second directory or submodule is bound for a target the first one now fills. The first stays moved; the index is unwritten.
- `MV_OVERLAPPING_SOURCES` — a source is a directory containing another source (`mv a a/b dir`).
- `EMPTY_PATHSPEC` — no sources were given.
- `WORK_TREE_REQUIRED` — the repository has no work tree (bare, or opened without one).
- `INVALID_INDEX_HEADER` / `INVALID_INDEX_ENTRY` — the index cannot be read (see [`add`](add.md#throws)). Nothing is moved and the index is left as it is. Like a held lock (`RESOURCE_LOCKED`), it is reported before a bad source or destination path.
- `MV_SOURCE_CONFLICTED` — a source is an unmerged path (conflict stages 1–3), an unmerged gitlink included, or a directory holding one; `source` and `destination` name the pair (for a directory, the first unmerged member and that member's destination). Git refuses it too: resolve the conflict first (`add`, `rm`). Under `skipErrors` it is collected as `'conflicted'`.
- `MV_DESTINATION_BEYOND_SYMLINK` — a leading directory of an absent destination is a symbolic link, wherever it points (`source` and `destination` name the pair; for a directory, its first member that is not a checked-out submodule and that member's destination). A submodule is never refused this way. `force` does not lift it.
- `PATH_TOO_LONG` — the file system refused a destination as too long; `path` names that destination, repository-relative (inside a directory move, the directory's destination; entry by entry, the leaf's destination). Nothing is moved and the index is unchanged, unless `skipErrors`.

A submodule adds these refusals.

While planning, nothing moved, under `skipErrors` and `dryRun` too:

- `GITMODULES_NOT_STAGED` — the working `.gitmodules` differs by content from its staged entry, or a link or a directory stands in its place.
- `GITFILE_NOT_A_REPOSITORY { path }` — the `.git` file names no repository. This covers a `gitdir:` line the file system would not open: too long, through too many links or an unsearchable directory, or with a `..` out of a file or out of an absent name.
- `GITFILE_TOO_LARGE { path }` — the `.git` file is over 1 MiB.
- `NOT_A_REPOSITORY { path }` — the `.git` file is malformed.

After a rename. What was renamed or written stays, and the index is unwritten:

- `GITMODULES_UNMERGED` — the index holds `.gitmodules` unmerged.
- `CONFIG_MISSING_VALUE`, `INVALID_OPTION`, `CONFIG_PARSE_ERROR` — a `.gitmodules` of the superproject or of a nested repository cannot be read as git reads it; `CONFIG_PARSE_ERROR` also for a module's config.
- `WORKING_TREE_FILE_TOO_LARGE { path, size, limit }` — a `.gitmodules` is past the size the library reads.
- `INVALID_INDEX_HEADER` / `INVALID_INDEX_ENTRY` — the index of a moved submodule cannot be read.
- `CONFIG_BAD_NUMERIC_VALUE` — `core.configLockTimeout` is no number. For the superproject it is met at the edit of `.gitmodules`: the rename is all that is done.
- `RESOURCE_LOCKED` with `resource: 'config'` — a module's `config.lock` is held. Its `.git` file is already written.
- `CONFIG_MULTIPLE_VALUES` — a module's config holds `core.worktree` twice.
- `SUBMODULE_GIT_DIR_NESTED { name, inside }` — the module directory of a nested submodule lies inside the repository of another one. The outer submodule and the nested ones before it are already moved and connected.
- `FILE_EXISTS { path }` — a file stands where the checkout of an active nested submodule has to be; `path` names the `.git` file that could not be made beneath it. That is the Node adapter's answer: the memory adapter refuses the same write with `NOT_A_DIRECTORY`.
- `NOT_A_DIRECTORY { path }` — under `skipErrors`, a file stands on the way to the destination of a directory that holds a submodule.
- `PERMISSION_DENIED { path }` — a `.git` file cannot be written: it is read-only, a nested `.git` is a directory, or `.git` or a nested path leaves the superproject through a link, where git writes beyond it. Also a module's config, or the index of a moved submodule, that cannot be read. Also a link into the repository that `commondir` names, in place of a nested `.git` file, a nested path or the module's config: git writes there.

At the staging of `.gitmodules`, every rename and pointer done, the index unwritten:

- `EOL_ROUND_TRIP_UNSAFE` — `core.safecrlf = true` and the conversion of `.gitmodules` would not round-trip.
- `INVALID_INDEX_ENTRY` — `.gitmodules` is an untracked symbolic link. Its target is already edited.
- `FILE_NOT_FOUND { path }` — the same call moved `.gitmodules` away after its edit.

Under `skipErrors`, these planning refusals are collected in `skipped` under their own reason:
`MV_SOURCE_NOT_TRACKED`, `MV_SOURCE_DIRECTORY_EMPTY`, `MV_BAD_SOURCE` (except a directory at a
tracked file), `MV_DESTINATION_EXISTS`, `MV_INTO_SELF`, `MV_SOURCE_CONFLICTED`,
`MV_DESTINATION_BEYOND_SYMLINK`, `MV_DESTINATION_DIRECTORY_MISSING` and
`MV_MULTIPLE_SOURCES_SAME_TARGET`. A working-tree rename the file system refuses is collected as
`'rename-failed'`, and so is the missing destination parent of a directory or a submodule. The rest
always throw.

## See also

- Primitives: [`readIndex`](../primitives/read-index.md)
- Related commands: [`rm`](rm.md), [`add`](add.md)
