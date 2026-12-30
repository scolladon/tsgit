# `archive`

Export the contents of a tree-ish as a structured entry stream — the data
equivalent of `git archive`. No tar/zip bytes are produced here; the library
returns paths, raw git modes, object ids, and blob bytes so that a caller or a
serializer (see `tarArchive` / `zipArchive`) can frame them in any container.

## Signature

```ts
repo.archive(opts: ArchiveOptions): Promise<ArchiveResult>;

interface ArchiveOptions {
  readonly treeish: string;
}

interface ArchiveResult {
  readonly tree:        ObjectId;             // resolved tree oid
  readonly commit?:     ObjectId;             // peeled commit oid; absent for bare tree
  readonly commitTime?: number;               // committer epoch seconds; absent for bare tree
  readonly entries:     AsyncIterable<ArchiveEntry>;
}

interface ArchiveEntry {
  readonly path:     FilePath;    // slash-joined repo-relative path
  readonly mode:     FileMode;    // raw git mode ('100644' | '100755' | '120000' | '40000' | '160000')
  readonly oid:      ObjectId;    // object id of this entry
  readonly content?: Uint8Array;  // blob bytes; absent for directory ('40000') and gitlink ('160000')
}
```

## Options

| Field | Type | Default | Meaning |
|---|---|---|---|
| `treeish` | `string` | (required) | Rev-parse expression — branch, tag, commit oid, tree oid, or any rev-grammar expression. |

## Behaviour

- **Raw modes.** `entry.mode` carries the verbatim git mode (`'100644'`, `'100755'`,
  `'120000'`, `'40000'`, `'160000'`). Rendering decisions (tar umask masking,
  zip external attributes) are left to the serializer or caller.
- **Directory and gitlink entries are emitted, content absent.** A directory
  (`mode = '40000'`) and a gitlink (`mode = '160000'`) entry is yielded with no
  `content` field. git archive emits the directory itself (before its contents)
  and the gitlink as an empty directory; it never recurses into submodules.
- **Pre-order traversal.** Directory entries appear before their contents,
  matching git's canonical on-disk tree-sort order.
- **`export-ignore`.** Attributes are read from the `.gitattributes` files of
  the archived tree itself. A path with `export-ignore` set is left out; a
  directory with it set is left out with everything under it. A directory is
  held back until a non-directory descendant passes its own check, so a
  directory with nothing left to export is never emitted, and `dir/**` keeps
  `dir` itself. A gitlink is matched as `path/`.
- **Line-ending conversion.** Each regular file is converted to its working-tree form before it is archived, as `git archive` does (`convert_to_working_tree`): `core.autocrlf` / `core.eol` plus the `text`, `eol`, `ident` attributes and any smudge filter driver (`filter=<name>`). Attributes are read in the tree direction: the archived tree's own `.gitattributes`, then `.git/info/attributes` and `core.attributesFile`, never the working tree or the index. The conversion runs in core on the whole blob and happens **before** `export-subst`, so substitution sees the converted bytes. The filter receives `{ ref?, treeish }` as checkout metadata: `ref` is the ref name `treeish` resolved to (absent for an oid or raw tree), `treeish` the commit (or bare tree) id archived. A path with no conversion keeps the streaming read. Symlinks and gitlinks are not converted.
- **`export-subst`.** A regular file with `export-subst` set has its
  `$Format:<format>$` occurrences expanded against the archived commit, with
  git's pretty-format placeholders; the file is read whole whatever its size.
  A treeish that resolves to a bare tree has no commit to expand against and
  the content is left as stored. A placeholder the command does not support, or
  cannot parse, refuses `FORMAT_PLACEHOLDER_UNSUPPORTED` while the stream is
  consumed. Other regular blobs above `core.bigFileThreshold` are read in
  stream order, the rest whole.
- **Empty tree → empty stream.** A treeish whose root tree has no entries
  produces no entries; `result.commit` / `result.commitTime` are still set when
  the treeish is commit-ish.
- **Lazy blob hydration.** `entry.content` is read when the consumer calls
  `next()` on the async iterator — no whole-tree buffering.
- **Commit metadata.** When `treeish` resolves through a commit (direct or
  through an annotated tag), `result.commit` holds the peeled commit oid and
  `result.commitTime` holds the committer epoch seconds. Serializers use
  `commitTime` as the default archive entry mtime. Both are absent (`undefined`)
  when `treeish` is a raw tree oid.
- **Refusals match git** (thrown before the stream is opened, except where noted):
  - Outside a repository → `NOT_A_REPOSITORY`.
  - An invalid `[core]` value → `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_BAD_ZLIB_LEVEL` / `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE`, matching git's own `[core]` validation (see [`errors.md`](../errors.md)): `core.loosecompression` / `core.compression` and the other streaming classes refuse through the eager operational gate; `core.maxTreeDepth` (and `core.deltaBaseCacheLimit`) refuse through the **repo-settings tier** instead, reached structurally the moment `archive` touches the object store to walk the tree — see [`internals.md`](../primitives/internals.md#assertreposettingsvalid).
  - Unresolvable treeish (unborn HEAD, bad ref) → from `revParse`.
  - Treeish resolves to a blob → `UNEXPECTED_OBJECT_TYPE`.
  - (Not pre-stream — see below.) A tree past `core.maxTreeDepth` → `TREE_DEPTH_EXCEEDED`. `archive` had **no** depth refusal at any input before this change — git caps `archive`'s traversal exactly like every other traversal (`git archive --format=tar` on a tree past the cap exits 128). Its `maxEntries` override is unrelated and stays: git does **not** cap `archive`'s entry count, only its depth, so `archive` passes `walkTree` an effectively-unbounded `maxEntries` while leaving `maxDepth` at `walkTree`'s own `core.maxTreeDepth` default.
  - (Not pre-stream — see below.) An unsafe entry path (an absolute path; a `.`, `..`, or empty segment; a `.git`/`.gitmodules` alias) → `INVALID_INDEX_ENTRY`. **Newly refused by this version** — `walkTree` never validates entry names (that is git's `mktree` escape hatch), so `archive` previously wrote a raw tree entry's name straight into a tar/zip member path unchecked; a `../../etc/evil`-named entry archived to a member of exactly that name. Each entry is now checked by the same path validator the index and working-tree sinks use, at the same boundary git's own `archive` refuses it (`git archive` exits 128 with `error: invalid path '…'`). `data.offset` is always `NO_PARSER_OFFSET` (`-1`), since the path was not sourced from a parsed index buffer.

  **These two refusals are raised while the entry stream is consumed, not before it is opened.** `archive` returns `entries` as a lazy async generator, so the depth guard and the path check both fire on the iteration that reaches the offending entry. A caller that awaits `archive(...)` inside a `try` but iterates `entries` outside it will see either refusal escape as an unhandled rejection — iterate inside the `try`.

## Examples

```ts
import { openRepository } from 'tsgit';

const repo = await openRepository({ cwd: '/path/to/repo' });

// Stream entries from HEAD
const result = await repo.archive({ treeish: 'HEAD' });
for await (const entry of result.entries) {
  console.log(entry.mode, entry.path, entry.oid);
  if (entry.content !== undefined) {
    // blob bytes — write to disk, pass to a hasher, etc.
  }
}

// Consume only the first five entries
let count = 0;
for await (const entry of result.entries) {
  console.log(entry.path);
  if (++count === 5) break;
}

// Bare tree treeish — no commit metadata
const treeOid = await repo.primitives.resolveRef('HEAD^{tree}');
const treeResult = await repo.archive({ treeish: treeOid });
console.log(treeResult.commit);     // undefined
console.log(treeResult.commitTime); // undefined

// Annotated tag — peeled commit oid in result.commit
const tagResult = await repo.archive({ treeish: 'v1.0' });
console.log(tagResult.commit);     // <commit oid behind the tag>
console.log(tagResult.commitTime); // <committer epoch>
```

## Throws

- `NOT_A_REPOSITORY` — `cwd` (or `gitDir`) does not point inside a git repository.
- `CONFIG_BAD_ZLIB_LEVEL` / `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` — an invalid streaming-class `[core]` entry, reached through the eager operational gate every operational command reads (see [`errors.md`](../errors.md)).
- `CONFIG_BAD_NUMERIC_VALUE` — a malformed `core.maxTreeDepth` or `core.deltaBaseCacheLimit`, reached at the repo-settings tier the moment `archive` touches the object store.
- `CONFIG_MISSING_VALUE` — a valueless `trailer.separators`, `trailer.<token>.key`, `.command` or `.cmd`, where an `export-subst` file prints `%(trailers)`; raised while the entry stream is consumed (**breaking**).
- `OBJECT_NOT_FOUND` — `treeish` is an unresolvable ref name, an unborn HEAD, or an abbreviated oid that matches no object.
- `REVPARSE_UNRESOLVED` — `treeish` uses a reflog-selector form (`@{n}`, `@{date}`) that cannot be resolved (e.g. empty reflog).
- `UNEXPECTED_OBJECT_TYPE` — `treeish` resolves to a blob; only tree, commit, and tag are accepted.
- `TREE_DEPTH_EXCEEDED` — the tree exceeds `core.maxTreeDepth` (default 2048). Newly refused by this version — `archive` previously imposed no depth cap at any input.
- `INVALID_INDEX_ENTRY` — an entry's path is an absolute path, or carries a `.`, `..`, or empty segment, or a `.git`/`.gitmodules` alias. Newly refused by this version — `archive` previously wrote any entry name straight into a tar/zip member path unchecked.

## Serializers

`tarArchive` and `zipArchive` are pure functions that consume an `ArchiveResult` and yield `AsyncIterable<Uint8Array>` bytes byte-equal to `git archive --format=tar` and `git archive --format=zip` respectively. They are exported from the package and documented at [`../serializers/archive.md`](../serializers/archive.md).

```ts
import { tarArchive, zipArchive } from '@scolladon/tsgit';
```

## See also

- Serializers: [`tarArchive` / `zipArchive`](../serializers/archive.md)
- Primitives: [`walkTree`](../primitives/walk-tree.md), [`readBlob`](../primitives/read-blob.md), [`revParse`](rev-parse.md)
- Related commands: [`catFile`](cat-file.md), [`readFileAt`](read-file-at.md)
