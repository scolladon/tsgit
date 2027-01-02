# Design — an exclusive create and an atomic rename in the browser

> Brief: with the browser adapter two callers can take the same lock at once, so a staged file is lost (backlog 32.130); and the lock of a reftable is removed while its holder commits (folded by R-1688).
> Status: revised against R-1681 to R-1707, self-reviewed ×3

## Context

```
today   A: look ─ free ─────> create ──> write      both return, both think they hold index.lock
        B:   look ─ free ─────> create ──> write    the file of the call that reports success is not staged

after   A: [ look ─ free ─> create ─> write ]
        B:            waits                  [ look ─ taken ]  FILE_EXISTS -> RESOURCE_LOCKED

today   rename:  read a.lock ─> write a ─> remove a.lock     a crash or a contender fits between the steps
after   rename:  move a.lock onto a                          one step

today   read:    look ─────> bytes          a replacement fits between: an error, or a wrong read in WebKit
after   read:    [ look ─> bytes ]          any change of the name waits
```

`[ ]` is one lock, the same in the three pairs: see "One lock per leaf name".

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
2. A caller refused with `FILE_EXISTS` by a call in flight finds the whole file, not an empty one.
3. A `writeExclusive` that rejects leaves nothing at the path, and takes nothing that another caller put there. When the store will not remove the unfinished file, the error says so.
4. A read beside any change of its name by a tsgit caller returns one version of the file, whole, or reports the file absent when it was removed. The changes are a rename onto the name or away from it, a plain write, a stream write, an append, the removal of the file, and an exclusive create. A recursive removal is not one of them.
5. A write that fails leaves the file held by nothing: a rename of it right after succeeds. The bytes of before stay.
6. A written chunk holds the bytes of its view and no other byte of its buffer.
7. `rename` and `atomicRename` move a file in one step: a reader finds the old file or the new one, never neither and never a half, and a tab that closes leaves no second copy.
8. A directory at the target is refused with `PERMISSION_DENIED` and keeps what it holds, in every engine.
9. No call of the adapter waits on itself, and no two calls wait on each other. A stream write whose source reads through the adapter settles, whatever file the source reads.
10. Two files with different leaf names do not wait for each other.
11. Where the guarantee cannot be given, the call refuses. It never falls back in silence. Without Web Locks every member that reads bytes, writes, renames or removes a file, or removes an empty directory, refuses.
12. A reftable lock is never removed while its holder commits, and a call whose ref is written does not throw.
13. No adapter option or export is added. No caller of `writeExclusive` changes.
14. A removal takes only what was asked and says what it met. `rmdir` never removes a file. `rm` reports a file absent only when it is.

## Design

### One lock per leaf name

```
name of the lock:  tsgit:replace:<leaf, folded>

read      [ look ─> bytes ]                       shared: reads run together
change                      [ change ─> look ]    exclusive: one at a time, and no read beside it
```

There is one Web Lock per leaf name (R-1704). A read asks it shared. Every member that changes what a name holds asks it exclusive.

| Member | Mode | Under the lock | Looks after its close | When it fails | `operation` without Web Locks |
|---|---|---|---|---|---|
| `read`, `readSlice`, `readUtf8` | shared | the look and the bytes, one lock per attempt | | nothing to undo; a read that fails is tried again | the member's own name |
| `stat` | none | | | nothing | none: it goes on |
| `writeExclusive` | exclusive | the look, the entry, the open, the bytes, the close, the look | yes | aborts its writable, then removes its entry, both under the lock | `writeExclusive` |
| `write` | exclusive | the look-up of the handle, the open, the bytes, the close, the look | yes, and its stat is built from that look | aborts its writable, under the lock | `write` |
| `writeStream` | exclusive | the close and the look | the same | aborts its writable, under no lock | `writeStream` |
| `append` | exclusive | the look-up of the handle, the size, the open, the bytes, the close, the look | yes | aborts its writable, under the lock | `append` |
| `rename`, `atomicRename` | exclusive, on the source and on the target | the `move()` | no | nothing to undo | `rename` |
| `rm` | exclusive | the removal of the entry | no | nothing to undo. The engine says the entry is not there: `FILE_NOT_FOUND`. The engine refuses, for a stream write holds the file or a directory is not empty: `PERMISSION_DENIED`. Any other rejection goes out as it is | `rm` |
| `rmdir` | exclusive | the check of the kind and the removal, together | no | nothing to undo | `rmdir` |
| `rmRecursive` | none | | | nothing | none: it goes on |

- `tryReadUtf8` is `readUtf8`, `writeUtf8` is `write`, `lstat` and `tryLstat` are `stat`.
- `mkdir`, the presence probes and the listings take no lock. They remove nothing and read no bytes.
- **`rmdir` takes it for the sake of files** (R-1707). `removeEntry` also removes a file, so a file must not take the place of the directory after the check:

```
no lock    A: [rmdir: a directory? yes ─────────────────────────> removeEntry ]   B's file is gone
           B:                     [rmdir] ─> [create f, resolved ]
the lock   A: [ a directory? yes ─> removeEntry ]
           B:                                     [ create f ]                    B's file stays
```

- **The caller's code never runs under the lock.** That is why `writeStream` asks it after the last chunk.

**How it came to one.** Four steps, each corrected by a measurement:

| Step | The lock | What broke it |
|---|---|---|
| as planned | a create lock, for `writeExclusive` alone (R-1682) | WebKit: a read beside a rename is complete and wrong, 546 of 5,674 |
| first review cycle | a replace lock beside it, for the reads, the rename and the plain writes (R-1699, R-1702). A second look after the bytes was tried instead, and dropped | the two locks did not exclude each other |
| second review cycle | one lock, which keeps the prefix of the second (R-1704) | `rmdir`, left outside, removed a file that had just been created |
| third review cycle | the same lock, for `rmdir` too (R-1707) | |

The first cycle also made a failed create remove its entry (R-1700), under the create lock. So the removal could take a file that another caller had just put there:

```
two locks   A: [create:  entry ─> write rejects ───────────────> remove ]     B's file is gone
            B:                         [replace:  move onto it ]              B reported success
one lock    A: [ entry ─> write rejects ─> remove ]
            B:                                     [ move onto it ]           B's file stays
```

| | Two locks | One lock |
|---|---|---|
| Chromium, `writeExclusive(x)` beside `rename(x.y, x)`, two pages | the rename resolved and both names gone: 1 of 400, 1 and 2 of 3,000 rounds | 0 of 9,000: both calls resolved and the whole renamed file at the path, every round |
| the same runs, creates that reject with an `AggregateError` while a whole file sits at the path | 20 of 400, 257 and 288 of 3,000 | 0 of 9,000 |
| a `QuotaExceededError` put into the creator's writable, a `write` or a `rename` of the path at once | it resolves, then the path is `FILE_NOT_FOUND`, in the three engines | the other call keeps its file, 45 of 45 in each engine, for a write, a rename, an append, an exclusive create and a stream write |

The real race did not show in Firefox and WebKit: 0 of 400. Two locks taken one inside the other would also exclude. R-1704 refused that. The second lock would add an order to keep and guard nothing more.

**The lock against every serial order.** The security review of the third cycle compared every outcome of concurrent `read`, `write`, `append`, `writeExclusive`, `writeStream`, `rm` and `rename` with every serial order. A stream write counts as two steps, a refused call as no effect.

| Run | Violations |
|---|---|
| all 361 ordered pairs of 19 calls on 3 names, queued behind held locks, 3 runs per engine | none but the old answer of `rm`, in "Found in review" |
| free triples on 3 pages, seeds 17, 34 and 51, 1,200 rounds each, per engine | the same |
| control: the exclusive lock taken out of a copy, seed 17 | 151 (Chromium), 157 (Firefox) and 204 (WebKit) bad rounds of 1,200 |

No call hung.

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

A short span would make the default path worse than today: `writeObject` reads `FILE_EXISTS` as "the object is there". `writeOrKeepArtifact` would compare a pack with an empty file. So the lock covers the look, the create, the write and the `close`. Since R-1705 it covers one look after the close too.

### The name of the lock

```
tsgit:replace:<leaf, folded>        objects/ab/cdef…  ->  tsgit:replace:CDEF…
                                    .git/index.lock   ->  tsgit:replace:INDEX.LOCK
```

| Name | Right for two handles of one directory | Cost on the proto, 300 loose writes, 8 at a time, against today |
|---|---|---|
| one per origin | yes | Chromium 1.82, Firefox 1.16, WebKit 1.75: every write of the origin waits for every other |
| the path from the OPFS root, by `resolve()` | yes | one more call per write, or a cached identity per adapter |
| **the leaf name** | yes: one file has one leaf name, whatever handle leads to it | Chromium 1.00, Firefox 0.97, WebKit 1.34; 1.05, 1.08 and 1.06 in the longer series under "Cost" |

What a handle tells, same in the three engines: the root's `name` is `''`; `root.resolve(sub)` gives `['a', 'b']`; a sub-directory handle cannot give its own path; `isSameEntry` compares two handles, so it cannot make a name.

Two files with one leaf name share a lock: `INDEX.LOCK` in two repositories of one origin, or `a/index.ts` and `b/index.ts` in one. They never refuse each other. The second change waits for the first, then does its own. Loose objects have distinct leaves and do not wait. What the sharing costs a checkout is under "Cost".

**The fold.** OPFS keeps `Foo.lock` and `foo.lock` apart in Chromium and Firefox. In WebKit on macOS they are one file, and so are `é` composed and decomposed. With the exact leaf as the name, `Foo.lock` beside `foo.lock` both succeed there, 60 of 60; folded, 0 of 60.

```ts
leaf.replace(/\p{Cs}/gu, KEPT_FOR_A_LONE_SURROGATE).normalize('NFD').toLowerCase().toUpperCase()
```

The last three steps were checked against APFS, the store under WebKit: every code point to U+1FFFE that has a case or a normal form, Hangul syllables aside, each with its variants. 5,512 pairs are one file, and the fold joins all of them. `normalize('NFD').toLowerCase()` misses 164 (`µ` and `μ`, `s` and `ſ`); `normalize('NFD').toUpperCase()` misses 3 (`ß` and `ẞ`). The third review cycle checked the spellings again: 13,481 aliases over 9,850 names, 0 folded apart. A fold by lower case alone is caught 6,745 times. Joining two names that are two files costs a wait, never a refusal.

**Lone surrogates come first.** OPFS turns each lone surrogate of a name into U+FFFD, so `s\uD800`, `s\uD801` and `s` followed by U+FFFD are one file in the three engines. Two pages each create that file exclusively, under two such spellings. Creates that resolved, for 300 names, in 3 runs:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| without the step | 301, 301, 301 | 300, 300, 300 | 301, 311, 304 |
| with it | 300 each | 300 each | 300 each |

`\p{Cs}` with the `u` flag meets lone surrogates only: a character of two surrogates stays whole. Every version the docs name has it; `toWellFormed` is not in all of them. The library never gives such a name, for this adapter does not hold raw bytes. Only a direct caller does.

The prefix is needed: a lock name that starts with `-` is refused by the API. Two tsgit versions on one origin exclude each other only while both use the same name, so it does not change later without reason.

### The code

`src/adapters/browser/web-locks.ts` holds what the members and the lock share:

```ts
/** The Web Locks of the origin, which `operation` does not run without. */
export const webLocksFor = (operation: string): LockManager => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation(operation, NO_WEB_LOCKS);
  return locks;
};

/** The stores keep this character for each surrogate that stands alone. */
const KEPT_FOR_A_LONE_SURROGATE = String.fromCharCode(0xfffd); // a string literal in the source

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
export const foldedLeaf = (leaf: string): string =>
  leaf
    .replace(/\p{Cs}/gu, KEPT_FOR_A_LONE_SURROGATE)
    .normalize('NFD')
    .toLowerCase()
    .toUpperCase();
```

`src/adapters/browser/replace-lock.ts` is the one lock, and the only module that asks for one:

```ts
const LOCK_NAME_PREFIX = 'tsgit:replace:';

const lockNameOf = (leaf: string): string => LOCK_NAME_PREFIX + foldedLeaf(leaf);

export const whileNotReplaced = <T>(
  locks: LockManager,
  leaf: string,
  read: () => Promise<T>,
): Promise<T> => locks.request(lockNameOf(leaf), { mode: 'shared' }, read);

export const whileNotRead = <T>(
  locks: LockManager,
  leaves: ReadonlyArray<string>,
  change: () => Promise<T>,
): Promise<T> => {
  const names = [...new Set(leaves.map(lockNameOf))].sort();
  const underAll = names.reduceRight<() => Promise<T>>(
    (inner, name) => () => locks.request(name, inner),
    change,
  );
  return underAll();
};
```

`writeExclusive` keeps its signature:

```ts
const locks = webLocksFor('writeExclusive');
const segments = this.splitPath(path);
if (segments.length === 0) throw permissionDenied(path);
const dir = await this.walkToParent(segments, true, path);
const leaf = leafSegment(segments, path);
await whileNotRead(locks, [leaf], () => this.createFile(dir, leaf, path, data));
```

`createFile` looks with `occupantOf` and throws `FILE_EXISTS` on a file or a directory. Then it makes the entry with `getFileHandle`, and `fillNewFile` writes it or removes it.

- **Web Locks are asked first**, before the path is read and before any handle.
- **Refusals about the path come next**, outside the lock: the root, `..`, a file in the way.
- **A rejection of `createFile` comes out of `request` as it is**, `FILE_EXISTS` and its `path` included.

**No call waits for ever.** Only `whileNotReplaced` and `whileNotRead` ask a lock, and under a lock the adapter calls handles only. The one nested request is the second name of a rename. Both names are asked in the order of the lock names as strings, and once when they are equal, so `a` onto `b` and `b` onto `a` at the same time settle one after the other.

A seeded stress checked it in the three engines: two pages, 6 loops each, 12 s, every member over 4 paths with 2 folded leaf names, and stream sources that call the adapter on the same names, three deep. Three runs after R-1704, no call past its 15 s limit. A wait on itself, planted in the build, is reported each time.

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

`src/adapters/browser/fill-new-file.ts` holds the tail of the create (R-1700, R-1704, R-1705):

- **The removal runs under the one lock**, in the same turn as the look and the entry. No other call meets the unfinished file as a finished one, and no other call can have put its own file there.
- **The writable is aborted first.** The three engines refuse to remove an entry whose writable is open. An abort that rejects does not stop the removal.
- **The first rejection goes out as it is** when the clean-up succeeds. An entry already gone is not a failure.
- **A clean-up that fails goes out with the fault**, in one `AggregateError`: the fault first, then each rejection of the clean-up. The message names the step that failed:

```
<path> could not be written, and its writable could not be aborted, and its unfinished file could not be removed
```

`clean-up.ts` builds that message, for this create and for the plain writes.

**The look after the close (R-1705).** An exclusive create looks at its file once before it lets the lock go, as the other writers do. WebKit, CPU loaded; page A does `rename('v', 'aside')` then `writeExclusive('v')`, page B reads `v`:

| | Empty reads | Reads |
|---|---|---|
| no look | 6, in 2 events | about 136,000 |
| the look | 0 | about 131,000 |

Six is few. The mechanism is the one R-1702 settled: WebKit resolves `close()` before the bytes show to another page. This design first left the look out, on 41,000 reads without a bad one. A look that rejects fails the create like any other step: the file is removed. Only a file already gone is let through.

### A write that fails

`write`, `writeStream` and `append` left their writable open when they failed, and main has the same code. The engine then holds the file. A `QuotaExceededError` put into the chunk write or the close, then a rename of the file right after:

| Renames refused | Chromium | Firefox | WebKit |
|---|---|---|---|
| before | 6 of 6 | 6 of 6 | 0 of 6 |
| before, a `writeStream` whose source rejects | refused at once | still refused 3 s later | |
| after | 0 of 18 in all, and the rename succeeds at once, 3 of 3 in each engine | | |

What ships (R-1706), `abortedOnFault` in `src/adapters/browser/clean-up.ts`:

```ts
try {
  return await fill();
} catch (fault) {
  throw faultAfterCleanUp(fault, path, await abortOf(writable));
}
```

- **The abort runs under the lock** for `write` and `append`, and under no lock for `writeStream`.
- **The rejection goes out unchanged**, and the old bytes stay. An abort that fails goes out with it, in the `AggregateError` of the section above.
- **No entry is removed.** Only an exclusive create knows that the entry is its own. A plain write that fails on a new name leaves the empty file it made.
- An abort after a close that succeeded, or after a write the engine refused, resolves in the three engines. So no state is kept to choose.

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

Refuse. The reads, the writes, the rename and the removals of a file and of an empty directory stand on the same API since the review, so they refuse too (R-1699, R-1702, R-1704, R-1707):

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
| `rm` | `rm` |
| `rmdir` | `rmdir` |

Every one refuses before it asks for a handle, so no directory is made. `stat`, the presence probes, the listings, `mkdir` and `rmRecursive` take no lock and go on.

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

Nothing of the Web Lock outlives the page, and the file left behind refuses as git's does. A page that is suspended while it holds a lock makes the callers of that leaf name wait until it resumes or closes: the readers and the writers alike.

A tab closed at a random moment of a loop of renames of 256 KB files. Closes that left both the source and the target with the same bytes, which is a lock stranded after its commit:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| today, a copy | 9 of 40 | 6 of 40 | 8 of 40 |
| `move()` | 0 of 40 | 0 of 40 | 0 of 60, built |

The target was whole in every close.

### Cost

**At HEAD, against the build before the second cycle** (11c9f34e). Medians of 11 rounds in turn, two series, on a machine at load 6 to 8:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `writeExclusive`, 300 in a row, ms | 247 → 265; 264 → 278 | 1,058 → 1,185; 1,099 → 1,139 | 313 → 423; 324 → 438 |
| 300, 8 at a time, ms | 154 → 161; 159 → 169 | 910 → 965; 901 → 947 | 210 → 251; 201 → 252 |
| `rm`, µs | 159 → 192; 158 → 191 | 7,769 → 7,771; 7,606 → 7,677 | 125 → 211; 109 → 185 |
| `rename`, µs | 392 → 428; 417 → 451 | 10,981 → 11,069; 10,854 → 10,880 | 576 → 595; 476 → 517 |
| `add` of 200 files, ms | 198 → 208; 206 → 206 | 1,288 → 1,318; 1,223 → 1,251 | 260 → 280; 263 → 293 |
| `write` of 5 kB, µs | 835 → 704; 914 → 763 | 4,317 → 3,507; 3,988 → 3,355 | 1,662 → 1,373; 1,450 → 1,191 |

- A create pays for its look after the close. An `rm` pays for the lock, and a `rename` for its second name. The share of the lock in the cost of a create was not measured apart.
- `write` got cheaper: one look serves the wait and the stat.

**Files of one leaf name in one repository.** A checkout writes up to 32 files at once, and trees hold many `index.ts`. 200 direct `write` of 5 kB, 32 wide, 7 rounds in turn, median ms, e9f3b70e → 608f363a. The second has the lock and the look on `write`, the first has neither; the look-up of the handle came under the lock later:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 200 distinct leaves | 88 → 93 | 752 → 755 | 188 → 227 |
| one leaf in 200 directories | 88 → 144 | 1,247 → 1,586 | 173 → 290 |

About 0.3 ms more per file in Chromium and WebKit, 1.7 in Firefox. Through the library's `checkout` of 200 files the effect is not separable from noise.

**The lock alone, on the proto, before the review.** It teaches what a lock costs a create, without the look and without the other members. 300 files of 400 bytes in `objects/xx/`, then one `add` of 200 files. 9 rounds, today and proto in turn, medians, on a machine that was not idle.

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| 300 in a row | 263 → 309 ms (1.17) | 795 → 871 (1.10) | 218 → 241 (1.11) |
| 300, 8 at a time | 166 → 174 (1.05) | 689 → 743 (1.08) | 144 → 152 (1.06) |
| 300, 32 at a time | 169 → 172 (1.02) | 686 → 737 (1.07) | 147 → 142 (0.97) |
| `add` of 200 files | 177 → 183 (1.03) | 662 → 660 (1.00) | 220 → 211 (0.96) |
| 300 bare `locks.request` | 9 ms | 10 ms | 16 ms |

An earlier series of 5 rounds had Chromium in a row at 1.04 and WebKit at 1.25, 8 at a time at 1.34: the spread is that wide.

**The move against the copy, before the review.** The rename got cheaper. Milliseconds per rename onto an existing file, medians of 7 series, with no lock on either side:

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
| another writer has the source or the target open | `NoModificationAllowedError` | same | moved; the late writer wins | `PERMISSION_DENIED`, `src` when nothing stands at the target, else `dst` |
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

const moveRefusal = async (err, handle, target, { src, dst }): Promise<unknown> => {
  const name = rejectionName(err);
  // One engine gives this name to a missing target directory too.
  if (name === 'NotFoundError') return fileNotFound((await isThere(handle)) ? dst : src);
  if (!isEngineRefusal(err)) return err;
  // The engine does not tell which of the two files it holds: at a free target it is the source.
  return permissionDenied((await isFree(target)) ? src : dst);
};
```

`isEngineRefusal`, in `src/adapters/browser/rejection-name.ts`, is true for `InvalidModificationError` and `NoModificationAllowedError`. `rm` asks the same test. `isThere` opens the source: only a `NotFoundError` says it is gone. `isFree` looks up the target: only a `NotFoundError` says nothing is there. `moveFile` runs the move, and only the move, under the lock of the two names:

```ts
await whileNotRead(locks, [source.leaf, target.leaf], () =>
  source.handle.move(target.directory, target.leaf),
);
```

In `browser-file-system.ts`:

```ts
rename = async (src: string, dst: string): Promise<void> => {
  const locks = webLocksFor('rename');
  const handle = movable(await this.resolveFileHandle(src, false));
  const segments = this.splitPath(dst);
  const directory = await this.walkToParent(segments, true, dst);
  const leaf = leafSegment(segments, dst);
  if ((await occupantOf(directory, leaf)) === 'directory') throw permissionDenied(dst);
  const source = { handle, leaf: leafSegment(this.splitPath(src), src) };
  await moveFile(locks, source, { directory, leaf }, { src, dst });
};

atomicRename = async (src: string, dst: string): Promise<void> => {
  await this.rename(src, dst);
};
```

- **`rename` itself moves.** Every other lock commits through `rename`: refs, `index.lock`, config, `shallow.lock`, sparse patterns. Their crash window closes only there. `atomicRename` delegates, as in `memory-file-system.ts:354`.
- **Two names, one order** (R-1704). `x.lock` onto `x` asks for both, in the order of the lock names, so two renames that cross do not wait on each other. `d/f` onto `f` and `f` onto `F` have one folded name and ask once. The source is under the lock because a read of it must not see it go and come back.
- **The look keeps the directory.** Firefox would destroy it. The look and the move are two steps, and the look is outside the lock. So a directory made between them by another tab still meets what the engine does. `branch.create x` against `branch.create x/y` from two tabs, 60 rounds per engine: no reported branch lost, before or after.
- **`occupantOf(directory, leaf)`** answers `'file'`, `'directory'` or `'none'` and passes any other rejection on. `writeExclusive` asks the same look.
- **The source is looked up first**, so `FILE_NOT_FOUND` does not depend on how an engine names a missing source. A source that goes after that look is told apart from a target directory that goes, by `isThere`.
- **Who can still hold a source, or a target.** Between tsgit callers only a `writeStream` still in flight, for its writable is open outside the lock. Chromium and Firefox refuse that rename. A `write` or an `append` in flight is waited for.
- **An unknown rejection goes out as it is.** Callers read `FILE_NOT_FOUND` as "nothing there", so a fault must not take that name.
- **The directory-handle cache is not touched.** It holds directories. The source is a file, and the target is not a directory: no cached key is either path or lies under it. The invalidation of main came with `rm`.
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
- **The retry stays, though little can cause it now.** Every change that asks the lock waits. A recursive removal and a program that is not tsgit do not.
- **No count of attempts.** Two failed reads in a row of one unchanged file are a fault, and its own error goes out. `isSameVersion` compares the date and the size.
- `openFile` is the lookup and `getFile()`. A `NotFoundError` of `getFile()` is `FILE_NOT_FOUND`. An empty `File` is looked up once more, for WebKit gives one for a removed file.
- `read`, `readSlice` and `readUtf8` each go through the loop, under their own name for the refusal; `readUtf8` decodes the bytes. `stat` takes its `File` from `openFile`, with no lock.

**A name removed and made again.** When its path is removed and made again between the look and the bytes, WebKit fills the length of the old `File` with zeros. The retry cannot see it: the read is complete. Two pages, runs of 3.5 s, bad reads in WebKit:

| Another page does | Before R-1704 | After |
|---|---|---|
| `rm`, then `write` | 154 of 3,141; 110 of 3,145; 92 of 3,206 | 0 of 34,004 |
| `rm`, then `writeExclusive` | 69 of 2,770; 45 of 2,549; 62 of 2,217 | 0 of 33,116 |
| `rename` away, then `writeExclusive` | 43 of 3,330; 29 of 3,039; 38 of 3,409 | 0 of 34,639 |
| control: `write` of a temporary file, then `rename` | 0 | 0 of 48,278 |

Chromium and Firefox: 0 in every shape, before and after. It was not reproduced through the library: `reset --hard` in a loop beside reads gave 0 bad of 12,526 reads over 152 resets. Whether main does the same was not measured. So `rm` and the source of a `rename` take the lock.

**A second look was tried and dropped.** For one commit of the first cycle a read looked at the file again after its bytes and compared the two looks. WebKit dates a file to the whole second, so it cannot tell size A, B, A within one second: 16 bad reads of 2,090 were left. It also cost more than the lock. R-1699 refused it.

### The replace lock

Its modes, spans and names are in the table of "One lock per leaf name". This section is why the spans are what they are, and what they were measured to do.

```
read, each attempt    [shared:    look ─> bytes]
rename        look at target ─> [exclusive, both names: move]
rm                              [exclusive: remove]
rmdir                           [exclusive: a directory? ─> remove]
writeExclusive                  [exclusive: look ─> entry ─> open ─> write ─> close ─> look]
write                           [exclusive: entry ─> open ─> write ─> close ─> look]
append                          [exclusive: entry ─> size ─> open ─> write ─> close ─> look]
writeStream   entry ─> open ─> chunks ─> [exclusive: close ─> look]
```

**What it cures first (R-1699).** In WebKit a rename that changes the size gives the reader the new bytes at the old length. The read is complete by its length and wrong by its content. A page renames four sizes in turn (100, 300,000, 5,000 and 70,000 bytes) while others read:

| WebKit | Bad | Reads |
|---|---|---|
| before the review: one look, retry on a failed read | 546; 554 | 5,674; 5,655 |
| a second look after the bytes (76d5b901) | 0 | 4,348 |
| the same, eight overlapping readers and two sizes in turn | 16 | 2,090 |
| the lock (e9f3b70e), every shape, the three engines | 0 | |

Through the library, `openRepository` and `config.get` beside a page that replaces `.git/config`: 67 `CONFIG_PARSE_ERROR` and 9 silent absences in 3,065 gets before; 0 and 0 in 3,116 with the lock. Chromium and Firefox: 0 throughout.

**The plain writes need it too (R-1702).** With the lock on the reads and the rename only, WebKit got worse beside a plain `write`: 64, 79 and 85 bad `read` of about 1,850, against 16, 22 and 20 before the review. `readSlice`: 105 to 127, against 89 to 127.

**Why each span:**

| Member | Why |
|---|---|
| `rename` | the move is the one step that replaces |
| `rm` | a name removed and made again reads as zeros in WebKit |
| `rmdir` | the check and the removal are two steps, and the removal takes a file as well. With no lock a file created between them was removed |
| `write` | a rename onto a file whose writable is open is refused. With the lock on the close alone: 3,134 of 4,564 renames in Chromium, 251 of 643 in Firefox. With the whole write: 0. The look-up of the handle is inside too, for it makes the entry, which a removal could take before the bytes |
| `append` | the same, and two appends at once wrote at the same position; now the second writes after the first |
| `writeStream` | its source is the caller's and may read through the adapter |

**The hang that `writeStream` avoids.** With the lock around the whole stream, copying `in/a` to `out/a` from a lazy source waits for ever: the source asks the shared lock of `a` while the write holds it. Seen in the three engines. No call path of the library does it: `fetch-pack.ts` streams to a `tmp_pack_` name, and `write-working-tree-file.ts` streams bytes already in memory. With the span above the copy settles in the three engines.

**The look after the close.** WebKit resolves `close()` before its bytes show to another page. One `getFile()` before the lock goes waits for them. Files of 50 to 200 bytes, CPU loaded, writer and reader in two pages:

| WebKit writer | Bad | Reads |
|---|---|---|
| lock around `close()` alone | 127 | 76,684 |
| lock around the whole write | 2 | 61,628 |
| lock around `close()`, then one `getFile()` under the lock | 0 | 64,634 |
| library `rename` | 0 | 88,400 |

`closeAndShow`, in `src/adapters/browser/close-and-show.ts`, is the close and that look, for the four members that write. A file removed since is not a fault there. Any other rejection of the look goes out.

**One look serves both.** `closeAndShow` gives the `File` it saw, and `write` and `writeStream` build their stat from it. So the stat describes the version the call wrote, not one that came after. When the file is gone, or seen empty, the stat is a fresh `lstat` outside the lock: WebKit gives an empty `File` for a removed file.

**As built** after R-1704, bad / reads:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| `write` | 0 / 4,696 | 0 / 1,850 | 0 / 2,720 |
| `writeStream` | 0 / 6,137 | 0 / 3,030 | 0 / 2,673 |
| `append` | 0 / 3,644 | 0 / 1,563 | 0 / 2,336 |
| `rename`, four and two sizes | 0 / 14,850 | 0 / 10,908 | 0 / 11,213 |
| `rm`, then `write` | 0 / 72,902 | 0 / 30,053 | 0 / 34,004 |
| `rm`, then `writeExclusive` | 0 / 72,918 | 0 / 40,678 | 0 / 33,116 |
| `rename` away, then `writeExclusive` | 0 / 75,336 | 0 / 39,565 | 0 / 34,639 |
| renames refused beside a plain write | 0 of 4,114 | 0 of 753 | 0 of 2,869 |

Small files under load, taken in the first cycle (aae2ed2d). WebKit, 24 CPU burners, 60 runs each, bad reads: 0 of 76,430 (`write`), 0 of 114,121 and 0 of 116,489 (`writeStream`), 0 of 61,060 (`append`), 0 of 145,840 (`rename`). The control in the same run, a raw close without the look: 96 of 104,328.

**Cost of a read**, taken in the first cycle; the reads have not changed since. µs per call on a file of 5 kB:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| one look | 283–305 | 222–230 | 426–480 |
| a second look | 366–379 | 329–339 | 678–721 |
| **shared lock** | 341–353 | 282–286 | 563–570 |

In the same cycle a rename beside eight readers took about 2.5 ms instead of 0.4, and no rename starved. What the changes cost is under "Cost".

**What the lock does not cover.**

- A recursive removal. `rmRecursive` takes a whole tree, whose leaf names it does not know. R-1707 leaves it outside too. The read that meets one gives the file, or tries again and gives `FILE_NOT_FOUND`. A file made again at once at the same path is the case of "A name removed and made again", with no guard.
- The empty new file of a stream write before its close. `writeStream` makes the entry before its bytes and outside the lock, so a reader can find it empty, as on main. Nothing is replaced there.
- A directory that appears between the look at the target and the move.
- `stat` and the presence probes, which ask no lock. They can see the entry of a new file before its bytes.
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
- What the library's own paths copy, by reading the callers:

| Bytes | Copied |
|---|---|
| a work-tree file over 1 MiB, streamed from a loose blob | once: one view of the whole file, less its header |
| a fetched pack | once, frame by frame: each side-band frame is one byte short of its buffer, at most 65,515 bytes. 7 µs per frame in Chromium, 14 in Firefox, 5 in WebKit: about 11, 22 and 8 ms per 100 MB |
| lock files, refs, loose objects, work-tree files up to 1 MiB | no |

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
| the helper of the create lock | generic over what `create` returns | returned nothing: its one caller did. The helper is gone since R-1704 |

### Found in review

The review ran the built library again, in the three engines, in three cycles. Each finding is folded, but for the two lines the third cycle leaves to "Out of scope".

**First cycle.** What its rows say ships is what shipped then; the second cycle changed the lock of the second row.

| Found | What ships | Commit | Ruling |
|---|---|---|---|
| WebKit: a read beside a rename that changes the size is complete by its length and wrong by its content, 546 of 5,674 | a second look first; then a shared lock on each read and an exclusive one on the move | 76d5b901, e9f3b70e | R-1699 |
| a create that fails leaves a 0-byte file, and the next `writeObject` takes it for the object; on main too | the entry is removed under the create lock, which is the one lock since the second cycle | 76d5b901 | R-1700 |
| WebKit: a read beside a plain write is wrong as well, and more often once the reads alone hold the lock | `write`, `writeStream` and `append` hold the lock exclusively, each for its own span, and look after the close | aae2ed2d | R-1701, superseded by R-1702 |
| a lock around a whole `writeStream` waits for ever when the source reads a file of the same leaf name | the lock covers the close and the look | aae2ed2d | R-1702 |
| two appends at once write at the same position | the look at the size is under the lock | aae2ed2d | R-1702 |
| WebKit writes the whole buffer behind a view; on main too | a view that does not fill its buffer is copied | aae2ed2d | R-1703 |
| the reftable commit and the pack writer call the rename detached from its adapter, so a consumer's adapter that reads `this` there cannot commit; the first came with this branch, the second is on main | both go through `rename-into-place.ts`, which keeps the receiver | 8cb32a04 | R-1697 holds |
| `rename` makes the directories of the target, then refuses a handle without `move` | the refusal comes first; a handle that moves still gets its directories | 76d5b901 | R-1693 holds |
| Chromium: `move()` rejects `NotFoundError` when the target directory is gone, and the refusal named the source | the refusal names the target when the source still opens | 76d5b901 | R-1695 holds |
| the Playwright row of a page that reads beside a page that renames could read nothing on a slow machine | the writer starts after the first whole read; a rename into a directory that does not exist has its row | 136a465a | none needed |

**Second cycle.**

| Found | What ships | Commit | Ruling |
|---|---|---|---|
| the removal after a failed create took a file that a `write` or a `rename` had just put there; a regression of the first cycle, 1 of 400 rounds in Chromium by a real race, every engine with a fault put in | one lock per leaf for every change of a name; the create lock goes | b76aefb2 | R-1704 |
| WebKit: a read of a name removed and made again is zeros at the old length, up to 154 of 3,141 | `rm` and the source of a `rename` take the lock; so does the look-up of the handle in `write` and `append` | b76aefb2 | R-1704 |
| WebKit: a file created exclusively can read empty right after, 6 of about 136,000 | the exclusive create looks after its close | b76aefb2 | R-1705 |
| `write`, `writeStream` and `append` leave their writable open when they fail, and the next rename of the file is refused, 6 of 6 in Chromium and in Firefox; on main too | they abort it; no entry is removed | 72bd3733 | R-1706 |
| a refused move named the target when the engine held the source | the refusal names the source when nothing stands at the target | b76aefb2 | R-1695 holds |
| the error of a failed clean-up did not tell an abort that failed from a removal that failed | the message names each, and neither rejection is dropped | b76aefb2 | R-1700 holds |
| `write` and `writeStream` looked twice at the file after their close | one look, under the lock, serves the stat | 36454736 | R-1702 holds |
| no unit row failed when the removal ran after the lock was let go | a row with two adapters over one store | b76aefb2 | none needed |
| Playwright: an assertion that could not fail; 200 rounds of 94 kB near the timeout of a slow runner; repeated stubs | a version other than the first must be read; 100 rounds; the stubs are shared | b1acf4e2 | none needed |

**Third cycle.**

| Found | What ships | Commit | Ruling |
|---|---|---|---|
| `rmdir` checked the kind, then called `removeEntry`, with no lock: a file that took the place of the directory in between was removed after its own call had resolved; older than this change | the check and the removal run together under the exclusive lock of the leaf | d86aa45c | R-1707 |
| `rm` turned every rejection of its removal into `FILE_NOT_FOUND`: a file held by a stream write in flight was reported absent while it stood, 3 of 3 runs in each engine | the three answers of the member table; one test of an engine refusal, shared with the move | d86aa45c | none of its own; the codes are those of R-1695 |
| two names that differ by a lone surrogate are one file in the store and had two locks; older than this change | the fold replaces each lone surrogate first | d86aa45c | R-1684 holds |
| no row failed for some faults: the look after the close of a create that rejects, the abort of a failed create held back, renames that cross with a mixed-case pair, `rm` of a path that holds nothing, a create whose entry is refused | a row for each, confirmed by the hand mutation its finding named | c6bf155a | none needed |
| the store double let go of a file before its abort had ended, and counted a close followed by an abort twice | an abort lets go once it has ended, and a writable lets go once | c6bf155a | none needed |

**`rmdir`, measured.** Page A is paused before its removal; page B removes the directory, then renames onto the name or creates it exclusively. Then the same race unforced, two pages, 3 runs of 3,000 rounds per engine:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| paused, the file gone, before | 9 of 9 | 9 of 9 | 8 of 9 |
| paused, after | 0 of 9 | 0 of 9 | 0 of 9 |
| unforced, resolved creates lost, before | 0 of 9,000 | 0 of 9,000 | 2 in one run, 0 in the two others |
| unforced, after | 0 of 9,000 | 0 of 9,000 | 0 of 9,000 |

A library path reaches it by reading the code; it was not run. The ref store prunes emptied directories through `removeEmptyDirectory`. So a tab that deletes `refs/heads/a/b` beside a tab that creates `refs/heads/a` could delete the new ref.

**`rm`, through the library.** `repo.rm(['f'])` beside a caller's own `writeStream('f')` answered `removed: ['f']`, dropped the index entry and left the file untracked. Now it surfaces `PERMISSION_DENIED` and keeps the index entry and the file. `rm` of a directory that is not empty is `PERMISSION_DENIED` in the three engines; it was `FILE_NOT_FOUND`.

**Two results that found nothing.** The code review had no finding. Its reviewer undid six behaviours of the second cycle in a copy, and each turned 2 to 14 rows red; the separate create lock put back turned 14. The serial-order check of "One lock per leaf name" ruled out a fault of the lock itself.

### Docs, size

| File | Change |
|---|---|
| `docs/understand/security.md`, "Browser limit" | rewritten: the create is exclusive in an origin, through Web Locks; a closed tab leaves the lock file only when it closes before the commit, for the rename is one step; a read beside a write, a rename or a removal of another tab gives one whole version, or finds no file |
| `docs/get-started/browser.md` | Web Locks and `move()` beside OPFS in the prerequisites; Web Locks are needed for the reads, the writes, the renames and the removals, `rmdir` included, not for the create alone; Chrome 102 and Firefox 111 stay, for both have them; Safari 26, not 17.4, for `createWritable` came with 26; two tabs on one repository: the second write is refused |
| `docs/use/errors.md` | `UNSUPPORTED_OPERATION` in the browser. Without Web Locks its `operation` is `writeExclusive`, `read`, `readSlice`, `readUtf8`, `rename`, `write`, `writeStream`, `append`, `rm` or `rmdir`; without `move()` it is `rename`. The `reason` tells the two apart. `PERMISSION_DENIED` of a refused rename names the source when nothing stands at the target. `PERMISSION_DENIED` of `rm`, with its path: a stream write in flight holds the file, or the directory is not empty; both were `FILE_NOT_FOUND`. A write that fails aborts and passes its own rejection on; a clean-up that fails too makes it an `AggregateError` |
| `docs/understand/security.md` or `docs/get-started/browser.md`, the limits that stay | a view that does not fill its buffer is copied before it is written; the OPFS specs skip WebKit in the CI harness, whose default context has no OPFS there, so its rows were run by hand through a persistent context; a plain write that fails keeps the old bytes, and on a new name leaves an empty file |
| `docs/known-divergences.md` | none opened, none closed: the ledger names neither defect |
| `src/ports/file-system.ts`, doc of `writeExclusive` | one obligation added: calls at once on one path, from any context that shares the store, leave one winner, and a refused call finds the file as the winner wrote it, **in the browser adapter**; Node creates, then writes |
| `src/ports/file-system.ts`, doc of `rename` | the browser moves a file in one step; the sentence on the emulation goes; a directory source and a directory destination keep their codes |
| `src/ports/file-system.ts`, doc of `atomicRename` | the three adapters provide it; optional for a consumer's adapter, whose locks then commit through `rename` and may stay after a crash |
| `src/application/primitives/reftable-transaction.ts`, module comment | "The degraded path" and "Stale-lock recovery" go; one sentence says what an adapter without the member gets |
| `src/application/primitives/internal/rename-into-place.ts` | the comment of the former helper of the pack writer moves there, and no longer names OPFS |
| `src/application/primitives/internal/empty-directories.ts` | its comment no longer says that the browser reports a directory that is not empty as absent: `rmdir` answers `DIRECTORY_NOT_EMPTY`. Done in d86aa45c |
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

Raised a third time after the second review cycle, on a clean build:

| Cap | Before | Measured | After |
|---|---|---|---|
| `.size-limit.json`, "Browser bundle (no-build)" | 416.2 kB | 416,281 bytes | 416.4 kB |
| `.size-limit.json`, "Full library" | 477.2 kB | 477,383 bytes | 477.5 kB |
| `tooling/verify-tarball.sh`, `SIZE_CAP` | 1691 KiB | 1,732,234 bytes | 1692 KiB |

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
| 24 | What the lock of a leaf covers | (a) every change of a name, under one lock: the exclusive create with the removal of its failed file, the plain writes from the look-up of their handle, both names of a rename, the removal of a file · (b) two locks, the replace lock taken inside the create lock · (c) leave the removals and the source of a rename unguarded, the limit in the ledger | (a) | **Settled: R-1704.** With two locks side by side a failed create took the file of another caller. (b) cures that and adds an order to keep. Under (c) WebKit reads zeros, 154 of 3,141. Level: contract. Trade-off: leaf-lock-coverage -> every-name-change. Basis: R-1699, R-1702, D-5, D-12; data loss first. |
| 25 | A look after the close of an exclusive create | (a) one look, under the lock · (b) none | (a) | **Settled: R-1705.** Under (b) a read in WebKit right after the create can find the file empty, 6 of about 136,000. Level: mechanics. Trade-off: look-after-exclusive-create -> look. Basis: R-1702, D-12. |
| 26 | A plain write that fails | (a) abort the writable, remove no entry · (b) leave the writable open · (c) remove the entry of a new file too | (a) | **Settled: R-1706.** Under (b) Chromium and Firefox refuse the next rename of the file, 6 of 6. (c) is for an exclusive create only, which knows that the entry is its own. Level: contract. Trade-off: failed-plain-write -> abort-only. Basis: R-1700, D-5, PATTERN(src/adapters/node/node-file-system.ts). |
| 27 | The removal of an empty directory beside a create | (a) the lock of its leaf, exclusive, for the check of the kind and the removal together · (b) leave it outside the lock | (a) | **Settled: R-1707.** Under (b) a file created between the two steps is removed after its caller was told it had succeeded: 26 of 27 paused rounds, and 2 creates of an unforced race in WebKit. Level: contract. Trade-off: rmdir-beside-a-create -> lock. Basis: R-1704, D-5; data loss first. |

## Test strategy

Neither coverage nor mutation testing includes `src/adapters/browser/`. Each row below was chosen by the change that turns it red. The rows of `reftable-transaction.ts` are under both.

**Unit** — `test/unit/adapters/browser/browser-file-system.test.ts`. Node 22 has no `navigator.locks`, so the whole file stubs `navigator` before each row. Three doubles have their own file:

| Double | What it does |
|---|---|
| `web-locks-double.ts`, `lockManager()` | serves the requests of one name in order: shared ones together, an exclusive one alone; refuses a name that starts with `-`; records each name and mode |
| `store-double.ts`, `sharedStore()` | one directory of files that several pages share. An entry shows when it is made, its bytes when its writable closes. An open writable keeps its entry from being moved, replaced or removed, until its close or its abort has ended. It can hold empty directories, which a removal takes as it takes a file. A `File` whose file was replaced reads the new bytes at the old length, filled with zeros, as WebKit does. `page(before)` holds a call of one page back, or makes it fail |
| `chunk-recorder-double.ts`, `chunkRecorder()` and `CHUNK_WRITERS` | records the bytes each writable is handed, for the four members that write |

The create, `describe('BrowserFileSystem writeExclusive')`:

| Row | Turns red when |
|---|---|
| "Given two calls at once on one path": one returns, the other throws `FILE_EXISTS` with the path | the lock goes |
| "When the winner has not closed its file yet": the refused call settles after the winner's close | the span shrinks |
| "Given the spellings %j and %j of one name": `Foo`/`foo`, `é` composed/decomposed, `µ`/`μ`, `ß`/`ẞ`, and three pairs with lone surrogates ask for one name | one step of the fold goes |
| "Given a file whose close is held back, When another name is created": the other file is closed first | the name becomes one per origin |
| "Given a name with a character of two surrogates": its lock keeps that character | the fold takes every surrogate, not the lone ones |
| "Given a leaf starting with a dash": the file is created | the prefix goes |
| "Given a browser without Web Locks": `UNSUPPORTED_OPERATION`, its `operation` and `reason`, no file created | the refusal goes |
| "Given a look the store refuses": that rejection goes out, and nothing is created | the look swallows it |
| "Given a store that fails at %s", for `createWritable`, `write` and `close`: that rejection goes out and nothing stays | the removal goes, or misses one step |
| "Given a file already at the path": `FILE_EXISTS`, and the file stays | the removal takes the file of another call |
| "Given a failed file the store does not remove": an `AggregateError` of the rejection, then the one of the removal | one of the two is swallowed |
| "Given a failed file that is gone before its removal": the first rejection goes out | an entry already gone counts as a failure |
| "Given a failed file whose writable does not abort": nothing stays, both rejections go out | the abort stops the removal |
| "Given a failed file whose writable does not abort and that the store does not remove": the three rejections, each told in the message | one of the steps is dropped |
| "Given a store that refuses the look at the file once closed": that rejection goes out and nothing stays | the look leaves the steps whose failure removes the file |
| "Given a store that refuses the entry of a new file": that rejection goes out and no removal is asked | the removal covers an entry that was never made |
| "Given a failed write whose abort is held back": the removal is asked once the abort has ended | the removal does not wait for the abort |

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
| "Given $target and a move that rejects $name": `InvalidModificationError` and `NoModificationAllowedError` are `PERMISSION_DENIED`, with `dst` over a file and with `src` at a free target; `NotFoundError` is `FILE_NOT_FOUND` with `dst` while the source opens | one code goes, or the refusal names the wrong file |
| "Given a refused move and a second look at the target the store refuses": `PERMISSION_DENIED` with `dst` | any fault of the look reads as a free target |
| "Given a move that rejects for a cause the adapter does not know": that rejection goes out | it takes a code of its own |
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

**Unit, a read beside a change** — same file, `describe('BrowserFileSystem read beside a replacement')`, over `web-locks-double.ts`.

| Row | Turns red when |
|---|---|
| "Given a file, When $name reads it": one shared lock; "When $name writes it" and "When a file is created there exclusively": one exclusive lock; each with the folded name of the file alone | a mode, the fold or the leaf changes |
| "Given a file and a free target, When %s moves it": one exclusive lock for the source and one for the target | the source leaves the lock |
| "Given a file whose bytes $name still waits for": the move of another adapter starts once the bytes are back; the same for the close of each plain write | the read lets its lock go after the look |
| "Given a rename whose move is in flight", "Given a $name whose close is held back": the read starts after | the change goes out of the lock |
| "Given a file whose bytes one read still waits for": a second read does not wait | the read asks an exclusive lock |
| "Given content to write": the order of the lock, the handle, the open, the bytes, the close and the look. The lock comes before the handle for `write` and `append`, after the last chunk for `writeStream` | a span changes |
| "Given a $name whose look after its close is held back": the read starts once the look has ended | the look goes, or leaves the lock |
| "Given a write whose bytes are still going out": a rename waits for the close and the look | `write` holds the lock for its close alone |
| "Given a file removed once $name has closed it": `FILE_NOT_FOUND` from the stat; "once an append has closed it": it settles | the look takes a removed file for a fault |
| "Given a file that cannot be looked at once closed": that rejection goes out | the look swallows it |
| "Given a source that reads a file of the same name in another directory": the read has its lock before the write asks its own, and the file is copied | `writeStream` holds the lock while it reads its source |
| "Given a file of three bytes", two appends at once: the second writes after the first | the look at the size leaves the lock |
| "Given a first look that fails to read": a second lock is asked | the retry runs under the first lock |
| "Given a directory at the target", "Given a file whose status is asked": no lock | one of them asks it |
| "Given a browser without Web Locks, When $name is called": `UNSUPPORTED_OPERATION`, the `operation` of the table above, no handle asked. `writeExclusive`, `rm` and `rmdir` included | one member falls back, or refuses late |

**Unit, the changes of one name** — same file, `describe('BrowserFileSystem changes of one name')`, two adapters over one `store-double.ts`.

| Row | Turns red when |
|---|---|
| "Given an exclusive create that is about to fail, When another adapter calls $name on its path", for `write`, `append`, `writeExclusive` and `rename`: that call starts once the failed file is gone, and its file stays | the removal leaves the lock, or one of the four takes another lock |
| "Given two exclusive creates of one path, the first on a store that fails": the second creates the file | the same |
| "Given a $name that is about to put a file at a path": the exclusive create is refused and the file stays | the look of the create leaves the lock |
| "Given an exclusive create that has not closed its file yet": the read gives the whole file | the create and the reads have two locks |
| "Given an exclusive create whose look after its close is held back": the read starts once the look has ended | the look of R-1705 goes |
| "Given a file in a directory, When it is removed": one exclusive lock; "Given a removal in flight": the read starts once the file is gone | `rm` leaves the lock |
| "Given a file whose bytes a read still waits for": it is removed once the bytes are back; made again by `rm` then `write`, `rm` then `writeExclusive`, `rename` then `writeExclusive`, the read gives the file it looked at | `rm` or the source of a rename leaves the lock |
| "Given the renames $first and $second", over `CROSSINGS`: `a` onto `b` and `b` onto `a`, then `a` onto `B` and `b` onto `A`. Both calls ask the two locks in one order; at once, both settle, the second after the first | the order goes, or is taken from the names before the fold (the second row would hang) |
| "Given a file that a stream write in flight holds": `rm` is `PERMISSION_DENIED` with the path and the file stays; "Given a path that holds nothing": `FILE_NOT_FOUND` with the path; "Given a removal that rejects for a cause the adapter does not know": that rejection goes out | one of the three answers of `rm` takes another |
| "Given an empty directory in a directory, When rmdir removes it": one exclusive lock with the folded name | `rmdir` leaves the lock, or asks another |
| "Given an rmdir between its check and its removal", then `writeExclusive` or `rename` of another adapter on its path: that call starts once the `rmdir` has ended, and its file stays | the same |
| "Given an exclusive create that waits for the rmdir of its path", then another `rmdir`: `NOT_A_DIRECTORY`, and the created file stays | the check leaves the lock |
| "Given a source and a target of one folded name": one lock | the name is asked twice (the row would hang) |
| "Given an append in flight on a file": a rename of it waits | the source of a rename leaves the lock |
| "Given a stream write in flight on a file": a rename of it is `PERMISSION_DENIED` with the source | the refusal names the target |

**Unit, the stat** — `describe('BrowserFileSystem stat of a written file')`. A writer that is next does not change the stat of `write` or `writeStream`. A file removed under the look, seen empty, is `FILE_NOT_FOUND`.

**Unit, a write that fails** — `describe('BrowserFileSystem write that fails')`, over `store-double.ts`.

| Row | Turns red when |
|---|---|
| "Given a $name that fails at $step": the write or the close for the three plain writes, and the source of a stream. The rejection goes out as it was, one abort, and a rename right after moves the old bytes | the abort goes, or the entry is removed |
| "Given a writable that does not abort": an `AggregateError` of the two rejections, each told | one is swallowed |
| "Given a failed $name whose abort is held back", `write` and `append`: a read waits for the abort | the abort leaves the lock |
| "Given a stream write whose close failed and whose abort is held back": a read does not wait | the abort of a stream takes the lock |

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

**Property** — `test/unit/adapters/browser/browser-file-system.properties.test.ts`. The case and the normal form keep their example rows: they are three platform functions in a chain, and no lens fits them. The step on lone surrogates has a property, for the store's own encoding is its oracle. The review brought seven invariants that no list of examples covers:

| Property, by its `describe` | What is drawn |
|---|---|
| `BrowserFileSystem reads beside replacements`: a read gives one version, whole, or finds nothing when the race removes the file; a range gives that range of one version | the sizes; up to six changes among `rename`, `write`, `writeStream`, `append`, `rm` then `write`, `rm` then `writeExclusive`, `rename` away then `writeExclusive`; the start of each read; the length of each call on a handle; the delay between a close and its bytes; what a stale `File` does: read through to the new bytes, the same filled with zeros, reject, or keep the old ones. All versions have one date, as in WebKit |
| `BrowserFileSystem writeExclusive over a store that fails`: the path holds the new file when the call succeeds, else what it held before | the step that fails, the occupant, the bytes |
| `BrowserFileSystem writeExclusive that fails beside another caller`: the other call succeeds and its file stays | the step that fails; the other call among `write`, `append`, `writeExclusive` and `rename`; its bytes; the start of each call; the length of each call on a handle |
| `BrowserFileSystem bytes handed to a writable`: the bytes of the view, in a buffer of their own | the buffer and the two bounds of the view, for the four members |
| `BrowserFileSystem rm beside a stream write`: the removal succeeds or is `PERMISSION_DENIED`, never told that the file is absent | the number of chunks; the start of each call; the length of each call on a handle |
| `BrowserFileSystem rmdir beside a file that takes the place`: another adapter removes the directory too and puts a file at its path; that file stays | the call that puts the file; its bytes; the start of each call; the time between the check and the removal; the length of each call on a handle |
| `BrowserFileSystem lock of a name`: a name and the one the store keeps for it ask for the same lock | names of letters, whole astral characters, lone surrogates and U+FFFD |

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
| one page renames over a file 100 times, another reads | `OPFS read beside a replacement` | every read is one whole version of four sizes, none rejects, and a version other than the first is read |
| one page writes a file 100 times, another reads | the same | the same |
| 10 `tag.create` at once over two repository objects on a reftable repository, 10 rounds | `OPFS reftable` | each call that returned has its tag; each other is `REFTABLE_LOCKED` and has none; no lock is left |

The writer page starts once the reader has one whole read, so a slow start cannot leave the row empty. The wrong reads of the review were WebKit's, which the harness does not run: in the two engines it runs, the rows guard, and the property holds the shape of WebKit. The same goes for a name removed and made again: no Playwright row, the unit rows and the property hold it. Chromium does not show the recovery's defect; the unit rows do.

WebKit stays skipped, as in the whole file: the default context of the harness refuses OPFS. The unit rows hold the fold. The WebKit tables of this document were run by hand through a persistent context.

**Interop** — none new. The held `index.lock` is pinned against git on Node in `test/integration/empty-pathspec-interop.test.ts` and others, and the mapping is shared. A held `tables.list.lock` (G6) has its row in the reftable interop file, and Node's path does not change.

**Parity** — `test/parity/scenarios/reftable-refs.scenario.ts` planted a stale lock where `atomicRename` is absent, to run the recovery in the browser. That arm is gone, with `plantStaleTablesListLock`. The golden does not change.

### Parts

Parts 1 to 6 and 8 are in, as planned before the review; the line numbers are those of main. Parts 9 to 11 are the three cycles of the review, and the last names win: `readWhileItFails` took the place of `readWhileItChanges`, and `replace-lock.ts` the place of `create-lock.ts`.

**1. The exclusive create.** One commit, `fix(browser)!:`.

- New `src/adapters/browser/create-lock.ts`, the create lock. Part 10 removed it.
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

**9. The first cycle of the review.** Five commits, in this order. The documents and the rulings have their own.

| Commit | What |
|---|---|
| 8cb32a04 | `rename-into-place.ts`, for the reftable commit and the pack writer |
| 136a465a | the Playwright handshake; the rename into a directory that does not exist |
| 76d5b901 | `fill-new-file.ts`; the order and the path of two refusals of `rename`; the second look |
| e9f3b70e | `web-locks.ts`, `replace-lock.ts`; the second look goes |
| aae2ed2d | the lock and the look in the members that write; `own-bytes.ts` |

**10. The second cycle of the review.** Four commits, in this order.

| Commit | What |
|---|---|
| b76aefb2 | one lock per leaf; `create-lock.ts` goes; `close-and-show.ts`; the look of the exclusive create; the names and the message of two refusals; `store-double.ts` |
| 36454736 | one look serves the wait and the stat |
| b1acf4e2 | the Playwright rows |
| 72bd3733 | `clean-up.ts`; the abort of a plain write that fails |

**11. The third cycle of the review.** Two commits, in this order.

| Commit | What |
|---|---|
| d86aa45c | `rmdir` under the lock; the three answers of `rm`; `isEngineRefusal` in `rejection-name.ts`; the lone surrogates of the fold; their rows and the three properties |
| c6bf155a | the rows that were missing; the abort in `store-double.ts` |

## Out of scope

- **`renameDirectory` in this adapter** — Chromium moves no directory.
- **A directory the user picked** — the docs offer OPFS handles only. There, another program writes past any Web Lock, and Chrome keeps `move()` behind a flag outside OPFS, so a rename there is refused by the browser. Not run: the harness cannot pick a directory.
- **A directory that appears between the look and the `move()`** — see "The rename in the adapter". `move()` has no option that refuses it.
- **A recursive removal under the lock** — it would need the lock of every leaf name of the tree. R-1704 leaves it out.
- **`rmdir` of a directory that holds a file open for writing** — it answers `FILE_NOT_FOUND`, where the engine rejects `NoModificationAllowedError`. The library reads that code and `DIRECTORY_NOT_EMPTY` alike.
- **A raw `UnknownError` in WebKit** — a rename or a stream write can reject with it under stress.
- **The entry of a plain write that fails** — an empty file stays at a new name. R-1706 leaves it, for only an exclusive create knows the entry is its own.
- **A rename of a file that a `writeStream` still fills** — refused in Chromium and Firefox. A lock on the whole stream would wait for ever on a source that reads its own leaf name.
- **A longer wait for `tables.list.lock`**, or `reftable.lockTimeout` — the 100 ms are git's default, and the refusal is clear.
- **A timeout or an abort on the wait** — the port gives the members no signal, and a wait is at most one call long for each caller ahead.
- **WebKit in the OPFS specs** — CI runs the WebKit project, and the OPFS specs skip it: its default context has no OPFS. A persistent context has OPFS on macOS; on the Linux runner it was not tried.
- **`breakStaleLockMs`** — opt-in, and the same on every adapter.
- **A tab closed during the write of a new object** — it leaves a file of 0 bytes, for no code runs to remove it. The removal of R-1700 needs a page that lives. That is the limit "A tab that closes" accepts for a lock.
