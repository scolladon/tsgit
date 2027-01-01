# Design — an exclusive create in the browser

> Brief: with the browser adapter two callers can take the same lock at once, so a staged file is lost (backlog 32.130).
> Status: self-reviewed ×3

## Context

```
today   A: look ─ free ─────> create ──> write      both return, both think they hold index.lock
        B:   look ─ free ─────> create ──> write    the file of the call that reports success is not staged

after   A: [ look ─ free ─> create ─> write ]
        B:            waits                  [ look ─ taken ]  FILE_EXISTS -> RESOURCE_LOCKED
```

| Piece | Today |
|---|---|
| `BrowserFileSystem/writeExclusive` (`src/adapters/browser/browser-file-system.ts:94`) | `walkToParent` → `assertDoesNotExist` → `getFileHandle(leaf, { create: true })` → `createWritable`, `write`, `close` |
| `assertDoesNotExist` (same file, L430) | not found: free; a file or a directory: `FILE_EXISTS`; anything else is thrown again |
| `writeExclusive` in `src/ports/file-system.ts:118` | "Fails with FILE_EXISTS if anything already occupies `path`" |
| Node, memory | `O_EXCL`; synchronous. Both hold |
| Callers | every lock, and the writers of loose objects, packs and temporary files |

Rulings that bind: R-226, R-814 (Playwright pin), R-816, R-888 and R-1517 (no `createSyncAccessHandle`), R-1641 (config queue). Doctrine: D-3, D-5, D-11, D-12, D-14.

**R-1650 is superseded by this change.** It kept the look-then-create and left the exclusive create to a change of its own. This is that change, so replacing it re-opens nothing.

**Pins.** Chromium 151, Firefox 153, WebKit 26.5: the builds of Playwright 1.62.1, on macOS arm64. Node 22.22.3, git 2.56.1. **today** is e3902c59. **proto** replaces the method in the page, on the built library. Playwright's default WebKit context refuses `getDirectory()`; a persistent context has it, and every WebKit number comes from one.

## Requirements

1. Of any number of `writeExclusive` calls on one free path, one creates the file and the others get `FILE_EXISTS`: in one object, two objects, two pages, a page and a worker.
2. A caller refused with `FILE_EXISTS` by a call in flight finds the whole file, not an empty one.
3. Two different files do not wait for each other.
4. Where the guarantee cannot be given, the call refuses. It never falls back in silence.
5. No caller changes, and no adapter option or export is added.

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
| `tables.list.lock`, 10 `tag.create` | 20 of 20, two of them leave a stack that reads `INVALID_REFTABLE` | 19 of 20 | 7 of 10 | 0 of 20 each; see "What stays" |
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
| `reftable-transaction.ts` | retries for 100 ms, then `REFTABLE_LOCKED`; can break a live lock | see "What stays" |
| `shallow-file.ts`, `cruft-pack-lifecycle.ts` | passes `FILE_EXISTS` on | as on Node |
| `write-object.ts` | the object is there: returns its id | right: the object is whole |
| `write-pack-artifacts.ts` | compares the bytes, keeps the same ones | right: the file is whole |
| `fetch-pack.ts`, `stage-temp-file.ts`, the temporary tables | draw another name | right |
| `git-dir-undo.ts` (`clone`) | the directory is taken | right |

No option, export, type or error code is added. Calls that both returned now refuse one of the two, so the commit is breaking: `fix(browser)!:`.

### A tab that closes

A page took the Web Lock, created `index.lock`, began to write and was closed.

| | Chromium | Firefox | git, killed |
|---|---|---|---|
| the Web Lock | given to the next page 3 ms after the close | 15 ms after | none |
| `index.lock` | stays, 0 bytes | stays, 0 bytes | stays |
| the next `add` | `RESOURCE_LOCKED` until the file is removed, or `breakStaleLockMs` | same | G1, G3 |

Nothing of the Web Lock outlives the page, and the file left behind refuses as git's does. A page that is suspended during its write makes the callers of that leaf name wait until it resumes or closes.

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

### What stays

**`rename` is a copy, then a removal.** It lost nothing on the shapes above: 0 of 180 rounds per shape.

**The reftable recovery breaks a live lock.** Found by the reftable row:

```
holder      write tables.list ─────────────> remove tables.list.lock   FILE_NOT_FOUND
contender          lock body == tables.list: "stale" -> removes it
```

`breakStaleLockIfProvable` (`src/application/primitives/reftable-transaction.ts:210`) runs where `atomicRename` is absent, so in the browser only. It takes the moment between the two steps of `rename` for a crash. The holder's call then throws, and its ref **is** written. 10 `tag.create` at once over two objects, exclusive create in place:

| Rounds of 60 | Chromium | Firefox | WebKit |
|---|---|---|---|
| a call throws `FILE_NOT_FOUND` or `NotFoundError` | 0 | 42 | 34 |
| a reported write is lost | 0 | 0 | 0 |
| the same with the recovery switched off: a call throws | 0 | 0 | 0 |

It is on main, where it hides behind lost writes. It loses nothing here, and its cure is an atomic rename in this adapter: a new `atomicRename` over `move()`, with its own pins per engine. That is a second mechanism, so it ships on its own (D-14). Ledger row until then.

### Docs, size

| File | Change |
|---|---|
| `docs/understand/security.md`, "Browser limit" | rewritten: the create is exclusive in an origin, through Web Locks; a closed tab leaves the lock file |
| `docs/get-started/browser.md` | Web Locks beside OPFS in the prerequisites; Safari 26, not 17.4, for `createWritable` came with 26; two tabs on one repository: the second write is refused |
| `docs/use/errors.md` | `UNSUPPORTED_OPERATION`, `operation: 'writeExclusive'` |
| `docs/known-divergences.md` | one row opened: the reftable recovery in the browser. None closed |
| `src/ports/file-system.ts`, doc of `writeExclusive` | one obligation added: calls at once on one path, from any context that shares the store, leave one winner, and a refused call finds the file as the winner wrote it, **in the browser adapter**; Node creates, then writes |
| `docs/RULINGS.md` | the new ruling names R-1650 as superseded |
| `reports/api.json` | regenerated |

The added code, appended to the built browser bundle, costs about 155 bytes gzipped. The browser cap has little room: a raise is expected, in its own `chore(size)` commit.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What makes the create exclusive | (a) Web Locks · (b) a queue in the realm · (c) `createWritable({ mode: 'exclusive' })` or `move()` | (a) | The only one with one winner in every engine and across tabs; two pages both win 58 of 60 under (b), and 60 of 60 under (c) in Firefox. Supersedes R-1650. Level: story. Trade-off: opfs-exclusive-create -> web-locks. Basis: REFERENCE(G2), D-12, owner principle, data loss first; the table "What makes the create exclusive". |
| 2 | Span of the lock | (a) the whole write · (b) the look and the create | (a) | Under (b) a second `writeObject` of one 4 MB blob reads it back broken 60 times of 60 in Chromium and Firefox, worse than today. Level: story. Trade-off: exclusive-create-span -> whole-write. Basis: owner principle, a wrong result on the default path; the table "The span". |
| 3 | Name of the lock | (a) the leaf name · (b) one per origin · (c) the path from the OPFS root | (a) | Right for every handle with nothing to resolve. (b) makes parallel writes up to 1.8 times slower; (c) adds a lookup to be as right. Level: mechanics. Trade-off: create-lock-name -> leaf. Basis: memory, measured speed on a hot path; KISS. |
| 4 | Two spellings of one file | (a) fold the leaf · (b) the exact leaf | (a) | Under (b) WebKit lets `Foo.lock` and `foo.lock` both win, 60 of 60. The fold joins the 5,512 pairs APFS joins. Level: mechanics. Trade-off: create-lock-spelling -> fold. Basis: D-12. |
| 5 | No Web Locks | (a) refuse, `UNSUPPORTED_OPERATION` · (b) a queue in the realm · (c) look, then create, documented | (a) | No browser that can write with the adapter lacks them, so (b) is code only a stand-in reaches, and (b) and (c) lose a file in silence across tabs. Level: contract. Trade-off: missing-web-locks -> refuse. Basis: owner principles, a clear refusal beats a silent wrong result, YAGNI; PATTERN(src/adapters/browser/browser-file-system.ts) for the code. |
| 6 | Error of the second caller | (a) `FILE_EXISTS`, each caller maps it as today · (b) a code of its own | (a) | The port's contract, and what every caller reads. Level: contract. Trade-off: lost-create-error -> file-exists. Basis: R-814, `src/ports/file-system.ts:118`, REFERENCE(G1). |
| 7 | Breaking mark | (a) `!` · (b) plain fix | (a) | Two calls that both returned now refuse one. Level: contract. Trade-off: returning-call-now-throws -> breaking. Basis: R-1562, R-1570, R-1610, D-3. |
| 8 | The reftable recovery that breaks a live lock | (a) its own change, ledger row · (b) fold an `atomicRename` over `move()` | (a) | On main already, and no write is lost. (b) is a port member with its own pins per engine; the exclusive create works without it. Level: story. Trade-off: shape-with-its-own-port-member -> own-change. Basis: D-14, R-1507, the counter-case D-11 names. |
| 9 | Gate on the cost | (a) a row that proves two leaves do not wait, no bench · (b) a browser bench pair | (a) | The defect to guard against is every write waiting for every other, and the row sees it without a clock. The bench harness runs in Node and has no OPFS, so (b) is a second harness. Level: mechanics. Trade-off: browser-lock-cost-gate -> no-wait-row. Basis: D-14; the PR states the table "Cost". |
| 10 | Cross-adapter parity row | (a) none · (b) a scenario with two `add` at once | (a) | A golden needs one outcome, and two `add` may also run one after the other. Level: mechanics. Trade-off: race-in-parity -> none. Basis: PATTERN(tooling/audit-parity-fixtures.ts), which gates on one outcome; KISS. |
| 11 | Home of the lock | (a) `src/adapters/browser/create-lock.ts` · (b) inside `browser-file-system.ts` | (a) | The other file holds 509 lines and another subject. Level: mechanics. Trade-off: create-lock-home -> small-module. Basis: R-1573, R-1653. |

## Test strategy

Neither coverage nor mutation testing includes `src/adapters/browser/`. Each row below was chosen by the change that turns it red.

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

**Property** — none. The fold is a chain of three platform functions, neither a parser, a matcher nor half of a round trip: no lens fits. The example rows turn red one step each.

**Playwright** (R-814) — `test/browser/opfs-roundtrip.spec.ts`, Chromium and Firefox, 10 rounds in each row:

| Row | Asserts |
|---|---|
| one object; a root handle and a sub-directory handle | one returns, one `FILE_EXISTS`; the refused one reads the whole 64 KB |
| two pages; a page and a worker | the same, every round |
| two `add` at once on one repository object | each `add` that returned has its file staged; each other is `RESOURCE_LOCKED` |

The first two rows have one right outcome whatever the timing, so they cannot flake. The third asserts an invariant, not an outcome. Each is first seen red against the look-then-create.

WebKit stays skipped, as in the whole file: the default context of the harness refuses OPFS. The unit rows hold the fold.

**Interop** — none new. The held `index.lock` is pinned against git on Node in `test/integration/empty-pathspec-interop.test.ts` and others, and the mapping is shared.

### Parts

**1. The exclusive create.** One commit, `fix(browser)!:`.

- New `src/adapters/browser/create-lock.ts`: `underCreateLock<T>(leaf: string, create: () => Promise<T>): Promise<T>`.
- `src/adapters/browser/browser-file-system.ts`: `BrowserFileSystem/writeExclusive(path: string, data: Uint8Array): Promise<void>`, signature kept. Its tail moves to a private `createFile(dir, leaf, path, data): Promise<void>`. `BrowserFileSystem/assertDoesNotExist(dir, leaf, path)` does not change.
- `unsupportedOperation(operation, reason)` from `src/domain/error.ts:158`; the adapter imports it through `src/domain/index.js`.
- `src/ports/file-system.ts`: the doc block above `writeExclusive`.
- Tests: the seven unit rows. Extend `test/unit/adapters/browser/browser-file-system.test.ts`; `rejectionNamed(name)` (L211) is there, and `directory(children)` (L220) has fixed entries, so the directory that grows is a new double. The pattern of the stub is in `browser-concurrency.test.ts:13`.

**2. The Playwright rows.** One commit, `test(browser):`.

- `test/browser/opfs-roundtrip.spec.ts`: a new `describe('OPFS exclusive create')`. Model: L70 to L113, which imports `BrowserFileSystem` from `/dist/esm/adapters/browser/index.js` in the page. `OpfsFs` (L52) has every method needed.
- `test/browser/fixtures.ts`: `readyPage`, `waitForTsgitReady(page)`, `resetOpfs(page)`. The second page is `context.newPage()` of the same test. The worker is a module worker from a `Blob` that imports the same file by its absolute URL.
- Run with `npm run test:e2e -- --project=chromium --project=firefox`; a bare `playwright test` uses a stale bundle.
- Red check: put the look-then-create back, rebuild, see the three rows red, restore.

**3. Docs.** One commit, `docs:`. The table "Docs, size", with the backlog tick of 32.130.

**4. Size.** One commit, `chore(size):`, only if `npm run check:size` is red after a clean build. `.size-limit.json`, "Browser bundle (no-build)", 415.3 kB today.

## Out of scope

- **An atomic `rename` in this adapter**, and with it the reftable recovery — candidate 8. Ledger row.
- **A directory the user picked** — the docs offer OPFS handles only. There, another program writes past any Web Lock.
- **A timeout or an abort on the wait** — the port gives `writeExclusive` no signal, and the wait is one write long.
- **WebKit in the Playwright harness** — a persistent context has OPFS on macOS. CI runs Linux, where it was not tried.
- **`breakStaleLockMs`** — opt-in, and the same on every adapter.
