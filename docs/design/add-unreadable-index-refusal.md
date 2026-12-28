# Design — add refuses an index it cannot read

> Brief: `add` takes an index it cannot read for an empty one and writes a new index that holds only the added files, so the next commit deletes every other file. `rm` and `mv` hold the same tolerance and answer with the wrong refusal (backlog 32.125).
> Status: self-reviewed ×2

## Context

```
tracked  d/x  e/z  t      untracked  d/n      git config feature.manyFiles true; git update-index --force-write

git    add d/n            index: d/n d/x e/z t
tsgit  add(['d/n'])       returns {"added":["d/n"]}      index: d/n        the next commit deletes d/x, e/z and t
```

| Piece | Today |
|---|---|
| `readRawIndex` (`src/application/primitives/read-index.ts`) | an absent file gives an empty index; any other fault throws |
| `INDEX_MISSING_CODES`, `readIndexOrEmpty` (`src/application/commands/add.ts:139`, `:2130`) | catch `FILE_NOT_FOUND`, `INVALID_INDEX_HEADER`, `INVALID_INDEX_ENTRY` and go on with no entries |
| `isIndexMissingCode` (`src/application/commands/rm.ts:91`, used at `:122`) | the same three codes |
| `isIndexMissingCode`, `readIndexForMove` (`src/application/commands/mv.ts:81`, `:362`) | the same three codes |
| `readIndexAttributeBlobs` (`src/application/primitives/internal/read-gitattributes.ts:340`) | the same three codes; the comment cites `add` |
| `readSkippedGitignoreIds` (`src/application/primitives/internal/read-gitignore.ts:109`) | the same three codes |

Since `readRawIndex` already answers for an absent file, a caller sees `FILE_NOT_FOUND` only when the file goes away between two calls of the reader.

Rulings that bind: R-226, R-249, R-1035 (`add` refuses under the lock, before any object write), R-1038 (`checkout` takes the lock and reads the index before the pathspec
check), R-1270 (`mv` writes the index only when an entry moved). Doctrine: D-3, D-5, D-6, D-10, D-11.

**Pins.** git 2.56.1, macOS arm64, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, throwaways only. Each row runs on its own copy of
one fixture and compares the outcome, the index bytes, the loose objects, the work tree and `index.lock`. **main** is d372b3dc. **proto** is a scratch copy of
`src` with this design.

## Requirements

1. Only an absent index is an empty one. On any other fault `add`, `rm` and `mv` throw the reader's error, on every route and with every option.
2. A refused call leaves the index bytes as they were, writes no object, starts no filter, does not touch the work tree, and leaves no `index.lock`.
3. When two things are wrong, the one git reports wins.
4. On a readable or absent index the results do not change. One refusal does: `mv` behind a held lock (see "Order of the refusals").

## Design

### Index shapes

| Shape | How it is made |
|---|---|
| many-files | `feature.manyFiles=true`, then `git update-index --force-write` (version 4, no trailer hash) |
| skip-hash | `index.skipHash=true`, then `git update-index --force-write` |
| version-4 | `git update-index --index-version 4` |
| sparse-index | `git sparse-checkout set --cone --sparse-index d` |
| bad-checksum | last trailer byte set to `0xFF` |
| absent | the file moved away |
| zero-bytes, short-header | an empty file; the 5 bytes `DIRC\0` |
| bad-signature, version-5 | the first 4 bytes set to `XXXX`; the version field set to 5 |
| garbage | 56 bytes of text |
| directory | `.git/index` is a directory |
| truncated | the first half of the file |

`add` was run as `add d/n`, `add -f d/n`, `add -A`, `add 'd/*'` and `add --renormalize .`; `rm` with and without `--cached`; `mv` with and without `-n`. `mv -k` and `mv -n -k`
were run on plain, zero-bytes and bad-signature.

| Shape | git | main: `add` | main: `rm`, `mv` | After |
|---|---|---|---|---|
| plain, absent | as documented | as git | as git | unchanged |
| many-files, skip-hash, version-4, sparse-index, bad-checksum | exit 0: reads the index and does the work | **index replaced**, blob written; `renormalize` returns an empty result | `PATHSPEC_NO_MATCH`, `MV_SOURCE_NOT_TRACKED` | refused, index kept (known divergence "index forms") |
| zero-bytes, short-header, bad-signature, version-5, garbage | exit 128 at the read; no object, no lock, same bytes | **index replaced**, blob written; `renormalize` returns an empty result | the same two codes; `mv` with `skipErrors` **returns** | refused, as git |
| directory | exit 128 at the read | `PERMISSION_DENIED` | `PERMISSION_DENIED` | unchanged |
| truncated | erratic: `add d/n` writes the blob, then exits 128 at the index write; `add -A` exits 128; `rm` and `mv` exit 128 as untracked; `status` exits 0 | **index replaced** | the same two codes | refused, no object |

The code that comes out is the one `status` gives today:

| Shape | Error |
|---|---|
| zero-bytes, short-header | `INVALID_INDEX_HEADER`, `file is shorter than the hash trailer` |
| many-files, skip-hash, bad-checksum, bad-signature, version-5, garbage, truncated | `INVALID_INDEX_HEADER`, `index trailer checksum mismatch` |
| version-4 | `INVALID_INDEX_HEADER`, `unsupported version: 4` |
| sparse-index | `INVALID_INDEX_ENTRY`; the reason names a mandatory extension that is not supported in this fixture, and is `empty segment rejected` in the ledger's |
| directory | `PERMISSION_DENIED` |

### Where each route reads the index

```
add      repository, work tree -> config, attributes, sparse patterns -> LOCK -> pathspec, symlink scan, lstat -> READ -> filters, objects, index
         (addLiteralOnly, addByPathspec, renormalizeUnderLock; addAll reads right after the lock)
rm       repository, work tree -> pathspec -> LOCK -> READ -> match, absorb submodules, unlink, index
mv main  repository, work tree -> paths and overlap -> LOCK -> READ -> plan, rename, index
mv new   repository, work tree -> no source? -> LOCK -> READ -> paths and overlap -> plan, rename, index
```

No route writes an object, starts a filter or touches the work tree before the read. A clean filter that leaves a mark confirms it: it ran on main for `add d/n` and
`add 'd/*'`, and does not run in proto. `dryRun` and `skipErrors` act after the read.

### Order of the refusals

Pinned on zero-bytes and bad-signature, which agree on every row. "index" is the refusal at the read.

| Second fault | git | main | After |
|---|---|---|---|
| `add`, `add --renormalize`: empty string, `../x`, `link/z` beyond a symbolic link | that fault | that fault | same |
| `add` with no path | exit 0, "Nothing specified" | `EMPTY_PATHSPEC` (as on a readable index) | same |
| `add`, `add --renormalize`: unmatched `nope`; `add '*.nope'` | index | `PATHSPEC_NO_MATCH` | index |
| `add` of an ignored path | index | **returns**, listed in `ignored` | index |
| `add` with a bad `core.autocrlf` | the config fault | the config fault | same |
| `rm`: no path, empty string, `../x` | that fault | that fault | same |
| `rm`: unmatched, `link/z`, a directory without `-r` | index | `PATHSPEC_NO_MATCH` | index |
| `mv`: missing or untracked source, `link/z`, existing destination, destination beyond a link, `t` to `t`, several sources to a non-directory, missing destination directory | index | the `mv` refusal | index |
| `mv -k` of a tracked file or of a missing one; `mv -n`; `mv -n -k` | index | `-k` **returns**; `-n` gives `MV_SOURCE_NOT_TRACKED` | index |
| `mv`: `../x`, destination `../u`, an empty source or destination, `d` with `d/x`; `mv -k ../x` | index | **`PATHSPEC_OUTSIDE_REPO`, `MV_OVERLAPPING_SOURCES`** | index |
| held `index.lock`: `add` (also with `../x`), `add -A`, `add --renormalize`, `rm`, `mv` | lock | lock | same |
| held `index.lock`, `rm ../x` | outside the repository | the same | same |
| held `index.lock`, `mv ../x u`, **on a readable index too** | lock | **`PATHSPEC_OUTSIDE_REPO`** | lock |
| `git mv` with no source, lock held | usage, exit 129 | `EMPTY_PATHSPEC` | same |
| bare repository, each command | work tree required | the same | same |

So `add` and `rm` need only the narrower catch. `mv` also needs its paths parsed after the read, as git does. Proto agrees with git on every row but `add` with no path,
which is not about the index.

### The change, per file

**`src/application/commands/add.ts`** — drop `INDEX_MISSING_CODES`; `readIndexOrEmpty` keeps its signature:

```ts
} catch (err) {
  // The file went away after the reader saw it: no index yet. Any other fault propagates, or the
  // write that follows would replace an index this library could not read.
  if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') {
    return { entries: [], indexMtime: undefined };
  }
  throw err;
}
```

Its callers, `readExistingEntries` and `renormalizeUnderLock`, do not change. The `finally` around each of them already releases the lock.

**`src/application/commands/rm.ts`** — drop `isIndexMissingCode` and its comment; the catch in `rm` tests `'FILE_NOT_FOUND'`.

**`src/application/commands/mv.ts`** — drop `isIndexMissingCode` and its comment; `readIndexForMove` tests `'FILE_NOT_FOUND'`. `parseRequest` moves below the read:

```ts
type NamedSources = readonly [string, ...string[]];

const namedSources = ([first, ...rest]: ReadonlyArray<string>): NamedSources => {
  if (first === undefined) throw emptyPathspec();
  return [first, ...rest];
};

// in mv
const named = namedSources(sources);
const lock = await acquireIndexLock(ctx);
try {
  const index = await readIndexForMove(ctx);
  const request = parseRequest(named, destination);
```

`parseRequest(sources: ReadonlyArray<string>, destination: string): MvRequest` becomes `parseRequest([first, ...rest]: NamedSources, destination: string): MvRequest`, and loses its
own empty check. The one-line validation of a source becomes `validatedSource(source: string): FilePath`, used for `first` and for `rest`.

**`src/application/primitives/internal/read-gitattributes.ts`** — comment only. It says why the tolerance is right here:

```ts
/** An index that is absent or cannot be read gives no rules: `add` builds this provider before it takes the lock, and its own read refuses later. */
```

No public signature changes, and no error code is added.

### The two rule readers

`readIndexAttributeBlobs` runs for a check-in provider when a `.gitattributes` is not on disk. `readSkippedGitignoreIds` does the same for `.gitignore`. A copy of proto
with both tightened to `FILE_NOT_FOUND` ("tight") shows what that would cost.

**Attributes.** Every command that builds this provider reads the index itself (`add`, `rm`, `mv`, `stash`, `rebase`, `blame` of a work file, the checkout family). `log`, `show`,
`diff`, `range-diff` and `grep` of a revision build another provider, with no index fallback, and `archive` reads attributes from the tree. So no index-free command would start to refuse. Two other
things break. The public primitive `isWorkingTreeDirty`, which compares one file with an id and never reads the index, throws under tight on many-files and on zero-bytes; main
answers, as `git hash-object t` does on both. And `add` loses git's order, since it builds the provider before the lock:

| `add`, unreadable index, no `.gitattributes` | git | proto | tight |
|---|---|---|---|
| lock held, alone or with `../x` | lock | lock | **index** |
| `../x`, `link/z`, empty string | that fault | that fault | **index** |

git, on the commands that do not need the index (zero-bytes and bad-signature, `.gitattributes` tracked but not on disk): `diff A B`, `log -p`, `show`, `format-patch`, `archive`,
`blame <rev>`, `grep <rev>` and `cat-file --filters` exit 0. `diff-tree -p` and `check-attr` exit 128.

**Ignore rules.** One public reader never reads the index itself: `isIgnored`, git's `check-ignore`.

| `isIgnored` | git `check-ignore` | main and proto | tight |
|---|---|---|---|
| many-files, version-4, bad-checksum; `d/n`, no `.gitignore` | answers: not ignored | the same | **refuses** |
| many-files, version-4; `x.log`, the `.gitignore` that ignores it read from a skip-worktree entry | ignored | **not ignored** (index forms) | refuses |
| zero-bytes, bad-signature | exit 128 | answers from the files on disk | refuses |

Tightening corrects the damaged shapes and breaks well-formed repositories: every `isIgnored` call that meets a directory without a `.gitignore` would throw under `feature.manyFiles`. The parser
cannot tell the two apart, since many-files and bad-signature give the same error. The tolerance stays, and the last two rows go in the ledger row "(index forms)", whose fix settles both.

### The reader (folded at the review)

Two faults of `readRawIndex` stood behind the same symptom, in `src/application/primitives/read-index.ts`.

| Shape | Before | Now |
|---|---|---|
| `.git/index` is a link whose target runs through a file | `exists` answered false, so the index read as empty and `add` replaced it; git exits 128 | one `stat`; only `FILE_NOT_FOUND` reads as absent, `NOT_A_DIRECTORY` goes out |
| a read that failed once, on an index that is readable again with the same stat | the rejected parse stayed in the session cache, so every later call threw | the entry is dropped when its parse fails |

### Ledger and docs (documentation phase)

- `docs/known-divergences.md`, "(index forms)" row: the sentence "Every command that reads the index refuses, except `add`, which replaces it (32.125)" becomes "Every command that
  reads the index refuses, and leaves it as it is". The same row gains three facts: an index with a wrong trailer hash is read by git, which checks the hash only in `fsck`, and refused by
  tsgit; git is erratic on a truncated index, where tsgit refuses at the read; `isIgnored` answers from the files on disk alone when it cannot read the index, so it misses the rules of a
  skip-worktree `.gitignore`, and does not refuse a damaged index as `check-ignore` does.
- `docs/use/commands/add.md`, `rm.md`, `mv.md`, "Throws": one line each for `INVALID_INDEX_HEADER` and `INVALID_INDEX_ENTRY` (the index cannot be read, nothing is written). In `add.md` it
  joins the existing `INVALID_INDEX_ENTRY` line. `mv.md` also says that both throw under `skipErrors`, and that a held lock or an unreadable index is reported before a bad path.
- `docs/BACKLOG.md`: strike the row and the entry.
- `reports/api.json` through `npm run docs:json`; at most line numbers should move.

### Commit

`fix(add)!: refuse an index it cannot read instead of replacing it`.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Breaking mark | (a) `fix!` · (b) `fix` | (a) | `add`, and `mv` with `skipErrors`, returned and now throw. Trade-off: returning-call-now-throws -> breaking. Basis: R-1562, D-3, D-6. |
| 2 | Error the three commands surface | (a) the reader's own · (b) a new code for an unreadable index | (a) | `status`, `commit`, `checkout`, `reset`, `merge` and `stash` already give it, and it holds the reason. Trade-off: unreadable-index-error -> reader's-own. Basis: PATTERN(`readIndex` callers), YAGNI. |
| 3 | The `FILE_NOT_FOUND` arm | (a) keep it in the three commands · (b) call `readIndex` bare · (c) one shared helper | (a) | A file gone by the time it is opened is an absent index in git. Two unit tests pin the arm. (b) is shorter but turns that state into an error; (c) is a refactor the fix does not need. Trade-off: index-gone-mid-read -> empty. Basis: brief, R-226. |
| 4 | `mv` parses its paths | (a) after the read · (b) before the lock, as today | (a) | With (b) `mv` reports `../x` where git reports the index or the lock. The locus is the function this change edits. Trade-off: mv-path-check-order -> after-the-index-read. Basis: PIN, R-1038, D-5. |
| 5 | `readIndexAttributeBlobs` | (a) keep the tolerance, correct the comment · (b) tighten it | (a) | (b) makes `add` report the index before a held lock or a bad pathspec, against git, and makes `isWorkingTreeDirty` refuse on a well-formed many-files repository. Trade-off: attribute-fallback-on-unreadable-index -> no-rules. Basis: PIN, R-1035. |
| 6 | `readSkippedGitignoreIds` | (a) keep the tolerance, record `isIgnored` in the ledger · (b) tighten it | (a) | (b) makes `isIgnored` refuse well-formed repositories git answers for. That is a mismatch moved, not a fold, so D-11 has no fix to apply here; the fix is to read the index forms. Trade-off: ignore-fallback-on-unreadable-index -> no-rules. Basis: PIN, R-1170, PRINCIPLE(no scope inflation). |
| 7 | Shapes where git and tsgit still differ | (a) extend the "(index forms)" row · (b) new ledger rows · (c) read them here | (a) | One cause and one locus, `index-parser.ts` and `loadIndex`. (c) is fenced by the brief. Trade-off: unreadable-form-git-reads -> stay-in-ledger. Basis: R-1170, brief. |
| 8 | Home of the interop rows | (a) one new file · (b) each command's own suite | (a) | The shapes and the comparison are shared by the three commands. Trade-off: shared-matrix-rows -> own-file. Basis: R-1462, D-10. |

## Test strategy

**Interop, red first.** New file `test/integration/unreadable-index-refusal-interop.test.ts`, skipped without git and on win32 like its sibling
`add-skip-worktree-interop.test.ts`. From `interop-helpers.ts`: `runGit`, `tryRunGitWithExit`, `GIT_AVAILABLE`. From the sibling, copy the shape of
`twins(setup)`, `looseObjectCount` and `commitAll` (they are local to it). Open tsgit through `createNodeContext({ workDir })`. The seed is the fixture above, with a clean filter that
leaves a mark on `d/n` through `info/attributes`. The snapshot holds the raw index bytes, the loose count, the list of the work tree, the mark and `index.lock`; it is never narrowed. `ls-files`
cannot serve, since git does not read a damaged index either.

| Group | Rows | Red on main |
|---|---|---|
| 1. damaged | zero-bytes, short-header, bad-signature, version-5, garbage × the five `add` forms, `rm`, `rm` cached, `mv`, `mv` with `dryRun`, with `skipErrors`, with both. git exits 128, tsgit throws `INVALID_INDEX_HEADER`, both snapshots are unchanged | yes |
| 2. forms git reads | many-files, skip-hash, version-4, sparse-index, bad-checksum × the same operations. git exits 0; tsgit throws the code `status` throws, its snapshot is unchanged, and `git diff --cached --name-status HEAD` is empty | yes |
| 3. order | each row of the order table, on zero-bytes; the held lock with `mv ../x u` on a readable index too | the "index" rows and that one |
| 4. guards | directory × the same operations (`PERMISSION_DENIED`); absent × `add`, `rm`, `mv`; truncated × the same operations, tsgit side only | truncated only |

Group 2 compares error codes, not reasons, for the sparse index. The directory row is pinned on macOS only: git's message may differ on Linux, so the row compares the exit code.

**Unit.** Run on proto: of the 900 tests in the `add*`, `rm*` and `mv*` unit suites, only the five below fail. The 19 integration suites of the three commands and of the index (977 tests) pass.

| Test | Becomes |
|---|---|
| `add.test.ts:1634`, 50 zero bytes | throws `INVALID_INDEX_HEADER` with its reason; index bytes, object store and lock as before |
| `rm.test.ts:551`, `:570` | throw `INVALID_INDEX_HEADER`, and `INVALID_INDEX_ENTRY` with its offset and reason |
| `mv.test.ts:998`, `:1014` | the same two |

To add:

- `add.test.ts`: `INVALID_INDEX_ENTRY` on the checksum-valid index `rm.test.ts:570` builds; the race where `stat` throws `FILE_NOT_FOUND`, as `rm.test.ts:601` and `mv.test.ts:1041` have it;
  `all`, a glob and `renormalize` on a corrupt index.
- `mv.test.ts`: `skipErrors` and `dryRun` on a corrupt index; `../x`, and two overlapping sources, on a corrupt index give the index error; `../x` behind a held lock gives `RESOURCE_LOCKED`; no source behind a
  held lock gives `EMPTY_PATHSPEC`.

Each assertion checks `.data`, not the class alone. The comments in the two race tests that name `INDEX_MISSING_CODES` and `readIndexMap` go with the symbols.

The tests of the two rule readers stay as they are. `read-gitattributes.test.ts:856` already holds the corrupt-header row. The order rows of group 3 (`add` behind a held lock,
with no `.gitattributes`) keep the attribute tolerance pinned from the outside.

**Properties.** None: no parser, matcher, serializer or codec changes. **Bench.** None: no added work.

### Suggested parts

| Part | Files | First red |
|---|---|---|
| 1. `add` | `add.ts` (`INDEX_MISSING_CODES`, `readIndexOrEmpty`), the comment in `read-gitattributes.ts`, `add.test.ts`, the new interop file with its shapes and its `add` rows | many-files × `add d/n`: the snapshot changed |
| 2. `rm` and `mv` | `rm.ts` (`isIndexMissingCode`, `rm`), `mv.ts` (`isIndexMissingCode`, `readIndexForMove`, `mv`, `parseRequest`), `rm.test.ts`, `mv.test.ts`, the interop rows of both | zero-bytes × `rm t`: `PATHSPEC_NO_MATCH` |

`seedFreshRepo` (`add.test.ts`), `seedRepo` and `expectError` (`rm.test.ts`, `mv.test.ts`), `seedAndStage` (`mv.test.ts`) and `createMemoryContext` cover the unit fixtures.

## Out of scope

- **Reading version 4, skip-hash, the sparse index and the split index, or an index with a wrong trailer hash.** Ledger row "(index forms)"; its own feature.
- **`isIgnored` on an index it cannot read.** Same cause; decision 6.
- **Ignore files with CRLF, and the message bytes of a pick.** The next backlog rows.
- **`add` with no path.** git exits 0 with an advice, tsgit refuses `EMPTY_PATHSPEC`, on any index. It writes nothing, and is documented.
- **Any other change to `add.ts`.** The fix does not need it.
