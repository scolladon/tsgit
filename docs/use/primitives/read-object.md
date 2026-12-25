# `readObject`

Read any git object by id. The single chokepoint for loose / packed / promisor reads. Transparent partial-clone lazy-fetch: a missing object on a partial clone fires a single-shot fetch from the promisor remote and retries.

## Signature

```ts
repo.primitives.readObject(id: ObjectId, options?: { maxBytes?: number; verifyHash?: boolean }): Promise<GitObject>;

type GitObject = Blob | Tree | Commit | Tag;
```

## Behaviour

- **Resolution order:** packed object (via fanout binary search) → loose object → promisor lazy-fetch, matching git's own `do_oid_object_info_extended` for buffered content. A full miss — no pack claims the id and no loose file exists for it either — re-scans the pack directory once (`reprepare_packed_git`'s own retry) and retries the lookup once before falling through to the promisor fetch or `OBJECT_NOT_FOUND`; the re-scan is incremental (every already-known pack, its parsed `.idx`, handle, window-cache entries, and a loaded multi-pack-index all survive — only a vanished or newly-listed pack changes) and single-flighted across concurrent misses in the same session.
- **A multi-pack-index owner pack that cannot be opened:** when the multi-pack-index assigns the id to a pack that is gone, has lost its `.pack`, cannot be read or fails its header probe, the first read keeps the miss (packs the multi-pack-index does not name are still searched). The second read, after the re-scan above also missed, serves the object from the first other pack the multi-pack-index lists that holds it, base layers first, in `PNAM` order, as git 2.56 does ([R-1113](../../RULINGS.md)). A type-only read of a recovered object takes its type from pack entry headers alone. [`hasObject`](internals.md#hasobject)'s default `'quick'` mode never reaches the second read and keeps the miss, as git's QUICK lookup does.
- **Delta resolution:** packed objects with `OBJ_REF_DELTA` / `OBJ_OFS_DELTA` are resolved against the LRU base cache, at any chain depth (git has no read-side cap). Two guards end the walk: an `OFS_DELTA` with a zero base distance refuses `OBJECT_NOT_FOUND` for the target id ([R-1022](../../RULINGS.md)), and a `REF_DELTA` chain that revisits a base id refuses `INVALID_PACK_ENTRY { reason: 'delta base cycle' }` ([R-1021](../../RULINGS.md)). `readObjectMetadata` walks the same chain with the same guards. That header-only walk looks a `REF_DELTA` base up in the delta's own pack first, whichever pack a multi-pack-index names as the base's owner, as git's `find_pack_entry_one(base, p)` does; the registry serves a base held elsewhere.
- **A packed entry whose inflated bytes disagree with its own declared size:** a base entry's or a delta's instruction stream's inflated length must equal its header's own claim, in either direction — a mismatch refuses `INVALID_PACK_ENTRY { offset, reason: 'bad object: inflated size differs from declared size' }`, git's uniform `unpack_entry_data` check applied on read.
- **A loose header whose size disagrees with its body:** `readObject`'s default read takes git's **buffered** loose tier (`unpack_loose_header` + `unpack_loose_rest`). For a **blob**: a body that overruns the claim past git's 32-byte header window refuses `LOOSE_OBJECT_CORRUPT { id }`; one that overruns while still fitting inside the window is silently truncated to the claim; a body shorter than the claim serves its real, shorter bytes. Truncated or under-run bytes are deliberately **never admitted to the object cache**, so a later read re-derives them from disk rather than from an entry whose stored header no longer describes them. A **commit, tree or tag** refuses `INVALID_OBJECT_HEADER` with `reason: 'size mismatch: header says <declared>, actual content is <actual>'`, in either direction — git's buffered tier allocates from the claim and refuses an over- or under-run alike. `readObjectWithSize` ([`catFileBatch`](cat-file-batch.md)'s reader) and `readObjectStreamed` (`show`'s blob target) instead take git's **streaming** tier — [`catFile`](../commands/cat-file.md), [`streamBlob`](stream-blob.md) and `checkout` land there too — which always serves a blob's real bytes regardless of the claim; a commit, tree or tag refuses identically in either tier. Nothing in tsgit is ever *sized* from the claim (R-907).
  - One divergence, in the strict direction: where the claim is **larger** than the body, git zero-pads the shortfall and accepts the object (`log`, `status` and `cat-file -p` all succeed on it); tsgit refuses. Fabricating the missing bytes to keep a corrupt object readable is not a behaviour worth transcribing.
- **Commit and tag text:** parsing loses no byte. Each byte that is not UTF-8 comes back as a [raw byte escape](../commands/log.md#commit-text), and serialising writes the byte back. These bytes therefore do not change the id of a commit or a tag that is read and written back. Nothing is converted through the `encoding` header here.
- **`maxBytes`:** caps the payload size. A loose object is capped on the **bytes actually inflated**, never on the header's claim — a hostile object cannot claim a tiny size and ship a huge body. Pack base entries still cap pre-inflate against the pack entry header's declared size, and delta-resolved entries cap again post-apply against the real length, so a pack entry that declares small and inflates large is caught on the way out rather than on the way in.
- **`verifyHash`:** defaults to **`false`** — matching canonical git, an ordinary read does not re-hash the object on every access (R-718). Pass `{ verifyHash: true }` to hash the object exactly as it is stored — the header read off disk, size claim included, followed by the content — and verify the digest against `id`, throwing `OBJECT_HASH_MISMATCH { expected, actual }` on a mismatch, where `actual` is the digest of those stored bytes. A size-lying blob that this tier admits at all — truncated or under-run, never one refused outright for overrunning the header window — therefore reads fine by default and refuses under `verifyHash: true`. Corruption detection otherwise lives in `fsck` and `bundle verify`.
- **Concurrent reads** of the same missing oid share one in-flight promisor fetch.

## Example

```ts
const obj = await repo.primitives.readObject(oid);
switch (obj.type) {
  case 'blob':   process(obj.content);     break;
  case 'tree':   process(obj.data.entries); break;
  case 'commit': process(obj.data.message); break;
  case 'tag':    process(obj.data.message); break;
}
```

## Throws

- `OBJECT_NOT_FOUND` — id missing locally and (if applicable) the promisor lazy-fetch did not deliver it. Also a packed `OFS_DELTA` whose base distance is zero (git: unreadable object).
- `OBJECT_TOO_LARGE` — payload exceeds `maxBytes`.
- `OBJECT_HASH_MISMATCH` — the stored bytes don't hash to the requested id (`verifyHash: true` only).
- `INVALID_OBJECT_HEADER` — a malformed loose header (unrecognised type word, or no NUL within git's 32-byte header window), or a loose commit / tree / tag whose header size disagrees with its body. For a loose **blob** the size claim never raises it: the buffered tier (this primitive's default) refuses a body that overruns the claim past the header window with `LOOSE_OBJECT_CORRUPT { id }` instead, an overrun that fits inside the window truncates instead, an under-run serves the real bytes, and the streaming tier (`readObjectWithSize`, `readObjectStreamed`, `catFile`, `streamBlob`, `checkout`) never refuses a blob on its size claim at all.
- `INVALID_PACK_ENTRY` — a packed entry's inflated bytes disagree with its own header-declared size, or a `REF_DELTA` chain that revisits a base id (`reason: 'delta base cycle'`).

## Object size

Two sizes travel with an object, and they answer different questions.

`readObjectMetadata`'s `uncompressedSize` is the **object's own content length** — the contract is that it is a property of the object, not of the form it currently sits in, so a `gc` repack that moves an object between loose and packed storage never changes it. On the loose route it is measured from the inflated body; a size-lying loose header is reported at its real length, never at its claim.

The `size` [`catFile`](../commands/cat-file.md) and [`catFileBatch`](cat-file-batch.md) report is the **stored** size, exactly as `git cat-file --batch` prints it: for a loose object the header's own claim, passed through untouched. For every object whose stored header is honest — all of them, outside deliberate corruption — the two are the same number.

A third, internal-only reader answers a narrower question still: `readDeclaredObjectSize` — git's `CHECK_SIZE_ONLY` read, used to prefilter rename/copy candidates by size (the [`diff`](../commands/diff.md) command's rename detection) without inflating a single blob — returns the header's declared claim alone, on the loose route probing at most the first 1024 compressed bytes rather than the whole file. **A loose object whose own compressed bytes are cut short** — the probe window (or the file itself) ends mid zlib-stream, not merely a header claim that disagrees with the body — still answers with the declared size once the `<type> <size>\0` header itself finishes decoding before the input runs out: the same claim `git cat-file -s`/`-t` report at exit 0 on the identical truncated file, even though `-p` (which needs the body) refuses. Only when the input runs out *before* the header's own NUL is found does the read refuse `INVALID_OBJECT_HEADER` — matching `git cat-file -s`/`-t`/`-p` all refusing alike on that shorter prefix, since git's `unpack_loose_header` cannot tell "ran out of compressed input" apart from "the header itself is too long" and reports both as `header … too long, exceeds 32 bytes`.

## See also

- Tier-1: [`catFile`](../commands/cat-file.md), [`log`](../commands/log.md)
- Related primitives: [`readBlob`](read-blob.md), [`readTree`](read-tree.md), [`catFileBatch`](cat-file-batch.md)
- Rulings: [R-024](../../RULINGS.md), [R-079](../../RULINGS.md), [R-081](../../RULINGS.md), [R-907](../../RULINGS.md)
