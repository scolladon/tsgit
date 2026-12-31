# `fetchMissing`

Prefetch promisor-remote objects in a single round trip. Useful before bulk reads on a partial clone (`blob:none`, `blob:limit`, `tree:N`) where transparent lazy-fetch would otherwise cost N round trips.

## Signature

```ts
repo.fetchMissing(opts: FetchMissingOptions): Promise<FetchMissingResult>;

interface FetchMissingOptions {
  readonly oids: ReadonlyArray<ObjectId>;
}

interface FetchMissingResult {
  readonly remote: string;   // promisor remote name (typically 'origin')
  readonly requested: number; // objects the caller asked for
  readonly fetched: number;   // objects that were missing locally and got fetched
}
```

## Behaviour

- Objects already present locally are filtered before the network call: the object stores are re-read once, so a pack another process landed since the last scan is seen, then each oid is probed across every source.
- The fetch goes to the promisor remote recorded in `.git/config`; an error is thrown if none exists.
- Lazy-fetch sends **no filter** — the requested oids are delivered in full.
- Like git's lazy-fetch `git fetch <remote> --filter=blob:none` child, it records `remote.<name>.partialclonefilter = blob:none` on a promisor remote that records none, and warns through `ctx.logger` for each promisor remote whose name starts with `/`. A remote with an absent or empty `url` refuses `REMOTE_NOT_CONFIGURED`.
- Recording that filter waits for a held config lock as [`config`](config.md#behaviour-notes) writes do, then fails with `RESOURCE_LOCKED` before the remote is reached.
- Concurrent calls for the same oid share one in-flight fetch.

## Examples

```ts
// Prefetch a known working set before iterating
await repo.fetchMissing({ oids: [blobA, blobB, blobC] });

// Now reads are local
for (const oid of [blobA, blobB, blobC]) {
  const blob = await repo.primitives.readBlob(oid);
  process(blob.content);
}
```

## Throws

- `NO_PROMISOR_REMOTE` — repository has no promisor remote in `.git/config`.
- `RESOURCE_LOCKED` — `resource: 'config'`: the filter has to be recorded and the config is locked.
- `NETWORK_ERROR` — transport failure.
- `REMOTE_FILTER_UNSUPPORTED` — promisor remote does not advertise `allowfilter` (rare; misconfigured server).
- `UNSUPPORTED_OBJECT_FORMAT` — the promisor remote's declared hash algorithm differs from this repository's own, or lies outside the closed `sha1`/`sha256` set. The lazy-fetch path reaches a peer exactly as `fetch` does, so it owes the same refusal — without it a cross-format promisor would write wrong-width oids into the repository with nothing objecting.

## See also

- Primitives: [`fetchPack`](../primitives/internals.md#fetchpack), [`readObject`](../primitives/read-object.md) (transparent lazy-fetch)
- Related commands: [`clone`](clone.md) (records the promisor), [`fetch`](fetch.md), [`catFile`](cat-file.md)
- Recipes: [partial clone with lazy-fetch](../recipes.md#partial-clone)
- Rulings: [R-079](../../RULINGS.md), [R-080](../../RULINGS.md), [R-081](../../RULINGS.md)
