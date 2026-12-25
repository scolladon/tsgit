# `commit`

Create a commit from the current index. Honours `.git/MERGE_HEAD` automatically — when present, the resulting commit has HEAD plus every `MERGE_HEAD` line as parents (reduced by git's `reduce_heads` unless `MERGE_MODE` reads `no-ff`) and the merge-state files are cleared.

## Signature

```ts
repo.commit(opts: CommitOptions): Promise<CommitResult>;

interface CommitOptions {
  readonly message: string;
  readonly author?: AuthorIdentity;
  readonly committer?: AuthorIdentity;
  readonly noVerify?: boolean;
  readonly breakStaleLockMs?: number;
  readonly sign?: boolean;
  readonly signKey?: string;
}

interface AuthorIdentity {
  readonly name: string;
  readonly email: string;
  readonly timestamp: number;     // epoch seconds
  readonly timezoneOffset: string; // e.g. '+0000', '-0530'
}
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `message` | `string` | (required) | Commit message. Normalized with git's `stripspace` (see Behaviour) and round-tripped through `.git/COMMIT_EDITMSG` so `commit-msg` hooks can rewrite it. A [raw byte escape](log.md#commit-text) in it is written as its byte: hooks read the byte in `COMMIT_EDITMSG`, and `MERGE_MSG` of a stopped merge holds it too. The commit holds it [repaired](../primitives/create-commit.md#behaviour) (`é` for `e9`), and a signed commit is signed over the repaired text. A lone surrogate outside `U+DC80` to `U+DCFF` spells no byte and is written as `U+FFFD`. |
| `author` | `AuthorIdentity` | from config; the picked commit's author while `CHERRY_PICK_HEAD` exists | Author identity. `timestamp` and `timezoneOffset` are **required** — tsgit never calls `new Date()` on your behalf. |
| `committer` | `AuthorIdentity` | `author` | Committer identity. |
| `noVerify` | `boolean` | `false` | Skip `pre-commit` and `commit-msg` hooks (git's `--no-verify`). |
| `breakStaleLockMs` | `number` | (none) | Break a stale `.git/index.lock` older than this many ms. |
| `sign` | `boolean` | `commit.gpgsign` | GPG-sign the commit (git's `-S`). The armored signature is inserted as the `gpgsig` header, so the commit oid changes. Requires a signing program (`gpg`, or `ssh-keygen` when `gpg.format=ssh`) via the command runner — off-node this throws `SIGNING_FAILED`. A carriage return in the signer's armor is dropped only when a line feed follows it, as git 2.56's `strip_cr_before_lf` does: a lone CR is stored, and `\r\r\n` keeps one CR. The only byte the stored signature refuses is NUL (`INVALID_COMMIT`, reason `gpgSignature contains header-boundary chars`). |
| `signKey` | `string` | `user.signingkey` | Signing-key selector. Falls back to `user.signingkey`, then the committer identity. |

## Behaviour

- **Hooks (Node only):** in git's order — `pre-commit` runs before the index is read (so a re-staging hook is honoured); then the message round-trips through `.git/COMMIT_EDITMSG` via `prepare-commit-msg` (args `<editmsg-path> <source>`, where `source` is `message` for a non-empty `message`, else `squash` when `SQUASH_MSG` exists, else `merge` when resolving a merge / cherry-pick / revert, as git's `-m`, `SQUASH_MSG` and `MERGE_MSG` drafts do) and `commit-msg`; either may rewrite it. `post-commit` runs after the commit lands (informational — its exit code is ignored). A non-zero exit from a blocking hook throws `HOOK_FAILED`. `noVerify` skips `pre-commit` + `commit-msg` only — `prepare-commit-msg` still runs, as in git.
- **Merge follow-up:** if `.git/MERGE_HEAD` exists, the commit's parents are HEAD followed by each `MERGE_HEAD` line (reduced by `reduce_heads` unless `MERGE_MODE` reads `no-ff`), and the merge-state files (`MERGE_HEAD`, `MERGE_MSG`, `ORIG_HEAD`) are cleared atomically. With no marker standing, an empty `message` takes an existing `MERGE_MSG` as the draft, as git does (a leftover from a no-commit pick, say), instead of throwing `EMPTY_COMMIT_MESSAGE`.
- **Cherry-pick / rebase follow-up:** while `.git/CHERRY_PICK_HEAD` exists, the commit keeps the picked commit's author unless `author` is passed, as git does; the committer is still the caller's or configured identity.
- **Reflog message:** `commit (initial): <subject>` for a branch's first commit, `commit (merge): <subject>` while `MERGE_HEAD` exists, `commit (rebase): <subject>` when the commit concludes a rebase stop (`.git/rebase-merge/` exists and `REBASE_HEAD` equals `CHERRY_PICK_HEAD`), `commit (cherry-pick): <subject>` for any other `CHERRY_PICK_HEAD`, `commit: <subject>` otherwise. `<subject>` is the message's first line.
- **Message normalization:** the message is run through git's `stripspace` (the `whitespace` cleanup mode `git commit -m` uses) — per-line trailing whitespace is stripped, runs of blank lines collapse to one, leading/trailing blank lines are dropped, and a single trailing newline is guaranteed. This makes commit-object SHAs byte-identical to canonical git. Leading whitespace on a content line is preserved (git keeps it), and only ASCII whitespace is treated as blank. The low-level `repo.primitives.createCommit` is the verbatim escape hatch — it does **not** normalize.
- **Index write and `TREE`:** the index is rewritten with a git-identical `TREE` (cache-tree) extension; valid subtrees carried from the previous index are reused, so the tree write costs O(change) rather than O(index). Entry stats are refreshed as git's commit does, and the index is rewritten when a stat moved or `TREE` was not fully valid. The write happens before the `pre-commit` hook and before the `NOTHING_TO_COMMIT` / empty-message refusals, so a refused commit still leaves the updated `TREE` on disk.
- **Intent-to-add entries** (`add -N`) are excluded from the committed tree.
- **Raw path bytes:** tree entry names are built from the index entries' raw path bytes, so a non-UTF-8 name round-trips byte-exact into the tree (and the commit oid matches git's).
- **Reproducible hashes:** because `timestamp` is caller-provided, repeated calls with identical inputs produce identical commit oids.

## Examples

```ts
await repo.commit({
  message: 'first',
  author: {
    name: 'Alice', email: 'alice@example.com',
    timestamp: Math.floor(Date.now() / 1000),
    timezoneOffset: '+0000',
  },
});

// Skip hooks for a fast commit
await repo.commit({ message: 'wip', noVerify: true });

// Allow staging during a conflicted merge, then resolve
await repo.add(['src/conflicted.ts'], /* during conflict */);
await repo.commit({ message: 'resolve conflict' });
```

## Throws

- `NOTHING_TO_COMMIT` — index matches HEAD's tree (no changes to commit).
- `RESOURCE_LOCKED` — `.git/index.lock` is held by another writer (`resource: 'index'`).
- `UNEXPECTED_OBJECT_TYPE` — the object a carried `TREE` root names is not a tree.
- `HOOK_FAILED` — `pre-commit` or `commit-msg` returned non-zero exit (when hooks are enabled).
- `WORK_TREE_REQUIRED` — the repository has no work tree (bare, or opened without one).
- `AUTHOR_UNCONFIGURED` — no `user.name` / `user.email` in config and no caller-supplied identity.
- `CONFIG_MISSING_VALUE` — a `[user]` `name` or `email` line is present but valueless (git NULL); carries `{ key, source, line }`. Distinct from the absent case (`AUTHOR_UNCONFIGURED`). The first valueless `user.*` entry by config-file line order is reported.
- `CONFIG_BAD_BOOLEAN_VALUE` — `commit.gpgSign` or `remote.<n>.promisor` holds a value git's boolean grammar refuses. `commit.gpgSign` is checked first, before hooks run and before the tree is written; the promisor guard runs right after.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_UNKNOWN_VALUE` / `CONFIG_INVALID_ENUM_VALUE` — the `status` class, git's `git_status_config`: a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`); a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`); a `diff.algorithm` that is valueless (`CONFIG_MISSING_VALUE`) or names no algorithm (`CONFIG_UNKNOWN_VALUE`); a `diff.ignoreSubmodules` that is valueless (`CONFIG_MISSING_VALUE`) or not one of `none`, `untracked`, `dirty`, `all` (`CONFIG_INVALID_ENUM_VALUE`); every `status.renames` (`CONFIG_BAD_BOOLEAN_VALUE`) and `status.renameLimit` (`CONFIG_BAD_NUMERIC_VALUE`) entry; and `diff.renames` / `diff.renameLimit` only while no earlier entry has set their slot. Raced by config line against the eager `core.*` keys, the lower line refused.
- `SIGNING_FAILED` — `sign` requested but the signing program failed or is unavailable (e.g. off-node, no `gpg`, bad key, or `gpg.format=x509` which is unsupported).
- `REF_UPDATE_CONFLICT` — a concurrent writer moved the tip between the read and the write. An attached HEAD is written through the literal `HEAD`, as git commits through HEAD, so `name` is `'HEAD'` rather than the branch it resolves to; the branch still advances. A detached HEAD is written directly.

## See also

- Primitives: [`createCommit`](../primitives/create-commit.md), [`writeTree`](../primitives/write-tree.md), [`recordRefUpdate`](../primitives/internals.md#recordrefupdate), [`runHook`](../primitives/run-hook.md)
- Related commands: [`add`](add.md), [`merge`](merge.md), [`reset`](reset.md)
- Rulings: [R-065](../../RULINGS.md), [R-066](../../RULINGS.md), [R-067](../../RULINGS.md), [R-068](../../RULINGS.md), [R-442](../../RULINGS.md), [R-445](../../RULINGS.md), [R-446](../../RULINGS.md), [R-447](../../RULINGS.md), [R-1346](../../RULINGS.md)
