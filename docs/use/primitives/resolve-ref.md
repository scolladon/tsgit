# `resolveRef`

Resolve a ref name (or symbolic ref) to an `ObjectId`. Follows symbolic refs through `HEAD`.

## Signature

```ts
repo.primitives.resolveRef(name: RefName, options?: { peel?: boolean }): Promise<ObjectId>;
```

| Option | Default | Meaning |
|---|---|---|
| `peel` | `false` | If `true` and the target is an annotated tag, peel through the tag to its commit (or tree). |

## Example

```ts
const head = await repo.primitives.resolveRef('HEAD');
const tagCommit = await repo.primitives.resolveRef('refs/tags/v1.0.0', { peel: true });
```

## Other worktrees' refs

A name under `main-worktree/` or `worktrees/<id>/` whose rest is a per-worktree ref
(`HEAD`, `refs/bisect/*`, `refs/worktree/*`, `refs/rewritten/*`) resolves in the store that
prefix selects, from any working directory, as git's `parse_worktree_ref` does:
`main-worktree/HEAD` is the main worktree's `HEAD`, `worktrees/wt/refs/bisect/bad` the
linked worktree `wt`'s. A name under those prefixes whose rest is not per-worktree
(`main-worktree/refs/heads/main`), or that names a worktree that does not exist, does not resolve.
See [`updateRef`](update-ref.md) for writes through these names.

## Names that are not UTF-8

A ref name is bytes. A `RefName` tsgit returns holds a [raw byte escape](../commands/log.md#commit-text) for each byte that is not UTF-8. This holds in every command and on both backends.

```
bytes in the repository    refs/heads/caf\xe9
RefName                    'refs/heads/caf\uDCE9'
```

- **Pass it back.** An escape in a name you give means its byte. Two names one byte apart stay two names.
- **One string per name.** A name that is not the spelling of its bytes throws `INVALID_REF`: two escapes that spell one valid character, or a lone surrogate that stands for no byte.

On the files backend a ref name is a file path, so the host decides:

| Host | File name can hold the byte |
|---|---|
| Node on Linux and other POSIX hosts, except macOS | yes |
| The memory adapter | yes |
| A custom adapter with `holdsRawBytes: true` | yes |
| Node on macOS and Windows, [Deno](../../get-started/deno.md#names-that-are-not-utf-8) on every host, the browser | no |
| A custom adapter without `holdsRawBytes` | no |

- **Where it can,** such a ref is stored, listed and logged as any other.
- **Where it cannot, reads** find the ref in `packed-refs` only. It has no reflog.
- **Where it cannot, writes** throw `UNSUPPORTED_OPERATION`: creating, updating or deleting such a ref, or writing its log. No ref of the same run is written. A command that writes objects or the work tree first, such as a commit on such a branch, stops at the ref write.
- **A custom adapter without `holdsRawBytes`** may run on a disk that holds such files. tsgit does not read those refs. `gc` can delete the commits that only such a ref reaches.

A reftable repository stores these names on every host. One case still needs a file path: the `<id>` of a `worktrees/<id>/` name is a directory. Where a file name cannot hold its byte, the name reads as absent and a write throws `UNSUPPORTED_OPERATION`.

## Unreadable refs

A loose ref the file system refuses as too long (`PATH_TOO_LONG`) reads as an
unreadable ref, with a cycle or a malformed file: git's `lstat` failing with an
errno other than `ENOENT`. Every resolution made for reading treats it as git's
NULL, so [`status`](../commands/status.md) reports such a HEAD as unknown and
initial. `resolveRef` itself still throws the fault.

## Loose ref bodies

A loose ref body is read under git's grammar. A symbolic ref is `ref:` followed
by any run of space, tab, CR or LF, then the referent; trailing whitespace is
stripped. A direct ref is a full-width object name (40 or 64 hex digits per the
repository's hash algorithm), upper or lower case, followed by the end of the
body or whitespace; bytes after that whitespace are accepted and ignored by
resolution ([`fsck`](../commands/fsck.md) reports them as `trailingRefContent`).
Anything else is unparseable.

Resolution through a directory the permissions refuse to search still throws
`PERMISSION_DENIED`; only the listing verbs skip such a directory.

## Throws

- `REF_NOT_FOUND` — name does not resolve.
- `INVALID_REF` — syntactically invalid.
- `PATH_TOO_LONG` — the loose ref's path exceeds what the file system allows.
- `PERMISSION_DENIED` — a directory on the loose ref's path cannot be searched.

## See also

- Tier-1: [`revParse`](../commands/rev-parse.md), [`branch`](../commands/branch.md)
- Related primitives: [`updateRef`](update-ref.md)
