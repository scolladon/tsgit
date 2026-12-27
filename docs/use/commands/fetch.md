# `fetch`

Fetch refs and objects from a remote. Supports shallow fetch (`depth`), prune (`prune`), and re-applies the stored partial-clone filter so a partial repo stays partial.

## Signature

```ts
repo.fetch(opts?: FetchOptions): Promise<FetchResult>;

interface FetchOptions {
  readonly remote?: string;                    // default: branch.<current>.remote ?? sole configured remote ?? 'origin'
  readonly refspecs?: ReadonlyArray<string>;   // default: remote.<remote>.fetch
  readonly refmap?: ReadonlyArray<string>;     // git --refmap; needs refspecs
  readonly prune?: boolean;                    // default false
  readonly depth?: number;                     // shallow fetch boundary
}

interface FetchResult {
  readonly updatedRefs: ReadonlyArray<FetchUpdate>;
  readonly prunedRefs: ReadonlyArray<RefName>;
  readonly shallow: ReadonlyArray<ObjectId>;
  readonly unshallow: ReadonlyArray<ObjectId>;
}

type FetchUpdate =
  | { readonly name: RefName; readonly source: RefName; readonly oldId: ObjectId | undefined;
      readonly newId: ObjectId; readonly status: 'ok' }
  | { readonly name: RefName; readonly source: RefName; readonly oldId: ObjectId;
      readonly newId: ObjectId; readonly status: 'rejected'; readonly rejection: FetchRejection };

type FetchRejection = 'non-fast-forward' | 'would-clobber-existing-tag';
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `remote` | `string` | resolved chain | Remote name. Resolved as `branch.<current>.remote` → the sole configured remote (only when exactly one `remote.*` block exists) → `'origin'`; an explicit value always wins. Detached HEAD skips the `branch.<current>.remote` rung. |
| `refspecs` | `ReadonlyArray<string>` | `remote.<remote>.fetch` | git's command-line `<refspec>…`: fetched instead of the configured refspecs. A short source is matched against the advertisement the way git's `find_ref_by_name_abbrev` does (`main` → `refs/heads/main`, a tag before a branch); a short destination lands under `refs/heads/`. Every ref they name is listed for merging in `FETCH_HEAD`, and still updates the tracking ref the configured refspecs map it onto. |
| `refmap` | `ReadonlyArray<string>` | (configured) | git's `--refmap=<refspec>`, one entry per flag: the refspecs that map the `refspecs` refs onto tracking refs, in place of `remote.<remote>.fetch`. `['']` (git's `--refmap=`) updates no tracking ref. Refused with `INVALID_OPTION` without `refspecs`. |
| `prune` | `boolean` | `false` | Delete `refs/remotes/<remote>/*` entries the server no longer advertises. Local branches and tags are never touched. |
| `depth` | `number` | (full) | Shallow fetch depth. Writes `.git/shallow`. |

## Behaviour

- **Remote selection:** in precedence order, `remote` resolves to the explicit option, `branch.<current>.remote`, the sole configured remote (only when exactly one `remote.*` block exists), then `'origin'`. A detached HEAD skips the `branch.<current>.remote` rung.
- **Partial clone aware:** if `.git/config` records `partialclonefilter`, the fetch re-applies that filter; the repo stays partial. If the server no longer advertises `filter` support, re-applying throws `REMOTE_FILTER_UNSUPPORTED`.
- **Prune scope.** Stale candidates are drawn from the merged loose-and-packed ref listing, so a **packed-only** tracking ref is pruned like any other — `packed-refs` is rewritten once for the whole run, in one ref transaction. A **symbolic** `refs/remotes/<remote>/HEAD` is never a candidate: git's prune scan skips symrefs outright rather than testing the branch name they happen to carry, so the symref and its target both survive a prune that removes every other stale ref. Local `refs/heads/*` and `refs/tags/*` are never in scope. Each pruned ref's coupled `logs/HEAD` entry carries `fetch: prune`.
- **Protocol negotiation:** `fetch` opts into smart-HTTP protocol v2 (`ls-refs` + `fetch` commands) and falls back to v1 when the server doesn't advertise `version 2`; SSH remotes always use v1. Both legs, including partial-clone `filter`, are supported.
- **Incremental fetch:** a remote that has advanced since the last fetch returns the new objects, on either protocol version.
- **No-op short-circuit:** when every wanted object already exists locally, `fetch` skips the pack round-trip entirely — no `fetch`/upload-pack exchange, no packfile written. The everything-local check rechecks the pack directory on a miss (`hasObject`'s `{ mode: 'recheck' }`), as git's own `check_exist_and_connected` does, so an object a concurrent lazy fetch or `git repack` already landed is not wrongly asked for again.
- **`FETCH_HEAD`:** truncated before the remote's refs are listed, then written as git's `store_updated_refs` writes it — `<oid>\t<marker>\t<kind> '<name>' of <url>` per fetched ref, the refs for merging first (empty marker), the rest `not-for-merge`, the url anonymized and stripped of trailing slashes and `.git`. The refs for merging are every command-line refspec's; without them, the current branch's `branch.<b>.merge` when `branch.<b>.remote` is the fetched remote (fetched even when no refspec maps it), else the first configured refspec when it is exact; with no configured refspec at all, the remote's `HEAD`. A ref for merging whose object is not a commit is listed `not-for-merge`, as git lists it. [`pull`](pull.md) merges what this file marks for merging.
- **Tags follow the fetched history** (git's `find_non_local_tags`), when a refspec in force stores into a ref: a tag the repository lacks is fetched, in name order, only when its object — or the commit an annotated tag peels to — is about to be fetched or already present; `include-tag` is requested (on v1 and v2) only then. Once the pack is in, a tag whose object arrived with it is backfilled and listed after the other refs (git's `backfill_tags`); one whose own object is still absent would need git's second fetch, which tsgit does not make. A tag pointing outside the fetched history is never fetched.
- **Rejected updates** (git's `update_local_ref`): a ref mapped by a refspec without `+` is not moved when the fetched commit does not descend from it (`rejection: 'non-fast-forward'`), and an existing `refs/tags/*` ref is never moved without `+` (`'would-clobber-existing-tag'`). The rejected ref keeps `oldId` and gets no reflog entry; every other ref still updates and `FETCH_HEAD` still lists the fetched object, then `fetch` resolves — git exits 1 here, and [`pull`](pull.md) refuses with `FETCH_REJECTED`. A ref whose old or new object is not a commit is stored without the check, as git stores it. With `fetch.showForcedUpdates` set false, the ancestry check is skipped and every commit update is stored as a fast-forward, with git's warning that the check is disabled on `ctx.logger.warn` once per ref-storing round (twice when tags are backfilled) unless `advice.fetchShowForcedUpdates` is false; a value git's boolean grammar refuses throws `CONFIG_BAD_BOOLEAN_VALUE` before anything is fetched. `source` is the remote ref each local ref was fetched from.
- **Wants and haves:** only the ref map's objects are wanted; every local ref under `refs/` seeds the haves, as git's negotiation seeds from `for_each_ref`.
- **Ref updates are not one transaction:** the refs are stored one after the other, each under its own lock. When a write fails, `fetch` throws and the refs stored before it stay.
- **Names that are not UTF-8.** Ref names keep their bytes from the advertisement to the stores and `FETCH_HEAD`; see [names that are not UTF-8](../primitives/resolve-ref.md#names-that-are-not-utf-8). On the files backend of a host whose file names cannot hold the byte (macOS, Windows, the browser), when a ref to write has such a name, `fetch` writes `FETCH_HEAD`, stores no ref and throws `UNSUPPORTED_OPERATION`. Such a ref that is already up to date does not stop it. A stale one that `prune` cannot delete stops every deletion of that prune: the other refs are stored, the remote HEAD is not set, and then `fetch` throws.
- **Reflog:** updates land in `.git/logs/` via the standard `recordRefUpdate` writer, under git's argv-derived action: `fetch`, then the remote when `remote` or `refspecs` is given, then each refspec (`fetch origin main:other: storing head`). Option flags are not part of the reconstructed action.
- **Shallow boundaries:** after a shallow fetch, commit traversals (e.g. [`walkCommits`](../primitives/walk-commits.md)) automatically stop at the recorded `.git/shallow` boundaries — no caller action needed.

### Remote HEAD

A fetch by the remote's own configured refspecs (no `refspecs` given) points
`refs/remotes/<remote>/HEAD` at the tracking ref of the branch the remote's HEAD
names, as git's `remote.<remote>.followRemoteHEAD` says: `create` (the default)
writes it only when absent, `always` rewrites it on every fetch, `warn` (or
`warn-if-not-<branch>`) behaves like `create` and logs a local HEAD that differs,
`never` leaves it alone. The reflog entry reads `fetch`; an unrecognised value is
ignored with a warning, as git does.

## Examples

```ts
// Default: fetch all branches from origin
await repo.fetch();

// Shallow fetch of a single branch
await repo.fetch({ remote: 'origin', refspecs: ['refs/heads/main:refs/remotes/origin/main'], depth: 1 });

// Prune deleted remote branches
const result = await repo.fetch({ prune: true });
console.log(result.prunedRefs);
```

## Throws

- `REMOTE_NOT_CONFIGURED` — `remote` is not in `.git/config`.
- `CONFIG_MISSING_VALUE` — `remote.<name>.url` is present but valueless (git NULL); carries `{ key, source, line }`. Distinct from the absent case (`REMOTE_NOT_CONFIGURED`).
- `INVALID_URL` — malformed remote URL; HTTP: failed SSRF validation; SSH/scp: a control character, or the host/path begins with `-` (argv-injection guard).
- `ADAPTER_UNAVAILABLE` — an `ssh://`/scp-like remote given to a runtime with no `SshTransport` wired (Browser, Memory).
- `NETWORK_ERROR` — transport failure (reason varies; SSH surfaces the `ssh` child's exit code).
- `REFSPEC_INVALID` — a `refspecs` or `refmap` entry git's fetch refspec grammar refuses (`reason: 'not a valid refspec'`).
- `FETCH_REFSPEC_CONFLICT` — two remote refs map onto one local ref (git's `ref_remove_duplicates`); a command-line ref beside the tracking update it displaces only warns through `ctx.logger.warn`.
- `FETCH_INTO_CHECKED_OUT_BRANCH` — a refspec writes a branch some worktree holds — its HEAD's branch (born or unborn), or the branch an in-progress rebase or bisect will return to (git's `refusing to fetch into branch '<branch>' checked out at '<path>'`; `data.branch`, `data.path`). Checked before any object is fetched or ref written; `FETCH_HEAD` is left truncated. `pull` is exempt, as git's pull passes `--update-head-ok`.
- `UNSUPPORTED_OPERATION` — on the files backend of a host whose file names cannot hold the byte, a ref to write or to prune has a name holding a raw byte escape (see Behaviour).
- `REMOTE_REF_NOT_FOUND` — an exact `refspecs` or configured `remote.<name>.fetch` source, or the `HEAD` a remote with no fetch refspec is fetched by, names no advertised ref (git's `couldn't find remote ref <name>`). `FETCH_HEAD` is left truncated.
- `INVALID_OPTION` — `refmap` given without `refspecs` (`option: 'refmap'`).
- `REMOTE_FILTER_UNSUPPORTED` — the repo's stored `partialclonefilter` can't be re-applied because the server's capabilities lack `filter` support (v1 capability list or v2 `fetch` command's sub-features).
- `SHALLOW_FILE_MALFORMED` — persisting the server's `shallow`/`unshallow` lines would exceed the entry cap or include a foreign-width oid; refuses before any repository state changes (refs unmoved).
- `UNSUPPORTED_OBJECT_FORMAT` — the peer's declared hash algorithm (v1 advertisement token or v2 capability line) differs from this repository's own (`local` set), or lies outside the closed `sha1`/`sha256` set (`local` absent). Refused before any pack is requested, so nothing is written.

## See also

- Design: `docs/design/incremental-fetch-negotiation.md`
- Primitives: [`fetchPack`](../primitives/internals.md#fetchpack), [`enumerateRefs`](../primitives/internals.md#enumeraterefs), [`readShallow`](../primitives/internals.md#readshallow), [`updateShallow`](../primitives/internals.md#updateshallow)
- Related commands: [`clone`](clone.md), [`fetchMissing`](fetch-missing.md), [`push`](push.md)
- Rulings: [R-009](../../RULINGS.md), [R-010](../../RULINGS.md), [R-011](../../RULINGS.md), [R-012](../../RULINGS.md), [R-434](../../RULINGS.md), [R-437](../../RULINGS.md), [R-438](../../RULINGS.md), [R-440](../../RULINGS.md), [R-450](../../RULINGS.md), [R-451](../../RULINGS.md), [R-452](../../RULINGS.md), [R-456](../../RULINGS.md), [R-457](../../RULINGS.md)
