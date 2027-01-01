# Design — an exclusive create and an atomic rename in the browser

> Brief: with the browser adapter two callers can take the same lock at once, so a staged file is lost (backlog 32.130); and the lock of a reftable is removed while its holder commits (folded by R-1688).
> Status: revised against R-1681 to R-1703, self-reviewed ×3

## Context

```
today   A: look ─ free ─────> create ──> write      both return, both think they hold index.lock
        B:   look ─ free ─────> create ──> write    the file of the call that reports success is not staged

after   A: [ look ─ free ─> create ─> write ]
        B:            waits                  [ look ─ taken ]  FILE_EXISTS -> RESOURCE_LOCKED

today   rename:  read a.lock ─> write a ─> remove a.lock     a crash or a contender fits between the steps
after   rename:  move a.lock onto a                          one step

today   read:    look ─────> bytes          a replacement fits between: an error, or a wrong read in WebKit
after   read:    [ look ─> bytes ]          a replacement waits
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

**Pins.** Chromium 151, Firefox 153, WebKit 26.5: the builds of Playwright 1.62.1, on macOS arm64. Node 22.22.3, git 2.56.1. **today** is e3902c59. **proto** replaces the method in the page, on the built library. **built** is this design as it stood before the code review, written in a throwaway copy of the tree and built with the repository's own rollup configuration. The tables of the review name the commit they were run on. Playwright's default WebKit context refuses `getDirectory()`; a persistent context has it, and every WebKit number comes from one.

## Requirements

1. Of any number of `writeExclusive` calls on one free path, one creates the file and the others get `FILE_EXISTS`: in one object, two objects, two pages, a page and a worker.
2. A caller refused with `FILE_EXISTS` by a call in flight finds the whole file, not an empty one. A `writeExclusive` that rejects leaves nothing at the path.
3. Two different files do not wait for each other.
4. Where the guarantee cannot be given, the call refuses. It never falls back in silence. Without Web Locks every member that reads bytes, writes or renames refuses.
5. No adapter option or export is added. No caller of `writeExclusive` changes.
6. `rename` and `atomicRename` move a file in one step: a reader finds the old file or the new one, never neither and never a half, and a tab that closes leaves no second copy.
7. A directory at the target is refused with `PERMISSION_DENIED` and keeps what it holds, in every engine.
8. A read beside any replacement by a tsgit caller, be it a rename, a plain write, a stream write or an append, returns one version of the file, whole. It does not reject.
9. A reftable lock is never removed while its holder commits, and a call whose ref is written does not throw.
10. A written chunk holds the bytes of its view and no other byte of its buffer.
11. A stream write whose source reads through the adapter settles, whatever file the source reads.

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

The replace lock takes the same folded leaf behind its own prefix, `tsgit:replace:`. The prefix is needed: a lock name that starts with `-` is refused by the API. Two tsgit versions on one origin exclude each other only while both use the same name, so it does not change later without reason.

### The code

`src/adapters/browser/web-locks.ts`, shared by the two locks:

```ts
/** The Web Locks of the origin, which `operation` does not run without. */
export const webLocksFor = (operation: string): LockManager => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation(operation, NO_WEB_LOCKS);
  return locks;
};

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
export const foldedLeaf = (leaf: string): string =>
  leaf.normalize('NFD').toLowerCase().toUpperCase();
```

`src/adapters/browser/create-lock.ts`:

```ts
const LOCK_NAME_PREFIX = 'tsgit:create:';

/** Runs `create` while no other tab, worker or adapter of this origin creates a file of that name. */
export const underCreateLock = async (leaf: string, create: () => Promise<void>): Promise<void> => {
  await webLocksFor('writeExclusive').request(LOCK_NAME_PREFIX + foldedLeaf(leaf), create);
};
```

`writeExclusive` keeps its signature:

```ts
const dir = await this.walkToParent(segments, true, path);
const leaf = leafSegment(segments, path);
await underCreateLock(leaf, () => this.createFile(dir, leaf, path, data));
```

`createFile` looks with `occupantOf` and throws `FILE_EXISTS` on a file or a directory. Then it makes the entry with `getFileHandle`, and `fillNewFile` writes it or removes it.

- **No deadlock.** `createFile` calls handles only. It takes no other lock.
- **Refusals about the path come first**, outside the lock: the root, `..`, a file in the way.
- **A rejection of `createFile` comes out of `request` as it is**, `FILE_EXISTS` and its `path` included.

### A create that fails

```
before  entry made ─> write rejects              a 0-byte file stays; the next call reads FILE_EXISTS as "done"
after   [ entry made ─> write rejects ─> abort ─> remove ]   the path is free again, the fault goes out
```

Chromium, quota lowered over the debugging protocol. `add` of a 3 MB file, then the quota restored, a new repository object, and the same `add` again:

| | First `add` | Second `add`, then `commit` | The object |
|---|---|---|---|
| before the review, and on main | `QuotaExceededError` | both return | 0 bytes; `readObject` throws `DECOMPRESS_FAILED` |
| with the removal | the same; the path is `FILE_NOT_FOUND` after it | `add` writes the object | 3,000,939 bytes |

`src/adapters/browser/fill-new-file.ts` holds the tail of the create (R-1700):

- **The removal runs under the create lock**, so no other call meets the unfinished file as a finished one.
- **The writable is aborted first.** The three engines refuse to remove an entry whose writable is open. An abort that rejects does not stop the removal.
- **The first rejection goes out as it is.** An entry already gone is not a failure. A removal that fails goes out with the fault, in one `AggregateError`.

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
| **refuse**: `UNSUPPORTED_OPERATION`, `reason: 'the browser has no Web Locks'` | nothing |
| a queue in the realm | other tabs and workers, in silence; a second mechanism no browser would reach |
| the look-then-create of today | everything |

Refuse. The reads, the writes and the rename stand on the same API since the review, so they refuse too (R-1699, R-1702):

| Member | `operation` |
|---|---|
| `writeExclusive` | `writeExclusive` |
| `read` | `read` |
| `readSlice` | `readSlice` |
| `readUtf8`, `tryReadUtf8` | `readUtf8` |
| `rename`, `atomicRename` | `rename` |
| `write`, `writeUtf8` | `write` |
| `writeStream` | `writeStream` |
| `append` | `append` |

`writeExclusive` makes the parent directories before it refuses, and they stay. Every other member refuses before it asks for a handle. `stat`, the presence probes, the listings and the removals take no lock and go on.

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

Nothing of the Web Lock outlives the page, and the file left behind refuses as git's does. A page that is suspended while it holds a lock makes the callers of that leaf name wait until it resumes or closes: the creators for the create lock, the readers and the writers for the replace lock.

A tab closed at a random moment of a loop of renames of 256 KB files. Closes that left both the source and the target with the same bytes, which is a lock stranded after its commit:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| today, a copy | 9 of 40 | 6 of 40 | 8 of 40 |
| `move()` | 0 of 40 | 0 of 40 | 0 of 60, built |

The target was whole in every close.

### Cost

The create lock. 300 files of 400 bytes in `objects/xx/`, then one `add` of 200 files. 9 rounds, today and proto in turn, medians, on a machine that was not idle.

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 300 in a row | 263 → 309 ms (1.17) | 795 → 871 (1.10) | 218 → 241 (1.11) |
| 300, 8 at a time | 166 → 174 (1.05) | 689 → 743 (1.08) | 144 → 152 (1.06) |
| 300, 32 at a time | 169 → 172 (1.02) | 686 → 737 (1.07) | 147 → 142 (0.97) |
| `add` of 200 files | 177 → 183 (1.03) | 662 → 660 (1.00) | 220 → 211 (0.96) |
| 300 bare `locks.request` | 9 ms | 10 ms | 16 ms |

About 0.03 to 0.15 ms per object. An earlier series of 5 rounds had Chromium in a row at 1.04 and WebKit at 1.25, 8 at a time at 1.34: the spread is that wide. The `add` the user sees does not move.

The rename gets cheaper. Milliseconds per rename onto an existing file, medians of 7 series, before the replace lock (its cost is under "The replace lock"):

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
| the target directory is gone | `NotFoundError` | `UnknownError` | `UnknownError` | the walk makes it; gone after the walk: `FILE_NOT_FOUND`, `dst`, in Chromium, else as the engine says |
| another writer has the source or the target open | `NoModificationAllowedError` | same | moved; the late writer wins | `PERMISSION_DENIED`, `dst` |
| modification time | kept | kept | kept | kept |

What a second and a third tab see while one tab replaces a 4 KB file, 3 runs of 5 s:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| renames | 8,467 | 2,315 | 6,035 |
| looks that did not find the name | 0 of 144,112 | 0 of 33,786 | 0 of 85,124 |
| reads that returned a half, an empty or a mixed file | 0 | 0 | 0; **584 of 16,199 empty today** |

So the move itself is atomic in the three engines. That is what `atomicRename` asks (R-823). The last row says less than it seems: every version had one size. With sizes that differ, a read in WebKit that holds the old `File` gives the new bytes at the old length; "The replace lock" has the count and the cure. WebKit's copy is not: there today a `config.get` beside a `config.set` returned no value, and `revParse` beside a forced `tag.create` gave `OBJECT_NOT_FOUND`, 8 of 289.

### The rename in the adapter

`src/adapters/browser/move-file.ts`. TypeScript's DOM library does not declare `move`, so the module declares the one member it needs:

```ts
interface MovableFileHandle extends FileSystemFileHandle {
  readonly move: (directory: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

const moveRefusal = async (err, handle, { src, dst }): Promise<unknown> => {
  const name = rejectionName(err);
  // One engine gives this name to a missing target directory too.
  if (name === 'NotFoundError') return fileNotFound((await isThere(handle)) ? dst : src);
  return TARGET_REFUSALS.has(name) ? permissionDenied(dst) : err;
};
```

`TARGET_REFUSALS` holds `InvalidModificationError` and `NoModificationAllowedError`. `isThere` opens the source: only a `NotFoundError` says it is gone. `moveFile` runs the move, and only the move, under the exclusive replace lock of the target's leaf. In `browser-file-system.ts`:

```ts
rename = async (src: string, dst: string): Promise<void> => {
  const locks = webLocksFor('rename');
  const handle = movable(await this.resolveFileHandle(src, false));
  const segments = this.splitPath(dst);
  const directory = await this.walkToParent(segments, true, dst);
  const leaf = leafSegment(segments, dst);
  if ((await occupantOf(directory, leaf)) === 'directory') throw permissionDenied(dst);
  await moveFile(locks, handle, { directory, leaf }, { src, dst });
};

atomicRename = async (src: string, dst: string): Promise<void> => {
  await this.rename(src, dst);
};
```

- **`rename` itself moves.** Every other lock commits through `rename`: refs, `index.lock`, config, `shallow.lock`, sparse patterns. Their crash window closes only there. `atomicRename` delegates, as in `memory-file-system.ts:354`.
- **The look keeps the directory.** Firefox would destroy it. The look and the move are two steps, so a directory made between them by another tab still meets what the engine does. `branch.create x` against `branch.create x/y` from two tabs, 60 rounds per engine: no reported branch lost, before or after.
- **`occupantOf(directory, leaf)`** answers `'file'`, `'directory'` or `'none'` and passes any other rejection on. `writeExclusive` asks the same look.
- **The source is looked up first**, so `FILE_NOT_FOUND` does not depend on how an engine names a missing source. A source that goes after that look is told apart from a target directory that goes, by `isThere`.
- **An unknown rejection goes out as it is.** Callers read `FILE_NOT_FOUND` as "nothing there", so a fault must not take that name.
- **The directory-handle cache is not touched.** It holds directories. The source is a file, and the target is not a directory: no cached key is either path or lies under it. Today's invalidation came with `rm`.
- **Both are arrow properties**, as in the memory and Node adapters. On main the pack writer calls the member detached: with `unsafeRawAdapters: true`, `maintenance({ tasks: ['gc'] })` in the browser throws `Cannot read properties of undefined (reading 'read')`. Bound, it runs. Since the review the library calls it on its adapter, in `rename-into-place.ts`, for a consumer's adapter may read `this` there.

**Where a handle has no `move`:** `UNSUPPORTED_OPERATION`, `operation: 'rename'`, `reason: 'the browser cannot move a file'`. `movable` asks before the walk, so nothing is written and no directory of the target is made. `move` came with Chrome 102, Firefox 111 and Safari 15.2 (MDN browser-compat-data): every version the docs name has it. `renameDirectory` stays absent: Chromium moves no directory.

### A read that meets a rename

A `File` stops being readable once its file is replaced or removed.

| After `getFile()`, the file is | Chromium | Firefox | WebKit |
|---|---|---|---|
| replaced by `move()` | `NotReadableError` | `AbortError` | the new bytes, at the old length |
| removed | `NotFoundError` | `AbortError` | `NotFoundError`; a `slice` reads as **empty** |
| removed during `getFile()` | `NotFoundError` | `NotFoundError` | `NotFoundError`, or **a `File` of 0 bytes**, 659 of 3,045 looks |

A tab that reads while another writes, through the library, two runs of 3 s:

| Reads that throw a raw `DOMException` | Chromium | Firefox | WebKit |
|---|---|---|---|
| `status` beside `add`, today → move alone | 5 of 625 → 5 of 612 | 0 → 0 of 207 | 0 → 0 |
| `revParse` beside `tag.create`, today → move alone | 29 of 1,270 → 34 of 1,323 | **0 of 129 → 2 of 88** | 0 → 0 of 379 |
| the four shapes, built | 0 | 0 | 0 |

The move alone would bring Firefox a failure it does not have. Chromium has it on main, in `add` too: 68 of 1,088. So the reads are part of the cure (R-1696). What ships:

```ts
private async readWhileItFails(locks, path, pick: (file: File) => Blob): Promise<Uint8Array> {
  const leaf = leafSegment(this.splitPath(path), path);
  let failed: File | undefined;
  while (true) {
    const { file, read } = await whileNotReplaced(locks, leaf, () => this.lookAndRead(path, pick));
    if (read.complete) return read.bytes;
    if (failed !== undefined && isSameVersion(failed, file)) throw read.cause;
    failed = file;
  }
}
```

- **One shared lock per attempt**, over the look and the bytes. It is let go before the next attempt, so a writer that waits gets its turn.
- `lookAndRead` is `openFile`, then `readWhole`, which gives the bytes, or the cause when the read rejects or comes back shorter than the blob.
- **The retry stays under the lock.** The lock holds off a replacement by tsgit. It does not hold off a removal, nor a rename that moves the file away.
- **No count of attempts.** Two failed reads in a row of one unchanged file are a fault, and its own error goes out. `isSameVersion` compares the date and the size.
- `openFile` is the lookup and `getFile()`. A `NotFoundError` of `getFile()` is `FILE_NOT_FOUND`. An empty `File` is looked up once more, for WebKit gives one for a removed file.
- `read`, `readSlice` and `readUtf8` each go through the loop, under their own name for the refusal; `readUtf8` decodes the bytes. `stat` takes its `File` from `openFile`, with no lock.

**A second look was tried and dropped.** For one commit a read looked at the file again after its bytes and compared the two looks. WebKit dates a file to the whole second, so it cannot tell size A, B, A within one second: 16 bad reads of 2,090 were left. It also cost more than the lock. R-1699 refused it.

### The replace lock

```
read, each attempt           [shared:    look ─> bytes]
rename        look at target ─> [exclusive: move]
write         entry ─> [exclusive: open ─> write ─> close ─> look]
append        entry ─> [exclusive: size ─> open ─> write ─> close ─> look]
writeStream   entry ─> open ─> chunks ─> [exclusive: close ─> look]
```

`src/adapters/browser/replace-lock.ts`. The name is `tsgit:replace:` and the folded leaf. `whileNotReplaced` asks it shared: reads of one name do not wait for each other. `whileNotRead` asks it exclusive.

**What it cures (R-1699).** In WebKit a rename that changes the size gives the reader the new bytes at the old length. The read is complete by its length and wrong by its content. A page renames four sizes in turn (100, 300,000, 5,000 and 70,000 bytes) while others read:

| WebKit | Bad | Reads |
|---|---|---|
| before the review: one look, retry on a failed read | 546; 554 | 5,674; 5,655 |
| a second look after the bytes (76d5b901) | 0 | 4,348 |
| the same, eight overlapping readers and two sizes in turn | 16 | 2,090 |
| the lock (e9f3b70e), every shape, the three engines | 0 | |

Through the library, `openRepository` and `config.get` beside a page that replaces `.git/config`: 67 `CONFIG_PARSE_ERROR` and 9 silent absences in 3,065 gets before; 0 and 0 in 3,116 with the lock. Chromium and Firefox: 0 throughout.

**The plain writes need it too (R-1702).** With the lock on the reads and the rename only, WebKit got worse beside a plain `write`: 64, 79 and 85 bad `read` of about 1,850, against 16, 22 and 20 before the review. `readSlice`: 105 to 127, against 89 to 127.

**The span, member by member.** The caller's code never runs under the lock.

| Member | Held for | Why |
|---|---|---|
| `rename` | the `move()` | the one step that replaces |
| `write` | the open, the write, the close, the look | a rename onto a file whose writable is open is refused. With the lock on the close alone: 3,134 of 4,564 renames in Chromium, 251 of 643 in Firefox. With the whole write: 0 |
| `append` | the same, and the look at the size | two appends at once wrote at the same position; now the second writes after the first |
| `writeStream` | the close and the look | its source is the caller's and may read through the adapter |

**The hang that `writeStream` avoids.** With the lock around the whole stream, copying `in/a` to `out/a` from a lazy source waits for ever: the source asks the shared lock of `a` while the write holds it. Seen in the three engines. No call path of the library does it: `fetch-pack.ts` streams to a `tmp_pack_` name, and `write-working-tree-file.ts` streams bytes already in memory. With the span above the copy settles in the three engines.

**The look after the close.** WebKit resolves `close()` before its bytes show to another page. One `getFile()` before the lock goes waits for them. Files of 50 to 200 bytes, CPU loaded, writer and reader in two pages:

| WebKit writer | Bad | Reads |
|---|---|---|
| lock around `close()` alone | 127 | 76,684 |
| lock around the whole write | 2 | 61,628 |
| lock around `close()`, then one `getFile()` under the lock | 0 | 64,634 |
| library `rename` | 0 | 88,400 |

`closeAndShow` is the close and that look. A file removed since is not a fault there. Any other rejection of the look goes out.

**As built** (aae2ed2d), three runs per shape, bad / reads. As many slices: 0 bad.

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `write` | 0 / 4,934 | 0 / 1,930 | 0 / 2,108 |
| `writeStream`, chunks as copies | 0 / 6,321 | 0 / 3,412 | 0 / 4,156 |
| `writeStream`, chunks as views | 0 / 6,510 | 0 / 3,604 | 0 / 3,910 |
| `append` | 0 / 3,748 | 0 / 1,452 | 0 / 2,516 |
| `rename` | 0 / 16,420 | 0 / 8,363 | 0 / 10,541 |
| renames refused beside a plain write | 0 of 2,827 | 0 of 352 | 0 of 896 |

WebKit, small files, 24 CPU burners, 60 runs each, bad reads: 0 of 76,430 (`write`), 0 of 114,121 and 0 of 116,489 (`writeStream`), 0 of 61,060 (`append`), 0 of 145,840 (`rename`). The control in the same run, a raw close without the look: 96 of 104,328.

**Cost.** µs per call on a file of 5 kB:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| read, one look | 283–305 | 222–230 | 426–480 |
| read, a second look | 366–379 | 329–339 | 678–721 |
| **read, shared lock** | 341–353 | 282–286 | 563–570 |
| `write`, no lock (e9f3b70e) | 624–638 | 2,125–2,246 | 923–945 |
| **`write`, lock and look** (aae2ed2d) | 718–734 | 2,277–2,461 | 1,189–1,254 |

The `write` rows are ranges of three samples on a loaded machine. `add` of 200 files stays within its noise in the three engines. A rename beside eight readers takes about 2.5 ms instead of 0.4; no rename starved.

**No deadlock.** No member asks a lock while it holds the replace lock: under it they call handles only, and the stat that `write` returns comes after. `writeExclusive` holds the create lock and does not ask the replace lock. It replaces nothing. Two WebKit pages create one file and the refused one reads it at once: 0 bad of 41,000 reads.

**What the lock does not cover.**

- A new file. `write`, `writeStream`, `append` and `writeExclusive` make the entry before its bytes, so a reader that is not a refused creator can find it empty until the close, as on main. Nothing is replaced there.
- A removal. It takes no lock. The read that meets one gives the file, or tries again and gives `FILE_NOT_FOUND`.
- A rename onto a file that a `writeStream` still fills. Chromium and Firefox refuse it with `PERMISSION_DENIED`, for the writable is open.
- A program that writes the same file without tsgit.

### A view and its buffer

Playwright's WebKit 26.5 writes the whole buffer behind a `Uint8Array` view handed to `writable.write`. The raw OPFS call does it too. It was not checked in Safari itself. Chromium and Firefox are right. Main has it as well.

Through the library, on e9f3b70e: `add`, `commit`, `reset --hard` of a file of 3,000,000 bytes leaves 3,000,013 on disk, with no error. The 13 bytes are the object header, `blob 3000000\0`.

| Candidate | WebKit |
|---|---|
| the view as it is | wrong, 4 of 4 view shapes |
| `{ type: 'write', data }`, with or without a position | wrong, 4 of 4 |
| a `DataView` | wrong, 4 of 4 |
| **a copy of the view** | right |
| a `Blob` | right, slower: 2.8 to 5.4 ms for 3 MB, against 1.7 to 2.4 |

`src/adapters/browser/own-bytes.ts` (R-1703):

```ts
export const ownBytes = (data: Uint8Array): BufferSource =>
  (data.byteLength === data.buffer.byteLength ? data : new Uint8Array(data)) as BufferSource;
```

- `write`, `writeStream` for each chunk, `append` and `writeExclusive` go through it.
- A chunk that fills its buffer is handed over as it is. The copy of a 3 MB view costs 0.2 to 0.5 ms; of 5 kB, nothing measurable.
- The constructor copies, not `slice`: the `slice` of a `Buffer` gives another view.
- After the cure the round trip is exact in the three engines.

### The reftable recovery

With the member present the lock body is written under the lock and moved, as git does, and the recovery does not run. Two things were left behind it.

**A table removed by another writer's compaction.** With the move alone, 10 tags at once still gave a false error in 5 of 60 rounds in Chromium and 2 of 60 in WebKit. The trace names `probeStackSizes` (L302), in both engines: after the commit, and outside the lock, it lists the tables and sizes each. Another writer's compaction removes one in between, and the `FILE_NOT_FOUND` fails a call whose ref is written. The code is the same on every adapter. Node did not hit it in 720 writes by 6 processes. git exits 0 (G4). The cure: a table gone under the probe means the stack is outdated, and this pass stops, as every other abort of the compaction does.

**Who still reaches the degraded path.** No adapter of this repository. A consumer's own adapter does, for the member stays optional (R-705). There the recovery can lose the stack, as the table above shows. Git has no such recovery (G6). The design removes it, and the commit becomes:

```ts
await ctx.fs.write(lockPath, body);
await renameIntoPlace(ctx.fs, lockPath, tablesListPath(gitDir));
```

`src/application/primitives/internal/rename-into-place.ts` holds the rule, for this commit and for the pack writer: `atomicRename`, else `rename`, called on its adapter. What stays for such an adapter: a crash between the steps of its own `rename` leaves the lock, and the next write is `REFTABLE_LOCKED` with the path, as from git. It is written in the doc of `atomicRename` and in the module comment. R-705 asked for the recovery, and the owner ruled its removal: R-1697.

**The same shape with the whole design, built**, 5 runs of 20 rounds:

| Rounds of 100 | Chromium | Firefox | WebKit |
|---|---|---|---|
| a false error, or any error but `REFTABLE_LOCKED` | 0 | 0 | 0 |
| a reported write is lost; a lock left | 0 | 0 | 0 |
| a call refused with `REFTABLE_LOCKED`, its tag not written | 79 | 100 | 100 |

Ten commits outlast the 100 ms budget in a browser, where git's ten fit in it. The refusal is right and names the lock.

| Other consumer | After this change |
|---|---|
| `write-pack-artifacts.ts`, through `rename-into-place.ts` | takes `atomicRename`; a pack is never seen half written under its name |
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

### Found in review

The code review ran the built library again, in the three engines. Each finding is folded.

| Found | What ships | Commit | Ruling |
|---|---|---|---|
| WebKit: a read beside a rename that changes the size is complete by its length and wrong by its content, 546 of 5,674 | a second look first; then a shared lock on each read and an exclusive one on the move | 76d5b901, e9f3b70e | R-1699 |
| a create that fails leaves a 0-byte file, and the next `writeObject` takes it for the object; on main too | the entry is removed under the create lock | 76d5b901 | R-1700 |
| WebKit: a read beside a plain write is wrong as well, and more often once the reads alone hold the lock | `write`, `writeStream` and `append` hold the lock exclusively, each for its own span, and look after the close | aae2ed2d | R-1701, superseded by R-1702 |
| a lock around a whole `writeStream` waits for ever when the source reads a file of the same leaf name | the lock covers the close and the look | aae2ed2d | R-1702 |
| two appends at once write at the same position | the look at the size is under the lock | aae2ed2d | R-1702 |
| WebKit writes the whole buffer behind a view; on main too | a view that does not fill its buffer is copied | aae2ed2d | R-1703 |
| the reftable commit and the pack writer call the rename detached from its adapter, so a consumer's adapter that reads `this` there cannot commit; the first came with this branch, the second is on main | both go through `rename-into-place.ts`, which keeps the receiver | 8cb32a04 | R-1697 holds |
| `rename` makes the directories of the target, then refuses a handle without `move` | the refusal comes first; a handle that moves still gets its directories | 76d5b901 | R-1693 holds |
| Chromium: `move()` rejects `NotFoundError` when the target directory is gone, and the refusal named the source | the refusal names the target when the source still opens | 76d5b901 | R-1695 holds |
| the Playwright row of a page that reads beside a page that renames could read nothing on a slow machine | the writer starts after the first whole read; a rename into a directory that does not exist has its row | 136a465a | none needed |

### Docs, size

| File | Change |
|---|---|
| `docs/understand/security.md`, "Browser limit" | rewritten: the create is exclusive in an origin, through Web Locks; a closed tab leaves the lock file only when it closes before the commit, for the rename is one step; a read beside a write or a rename of another tab gives one whole version |
| `docs/get-started/browser.md` | Web Locks and `move()` beside OPFS in the prerequisites; Web Locks are needed for the reads, the writes and the renames, not for the create alone; Chrome 102 and Firefox 111 stay, for both have them; Safari 26, not 17.4, for `createWritable` came with 26; two tabs on one repository: the second write is refused |
| `docs/use/errors.md` | `UNSUPPORTED_OPERATION` in the browser. Without Web Locks its `operation` is `writeExclusive`, `read`, `readSlice`, `readUtf8`, `rename`, `write`, `writeStream` or `append`; without `move()` it is `rename`. The `reason` tells the two apart |
| `docs/understand/security.md` or `docs/get-started/browser.md`, the limits that stay | a view that does not fill its buffer is copied before it is written; WebKit is not in the CI harness, so its rows were run by hand |
| `docs/known-divergences.md` | none opened, none closed: the ledger names neither defect |
| `src/ports/file-system.ts`, doc of `writeExclusive` | one obligation added: calls at once on one path, from any context that shares the store, leave one winner, and a refused call finds the file as the winner wrote it, **in the browser adapter**; Node creates, then writes |
| `src/ports/file-system.ts`, doc of `rename` | the browser moves a file in one step; the sentence on the emulation goes; a directory source and a directory destination keep their codes |
| `src/ports/file-system.ts`, doc of `atomicRename` | the three adapters provide it; optional for a consumer's adapter, whose locks then commit through `rename` and may stay after a crash |
| `src/application/primitives/reftable-transaction.ts`, module comment | "The degraded path" and "Stale-lock recovery" go; one sentence says what an adapter without the member gets |
| `src/application/primitives/internal/rename-into-place.ts` | the comment of the former helper of the pack writer moves there, and no longer names OPFS |
| `docs/RULINGS.md` | the new ruling names R-1650 as superseded |
| `reports/api.json` | regenerated |

Measured on the built copy with `size-limit`: the browser bundle goes from 415,106 to 415,479 bytes gzipped, against a cap of 415,300. So the raise is certain, in its own `chore(size)` commit. The comments of the port ship in every declaration file: `check:tarball` may need the same.

Raised after the last part, on a clean build:

| Cap | Before | Measured | After |
|---|---|---|---|
| `.size-limit.json`, "Browser bundle (no-build)" | 415.3 kB | 415,504 bytes | 415.6 kB |
| `.size-limit.json`, "Full library" | 476.5 kB | 476,585 bytes | 476.7 kB |
| `tooling/verify-tarball.sh`, `SIZE_CAP` | 1689 KiB | 1,730,007 bytes | 1690 KiB |

Raised again after the review round, on a clean build:

| Cap | Before | Measured | After |
|---|---|---|---|
| `.size-limit.json`, "Browser bundle (no-build)" | 415.6 kB | 416,034 bytes | 416.2 kB |
| `.size-limit.json`, "Full library" | 476.7 kB | 477,090 bytes | 477.2 kB |
| `tooling/verify-tarball.sh`, `SIZE_CAP` | 1690 KiB | 1,731,333 bytes | 1691 KiB |

The review adds to the browser bundle: 415,739 bytes at 76d5b901, 415,881 at e9f3b70e, 416,034 at aae2ed2d. The caps are raised again on a clean build, in a `chore(size)` commit of their own.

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
| 19 | A read beside a rename that changes the size | (a) a shared lock on the read, an exclusive one on the move · (b) a second look after the bytes, its residual in the ledger · (c) the lock and the second look | (a) | **Settled: R-1699.** Under (b) 16 reads of 2,090 stay wrong in WebKit, which dates to the whole second. (c) pays for a look the lock makes useless. Level: contract. Trade-off: read-beside-rename-guard -> shared-lock. Basis: ruled by the owner, D-12. |
| 20 | A create that fails after its entry is made | (a) remove the entry under the create lock · (b) leave it · (c) write under a temporary name and move it into place | (a) | **Settled: R-1700.** Under (b) the next `add` and `commit` return and the object is empty. (c) refuses nothing at the target, for `move()` replaces it. Level: story. Trade-off: unfinished-exclusive-create -> remove-under-lock. Basis: R-1682, D-5; data loss first. |
| 21 | A plain write beside a read | (a) the exclusive lock, for the write and its close · (b) leave it unguarded, as this design first listed it | (a) | **Settled: R-1701, superseded by R-1702**, row 22. Under (b) WebKit gives more wrong reads than before the review. Level: contract. Trade-off: plain-write-beside-read -> exclusive-lock. Basis: R-1699, D-5, D-12; data loss first. |
| 22 | The span of that lock | (a) the whole write for `write` and `append`, the close alone for `writeStream`, and a look after each close · (b) a temporary file and a move for every plain write · (c) leave it unguarded, the limit in the ledger | (a) | **Settled: R-1702.** One span for all waits for ever in a stream that reads its own leaf name. Level: contract. Trade-off: plain-write-beside-read -> exclusive-lock. Basis: ruled by the owner. |
| 23 | A view that WebKit writes as its whole buffer | (a) fold: copy a view that does not fill its buffer · (b) its own change, ranked next | (a) | **Settled: R-1703.** Under (b) a checkout of 3,000,000 bytes stays 13 bytes too long, with no error. Level: story. Trade-off: view-written-as-its-buffer -> fold. Basis: ruled by the owner, D-5. |

## Test strategy

Neither coverage nor mutation testing includes `src/adapters/browser/`. Each row below was chosen by the change that turns it red. The rows of `reftable-transaction.ts` are under both.

**Unit** — `test/unit/adapters/browser/browser-file-system.test.ts`. Node 22 has no `navigator.locks`, so `vi.stubGlobal('navigator', …)`. Two doubles have their own file:

| Double | What it does |
|---|---|
| `web-locks-double.ts`, `lockManager()` | serves the requests of one name in order: shared ones together, an exclusive one alone; refuses a name that starts with `-`; records each name and mode |
| `chunk-recorder-double.ts`, `chunkRecorder()` and `CHUNK_WRITERS` | records the bytes each writable is handed, for the four members that write |

The create, `describe('BrowserFileSystem writeExclusive')`, over a directory whose entries appear on create:

| Row | Turns red when |
|---|---|
| two calls at once on one path: one returns, the other throws `FILE_EXISTS` with the path | the lock goes |
| the refused call settles after the winner's `close` | the span shrinks |
| `it.each`: `Foo`/`foo`, `é` composed/decomposed, `µ`/`μ`, `ß`/`ẞ` ask for one name | one step of the fold goes |
| `b` is created while the write of `a` is pending | the name becomes one per origin |
| a leaf `-x` is created | the prefix goes |
| no `navigator.locks`: `UNSUPPORTED_OPERATION`, its `operation` and `reason`, no file created | the refusal goes |
| a look that rejects with another error passes it on, and nothing is created | the look swallows it |
| `describe.each` `createWritable`, `write`, `close`, "Given a store that fails at %s": that rejection goes out and nothing stays | the removal goes, or misses one step |
| "Given a file already at the path": `FILE_EXISTS`, and the file stays | the removal takes the file of another call |
| "Given a failed file the store does not remove": an `AggregateError` of the rejection, then the one of the removal | one of the two is swallowed |
| "Given a failed file that is gone before its removal": the first rejection goes out | an entry already gone counts as a failure |
| "Given a failed file whose writable does not abort": nothing stays, both rejections go out | the abort stops the removal |

The existing row "writeExclusive beneath a regular file" keeps passing with no stub: the walk comes first.

**Unit, the reads** — same file, `describe('BrowserFileSystem read of a replaced file')`. The double is a file handle whose `getFile` answers from a list of files. Each row runs for `read`, `readUtf8` and `readSlice`; the rows on a lookup run for `stat` too.

| Row | Turns red when |
|---|---|
| "Given a file that stops being readable": the file of the second look, with another date, another size, or the same date and size | the new look goes, or an unchanged second look is not read |
| "Given a file replaced twice in a row", looks that differ by the date only or the size only: the third file | the date or the size leaves the comparison |
| "Given a file that never reads": the rejection of the second look at the unchanged file | the comparison goes (the row would hang) |
| "Given a look that gives fewer bytes than its size": the file of a second look | the length check goes |
| "Given an unchanged file that always reads short": an error that counts the bytes | the short read goes out as the file |
| "Given a file removed under the look": `FILE_NOT_FOUND` with the path; "Given a lookup the store refuses": the same rejection goes out | the mapping goes, or takes everything |
| "Given an empty file gone at the second look": `FILE_NOT_FOUND`; "Given a file seen empty twice": no bytes | the second lookup of an empty file goes |
| "Given a directory that takes the place of a file that stops being readable": `FILE_NOT_FOUND` | the retry keeps the old handle |

**Unit, the rename** — same file, `describe('BrowserFileSystem rename')`. The file handle has a `move` that is a spy.

| Row | Turns red when |
|---|---|
| `rename` and `atomicRename` call `move(directory, leaf)` once, and no `createWritable` nor `removeEntry` | the copy comes back |
| a directory at the target: `PERMISSION_DENIED` with `dst`, and `move` is not called | the look goes |
| a look at the target that rejects with another error passes it on | the look swallows it |
| `it.each`: `InvalidModificationError`, `NoModificationAllowedError` are `PERMISSION_DENIED` with `dst`; `NotFoundError` is `FILE_NOT_FOUND` with `dst` while the source opens; `UnknownError` goes out as it is | one code goes |
| "Given a source gone under the move": `FILE_NOT_FOUND` with `src`; "Given a target directory gone under the move and a source that does not open", for another cause than its absence: with `dst` | the source is not asked, or any fault of it reads as its absence |
| "Given a target in a directory that does not exist": the directory is created, the file moved into it | the walk stops creating the parents |
| no `move`: `UNSUPPORTED_OPERATION`, its `operation` and `reason`, nothing created, the directories of the target included | the refusal goes, or comes after the walk |
| `atomicRename` called unbound moves the file | it becomes a method |

Three rows of main flip, seen red on the built copy:

| Row | Becomes |
|---|---|
| L23, "does not expose atomicRename" | exposes it |
| "rename onto itself" | the same outcome, with a `move` on the double |
| L676, "the sibling parent cache is left intact" | the same, with a `move` on the double |

"does not expose renameDirectory" stays.

**Unit, the replace lock** — same file, `describe('BrowserFileSystem read beside a replacement')`, over `web-locks-double.ts`.

| Row | Turns red when |
|---|---|
| each read asks one shared lock, `rename`, `atomicRename` and each plain write one exclusive lock, with the folded name of the file alone; two spellings ask for the same lock | a mode, the fold or the leaf changes |
| "Given a file whose bytes $name still waits for": the move of another adapter starts once the bytes are back | the read lets its lock go after the look |
| "Given a rename whose move is in flight", "Given a $name whose close is held back": the read starts after | the replacement goes out of the lock |
| "Given a file whose bytes one read still waits for": a second read does not wait | the read asks an exclusive lock |
| "Given content to write": the order of the handle, the lock, the open, the bytes, the close and the look, for `write`, `writeStream` and `append` | a span changes |
| "Given a $name whose look after its close is held back": the read starts once the look has ended | the look goes, or leaves the lock |
| "Given a write whose bytes are still going out": a rename waits for the close and the look | `write` holds the lock for its close alone |
| "Given a file removed once $name has closed it": `FILE_NOT_FOUND` from the stat; an append settles | the look takes a removed file for a fault |
| "Given a file that cannot be looked at once closed": that rejection goes out | the look swallows it |
| "Given a source that reads a file of the same name in another directory": the file is copied | `writeStream` holds the lock while it reads its source |
| "Given a file of three bytes", two appends at once: the second writes after the first | the look at the size leaves the lock |
| "Given a first look that fails to read": a second lock is asked | the retry runs under the first lock |
| a directory at the target, `stat`, `writeExclusive`: no replace lock | one of them asks it |
| "Given a browser without Web Locks, When $name is called": `UNSUPPORTED_OPERATION`, the `operation` of the table above, no handle asked | one member falls back |

**Unit, the bytes** — same file, `describe('BrowserFileSystem bytes handed to a writable')`, over `chunk-recorder-double.ts`, for `write`, `writeStream`, `append` and `writeExclusive`.

| Row | Turns red when |
|---|---|
| the middle, the head and the tail of a longer buffer, and a `Buffer` on the middle: those bytes alone, in a buffer of their own | the copy goes, or is made with `slice` |
| bytes that fill their buffer: the very same object | every chunk is copied |

**Unit, the reftable** — `test/unit/application/primitives/reftable-transaction.test.ts`.

| Row | Turns red when |
|---|---|
| a table is gone at the `stat` of the compaction probe, then at its `readSlice`: the call resolves and the ref is there | the probe lets `FILE_NOT_FOUND` out |
| another fault there, `PERMISSION_DENIED`, rejects the call | the catch takes everything |
| no `atomicRename`, a held lock, empty or with the bytes of `tables.list`: `REFTABLE_LOCKED`, the lock stays | the recovery comes back |
| no `atomicRename`: the commit renames the lock onto `tables.list` and leaves none | the fallback goes |
| a `rename` or an `atomicRename` that reads its receiver (`RECEIVER_READING_RENAMES`): the ref is written and no lock stays; the same row for a pack in `write-pack-artifacts.test.ts` | the member is called detached |

The rows of main that pin the recovery go.

**Property** — `test/unit/adapters/browser/browser-file-system.properties.test.ts`. The fold keeps its example rows: it is a chain of three platform functions, and no lens fits it. The review brought three invariants that no list of examples covers:

| Property | What is drawn |
|---|---|
| reads beside replacements give one version, whole; a range gives that range of one version | the sizes, up to six replacements among `rename`, `write`, `writeStream` and `append`, the start of each read, the length of each call on a handle, the delay between a close and its bytes, and what a stale `File` does: read through to the new bytes, reject, or keep the old ones. All versions have one date, as in WebKit |
| `writeExclusive` over a store that fails: the path holds the new file when the call succeeds, else what it held before | the step that fails, the occupant, the bytes |
| a writable is handed the bytes of the view, in a buffer of their own | the buffer and the two bounds of the view, for the four members |

**Playwright** (R-814) — `test/browser/opfs-roundtrip.spec.ts`, Chromium and Firefox. `describe('OPFS exclusive create')`, 10 rounds in each row:

| Row | Asserts |
|---|---|
| one object; a root handle and a sub-directory handle | one returns, one `FILE_EXISTS`; the refused one reads the whole 64 KB |
| two pages; a page and a worker | the same, every round |
| two `add` at once on one repository object | each `add` that returned has its file staged; each other is `RESOURCE_LOCKED` |

The first two rows have one right outcome whatever the timing, so they cannot flake. The third asserts an invariant, not an outcome. Each is first seen red against the look-then-create.

The rename and the replacements:

| Row | `describe` | Asserts |
|---|---|---|
| a file replaces a file, in one directory and across two; a file goes into a directory that does not exist | `OPFS rename` | the target holds the new bytes and the date of the source, the source is gone |
| a file onto a directory with a child | `OPFS directory-occupant refusals` | `PERMISSION_DENIED`, the child survives; without the look Firefox loses it |
| one page renames over a file 200 times, another reads | `OPFS read beside a replacement` | every read is one whole version of four sizes, none rejects |
| one page writes a file 200 times, another reads | the same | the same |
| 10 `tag.create` at once over two repository objects on a reftable repository, 10 rounds | `OPFS reftable` | each call that returned has its tag; each other is `REFTABLE_LOCKED` and has none; no lock is left |

The writer page starts once the reader has one whole read, so a slow start cannot leave the row empty. The last three rows assert invariants, so a quiet machine passes them too. The wrong reads of the review were WebKit's, which the harness does not run: in the two engines it runs, the rows guard, and the property holds the shape of WebKit. Chromium does not show the recovery's defect; the unit rows do.

WebKit stays skipped, as in the whole file: the default context of the harness refuses OPFS. The unit rows hold the fold. The WebKit tables of this document were run by hand through a persistent context.

**Interop** — none new. The held `index.lock` is pinned against git on Node in `test/integration/empty-pathspec-interop.test.ts` and others, and the mapping is shared. A held `tables.list.lock` (G6) has its row in the reftable interop file, and Node's path does not change.

**Parity** — `test/parity/scenarios/reftable-refs.scenario.ts` planted a stale lock where `atomicRename` is absent, to run the recovery in the browser. That arm is gone, with `plantStaleTablesListLock`. The golden does not change.

### Parts

Parts 1 to 6 and 8 are in, as planned before the review; the line numbers are those of main. Part 9 is the review, and its names win: `readWhileItFails` took the place of `readWhileItChanges`.

**1. The exclusive create.** One commit, `fix(browser)!:`.

- New `src/adapters/browser/create-lock.ts`: `underCreateLock(leaf: string, create: () => Promise<void>): Promise<void>`.
- `src/adapters/browser/browser-file-system.ts`: `BrowserFileSystem/writeExclusive(path: string, data: Uint8Array): Promise<void>`, signature kept. Its tail moves to a private `createFile(dir, leaf, path, data): Promise<void>`. `BrowserFileSystem/assertDoesNotExist(dir, leaf, path)` did not change in this part; part 3 removed it.
- `unsupportedOperation(operation, reason)` from `src/domain/error.ts:158`; the adapter imports it through `src/domain/index.js`.
- `src/ports/file-system.ts`: the doc block above `writeExclusive`.
- Tests: the first seven unit rows of the create. Extend `test/unit/adapters/browser/browser-file-system.test.ts`; `rejectionNamed(name)` (L211) is there, and `directory(children)` (L220) has fixed entries, so the directory that grows is a new double. The pattern of the stub is in `browser-concurrency.test.ts:13`.

**2. The reads.** One commit, `fix(browser):`. Before the rename, which makes them needed in Firefox.

- `src/adapters/browser/browser-file-system.ts`: `read(path)`, `readSlice(path, offset, length)`, `readUtf8(path)`, `stat(path)`, signatures kept. New private `readWhileItChanges(path, pick: (file: File) => Blob): Promise<Uint8Array>`, `openFile(path): Promise<File>`, `lookUpFile(path): Promise<File>`; new local `readWhole(blob: Blob)`.
- `BrowserFileSystem/resolveFileHandle(path, create)` (L347) and `isNotFoundRejection(err)` (L491) do not change.
- Tests: the rows on reads. `fileHandle` (L213) answers a `Blob`, with no `lastModified`: two looks at it compare as unchanged, which is right for the rows that use it.

**3. The atomic rename.** One commit, `fix(browser):`.

- New `src/adapters/browser/move-file.ts`: `moveFile(handle, target: { directory, leaf }, paths: { src, dst }): Promise<void>`. Its own module, as the lock (R-1691).
- `rejectionName(err)` (L477) moves to `src/adapters/browser/rejection-name.ts`, for two files read it now.
- `src/adapters/browser/browser-file-system.ts`: `rename(src: string, dst: string): Promise<void>` (L262), now an arrow property; new `atomicRename`, same signature. `occupantOf(dir, leaf): Promise<'file' | 'directory' | 'none'>` replaces `BrowserFileSystem/assertDoesNotExist` (L430).
- `src/ports/file-system.ts`: the doc blocks of `rename` (from L220) and `atomicRename` (from L250). The member stays optional.
- Tests: the rows on the rename, the three rows that flip. `test/unit/repository/wrap-fs-validator.test.ts:795` keeps its row and loses "as the browser adapter is"; so do the comments of `withoutAtomicRename` in `reftable-transaction.test.ts:110` and `fetch-pack.test.ts:259`.

**4. The compaction probe.** One commit, `fix(refs):`.

- `src/application/primitives/reftable-transaction.ts`: `probeStackSizes(ctx, gitDir): Promise<StackSizeProbe>` (L302) does not change. New `probeCurrentStack(ctx, gitDir): Promise<StackSizeProbe | undefined>`, `undefined` on `FILE_NOT_FOUND`, read by `runAutoCompaction` (L1181), which then returns. `isFileNotFound(err)` (L154) is there.
- Tests: the first two rows on the reftable. Model: L2734, "a FILE_NOT_FOUND reading tables.list during auto-compaction sizing".

**5. The recovery goes.** One commit, `fix(refs):`. Settled by R-1697.

- `src/application/primitives/reftable-transaction.ts`: `breakStaleLockIfProvable` (L210) and its call in `acquireStackLock(ctx, gitDir)` go, with the import of `bytesEqual`. `commitListBody(ctx, gitDir, lockPath, names)` (L881) keeps its signature and commits through `atomicRename`, else `rename`. Module comment, L39 to L57.
- `test/parity/scenarios/reftable-refs.scenario.ts`: the arm at L168, its helper at L128, the comment at L9.
- Tests: the rows on the reftable without `atomicRename`; the rows that pin the recovery go.

**6. The Playwright rows.** No commit of its own: each row goes with the part that turns it green.

- `test/browser/opfs-roundtrip.spec.ts`: new `describe('OPFS exclusive create')`, `describe('OPFS read beside a replacement')`, `describe('OPFS rename')` and `describe('OPFS reftable')`. Model: L70 to L113, which imports `BrowserFileSystem` from `/dist/esm/adapters/browser/index.js` in the page. `OpfsFs` (L52) has every method needed.
- `test/browser/fixtures.ts`: `readyPage`, `waitForTsgitReady(page)`, `resetOpfs(page)`. The second page is `context.newPage()` of the same test. The worker is a module worker from a `Blob` that imports the same file by its absolute URL.
- The reftable repository is written in the page: its config, its `HEAD` and an empty `tables.list`. Each `tag.create` names its `target`.
- Run with `npm run test:e2e -- --project=chromium --project=firefox`; a bare `playwright test` uses a stale bundle.
- Red check: undo the part, rebuild, see the row red, restore.

**7. Docs.** One commit, `docs:`. The table "Docs, size", with the backlog tick of 32.130.

**8. Size.** One commit, `chore(size):`, after a clean build, and a second one after the review. `.size-limit.json` and `SIZE_CAP` in `tooling/verify-tarball.sh`.

**9. The review.** Five commits, in this order. The documents and the rulings have their own.

| Commit | What |
|---|---|
| 8cb32a04 | `rename-into-place.ts`, for the reftable commit and the pack writer |
| 136a465a | the Playwright handshake; the rename into a directory that does not exist |
| 76d5b901 | `fill-new-file.ts`; the order and the path of two refusals of `rename`; the second look |
| e9f3b70e | `web-locks.ts`, `replace-lock.ts`; the second look goes |
| aae2ed2d | the lock and the look in the members that write; `own-bytes.ts` |

## Out of scope

- **`renameDirectory` in this adapter** — Chromium moves no directory.
- **A directory the user picked** — the docs offer OPFS handles only. There, another program writes past any Web Lock, and Chrome keeps `move()` behind a flag outside OPFS, so a rename there is refused by the browser. Not run: the harness cannot pick a directory.
- **A directory that appears between the look and the `move()`** — see "The rename in the adapter". `move()` has no option that refuses it.
- **A longer wait for `tables.list.lock`**, or `reftable.lockTimeout` — the 100 ms are git's default, and the refusal is clear.
- **A timeout or an abort on the wait** — the port gives the members no signal, and a wait is at most one write long for each caller ahead.
- **WebKit in the Playwright harness** — a persistent context has OPFS on macOS. CI runs Linux, where it was not tried.
- **`breakStaleLockMs`** — opt-in, and the same on every adapter.
- **A tab closed during the write of a new object** — it leaves a file of 0 bytes, for no code runs to remove it. That is the limit "A tab that closes" accepts for a lock.
