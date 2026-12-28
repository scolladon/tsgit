# Primitives — Tier-2 reference

The composable building blocks every Tier-1 command is built from. Same `Context` users get — you can compose them into custom workflows that don't fit the command surface.

27 primitives bound on `repo.primitives.*`, alphabetical:

| Primitive | Summary |
|---|---|
| [`abbreviateObjectId`](abbreviate-object-id.md) | The shortest unambiguous prefix of an object id, as git computes it across every object source. |
| [`bisectMidpoint`](bisect-midpoint.md) | Halve a bisect candidate set; returns structured midpoint data (`nextCommit`, counts, steps). |
| [`catFileBatch`](cat-file-batch.md) | Streaming object reader; `AsyncIterable<CatFileBatchEntry>` in input order. |
| [`createCommit`](create-commit.md) | Create a commit object from tree + parents. |
| [`diffTrees`](diff-trees.md) | Compare two tree iterables; returns a structured diff. |
| [`flattenTree`](flatten-tree.md) | Eagerly flatten a tree into a `Map<FilePath, FlatTreeEntry>`; the bulk traversal path. |
| [`commonGitDir`](common-git-dir.md) | The shared common git dir — `commonDir` when a linked worktree splits it, `gitDir` otherwise. |
| [`getRepoRoot`](get-repo-root.md) | The repository's working-tree root (`FilePath`). |
| [`hashBlob`](hash-blob.md) | Compute a blob OID for arbitrary bytes; `{ write: true }` persists the loose object. |
| [`isIgnored`](is-ignored.md) | Per-path ignore lookup with rule provenance (kind, basedir, line, pattern). |
| [`mergeBase`](merge-base.md) | Best common ancestor(s) of commits; supports `--all` and `--octopus`. |
| [`objectSources`](object-sources.md) | The object stores a session reads and the listed alternates it could not use, as structured diagnostics. |
| [`readBlob`](read-blob.md) | Read a blob by id; optional `maxBytes` cap. |
| [`readIndex`](read-index.md) | Read `.git/index` (v2 or v3); under sparse checkout, a present file's skip-worktree bit reads cleared. |
| [`readObject`](read-object.md) | Read any git object by id; transparent partial-clone lazy-fetch. |
| [`readTree`](read-tree.md) | Read a tree object by ref or id (peeled). |
| [`resolveRef`](resolve-ref.md) | Resolve a ref name to an `ObjectId`. |
| [`runHook`](run-hook.md) | Execute a `.git/hooks/<name>` script (Node only). |
| [`streamBlob`](stream-blob.md) | Stream a blob by id as `AsyncIterable<Uint8Array>`; `materialised` flag reflects pack storage form. |
| [`updateRef`](update-ref.md) | Atomically write a ref, record its reflog, and log coupled HEAD. |
| [`walkCommits`](walk-commits.md) | `AsyncIterable<Commit>` walker (any parent ordering). |
| [`walkCommitsByDate`](walk-commits-by-date.md) | `AsyncIterable<Commit>` walker, all parents, newest committer-date first. |
| [`walkSubmodules`](walk-submodules.md) | `AsyncIterable<SubmoduleEntry>` walker. |
| [`walkTree`](walk-tree.md) | `AsyncIterable<TreeEntry>` walker. |
| [`walkWorkingTree`](walk-working-tree.md) | `AsyncIterable<WalkWorkingTreeEntry>` walker (DFS, ignore-aware). |
| [`writeObject`](write-object.md) | Write any git object; returns the resulting id. |
| [`writeTree`](write-tree.md) | Write a tree object from entries; returns the id. |

`materializeTree` and `applyChangeset` take the optional `ignoredOccupants`, `untrackedOccupants` and `unmergedPaths` modes that the checkout-family commands use to displace or protect what stands in a write's way; their entries in [`internals.md`](internals.md) list each mode and its default. Unforced, a deletion with no previous version to compare refuses where a directory of untracked files stands.

`materializeTree`'s `forceRewriteAll` follows git's one-way merge: a path whose index entry already matches the target is rewritten only when its work-tree file is not up to date (edited, deleted, re-stat'ed or replaced by an occupant; a stat is compared in whole seconds on the fields `core.trustCtime` and `core.checkStat` let count, and an exec-bit-only change counts only under `core.fileMode = true`), and `written` counts those rewrites only; [`internals.md`](internals.md) has the rule in full.

Forced with `forceRewriteAll` and no `paths` (git's one-way reset), `materializeTree` refuses with `CHECKOUT_OVERWRITE_DIRTY`, before any write, when a skip-worktree or assume-unchanged entry the target changes or drops has a work-tree file whose stat no longer matches it, as git's `verify_uptodate` does; under sparse checkout a skip-worktree entry outside the patterns is exempt. With sparse checkout off, every entry it writes keeps the skip-worktree bit of the entry it replaces, and a restore scoped to `paths` clears it; [`internals.md`](internals.md) has the rule in full.

`materializeTree`'s `headTree` follows git's two-way merge of a branch switch, with the empty tree as the old side when HEAD is unborn: a staged path the switch does not change is carried, and a staged file in the way of a target directory follows `core.ignoreCase` without sparse checkout, while under sparse checkout the directory side always wins; [`internals.md`](internals.md) has the rule in full.

`materializeTree` and `applyMergeToWorktree` follow git's sparse rules: a clean change outside the patterns is not written and is staged skip-worktree, a conflict stop retires up-to-date out-of-pattern files, and a not-up-to-date one is kept with a warning. A conflict is not always written: one whose result is our own entry, or that the patterns newly hide, is left alone. `findWouldOverwrite` does not judge most skip-worktree files outside the patterns, and `buildContentMerger` runs only on a path the blob ids do not settle. `loadSparseMatcher` folds ASCII case under `core.ignorecase` and returns `undefined` when the pattern file is absent. `writeSparsePatternText` writes under `info/sparse-checkout.lock`, and refuses a held lock with `RESOURCE_LOCKED` and a pattern file that is a symbolic link with `PERMISSION_DENIED`. `readConfig`'s `core` gains `fileMode`, `symlinks`, `trustCtime` and `checkStat`; [`internals.md`](internals.md) has the rules in full. Sparse patterns are judged level by level as git does (a directory-only rule matches only a directory, an undecided path inherits its nearest decided directory, and a checked-out gitlink or a directory at a tracked file's path counts as a directory); `materializeTree` takes `refreshedIndex` for callers that refresh the index first (checkout, merge, stash apply).

For internal building blocks referenced from command pages (`materializeTree`, `computeChangeset`, `readHeadTree`, `detectMergeRenames`, `shiftMergeSide`, `readConfig`, `findWouldOverwrite`, `resolveConversion`, `fetchPack`, `buildPack`, `hasObject`, etc.) see [`internals.md`](internals.md).

### Re-exported types

The `@scolladon/tsgit/primitives` entry also re-exports the types its own signatures
reference, so a consumer never needs a deep import to name a parameter or return
value: `ConfigKey`, `ConfigScope`, `HasObjectMode`, `HasObjectOptions`, `IndexEntry`,
`ReflogEntry`, `SparseMatcher`, `TreeEntry`. These are type-only re-exports — the values
(where any exist) keep their documented homes; `hasObject` itself is documented in
[`internals.md`](internals.md#hasobject) alongside the other barrel exports not bound on
`repo.primitives.*`.

## Snapshot + join surface (Phase 20.1)

The lazy, atomic-iteration query stack — `repo.snapshot.*` + `join` / `innerJoin` + operators — is documented as a unified primer instead of one page per primitive: the pieces compose into a single user-facing surface and the operator catalogue is the relevant unit. See [`snapshots.md`](../snapshots.md) (mental model + worked examples) and [`caching.md`](../../understand/caching.md) (cache protocol, lock-ordering, racy-stat handling).

| Building block | Primer section |
|---|---|
| `repo.snapshot.{head,commit,tree,index,workdir,mergeHead,…}` | [The factory](../snapshots.md#the-factory) |
| `Snapshot<E>` / `TreeSnapshot` / `IndexSnapshot` / `WorkdirSnapshot` / `StashSnapshot` | [Mental model](../snapshots.md#mental-model) |
| `TreeEntry` / `IndexEntry` / `WorkdirEntry` | inherited from the row + I/O methods (`read`, `hash`, `readLink`, `verify`) |
| `requireSnapshot` (unwrap nullable factory return) | [Working with `null`-returning factories](../snapshots.md#working-with-null-returning-factories) |
| `join({ … })` / `innerJoin({ … })` / `path-merge` | [Worked examples](../snapshots.md#worked-example--status) |
| `hashSlot` / `hashWorkdir` / `loadBlob` / `verifyWorkdir` / `groupByDir` | [Operators](../snapshots.md#operators) |
| `count` / `toArray` / `first` (terminals) | [Operators](../snapshots.md#operators) |
| `warnDeprecated` (legacy-walker cleanup helper) | governed by `TSGIT_SUPPRESS_DEPRECATIONS=1` — see [`caching.md`](../../understand/caching.md#disabling-deprecation-warnings) |

## Composition pattern

Every walker is a real `AsyncIterable`. The operator toolkit (`pipe`, `filter`, `map`, `flatMap`, `take`, `find`, `groupBy`, `toArray`) composes against them directly:

```ts
import { pipe, filter, take } from '@scolladon/tsgit/operators';

const recent = pipe(
  repo.primitives.walkCommits({ from: 'HEAD' }),
  filter(c => c.data.author.name === 'Alice'),
  take(5),
);
for await (const commit of recent) console.log(commit.data.message);
```

Back-pressure is native — the walker only advances when the consumer pulls. Memory stays bounded across arbitrarily large repos.

## Page shape

Every primitive page follows the same shape — in this order:

1. `## Signature` — TypeScript signature
2. `## Behaviour` — semantics (when applicable)
3. `## Example` (singular — primitives usually show one canonical use) — comments imperative
4. `## Throws` — error codes raised
5. `## See also` — bulleted: `Tier-1:` · `Related primitives:` · `Rulings:` · `Roadmap:`
