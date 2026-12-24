# `log`

Walk commit history starting from a tip. By default this is git's default `git log` order — every reachable commit, across **all** parents, newest committer-date first. Returns an array; for streaming back-pressure use the [`walkCommitsByDate`](../primitives/walk-commits-by-date.md) / [`walkCommits`](../primitives/walk-commits.md) primitives directly.

## Signature

```ts
repo.log(opts?: LogOptions): Promise<ReadonlyArray<LogEntry>>;

type LogOrder = 'date' | 'first-parent';
type LogTopoOrder = 'graph' | 'commit-date' | 'author-date';

interface LogOptions {
  readonly rev?: string;                      // commit-ish, full grammar; default 'HEAD'
  readonly order?: LogOrder;                  // default 'date'
  readonly limit?: number;                    // bound the walk
  readonly excluding?: ReadonlyArray<string>; // commit-ish stops (negative range)
  readonly before?: Date;                     // only commits with committer.timestamp <= before
  readonly minParents?: number;               // keep only commits with at least this many parents
  readonly maxParents?: number;               // keep only commits with at most this many parents
  readonly topoOrder?: LogTopoOrder;          // re-sort the walked commits topologically
  readonly reverse?: boolean;                 // newest last, applied after `limit`
}

interface LogEntry {
  readonly id: ObjectId;
  readonly tree: ObjectId;
  readonly parents: ReadonlyArray<ObjectId>;
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
  readonly message: string;
}
```

## Behaviour

- **Order — `'date'` (default):** every reachable commit across all parents, newest committer-date first (git's default `git log`). **`'first-parent'`:** follows only the first parent of each merge (`git log --first-parent`).
- **`rev` / `excluding` grammar:** both resolve through the full rev grammar — short names, `~`/`^`, `@{…}`, abbreviated oids, and annotated-tag peeling (`repo.log({ rev: 'v1.0~3' })` works). An unresolvable `rev` or `excluding` entry refuses (it is not silently skipped).
- **`topoOrder`:** re-sorts the walked commits so no commit precedes all its children. `'graph'` keeps each line of history together (`--topo-order`); `'commit-date'` (`--date-order`) and `'author-date'` (`--author-date-order`) show the newest ready commit first.
- **`reverse`:** returns the result newest-last (`--reverse`). It applies after `limit`, so `{ limit: 3, reverse: true }` is the three newest commits, oldest of the three first.
- **`minParents` / `maxParents` — parent-count filter:** an output filter, not a traversal pruner — the walk still follows all parents, so `maxParents: 0` from a multi-root tip returns every reachable root. A commit is kept iff `parents.length >= minParents` (when set) and `parents.length <= maxParents` (when set); `minParents > maxParents` yields empty. The filter applies **before** `limit` (filter-then-limit), matching git's `--max-parents=1 -n 1` → newest non-merge semantics. Common cases: roots = `{ maxParents: 0 }`, merges only = `{ minParents: 2 }`, no merges = `{ maxParents: 1 }`, no roots = `{ minParents: 1 }`.
- **Message:** the commit-object body, converted as [Commit text](#commit-text) describes. There is no subject folding. Since the `commit` porcelain applies git's `stripspace` normalization, a message written via [`repo.commit`](commit.md) ends with exactly one trailing `\n` (e.g. `'fix bug\n'`). Fold it yourself (e.g. first line) for a subject.

### Commit text

`author`, `committer` and `message` hold the text git prints.

- **`encoding` header.** Names, emails and message are converted through the commit's `encoding` header. The conversion covers the whole commit or none of it: if one byte anywhere in the commit does not convert, every field stays unconverted. A commit with no header, or with a UTF-8 header, is not converted. Neither is a commit whose label does not convert, such as an unknown or a UTF-16 label. The platform's charset tables differ from git's `iconv` on some bytes of some encodings.
- **Raw bytes.** A byte that no charset names, and that is not part of a UTF-8 sequence, comes back as a lone surrogate, `U+DC00 + byte`. The Latin-1 byte `e9` after `caf` reads as `'caf\uDCE9'`. `charCode - 0xDC00` gives the byte back.
- **Escapes in output.** `TextEncoder` writes `U+FFFD` for a lone surrogate. `JSON.stringify` writes it as a `\u` sequence, which strict parsers refuse. `encodeURIComponent` throws `URIError`. Encode the escapes yourself to get the bytes:

```ts
const bytesOf = (text: string): Uint8Array => {
  const utf8 = new TextEncoder();
  return Uint8Array.from(
    Array.from(text).flatMap((char) => {
      const code = char.charCodeAt(0);
      return code >= 0xdc80 && code <= 0xdcff ? [code - 0xdc00] : [...utf8.encode(char)];
    }),
  );
};
```

For a converted commit, these are the UTF-8 bytes of the converted text, not the bytes stored in the object.

## Examples

```ts
// Last 10 on the current branch (date order, all parents)
const recent = await repo.log({ limit: 10 });

// First-parent spine only
const spine = await repo.log({ order: 'first-parent' });

// Range A..B (commits reachable from B but not from A)
const incoming = await repo.log({ rev: 'feature/x', excluding: ['main'] });

// Grammar selector + time bound
const last = await repo.log({ rev: 'HEAD~20', before: new Date('2026-01-01') });

// Root commits only (commits with no parents, across all reachable history)
const roots = await repo.log({ maxParents: 0 });

// Merge commits only
const merges = await repo.log({ minParents: 2 });
```

## Throws

- `OBJECT_NOT_FOUND` / `INVALID_REF` — `rev` (or an `excluding` entry) does not resolve.
- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_UNKNOWN_VALUE` / `CONFIG_INVALID_ENUM_VALUE` — the diff config git's porcelain loads, the `ui` class: a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`); a `diff.suppressBlankEmpty` or `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`); a `diff.renameLimit` that is not an integer (`CONFIG_BAD_NUMERIC_VALUE`, `value: ''` when valueless); a `diff.renames` outside git's rename grammar (`CONFIG_BAD_BOOLEAN_VALUE`; `copy` / `copies` are accepted); a `diff.algorithm` that is valueless (`CONFIG_MISSING_VALUE`) or names no algorithm (`CONFIG_UNKNOWN_VALUE`); or a `diff.ignoreSubmodules` that is valueless (`CONFIG_MISSING_VALUE`) or not one of `none`, `untracked`, `dirty`, `all` (`CONFIG_INVALID_ENUM_VALUE`). Raced by config line against the eager `core.*` keys, the lower line refused.

## See also

- Primitives: [`walkCommitsByDate`](../primitives/walk-commits-by-date.md), [`walkCommits`](../primitives/walk-commits.md), [`resolveRef`](../primitives/resolve-ref.md)
- Related commands: [`diff`](diff.md), [`revParse`](rev-parse.md), [`reflog`](reflog.md)
