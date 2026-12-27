# `bundle`

Package and inspect git objects in a transportable bundle file — the structured
equivalent of `git bundle`. Exposed as a nested namespace: `repo.bundle.create`,
`repo.bundle.verify`, and `repo.bundle.listHeads`.

**Through-line:** `create` is the producer — it returns bytes plus structured
metadata; the caller writes those bytes wherever it likes (no path argument).
`verify` and `listHeads` are consumers — they take a `{ path }` and the library
opens the file itself through `ctx.fs`. This split mirrors the `archive`
producer-returns-bytes convention.

## Signature

```ts
repo.bundle.create(opts: BundleCreateOptions): Promise<BundleCreateResult>;
repo.bundle.verify(input: BundleVerifyInput): Promise<BundleVerifyResult>;
repo.bundle.listHeads(input: BundleListHeadsInput): Promise<BundleListHeadsResult>;

// --- create ---

type BundleRevArg =
  | { readonly tip: string }
  | { readonly exclude: string }
  | { readonly range: readonly [string, string] }
  | { readonly symmetricRange: readonly [string, string] };

interface BundleCreateOptions {
  readonly revs?: ReadonlyArray<BundleRevArg>;
  readonly all?: boolean;
  readonly branches?: boolean;
  readonly tags?: boolean;
  readonly version?: 2 | 3;  // omit to derive — see version selection below
}

interface BundleCreateResult {
  readonly version:       BundleVersion;              // the version actually written
  readonly bytes:         Uint8Array;                 // header ++ packfile
  readonly refs:          ReadonlyArray<BundleRef>;
  readonly prerequisites: ReadonlyArray<BundlePrerequisite>; // oid-sorted
  readonly objectCount:   number;
  readonly packSha:       string;
}

interface BundleRef {
  readonly oid:  ObjectId;
  readonly name: RefName;
}

interface BundlePrerequisite {
  readonly oid:     ObjectId;
  readonly comment: string;  // boundary commit's git subject (first paragraph, whitespace-folded)
}

// --- verify ---

interface BundleVerifyInput {
  readonly path: string;
}

interface BundleVerifyResult {
  readonly version:               BundleVersion;
  readonly hashAlgorithm:         BundleHashAlgorithm;   // 'sha1' | 'sha256' — the bundle's own, never the repository's
  readonly refs:                  ReadonlyArray<BundleRef>;
  readonly prerequisites:         ReadonlyArray<BundlePrerequisite>;
  readonly missingPrerequisites:  ReadonlyArray<ObjectId>;
  readonly prerequisitesPresent:  boolean;
  readonly recordsCompleteHistory: boolean;
  readonly filter?:               ObjectFilter;          // present only for a v3 header carrying @filter
}

// --- listHeads ---

interface BundleListHeadsInput {
  readonly path:   string;
  readonly names?: ReadonlyArray<RefName>;  // exact full-name filter; omit = all
}

interface BundleListHeadsResult {
  readonly version: BundleVersion;
  readonly refs:    ReadonlyArray<BundleRef>;
}
```

`create` takes each `comment` from the boundary commit's converted text, with the same raw byte escape as [`log`](log.md#commit-text); the bundle header holds the byte.

Ref names work the same way: `refs[].name` holds an escape for each byte that is not UTF-8, and the header holds the byte. See [names that are not UTF-8](../primitives/resolve-ref.md#names-that-are-not-utf-8).

## Actions

### `create`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `revs` | `ReadonlyArray<BundleRevArg>` | `undefined` | Per-rev selection list (see Rev grammar below). |
| `all` | `boolean` | `undefined` | Include every `refs/*` ref sorted by full name, then `HEAD` last. |
| `branches` | `boolean` | `undefined` | Include every `refs/heads/*` ref sorted by full name. |
| `tags` | `boolean` | `undefined` | Include every `refs/tags/*` ref sorted by full name. |
| `version` | `2 \| 3` | `undefined` | Bundle format version. Omitted: derived by the version-selection rule (see Behaviour below). Supplied: honoured, or refused with `BUNDLE_UNSUPPORTED_VERSION` if it cannot express the rule's requirement (e.g. `2` while the repository's algorithm or a filter requires `3`). |

**Rev grammar** (field shapes inside `BundleRevArg`):

| Shape | Equivalent git syntax | Effect |
|---|---|---|
| `{ tip: 'main' }` | `main` | Include the ref (or bare rev) and add it to the pack. |
| `{ exclude: 'main~2' }` | `^main~2` | Exclude commits reachable from this rev. |
| `{ range: ['A', 'B'] }` | `A..B` | Equivalent to `{ tip: 'B', exclude: 'A' }`. |
| `{ symmetricRange: ['A', 'B'] }` | `A...B` | Includes both tips; prerequisites = merge-base frontier. |

At least one `{ tip }` or pseudo-ref flag (`all`/`branches`/`tags`) must resolve
to a named ref — `create` throws `BUNDLE_EMPTY` `reason: 'no-refs'` otherwise
(bare-rev-only tips produce no ref lines).

### `verify`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `path` | `string` | (required) | Filesystem path to the `.bundle` file. |

Checks prerequisite presence first. When any prerequisite is absent the command
returns immediately with `prerequisitesPresent: false` — the full pack parse is
skipped. When all prerequisites are present, performs a full embedded-pack parse:
the trailer is verified, then every entry is inflated and hashed, but no entry's
content is retained past the point it is used. Residency is bounded by the
largest single object plus a byte-capped base cache, not by the bundle's total
inflated size — a bundle of a large history no longer costs its own uncompressed
weight in memory to verify.

For incremental bundles (git-produced range bundles), the pack parse resolves
thin-pack REF_DELTA entries whose base objects live in the prerequisite commits
via the repository object store. Those externally-resolved bases share the same
capped cache, so a bundle with many prerequisites is bounded too.

A pack whose deltas cannot all be resolved refuses with `INVALID_PACK_HEADER`
and git's own wording, `pack has <N> unresolved delta(s)` — singular at one.

Use `prerequisitesPresent` to gate an unbundle; missing prerequisites are data
in the result, not a thrown error.

### `listHeads`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `path` | `string` | (required) | Filesystem path to the `.bundle` file. |
| `names` | `ReadonlyArray<RefName>` | `undefined` | Exact full-name filter (e.g. `['refs/tags/v1.0']`). Omit to return all. |

Header-only — the pack is never read. Filtering is exact full-name string
equality: `'refs/tags/v1.0'` matches; `'v1.0'`, `'tags/v1.0'`, and `'main'`
do not.

## Behaviour

- **Version selection in `create`.** v3 is written iff the repository's
  algorithm is not `sha1` **or** a filter is present — never "v3 iff sha256"
  alone, since a SHA-1 repository writing a filter capability also needs v3.
  Omit `version` to derive it from that rule; supply `version: 2 | 3` to
  request one explicitly. `verify` and `listHeads` read both v2 and v3; a v3
  header's `@object-format` and `@filter` capabilities are surfaced as
  `hashAlgorithm` and `filter` on `BundleVerifyResult` — read from the
  bundle's own header, never assumed from the reading repository.
- **Cross-format prerequisites in `verify`.** A prerequisite oid declared
  under an algorithm the repository does not itself use throws
  `BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH` — git can never map such an oid to
  a local object. This fires only when the bundle carries prerequisites: a
  cross-format *complete* bundle (no prerequisites) verifies successfully in
  either direction, and its embedded pack is parsed at the bundle's own
  declared algorithm regardless of the repository's.
- **Ref ordering in `create`.** Explicit `{ tip }` / `{ range }` / `{ symmetricRange }`
  refs appear in argument order. `--all` emits `refs/*` sorted by full refname
  in byte order, `HEAD` last. `--branches` / `--tags` emit the matching subset sorted.
  Annotated tags carry the tag-object oid in the ref line (unpeeled, matching git).
- **Prerequisite ordering.** The `prerequisites` array in `BundleCreateResult` is
  sorted ascending by oid — matching the on-disk byte order.
- **Object closure.** `create` excludes every object reachable from prerequisites.
  A `{ range: ['A', 'B'] }` bundle excludes A's blobs and trees; only B's new
  objects are packed.
- **`verify` is a read-only query.** It does not import objects into the
  repository. Use `missingPrerequisites` to decide whether the bundle can be
  applied.
- **`verify` on a repository the acceptance tier rejects.** `verify` resolves
  the bundle's prerequisites against the repository's object store, so a
  repository ownership or the format gate rejected is not usable for that —
  but git does not raise its ownership or format fatal here (measured on
  2.55.0 with the owner check forced to fail): it demotes the repository to
  *absent*, printing the same `need a repository to verify a bundle` it
  prints outside any repository at all, while `status` on the same fixture
  raises the dubious-ownership fatal. tsgit matches: `verify` raises
  `NOT_A_REPOSITORY`, never `DUBIOUS_OWNERSHIP` / `IMPLICIT_BARE_REPOSITORY` /
  a format code. `listHeads` is unaffected either way — it never touches the
  repository.
- **Ref deduplication in `create`.** When multiple inputs resolve to the same
  ref name (e.g. a named `{ tip }` and `--branches` both resolve to the same
  ref), the first occurrence is kept and later duplicates are dropped. The
  `refs` field in `BundleCreateResult` reflects the deduplicated list.
- **`create` returns bytes, not a path.** Write them wherever the caller prefers:

  ```ts
  import { writeFile } from 'node:fs/promises';
  const result = await repo.bundle.create({ all: true });
  await writeFile('/backup/repo.bundle', result.bytes);
  ```

## Examples

```ts
import { openRepository } from 'tsgit';

const repo = await openRepository({ cwd: '/path/to/repo' });

// Create a full-history bundle and write it to disk
const full = await repo.bundle.create({ all: true });
// full.bytes → Uint8Array; write it wherever the caller likes

// Incremental bundle: commits reachable from main but not from v1.0
const incremental = await repo.bundle.create({
  revs: [{ range: ['v1.0', 'main'] }],
});
// incremental.prerequisites contains the boundary commit(s)

// Three-dot symmetric range (diverged tips)
const sym = await repo.bundle.create({
  revs: [{ symmetricRange: ['main', 'feature'] }],
});

// Verify a bundle file (full pack parse + prerequisite presence check)
const verifyResult = await repo.bundle.verify({ path: '/backup/repo.bundle' });
console.log(verifyResult.prerequisitesPresent); // true — all prereqs found
console.log(verifyResult.recordsCompleteHistory); // true — no prerequisites
console.log(verifyResult.hashAlgorithm);  // 'sha1' | 'sha256' — the bundle's own

// List all refs in a bundle (header-only, no pack read)
const headsResult = await repo.bundle.listHeads({ path: '/backup/repo.bundle' });
for (const ref of headsResult.refs) {
  console.log(ref.name, ref.oid);
}

// Filter to a single ref by exact full name
const filtered = await repo.bundle.listHeads({
  path: '/backup/repo.bundle',
  names: ['refs/tags/v1.0'],
});
```

## Throws

### `create`

- `NOT_A_REPOSITORY` — outside a git repository.
- `DUBIOUS_OWNERSHIP` / `IMPLICIT_BARE_REPOSITORY` / `REPOSITORY_FORMAT_VERSION_UNSUPPORTED` / `REPOSITORY_EXTENSIONS_UNSUPPORTED` — the repository the acceptance tier rejects (see [`errors.md`](../errors.md#repository-state)). `create` takes the full operational tier like any other write, so these raise ahead of any `[core]` validation — unlike `verify` below, which demotes to `NOT_A_REPOSITORY` instead.
- `CONFIG_BAD_ZLIB_LEVEL` / `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` — an invalid streaming-class `[core]` entry, reached through the eager operational gate every operational command reads (see [`errors.md`](../errors.md)).
- `CONFIG_BAD_NUMERIC_VALUE` — a malformed `core.maxTreeDepth` or `core.deltaBaseCacheLimit` — the **repo-settings tier** ([`internals.md`](../primitives/internals.md#assertreposettingsvalid)), not the eager gate above. `bundle create` is one of the handful of commands where git's own builtin reads this class *before* its config pass, matching `git bundle create`'s own ordering: when a streaming class is malformed on the same file too, this refusal is reported first here, the reverse of the majority of operational commands. `verify` and `listHeads` reach neither gate — they operate on the bundle file, not the ambient repository's config.
- `BUNDLE_EMPTY` `reason: 'no-refs'` — no ref line survives: no rev arg
  resolves to a named ref (no `--all`/`--branches`/`--tags` and no `{ tip }`
  DWIMs to a ref), or every named ref's object is excluded — directly, through
  an excluded tag or tree, or as an ancestor of an excluded commit (e.g.
  `{ range: ['main', 'main'] }`). An empty pack is written, not refused.
- `REVPARSE_UNRESOLVED` / `REVPARSE_AMBIGUOUS` — a rev argument cannot be
  resolved (propagated from `revParse`).
- `OBJECT_NOT_FOUND` `id` — a tip, exclusion or pseudo-ref's object is absent,
  or its parse fails against the types earlier arguments assigned. `id` is the
  name as spelt: the argument, the ref trimmed of `refs/heads/` (`branches`) or
  `refs/tags/` (`tags`), the full ref (`all`), or `HEAD` — git's `bad object`.
  An unborn `HEAD` under `all` is skipped, as git does.
- `INVALID_REVISION_RANGE` / `INVALID_SYMMETRIC_RANGE` (`nonCommits: []`) — a
  `range` / `symmetricRange` end is absent or its parse fails; both ends are
  parsed into the bundle's object table first, the `error:` lines git prints
  going to `ctx.logger.error`.
- `PACK_TOO_LARGE` — the object closure exceeds the built-in object-count ceiling.
- `BUNDLE_UNSUPPORTED_VERSION` `version` (no `path`) — an explicit `version`
  option that cannot be honoured: outside `{2, 3}`, or `2` while the
  repository's algorithm or a filter requires `3`.

### `verify` and `listHeads`

- `NOT_A_REPOSITORY` — (`verify` only) the ambient repository is absent, **or** the acceptance tier rejects it (ownership, implicit-bare, or an unsupported format/version) — git demotes the latter case to the same repository-absent refusal rather than raising its own ownership or format fatal, and tsgit matches (see Behaviour above). `listHeads` never touches the ambient repository, so it never raises this.
- `BUNDLE_READ_FAILED` — the file cannot be opened or read (missing or unreadable).
- `BUNDLE_BAD_HEADER` — the file does not look like a v2 or v3 bundle (not a
  bundle file, a directory path, or a magic line naming neither version).
- `BUNDLE_PREREQUISITE_ALGORITHM_MISMATCH` — (`verify` only) a prerequisite
  oid is declared under an algorithm the repository does not itself use;
  raised before the presence lookup, so it is never mistaken for a merely
  absent prerequisite (see Behaviour above).
- `INVALID_PACK_*` / `INVALID_DELTA` — (verify only) the embedded packfile is
  corrupt; thrown when a pack entry fails to inflate or the trailer is bad.

## Runtime support

`bundle.create` and `bundle.listHeads` work on all adapters and runtimes (Node,
Deno, Bun, browsers, Cloudflare Workers).

`bundle.verify` performs a full per-entry pack walk that feeds `DecompressionStream`
truncated deflate prefixes by design. Node, Deno, Bun, and browsers handle early
stream close gracefully. Cloudflare Workers (workerd) throws an internal exception
that cannot be caught (`Called close() on a decompression stream with incomplete
data`) whenever a `DecompressionStream` is closed with an incomplete stream, so
`bundle.verify` is **unsupported on Cloudflare Workers**. Use `bundle.listHeads`
as a header-only alternative on that runtime.

## See also

- Related commands: [`archive`](archive.md), [`catFile`](cat-file.md)
- Primitives: [`readObject`](../primitives/read-object.md), [`walkCommits`](../primitives/walk-commits.md)
- Errors: [`../errors.md`](../errors.md)
