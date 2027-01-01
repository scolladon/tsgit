# Commands — Tier-1 reference

Every method bound on a `Repository` handle. 47 entries, alphabetical.

Each command is also published as its own entry point —
`import { add } from '@scolladon/tsgit/commands/add'` — one subpath per
command, matching the page names below, plus the `@scolladon/tsgit/commands`
barrel. These are the same functions the `Repository` facade binds; called
directly, each takes an explicit `Context` as its first argument in place of
a bound `this`.

| Command | Summary |
|---|---|
| [`add`](add.md) | Stage paths into `.git/index`. Literal paths or `all: true` bulk mode; `renormalize`; line-ending conversion with `core.safecrlf` notices. |
| [`archive`](archive.md) | Export a tree-ish as a structured entry stream (paths, raw modes, oids, blob bytes); no tar/zip bytes produced. |
| [`blame`](blame.md) | Line-by-line authorship for a file at a revision; returns structured per-line data (no rendered line). |
| [`branch`](branch.md) | List, create, delete, or rename branches. Nested-namespace surface (`repo.branch.list/create/delete/rename`). |
| [`bundle`](bundle.md) | Package and inspect git objects in a transportable bundle file. Nested-namespace surface (`repo.bundle.create/verify/listHeads`). |
| [`catFile`](cat-file.md) | Batch read of git objects in strict input order. |
| [`checkout`](checkout.md) | Switch branches or restore working-tree files; a name no revision answers creates the branch one remote tracks under it (`guess`, `createdBranch`), else restores the paths it names. |
| [`cherryPick`](cherry-pick.md) | Apply commits onto HEAD as new single-parent commits (single + `A..B` range), preserving author/message, with a git-faithful resumable sequencer. Nested-namespace surface (`repo.cherryPick.run/continue/skip/abort`). |
| [`clone`](clone.md) | Clone a remote repository over smart-HTTP (full / shallow / partial). |
| [`commit`](commit.md) | Create a commit from the current index. |
| [`config`](config.md) | Read and write git config across all four scopes (`system`/`global`/`local`/`worktree`). Nested-namespace surface (`repo.config.get/set/...`). |
| [`describe`](describe.md) | Name a commit by its nearest reachable tag; returns structured data (no rendered line). |
| [`diff`](diff.md) | Compare two tree-like targets; returns a `TreeDiff` object. |
| [`fetch`](fetch.md) | Fetch refs and objects from a remote. |
| [`fetchMissing`](fetch-missing.md) | Prefetch promisor-remote objects in batch (partial clone). |
| [`fsck`](fsck.md) | Verify object integrity and connectivity; returns structured findings (no rendered line). |
| [`grep`](grep.md) | Search tracked content, or the one blob a rev names, for a JavaScript `RegExp` (or literal); returns structured per-line match data (no rendered line), per path or for the blob (`GrepBlobResult`). |
| [`init`](init.md) | Initialize a fresh repository. |
| [`log`](log.md) | Walk first-parent commit history. |
| [`maintenance`](maintenance.md) | Explicit-only repository upkeep — currently the commit-graph task. |
| [`merge`](merge.md) | Three-way merge with conflict materialisation. Nested-namespace surface (`repo.merge.run/continue/abort`); `abort` resets as git's `reset --merge`, keeping occupants of paths the merge never touched. |
| [`mv`](mv.md) | Rename/move tracked paths, submodules included, in the index and working tree. |
| [`nameRev`](name-rev.md) | Name a commit by the nearest ref that contains it (`~`/`^` path); `describe --contains` delegates here. Structured data (no rendered line). |
| [`notes`](notes.md) | Attach, read, list, or remove notes on git objects. Nested-namespace surface (`repo.notes.add/read/list/remove`). |
| [`packObjects`](pack-objects.md) | Write the objects reachable from `wants` and not reachable from `not` as a `.pack` + `.idx` pair; bitmap tier by default. |
| [`packRefs`](pack-refs.md) | Pack every ref into the backend's most compact on-disk form — `packed-refs` on files, one compacted table on reftable — and remove whatever the packing makes redundant. |
| [`pull`](pull.md) | Fetch a remote branch and merge it into the current branch. |
| [`push`](push.md) | Push refs and objects to a remote. |
| [`rangeDiff`](range-diff.md) | Compare two commit ranges (two versions of a patch series); returns the structured correspondence list (`= ! < >`) with a per-changed-pair diff-of-diffs (no rendered line). |
| [`readFileAt`](read-file-at.md) | Read a file's bytes as of a revision (`git show <rev>:<path>`); returns structured `{ id, mode, content }` (no rendered output). |
| [`rebase`](rebase.md) | Replay the current branch's commits onto another base (non-interactive), preserving authors, dropping cherry-pick equivalents, with a git-faithful resumable `.git/rebase-merge/` state. Nested-namespace surface (`repo.rebase.run/continue/skip/abort`). |
| [`reflog`](reflog.md) | Show, query, delete, or expire reflog entries. |
| [`remote`](remote.md) | CRUD porcelain for `[remote "<name>"]` config + tracking refs. |
| [`reset`](reset.md) | Move HEAD with `soft` / `mixed` / `hard` semantics. |
| [`revParse`](rev-parse.md) | Resolve a revision argument to git's ordered revision list. |
| [`revList`](rev-list.md) | Enumerate objects reachable from `wants` and not reachable from `not`; returns structured entries (no rendered line). |
| [`revert`](revert.md) | Record new commits that undo earlier commits (inverse of cherry-pick). |
| [`rm`](rm.md) | Remove files from the index (and optionally the working tree). |
| [`shortlog`](shortlog.md) | Summarise reachable commits grouped by author/committer identity; returns structured per-author groups (no rendered line). |
| [`show`](show.md) | Formatted output for commit / tag / tree / blob objects. |
| [`sparseCheckout`](sparse-checkout.md) | Materialise a subset of the tree (cone / non-cone). |
| [`stash`](stash.md) | Save working-tree + index changes on a stack and restore them later. |
| [`status`](status.md) | Compare working tree, index, and HEAD. |
| [`submodule`](submodule.md) | Inspect, register, sync and unregister submodules. |
| [`tag`](tag.md) | List, create, or delete tags. |
| [`whatchanged`](whatchanged.md) | Walk reachable commits (merges excluded) pairing each with its raw structured changes; returns structured data (no rendered line). |
| [`worktree`](worktree.md) | Manage linked working trees over one object store (`list`/`add`/`move`/`remove`); returns structured per-worktree data. Nested-namespace surface (`repo.worktree.*`). |

## Index writes

Every command that rewrites `.git/index` keeps git's index extensions the way git does: the cache-tree (`TREE`) is
invalidated along each changed or re-staged path and kept elsewhere; resolve-undo records (`REUC`) survive in-place
writers (`add`, `rm`, `mv`, `reset` without `--hard`, `checkout -- <paths>`, `submodule add`) and are dropped by writers
that rebuild the index from a tree or a merge (`checkout <branch>`, `reset --hard`, `merge`, `pull`, `cherryPick`,
`revert`, `rebase`, `stash`, `worktree add`); `add` also records the stages of the conflicts it resolves in `REUC`, as git does; the untracked cache (`UNTR`) survives while the set of tracked paths is
unchanged; extensions tsgit does not know are dropped, as git drops them. Entries are written in git's UTF-8 byte order.
`status` writes refreshed stat data back under git's optional lock (see [`status`](status.md)); its `StatusOptions`
type is exported from the `@scolladon/tsgit/commands` barrel.

Commands that touch the working tree — `add`, `checkout`, `commit`, `merge`, `mv`, `rm`, `stash`, `sparseCheckout`, `cherryPick`, `revert`, `rebase`, `pull`, `submodule`'s local verbs, `reset({ mode: 'hard' })`, `grep`'s default (working-tree) target, `blame({ worktree: true })` outside a bare repository, `describe({ dirty: true })` — refuse with `WORK_TREE_REQUIRED` when the opened repository has none (bare, or a git directory opened without one). See [errors](../errors.md) for the full refusal matrix.

## Page shape

Every page follows the same shape — in this order:

1. `## Signature` — TypeScript signature lifted from source
2. `## Options` (or `## Actions` / `## Modes` for discriminated unions) — `Field \| Type \| Default \| Meaning` columns; `(required)` and `(none)` shown explicitly
3. `## Behaviour` — semantics worth narrating (when applicable; some pages skip)
4. `## Examples` (plural) — 2-4 minimal happy-path snippets, comments imperative
5. `## Throws` — error codes raised by this call; each cites the canonical `TsgitError.data.code` from [`../errors.md`](../errors.md)
6. `## See also` — bulleted: `Primitives:` · `Related commands:` · `Recipes:` · `Rulings:` · `Roadmap:`

For Tier-2 building blocks see [`../primitives/`](../primitives/). For composed flows see [`../recipes.md`](../recipes.md). For error codes see [`../errors.md`](../errors.md).
