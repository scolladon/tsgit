# `catFile`

Batch read of git objects in strict input order. Equivalent to `git cat-file --batch` but yields parsed `GitObject`s instead of raw bytes. A missing object yields a per-entry sentinel rather than throwing — long batches survive sparse misses.

For back-pressure-friendly streaming over very large batches, use the Tier-2 [`catFileBatch`](../primitives/cat-file-batch.md) primitive directly.

## Signature

```ts
repo.catFile(opts: CatFileInput): Promise<CatFileResult>;

interface CatFileInput {
  readonly ids: ReadonlyArray<ObjectId | string>;
  readonly maxBytes?: number;
}

interface CatFileResult {
  readonly kind: 'batch';
  readonly entries: ReadonlyArray<CatFileBatchEntry>;
}

type CatFileBatchEntry =
  | { ok: true; id: ObjectId; type: GitObject['type']; size: number; object: GitObject }
  | { ok: false; id: ObjectId; reason: 'missing' };
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `ids` | `ReadonlyArray<ObjectId \| string>` | (required) | Object ids. String ids are coerced through `ObjectId.from` (fail-fast `INVALID_OBJECT_ID`). |
| `maxBytes` | `number` | (none) | Per-object byte cap; forwarded to `readObject`. A long batch over untrusted ids cannot exhaust the heap. |

## Behaviour

- Entries land in **strict input order**, sequentially, one per id.
- A missing object yields `{ ok: false, id, reason: 'missing' }` — the batch survives.
- Other resolver errors (corrupt pack, hash mismatch, transport failure on a promisor remote) propagate.
- Partial-clone lazy-fetch is transparent: calling `catFile` on a `blob:none` clone pulls each missing blob exactly once from the promisor remote.
- **`entry.size` is the stored size `git cat-file --batch` reports** — for a loose object, the header's own claim, passed through untouched; for every other route, the content length. Identical numbers for every object whose stored header is honest. A loose **blob** whose header lies is still read, and reads back as the pair git prints: `object` holds the real bytes, `size` holds the claim ([ADR-907](../../adr/907-whole-object-loose-reads-bound-the-inflate-to-the-size-claim.md)). A loose commit, tree or tag whose header lies refuses `INVALID_OBJECT_HEADER` and takes the whole batch with it — that is not a per-entry `missing`. When you want a size that is a property of the object rather than of its current storage, read [`readObjectMetadata`](../primitives/read-object.md#object-size).

## Examples

```ts
const { entries } = await repo.catFile({
  ids: [oid1, oid2, missingOid],
  maxBytes: 16 * 1024 * 1024,
});
for (const entry of entries) {
  if (entry.ok) console.log(entry.id, entry.type, entry.size);
  else console.log(entry.id, 'missing');
}
```

## Throws

- `INVALID_OBJECT_ID` — a string id failed `ObjectId.from` parsing.
- `OBJECT_TOO_LARGE` — a resolved object exceeds `maxBytes`.
- `INVALID_OBJECT_HEADER` — a malformed loose header, or a loose commit / tree / tag whose header size disagrees with its body. A loose blob's size claim is not enforced.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` — a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`). Only the driver keys are read here, git's `userdiff` class. Raced by config line against the eager `core.*` keys, the lower line refused.

## See also

- Primitives: [`catFileBatch`](../primitives/cat-file-batch.md), [`readObject`](../primitives/read-object.md)
- Related commands: [`log`](log.md), [`diff`](diff.md)
- Recipes: [streaming object reader](../recipes.md#streaming-object-reader)
- ADRs: [087](../../adr/087-cat-file-api-shape.md), [088](../../adr/088-cat-file-missing-per-entry.md), [089](../../adr/089-cat-file-contents-only.md), [090](../../adr/090-cat-file-strict-order-sequential.md)
