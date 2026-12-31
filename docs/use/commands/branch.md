# `branch`

List, create, delete, or rename branches via the `repo.branch.{list,create,delete,rename}` nested namespace.

## Signature

```ts
interface BranchInfo {
  readonly name: RefName;
  readonly id: ObjectId;
  readonly current: boolean;
}

interface BranchNamespace {
  list(): Promise<{ branches: ReadonlyArray<BranchInfo> }>;
  create(input: {
    name: string;
    startPoint?: string;
    force?: boolean;
    noTrack?: boolean;
    track?: 'direct' | 'inherit';
  }): Promise<{
    name: RefName;
    id: ObjectId;
    upstream?: { remote: string; merges: ReadonlyArray<RefName>; rebase: boolean };
  }>;
  delete(input: { name: string; force?: boolean }): Promise<{ name: RefName }>;
  rename(input: { from: string; to: string; force?: boolean }): Promise<{
    from: RefName;
    to: RefName;
  }>;
}

repo.branch: BranchNamespace;
```

Each method returns a concrete result — no discriminator to narrow on at the call site (R-181, R-192).

## Methods

| Method | Meaning |
|---|---|
| `list()` | List local branches (`refs/heads/*`), sorted by name in byte order; `current` flags the checked-out branch. |
| `create({ name, startPoint?, force?, noTrack?, track? })` | Create a branch. `startPoint` defaults to HEAD; `force` overwrites an existing branch with the same name; `track` / `noTrack` are git's `--track[=direct\|inherit]` / `--no-track`. `upstream` reports the tracking it recorded. |
| `delete({ name, force? })` | Delete a local branch. |
| `rename({ from, to, force? })` | Rename a branch, moving its reflog; updates HEAD when the renamed branch is checked out. `force` overrides an existing `to`. |

## Behaviour

- **Names are bytes.** A returned name holds an escape for each byte that is not UTF-8, and you may pass it back. See [names that are not UTF-8](../primitives/resolve-ref.md#names-that-are-not-utf-8). On the files backend of a host whose file names cannot hold the byte (macOS, Windows, the browser), `create` and `delete` of such a name throw `UNSUPPORTED_OPERATION`, and `rename` from or to it is refused whole, before anything is written.
- **`create` refuses a start point that does not peel to a commit.** `startPoint` is resolved and, when it is a ref or an annotated tag, peeled through the tag chain; the resulting object is then typed — a tree or blob (by full oid, abbreviated oid, lightweight tag, or annotated tag pointing at one) throws `UNEXPECTED_OBJECT_TYPE` with `expected: 'commit'` and **nothing is written**. An annotated tag over a commit is accepted and peeled — the branch lands on the commit, never on the tag object. The existing-name check (`BRANCH_EXISTS`, unless `force`) runs **before** the start point resolves, so `create({ name: '<existing>', startPoint: 'nope' })` reports `BRANCH_EXISTS`, not `BRANCH_NOT_FOUND`. See [errors](../errors.md#refs-reflog-revparse) and [R-860](../../RULINGS.md) / [R-861](../../RULINGS.md). Known divergence: annotated-tag chains are capped at a depth of 5 (the repo-wide peel-depth limit) — a legitimate 6-deep chain git accepts is refused here.
- **`create` counts a start point's meanings before it resolves one.** Every `startPoint` spelling runs git's revision ladder, a full-width object id included, and a name two namespaces both carry refuses `REVPARSE_AMBIGUOUS` with the `expression` exactly as you passed it and every object it could mean in `candidates`. `create` is git's one surface that refuses here rather than taking the first candidate and warning, and the count is not skipped for something that already looks like an object id: with both `refs/heads/<40hex>` and `refs/tags/<40hex>` planted, `create({ startPoint: '<40hex>' })` refuses. Known divergence: with exactly **one** such ref, git resolves the 40-hex string to that *ref's* value and cuts the branch there, where tsgit cuts from the object the id names. Planting one takes deliberate effort — git itself normally never creates a ref that ends with 40 hex characters.
- **`create` records an upstream the way git's `setup_tracking` does.** A start point some remote fetches into (`origin/main`) is tracked by default — `branch.<name>.remote = origin`, `branch.<name>.merge = refs/heads/main` — and a local branch is not, unless `track: 'direct'` or `branch.autoSetupMerge = always` asks (`remote = .`). `track: 'inherit'` (or `autoSetupMerge = inherit`) copies the start branch's own `remote`/`merge`, warning through the logger when it has none; `autoSetupMerge = simple` tracks only a remote branch of the same name; `noTrack` or `autoSetupMerge = false` records nothing. `branch.autoSetupRebase` (`always` / `local` / `remote`) adds `branch.<name>.rebase = true`. The result's `upstream` carries what was recorded — git's `branch '<name>' set up to track '<upstream>'` line is the caller's to render. `track: 'direct'` refuses a start point that is not a branch (`UPSTREAM_NOT_BRANCH`) or does not exist (`UPSTREAM_MISSING`) before writing anything; two remotes fetching into the same start ref refuse `TRACKING_AMBIGUOUS` **after** the branch is written, as git's do. A branch is never set up to track itself (a logger warning instead).
- **`create` behind a held config lock** waits as [`config`](config.md#behaviour-notes) writes do, then throws `RESOURCE_LOCKED`: the branch exists, without its upstream. A `branch.<name>.remote`, `merge` or `rebase` already held several times is kept with a logged warning; `merge` is still added.
- **`create` on an unborn HEAD names the current branch.** With no `startPoint`, the start point is HEAD; when no commit backs it the refusal is `BRANCH_NOT_FOUND` carrying the current branch's short name, matching git's `fatal: not a valid object name: '<branch>'`. An explicit `startPoint` that does not resolve is reported verbatim instead.
- **An unforced `delete` refuses a branch that is not fully merged.** git's `branch -d` safety valve: the branch's tip must be reachable from its merge reference, or the delete refuses `BRANCH_NOT_FULLY_MERGED` and nothing is written. The reference is the branch's configured upstream when that names a commit, and HEAD otherwise — an upstream **replaces** HEAD rather than widening the test, so a branch merged into its upstream but not into HEAD counts as merged, and one merged into HEAD but behind its upstream does not. Both sides are peeled to commits first, so a tip standing on an annotated tag is measured at the commit the tag names; a tip that names no commit at all refuses on the type instead. A branch that is itself a symbolic ref is deleted unchecked, however far behind its target it stands, and with an unborn HEAD and no upstream nothing counts as merged. `force: true` skips the valve entirely.
- **A symbolic ref is deleted as itself.** `delete` on a name that holds a symbolic ref removes that ref and leaves its target alone — git's `--no-deref` on this delete. A forced `create` goes the other way and moves the symref's **target**, keeping the symref in place; the reflog message it writes is `branch: Reset to <start point>` when the name resolves, and `branch: Created from <start point>` when it is a *dangling* symref, which reads as a creation.
- **`delete` and `rename` carry the `[branch "<name>"]` section.** After the ref moved, `delete` removes every block of the section and `rename` renames every block. A branch without one is no fault, and the config is locked all the same. When the config cannot be written (a held lock, say), `delete` returns and logs a warning, and `rename` throws, the branch already renamed.
- **`rename` decides "already exists" up front and then writes the destination unguarded.** An unforced rename onto a destination that *resolves for reading* refuses `BRANCH_EXISTS` before anything moves; past that check the write takes no second look, because git's ref rename **deletes** the destination rather than locking it. A destination that exists on disk but cannot be read — a loose ref file holding bytes that are not a ref — is therefore renamed over and replaced, where it used to refuse `INVALID_REF` (`<ref> is broken`). `create` is the asymmetric one: it still refuses over such a ref, forced or not, which is git's own `cannot lock ref … reference broken`. Files backend only — a malformed loose ref file has no reftable equivalent.
- **`rename` of the checked-out branch writes git's two `logs/HEAD` entries** — `<tip> 0{40}` from the source delete while `HEAD` is still coupled to the old name, then `0{40} <tip>` from the HEAD re-point, once the old name is already gone. Both carry `Branch: renamed refs/heads/<from> to refs/heads/<to>`, with full ref paths and a capital `B` — unlike every sibling `branch: …` message, measured against the git binary, not a typo. A forced rename onto a live branch writes the same two; renaming a branch no worktree has checked out, or onto its own name, writes none.
- **Reflog move, not rewrite.** `rename` moves the source's reflog file byte-for-byte instead of parsing and re-serializing it, so a malformed line survives verbatim under the new name; the rename entry is appended afterward.
- **The renamed branch's own log takes a different shape per backend.** On the **files** backend the moved history gains a single `<tip> <tip>` rename entry. On **reftable** it gains **two** — `<tip> 0{40}` then `0{40} <tip>`, git's delete-then-create pair — and a forced rename **merges** the destination's existing history in at its own update indices instead of replacing it, where the files backend drops the destination's log first. Both shapes are git's own for that backend.
- **Renaming a branch onto its own name succeeds** — the ref and its log stay put, and only the rename entry is appended.
- **On the files backend, `force` onto an existing branch replaces its reflog**, not concatenates it: the destination's prior history is dropped before the source's log moves in. Reftable merges instead, per the bullet above.
- **An orphan reflog file under the destination name** (no live ref, left behind by an earlier delete) survives when the branch being renamed has no reflog of its own — the rename entry is appended onto it, matching git; when the source does have a reflog, moving it overwrites whatever log already sits at the destination.

## Examples

```ts
const { branches } = await repo.branch.list();
await repo.branch.create({ name: 'feature/x', startPoint: 'main' });
await repo.branch.rename({ from: 'feature/x', to: 'feature/y' });
await repo.branch.delete({ name: 'feature/y' });
```

## Throws

- `BRANCH_EXISTS` — `create` with an existing name and no `force`; `rename` whose `to` resolves for reading and no `force`. A `to` that exists but does not resolve is not this case — the rename replaces it.
- `INVALID_REF` — name violates git ref syntax; `create` and the destination of `rename` also refuse a name that is `HEAD` or starts with `-` (`reason: 'branch name must not be HEAD'` / `'branch name must not start with -'`); also `create` against a name whose loose ref file does not parse (`reason: '<ref> is broken'`), forced or not.
- `RESOURCE_LOCKED` — `resource: 'config'`: `create` with an upstream to record, or `rename`, behind a held config lock. The ref is already written.
- `UNSUPPORTED_OPERATION` — on the files backend of a host whose file names cannot hold the byte, `create`, `delete` or `rename` of a name holding a raw byte escape.
- `REVPARSE_AMBIGUOUS` — `create` whose `startPoint` names more than one object through the revision ladder; `expression` is the spelling you passed and `candidates` every object it could mean.
- `BRANCH_NOT_FOUND` — `delete` / `rename` on a name that does not exist, or an unresolvable `startPoint`. On an unborn HEAD with no `startPoint`, `name` carries the current branch's short name — the label git substituted for the omitted start point — never `HEAD`.
- `BRANCH_NOT_FULLY_MERGED` — an unforced `delete` whose tip is not reachable from its merge reference.
- `COMMIT_PARSE_FAILED` — the safety valve, in a repository with no commit-graph, reached a parent that fails to parse (git exits 128 there). With a commit-graph git's depth-first reach logs the parent's line and skips it instead.
- `UNEXPECTED_OBJECT_TYPE` — `create` whose (peeled) `startPoint` is not a commit, or a `delete` whose tip names no commit at all.
- `BRANCH_CHECKED_OUT` — `delete`, or a forced `create`, on a branch some worktree's HEAD names; `path` carries that worktree and `hold` is `'checkout'` (its HEAD names the branch) or `'bisect'` (it is bisecting from the branch, git's `... for bisect`). `delete` checks the bisect hold first, across every worktree, so a bisecting worktree is named ahead of an earlier one that has the branch checked out; `create` always reports `'checkout'`.
- `CONFIG_BAD_NUMERIC_VALUE` — `delete` on a repository with a malformed `core.maxTreeDepth` / `core.deltaBaseCacheLimit` (the repo-settings class, checked right after the gate, before the worktree-holder / not-found checks); `create` reaches the same class through its own read of the start point's object, structurally, with no separate check. `list` and `rename` do **not** refuse on this class — git runs them without touching the object store. Also a `core.configLockTimeout` that is no number, at the config write: `delete`, `rename` and a tracking `create` have already written the ref.

## See also

- Primitives: [`resolveRef`](../primitives/resolve-ref.md), [`updateRef`](../primitives/update-ref.md), [`RefStore.moveReflog`](../primitives/internals.md#refstore--getrefstore)
- Related commands: [`checkout`](checkout.md), [`tag`](tag.md), [`merge`](merge.md)
- Rulings: [R-181](../../RULINGS.md), [R-192](../../RULINGS.md), [R-193](../../RULINGS.md), [R-740](../../RULINGS.md), [R-860](../../RULINGS.md), [R-861](../../RULINGS.md)
- Recipes: [navigate ref history](../recipes.md#navigate-ref-history)