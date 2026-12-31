# `sparseCheckout`

Materialise a subset of the tracked tree into the working tree. Excluded files stay in the index (marked `skip-worktree` via index v3) so `commit` still records the whole tree and `status` does not report the absences as deletions.

## Signature

```ts
interface SparseCheckoutListResult {
  readonly cone: boolean;
  readonly patterns: ReadonlyArray<string>;
}
interface SparseCheckoutAppliedResult {
  readonly cone: boolean;
  readonly materialized: number;
  readonly removed: number;
  readonly retained: ReadonlyArray<FilePath>;
  readonly unmerged?: ReadonlyArray<FilePath>; // present only when non-empty
  readonly untrackedDirectories?: ReadonlyArray<FilePath>; // present only when non-empty
}

interface SparseCheckoutNamespace {
  list(): Promise<SparseCheckoutListResult>;
  set(input: {
    patterns: ReadonlyArray<string>;
    cone?: boolean;
    force?: boolean;
    skipChecks?: boolean;
  }): Promise<SparseCheckoutAppliedResult>;
  add(input: {
    patterns: ReadonlyArray<string>;
    force?: boolean;
    skipChecks?: boolean;
  }): Promise<SparseCheckoutAppliedResult>;
  reapply(input?: { force?: boolean }): Promise<SparseCheckoutAppliedResult>;
  disable(input?: { force?: boolean }): Promise<SparseCheckoutAppliedResult>;
}

repo.sparseCheckout: SparseCheckoutNamespace;
```

The four mutating methods share `SparseCheckoutAppliedResult`; `list` returns the pattern view. No discriminator to narrow on at the call site (R-181, R-192).

## Methods

| Method | Meaning |
|---|---|
| `list()` | Return the active patterns and the mode (`cone` vs non-cone). Refuses on a worktree that is not sparse, as git does. |
| `set({ patterns, cone?, force?, skipChecks? })` | Replace patterns. `cone: false` switches to non-cone (`.gitignore`-style); `cone: true` selects cone (directory list, O(1) membership). Without `cone`, the current mode is kept when sparse is on, else cone. An empty `patterns` keeps the files at the root and nothing else, in both modes. |
| `add({ patterns, force?, skipChecks? })` | Widen the cone with more directories. Writes no config. An empty `patterns` adds nothing. |
| `reapply({ force? }?)` | Writes no config. Re-run materialisation against the on-disk patterns (e.g. after hand-editing `.git/info/sparse-checkout`). |
| `disable({ force? }?)` | Turn sparse off in `config.worktree`; restore every file. |

## Behaviour

- **Cone mode** (default): patterns are directory paths, always from the root of the work tree. O(1) membership test. Matches git's modern default.
- **Cone arguments git refuses are refused.** `set` and `add` throw `SPARSE_DIRECTORY_INVALID` for a leading `/`, a leading `!`, a `*`, `?`, `[` or `]`, and a tracked path (a file, a symlink or a gitlink the index holds at stage 0, matched exactly even under `core.ignorecase`). These checks read the argument as given, so `d/x/` and `./d/x` pass where the tracked `d/x` does not. The characters of every argument are checked before any argument is looked up in the index, so `['d/x', '/d']` is refused for `/d`. An argument that climbs out of the repository (`..`, `d/../../e`) or holds a NUL byte is refused next.
- **Cone arguments git accepts are normalized.** Spaces, tabs, CR and LF at both ends are cut, then the final slashes, then the path is resolved: `./d` is `d`, `d//x` is `d/x`, `d/../e` is `e`. An argument that names the root (an empty one, `.`, `d/..`) adds no directory. `d/.` and `d/deep/..` name `d/`, which keeps only the direct files of `d`, as in git. Under Windows path syntax a `\` is a separator; elsewhere it is a character of the name.
- **`skipChecks: true`** skips the checks on a leading `/` or `!`, on glob characters and on tracked paths, as git's `--skip-checks`. It is how to select a directory such as `app/[slug]`. A path outside the repository and a NUL byte stay refused. It has no effect in non-cone mode, where these checks never run.
- **What a refused call leaves.** `set` reads the index, records its mode, then checks the arguments, as git does. So a refused `set` leaves the mode it was given in the config; the pattern file, the index and the work tree are as they were. A refused `add` leaves nothing. An index that cannot be read is refused before the mode is recorded.
- **`add` extends only a file it can read.** It refuses with `SPARSE_PATTERNS_UNUSABLE` when the pattern file is absent, and in cone mode when the file is not a cone. The arguments are checked first.
- **The pattern file is locked before the work tree changes.** `set` and `add` take `info/sparse-checkout.lock` after the checks, then `index.lock`, apply the patterns, and rename the lock onto the pattern file. A lock another process holds refuses with `RESOURCE_LOCKED`. When the apply fails the pattern file keeps its text. `reapply` and `disable` do not write the pattern file and take `index.lock` only.
- **The cone file is written as git writes it.** The header `/*`, `!/*/` comes first, then the parents (`/a/` and `!/a/*/`), then the directories (`/a/b/`), each list in byte order. A directory another one covers is left out. `*`, `?`, `[` and `\` in a name get a backslash before them. Cone `list` returns the plain names, in the same byte order.
- **The cone file is read with git's grammar.** The header is optional; a line is read as below. The last of `/*` and `!/*/` decides whether everything is in. `/d/` adds a directory, and a later `!/d/*/` turns it into a parent. Any other line makes the file not a cone: `list` returns `cone: false`, and the other commands match its lines as patterns and log one warning. git walks the index from the root and enters only a directory in the cone or right below a parent. So in a file written by hand, `/a/b/c/` alone leaves out the files of `a/b/c`. `add` writes the missing parents back.
- **No pattern file, no patterns.** With sparse checkout on and `info/sparse-checkout` absent, `checkout`, `reset`, `merge`, `add` and the other commands apply no pattern, as git does. A first `set` that is refused leaves this state. `reapply` alone applies the absent file as an empty one: only the files at the root stay in cone mode, none in non-cone mode, and the untracked and ignored files are not cleaned. `list` returns no pattern.
- **How a line is read.** As in an ignore file: an empty line and a `#` comment are skipped, one final CR is cut, the text ends at a NUL, then the unescaped trailing spaces go. A line of spaces alone leaves an empty pattern: `list` returns it, and it matches no tracked path. In git it also matches an untracked embedded repository that `add` meets; here it does not.
- **Non-cone mode**: `.gitignore`-style patterns, last-match wins, matched as git's wildmatch with `WM_PATHNAME`: `*` stays inside one path segment, a whole-segment `**` crosses segments, `?` and `[…]` match one byte that is not `/`, `\` escapes the next character, and ASCII case folds under `core.ignorecase`. A pattern git cannot parse (an unterminated `[`, an unknown `[:name:]`, a trailing lone `\`) matches nothing.
- **Writes go to the worktree config.** `core.sparseCheckout` / `core.sparseCheckoutCone` are written to the current worktree's `<gitDir>/config.worktree`, after `extensions.worktreeConfig = true` is set in the common config. Turning the scope on also moves a local `core.bare = true`, then a local `core.worktree`, into the main worktree's `<commonDir>/config.worktree`. A key set more than once in the local file makes `set` / `disable` refuse with `CONFIG_MULTIPLE_VALUES`, and so does a key they overwrite, such as a doubled `core.sparseCheckout` in `config.worktree`. A held config lock refuses `RESOURCE_LOCKED` after the wait of [`config`](config.md#behaviour-notes) writes: `set` leaves the pattern file, the index and the work tree as they were, though a first `set` may already have written `extensions.worktreeConfig`; `disable` has restored the files by then, and keeps the patterns and the mode. `add`, `reapply` and a `set` that writes no config are not stopped.
- **Patterns fold case under `core.ignorecase`.** With `core.ignorecase = true` the patterns match ASCII case-insensitively, for every consumer of the matcher (`sparseCheckout`, `checkout`, `merge`, `cherryPick`, `revert`, `rebase`, `stash`, `reset`).
- **Non-cone patterns are judged level by level, as git does.** A directory-only rule (`dir/`) matches only a directory, and a path no rule decides inherits its nearest decided directory. A checked-out gitlink, or a directory standing at a tracked file's path, counts as a directory. `set` and `add` honour `core.ignorecase` when they apply the patterns, as `reapply` does.
- **An absent in-pattern file stays absent.** `reapply`, `set`, `add` and `disable` write only an entry they re-include (one that was skip-worktree); a tracked in-pattern file missing from the work tree is not recreated.
- **Reads resolve per key.** Each of the two keys is read from the local config, then from `config.worktree` (last entry wins); the worktree file is read only when the extension is on. Each linked worktree is independent.
- **`set` without `cone`** keeps the current mode when sparse is already on (and writes no config), else uses cone. `set` records its config before updating the work tree, so a refused update (e.g. a locked index) leaves the config written and the pattern file as it was, as git does.
- **A pattern file that is a symbolic link is read, not written.** `set` and `add` refuse it with `PERMISSION_DENIED` before they change the work tree, the index or the file, where git writes through the link. See [known divergences](../../known-divergences.md).
- **`add` and `reapply` write no config.** Non-cone `add` rewrites the pattern file from the existing patterns as git reads them: comments, empty lines, a final CR and the text after a NUL dropped, unescaped trailing spaces trimmed, a line of spaces alone kept as an empty pattern. Each pattern ends in a newline. Non-cone `list` returns the patterns trimmed the same way.
- **`disable` writes** `core.sparseCheckout = false`, `core.sparseCheckoutCone = false` and `index.sparse = false` to `config.worktree`; the local file is left as it is.
- **`sparse.expectFilesOutsideOfPatterns`.** Read from the local config and, when `extensions.worktreeConfig` is on, from `config.worktree` (which wins). At its default (`false`) every index read clears the skip-worktree bit of an entry whose path is present on disk, in memory only; see [`readIndex`](../primitives/read-index.md). When `true` the bits are read as stored.
- **A bad boolean refuses.** A value outside git's boolean grammar for either key in `config.worktree` refuses every operational command with `CONFIG_BAD_BOOLEAN_VALUE`, after a bad local value.
- **Dirty out-of-cone files are retained**, not discarded, unless `force: true`. A file counts as dirty as git judges it: its cached stat data (mtime, ctime, inode, size, executable bit under `core.fileMode`) differs from `lstat`, or it is racy and its bytes differ. A stat-drifted file with the same bytes (touched, rewritten, `chmod +x`) is therefore kept and listed in `retained`, its skip-worktree bit cleared, as git keeps it. A file whose skip-worktree bit was set by hand, present and outside the patterns, is kept whole, the bit included.
- **Unmerged paths are left, and reported.** A path with conflict stages 1–3 is never removed or flagged out. `unmerged` lists those paths, in path order, when there are any. The verbs run during a merge, cherry-pick or revert, as git does, and keep every stage of such a path.
- **A directory left empty is removed; one holding untracked content is kept.** After a cone verb narrows, a directory outside the cone that holds no tracked file is removed, ignored files in it included, and a symlink to a directory is followed to clear its contents, the link kept. A directory still holding an untracked, non-ignored file stays, and is listed in `untrackedDirectories`, in the order git warns about it: raw-byte order of `<dir>/`, so `a-b` comes before `a`. On Linux, a directory holding a tracked file whose name is not UTF-8 stays and is listed there too, as does one holding an untracked such file, unless the directory is ignored.
- **Names that are not UTF-8.** The pattern file is read and written by its bytes, and a pattern is matched on a path's bytes. A file with such a name that the patterns leave out stays on disk (Linux), and its entry does not get the skip-worktree bit. See [known divergences](../../known-divergences.md).
- **The dirty check converts first.** The narrowing pre-scan compares the on-disk file with its index blob through the check-in conversion (`core.autocrlf`, `core.eol`, `text`/`eol`/`ident`, clean filter), so a CRLF-checked-out file that converts back to its blob, with unchanged stat data, is not dirty and is removed without `force`.
- **Re-inclusion keeps an occupant.** A re-included entry with anything at its path (a dangling symlink counts), or a regular file or symlink in a leading path, is not written and the occupant stays; its skip-worktree bit is cleared. For the leading-path case one warning is logged through the logger, listing the obstructing components, as git's "already present and thus not updated despite sparse patterns" does.
- **Narrowing removes a tracked dangling symlink.** The presence probe does not follow symlinks, so an excluded tracked entry whose link dangles is removed.
- **Materialised files are converted.** Files written back into the cone go through the checkout conversion (LF to CRLF, `ident`, smudge), reading attributes from the stage-0 index entries first, then the worktree.
- **`checkout` honours the cone on branch switch.** `reset --hard` / `--mixed` and the conflicting-`merge` path also respect the cone. `merge` fast-forward and clean three-way merges honour it too: out-of-pattern paths are recorded skip-worktree and left off disk. `pull` fast-forward already did.

## Examples

```ts
// Restrict the working tree to two directories (cone mode)
const applied = await repo.sparseCheckout.set({ patterns: ['src/app', 'docs'] });
console.log(applied.materialized, applied.removed);

// Widen
await repo.sparseCheckout.add({ patterns: ['src/lib'] });

// Select a directory whose name holds a glob character
await repo.sparseCheckout.add({ patterns: ['app/[slug]'], skipChecks: true });

// Inspect
const { cone, patterns } = await repo.sparseCheckout.list();

// Re-apply after a manual edit, or disable entirely
await repo.sparseCheckout.reapply();
await repo.sparseCheckout.disable();
```

## Throws

- `SPARSE_DIRECTORY_INVALID` — `set` / `add` in cone mode, on an argument git refuses. `directory` is the argument as given. `reason` is `'leading-slash'`, `'leading-exclamation-mark'`, `'glob-character'` or `'tracked-path'` (all four skipped by `skipChecks`), `'outside-repository'` or `'nul-byte'`.
- `SPARSE_PATTERNS_UNUSABLE` — `add` on a pattern file it cannot extend. `reason` is `'absent'` (both modes) or `'not-cone'` (cone mode).
- `RESOURCE_LOCKED` — `resource: 'sparse-checkout'`: `set` / `add` while `info/sparse-checkout.lock` exists. `resource: 'index'`: `set`, `add`, `reapply` or `disable` while `index.lock` exists. `resource: 'config'`: `set` / `disable` behind a held config lock.
- `PERMISSION_DENIED` — `set` / `add` when the pattern file is a symbolic link (`path` is the link), or when the file system does not let the lock be created.
- `INVALID_OPTION` (`option: 'patterns'`) — patterns matched as non-cone patterns are over the budget: a pattern longer than 256 bytes, as kept from its line, or more than 2048 patterns. Comments and empty patterns do not count.
- `INVALID_OPTION` (`option: 'action'`) — `list`, `add` or `reapply` on a worktree whose resolved `core.sparseCheckout` is off (git: `this worktree is not sparse`).
- `SPARSE_PATTERN_FILE_TOO_LARGE` — `.git/info/sparse-checkout` exceeds the size cap.
- `CONFIG_BAD_BOOLEAN_VALUE` — a malformed `core.sparseCheckout` / `core.sparseCheckoutCone`, in the local config or in `config.worktree`; also a malformed `sparse.expectFilesOutsideOfPatterns`, which every operational command refuses even with sparse checkout off.
- `CONFIG_MULTIPLE_VALUES` — `set` / `disable` while turning the worktree scope on, when the local file holds `core.bare` or `core.worktree` more than once, or over a key they would overwrite that is held more than once.
- `CONFIG_BAD_NUMERIC_VALUE` — a malformed `core.maxTreeDepth` / `core.deltaBaseCacheLimit` (the repo-settings class), checked right after the operational gate and **before** the work-tree check, transcribing git's own per-builtin prologue — so a bare repository with a malformed value reports this rather than `WORK_TREE_REQUIRED`. See [`internals.md`](../primitives/internals.md#assertreposettingsvalid).

## See also

- Primitives: [`loadSparseMatcher`](../primitives/internals.md#loadsparsematcher), [`readSparsePatternText`](../primitives/internals.md#readsparsepatterntext), [`writeSparsePatternText`](../primitives/internals.md#writesparsepatterntext), [`materializeTree`](../primitives/internals.md#materializetree)
- Related commands: [`checkout`](checkout.md), [`reset`](reset.md), [`status`](status.md)
- Rulings: [R-181](../../RULINGS.md), [R-192](../../RULINGS.md), [R-193](../../RULINGS.md) (namespace shape) · [R-069](../../RULINGS.md), [R-070](../../RULINGS.md), [R-071](../../RULINGS.md), [R-072](../../RULINGS.md), [R-073](../../RULINGS.md), [R-074](../../RULINGS.md) (superseded for the target file by 1188), [R-077](../../RULINGS.md) · [R-1184](../../RULINGS.md), [R-1185](../../RULINGS.md), [R-1186](../../RULINGS.md), [R-1187](../../RULINGS.md), [R-1188](../../RULINGS.md), [R-1189](../../RULINGS.md), [R-1190](../../RULINGS.md) · [R-1553](../../RULINGS.md), [R-1554](../../RULINGS.md), [R-1555](../../RULINGS.md), [R-1556](../../RULINGS.md), [R-1557](../../RULINGS.md), [R-1558](../../RULINGS.md), [R-1559](../../RULINGS.md), [R-1560](../../RULINGS.md), [R-1561](../../RULINGS.md), [R-1562](../../RULINGS.md) (cone arguments and pattern file)
