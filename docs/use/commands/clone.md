# `clone`

Clone a remote repository over smart-HTTP, or over SSH (`ssh://[user@]host[:port]/path` and scp-like `[user@]host:path`, Node only — see [Node get-started](../../get-started/node.md#ssh-remotes)). Supports shallow clone (`depth`), partial clone (`filter`), and bare clones. The SSRF guard (DNS resolver, `http://` and private-network policy) applies to HTTP(S) remotes and is configured once on `openRepository`, not per call; SSH remotes delegate connection security entirely to the system `ssh` — see [security](../../understand/security.md).

## Signature

```ts
repo.clone(opts: CloneOptions): Promise<CloneResult>;

interface CloneOptions {
  readonly url: string;
  readonly bare?: boolean;
  readonly initialBranch?: string;
  readonly depth?: number;
  readonly filter?: string;
}

interface CloneResult {
  readonly path: FilePath;
  readonly head: RefName | undefined;
  readonly fetchedRefs: ReadonlyArray<{ name: RefName; id: ObjectId }>;
}
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `url` | `string` | (required) | `https://…`/`http://…`, or (Node only) `ssh://[user@]host[:port]/path` and scp-like `[user@]host:path`. |
| `bare` | `boolean` | `false` | Build a bare repository (no working tree). |
| `initialBranch` | `string` | (server `HEAD`) | Override the branch `HEAD` points at after clone. |
| `depth` | `number` | (full clone) | Shallow clone depth. Persists boundaries to `.git/shallow`. |
| `filter` | `string` | (full clone) | Partial-clone filter: `'blob:none'`, `'blob:limit=<size>'`, or `'tree:<depth>'`. |

> There is **no `objectFormat` option** — real git's `clone` has no
> `--object-format` flag either. The destination's hash algorithm is learned
> from the source, not requested by the caller; see Behaviour below.

> SSRF policy is **not** a clone option. Configure it once on `openRepository({ config: { dnsResolver, allowInsecure, allowPrivateNetworks } })`; the transport wrapper enforces it on every request (see [security](../../understand/security.md)). The default fail-closed resolver rejects every host until `dnsResolver` is supplied.

## Behaviour

`bare: true` writes the clone at `ctx.layout.gitDir` — same as [`init`](init.md), it does not relocate the layout the `Context` was opened with. To reopen the result (with tsgit or real git), open with `gitDir` equal to `cwd` before cloning, so the constructed layout already has no work tree: `openRepository({ cwd: d, gitDir: d, bare: true })` then `repo.clone({ url, bare: true })`.

`clone` creates the `.git` skeleton, opens a session against the resolved transport (smart-HTTP, negotiating protocol v2 — `ls-refs` discovery + the `fetch` command — with a v1 fallback for servers that don't advertise `version 2`; or a single duplex channel over SSH, always v1), fetches the pack, and propagates remote refs (`refs/remotes/origin/*` + tracked branch + tags) — ref resolution, including the tracked branch's `HEAD` symref, works the same on both protocol versions. It does **not** materialise the working tree — follow up with `repo.checkout({ rev: result.head })`.

**Every advertised ref that gets written is verified against the objects the pack actually delivered**, the way git's own clone refuses to write a ref at an object it did not receive. A missing object, or bytes that do not hash to the advertised id, refuses `OBJECT_NOT_FOUND` / `OBJECT_HASH_MISMATCH` — for tags and remote-tracking refs as much as for the tracked branch. Types are checked only where git checks them: `refs/heads/<branch>` and a detached `HEAD` must name a **commit**, so a branch or a detached `HEAD` advertised at a tree or blob refuses `UNEXPECTED_OBJECT_TYPE { expected: 'commit' }`, while a tag or a `refs/remotes/origin/*` entry at any type is written. The symbolic `HEAD` a server advertises is not verified — a symref names a ref, not an object. Refs `clone` skips anyway (the literal `HEAD` entry, a name git's ref syntax refuses, namespaces outside branches, tags and remotes) are never verified either. **Any of these refusals takes back everything the clone made** — a gitDir it created is removed and one it found empty is emptied, so a refused clone leaves nothing behind to clean up ([R-864](../../RULINGS.md)).

**Ref names that are not UTF-8** keep their bytes (see [names that are not UTF-8](../primitives/resolve-ref.md#names-that-are-not-utf-8)). On the files backend the fetched tracking refs and tags with such a name go to `packed-refs` on every host, without a reflog. The branch a remote `HEAD` is on is a loose ref there. On a host whose file names cannot hold the byte (macOS, Windows, the browser), such a loose ref is refused with `UNSUPPORTED_OPERATION`, and the destination is removed.

The destination's object-format (sha1 or sha256) is **adopted from the source**, not requested: discovery happens first, and the config and the rest of the `.git` skeleton are written only once the peer's algorithm is known, matching real git's clone (which has no `--object-format` of its own). A source declaring sha256 produces a sha256 destination — `.git/config` carries `[extensions]`/`objectformat = sha256` — even when the caller's own `Context` defaults to sha1. The one refusal left on this path is a caller-supplied `HashService` that cannot be re-instantiated for another algorithm (no `withAlgorithm`): that throws `UNSUPPORTED_OBJECT_FORMAT` rather than silently cloning at the wrong width.

A `filter` records `origin` as a *promisor remote* in `.git/config`. Objects omitted by the filter are fetched transparently on the first read — every command built on `readObject` works unchanged on a partial clone. Partial clone works over either protocol version: the server needs to advertise `filter` — as a v1 capability, or as a sub-feature of the v2 `fetch` command — or the clone throws `REMOTE_FILTER_UNSUPPORTED`.

## Examples

```ts
// Full clone over HTTPS
const repo = await openRepository({
  cwd: '/tmp/clone',
  config: {
    dnsResolver: async (host) => (await import('node:dns')).promises.resolve(host),
  },
});

const result = await repo.clone({ url: 'https://github.com/owner/repo.git' });
await repo.checkout({ rev: result.head });

// Partial clone — blobs lazy-fetched on read
await repo.clone({ url: 'https://github.com/owner/repo.git', filter: 'blob:none' });

// Shallow clone — last commit only
await repo.clone({ url: 'https://github.com/owner/repo.git', depth: 1 });
```

## Throws

`clone` does **not** validate `[core]` config (`core.maxTreeDepth`, `core.loosecompression` / `core.compression`, …) on either the destination or the ambient repository the caller happens to be standing in — a deliberate divergence from a blanket "every operational command gates" rule, not an oversight. Canonical git's own refusal on an invalid `core.maxTreeDepth` is a **source-side** effect: the process serving a local-path clone reads its own config at startup and dies before it can serve anything. Git never reads the destination's config (an occupied destination fails with "already exists" first, before any config read) and never reads the ambient repository's. tsgit's `clone` is client-only and reaches its source through a transport, so it has no analogue for that source-side read; gating on the destination or ambient config here would refuse a clone git accepts.

A clone that fails takes back what it made: a git directory or a work tree that was missing is removed, a git directory that was empty is emptied. The directories it made above its target stay, as git's do. One that already holds something is refused before anything is requested, and is left as it stands. The git directory is taken before the first request, by a `HEAD` alone: a second `clone` or `init` there is refused while this one waits for its peer. A process that is killed while it waits leaves that `HEAD`, which is no repository: remove the directory to clone again.

- `TARGET_DIRECTORY_NOT_EMPTY` — the target gitDir already holds something, a repository or not, or another clone holds it. `path` names the work tree, or the gitDir itself for a bare target with none.
- `NOT_A_DIRECTORY` — a file stands where the gitDir goes.
- `REMOTE_ADVERTISES_NO_REFS` — server returned an empty ref list (or `url === ''`, which is refused before the target is looked at).
- `OBJECT_NOT_FOUND` / `OBJECT_HASH_MISMATCH` — an advertised ref names an object the pack did not deliver, or one whose bytes do not hash to the advertised id. The destination is removed.
- `UNEXPECTED_OBJECT_TYPE` — the tracked branch or a detached `HEAD` is advertised at a non-commit; `expected` is `'commit'`. The destination is removed.
- `INVALID_COMMIT` / `INVALID_TAG` — an advertised ref names a commit or tag git's parser refuses. The destination is removed.
- `UNSUPPORTED_OPERATION` — on the files backend of a host whose file names cannot hold the byte, the branch to check out has a name holding a raw byte escape. The destination is removed.
- `INVALID_URL` — malformed remote URL; HTTP: failed SSRF / DNS validation; SSH/scp: a control character, or the host/path begins with `-` (argv-injection guard).
- `ADAPTER_UNAVAILABLE` — an `ssh://`/scp-like remote given to a runtime with no `SshTransport` wired (Browser, Memory).
- `UNSUPPORTED_OBJECT_FORMAT` — the peer advertised a hash algorithm the local `HashService` cannot adopt (no `withAlgorithm`), or a format outside `sha1`/`sha256`.
- `REMOTE_FILTER_UNSUPPORTED` — server's capabilities lack `filter` for a partial clone.
- `NETWORK_ERROR` — transport failure (HTTP reason: `'connection-reset' | 'dns' | 'tls' | 'http-status' | 'aborted' | 'timeout'`; SSH: the `ssh` child's exit code).

## See also

- Design: `docs/design/incremental-fetch-negotiation.md`
- Primitives: [`fetchPack`](../primitives/internals.md#fetchpack), [`recordRefUpdate`](../primitives/internals.md#recordrefupdate), [`updateShallow`](../primitives/internals.md#updateshallow), [`updateConfigEntries`](../primitives/internals.md#setconfigentry--setcoreconfigentry--updateconfigentries--updatecoreconfig)
- Related commands: [`fetch`](fetch.md), [`fetchMissing`](fetch-missing.md), [`checkout`](checkout.md)
- Recipes: [clone + checkout](../recipes.md#clone-and-checkout), [partial clone with lazy-fetch](../recipes.md#partial-clone)
- Rulings: [R-005](../../RULINGS.md) (superseded by 450), [R-006](../../RULINGS.md), [R-007](../../RULINGS.md), [R-008](../../RULINGS.md), [R-078](../../RULINGS.md), [R-081](../../RULINGS.md), [R-434](../../RULINGS.md), [R-437](../../RULINGS.md), [R-438](../../RULINGS.md), [R-440](../../RULINGS.md), [R-450](../../RULINGS.md), [R-451](../../RULINGS.md), [R-452](../../RULINGS.md)
