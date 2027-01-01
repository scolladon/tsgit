# Plan — an exclusive create and an atomic rename in the browser

> Source: design doc `docs/design/browser-exclusive-create.md` · Rulings R-1681 to R-1698
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

```
part 1  exclusive create   Web Lock around look, create, write, close        fix(browser)!
part 2  reads              look again while the file changes                 fix(browser)
part 3  atomic rename      move() instead of read, write, remove             fix(browser)
part 4  compaction probe   a table gone under the probe stops the pass       fix(refs)
part 5  recovery removal   the reftable transaction never breaks a lock      fix(refs)
```

The parts run in this order on one working tree. Each part is one commit. They share files and stay apart
because each is one behaviour with its own rows: parts 1 to 3 in the adapter, where a read must be safe before
the move makes it needed, and parts 4 and 5 in the reftable transaction, one cure and one removal.

Not in this plan: the pages under docs/ and the backlog tick (documentation phase), the size caps
and `npm run validate` (the session, after the last part).

## Sizing rules

- Every part costs a full agent lifecycle (spin-up, zero-context rebuild, gate) — it
  must earn it. No standalone test-only parts for FEATURE code: coverage/interop/property
  tests fold into the implementation part whose code they exercise. EXCEPTION:
  test-infra-only and docs-only parts (tooling config, test helpers, fixtures,
  harness/ADV/property suites, docs/prose) with no `src/` delta ARE standalone — they
  have no implementation part to fold into.
- A part that would be a pure test pass over already-landed code merges into its
  neighbour.
- A part should land in ~100 tool calls. More than ~5 RED→GREEN cycles, or more than 6
  files in its `### Context` block, is two parts. What counts is a path in
  backticks: use them for the files the part CREATES or EDITS, and write read-only
  reference paths in plain text.

## Conventions for every part

- Unit titles: `describe('Given …')` > `describe('When …')` > `it('Then …')`. The short form
  `describe('Given …, When …')` > `it('Then …')` is allowed for one expectation. Playwright titles stay
  flat, as in the file today: `test('Given …, When …, Then …')` inside a `test.describe`.
- Body: `// Arrange`, `// Act`, `// Assert`. The object under test is `sut`. A result is **never** named
  `sut`: call it `result`, `caught`, `refusal`.
- An error assertion checks the data: `code`, then `path`, `operation`, `reason`. Never the class alone.
  Pattern of the file: catch into `caught`, `expect(caught).toBeInstanceOf(TsgitError)`, read `.data`.
- The rows of an `it.each` or `describe.each` live in a named constant.
- No phase, part, ruling or backlog id in source or test. No ignore directive of any kind.
- Functions under 20 lines, no boolean parameter added, nesting at most 2, no `any`.
- Outer loop first: write the Playwright row, see it red, then the unit cycles, then see it green.
- A long command runs in the **foreground**, its output in a file outside the tree: `… > <log> 2>&1`, then read
  the lines that matter. Never end a turn to wait.
- Nothing here is a new public export. `create-lock.ts`, `move-file.ts` and `rejection-name.ts` are
  **internal**: not in `src/adapters/browser/index.ts`, no barrel, no facade, no doc page, no error code.
  The one public change is that `BrowserFileSystem` now has the port's optional member `atomicRename`.
- `src/adapters/browser/` is outside coverage and mutation testing. `reftable-transaction.ts` is inside
  both: every branch of parts 4 and 5 needs the row named for it.

### How to run a Playwright row

```sh
PLAYWRIGHT_BROWSERS_PATH=<browsers-dir> npm run test:e2e -- --project=chromium --project=firefox -g "<title>" > <log> 2>&1
```

- It builds the library first. A bare `playwright test` runs a stale bundle.
- The default browser cache of this machine does **not** hold the pinned builds (chromium 1234, firefox 1538).
  The one who starts the part gives `<browsers-dir>`. Without one: `PLAYWRIGHT_BROWSERS_PATH=<empty temporary
  directory> npx playwright install chromium firefox`, and keep that variable on every run. The symptom of a
  missing one is `browserType.launch: Executable doesn't exist`, which is never the RED you look for.
- WebKit stays skipped in that spec: every new `test.describe` starts with the line the others have,
  `test.skip(({ browserName }) => browserName === 'webkit', 'OPFS not exposed in Playwright WebKit');`

## Part 1 — The exclusive create

### Context

Files:

- `src/adapters/browser/create-lock.ts` — new, internal.
- `src/adapters/browser/browser-file-system.ts` — `BrowserFileSystem/writeExclusive`.
- `src/ports/file-system.ts` — the doc block above `writeExclusive` (L98 to L117), nothing else.
- `test/unit/adapters/browser/browser-file-system.test.ts` — a new top-level `describe`.
- `test/browser/opfs-roundtrip.spec.ts` — a new `test.describe('OPFS exclusive create')`.

**The defect.** Two calls look, both find the path free, both create. Both return, so two callers hold one
lock. Today's code, signature kept:

```ts
async writeExclusive(path: string, data: Uint8Array): Promise<void> {        // L94
  const segments = this.splitPath(path);
  if (segments.length === 0) throw permissionDenied(path);
  const dir = await this.walkToParent(segments, true, path);
  const leaf = leafSegment(segments, path);
  await this.assertDoesNotExist(dir, leaf, path);                            // L430, does not change here
  const handle = await dir.getFileHandle(leaf, { create: true });
  const writable = await handle.createWritable();
  await writable.write(data as FileSystemWriteChunkType);
  await writable.close();
}
```

**The target.** The tail from `assertDoesNotExist` moves, unchanged, to
`private async createFile(dir: FileSystemDirectoryHandle, leaf: string, path: string, data: Uint8Array): Promise<void>`,
and `writeExclusive` ends with `await underCreateLock(leaf, () => this.createFile(dir, leaf, path, data));`.

```ts
/// <reference lib="dom" />
import { unsupportedOperation } from '../../domain/index.js';

const LOCK_NAME_PREFIX = 'tsgit:create:';
const NO_WEB_LOCKS = 'the browser has no Web Locks';

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
const lockNameOf = (leaf: string): string =>
  LOCK_NAME_PREFIX + leaf.normalize('NFD').toLowerCase().toUpperCase();

/** Runs `create` while no other tab, worker or adapter of this origin creates a file of that name. */
export const underCreateLock = async (leaf: string, create: () => Promise<void>): Promise<void> => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation('writeExclusive', NO_WEB_LOCKS);
  await locks.request(lockNameOf(leaf), create);
};
```

`unsupportedOperation(operation, reason)` is in src/domain/error.ts (L158) and comes through src/domain/index.js.

**What binds.**

- R-1681 Web Locks. R-1682 the lock covers the look, the create, the write and the `close`, so a refused call
  finds the whole file. R-1683 the name is the leaf behind the prefix. R-1684 the three-step fold. R-1685 no Web
  Locks: `UNSUPPORTED_OPERATION`, no file, no fallback. R-1686 the loser gets `FILE_EXISTS` with the path it asked.
  R-1687 the commit is breaking. R-1689 a row proves that two leaves do not wait. R-1690 no parity scenario.
  R-1691 the lock has its own module.
- The refusals about the path (the root, `..`, a file in the way) come before the lock. The existing row
  "writeExclusive" under "beneath a regular file" passes with no stub for that reason.
- `createFile` takes no other lock, so there is no deadlock. A rejection of `createFile` leaves `request` as it is.
- Do not touch a caller of `writeExclusive`.

**Port doc.** Add one contract obligation to the block of `writeExclusive`: calls at once on one path, from any
context that shares the store, leave one winner. In the browser adapter a refused call also finds the file as the
winner wrote it; Node creates, then writes. `reports/api.json` goes stale here on purpose: part 3 regenerates it.

**Unit doubles**, new, in the new `describe('BrowserFileSystem writeExclusive')`. Node 22 has no `navigator.locks` and
newer versions have one, so always stub: `vi.stubGlobal('navigator', { locks })`, and
`afterEach(() => { vi.unstubAllGlobals(); })` in that `describe` (import `afterEach`). Model:
test/unit/adapters/browser/browser-concurrency.test.ts. `rejectionNamed(name)` (L211) exists. `directory(children)`
(L220) has fixed entries, so it does not fit here.

```ts
// A root whose files appear when they are created. `closing` holds back the close of a file; `events` tells the order.
const growingRoot = (closing: Readonly<Record<string, Promise<void>>> = {}) => {
  const created: string[] = [];
  const events: string[] = [];
  const handleOf = (name: string) => ({
    createWritable: async () => ({
      write: async () => undefined,
      close: async () => {
        await closing[name];
        events.push(`closed ${name}`);
      },
    }),
  });
  const getFileHandle = async (name: string, options?: { readonly create?: boolean }) => {
    if (created.includes(name)) return handleOf(name);
    if (options?.create !== true) throw rejectionNamed('NotFoundError');
    created.push(name);
    return handleOf(name);
  };
  return { root: { getFileHandle } as unknown as FileSystemDirectoryHandle, created, events };
};

// Runs the callbacks of one name in turn, as Web Locks do, and refuses a name that starts with `-`, as they do.
const lockManager = () => {
  const names: string[] = [];
  const tails = new Map<string, Promise<unknown>>();
  const request = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    if (name.startsWith('-')) return Promise.reject(rejectionNamed('NotSupportedError'));
    names.push(name);
    const turn = (tails.get(name) ?? Promise.resolve()).then(run);
    tails.set(name, turn.catch(() => undefined));
    return turn;
  };
  return { locks: { request }, names };
};
```

**Playwright rows.** `OpfsFs` (L53) has every method needed. Model: L70 to L113 (the class is imported in the page
from `/dist/esm/adapters/browser/index.js`). The second page is `context.newPage()` of the same test, made ready with
`waitForTsgitReady(page)` of test/browser/fixtures.ts (exported, import it). Rounds and size are named constants
passed to `evaluate`: 10 rounds, 65,536 bytes. The code inside `evaluate` is self-contained.

| Row | Shape | Assert |
|---|---|---|
| P1 | one object, `writeExclusive` twice at once on `one/f<round>` | the sorted outcomes of every round are `['FILE_EXISTS', 'ok']`, and the refused call reads 65,536 bytes right after |
| P2 | a root handle with `sub/f<round>`, and an adapter over `getDirectoryHandle('sub')` with `f<round>` | the same |
| P3 | two pages, one `evaluate` in each, started in one `Promise.all` per round | the same |
| P4 | a page and a worker | the same |
| P5 | two `repo.add` at once (`f1`, `f2`) on one repository object, a fresh repository per round | no verdict outside `ok:staged` and `RESOURCE_LOCKED:unstaged`, and at least one `ok:staged` per round |

- P4: a module worker from a `Blob` with the type `text/javascript`, whose source imports the class by its absolute
  URL (`${location.origin}/dist/esm/adapters/browser/index.js`), posts `'ready'`, then answers each path it receives
  with the code or `'ok'` and the length it reads. Checked in both browsers: the import works under the headers of the harness.
- P5: one directory handle per round (`root.getDirectoryHandle('r<round>', { create: true })`) is the `rootHandle`
  of `window.__tsgit.openRepository`. `init()`, write both files with the adapter, the two `add`, then
  `(await repo.status()).changes.map((change) => change.path)` tells what is staged. Needs a small local interface for
  the repository, as `DeltaChainProbeRepo` (L424) is.

### TDD steps

1. **RED, outer.** Write P1 to P5. Run `-g "OPFS exclusive create"`. Seen on today's code, both browsers:
   - P1 and P2 fail on the outcomes: received `["ok", "ok"]` where `["FILE_EXISTS", "ok"]` is expected, 10 rounds of 10.
   - P3 and P4 fail the same way. One or two rounds may be right; the others are not.
   - P5 fails: the unexpected verdicts hold `ok:unstaged` and `FILE_NOT_FOUND:staged`.
2. **RED.** "two calls at once on one path": one fulfils, the other rejects with `FILE_EXISTS` and the path asked.
   Fails: both fulfil.
   **RED.** "the refused call settles after the winner's close": hold `closing.f`, start both calls, push `'refused'` to
   `events` when the second rejects, release, expect `['closed f', 'refused']`. Fails: nothing is refused.
   **GREEN.** `create-lock.ts` with the prefix and the exact leaf, `createFile`, the call in `writeExclusive`.
3. **RED.** `it.each` over `SPELLINGS`, a constant of pairs: `Foo`/`foo`, `\u00e9`/`e\u0301`, `\u00b5`/`\u03bc`,
   `\u00df`/`\u1e9e`. Two calls, one per spelling, ask the lock manager for one name: `names[0]` equals `names[1]`, and
   it starts with `tsgit:create:`. Fails: the two names differ. Each pair needs one step of the fold: lower case for
   `\u00df`, decomposition for `\u00e9`, upper case for `\u00b5`.
   **GREEN.** The fold.
4. **RED.** No `navigator.locks` (`vi.stubGlobal('navigator', {})`): `UNSUPPORTED_OPERATION`, `operation`
   `'writeExclusive'`, `reason` `'the browser has no Web Locks'`, and `created` is empty. Fails: a `TypeError`,
   `Cannot read properties of undefined (reading 'request')`.
   **GREEN.** The refusal.
5. **GUARD**, all three pass once step 2 is green:
   - `b` is created and closed while the close of `a` is held: the names differ. Red if the name becomes one per origin.
   - a leaf `-x` is created: the prefix hides the dash. Red if the prefix goes.
   - a look that rejects `NotAllowedError` passes that same rejection on, and no file is created: `assertDoesNotExist`
     throws it again. Use a root whose `getFileHandle` rejects when `create` is not `true`, and records a creation otherwise.
6. **REFACTOR.** The port doc. Names, sizes of functions.
7. Run `-g "OPFS"`: P1 to P5 green, and every older row of the file green.

### Gate

```sh
npx vitest run test/unit/adapters/browser && npm run check:types && ./node_modules/.bin/biome check src/adapters/browser/create-lock.ts src/adapters/browser/browser-file-system.ts src/ports/file-system.ts test/unit/adapters/browser/browser-file-system.test.ts test/browser/opfs-roundtrip.spec.ts && npm run check:spelling
```

### Commit

`fix(browser)!: create a file exclusively across calls, tabs and workers`

## Part 2 — A read that meets a rename

### Context

Files:

- `src/adapters/browser/browser-file-system.ts` — `read`, `readSlice`, `readUtf8`, `stat`.
- `src/adapters/browser/rejection-name.ts` — new, internal: `rejectionName` moves there (step 6).
- `test/unit/adapters/browser/browser-file-system.test.ts` — a new top-level `describe`.
- `test/browser/opfs-roundtrip.spec.ts` — a new `test.describe('OPFS read beside a rename')`.

**The defect.** A `File` stops being readable once its file is replaced or removed. Today the raw rejection of the
browser goes to the caller, named `NotReadableError` or `NotFoundError` (Chromium), `AbortError` (Firefox). WebKit
may also give an empty `File`, or a slice shorter than asked, for a removed file.

Today, signatures kept (L50 to L69, L135):

```ts
async read(path: string): Promise<Uint8Array>            // resolveFileHandle, getFile, arrayBuffer
async readSlice(path: string, offset: number, length: number): Promise<Uint8Array>   // the guard on negative values stays first
async readUtf8(path: string): Promise<string>            // file.text()
async stat(path: string): Promise<FileStat>              // getFile, else a directory handle on FILE_NOT_FOUND
```

**The target.**

```ts
type BlobRead =
  | { readonly complete: true; readonly bytes: Uint8Array }
  | { readonly complete: false; readonly cause: unknown };

/** A file replaced or removed under its `File` cannot be read through it: it is looked up again. Only
 *  two looks in a row at one unchanged file are a fault of the file, and that fault goes out. */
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

/** One engine answers with an empty `File` for a file removed under the look, so an empty one is looked up twice. */
private async openFile(path: string): Promise<File> {
  const file = await this.lookUpFile(path);
  return file.size === 0 ? this.lookUpFile(path) : file;
}
```

- `lookUpFile(path): Promise<File>` is `resolveFileHandle(path, false)` then `getFile()`, where a rejection that
  `isNotFoundRejection` (L491) knows becomes `fileNotFound(path)` and any other goes out as it is.
- `isSameVersion(a: File, b: File): boolean` compares `lastModified` **and** `size`.
- `readWhole(blob: Blob): Promise<BlobRead>` gives the bytes; the cause when `arrayBuffer()` rejects; and
  `new Error(`read ${bytes.length} bytes of ${blob.size}`)` as the cause when it comes back short. That fault must not
  be `FILE_NOT_FOUND`: callers read that code as "nothing there".
- `read` picks the file, `readSlice` picks `file.slice(offset, offset + length)` (keep its comment: the slice is lazy),
  `readUtf8` is `new TextDecoder().decode(await this.read(path))` (`Blob.text()` decodes the same way, the leading
  byte order mark dropped in both), and `stat` takes its `File` from `openFile`.
- `append` and `resolveFileHandle(path, create)` do not change.

**This loop is stricter than the one drawn in the design**, which gives up on an unchanged second look without
reading it. Two writes in one millisecond give two files with the same date and size. Measured with the move of part 3
in the page, 200 renames against a reading tab, Chromium: the design's loop rejects 5, 5 and 7 reads in three runs; this one
none in 12. The ruling (R-1696) holds as written: an unchanged file that does not read passes its own error on.

**What binds.** R-1696. No count of attempts: each new look answers a file that changed. The rename is still the copy
in this part; part 3 changes it, and without this part it would make Firefox reject reads.

**Unit double**, new:

```ts
// One look at a file: its date, its content, and how its bytes are read.
const fileSeen = (lastModified: number, content: string, readBytes?: () => Promise<Uint8Array>): File => {
  const bytes = encode(content);
  const arrayBuffer = async (): Promise<ArrayBuffer> =>
    new Uint8Array(await (readBytes?.() ?? Promise.resolve(bytes))).buffer;
  const file = {
    lastModified,
    size: bytes.length,
    arrayBuffer,
    text: async () => new TextDecoder().decode(await arrayBuffer()),
    slice: (): unknown => file,
  };
  return file as unknown as File;
};
```

and a root whose `getFile` answers from a list of looks (a `File`, or a rejection to throw), in order, throwing
`new Error('no look left')` when the list is empty; its `getDirectoryHandle` rejects `NotFoundError`, for `stat` falls
back to it. `encode` is imported already. The shared `fileHandle` (L214) answers a `Blob` with no `lastModified`: two
looks at it compare as one version, which is right for the rows that use it.

`READS` is the constant of the tables: `read`, `readUtf8`, `readSlice(path, 0, <size>)`, each with an `invoke` that gives text
(decode the bytes), so one expectation serves the three.

**Playwright row** P6: one page does 200 times `write('rr/t.lock', 4096 bytes all equal to the round)` then
`rename('rr/t.lock', 'rr/t')`; a second page (as in part 1, `context.newPage()` and `waitForTsgitReady`) reads `rr/t` in a
loop until the writer is done. Seed `rr/t` before both start. The pages share `localStorage`: the writer sets a key at
its end, the reader stops on it and has a bound of 20,000 reads. Assert that no read rejects, that every read is 4,096 equal
bytes, and that the count of whole reads is above 0. Return the names of the rejections, not a boolean.

### TDD steps

1. **RED, outer.** P6, `-g "OPFS read beside a rename"`. Chromium fails: the list of rejections holds `NotReadableError`
   and `NotFoundError`, about 85 reads of 1,130, in all 19 runs measured before this part. Firefox passes before and after: a guard there.
2. **RED.** `describe.each(READS)` × `it.each(SECOND_LOOKS)`: the first look rejects `NotReadableError` on its bytes, the second
   reads. `SECOND_LOOKS`: another date; another size; the same date and size (two writes in one millisecond). Expect the
   second content. Fails: the `NotReadableError` goes out.
   **GREEN.** `readWhole`, `openFile` (one lookup for now), `readWhileItChanges`, and the three reads over it. Without `isSameVersion`.
3. **RED.** Two looks at one unchanged file, both rejecting, with two different rejections: the second one goes out, by
   identity. Fails: `no look left`, for the loop goes on.
   **GREEN.** `isSameVersion` and the throw.
   **GUARD.** `it.each(CHANGED_TWICE)`: the first two looks reject and differ by the date only, or by the size only; the
   third reads; expect the third content. Red if the date or the size leaves the comparison.
4. **RED.** A look that gives fewer bytes than its size, then one that reads: the second content, for `read` and `readSlice`.
   Fails: the short bytes come back. Then two short looks at one unchanged file: an `Error` whose message is
   `read 2 bytes of 4`. **GREEN.** The length check of `readWhole`.
5. **RED.** `getFile` rejects `NotFoundError`: `FILE_NOT_FOUND` with the path, for `READS` and `stat`. Fails: the raw rejection.
   **RED.** An empty file whose second look rejects `NotFoundError`: `FILE_NOT_FOUND`, for `READS` and `stat`. Fails: no bytes, and a size
   of 0. **GREEN.** `lookUpFile`, and the second look of `openFile`, and `stat` over it.
   **GUARD.** `getFile` rejects `NotAllowedError`: the same rejection goes out. An empty file seen twice: no bytes.
6. **REFACTOR.** Move `rejectionName(err: unknown): string | undefined` (L477) with its comment to `rejection-name.ts` and import
   it: part 3 reads it from a second file. `isTypeMismatch`, `isInvalidModification` and `isNotFoundRejection` stay. Keep private
   members in the order of the file.
7. Run `-g "OPFS"`: all green in both browsers.

### Gate

```sh
npx vitest run test/unit/adapters/browser && npm run check:types && ./node_modules/.bin/biome check src/adapters/browser/browser-file-system.ts src/adapters/browser/rejection-name.ts test/unit/adapters/browser/browser-file-system.test.ts test/browser/opfs-roundtrip.spec.ts && npm run check:spelling
```

### Commit

`fix(browser): look a file up again when a read meets its replacement`

## Part 3 — The atomic rename

### Context

Files:

- `src/adapters/browser/move-file.ts` — new, internal.
- `src/adapters/browser/browser-file-system.ts` — `rename` (L262 before the run), `atomicRename` (new), `assertDoesNotExist` goes.
- `src/ports/file-system.ts` — the doc blocks of `rename` and `atomicRename` (from L220 and L252 before the run).
- `test/unit/adapters/browser/browser-file-system.test.ts` — a new top-level `describe`, and three rows that flip.
- `test/browser/opfs-roundtrip.spec.ts` — a new `test.describe('OPFS rename')`, and two step titles.
- `reports/api.json` — regenerated here, once: this is the last part that touches the port and the members of the adapter.

**The defect.** Today `async rename(src, dst)` reads `src`, writes `dst`, removes `src`. A tab that closes between the steps leaves both,
which strands a lock after its commit. `atomicRename` is absent for that reason.

**The target.** TypeScript's DOM library does not declare `move`; the module declares the one member it needs.

```ts
/// <reference lib="dom" />
import { fileNotFound, permissionDenied, unsupportedOperation } from '../../domain/index.js';
import { rejectionName } from './rejection-name.js';

/** `FileSystemFileHandle.move`, which TypeScript's DOM library does not declare. */
interface MovableFileHandle {
  readonly move?: (directory: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

const NO_MOVE = 'the browser cannot move a file';
const TARGET_REFUSALS: ReadonlySet<string | undefined> = new Set([
  'InvalidModificationError',
  'NoModificationAllowedError',
]);

const moveRefusal = (err: unknown, src: string, dst: string): unknown => {
  const name = rejectionName(err);
  if (name === 'NotFoundError') return fileNotFound(src);
  return TARGET_REFUSALS.has(name) ? permissionDenied(dst) : err;
};

export const moveFile = async (
  handle: FileSystemFileHandle & MovableFileHandle,
  target: { readonly directory: FileSystemDirectoryHandle; readonly leaf: string },
  paths: { readonly src: string; readonly dst: string },
): Promise<void> => {
  if (handle.move === undefined) throw unsupportedOperation('rename', NO_MOVE);
  try {
    await handle.move(target.directory, target.leaf);
  } catch (err) {
    throw moveRefusal(err, paths.src, paths.dst);
  }
};
```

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

- `handle.move(directory, name)` with two arguments: the form with one is a `TypeError` in WebKit. Call it **on the handle**.
- `occupantOf(directory: FileSystemDirectoryHandle, leaf: string): Promise<'file' | 'directory' | 'none'>` is a module function: a
  lookup that resolves is `'file'`, `isTypeMismatch` is `'directory'`, `isNotFoundRejection` is `'none'`, any other rejection goes out. It
  replaces `assertDoesNotExist`: `createFile` becomes `if ((await occupantOf(dir, leaf)) !== 'none') throw fileExists(path);`.
- Both members are arrow properties, as in src/adapters/memory/memory-file-system.ts (L354): write-pack-artifacts.ts calls
  the member unbound.
- The directory-handle cache is not touched: it holds directories, and no cached key is either path.
- The long comment of today's `rename` goes with the copy. `renameDirectory` stays absent.

**What binds.** R-1692 both members move. R-1693 no `move`: `UNSUPPORTED_OPERATION`, `operation: 'rename'`, nothing written. R-1694 look
at the target first: alone, Firefox's `move` deletes a directory with its files and WebKit's puts the file inside it. R-1695 the codes, by
cause; an unknown rejection goes out as it is. R-816 a directory at the target is `PERMISSION_DENIED` with `dst`. The source is
looked up first, so an absent source is `FILE_NOT_FOUND` with `src` in every engine.

**Port docs.** In `rename`: the first sentence says that the browser moves a file in one step (the words on the emulation and on the
partial failure go); the last sentence says "The browser adapter moves files only" and keeps both codes (a directory source is
`FILE_NOT_FOUND`, a directory destination is `PERMISSION_DENIED` carrying `dst`, no directory is replaced). In `atomicRename`: the three adapters
provide it; it stays optional for an adapter of a consumer, whose locks are then committed in more than one step, so a stop between
the steps can leave the lock behind, and the next write is refused until it is removed. Keep the paragraph on Windows. The block of
`renameDirectory` is right as it is.

**Unit double**, new:

```ts
// A root with the file `a.lock`, whose handle has the given members, beside `children`.
const rootWithSource = (source: object, children: Parameters<typeof directory>[0] = {}) => {
  const root = directory(children);
  const lookUp = root.getFileHandle as (name: string) => Promise<unknown>;
  return Object.assign(root, {
    getFileHandle: vi.fn((name: string) => (name === 'a.lock' ? Promise.resolve(source) : lookUp(name))),
    removeEntry: vi.fn(async () => undefined),
  });
};
```

The source handle is `{ ...fileHandle, createWritable: vi.fn(), move }` with `move` a `vi.fn`. `MEMBERS` is the constant `['rename', 'atomicRename']`.

**Rows of today that change**, each red or broken by the new code:

| Row | Becomes |
|---|---|
| L23 "does not expose atomicRename" | exposes it: `'atomicRename' in sut` is `true`; the comment goes. L38, `renameDirectory`, stays |
| L383 "rename onto itself" | same outcome. The shared `fileHandle` (L214) gains `move: async () => undefined` |
| L676 "the sibling parent cache is left intact" | same outcome. `writableFile` gains a `move` and loses `createWritable`; `removeEntry` of `sub` is not needed |

The rows "rename source" and "rename destination" beneath a regular file (L269 to L273) keep passing.

**Playwright rows**, in `test.describe('OPFS rename')`. Add `mtimeMs: number` to the result of `stat` in `OpfsFs`.

- P7: a file replaces a file, in one directory (`mv/a` onto `mv/b`) and across two (`mv/a` onto `other/b`): the target has the new bytes, the source
  does not exist, and the target keeps the source's `mtimeMs`. Wait 50 ms between the write and the rename.
- The row at L185 (a file onto a directory with a child) stays as it is. Its step title "— rm never ran" becomes "— nothing was moved".
  The step title at L263, "the emulation never unlinked it", becomes "the move onto itself kept it".

### TDD steps

1. **RED, outer.** P7, `-g "OPFS rename"`. Both browsers fail on the date: the copy gives the target a new `mtimeMs`, about 52 ms (Chromium) and
   59 ms (Firefox) later. The bytes and the absent source pass already: that half is a guard, red if `move` gets the
   leaf or the directory of another path.
2. **RED.** `describe.each(MEMBERS)`: called **unbound** (`const { [member]: moved } = sut`), onto a free `a`: `move.mock.calls` is `[[root, 'a']]`, and
   `createWritable` and `removeEntry` are not called. Fails for `rename`: `this` is undefined. Fails for `atomicRename`: not a function.
   **RED.** The row at L23, flipped. Fails: `false`.
   **GREEN.** `move-file.ts` with the bare move, `rename` without the look at the target, `atomicRename`; adapt L383 and L676.
3. **RED.** A directory at the target (`children` is `{ a: directory({}) }`): `PERMISSION_DENIED` with `path` `'a'`, and `move` is not called. Fails: the rename
   resolves.
   **RED.** The look at the target rejects `NotAllowedError`: that rejection goes out, and `move` is not called. Fails: the rename resolves.
   **GREEN.** `occupantOf` in `rename`, then in `createFile`; `assertDoesNotExist` goes. The rows of part 1 stay green.
4. **RED.** `it.each(MOVE_REFUSALS)`: `InvalidModificationError` and `NoModificationAllowedError` are `PERMISSION_DENIED` with `dst`; `NotFoundError` is
   `FILE_NOT_FOUND` with `src`. Fails: the raw rejection.
   **GREEN.** `moveRefusal`.
   **GUARD.** `UnknownError` goes out by identity. Red if the mapping takes everything.
5. **RED.** A source handle without `move`: `UNSUPPORTED_OPERATION`, `operation` `'rename'`, `reason` `'the browser cannot move a file'`, and
   `createWritable` is not called. Fails: a `TypeError`, `handle.move is not a function`.
   **GREEN.** The refusal.
6. **REFACTOR.** The port docs. Remove what is unused. Check that the comment of `invalidateDirectoryHandleCache` is still true.
7. Run `-g "OPFS"`: all green, the row at L185 in Firefox included (without the look its child is lost), and P6 of part 2 included.
8. `npm run docs:json > <log> 2>&1`. The large renumbering of ids in `reports/api.json` is normal. Commit it with the part.

### Gate

```sh
npx vitest run test/unit/adapters/browser test/unit/ports && npm run check:types && ./node_modules/.bin/biome check src/adapters/browser/move-file.ts src/adapters/browser/browser-file-system.ts src/ports/file-system.ts test/unit/adapters/browser/browser-file-system.test.ts test/browser/opfs-roundtrip.spec.ts && npm run check:spelling
```

### Commit

`fix(browser): rename a file in one step`

## Part 4 — A table gone under the compaction probe

### Context

Files:

- `src/application/primitives/reftable-transaction.ts` — `runAutoCompaction` (L1181), new `probeCurrentStack`.
- `test/unit/application/primitives/reftable-transaction.test.ts` — two new `describe`, beside the row at L2734.
- `test/browser/opfs-roundtrip.spec.ts` — a new `test.describe('OPFS reftable')`.
- `src/application/commands/internal/working-tree.ts` — one comment: in the doc of `renameInWorkingTree` (L138) the words
  ", like the browser's own `rename`" go. They are false since part 3.
- `test/unit/application/primitives/fetch-pack.test.ts` — one comment (L259): "the browser adapter's own shape" becomes "the shape of a consumer's own
  adapter". The row at L2345 stays.

**The defect.** After the commit, and outside the lock, the automatic compaction lists the tables and sizes each. The compaction of another writer
removes one in between, and its `FILE_NOT_FOUND` fails a call whose ref is written. Same code on every adapter. git exits 0.

```ts
async function runAutoCompaction(ctx: Context, gitDir: string): Promise<void> {     // L1181, today
  const { existingNames, sizes } = await probeStackSizes(ctx, gitDir);              // L302, does not change
  const plan = planCompaction(existingNames, sizes);
  …
```

**The target.**

```ts
/** Another writer's compaction may remove a table between the list and its size: the stack is
 *  outdated, and that writer has just compacted it. */
async function probeCurrentStack(ctx: Context, gitDir: string): Promise<StackSizeProbe | undefined> {
  try {
    return await probeStackSizes(ctx, gitDir);
  } catch (err) {
    if (isFileNotFound(err)) return undefined;
    throw err;
  }
}
```

`runAutoCompaction` returns when it is `undefined`. `isFileNotFound(err)` is at L167. Update the sentence on the aborts in the doc of `tryAutoCompact`
(L1193): an outdated stack, a table gone under the probe, or too few lockable tables.

**What binds.** R-1698: the pass stops and the call returns; another fault still rejects. R-1688: no call whose ref is written throws.

**Unit setup.** One commit first (`refs/heads/a`), so the second commit has an older table. Take its name from `tables.list`. Then spy `stat` or
`readSlice` of `ctx.fs` so that it throws for that table **only after** the second commit has landed: a flag set by a spy on `atomicRename`, when its
target is `tablesListPath(gitDir)`, which still calls the original (pattern: L423). Before that moment the write path itself calls
`stat` on every table (`readSizeCheckedTableBytes` in load-reftable-stack.ts); only the probe calls `readSlice`. Call `vi.restoreAllMocks()` before the
assertions read the store, for reading the stack calls `stat` too. `refusalOf(act)` (L130) gives the data of a refusal.
`PROBE_CALLS` is the constant `['stat', 'readSlice']`.

**Playwright row** P8, 10 rounds: 10 `tag.create` at once over **two** repository objects (five each) on one reftable repository.

- The repository is made in the page, per round, in its own directory handle, with `BrowserFileSystem.write`. Checked in both browsers, no fixture from Node
  is needed: `.git/config` is `[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n`, `.git/HEAD` is `ref: refs/heads/main\n`,
  `.git/objects/info/packs` is empty, `.git/refs/heads` is a **file** with `this repository uses the reftable format\n`, `.git/reftable/tables.list` is empty.
- Open it twice with `openRepository({ rootHandle })`. Write one commit with `primitives.writeObject` (shape: test/unit/repository/reftable-extension-accepted.test.ts; the
  empty tree is `4b825dc642cb6eb9a060e54bf8d69288fbee4904`). Give its id as `target` to each `tag.create({ name, target })`: `HEAD` does not resolve in this repository.
- Then open a third one: `(await repo.tag.list()).tags` has full names, `refs/tags/<name>`. A verdict is `<code or ok>:<written or absent>`. Assert that none is outside `ok:written`
  and `REFTABLE_LOCKED:absent`, that each round has at least one `ok:written`, and that no name in `.git/reftable` ends with `.lock`.
- `REFTABLE_LOCKED` is normal: ten commits outlast the 100 ms budget, mostly in Firefox. Do not assert ten successes.

**Why P8 is here and not in part 5.** The recovery runs only where `atomicRename` is undefined (`breakStaleLockIfProvable`, L215), and since part 3
the adapter has the member, which the wrapper of the repository passes on (src/repository/wrap-fs-validator.ts, L248). So the browser does not reach the
recovery any more. What P8 still needs is this probe.

### TDD steps

1. **P8, outer.** It cannot be relied on to be red here: with parts 1 to 3 in place it shows `FILE_NOT_FOUND:written` in about one run of four. Write it and run it
   once with `-g "OPFS reftable"`. Note the result, red or green.
2. **RED.** `describe.each(PROBE_CALLS)`, the table is gone at that call: `applyReftableUpdates` resolves, `refs/heads/b` resolves to its id, and
   `tables.list` still names both tables. Fails: the call rejects with `FILE_NOT_FOUND` and the path of the older table.
   **GREEN.** `probeCurrentStack`, and the return of `runAutoCompaction`.
3. **GUARD.** The same calls throw `PERMISSION_DENIED`: the call rejects with `{ code: 'PERMISSION_DENIED', path }`. It passes before too. It kills the mutant whose catch takes
   everything. Rows 2 kill the one whose catch takes nothing.
4. **The red check of P8**, asked for because step 1 is not a sure RED. Needs the working tree of step 3 with the adapter untouched:
   - `git log --format=%h -n 2 -- src/adapters/browser/browser-file-system.ts`. The second sha is the adapter of part 2, with the copy and without `atomicRename`, so the
     recovery runs again.
   - Write that version over the file with `git show <sha>:src/adapters/browser/browser-file-system.ts > src/adapters/browser/browser-file-system.ts`. Never with checkout, restore or stash.
   - Run P8. Expect red in both browsers, in every run (6 of 6 measured in each): `ok:absent` (a write reported and lost), `FILE_NOT_FOUND:written`, `FILE_NOT_FOUND:absent`.
   - Put the file back with `git show HEAD:src/adapters/browser/browser-file-system.ts > …` and check that `git diff --no-ext-diff --stat` does not name it.
5. Run P8 again, three times: green. Then the two comments.

### Gate

```sh
npx vitest run test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/fetch-pack.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/reftable-transaction.ts src/application/commands/internal/working-tree.ts test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/fetch-pack.test.ts test/browser/opfs-roundtrip.spec.ts && npm run check:spelling
```

### Commit

`fix(refs): stop a reftable compaction pass when a table is gone`

## Part 5 — The reftable transaction never breaks a lock

### Context

Files:

- `src/application/primitives/reftable-transaction.ts` — `breakStaleLockIfProvable` (L210) goes, `commitListBody` (L883) commits by a rename.
- `test/unit/application/primitives/reftable-transaction.test.ts` — one `describe` rewritten, two removed, comments.
- `test/parity/scenarios/reftable-refs.scenario.ts` — the arm that plants a stale lock.
- `src/application/primitives/internal/write-pack-artifacts.ts` — the comment of `renameIntoPlace` (L298).
- `src/repository/wrap-fs-validator.ts` — the comment of `guardedRename` (L68).
- `test/unit/repository/wrap-fs-validator.test.ts` — a title (L795).

**The defect.** Where `atomicRename` is absent, `commitListBody` writes `tables.list`, then removes the lock. A contender that looks between the two finds a lock
whose body equals the list, takes a live commit for a crash, and removes the lock. The holder's late removal then takes the lock of the next writer. Three calls report success and
the stack is unreadable. No adapter of this repository reaches it since part 3; an adapter of a consumer does. git never breaks that lock.

Today, signatures kept:

```ts
async function acquireStackLock(ctx: Context, gitDir: string): Promise<string>       // L231; its line 236 calls the recovery, `continue` on success
async function commitListBody(ctx: Context, gitDir: string, lockPath: string, names: readonly string[]): Promise<void>   // L883
```

**The target.** The function and its call go, and `commitListBody` ends with:

```ts
await ctx.fs.write(lockPath, body);
const rename = ctx.fs.atomicRename ?? ctx.fs.rename;
await rename(lockPath, tablesListPath(gitDir));
```

- The import of `bytesEqual` (L62) goes: no other use. `removeIfPresent` stays: others use it.
- Comments of the same file that go false: the two paragraphs of the module comment, "The degraded path" and "Stale-lock recovery" (L39 to L56), become one sentence: an adapter without
  `atomicRename` commits through its own `rename`, and a stop between the steps of that rename leaves `tables.list.lock`, which refuses the next write with `REFTABLE_LOCKED`, as git
  does, until someone removes it. The section header at L181 loses "with the degraded-path stale-lock rule". The doc of `commitListBody` (L880) loses "the atomic-vs-degraded
  branching". The doc of `releaseLocksReverse` says "rename/write-then-rm": say "rename".
- `write-pack-artifacts.ts`: "falling back to plain `rename` where it is not (OPFS)" becomes "where an adapter does not provide it". The code is the same rule as the new one.
- `wrap-fs-validator.ts`: an adapter that omits one stays without it behind the wrapper, so lock files are committed through `rename` and directory moves keep their
  entry-by-entry path. `renameDirectory` is still absent in the browser; `atomicRename` is not.
- `wrap-fs-validator.test.ts`: L795 loses ", as the browser adapter is", and the title at L797 ends with "so callers fall back to rename". L862 (`renameDirectory`) is still right.
- None of these comments is in the public surface: `reports/api.json` does not change here.

**What binds.** R-1697: the transaction never breaks a lock; the commit goes through `atomicRename`, else `rename`; the lock left by such an adapter refuses the next write. R-705: the member stays optional.

**Mutation scope.** The file is under coverage and Stryker. No unreachable branch stays. `??` is killed by two rows: the one at L235 (with the member, `atomicRename` is called) and the new one
(without it, `rename` is called).

**Tests.** `withoutAtomicRename(ctx)` (L114) stays; its comment says "the shape of a consumer's own adapter" in place of the browser's. `expectReftableLocked(act)` (L139) returns the data.

| Row of today | Becomes |
|---|---|
| L365 `describe` "the degraded path … stranded lock": "the lock is broken and the write proceeds", "the lock body differs" | one `it.each(HELD_LOCK_BODIES)` (empty; the bytes of `tables.list`): `REFTABLE_LOCKED`, `reason` holds the lock path, the lock is still there with the same bytes |
| L2563 "an unreadable lock body refuses REFTABLE_LOCKED" | goes: nothing reads the body |
| L2591 "broken and retried on the same loop iteration" | goes |
| L338 "a stale lock whose body matches … on the atomic path" | stays; its comment, which explains the recovery, goes |
| L235 "takes the atomicRename branch, not the degraded write-then-rm pair" | stays; title and comment say: commits through `atomicRename` where the adapter has it |
| L2624 "a held lock with no stale-lock signal at all" | stays; the title says "a held lock" |

**Scenario.** `plantStaleTablesListLock` (L124 to L131), the arm at L164 to L170, the paragraph of the header at L9 to L16, and the import of `tablesListLockPath` go. `bytesEqual` stays. The golden does not change.

### TDD steps

1. **RED.** `it.each(HELD_LOCK_BODIES)`, no `atomicRename`. The row with the bytes of `tables.list` fails: `expected REFTABLE_LOCKED, got no rejection`. The row with the empty body
   passes already: a guard.
   **GREEN.** `breakStaleLockIfProvable` and its call go. Remove the rows L2563 and L2591 in the same step: L2591 pins the recovery and fails from here.
2. **RED.** No `atomicRename`, a spy on `rename` of the context's `fs`: it is called with the lock path and the path of `tables.list` (`toHaveBeenCalledWith`: the new table is renamed through the same
   member), the ref resolves, and the lock does not exist. Fails: `rename` is never called with the lock path, for today's code writes the list and removes the lock.
   **GREEN.** The end of `commitListBody`.
3. **REFACTOR.** The import, the comments, the titles, the scenario. `command grep -rnE "breakStale|degraded path|plantStale" src test --include='*.ts'` leaves only the title on
   `renameDirectory` in `wrap-fs-validator.test.ts`, L864.
4. Run the scenario on Node and memory (in the gate), then in the browsers: `-g "parity"` and `-g "OPFS"`, all green. P8 is a guard here.

### Gate

```sh
npx vitest run test/unit/application/primitives/reftable-transaction.test.ts test/unit/repository/wrap-fs-validator.test.ts test/unit/application/primitives/internal/write-pack-artifacts.test.ts test/parity/node.test.ts test/parity/memory.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/reftable-transaction.ts src/application/primitives/internal/write-pack-artifacts.ts src/repository/wrap-fs-validator.ts test/unit/application/primitives/reftable-transaction.test.ts test/unit/repository/wrap-fs-validator.test.ts test/parity/scenarios/reftable-refs.scenario.ts && npm run check:spelling
```

### Commit

`fix(refs): never break the lock of a reftable stack`
