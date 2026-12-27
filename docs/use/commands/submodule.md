# `submodule`

The `repo.submodule.*` namespace: inspect (`list`), clone/checkout (`add` /
`update`), and register/sync/unregister submodules. `list` reads a tree-ish (so
it is deterministic for a ref); the local write verbs (`init` / `sync` /
`deinit`) read the working-tree `.gitmodules` and mutate `.git/config` (and,
for `deinit`, the submodule working tree); the network verbs (`add` /
`update`) clone a submodule into `.git/modules/<name>` and materialise its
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
  submodule at that path happens to be initialised locally. `sync` and
  `deinit` derive the same submodule context and inherit the same refusal.
- **Name validation** rejects CVE-2018-17456-style attacks (empty / `.` / `..` segments, backslash, absolute, drive-prefixed, leading `-`, control characters) — this is a check on the `.gitmodules` **subsection name**, distinct from the gitlink tree-path check above.
- **CVE-2018-11235 hardening:** `.gitmodules` is only read when the tree entry mode is `100644` / `100755` (symlink / directory / gitlink modes are ignored).
- **A malformed `submodule.<name>.active` value throws.** Checked once per call across every `submodule.<n>.active` entry in `.git/config`; a value git's boolean grammar refuses throws `CONFIG_BAD_BOOLEAN_VALUE`. The subsectionless `[submodule] active` is inert in git and is never checked.
- **The diff config is read at an active, checked-out submodule.** `list` loads git's `basic` diff class (the `[diff "<driver>"]` keys, `diff.renameLimit`, `diff.suppressBlankEmpty` and `diff.indentHeuristic`: `CONFIG_MISSING_VALUE`, `CONFIG_BAD_BOOLEAN_VALUE`, `CONFIG_BAD_NUMERIC_VALUE`) once per repository, at its first active and checked-out submodule, as `git submodule status` does; with no such submodule a malformed key is ignored. Each nested repository runs the same pass in its own config before its own entries. A submodule is active when `submodule.<name>.active` says so, else when a `submodule.active` pathspec matches its path, else when it has a `submodule.<name>.url`.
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

`add` rewrites only the stage-0 entry it records: the conflict stages of other paths in the index are kept, as git keeps them.

`add` and `update` clone a submodule over smart-HTTP into the absorbed gitdir
`.git/modules/<name>`, write the `.git` gitfile + `core.worktree`, and materialise
its working tree. **Structured data only** — git's stdout (`Cloning into …`,
`Submodule path '<p>': checked out '<oid>'`) is the caller's to render. tsgit's
clone is smart-HTTP-only, so the submodule url must be an HTTP(S) endpoint.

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

Clones the remote into `.git/modules/<name>`, writes `.gitmodules`
(`path`, raw `url`, optional `branch`), stages the gitlink (`160000`) **and** the
`.gitmodules` blob into the superproject index, and records
`submodule.<name>.{url,active}` in `.git/config`. With `branch`, creates a local
tracking branch at `origin/<branch>` and checks it out (git's `add -b`). Refuses
an unsafe/empty `name`/`path`/`url` (CVE-2018-17456 lineage) or an already-tracked
path (`SUBMODULE_PATH_EXISTS`). Neither the index nor `.gitmodules` is committed —
that is left to the caller, exactly as git.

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
  readonly paths?: ReadonlyArray<string>;          // default: every registered submodule
  readonly init?: boolean;                         // --init: register before updating
  readonly mode?: 'checkout' | 'rebase' | 'merge' | 'none'; // override the configured mode
}

interface SubmoduleUpdateEntry {
  readonly name: string;
  readonly path: FilePath;
  readonly id: ObjectId;     // pinned gitlink oid reconciled to
  readonly mode: 'checkout' | 'rebase' | 'merge' | 'none';
  readonly cloned: boolean;  // true ⇒ this call cloned the module gitdir
  readonly changed: boolean; // true ⇒ submodule HEAD/branch moved
}
```

Reads the pinned commit from the superproject index gitlink, clones the module
gitdir **if missing**, then reconciles to the pin per the resolved update mode:
`checkout` (default) detaches at the pin; `rebase`/`merge` reconcile the
submodule's current branch (delegating to `repo.rebase`/`repo.merge`); `none`
skips. The mode is resolved by precedence: the CLI **`mode`** option > `.git/config`
**`submodule.<name>.update`** > `.gitmodules` **`submodule.<name>.update`** > the
**`checkout`** default. The repo-local config value overrides the `.gitmodules`
value in both directions — it can both enable an update (config `checkout` over
`.gitmodules none`) and suppress one (config `none` over `.gitmodules checkout`).
An unregistered submodule is skipped unless `init`. When the pinned commit is
absent after cloning (the remote advanced past the initial clone), `update`
refuses `OBJECT_NOT_FOUND` — tsgit's smart-HTTP v1 has no incremental fetch
(roadmap 25.3). `rebase`/`merge` need a `[user]` identity in the module config
(tsgit reads local config only).

A valueless `submodule.<name>.update` (or `submodule.<name>.url`) in `.git/config`
refuses `CONFIG_MISSING_VALUE`; an unrecognised `submodule.<name>.update` value
refuses `INVALID_OPTION`. Both fire only when no CLI `mode` shadows the config —
a CLI `mode` wins without reading (or validating) the config value. A malformed
`submodule.<name>.active` value (git's boolean grammar) refuses
`CONFIG_BAD_BOOLEAN_VALUE`, checked once per call across every submodule
regardless of `mode`.

```ts
await repo.submodule.update({ init: true });              // clone + checkout every pin
await repo.submodule.update({ paths: ['libs/lib'], mode: 'rebase' });
```

## Local write verbs

`init` / `sync` / `deinit` read the **working-tree** `.gitmodules` (not a tree-ish)
and mutate **local state only** — `.git/config`, an already-checked-out
submodule's own config, and (for `deinit`) the submodule working tree. They never
touch the network. Each returns **structured data only** (the human strings git
prints — "registered for path …", "Synchronizing …", "Cleared directory …",
"… unregistered …" — are caller projections). `paths` selects submodules by
exact path against `.gitmodules`; an unmatched entry refuses with
`PATHSPEC_NO_MATCH`. Submodule sections whose **name or path** is unsafe
(`..`/empty segment, absolute, drive-prefixed, backslash, control chars, leading
`-`) are dropped (CVE-2018-17456 lineage); a `.gitmodules` over 1 MiB refuses.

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

Registers each un-registered submodule into `.git/config` — `active = true`, the
resolved `url`, and (when declared) a validated `update` mode, in git's key order.
An already-registered submodule keeps its url (`registered: false`). Relative
`.gitmodules` urls (`./…`, `../…`) resolve against the superproject's
default-remote url (`branch.<HEAD>.remote` → `origin` → the worktree path); other
url forms are used verbatim. An invalid `update` (`!command` or unknown token)
refuses with `INVALID_OPTION`, writing nothing.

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
existing value (unlike `init`). Operates only on **initialised** submodules (a
fresh clone with nothing initialised is a no-op) — but the gitlink path's own
name check (see `list` above) runs before that initialised-vs-not probe, so a
hostile gitlink path still throws `INVALID_INDEX_ENTRY` even for a submodule
that would otherwise be a silent no-op. When the submodule is checked
out, its own `remote.origin.url` is updated to the same resolved url. With
`recursive`, descends into each checked-out submodule and syncs its nested ones
(depth-capped + cycle-guarded). The result lists the top level; nested syncs are
on-disk side effects.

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
or `all: true` (a bare `deinit` refuses). Removes each `[submodule "<name>"]`
config section and clears its working-tree directory. It also unsets
`core.worktree` in `.git/modules/<name>/config`, unless the directory was already
deleted. The empty directory, `.gitmodules`, the index gitlink and the rest of
`.git/modules/<name>` are left intact. A submodule with local
modifications (modified tracked content **or** untracked files) refuses with `SUBMODULE_HAS_MODIFICATIONS` unless `force: true`. Each
submodule is fully deinit-ed before the next, so a later dirty one leaves earlier
ones completely deinit-ed (git's incremental behaviour). The cleanliness check
derives the same submodule context `list` does, so a hostile gitlink path
throws `INVALID_INDEX_ENTRY` there too — see `list` above.

```ts
await repo.submodule.deinit({ paths: ['libs/a'] });
await repo.submodule.deinit({ all: true, force: true });
```

## See also

- Primitives: [`walkSubmodules`](../primitives/walk-submodules.md), [`readObject`](../primitives/read-object.md), [`readConfig`](../primitives/internals.md#readconfig) (INI tokenizer reuse)
- Related commands: [`log`](log.md), [`status`](status.md), [`remote`](remote.md)
- Rulings: [R-083](../../RULINGS.md), [R-084](../../RULINGS.md), [R-085](../../RULINGS.md), [R-086](../../RULINGS.md), [R-286](../../RULINGS.md), [R-287](../../RULINGS.md), [R-288](../../RULINGS.md), [R-289](../../RULINGS.md), [R-290](../../RULINGS.md), [R-291](../../RULINGS.md), [R-292](../../RULINGS.md), [R-1346](../../RULINGS.md)
