# `submodule`

The `repo.submodule.*` namespace: inspect (`list`), clone/checkout (`add` /
`update`), and register/sync/unregister submodules. `list` reads a tree-ish (so
it is deterministic for a ref); the local write verbs (`init` / `sync` /
`deinit`) take their paths from the index and mutate `.git/config` (and,
for `sync` and `deinit`, the submodule's repository and working tree); the
network verbs (`add` / `update`) clone a submodule into `.git/modules/<name>` and materialise its
working tree over smart-HTTP. **Every verb needs a work tree** — git's
`git-submodule` refuses without one (`cannot be used without a working tree.`),
and all six verbs (`list`, `init`, `sync`, `deinit`, `add`, `update`) throw
`WORK_TREE_REQUIRED` when the repository has none (bare, or opened without
one); `list`'s operation name is `'submodule status'`, git's own verb for it.

## `list`

```ts
repo.submodule.list(opts?: SubmoduleListOptions): Promise<SubmoduleListResult>;

interface SubmoduleListOptions {
  readonly ref?: string;          // tree-ish; default 'HEAD'
  readonly recursive?: boolean;   // descend into nested submodules
  readonly maxDepth?: number;     // recursion cap; default MAX_SUBMODULE_DEPTH
}

interface SubmoduleListResult {
  readonly entries: ReadonlyArray<SubmoduleEntry>;
}

interface SubmoduleEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly url?: string;
  readonly branch?: string;
  readonly commit: ObjectId;
  readonly depth: number;
  readonly parent?: FilePath;
}
```

- **Source of truth = the tree.** Every gitlink (mode `160000`) at any depth becomes one entry; joined with `submodule.<name>.{path,url,branch}` from the tree's `.gitmodules` blob.
- **Bytes of `.gitmodules`.** `name`, `url` and `branch` hold a [raw byte escape](log.md#commit-text) for each byte that is not UTF-8; `path` shows U+FFFD there, as index and tree paths do, and `add` refuses a `path` that holds such an escape with `UNSUPPORTED_OPERATION`, before it writes anything. The verbs that rewrite `.gitmodules` or `.git/config` keep those bytes.
- **Submodule names that are not UTF-8.** The name is a directory under `.git/modules`. Where a file name can hold the byte (Linux and other POSIX hosts, the memory adapter), such a submodule is used as any other. On a host whose file names cannot hold the byte (macOS, Windows, the browser), a verb that needs that directory throws `UNSUPPORTED_OPERATION`: `add`, the clone or checkout of `update`, and `sync`, `deinit` or a recursive `list` of a checked-out submodule. `init` still registers it, and `update({ init: true })` registers it before it throws. A custom adapter says that it holds the byte with [`holdsRawBytes`](../primitives/resolve-ref.md#names-that-are-not-utf-8).
- **Network is never touched.** `url` is opaque data carried through from `.gitmodules`.
- **Nested recursion** descends only when the submodule is active and its absorbed gitdir (`<gitDir>/modules/<name>`) is locally available. Inactive, uninitialised, unpopulated, missing-commit, cycle-detected, and depth-capped submodules yield their own entry but no children — git-faithful with `git submodule status --recursive`.
- **A hostile gitlink path refuses instead of being silently skipped.** The
  "yields its own entry but no children" skip above covers only local
  *availability* — it does not cover the gitlink entry's own tree path. That
  path is checked against git's index-entry name rules (absolute path; `.`,
  `..`, or empty segment; `.git`/`.gitmodules` alias) *before* the
  local-availability probe runs, so `list({ recursive: true })` over a tree
  carrying one throws `INVALID_INDEX_ENTRY`, regardless of whether the
  submodule at that path happens to be initialised locally. The verbs that take
  their paths from the index refuse such a path when they read the index.
- **The work tree at each entry's path is checked**, as `git submodule status`
  checks it: a symbolic link on the path refuses `SUBMODULE_PATH_IS_SYMLINK`, a
  `.git` file that names no repository refuses `GITFILE_NOT_A_REPOSITORY`, and a
  `.git` file that is not a pointer refuses `NOT_A_REPOSITORY`.
- **Name validation** rejects CVE-2018-17456-style attacks (empty / `.` / `..` segments, backslash, absolute, drive-prefixed, leading `-`, NUL) — this is a check on the `.gitmodules` **subsection name**, distinct from the gitlink tree-path check above. Every other control character is accepted, as git accepts it (see [`add`](#add) for a name that ends in a CR or holds a line feed).
- **CVE-2018-11235 hardening:** `.gitmodules` is only read when the tree entry mode is `100644` / `100755` (symlink / directory / gitlink modes are ignored).
- **A malformed `submodule.<name>.active` value throws** at the entry that asks whether it is active: the last value of the key, when git's boolean grammar refuses it, throws `CONFIG_BAD_BOOLEAN_VALUE`. The key of a name no entry has is not read. The subsectionless `[submodule] active` is a pathspec, and is never checked as a boolean.
- **An update mode git has none of throws.** A `submodule.<name>.update` of `.gitmodules` that is `!command` or an unknown token throws `INVALID_OPTION` at the first entry, whichever name has it. The mode is read where `git submodule status` reads it: in the working file, else in the staged blob, else in `HEAD:.gitmodules`. A repository whose index holds no gitlink reads none, and neither does a submodule that the index above it does not hold.
- **A key of the working `.gitmodules` without a value throws.** A `path`, `url`, `update`, `branch` or `ignore` that stands alone on its line throws `CONFIG_MISSING_VALUE` (`source: '.gitmodules'`) at the first entry, whichever name has it. In a recorded `.gitmodules` it ends the reading instead: the rows before it stand, as git keeps them.
- **One row per name.** The sections of one name are read as one, the last value of each key standing. A `path` or a `url` that starts with `-` is passed over, as if its line were not there. A path belongs to the name that took it last; once a name leaves a path, no name is found there until one takes it again.
- **The diff config is read at an active, checked-out submodule.** `list` loads git's `basic` diff class (the `[diff "<driver>"]` keys, `diff.renameLimit`, `diff.suppressBlankEmpty` and `diff.indentHeuristic`: `CONFIG_MISSING_VALUE`, `CONFIG_BAD_BOOLEAN_VALUE`, `CONFIG_BAD_NUMERIC_VALUE`) once per repository, at its first active and checked-out submodule, as `git submodule status` does; with no such submodule a malformed key is ignored. Each nested repository runs the same pass in its own config before its own entries. A submodule is active when `submodule.<name>.active` says so, else when a `submodule.active` pathspec matches its path, else when it has a `submodule.<name>.url` (a last line without a value throws `CONFIG_MISSING_VALUE`). Each key is read only when those before it do not answer.
- **`submodule.active` patterns are placed as git's `prefix_path` places them.** A relative pattern is normalised (`.` and `..` segments collapsed); an absolute one inside the work tree is judged as the relative path it names, and one outside it refuses `PATHSPEC_OUTSIDE_REPO`. An absolute one that runs through a missing directory, below a file or into a symlink loop refuses `INVALID_PATH` naming where resolution stopped, as git dies `Invalid path '<path>'` (`More than 32 nested symlinks on path '<path>'` for the loop). An empty pattern refuses `EMPTY_PATHSPEC`. A leading `!` is a literal byte, not an exclusion, and long-form `:(…)` magic is not supported. A valueless `submodule.active` falls through to the url test.

For streaming use [`walkSubmodules`](../primitives/walk-submodules.md) directly.

```ts
// List submodules pinned at HEAD
const { entries } = await repo.submodule.list();
for (const e of entries) console.log(e.path, e.commit, e.url ?? '(no .gitmodules row)');

// At a specific commit, recursively, with a depth cap
await repo.submodule.list({ ref: 'main', recursive: true, maxDepth: 2 });
```

## Network verbs (`add` / `update`)

`add` rewrites the stage-0 entry it records, and drops that of a file recorded where a directory above it must be. The conflict stages of other paths in the index are kept, as git keeps them.

`add` and `update` clone a submodule over smart-HTTP into the absorbed gitdir
`.git/modules/<name>`, write the `.git` gitfile + `core.worktree`, and materialise
its working tree. **Structured data only** — git's stdout (`Cloning into …`,
`Submodule path '<p>': checked out '<oid>'`) is the caller's to render. tsgit's
clone is smart-HTTP-only, so the submodule url must be an HTTP(S) endpoint.

Both refuse, before the clone, a symbolic link on the submodule's path
(`SUBMODULE_PATH_IS_SYMLINK`), a file above it (`NOT_A_DIRECTORY`), and a name
whose module directory would lie inside another repository under `.git/modules/`
(`SUBMODULE_GIT_DIR_NESTED`).

### `add`

```ts
repo.submodule.add(opts: SubmoduleAddOptions): Promise<SubmoduleAddResult>;

interface SubmoduleAddOptions {
  readonly url: string;      // stored raw in .gitmodules; resolved for .git/config
  readonly path: string;     // worktree-relative checkout path
  readonly name?: string;    // .gitmodules subsection name; default = path
  readonly branch?: string;  // -b: track this branch instead of remote HEAD
}

interface SubmoduleAddResult {
  readonly name: string;
  readonly path: FilePath;
  readonly url: string;      // resolved url written to config + module remote.origin
  readonly id: ObjectId;     // submodule HEAD oid staged as the gitlink
  readonly branch: string;   // checked-out branch
}
```

Clones the remote into `.git/modules/<name>`, records `submodule.<name>.url` in
`.git/config`, stages the gitlink (`160000`), writes `.gitmodules` (`path`, raw
`url`, optional `branch`), stages it as [`add`](add.md) stages a file, with its
mode and its conversion, and records `submodule.<name>.active`, in that order. No
`active` is written where a `submodule.active` pattern covers the path: there each
value is matched as it is written against the whole path. With `branch`, creates a local
tracking branch at `origin/<branch>` and checks it out (git's `add -b`). Refuses
an unsafe/empty `name`/`path`/`url` (CVE-2018-17456 lineage) or an already-tracked
path (`SUBMODULE_PATH_EXISTS`). Neither the index nor `.gitmodules` is committed —
that is left to the caller, exactly as git.

Before anything is requested, `add` also refuses:

- a `.gitmodules` that the index or `HEAD` records and the work tree lacks
  (`FILE_NOT_FOUND`);
- a locked index (`RESOURCE_LOCKED`, `resource: 'index'`);
- a directory at `path`, even an empty one (`FILE_EXISTS`). Adding a repository
  that already stands at the path is not supported;
- a `name` that `.gitmodules` holds for another path (`INVALID_OPTION`,
  `option: 'submodule.add.name'`). The last path of the name counts;
- a directory at `.git/modules/<name>`, whatever it holds (`FILE_EXISTS`,
  `path: '.git/modules/<name>'`): it is left as it is;
- an update mode in `.gitmodules` that git has none of (`INVALID_OPTION`);
- a `path`, `url`, `update`, `branch` or `ignore` in `.gitmodules` without a value
  (`CONFIG_MISSING_VALUE`).

A `path`, `url` or `branch` of this submodule that `.gitmodules` holds twice
refuses `CONFIG_MULTIPLE_VALUES` after the clone: the keys before it are written,
the gitlink is staged, and `.gitmodules` is not staged. A held
`.gitmodules.lock` refuses `RESOURCE_LOCKED`: the module is cloned, the url
registered and the gitlink staged, and `.gitmodules` is as it was. When the url
or `active` cannot be written in `.git/config` (a held lock, or for the url a
doubled key), `add` returns and logs a warning.

A file at `path` refuses `TARGET_DIRECTORY_NOT_EMPTY`. After the clone, `add`
checks out in the repository the `.git` file leads to, and in the work tree that
repository records in `core.worktree`, as git does.

A name that ends in a CR, or holds a line feed, is not refused by name: the step
that git fails on refuses it. A name that ends in either, whose `.git` file does
not read back as a repository, refuses `GITFILE_NOT_A_REPOSITORY`; the clone and
the `.git` file stay, and a second `add` refuses `FILE_EXISTS`. A name with a
line feed inside stages the gitlink and then refuses `INVALID_OPTION`
(`option: 'config'`) at the section header.

A `path` that the index cannot hold (an alias of `.git`, such as `git~1/x`)
refuses `INVALID_INDEX_ENTRY` once the url is registered: nothing is staged, and
`.gitmodules` is not written. A `path` with a component that is `.git` itself, its
case folded under `core.ignoreCase`, stages `.gitmodules` and no gitlink.

A `path` that the sparse checkout leaves out refuses `UNSUPPORTED_OPERATION`
(`operation: 'submodule.add'`) after the clone, once the url is registered: nothing
is staged, and `.gitmodules` is not written. The patterns are asked about the
directory, so `/libs/lib/` holds `libs/lib`, and a cone holds no submodule at the
root unless it names it. A `.gitmodules` that the sparse checkout leaves out
refuses the same way once it is written; the gitlink is staged by then.

A submodule whose remote uses a **different hash algorithm** than the
superproject refuses `SUBMODULE_OBJECT_FORMAT_MISMATCH` (`{ local, remote }`):
a cross-width gitlink oid cannot be represented in the superproject's tree. The
algorithm is read off the clone's own reported `objectFormat`, never inferred
from a fetched oid's width. The clone into `.git/modules/<name>` has already
happened when this fires and the partial state is left behind, matching git's
`error: cannot add a submodule of a different hash algorithm`.

```ts
await repo.submodule.add({ url: 'https://host/lib.git', path: 'libs/lib' });
await repo.submodule.add({ url: 'https://host/lib.git', path: 'libs/lib', branch: 'dev' });
```

### `update`

```ts
repo.submodule.update(opts?: SubmoduleUpdateOptions): Promise<SubmoduleUpdateResult>;

interface SubmoduleUpdateOptions {
  readonly paths?: ReadonlyArray<string>;          // default: every active submodule of the index
  readonly init?: boolean;                         // --init: run `init` first
  readonly mode?: 'checkout' | 'rebase' | 'merge' | 'none'; // override the configured mode
}

interface SubmoduleUpdateEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly id: ObjectId;     // pinned gitlink oid reconciled to
  readonly mode: 'checkout' | 'rebase' | 'merge' | 'none'; // mode applied
  readonly cloned: boolean;  // true ⇒ this call cloned the module gitdir
  readonly changed: boolean; // true ⇒ checked out where `.git` was missing, or HEAD moved
}
```

Takes its paths from the gitlinks of the index, in index order, and reads each
pinned commit there. An unmerged gitlink, a gitlink without a `.gitmodules` row
and an inactive submodule are left out. With `init`, the whole of `init` runs
first.

`<path>/.git` says what is checked out, and the work is done in two passes, as
git does:

1. Where `.git` is missing, write it over `.git/modules/<name>`, cloning first
   when no directory stands there. One that is no repository is not cloned into:
   the `.git` file is written over it, and the second pass refuses
   `GITFILE_NOT_A_REPOSITORY`. A path that holds files and was never
   cloned refuses `TARGET_DIRECTORY_NOT_EMPTY`.
2. Work in the repository `.git` leads to. A `.git` just written is checked out
   detached at the pin, whatever the mode (`mode: 'checkout'`); over a module
   that was already there this is `checkout -f`. The others follow their mode:
   `checkout` (default) detaches at the pin, `rebase`/`merge` reconcile the
   current branch (delegating to `repo.rebase`/`repo.merge`). Where the commit
   `HEAD` resolves to is the pin already, nothing is done, also on a branch.

`none` skips both passes. A submodule that cannot be laid down, or whose local
changes are in the way (`CHECKOUT_OVERWRITE_DIRTY`), does not stop the others:
the first such error is thrown at the end of its pass, and nothing is checked out
after an error of the first pass.

A `.git` file that names no repository refuses `GITFILE_NOT_A_REPOSITORY`; a
`.git` that is neither a gitfile nor a repository refuses `NOT_A_REPOSITORY`.

The mode is resolved by precedence: the CLI **`mode`** option > `.git/config`
**`submodule.<name>.update`** > `.gitmodules` **`submodule.<name>.update`** > the
**`checkout`** default. The repo-local config value overrides the `.gitmodules`
value in both directions — it can both enable an update (config `checkout` over
`.gitmodules none`) and suppress one (config `none` over `.gitmodules checkout`).
When the pinned commit is absent after cloning (the remote advanced past the
initial clone), `update` refuses `OBJECT_NOT_FOUND` — tsgit's smart-HTTP v1 has
no incremental fetch (roadmap 25.3). `rebase`/`merge` need a `[user]` identity in
the module config (tsgit reads local config only).

`submodule.<name>.url` and `.update` in `.git/config` are read by their last line;
a last line without a value refuses `CONFIG_MISSING_VALUE`, also under a CLI
`mode`. An unrecognised `submodule.<name>.update` value in `.git/config` refuses
`INVALID_OPTION` at an active submodule, unless a CLI `mode` wins over it; one in
`.gitmodules` refuses whatever the row, before anything is cloned, and so does a
key of the working `.gitmodules` without a value (`CONFIG_MISSING_VALUE`, see
[Local write verbs](#local-write-verbs)). A malformed
`submodule.<name>.active` value (git's boolean grammar) refuses
`CONFIG_BAD_BOOLEAN_VALUE` when that submodule is reached. A submodule set to `none`
is reported before its activity is asked.

A `core.worktree` that the module records is rewritten, even when it is right, so
a held module lock refuses `RESOURCE_LOCKED` and a key held twice
`CONFIG_MULTIPLE_VALUES`. Where `.git` is written again over an existing module, a
`core.worktree` that cannot be written at that step is a logged warning.

```ts
await repo.submodule.update({ init: true });              // clone + checkout every pin
await repo.submodule.update({ paths: ['libs/lib'], mode: 'rebase' });
```

## Local write verbs

`init` / `sync` / `deinit` take their paths from the gitlinks of the **index**, in
index order. `.gitmodules` gives the name and the url: the working file, else the
staged blob, else `HEAD:.gitmodules`, and no row while the index holds it
unmerged. They mutate **local state only** — `.git/config`, a checked-out
submodule's repository, and (for `deinit`) the submodule working tree. They never
touch the network. Each returns **structured data only** (the human strings git
prints — "registered for path …", "Synchronizing …", "Cleared directory …",
"… unregistered …" — are caller projections). `paths` matches index paths
exactly; one that is not in the index refuses `PATHSPEC_NO_MATCH`. Submodule
sections whose **name** is unsafe (`..`/empty segment, absolute, drive-prefixed,
backslash, NUL, leading `-`) are dropped (CVE-2018-17456 lineage); a
`.gitmodules` over 1 MiB refuses. All three refuse an `update` mode of
`.gitmodules` that git has none of (`INVALID_OPTION`), and a `path`, `url`,
`update`, `branch` or `ignore` without a value in the working file
(`CONFIG_MISSING_VALUE`), on any row, before they do anything; the first of the
two in the file is the one refused. In the staged blob or in `HEAD:.gitmodules` a
key without a value ends the reading, and the rows before it are used. A call that
selects no gitlink does not read `.gitmodules`.

Config writes wait for a held lock as [`config`](config.md#behaviour-notes) writes
do. The superproject's `core.configLockTimeout` counts, also for a write into a
submodule's config.

`init` and `sync` refuse a malformed `core.maxTreeDepth` / `core.deltaBaseCacheLimit`
with `CONFIG_BAD_NUMERIC_VALUE` (the repo-settings class), checked right after the
operational gate and **before** the work-tree requirement, transcribing git's own
per-builtin prologue. `add`, `update` and `deinit` carry no such check of their own,
and reach the class only if what they do touches the object store. See
[`internals.md`](../primitives/internals.md#assertreposettingsvalid).

### `init`

```ts
repo.submodule.init(opts?: { paths?: ReadonlyArray<string> }): Promise<SubmoduleInitResult>;

interface SubmoduleInitEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly url: string;          // resolved url now in config (or the preserved existing one)
  readonly registered: boolean;  // true ⇒ newly registered this call
  readonly update?: 'checkout' | 'rebase' | 'merge' | 'none';
}
```

Registers each gitlink of the index into `.git/config`, one after the other:
`active = true` when the submodule is not active, then the resolved `url` and
(when declared) a validated `update` mode, each only where the config has none, in
git's key order. An already-registered submodule keeps its url
(`registered: false`). Without `paths`, a set `submodule.active` narrows the walk
to the active submodules, all of them judged before the first is registered. A gitlink without a row refuses
`SUBMODULE_NAME_NOT_FOUND`, a row without a url `INVALID_OPTION`; what was
written for the earlier ones stays. A `url` or `update` whose last line in
`.git/config` has no value refuses `CONFIG_MISSING_VALUE`. Relative
`.gitmodules` urls (`./…`, `../…`) resolve against the superproject's
default-remote url (`branch.<HEAD>.remote` → `origin` → the worktree path); other
url forms are used verbatim. An invalid `update` (`!command` or unknown token)
refuses with `INVALID_OPTION`, writing nothing.

A held config lock refuses `RESOURCE_LOCKED` when a url or an update mode has to
be written. When only `active` has to be written, `init` returns and logs a
warning. An `active` already held several times is kept, with a warning.

```ts
await repo.submodule.init();              // register every submodule
await repo.submodule.init({ paths: ['libs/a'] });
```

### `sync`

```ts
repo.submodule.sync(opts?: {
  paths?: ReadonlyArray<string>;
  recursive?: boolean;
}): Promise<SubmoduleSyncResult>;

interface SubmoduleSyncEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly url: string;          // resolved url written to config
  readonly syncedRemote: boolean; // true ⇒ the checked-out submodule's remote.origin.url was updated
}
```

Re-points `submodule.<name>.url` from the current `.gitmodules` — overwriting the
existing value (unlike `init`). Operates only on **active** submodules: a fresh
clone with nothing initialised is a no-op, and a gitlink without a row is left
out. Where neither `submodule.<name>.active` nor `submodule.active` answers, a
url whose last line has no value refuses `CONFIG_MISSING_VALUE`. When the
submodule is checked out, the url is written in the repository its `.git`
leads to, to the remote already on that url, else to the checkout's default
remote (`syncedRemote: true`). Where the superproject's remote is a relative path,
that url starts with one `../` per component of the submodule's path; `url` in the
result is the one of `.git/config`. A symbolic link on the path refuses
`SUBMODULE_PATH_IS_SYMLINK`; a `.git` file that names no repository refuses
`GITFILE_NOT_A_REPOSITORY`, one that is not a pointer `NOT_A_REPOSITORY`. With
`recursive`, descends into each checked-out submodule and syncs all of its nested
ones, also when `paths` names the ones at the top (depth-capped + cycle-guarded).
The result lists the top level; nested syncs are on-disk side effects.

A held lock refuses `RESOURCE_LOCKED`: on the superproject's config no url is
written anywhere; on a module's config the superproject's url is written and the
module's is not. A url held several times, in either config, refuses
`CONFIG_MULTIPLE_VALUES`; a doubled one in the superproject stops the run before
any later module is touched.

### `deinit`

```ts
repo.submodule.deinit(opts: {
  paths?: ReadonlyArray<string>;
  all?: boolean;
  force?: boolean;
}): Promise<SubmoduleDeinitResult>;

interface SubmoduleDeinitEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly url: string;     // raw .gitmodules url (git's unregister message form)
  readonly cleared: boolean; // true ⇒ a populated working tree was cleared
}
```

Unregisters submodules and clears their working-tree contents. Requires `paths`
or `all: true` (a bare `deinit` refuses). A gitlink without a `.gitmodules` row
is left alone. For each of the others, one after the other:

- A repository kept in the submodule's own `.git` directory moves to
  `.git/modules/<name>` first. A module already there, or an empty `.git`
  directory, refuses. One with linked worktrees refuses `SUBMODULE_HAS_WORKTREES`,
  before a directory is made.
- Without `force`, what `rm` would refuse refuses
  `SUBMODULE_HAS_MODIFICATIONS`: local changes in the submodule, files in the
  directory without a `.git`, a gitlink or `.gitmodules` with changes not
  committed or not staged, a gitlink outside the sparse checkout, no commit yet.
  The files stay. `rm` reads the path as a pathspec: `k*` is judged with every
  tracked file it matches.
- The directory is emptied and `core.worktree` is unset in
  `.git/modules/<name>/config`. A directory already deleted is made again when
  its parent is there, and the config is left as it is. A file at the path stays.
- The `[submodule "<name>"]` section is removed from `.git/config`.
- Either config write that cannot be made (a held lock, say) is a logged warning,
  and `deinit` goes on.

`.gitmodules`, the index gitlink and the rest of `.git/modules/<name>` are left
intact. `cleared` is `false` for a directory that was empty or missing. A symbolic
link on the path refuses `SUBMODULE_PATH_IS_SYMLINK`, also with `force`. Without
`force`, a `.git` file that names no repository refuses
`GITFILE_NOT_A_REPOSITORY`, one that is not a pointer `NOT_A_REPOSITORY`; with
`force` the directory is emptied. A `.git` that names a repository outside is
removed with the directory and that repository is left as it is; a `.git` link to
a repository outside moves it to `.git/modules/<name>` and writes a `.git` file at
its old place. A later refusal leaves the earlier submodules completely deinit-ed
(git's incremental behaviour).

```ts
await repo.submodule.deinit({ paths: ['libs/a'] });
await repo.submodule.deinit({ all: true, force: true });
```

## Calls that now throw

| Call | Returned, now throws | What to do |
|---|---|---|
| `add` | an existing directory, even empty; a name another path uses; `.gitmodules` missing from the work tree | remove the directory; give another `name`; restore the file |
| `add` | a path outside the sparse checkout | add its directory to the sparse checkout first |
| `update` | a directory that is not empty, never cloned; a `.git` that leads nowhere; a symbolic link on the path; a name git cannot check out | empty the directory; repair or remove the `.git`; replace the link; rename the submodule |
| `update` with `init`, `init` | a gitlink without a row or without a url | add the row, or give `paths` |
| `init`, `sync`, `deinit`, `update` | a path in `paths` that is not in the index | stage the gitlink first |
| `sync`, `list` | a `.git` file that leads nowhere; a symbolic link on the path | repair or remove the `.git`; replace the link |
| `add`, `update`, `init`, `sync`, `deinit`, `list` | a `path`, `url`, `update`, `branch` or `ignore` of the working `.gitmodules` without a value | give the key a value, or remove its line |
| `deinit` without `force` | a gitlink or `.gitmodules` with changes not committed or not staged; files in the directory without a `.git` | commit or stage them, or pass `force` |

What changes without a throw:

- `update` checks out again when `.git` is missing, detached that first time.
- One submodule that cannot be laid down, or whose local changes are in the way,
  does not stop the others; the error comes at the end of its pass.
- `entries` follow the index.
- `cloned`, `changed`, `mode` and `syncedRemote` mean what the interfaces above say.
- `sync` and `update` follow `active`.
- `sync` writes the remote git writes.
- `init` writes `active`, `url` and `update` each only when missing.
- `deinit` first moves a repository kept in the submodule's directory.
- A `.git` that leads outside the repository is followed.

## See also

- Primitives: [`walkSubmodules`](../primitives/walk-submodules.md), [`readObject`](../primitives/read-object.md), [`readConfig`](../primitives/internals.md#readconfig) (INI tokenizer reuse)
- Related commands: [`log`](log.md), [`status`](status.md), [`remote`](remote.md)
- Rulings: [R-083](../../RULINGS.md), [R-084](../../RULINGS.md), [R-085](../../RULINGS.md), [R-086](../../RULINGS.md), [R-286](../../RULINGS.md), [R-287](../../RULINGS.md), [R-288](../../RULINGS.md), [R-289](../../RULINGS.md), [R-290](../../RULINGS.md), [R-291](../../RULINGS.md), [R-292](../../RULINGS.md), [R-1346](../../RULINGS.md)
