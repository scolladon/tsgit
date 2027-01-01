# Design — an exclusive create and an atomic rename in the browser

> Brief: with the browser adapter two callers can take the same lock at once, so a staged file is lost (backlog 32.130); and the lock of a reftable is removed while its holder commits (folded by R-1688).
> Status: revised against R-1681 to R-1691, self-reviewed ×3; rows 12 to 18 settled by R-1692 to R-1698

## Context

```
today   A: look ─ free ─────> create ──> write      both return, both think they hold index.lock
        B:   look ─ free ─────> create ──> write    the file of the call that reports success is not staged

after   A: [ look ─ free ─> create ─> write ]
        B:            waits                  [ look ─ taken ]  FILE_EXISTS -> RESOURCE_LOCKED

today   rename:  read a.lock ─> write a ─> remove a.lock     a crash or a contender fits between the steps
after   rename:  move a.lock onto a                          one step
```

| Piece | Today |
|---|---|
| `BrowserFileSystem/writeExclusive` (`src/adapters/browser/browser-file-system.ts:94`) | `walkToParent` → `assertDoesNotExist` → `getFileHandle(leaf, { create: true })` → `createWritable`, `write`, `close` |
| `assertDoesNotExist` (same file, L430) | not found: free; a file or a directory: `FILE_EXISTS`; anything else is thrown again |
| `writeExclusive` in `src/ports/file-system.ts:118` | "Fails with FILE_EXISTS if anything already occupies `path`" |
| Node, memory | `O_EXCL`; synchronous. Both hold |
| `BrowserFileSystem/rename` (same file, L262) | `read(src)`, `write(dst)`, `rm(src)`. `atomicRename` is absent for that reason |
| `breakStaleLockIfProvable` (`src/application/primitives/reftable-transaction.ts:210`) | runs where `atomicRename` is absent: in the browser only |
| Callers | every lock, and the writers of loose objects, packs and temporary files |

Rulings that bind: R-226, R-705 (`atomicRename` is optional), R-814 (Playwright pin), R-816 (a directory at the target is `PERMISSION_DENIED`), R-823, R-888 and R-1517 (no `createSyncAccessHandle`), R-1641 (config queue). Doctrine: D-3, D-5, D-11, D-12, D-14.

**R-1650 is superseded by this change.** It kept the look-then-create and left the exclusive create to a change of its own. This is that change, so replacing it re-opens nothing.

**Pins.** Chromium 151, Firefox 153, WebKit 26.5: the builds of Playwright 1.62.1, on macOS arm64. Node 22.22.3, git 2.56.1. **today** is e3902c59. **proto** replaces the method in the page, on the built library. **built** is this design written in a throwaway copy of the tree and built with the repository's own rollup configuration. Playwright's default WebKit context refuses `getDirectory()`; a persistent context has it, and every WebKit number comes from one.

## Requirements

1. Of any number of `writeExclusive` calls on one free path, one creates the file and the others get `FILE_EXISTS`: in one object, two objects, two pages, a page and a worker.
2. A caller refused with `FILE_EXISTS` by a call in flight finds the whole file, not an empty one.
3. Two different files do not wait for each other.
4. Where the guarantee cannot be given, the call refuses. It never falls back in silence.
5. No adapter option or export is added. No caller of `writeExclusive` changes.
6. `rename` and `atomicRename` move a file in one step: a reader finds the old file or the new one, never neither and never a half, and a tab that closes leaves no second copy.
7. A directory at the target is refused with `PERMISSION_DENIED` and keeps what it holds, in every engine.
8. A read that meets a rename returns one of the two files. It does not reject.
9. A reftable lock is never removed while its holder commits, and a call whose ref is written does not throw.

## Design

### The loss, pinned again

Three runs of 20 rounds per shape, so 60 rounds per cell. The first four rows count "both succeed". The last three count rounds where a file whose `add` returned is not staged.

| Shape | Chromium today | Firefox today | WebKit today | proto, each engine |
|---|---|---|---|---|
| `writeExclusive` ×2, one object | 60 | 60 | 60 | 0 |
| two objects, one of them on a sub-directory handle | 60 | 60 | 58 | 0 |
| two pages | 60 | 60 | 57 | 0 |
| a page and a worker | 54 | 50 | 39 | 0 |
| `add` ×2, one repository object | 60 | 56 | 60 | 0 |
| `add` ×10, one repository object | 59 | 58 | 54 | 0 |
| one `add` in each of two pages | 38 | 43 | 28 | 0 |

- Today the other calls mostly throw `FILE_NOT_FOUND`. In proto every one is `RESOURCE_LOCKED`, and exactly one call returns.
- Node, same `add` shapes: one call returns, the others are `RESOURCE_LOCKED`, its file is staged: 120 of 120 rounds.

git with a held `index.lock`:

| Row | git 2.56.1 |
|---|---|
| G1 `git add f1` | exit 128, `fatal: Unable to create '<repo>/.git/index.lock': File exists.`, then `Another git process seems to be running in this repository, or the lock file may be stale`; index unchanged to the byte; the lock stays |
| G2 two `git add` at once, 3 of 3 | one exits 0 and its file is staged; the other exits 128 as in G1 |
| G3 a lock dated 2000 | refused as in G1, never broken |

The other locks, two repository objects on one page, 10 rounds per run. Rounds with a write lost after it was reported:

| Lock | Chromium today | Firefox today | WebKit today | proto |
|---|---|---|---|---|
| config, 40 `config.set` | 20 of 20 | 16 of 20 | 9 of 10 | 0 of 20 each |
| `tables.list.lock`, 10 `tag.create` | 20 of 20, two of them leave a stack that reads `INVALID_REFTABLE` | 19 of 20 | 7 of 10 | 0 of 20 each; see "The reftable defect" |
| one ref, `tag.create` ×2 | not counted | 0 of 20; the second call is `REF_LOCKED` or `FILE_NOT_FOUND` | 0 of 10; the same | 0; always `REF_LOCKED` |

In proto some config calls in Firefox outlast the one-second wait and are refused, which they report. `packed-refs.lock` (two `tag.delete`) lost nothing before or after. `shallow.lock` takes the same call and was not run on its own.

### What makes the create exclusive

Two-page rounds of 60. The candidates were run, not argued.

| Candidate | Chromium: both succeed / staged file lost | Firefox | Two calls | Two objects | Two tabs, a worker |
|---|---|---|---|---|---|
| Web Locks | 0 / 0 | 0 / 0 | yes | yes | yes |
| a queue in the realm | 58 / 51 | 60 / 47 | yes | yes, when shared by the module | **no** |
| `createWritable({ mode: 'exclusive' })` | 0 / 0; the loser gets `NoModificationAllowedError` | 60 / 54: the option is ignored | Chromium only | Chromium only | Chromium only |
| a temporary file, then `move()` | 2 / 4 | 55 / 52 | no | no | no |

- `move()` replaces an existing target in the three engines, so it refuses nothing.
- `mode: 'exclusive'` guards the writing of a file that exists, not its creation. WebKit ignores it too.
- Only Web Locks hold in every engine and across tabs.

### The span: the whole write

Two calls write one 64 KB file at once. What the refused one reads next:

| Lock held for | Chromium | Firefox | WebKit |
|---|---|---|---|
| the look and the create | 0 bytes, 60 of 60 | 0 bytes, 47 of 60 | whole, 60 of 60 |
| the whole write | whole, 60 of 60 | whole, 60 of 60 | whole, 60 of 60 |

The same through the library: one object, `writeObject` of one 4 MB blob twice at once, then each call reads it back. Rounds of 60 where a read fails:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| today | 46 | 8 | 32 |
| lock on the look and the create | **60** (`DECOMPRESS_FAILED`) | **60** | 0 |
| lock on the whole write | 0 | 0 | 0 |

A short span would make the default path worse than today: `writeObject` reads `FILE_EXISTS` as "the object is there". `writeOrKeepArtifact` would compare a pack with an empty file. So the lock covers the look, the create, the write and the `close`.

### The name of the lock

```
tsgit:create:<leaf, folded>         objects/ab/cdef…  ->  tsgit:create:CDEF…
                                    .git/index.lock   ->  tsgit:create:INDEX.LOCK
```

| Name | Right for two handles of one directory | Cost, 300 loose writes, 8 at a time, against today |
|---|---|---|
| one per origin | yes | Chromium 1.82, Firefox 1.16, WebKit 1.75: every write of the origin waits for every other |
| the path from the OPFS root, by `resolve()` | yes | one more call per write, or a cached identity per adapter |
| **the leaf name** | yes: one file has one leaf name, whatever handle leads to it | Chromium 1.00, Firefox 0.97, WebKit 1.34; 1.05, 1.08 and 1.06 in the longer series under "Cost" |

What a handle tells, same in the three engines: the root's `name` is `''`; `root.resolve(sub)` gives `['a', 'b']`; a sub-directory handle cannot give its own path; `isSameEntry` compares two handles, so it cannot make a name.

Two repositories of one origin share `INDEX.LOCK`. They never refuse each other: the second waits for the first's write, an empty file, then creates its own. Loose objects have distinct leaves and do not wait.

**The fold.** OPFS keeps `Foo.lock` and `foo.lock` apart in Chromium and Firefox. In WebKit on macOS they are one file, and so are `é` composed and decomposed. With the exact leaf as the name, `Foo.lock` beside `foo.lock` both succeed there, 60 of 60; folded, 0 of 60.

```ts
leaf.normalize('NFD').toLowerCase().toUpperCase()
```

Checked against APFS, the store under WebKit: every code point to U+1FFFE that has a case or a normal form, Hangul syllables aside, each with its variants. 5,512 pairs are one file, and the fold joins all of them. `normalize('NFD').toLowerCase()` misses 164 (`µ` and `μ`, `s` and `ſ`); `normalize('NFD').toUpperCase()` misses 3 (`ß` and `ẞ`). Joining two names that are two files costs a wait, never a refusal.

The prefix is needed: a lock name that starts with `-` is refused by the API. Two tsgit versions on one origin exclude each other only while both use the same name, so it does not change later without reason.

### The code

New file `src/adapters/browser/create-lock.ts`:

```ts
/// <reference lib="dom" />
const LOCK_NAME_PREFIX = 'tsgit:create:';

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
const lockNameOf = (leaf: string): string =>
  LOCK_NAME_PREFIX + leaf.normalize('NFD').toLowerCase().toUpperCase();

/** Runs `create` while no other tab, worker or adapter of this origin creates a file of that name. */
export const underCreateLock = async <T>(leaf: string, create: () => Promise<T>): Promise<T> => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation('writeExclusive', NO_WEB_LOCKS);
  return locks.request(lockNameOf(leaf), create);
};
```

`writeExclusive` keeps its signature:

```ts
const dir = await this.walkToParent(segments, true, path);
const leaf = leafSegment(segments, path);
await underCreateLock(leaf, () => this.createFile(dir, leaf, path, data));
```

`createFile` is today's tail: `assertDoesNotExist`, `getFileHandle`, `createWritable`, `write`, `close`.

- **No deadlock.** `createFile` calls handles only. It takes no other lock.
- **Refusals about the path come first**, outside the lock: the root, `..`, a file in the way.
- **A rejection of `createFile` comes out of `request` as it is**, `FILE_EXISTS` and its `path` included.

### Where Web Locks are missing

| | `createWritable` | Web Locks | Source |
|---|---|---|---|
| Chrome | 86 | 69 | MDN browser-compat-data |
| Firefox | 111 | 96 | same |
| Safari | 26 | 15.4 | same |
| the three Playwright engines, page and worker | yes | yes | probe |
| the three, `http://` page that is not localhost | no, and no `navigator.storage` | no | probe |
| the three, sandboxed frame without an origin | `getDirectory()` rejects `SecurityError` | `request` rejects `SecurityError` | probe |

Every browser that can write with this adapter has Web Locks. Only a stand-in lacks them: a hand-made directory handle under Node 22.

| Option | What stays unguarded |
|---|---|
| **refuse**: `UNSUPPORTED_OPERATION`, `operation: 'writeExclusive'`, `reason: 'the browser has no Web Locks'` | nothing |
| a queue in the realm | other tabs and workers, in silence; a second mechanism no browser would reach |
| the look-then-create of today | everything |

Refuse. The parent directories are made before the refusal and stay.

### What the second caller sees

`FILE_EXISTS` with the path asked, as from Node.

| Caller | On `FILE_EXISTS` | After this change |
|---|---|---|
| `index-lock.ts`, `acquireIndexLock` | `RESOURCE_LOCKED`, with the age of the lock | right |
| `index-lock.ts`, `acquireOptionalIndexLock` | goes on without writing | right |
| `atomic-write.ts` (refs, `packed-refs`, sparse patterns, commit-graph) | `REF_LOCKED` or `RESOURCE_LOCKED` | right |
| `config-lock.ts`, through `tryCreateLock` | waits, then `RESOURCE_LOCKED` | right across objects and tabs; the queue of R-1641 stays, for it is about speed and order |
| `reftable-transaction.ts` | retries for 100 ms, then `REFTABLE_LOCKED`; can break a live lock | right: the recovery goes, see "The reftable recovery" |
| `shallow-file.ts`, `cruft-pack-lifecycle.ts` | passes `FILE_EXISTS` on | as on Node |
| `write-object.ts` | the object is there: returns its id | right: the object is whole |
| `write-pack-artifacts.ts` | compares the bytes, keeps the same ones | right: the file is whole |
| `fetch-pack.ts`, `stage-temp-file.ts`, the temporary tables | draw another name | right |
| `git-dir-undo.ts` (`clone`) | the directory is taken | right |

No option, export, type or error code is added. Calls that both returned now refuse one of the two, so the commit is breaking: `fix(browser)!:` (R-1687). The rename does not change that reading. A member that was absent is present, which breaks no compiled caller, and the mark is there already.

### A tab that closes

A page took the Web Lock, created `index.lock`, began to write and was closed.

| | Chromium | Firefox | git, killed |
|---|---|---|---|
| the Web Lock | given to the next page 3 ms after the close | 15 ms after | none |
| `index.lock` | stays, 0 bytes | stays, 0 bytes | stays |
| the next `add` | `RESOURCE_LOCKED` until the file is removed, or `breakStaleLockMs` | same | G1, G3 |

Nothing of the Web Lock outlives the page, and the file left behind refuses as git's does. A page that is suspended during its write makes the callers of that leaf name wait until it resumes or closes.

A tab closed at a random moment of a loop of renames of 256 KB files. Closes that left both the source and the target with the same bytes, which is a lock stranded after its commit:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| today, a copy | 9 of 40 | 6 of 40 | 8 of 40 |
| `move()` | 0 of 40 | 0 of 40 | 0 of 60, built |

The target was whole in every close.

### Cost

300 files of 400 bytes in `objects/xx/`, then one `add` of 200 files. 9 rounds, today and proto in turn, medians, on a machine that was not idle.

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 300 in a row | 263 → 309 ms (1.17) | 795 → 871 (1.10) | 218 → 241 (1.11) |
| 300, 8 at a time | 166 → 174 (1.05) | 689 → 743 (1.08) | 144 → 152 (1.06) |
| 300, 32 at a time | 169 → 172 (1.02) | 686 → 737 (1.07) | 147 → 142 (0.97) |
| `add` of 200 files | 177 → 183 (1.03) | 662 → 660 (1.00) | 220 → 211 (0.96) |
| 300 bare `locks.request` | 9 ms | 10 ms | 16 ms |

About 0.03 to 0.15 ms per object. An earlier series of 5 rounds had Chromium in a row at 1.04 and WebKit at 1.25, 8 at a time at 1.34: the spread is that wide. The `add` the user sees does not move.

The rename gets cheaper. Milliseconds per rename onto an existing file, medians of 7 series:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 200 bytes | 1.08 → 0.36 | 3.56 → 1.71 | 1.42 → 0.35 |
| 4 MB | 7.05 → 0.39 | 7.14 → 1.75 | 4.61 → 0.49 |

### The reftable defect, verified before the fold

```
holder      write tables.list ─────────────> remove tables.list.lock   FILE_NOT_FOUND
contender          lock body == tables.list: "stale" -> removes it
```

`commitListBody` writes `tables.list`, then removes the lock, where `atomicRename` is absent. A contender that looks between the two takes a live commit for a crash. 10 `tag.create` at once over two objects, exclusive create in place, 3 runs of 20 rounds:

| Rounds of 60 | Chromium | Firefox | WebKit |
|---|---|---|---|
| a call throws `FILE_NOT_FOUND` or `NotFoundError` and its tag **is** written | 0 | 50 | 26 |
| a call throws the same and its tag is not written | 0 | 12 | 2 |
| a reported write is lost | 0 | 0 | 0 |

**It can also lose the stack.** The holder's late removal takes the lock of the next writer, so a third one enters while the second works. Driven step by step on the memory adapter without `atomicRename`:

| | Three calls report | The stack afterwards |
|---|---|---|
| the recovery | ok, ok, ok | **unreadable**, `INVALID_REFTABLE`: the second commit names tables the third one merged and removed |
| `atomicRename` | ok, ok, `REFTABLE_LOCKED` | both reported refs are there |

No browser round ended that way. The move closes it by construction: the commit consumes the lock, and nothing removes it afterwards.

**Class: confirmed.** The code is the one of main, where lost writes hide it. Impact: wrong errors on the default path of a reftable repository with two writers, and a lost stack in a narrower order.

git 2.56.1, a repository made with `--ref-format=reftable`, 10 `git tag` at once, 3 runs each:

| Row | `reftable.lockTimeout` | Result |
|---|---|---|
| G4 | default, `5000`, `-1` | ten exits 0, ten tags, no lock left, 3 of 3 each |
| G5 | `0` | 6 of 10 exit 128, `fatal: cannot lock references`; the 4 tags of the other calls exist, 3 of 3 |
| G6 | a held lock, empty or with the bytes of `tables.list` | exit 128, `fatal: cannot lock references`, after about 13 ms (`0`), 130 to 160 ms (default), 1,130 to 1,180 ms (`1000`); `tables.list` unchanged; the lock stays |

git never breaks the lock, whatever it holds.

### `move()` as a rename

`handle.move(directory, name)`, on a file handle of OPFS, page and worker alike. The form with one argument is a `TypeError` in WebKit, so it is not used.

| Case | Chromium | Firefox | WebKit | The adapter |
|---|---|---|---|---|
| same directory; another directory | moved | moved | moved | moved |
| a file at the target | replaced | replaced | replaced | replaced |
| **an empty directory at the target** | `InvalidModificationError` | **the directory is replaced** | **the file goes inside it** | `PERMISSION_DENIED`, `dst` |
| **a directory with files at the target** | `InvalidModificationError` | **replaced: its files are lost** | the file goes inside, and replaces one of its own name | `PERMISSION_DENIED`, `dst` |
| no source | `NotFoundError` | `NotFoundError` | `UnknownError` | `FILE_NOT_FOUND`, `src` |
| source equal to target | no-op | no-op | no-op | no-op |
| the target directory is gone | `NotFoundError` | `UnknownError` | `UnknownError` | the walk makes it; gone after the walk: as the engine says |
| another writer has the source or the target open | `NoModificationAllowedError` | same | moved; the late writer wins | `PERMISSION_DENIED`, `dst` |
| modification time | kept | kept | kept | kept |

What a second and a third tab see while one tab replaces a 4 KB file, 3 runs of 5 s:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| renames | 8,467 | 2,315 | 6,035 |
| looks that did not find the name | 0 of 144,112 | 0 of 33,786 | 0 of 85,124 |
| reads that returned a half, an empty or a mixed file | 0 | 0 | 0; **584 of 16,199 empty today** |

So the move is atomic for the name and for the bytes in the three engines. That is what `atomicRename` asks (R-823). WebKit's copy is not: there today a `config.get` beside a `config.set` returned no value, and `revParse` beside a forced `tag.create` gave `OBJECT_NOT_FOUND`, 8 of 289.

### The rename in the adapter

New file `src/adapters/browser/move-file.ts`. TypeScript's DOM library does not declare `move`, so the module declares the one member it needs:

```ts
interface MovableFileHandle {
  readonly move?: (directory: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

const moveRefusal = (err: unknown, src: string, dst: string): unknown => {
  const name = rejectionName(err);
  if (name === 'NotFoundError') return fileNotFound(src);
  return TARGET_REFUSALS.has(name) ? permissionDenied(dst) : err;
};
```

`TARGET_REFUSALS` holds `InvalidModificationError` and `NoModificationAllowedError`. In `browser-file-system.ts`:

```ts
rename = async (src: string, dst: string): Promise<void> => {
  const handle = await this.resolveFileHandle(src, false);
  const segments = this.splitPath(dst);
  const directory = await this.walkToParent(segments, true, dst);
  const leaf = leafSegment(segments, dst);
  if ((await occupantOf(directory, leaf)) === 'directory') throw permissionDenied(dst);
  await moveFile(handle, { directory, leaf }, { src, dst });
};

atomicRename = async (src: string, dst: string): Promise<void> => {
  await this.rename(src, dst);
};
```

- **`rename` itself moves.** Every other lock commits through `rename`: refs, `index.lock`, config, `shallow.lock`, sparse patterns. Their crash window closes only there. `atomicRename` delegates, as in `memory-file-system.ts:354`.
- **The look keeps the directory.** Firefox would destroy it. The look and the move are two steps, so a directory made between them by another tab still meets what the engine does. `branch.create x` against `branch.create x/y` from two tabs, 60 rounds per engine: no reported branch lost, before or after.
- **`occupantOf(directory, leaf)`** answers `'file'`, `'directory'` or `'none'` and passes any other rejection on. It replaces `assertDoesNotExist`, whose two questions were the same look.
- **The source is looked up first**, so `FILE_NOT_FOUND` does not depend on how an engine names a missing source.
- **An unknown rejection goes out as it is.** Callers read `FILE_NOT_FOUND` as "nothing there", so a fault must not take that name.
- **The directory-handle cache is not touched.** It holds directories. The source is a file, and the target is not a directory: no cached key is either path or lies under it. Today's invalidation came with `rm`.
- **Both are arrow properties**, as in the memory and Node adapters. `write-pack-artifacts.ts:304` calls the member unbound. With `unsafeRawAdapters: true`, `maintenance({ tasks: ['gc'] })` in the browser throws `Cannot read properties of undefined (reading 'read')` on main; bound, it runs.

**Where a handle has no `move`:** `UNSUPPORTED_OPERATION`, `operation: 'rename'`, `reason: 'the browser cannot move a file'`, and nothing is written. `move` came with Chrome 102, Firefox 111 and Safari 15.2 (MDN browser-compat-data): every version the docs name has it. `renameDirectory` stays absent: Chromium moves no directory.

### A read that meets a rename

A `File` stops being readable once its file is replaced or removed.

| After `getFile()`, the file is | Chromium | Firefox | WebKit |
|---|---|---|---|
| replaced by `move()` | `NotReadableError` | `AbortError` | the new bytes |
| removed | `NotFoundError` | `AbortError` | `NotFoundError`; a `slice` reads as **empty** |
| removed during `getFile()` | `NotFoundError` | `NotFoundError` | `NotFoundError`, or **a `File` of 0 bytes**, 659 of 3,045 looks |

A tab that reads while another writes, through the library, two runs of 3 s:

| Reads that throw a raw `DOMException` | Chromium | Firefox | WebKit |
|---|---|---|---|
| `status` beside `add`, today → move alone | 5 of 625 → 5 of 612 | 0 → 0 of 207 | 0 → 0 |
| `revParse` beside `tag.create`, today → move alone | 29 of 1,270 → 34 of 1,323 | **0 of 129 → 2 of 88** | 0 → 0 of 379 |
| the four shapes, built | 0 | 0 | 0 |

The move alone would bring Firefox a failure it does not have. Chromium has it on main, in `add` too: 68 of 1,088. So the reads are part of the cure:

```ts
private async readWhileItChanges(path: string, pick: (file: File) => Blob): Promise<Uint8Array> {
  let previous: File | undefined;
  while (true) {
    const file = await this.openFile(path);
    const read = await readWhole(pick(file));
    if (read.complete) return read.bytes;
    if (previous !== undefined && isSameVersion(previous, file)) throw read.cause;
    previous = file;
  }
}
```

- `readWhole` gives the bytes, or the cause when the read rejects or comes back shorter than the blob.
- **No count of attempts.** Each new look answers a file that changed, so a writer made progress. Two looks in a row at one unchanged file that does not read are a fault, and its own error goes out. `isSameVersion` compares the date and the size.
- `openFile` is the lookup and `getFile()`. A `NotFoundError` of `getFile()` is `FILE_NOT_FOUND`. An empty `File` is looked up once more, for WebKit gives one for a removed file.
- `read` and `readSlice` go through it; `readUtf8` decodes what `read` returns; `stat` takes its `File` from `openFile`.

### The reftable recovery

With the member present the lock body is written under the lock and moved, as git does, and the recovery does not run. Two things were left behind it.

**A table removed by another writer's compaction.** With the move alone, 10 tags at once still gave a false error in 5 of 60 rounds in Chromium and 2 of 60 in WebKit. The trace names `probeStackSizes` (L302), in both engines: after the commit, and outside the lock, it lists the tables and sizes each. Another writer's compaction removes one in between, and the `FILE_NOT_FOUND` fails a call whose ref is written. The code is the same on every adapter. Node did not hit it in 720 writes by 6 processes. git exits 0 (G4). The cure: a table gone under the probe means the stack is outdated, and this pass stops, as every other abort of the compaction does.

**Who still reaches the degraded path.** No adapter of this repository. A consumer's own adapter does, for the member stays optional (R-705). There the recovery can lose the stack, as the table above shows. Git has no such recovery (G6). The design removes it, and the commit becomes:

```ts
await ctx.fs.write(lockPath, body);
const rename = ctx.fs.atomicRename ?? ctx.fs.rename;
await rename(lockPath, tablesListPath(gitDir));
```

That is the rule `renameIntoPlace` already follows in `write-pack-artifacts.ts`. What stays for such an adapter: a crash between the steps of its own `rename` leaves the lock, and the next write is `REFTABLE_LOCKED` with the path, as from git. It is written in the doc of `atomicRename` and in the module comment. R-705 asked for the recovery, and the owner ruled its removal: R-1697.

**The same shape with the whole design, built**, 5 runs of 20 rounds:

| Rounds of 100 | Chromium | Firefox | WebKit |
|---|---|---|---|
| a false error, or any error but `REFTABLE_LOCKED` | 0 | 0 | 0 |
| a reported write is lost; a lock left | 0 | 0 | 0 |
| a call refused with `REFTABLE_LOCKED`, its tag not written | 79 | 100 | 100 |

Ten commits outlast the 100 ms budget in a browser, where git's ten fit in it. The refusal is right and names the lock.

| Other consumer | After this change |
|---|---|
| `write-pack-artifacts.ts`, `renameIntoPlace` | takes `atomicRename`; a pack is never seen half written under its name |
| `atomic-write.ts:46`, `:121`, `index-lock.ts:330`, `shallow-file.ts:107` | the commit of each lock is one step |
| `fetch-pack.ts:375`, `ref-store.ts:1952`, `worktree.ts:374` | the same call; a directory source is still `FILE_NOT_FOUND` in the browser |
| `wrap-fs-validator.ts:248` | wraps the member: it is there when the repository opens |

### Found while planning

Planning ran the rows against the built library, with parts 1 to 3 in the page. It corrected this design in seven places.

| Where | The design said | What ships |
|---|---|---|
| the read loop | give up when the second look has the same date and size, without reading it | read every look; give up only after two failed reads of one unchanged file. Two writes of one size in one millisecond look unchanged: in Chromium the first loop rejected 5, 5 and 7 reads of 200 renames in three runs, the second none in 12. R-1696 holds as written |
| the row "one page renames, another reads" | with the rename | with the reads: it is red in Chromium before them, in 19 runs of 19, and green after. In Firefox it is a guard |
| the row "a file replaces a file" | red against the copy | the copy passes it. The row also asserts that the target keeps the date of the source, which `move()` does and the copy does not |
| the reftable row | a repository built in Node and passed to the page; with the recovery removal | an empty `tables.list` written in the page is enough, and each `tag.create` names its `target`. It goes with the compaction probe: since the rename the browser has `atomicRename` and no longer reaches the recovery |
| the unit rows that pin the recovery | two | four: the unreadable lock body goes too, and "the lock body differs" joins the new table |
| the comments that go stale | the port, the module comment, `renameIntoPlace` | also `wrap-fs-validator.ts`, `working-tree.ts`, the doc of `releaseLocksReverse` and two step titles of the spec |
| `underCreateLock` | generic over what `create` returns | returns nothing: its one caller does |

### Docs, size

| File | Change |
|---|---|
| `docs/understand/security.md`, "Browser limit" | rewritten: the create is exclusive in an origin, through Web Locks; a closed tab leaves the lock file only when it closes before the commit, for the rename is one step |
| `docs/get-started/browser.md` | Web Locks and `move()` beside OPFS in the prerequisites; Chrome 102 and Firefox 111 stay, for both have them; Safari 26, not 17.4, for `createWritable` came with 26; two tabs on one repository: the second write is refused |
| `docs/use/errors.md` | `UNSUPPORTED_OPERATION`, `operation: 'writeExclusive'` and `operation: 'rename'` |
| `docs/known-divergences.md` | none opened, none closed: the ledger names neither defect |
| `src/ports/file-system.ts`, doc of `writeExclusive` | one obligation added: calls at once on one path, from any context that shares the store, leave one winner, and a refused call finds the file as the winner wrote it, **in the browser adapter**; Node creates, then writes |
| `src/ports/file-system.ts`, doc of `rename` | the browser moves a file in one step; the sentence on the emulation goes; a directory source and a directory destination keep their codes |
| `src/ports/file-system.ts`, doc of `atomicRename` | the three adapters provide it; optional for a consumer's adapter, whose locks then commit through `rename` and may stay after a crash |
| `src/application/primitives/reftable-transaction.ts`, module comment | "The degraded path" and "Stale-lock recovery" go; one sentence says what an adapter without the member gets |
| `src/application/primitives/internal/write-pack-artifacts.ts`, `renameIntoPlace` | its comment no longer names OPFS |
| `docs/RULINGS.md` | the new ruling names R-1650 as superseded |
| `reports/api.json` | regenerated |

Measured on the built copy with `size-limit`: the browser bundle goes from 415,106 to 415,479 bytes gzipped, against a cap of 415,300. So the raise is certain, in its own `chore(size)` commit. The comments of the port ship in every declaration file: `check:tarball` may need the same.

Raised after the last part, on a clean build:

| Cap | Before | Measured | After |
|---|---|---|---|
| `.size-limit.json`, "Browser bundle (no-build)" | 415.3 kB | 415,504 bytes | 415.6 kB |
| `.size-limit.json`, "Full library" | 476.5 kB | 476,585 bytes | 476.7 kB |
| `tooling/verify-tarball.sh`, `SIZE_CAP` | 1689 KiB | 1,730,007 bytes | 1690 KiB |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What makes the create exclusive | (a) Web Locks · (b) a queue in the realm · (c) `createWritable({ mode: 'exclusive' })` or `move()` | (a) | **Settled: R-1681.** |
| 2 | Span of the lock | (a) the whole write · (b) the look and the create | (a) | **Settled: R-1682.** |
| 3 | Name of the lock | (a) the leaf name · (b) one per origin · (c) the path from the OPFS root | (a) | **Settled: R-1683.** |
| 4 | Two spellings of one file | (a) fold the leaf · (b) the exact leaf | (a) | **Settled: R-1684.** |
| 5 | No Web Locks | (a) refuse, `UNSUPPORTED_OPERATION` · (b) a queue in the realm · (c) look, then create, documented | (a) | **Settled: R-1685.** |
| 6 | Error of the second caller | (a) `FILE_EXISTS`, each caller maps it as today · (b) a code of its own | (a) | **Settled: R-1686.** |
| 7 | Breaking mark | (a) `!` · (b) plain fix | (a) | **Settled: R-1687.** |
| 8 | The reftable recovery that breaks a live lock | (a) its own change, ledger row · (b) fold an `atomicRename` over `move()` | (b) | **Settled: R-1688**, against the first recommendation. |
| 9 | Gate on the cost | (a) a row that proves two leaves do not wait, no bench · (b) a browser bench pair | (a) | **Settled: R-1689.** |
| 10 | Cross-adapter parity row | (a) none · (b) a scenario with two `add` at once | (a) | **Settled: R-1690.** |
| 11 | Home of the lock | (a) `src/adapters/browser/create-lock.ts` · (b) inside `browser-file-system.ts` | (a) | **Settled: R-1691.** |
| 12 | What moves | (a) `rename` moves and `atomicRename` delegates to it · (b) `atomicRename` alone moves, `rename` stays a copy | (a) | **Settled: R-1692.** Under (b) refs, index, config and shallow keep the crash window that R-1688 closes: a closed tab left both copies 23 times of 120. WebKit's copy also serves empty reads. Level: contract. Trade-off: rename-in-one-step -> both-members. Basis: R-1688, PATTERN(src/adapters/memory/memory-file-system.ts). |
| 13 | A handle without `move` | (a) refuse, `UNSUPPORTED_OPERATION`, `operation: 'rename'` · (b) keep the copy and leave the member out | (a) | **Settled: R-1693.** Every version the docs name has `move`, so (b) is code only a stand-in reaches, and it brings the crash window back in silence. Level: contract. Trade-off: missing-move -> refuse. Basis: R-1685, the same question for Web Locks; YAGNI; a clear refusal beats a silent wrong result. |
| 14 | A directory at the target | (a) look, then move · (b) leave it to `move()` | (a) | **Settled: R-1694.** Under (b) Firefox deletes the directory with its files and WebKit puts the file inside. Level: story. Trade-off: directory-at-move-target -> look-first. Basis: R-816; data loss first. |
| 15 | Codes of a refused `move()` | (a) a target the engine will not modify is `PERMISSION_DENIED` with `dst`, a source gone is `FILE_NOT_FOUND`, the rest goes out as it is · (b) everything is `FILE_NOT_FOUND`, as the walks do | (a) | **Settled: R-1695.** Callers read `FILE_NOT_FOUND` as "nothing there", so (b) would hide a fault. Level: contract. Trade-off: move-rejection-code -> by-cause. Basis: R-816, PATTERN(src/adapters/node/node-file-system.ts) for `EPERM`; no swallowed exception. |
| 16 | Reads that meet a rename | (a) fold: look again while the file changes · (b) leave them, ledger row | (a) | **Settled: R-1696.** The move alone makes `revParse` fail in Firefox, 2 of 88, where the copy never did. Chromium fails on main. Level: story. Trade-off: divergence-in-edited-seam -> fold. Basis: D-5, D-11, R-1608, R-1670. |
| 17 | The reftable recovery, for an adapter without the member | (a) remove it; the commit goes through `atomicRename ?? rename` · (b) keep it, documented | (a) | **Settled: R-1697.** No adapter here reaches it. For a consumer's own adapter it can leave the stack unreadable after three calls that reported success. Under (a) a crash strands the lock and the next write is refused, as git does (G6). Level: story. ASK(a\|b): case (a): R-705, ratified against its design's recommendation, asked for the recovery where the member is absent, because a browser has no shell to remove a lock. The browser no longer needs it, and the recovery is now proven to lose data. |
| 18 | The compaction probe that meets a removed table | (a) fold: this pass stops · (b) its own change | (a) | **Settled: R-1698.** Without it R-1688 is not met: 5 of 60 rounds in Chromium and 2 in WebKit still throw for a ref that is written. Level: story. Trade-off: divergence-in-edited-seam -> fold. Basis: REFERENCE(G4), D-5, D-11, R-1688. |

## Test strategy

Neither coverage nor mutation testing includes `src/adapters/browser/`. Each row below was chosen by the change that turns it red. The rows of `reftable-transaction.ts` are under both.

**Unit** — `test/unit/adapters/browser/browser-file-system.test.ts`, with two doubles: a directory whose entries appear on create, and a lock manager that runs the callbacks of one name in turn and refuses a name that starts with `-`. Node 22 has no `navigator.locks`, so `vi.stubGlobal('navigator', …)`.

| Row | Turns red when |
|---|---|
| two calls at once on one path: one returns, the other throws `FILE_EXISTS` with the path | the lock goes |
| the refused call settles after the winner's `close` | the span shrinks |
| `it.each`: `Foo`/`foo`, `é` composed/decomposed, `µ`/`μ`, `ß`/`ẞ` ask for one name | one step of the fold goes |
| `b` is created while the write of `a` is pending | the name becomes one per origin |
| a leaf `-x` is created | the prefix goes |
| no `navigator.locks`: `UNSUPPORTED_OPERATION`, its `operation` and `reason`, no file created | the refusal goes |
| a look that rejects with another error passes it on, and nothing is created | the look swallows it |

The existing row "writeExclusive beneath a regular file" keeps passing with no stub: the walk comes first.

**Unit, the reads** — same file. The double is a file handle whose `getFile` answers from a list of files.

| Row | Turns red when |
|---|---|
| `it.each` `read`, `readUtf8`, `readSlice`: the first file rejects, the second has another date: the second's bytes | the new look goes |
| the same, with another size and the same date | the size leaves the comparison |
| the file did not change and rejects: that rejection goes out, after two looks | the comparison goes (the row would hang) |
| a slice shorter than asked, then a changed file: the second's bytes | the length check goes |
| `getFile` rejects `NotFoundError`: `FILE_NOT_FOUND` with the path; another rejection goes out as it is | the mapping goes, or takes everything |
| an empty file whose second look finds nothing: `FILE_NOT_FOUND`; a file that is empty twice: no bytes | the second look goes |

**Unit, the rename** — same file. `fileHandle` (L213) gains a `move` that is a spy.

| Row | Turns red when |
|---|---|
| `rename` and `atomicRename` call `move(directory, leaf)` once, and no `createWritable` nor `removeEntry` | the copy comes back |
| a directory at the target: `PERMISSION_DENIED` with `dst`, and `move` is not called | the look goes |
| a look at the target that rejects with another error passes it on | the look swallows it |
| `it.each`: `InvalidModificationError`, `NoModificationAllowedError` are `PERMISSION_DENIED` with `dst`; `NotFoundError` is `FILE_NOT_FOUND` with `src`; `UnknownError` goes out as it is | one code goes |
| no `move`: `UNSUPPORTED_OPERATION`, its `operation` and `reason`, nothing written | the refusal goes |
| `atomicRename` called unbound moves the file | it becomes a method |

Three rows of today flip, seen red on the built copy:

| Row | Becomes |
|---|---|
| L23, "does not expose atomicRename" | exposes it |
| "rename onto itself" | the same outcome, with a `move` on the double |
| L676, "the sibling parent cache is left intact" | the same, with a `move` on the double |

"does not expose renameDirectory" stays.

**Unit, the reftable** — `test/unit/application/primitives/reftable-transaction.test.ts`.

| Row | Turns red when |
|---|---|
| a table is gone at the `stat` of the compaction probe, then at its `readSlice`: the call resolves and the ref is there | the probe lets `FILE_NOT_FOUND` out |
| another fault there, `PERMISSION_DENIED`, rejects the call | the catch takes everything |
| no `atomicRename`, a held lock with the bytes of `tables.list`: `REFTABLE_LOCKED`, the lock stays | the recovery comes back |
| no `atomicRename`: the commit renames the lock onto `tables.list` and leaves none | the fallback goes |

The rows at L366 and L2593, which pin the recovery, go.

**Property** — none. The fold is a chain of three platform functions, neither a parser, a matcher nor half of a round trip: no lens fits. The example rows turn red one step each.

**Playwright** (R-814) — `test/browser/opfs-roundtrip.spec.ts`, Chromium and Firefox, 10 rounds in each row:

| Row | Asserts |
|---|---|
| one object; a root handle and a sub-directory handle | one returns, one `FILE_EXISTS`; the refused one reads the whole 64 KB |
| two pages; a page and a worker | the same, every round |
| two `add` at once on one repository object | each `add` that returned has its file staged; each other is `RESOURCE_LOCKED` |

The first two rows have one right outcome whatever the timing, so they cannot flake. The third asserts an invariant, not an outcome. Each is first seen red against the look-then-create.

A second group, for the rename:

| Row | Asserts | Red check |
|---|---|---|
| a file replaces a file, in one directory and across two | the target holds the new bytes, the source is gone | `move` called with the arguments of another path |
| a file onto a directory with a child (the row at L185, kept) | `PERMISSION_DENIED`, the child survives | the look removed: Firefox loses the child |
| one page renames 200 times, another reads | every read is one whole version, none rejects | the new look removed: Chromium rejects about one read in seven |
| 10 `tag.create` at once over two repository objects on a reftable repository, 10 rounds | each call that returned has its tag; each other is `REFTABLE_LOCKED` and has none; no lock is left | the copy and the recovery put back: Firefox, 50 rounds of 60 |

The third and the fourth assert invariants, so a quiet machine passes them too. Chromium does not show the recovery's defect; the unit rows do.

WebKit stays skipped, as in the whole file: the default context of the harness refuses OPFS. The unit rows hold the fold.

**Interop** — none new. The held `index.lock` is pinned against git on Node in `test/integration/empty-pathspec-interop.test.ts` and others, and the mapping is shared. A held `tables.list.lock` (G6) has its row in the reftable interop file, and Node's path does not change.

**Parity** — `test/parity/scenarios/reftable-refs.scenario.ts` plants a stale lock where `atomicRename` is absent (L168), to run the recovery in the browser. That arm goes, with `plantStaleTablesListLock` (L128). The golden does not change.

### Parts

**1. The exclusive create.** One commit, `fix(browser)!:`.

- New `src/adapters/browser/create-lock.ts`: `underCreateLock<T>(leaf: string, create: () => Promise<T>): Promise<T>`.
- `src/adapters/browser/browser-file-system.ts`: `BrowserFileSystem/writeExclusive(path: string, data: Uint8Array): Promise<void>`, signature kept. Its tail moves to a private `createFile(dir, leaf, path, data): Promise<void>`. `BrowserFileSystem/assertDoesNotExist(dir, leaf, path)` does not change.
- `unsupportedOperation(operation, reason)` from `src/domain/error.ts:158`; the adapter imports it through `src/domain/index.js`.
- `src/ports/file-system.ts`: the doc block above `writeExclusive`.
- Tests: the seven unit rows. Extend `test/unit/adapters/browser/browser-file-system.test.ts`; `rejectionNamed(name)` (L211) is there, and `directory(children)` (L220) has fixed entries, so the directory that grows is a new double. The pattern of the stub is in `browser-concurrency.test.ts:13`.

**2. The reads.** One commit, `fix(browser):`. Before the rename, which makes them needed in Firefox.

- `src/adapters/browser/browser-file-system.ts`: `read(path)`, `readSlice(path, offset, length)`, `readUtf8(path)`, `stat(path)`, signatures kept. New private `readWhileItChanges(path, pick: (file: File) => Blob): Promise<Uint8Array>`, `openFile(path): Promise<File>`, `lookUpFile(path): Promise<File>`; new local `readWhole(blob: Blob)`.
- `BrowserFileSystem/resolveFileHandle(path, create)` (L347) and `isNotFoundRejection(err)` (L491) do not change.
- Tests: the six rows on reads. `fileHandle` (L213) answers a `Blob`, with no `lastModified`: two looks at it compare as unchanged, which is right for the rows that use it.

**3. The atomic rename.** One commit, `fix(browser):`.

- New `src/adapters/browser/move-file.ts`: `moveFile(handle, target: { directory, leaf }, paths: { src, dst }): Promise<void>`. Its own module, as the lock (R-1691).
- `rejectionName(err)` (L477) moves to `src/adapters/browser/rejection-name.ts`, for two files read it now.
- `src/adapters/browser/browser-file-system.ts`: `rename(src: string, dst: string): Promise<void>` (L262), now an arrow property; new `atomicRename`, same signature. `occupantOf(dir, leaf): Promise<'file' | 'directory' | 'none'>` replaces `BrowserFileSystem/assertDoesNotExist` (L430).
- `src/ports/file-system.ts`: the doc blocks of `rename` (from L220) and `atomicRename` (from L250). The member stays optional.
- Tests: the six rows on the rename, the three rows that flip. `test/unit/repository/wrap-fs-validator.test.ts:795` keeps its row and loses "as the browser adapter is"; so do the comments of `withoutAtomicRename` in `reftable-transaction.test.ts:110` and `fetch-pack.test.ts:259`.

**4. The compaction probe.** One commit, `fix(refs):`.

- `src/application/primitives/reftable-transaction.ts`: `probeStackSizes(ctx, gitDir): Promise<StackSizeProbe>` (L302) does not change. New `probeCurrentStack(ctx, gitDir): Promise<StackSizeProbe | undefined>`, `undefined` on `FILE_NOT_FOUND`, read by `runAutoCompaction` (L1181), which then returns. `isFileNotFound(err)` (L154) is there.
- Tests: the first two rows on the reftable. Model: L2734, "a FILE_NOT_FOUND reading tables.list during auto-compaction sizing".

**5. The recovery goes.** One commit, `fix(refs):`. Settled by R-1697.

- `src/application/primitives/reftable-transaction.ts`: `breakStaleLockIfProvable` (L210) and its call in `acquireStackLock(ctx, gitDir)` go, with the import of `bytesEqual`. `commitListBody(ctx, gitDir, lockPath, names)` (L881) keeps its signature and commits through `atomicRename ?? rename`. Module comment, L39 to L57.
- `test/parity/scenarios/reftable-refs.scenario.ts`: the arm at L168, its helper at L128, the comment at L9.
- Tests: the last two rows on the reftable; L366 and L2593 go.

**6. The Playwright rows.** One commit, `test(browser):`.

- `test/browser/opfs-roundtrip.spec.ts`: a new `describe('OPFS exclusive create')` and a new `describe('OPFS rename')`. Model: L70 to L113, which imports `BrowserFileSystem` from `/dist/esm/adapters/browser/index.js` in the page. `OpfsFs` (L52) has every method needed.
- `test/browser/fixtures.ts`: `readyPage`, `waitForTsgitReady(page)`, `resetOpfs(page)`. The second page is `context.newPage()` of the same test. The worker is a module worker from a `Blob` that imports the same file by its absolute URL.
- The reftable repository is built in Node on the memory adapter, with `withReftableStorage(ctx)` and `writeReftableFiles` of `test/unit/application/primitives/reftable-fixtures.ts` and `buildSeededContext`, which the spec imports already. Its files are then passed to the page and written there.
- Run with `npm run test:e2e -- --project=chromium --project=firefox`; a bare `playwright test` uses a stale bundle.
- Red check: the one each table names, rebuild, see the row red, restore.

**7. Docs.** One commit, `docs:`. The table "Docs, size", with the backlog tick of 32.130.

**8. Size.** One commit, `chore(size):`, after a clean build. `.size-limit.json`, "Browser bundle (no-build)", 415.3 kB today. `SIZE_CAP` in `tooling/verify-tarball.sh:708` if `check:tarball` is red.

## Out of scope

- **`renameDirectory` in this adapter** — Chromium moves no directory.
- **A directory the user picked** — the docs offer OPFS handles only. There, another program writes past any Web Lock, and Chrome keeps `move()` behind a flag outside OPFS, so a rename there is refused by the browser. Not run: the harness cannot pick a directory.
- **A directory that appears between the look and the `move()`** — see "The rename in the adapter". `move()` has no option that refuses it.
- **A plain `write` that a reader meets** — WebKit reads the new bytes at the old length. No lock guards such a file, and the copy of today reads the same.
- **A longer wait for `tables.list.lock`**, or `reftable.lockTimeout` — the 100 ms are git's default, and the refusal is clear.
- **A timeout or an abort on the wait** — the port gives `writeExclusive` no signal, and the wait is one write long.
- **WebKit in the Playwright harness** — a persistent context has OPFS on macOS. CI runs Linux, where it was not tried.
- **`breakStaleLockMs`** — opt-in, and the same on every adapter.
