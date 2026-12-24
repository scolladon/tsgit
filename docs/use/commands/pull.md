# `pull`

Integrate a remote branch into the current branch: `fetch` the remote, then
`merge` the fetched tip into `HEAD` — or, with `rebase`, rebase the current branch
onto it. Returns the underlying `fetch` result with the `merge` or `rebase` one —
**conflicts do not throw**; `pull` inherits `merge`'s and `rebase`'s state
machines, so `merge.abort` / `merge.continue` and `rebase.continue` /
`rebase.skip` / `rebase.abort` resolve a pull-initiated conflict unchanged.

## Signature

```ts
repo.pull(opts?: PullOptions): Promise<PullResult>;

interface PullOptions {
  readonly remote?: string;        // default: branch.<current>.remote ?? sole configured remote ?? 'origin'
  readonly ref?: string;           // refspec to fetch and merge (git pull <remote> <ref>); default: FETCH_HEAD's merge heads
  readonly fastForward?: 'only' | 'never' | 'allow'; // default 'allow'; forwarded to merge
  readonly rebase?: boolean | 'merges'; // git's --rebase / --rebase=merges / --no-rebase
  readonly autostash?: boolean;    // git's --autostash / --no-autostash
  readonly prune?: boolean;        // forwarded to fetch
  readonly depth?: number;         // forwarded to fetch
  readonly message?: string;       // override the merge-commit message / MERGE_MSG
  readonly log?: boolean | number; // git's --log[=<n>] / --no-log, forwarded to merge
  readonly squash?: boolean;      // git's --squash, forwarded to merge
  readonly commit?: boolean;      // git's --commit / --no-commit, forwarded to merge
  readonly strategy?: string | ReadonlyArray<string>; // git's -s <strategy>, once or several times, forwarded to merge; unset, pull.twohead / pull.octopus
  readonly author?: AuthorIdentity;
  readonly committer?: AuthorIdentity;
}

type PullResult =
  | { readonly fetch: FetchResult; readonly integration: 'merge'; readonly merge: MergeResult }
  | { readonly fetch: FetchResult; readonly integration: 'rebase'; readonly rebase: RebaseResult };
```

## Upstream resolution

`pull` reads the same tracking config `clone` writes:

- **remote** — `opts.remote` ?? `branch.<current>.remote` ?? the sole configured remote (only when exactly one `remote.*` block exists) ?? `'origin'`.
- **what is merged** — the fetch runs first, as git's `pull` runs it: `opts.ref`
  is fetched as a command-line refspec (`git pull <remote> <ref>`), else the
  remote's configured refspecs run. Pull then merges what [`fetch`](fetch.md)
  marked for merging in `FETCH_HEAD` — `opts.ref`'s ref, else
  `branch.<current>.merge` when `branch.<current>.remote` names the remote
  (a merge without a remote is ignored, as git ignores it) — wherever the
  refspecs store it locally. When nothing is marked, pull refuses after the
  fetch with git's `die_no_merge_candidates` diagnosis: `PULL_NO_MERGE_CANDIDATES`
  or `NO_UPSTREAM_CONFIGURED`. Several refs marked (an octopus pull) are refused
  with `INVALID_OPTION`.

After a normal `clone`, `branch.<default>.remote/merge` are set, so a no-argument
`repo.pull()` works on the cloned branch. A locally-created branch with no
upstream needs an explicit `repo.pull({ ref })`.

## Behaviour

| Outcome | `merge.kind` | Effect |
|---|---|---|
| Already current | `up-to-date` | No commit; reflog unchanged. |
| Behind upstream | `fast-forward` | Branch advances; reflog `pull: Fast-forward`. |
| Diverged, clean | `merge` | Two-parent commit titled from the `FETCH_HEAD` line as git's `fmt_merge_msg` titles it — `Merge branch '<branch>' of <url>` (`tag`, `remote-tracking branch`, `commit '<ref>'`, or the url alone for a remote `HEAD`), the url shortened as `FETCH_HEAD` records it, then ` into <current>` unless the current branch is `main` or `master`; reflog `pull: Merge made by the 'ort' strategy.`. |
| Diverged, clashing | `conflict` | `MERGE_HEAD`/`MERGE_MSG`/`ORIG_HEAD` + conflicted index written. |

The fetch runs with git's `--update-head-ok`, so a `ref` such as `main:main` may move the checked-out branch itself. When it does, the index and working tree — still at the old commit — are fast-forwarded to the new one (a two-way checkout that keeps local changes and refuses those it would overwrite), after `ctx.logger.warn` reports `fetch updated the current branch head.` as git does; the merge then finds the branch up to date.

A merging pull reads `branch.<branch>.mergeoptions` through `merge`, as git's `git merge` child
does: only the options the pull itself settles (`fastForward`, `squash`, `commit`, `strategy`,
`message`, `log`, `autostash`, `allowUnrelatedHistories: true`) are passed over them. See
[merge](merge.md#branchbranchmergeoptions). A merging pull takes the same virtual merge base as
`merge` when the two heads have several merge bases (see [merge bases](merge.md#merge-bases)).

## Choosing how to reconcile

As git's `pull`: with no `rebase` given, pull reads `branch.<current>.rebase`
(not when detached), then `pull.rebase` — `true`, `false`, `merges`/`m`, or
`interactive`/`i` (run with the todo git would offer, unedited, as tsgit has no
editor); any other value refuses with `CONFIG_INVALID_ENUM_VALUE` before the fetch.
With no `fastForward` given, `pull.ff` is read; a configured `only` reads as
`'allow'` once `rebase` is given.

With no `autostash` given, `pull.autostash` is read; a rebasing pull then falls
back to `rebase.autostash`, a merging one leaves it to the merge's
`merge.autostash`. A dirty tree is stashed before the integrate step and
re-applied after it; a rebasing pull without autostash refuses a dirty tree
with `WORKING_TREE_DIRTY` before the fetch. Both keys are read on every pull, so
an invalid value refuses with `CONFIG_BAD_BOOLEAN_VALUE`.

When nothing — option or config, `merge.ff` aside — says how to reconcile and the
fetched head diverged from `HEAD`, pull refuses **after the fetch** with
`PULL_DIVERGENT_BRANCHES` (git's `Need to specify how to reconcile divergent
branches.`). A fast-forward or an already-contained head still integrates. Pass
`rebase: false` for git's `--no-rebase` merge.

## Pulling into an unborn branch

When `HEAD` names a branch with no commit yet (a fresh `init` + `remote add`), git's
`pull_into_void` runs instead of a merge or rebase: the one fetched head is checked
out over the index as a two-way merge from the empty tree, then `HEAD`'s branch is
created at it with the reflog `initial pull`. The result is
`{ integration: 'merge', merge: { kind: 'fast-forward', id, branch } }`.

- files already staged are kept; a staged or untracked file the head carries
  differently refuses with `WORKING_TREE_DIRTY` and the branch stays unborn;
- an **ignored** file or directory standing where the head writes refuses too, as it
  does in git (`overwrite_ignore = 0`), where `checkout` would overwrite it;
- several fetched heads refuse with `PULL_EMPTY_HEAD_MULTIPLE_BRANCHES` (git's
  `Cannot merge multiple branches into empty head.`) after the fetch;
- a rebasing pull with anything in the index refuses with `PULL_REBASE_UNBORN_INDEX`
  (git's `Updating an unborn branch with changes added to the index.`) **before**
  the fetch; with an empty index it pulls into the branch as above.

## Rebasing

With `rebase: true` (or `'merges'`, which rebases with
[`rebaseMerges`](rebase.md#recreating-merges---rebase-merges)), git's `pull --rebase`:

- a dirty tree refuses with `WORKING_TREE_DIRTY` **before** the fetch;
- several fetched heads refuse with `PULL_REBASE_MULTIPLE_BRANCHES`;
- `fastForward: 'only'` wins: a divergence refuses with `NON_FAST_FORWARD`, otherwise
  the pull fast-forwards through the merge;
- a head `HEAD` can fast-forward to fast-forwards through the merge
  (`integration: 'merge'`, reflog `pull: Fast-forward`), as git does without
  invoking rebase;
- otherwise the branch is rebased onto the fetched head (`integration: 'rebase'`),
  replaying from git's fork point — the commit the remote-tracking ref's reflog says
  the branch was built on — so commits an upstream rewrite dropped are not
  resurrected. Reflogs read `pull (start): checkout <head>`, `pull (pick): …`,
  `pull (finish): …`; `ORIG_HEAD` is the pre-pull tip.

The reflog action is git's argv for the pull: `pull`, then the remote when
`remote` or `ref` is given, then `ref` (`pull origin main: Fast-forward`). The
fetch, merge and rebase steps all log under it, the remote-tracking refs the fetch
moves included (`pull: fast-forward`), as they inherit git's `GIT_REFLOG_ACTION`.
Option flags are not part of the reconstructed action. It travels through the
internal reflog-action channel, not a public option.

`pull` does **not** materialise the working tree on the fast-forward / clean
paths — it delegates integration to `merge`, inheriting its contract exactly.

## Examples

```ts
// Fetch + integrate the configured upstream.
const result = await repo.pull();
if (result.merge.kind === 'conflict') {
  // resolve the working-tree files, then:
  await repo.add(result.merge.conflicts.map((c) => c.path));
  await repo.merge.continue({ message: 'resolve pull' });
  // …or give up:
  // await repo.merge.abort();
}

// Pull a specific remote ref from a specific remote.
await repo.pull({ remote: 'upstream', ref: 'main' });
```

## Throws

- `NO_UPSTREAM_CONFIGURED` — after the fetch, nothing to merge and no `ref`, on a
  detached HEAD or a branch with no `branch.<current>.merge` + `branch.<current>.remote`.
- `PULL_NO_MERGE_CANDIDATES` — after the fetch, nothing to merge: `ref` matched
  nothing (`reason: 'refspec-unmatched'`), an explicit `remote` other than the
  branch's upstream remote and no `ref` (`'not-default-remote'`), or the configured
  `branch.<current>.merge` was not fetched (`'merge-ref-not-fetched'`, with `ref`).
- `CONFIG_MISSING_VALUE` — `branch.<current>.remote` or `branch.<current>.merge` is
  present but valueless (git NULL); carries `{ key, source, line }`. Distinct from
  the absent case (`NO_UPSTREAM_CONFIGURED`).
- `REMOTE_NOT_CONFIGURED` — the resolved remote has no configured URL.
- `REMOTE_REF_NOT_FOUND` — the remote does not advertise the requested `ref` (from the fetch).
- `FETCH_REJECTED` — the fetch rejected a ref update (a non-fast-forward or a moved tag under a refspec without `+`); raised after the fetch's other updates and `FETCH_HEAD`, before merging, carrying each rejected update.
- `INVALID_OPTION` — the fetch marked several refs for merging (an octopus pull).
- `WORK_TREE_REQUIRED` / `OPERATION_IN_PROGRESS` — refused before the fetch. `WORK_TREE_REQUIRED` fires when the repository has no work tree (bare, or opened without one). `OPERATION_IN_PROGRESS` fires before the fetch only for a merge in progress; every other marker is left to the merge or the rebase the pull runs after the fetch, so a cherry-pick stop refuses a merging pull after `FETCH_HEAD` is written, a rebase or an `am` in progress refuses a rebasing pull, and the revert marker alone refuses neither.
- `WORKING_TREE_DIRTY` — also thrown, with the unmerged paths in `localChanges` and `untracked: []`, when the index holds unmerged entries, whichever integration follows. A directory holding only ignored files never blocks the merge or rebase a pull runs (see [`merge`](merge.md#file-vs-directory)).
- `NON_FAST_FORWARD` — `fastForward: 'only'` and a true merge is required.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_UNKNOWN_VALUE` / `CONFIG_INVALID_ENUM_VALUE` — the diff config git's porcelain loads, the `ui` class: a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`); a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`); a `diff.renameLimit` that is not an integer (`CONFIG_BAD_NUMERIC_VALUE`, `value: ''` when valueless); a `diff.renames` outside git's rename grammar (`CONFIG_BAD_BOOLEAN_VALUE`; `copy` / `copies` are accepted); a `diff.algorithm` that is valueless (`CONFIG_MISSING_VALUE`) or names no algorithm (`CONFIG_UNKNOWN_VALUE`); or a `diff.ignoreSubmodules` that is valueless (`CONFIG_MISSING_VALUE`) or not one of `none`, `untracked`, `dirty`, `all` (`CONFIG_INVALID_ENUM_VALUE`). Checked at entry, before the fetch, after the eager `core.*` keys (git's `pull` config pass runs first), whichever integration follows.

## See also

- Composed from: [`fetch`](fetch.md) + [`merge`](merge.md).
- Conflict resolution: [`merge.continue` / `merge.abort`](merge.md#state-machine--mergecontinue-and-mergeabort).
- Rulings: [R-196](../../RULINGS.md), [R-197](../../RULINGS.md), [R-198](../../RULINGS.md), [R-199](../../RULINGS.md), [R-456](../../RULINGS.md), [R-457](../../RULINGS.md)
