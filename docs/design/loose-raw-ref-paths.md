# Design — loose ref files whose name is not UTF-8

> Brief: on Linux a loose ref whose file name holds a byte outside UTF-8 is invisible to tsgit, and `gc` deletes the commits only it reaches (backlog 32.121).
> Status: shipped. Rulings: R-1533 to R-1547, each with the recommendation; R-1548 to R-1552 come from the review, and change what work-tree names do (requirement 4) where a file could be lost.

## Context

```
on disk (Linux)     .git/refs/heads/caf\xe9
Node, readdir       'caf' and U+FFFD    the byte is gone
Node, open          'caf\uDCE9'          opens caf\xef\xbf\xbd, the file of another ref
```

A ref name already carries such a byte as an **escape**, the lone surrogate `U+DC00 + byte`
([raw-ref-name-bytes](raw-ref-name-bytes.md)). Paths do not: `internal/loose-ref-name.ts` builds none from an escaped
name and refuses the write.

| Piece | Today |
|---|---|
| `src/ports/file-system.ts` | string paths, string names |
| `src/adapters/node/node-file-system.ts` | about 30 calls, all through `FsOperations` and `SyncFsOperations` (`fs-operations.ts`) |
| `src/index.node.ts` | the layout probe calls `node:fs/promises` directly in its asynchronous arm |
| `hasLoosePath`, `assertLoosePaths`, `hasStorePath`, `assertStorePaths` | a pure test of the name |

Rulings that bind: R-1523 to R-1532, R-973 and R-985 (work-tree names stay off the disk and on the decoded view), R-721 (one
containment authority), R-820 (a platform fact is a `PathPolicy` flag), R-1513 (no lossy fallback in the port).
Doctrine: D-2, D-3, D-5, D-6, D-11, D-14, D-15.

**Pins.** git 2.56.1. Linux arm64 in a container (Node 22.24, overlay), macOS arm64 (Node 22.22, APFS). `GIT_*` scrubbed, isolated
`HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, throwaways only. **main** is c765312b. **proto** is a scratch copy with this design,
except the write guard of row 5. Bytes are shown as `\xNN`.

## Requirements

1. Where the file system takes the name, every ref command does what git does on a loose raw name, and `gc` keeps what it reaches.
2. Where it does not (macOS, Windows, the browser), every refusal of R-1526, R-1528 and R-1530 stays, all-or-nothing included.
3. The containment check judges the path the system call opens. One path has one string.
4. `add`, `status`, `clean` and `checkout` do on a raw work-tree name what they do on main.
5. A path with no escape costs one regular-expression test.
6. A custom `FileSystem` goes on compiling and behaving as it does.

## Design

### Pin matrix

**Refs, files backend, Linux.** The state compared is every ref, symref, `HEAD`, log and file under `refs` and `logs/refs`.

| Operation on `caf\xe9` | git | main | proto |
|---|---|---|---|
| `branch.list`, with `caf\xe8` beside | listed | absent | as git |
| `branch.list`, with a real `caf\xef\xbf\xbd` beside | three names | **the U+FFFD branch three times** | as git |
| `packRefs`, the same three | packed | **writes the U+FFFD line three times**, the raw files stay | as git |
| `gc`, `gc.pruneExpire=now`, no log | commits kept | **commits deleted** | as git |
| `branch.create`, `tag.create`, nested `d\xe9/n\xe8/x` | done | refused | as git |
| `branch.delete`, empty raw parents pruned | done | `BRANCH_NOT_FOUND` | as git |
| `branch.rename`, both ways, with the log | done | refused | as git |
| `commit` with `HEAD` on it | the branch moves | refused | as git (the commit id differs by the clock) |
| `merge` fast-forward, `reset --hard`, `checkout`, `checkout -` | done | refused or not found | as git |
| update through a symref; a ref file that is a symbolic link to it | done | refused; link listed without its target | as git |
| `caf\xe9/x` beside `caf\xe9`; `d\xe9` beside `d\xe9/x` | exit 128 | refused, other code | `NOT_A_DIRECTORY`, `FILE_EXISTS`, as for a plain name |
| an empty raw directory in the way | cleared | refused | as git |
| `caf\xe9.lock` held; a wrong old value | exit 128 | refused | `REF_LOCKED`, `REF_UPDATE_CONFLICT` |
| `reflog delete` | done | not found | as git |
| `remote.rename` | done | raw refs left behind | as git |
| `fsck` of a bad raw loose ref | `badRefContent` on it | reported on U+FFFD, as a missing value | as git |
| `fetch`, `fetch --prune`, `push` with its tracking ref | done | refused | as git, `FETCH_HEAD` included |
| `clone`, `HEAD` on it | done | refused | the refs, the branch and its config section as git |

`clone` keeps R-1528's layout: raw names go to `packed-refs`, the local branch of `HEAD` is a loose file. It differs from git only as it
does on a plain name.

**Worktrees, Linux.** The first two rows are data loss that the backlog entry does not name.

| Operation | git | main | proto |
|---|---|---|---|
| `gc`, live worktree `w\xe9`, detached commit | kept | **the commit is deleted** | as git |
| `gc`, live worktree `w\xe9/sub` (its id is ASCII) | kept | **`.git/worktrees/sub` is deleted**; the worktree is no repository any more | as git |
| `worktree.list` | both | `FILE_NOT_FOUND`; or listed as prunable | as git |
| `worktree.add`, `move` to `w\xe9` | done | writes `w\xef\xbf\xbd` | as git |
| `worktree.remove` | done | `FILE_NOT_FOUND` | as git, but see "Out of scope" |
| `worktrees/w\xe9/refs/bisect/bad` | written | refused | as git |
| open in `w\xe9`, then detach `HEAD` | acts on the worktree | **acts on the parent repository: the main `HEAD` is detached** | as git |
| open a repository in `w\xe9`, another in `w\xef\xbf\xbd` | the first | **the second** | the first |
| `rmRecursive` over a raw file (`worktree.remove`, forced) | removed | `FILE_NOT_FOUND`, nothing removed | removed |

The first two rows are why the listing cannot change alone. With `readdir` fixed and the `gitdir` file still read as U+FFFD, `gc` finds the
admin directory `w\xe9`, does not find `w\xef\xbf\xbd/.git`, and deletes the admin directory of a live worktree. This was run.

**macOS.** Each ref row of the matrix gives the same answer and the same state on main and proto. Only the three link rows change, below. Node 22 and APFS:

| Call on a raw path | Answer |
|---|---|
| `lstat`, `stat`, `open` to read, `readdir`, `rm`, `rmdir` | `ENOENT` |
| `open` to create, `rename` to it | errno 92, "illegal byte sequence" |
| `mkdir` with `recursive` | `ENOENT` |
| `symlink` with a raw target, `readlink` as bytes | accepted, exact |

**Link targets, Linux and macOS.**

| Operation, link to `to\xe9` | git | main | proto |
|---|---|---|---|
| `add` | blob `74 6f e9` | **blob `74 6f ef bf bd`** | as git |
| `status` of the committed link | clean | modified | clean |
| `checkout` | writes `to\xe9` | **writes `to\xef\xbf\xbd`** | as git |

**Work-tree names, Linux.** proto gives main's answer on each: `status` lists `f` and U+FFFD; a tracked raw file is `deleted` and `f` and U+FFFD
is untracked; `add .` throws `FILE_NOT_FOUND`, or takes a real U+FFFD file once; `checkout` leaves the raw file. git differs on the last three. See row 12.

### One seam

```
ref name       'refs/heads/caf\uDCE9'
port path      '/r/.git/refs/heads/caf\uDCE9'        join, dirname, containment, cache key: on this string
fs-operations  bytes  2f 72 … 63 61 66 e9            the only place that makes bytes
```

`fs-operations.ts` wraps each operation the adapter uses. `node-file-system.ts` keeps its calls.

```ts
/** The path the system call opens. Two spellings of one path would pass two containment checks. */
const systemPath = (path: string): string | Buffer => {
  if (!hasEscapedBytes(path)) return path;
  const bytes = encodeEscaped(path);
  if (decodeEscapingInvalid(bytes) !== path)
    throw unsupportedOperation('filesystem', 'the path is not the spelling of its bytes');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};
```

What comes back is asked again as bytes only when the text holds U+FFFD:

| Operation | Second call |
|---|---|
| `readdir`, and the directory stream (also inside `rmRecursive`) | the same with `encoding: 'buffer'`; its listing replaces the first one whole |
| `realpath`, `realpathSync.native`, `readlink`, `readlinkSync` | the same with `'buffer'`; its answer replaces the first one |

No answer mixes two calls, so a change between them is the race any single call has. A directory that holds a real U+FFFD file pays a
second listing. `fs.realpathSync` without `.native` fails on a raw path (run); the adapter does not use it.

`src/index.node.ts` takes `realFsOps` instead of `node:fs/promises`. Otherwise the ownership check of the layout probe would judge the
U+FFFD directory and the adapter would open the raw one.

### Which adapter holds the byte

```ts
// FileSystem
/** Whether a path can hold a byte that is not UTF-8: an escape then stands for its byte, in and out. */
readonly holdsRawBytes?: boolean;
```

| Adapter | Value | Why |
|---|---|---|
| Node, Linux and other POSIX hosts | `true` | the kernel takes any byte |
| Node, macOS | `false` | APFS refuses it, pinned |
| Node, Windows | `false` | names are UTF-16; not run |
| memory | `true` | a path is a map key; see "A very deep name" |
| browser | absent | OPFS names are `USVString`, which turns an escape into U+FFFD; read, not run |
| a custom adapter | absent | it is given no ref path with an escape, as today |

It is a sixth `PathPolicy` flag, with a `utf8NamesPolicy` for `darwin` and for Deno, whose `node:fs` turns a byte path back into text. Bun gets a `bunPolicy`: its `node:path` spells an escape U+FFFD, so the policy hands it over as half of a pair. `wrapFsValidator` copies it: the wrapper lists its members, so a
forgotten flag would turn every repository opened through the facade back to refusals.

The four functions of `loose-ref-name.ts` take the file system: a name has a path when it holds no escape **or** `fs.holdsRawBytes` is
true. The answer is known before the first write on every host. So on macOS the order stays what R-1526, R-1528 and R-1530 ask for: no ref of the run
written, `FETCH_HEAD` written and no ref stored, a stale raw ref refused last, a clone into `packed-refs`. `isPackedImport` keeps the pure test of the name.

A Linux file system can refuse some bytes too (a strict case-folding or UTF-8-only volume). The errno then reaches the caller as `UNSUPPORTED_OPERATION`
from the write that met it, and a `fetch` may have stored earlier refs. Not run. A macOS volume that takes raw names stays refused.

**The write guard.** On a policy without raw bytes, `resolveWrite` refuses an escaped path with `UNSUPPORTED_OPERATION`. Without it macOS answers `FILE_NOT_FOUND` for
`worktree.add` (the `ENOENT` of `mkdir`). proto lacks the guard and leaves git's state in the three cases run: `add`, `add -b` (the new branch
stays, as git leaves it), `move`.

**A very deep name.** Today a raw name never reaches the walk over its parent directories. Now it does, as a plain name does.

| A packed name of N components, `resolveRef` | plain, main | raw, main | raw, proto |
|---|---|---|---|
| Linux, 500 / 2,000 | 21 / 97 ms | 2 / 4 ms | 26 / 176 ms |
| Linux, 4,000 and more | `PATH_TOO_LONG` | resolved | `PATH_TOO_LONG` |
| macOS, up to 30,000 | `PATH_TOO_LONG` | resolved | resolved, as main |
| memory, 1,000 / 2,000 | 1.2 / 9.4 s | 1 / 1 ms | 1.7 / 12.3 s |

On disk `PATH_MAX` bounds it. The memory adapter has no such limit and costs about N³, on a plain name on main already. The two suites that
resolve 30,000 raw components on that adapter do not end on proto; they move to the adapter without the flag.

### Containment

| Case | Answer | Proof |
|---|---|---|
| `path.posix` `join`, `normalize`, `resolve`, `dirname`, `basename` on escapes | kept | run |
| an escape that spells `/`, `.` or NUL | none exists: escapes are `80` to `FF` | the codec |
| two escapes that spell `é` | refused by `systemPath` | run |
| a surrogate that is no escape (`\uDC2F`) | U+FFFD, never a separator, as today | run |
| write through a raw symbolic link that leaves the root | `PERMISSION_DENIED` | run; main wrote a U+FFFD directory beside it |
| write through a plain link to a raw directory inside | written there | run; main wrote beside it |
| `..` after a raw part | `PATHSPEC_OUTSIDE_REPO` | run |
| the parent cache | keyed by the string, which is unique per path; the value is the exact real path | read |
| a root under a raw directory | its real path holds the escape, so root and child compare equal | run, both `io` modes |
| `normalizeForCompare` | lower case leaves an escape alone; on POSIX it is the identity | read |

### Every caller of `readdir`

| Callers | Takes | Verdict |
|---|---|---|
| `ref-store.ts` (walks, logs, integrity, empty directories), `empty-directories.ts` | the escape | the fix |
| `linked-worktrees.ts`, `list-worktrees.ts`, `prune-worktrees.ts`, `worktree.ts` | the escape as the id | the fix, with the pointers below |
| `walk-working-tree.ts:59` (`add`, `status`, `clean`), `apply-changeset.ts:846`, `occupant-clash.ts:96`, `apply-sparse-checkout.ts:398` | a name that becomes a repository path | read through `readWorkTreeDirectory`, which gives `lossyView`: main's name |
| `working-tree.ts:180`, `apply-sparse-checkout.ts:448`, `rmRecursive` | a file to move or remove | the escape: it acts on the file listed |
| loose objects, packs, commit graphs, reftable files, `gc-pipeline.ts` | names filtered by their ASCII shape | no change |
| `worktree.ts:120`, `submodule.ts:450`, `submodule-absorb.ts:82` | the count | no change |

### The texts that hold a path

A path read from a file must hold the byte too, or it leads to another directory.

| Text | Reader | Writer |
|---|---|---|
| `worktrees/<id>/gitdir` | `linked-worktrees.ts`, `list-worktrees.ts`, `prune-worktrees.ts` | `worktree.ts`, `add` and `move` |
| the `.git` file, `commondir` | the layout probes (`index.node.ts`, `file-system-layout-probe.ts`), `gitlink-head.ts:347` | `worktree.ts`; `submodule.ts:734`, `submodule-absorb.ts:216` |
| `objects/info/alternates` | `alternate-chain.ts`, where the adapter holds raw bytes (R-1547) | none |
| the default `cwd` | `process.cwd()` gives U+FFFD: then `realpath('.')` of the seam | — |

Each is a swap to `readEscapedUtf8` or `encodeEscaped`. They ship before the listing changes (see the pin above).

**Link targets.** `readlink` returns the escape, for the ref store needs it on a symbolic-link ref. Its eight work-tree readers move from
`TextEncoder` to `encodeEscaped`: `add.ts`, `stash.ts`, `blame.ts`, `status-rename-pairing.ts`, `apply-changeset.ts`,
`compare-working-tree-entry.ts` and `workdir-entry.ts` (hash and `readLink`). `write-working-tree-file.ts` decodes the blob with
`decodeEscapingInvalid`.

**Submodule names.** `submodule-context.ts` asks the same question as the ref store. On Linux, `submodule update --init` of `s\xe9` gives git's
state: `.git/modules/s\xe9`, the `.git` file, the config, the checkout. macOS keeps its refusal.

### Child processes

Node's `spawn` takes strings for the program, the arguments, `cwd` and the environment. A raw byte in any of them becomes U+FFFD.

| Case, hook `pre-commit` in the worktree `w\xe9` | git | proto |
|---|---|---|
| no directory `w\xef\xbf\xbd` | runs in `w\xe9` | exit 126, `HOOK_FAILED`, no commit |
| a directory `w\xef\xbf\xbd` exists | runs in `w\xe9` | **runs in `w\xef\xbf\xbd`** |

Main never gets there: it opens the parent repository. The same holds for `node-command-runner.ts` (filters, merge drivers), read and not run. See row 13.
An argument that holds a raw ref name stays as the ledger row "raw ref names, hook arguments" says.

### Cost

10,000 entries, medians of 50 runs, on a loaded machine; the pairs ran alternately.

| Measure | Linux | macOS |
|---|---|---|
| `readdir` with types, as today | 2.52 ms | 4.46 ms |
| the same, then a U+FFFD test per name (this design) | 2.40 ms | 4.52 ms |
| `readdir` as buffers, each name decoded | 4.03 ms | 5.84 ms |
| the U+FFFD test, per name | 9.5 ns | 9.4 ns |
| the escape test, per 80-character path | 12.5 ns | 13.3 ns |
| `lstatSync`, plain; then wrapped | 520–551; 529–535 ns | 927–1,048; 937 ns |

`readWorkTreeDirectory` adds one escape test per name, 11 ns. That is below 1 ms per 100,000 entries on a walk that makes a system call for each: no bench pair (D-7, second
counter-case).

Gzip, single minified bundle: Node entry +634 B, browser entry +44 B, before the text readers and the write guard. The caps have 0.6 to 0.7 kB left, so a raise is likely; it
goes in a `chore(size):` commit after a clean build.

### Changes

| # | Part | Commit | Lines | Needs |
|---|---|---|---|---|
| 1 | Path texts keep their bytes: `gitdir`, `.git`, `commondir`, both ways | `fix(worktree):` | 35 | — |
| 2 | The seam, the listing, the flag and its copies, the write guard, `readWorkTreeDirectory`, the layout probe and default `cwd`, the refusal of both child-process runners | `fix(fs)!:` | 185 | 1 |
| 3 | Refs and submodule directories ask the file system | `fix(refs):` | 45 | 2 |
| 4 | Link targets | `fix(add):` | 25 | 2 |
| 5 | Docs, ledger, `reports/api.json` | `docs(...)` | 70 | all |

About 290 source lines (proto: 225 added, 76 removed, 34 files) and 70 of docs. No split: one mechanism, and part 4 uses the member part 2 changes.

Part 2 is breaking (D-3): `worktree.add` and `move` to a raw path on macOS created another directory and now throw, and a path that is not
the spelling of its bytes throws. The new port member is optional, and the lifted refusals break nobody (D-6).

Docs: `branch.md`, `tag.md`, `checkout.md`, `fetch.md`, `clone.md`, `remote.md`, `reflog.md`, `submodule.md`, `worktree.md`, `errors.md`, `update-ref.md`,
`resolve-ref.md`, `walk-submodules.md`, `internals.md` under `docs/use/`, wherever they state the refusal for every host. Ledger: "raw symbolic link targets" and "raw submodule names" go; 32.28 is
reworded (row 12); "raw ref names, commands that write no ref" stays for macOS.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | How a path holds a byte across the port | **a** an escape in the string, turned into bytes by the adapter · **b** `string \| Uint8Array` on each member · **c** a second set of byte members | a | One string stands for one name already, so join, compare, cache and lock keys work unchanged; the bytes are made in one file. b changes every signature and breaks each custom adapter, and each `${dir}/${name}` in the callers. c doubles the port. Trade-off: raw-byte-in-port-path -> escape-in-string. Basis: R-1501, PATTERN(src/adapters/node/fs-operations.ts), owner principle (dist size). |
| 2 | How a caller learns that the adapter holds the byte | **a** an optional flag, absent means no · **b** a required member · **c** no flag: write and read the errno | a | a breaks no implementer and keeps today's refusal where it is absent, so there is no lossy fallback, which is what R-1513 forbids. b breaks every implementer for a rare name. c loses all-or-nothing on macOS, since `fetch` stores refs one by one, and a custom adapter over Node would write the U+FFFD file. Trade-off: raw-path-capability -> optional-flag. Basis: R-1530, D-6, PATTERN(`atomicRename`). |
| 3 | What `readdir` returns for a raw name | **a** the escape, and work-tree callers ask for the decoded view · **b** `name` as today and the exact one in `rawName` · **c** a separate listing member | a | Under b and c a caller that forgets gets the defect of today without a sign. Under a the default is exact, and the four exceptions are named. When 32.28 ships it deletes one function. Trade-off: raw-byte-in-listing -> escape-out. Basis: D-15 (never U+FFFD with a byte field beside it), R-973. |
| 4 | How the adapter gets the bytes of a listing | **a** ask again when a name holds U+FFFD · **b** always ask for buffers | a | b costs 60% on Linux and 31% on macOS for each listing; a costs nothing measurable. Trade-off: listing-bytes -> on-replacement-character. Basis: owner principle (hot path), the table "Cost". |
| 5 | A write to an escaped path on a host without raw bytes | **a** refuse in `resolveWrite`, `UNSUPPORTED_OPERATION` · **b** let the system answer · **c** the U+FFFD path, as main | a | c writes another file. b gives `FILE_NOT_FOUND` from `mkdir` and the errno from `open` for one cause. A read needs no guard: absent is right. Trade-off: name-without-a-path-code -> unsupported-operation. Basis: PRECEDENT(R-1532), D-3. |
| 6 | A path that is not the spelling of its bytes | **a** refuse in the adapter · **b** respell · **c** accept | a | c gives one file two cache keys and two containment checks. b hides which file is opened. Ref names are refused before; this covers paths a caller gives. Trade-off: ref-name-not-its-spelling -> refuse. Basis: PRECEDENT(R-1525), D-12. |
| 7 | The memory adapter | **a** holds the byte · **b** refuses, as macOS | a | Its paths are map keys: it has no reason to refuse, and it is the Linux arm in the unit tests of any host. The suites of the refusal take the same adapter without the flag. It takes on the cost a plain deep name has there. Trade-off: memory-raw-path -> holds. Basis: R-1523, YAGNI (no option). |
| 8 | The texts that hold a path, and opening inside a raw directory | **a** in this change · **b** the listing alone | a | b makes `gc` delete the admin directory of a live worktree, run above. Main already loses that worktree's commits, and acts on the parent repository when opened inside it. Trade-off: path-text-beside-the-listing -> fold. Basis: D-2, D-5, D-11. |
| 9 | What `worktree.list` shows for a raw id or path | **a** the escape · **b** U+FFFD | a | a can be passed back to `remove` and `move`, and is text read from a stored file. b names another directory, and `remove` of it acts there. R-1523 kept only index paths and names built from commit text on the decoded view. Settled: a. Trade-off: raw-byte-in-listed-worktree -> escape-out. Basis: R-1541, D-16. |
| 10 | "Raw symbolic link targets" of the ledger | **a** fold · **b** its own change · **c** stay | a | The ref store needs `readlink` with the byte, so its other callers receive the escape anyway. The rest is an encoder swap at eight reads and one write. `add` destroys the byte on macOS too. No second port member, codec or walk, so D-14 does not apply. Trade-off: met-again-ledger-row-in-edited-member -> fold. Basis: D-5, D-11, PRECEDENT(R-1522). |
| 11 | "Raw submodule names" of the ledger | **a** fold · **b** stay | a | One predicate and two writers. Its reason to refuse is the one this change removes. git on Linux works, now measured. Trade-off: raw-submodule-name -> fold. Basis: D-11, D-2. |
| 12 | Work-tree entry names (32.28) | **a** stay · **b** fold | a | A second mechanism: some fifteen guards on index paths, the refusal order of `checkout` on macOS, the public view of R-985, and pins for `add`, `status`, `clean`, `checkout`, `stash` and `merge`. The refs are right without it, and no answer changes. The ledger row is corrected: the port exists, and `add .` throws `FILE_NOT_FOUND` on Linux, which "treats them as absent" does not say. Trade-off: loose-raw-ref-names-split -> stays-in-ledger. Basis: R-973, R-985, D-14, owner principle (no scope inflation). |
| 13 | A child process of a repository under a raw directory | **a** state it in the ledger · **b** the two runners refuse to start when `cwd`, the git directory or the hook's own path holds an escape, about 12 lines · **c** a shell that restores the bytes | b | With a U+FFFD directory beside it, a hook or a filter runs in a directory git never runs it in, and this change is what makes that state reachable. b answers as the case without that directory does today: exit 126. c is a new mechanism. Settled: b, in part 2. Trade-off: child-process-in-raw-directory -> refuse-to-start. Basis: R-1545. The command runner answers 127, its code for a command that never started. |
| 14 | One change or several | **a** one · **b** links and submodules apart | a | 290 lines against a row of size L. Trade-off: loose-raw-ref-paths-split -> one-change. Basis: D-14 not met, D-5. |

## Test strategy

**Interop, red first.** `raw-ref-name-interop.test.ts` grows; its "not seen yet" group flips. New groups run on Linux only, each comparing git's state with tsgit's:

| Group | Rows |
|---|---|
| refs | every row of the first table, with and without a real U+FFFD ref beside |
| transfer | `fetch` v0 and v2, `--prune`, `push` and its tracking ref, `clone` with `HEAD` on a raw branch |
| `gc` | reached by a raw branch; by a raw log; by the `HEAD` of a raw worktree; a live worktree below a raw directory |
| worktrees | every row of the second table, and `lock`, `unlock` |
| submodules | `update --init`, `absorbgitdirs`, `deinit` of a raw name |
| guard rows for 32.28 | `status`, `add .`, `checkout` on a raw file: main's answers, so a later change has to flip them |

Links run on Linux and macOS: `add`, `status`, `checkout`, `stash`, `blame`, `merge`, `diff`. macOS keeps the refusal groups, plus `worktree.add` and `move`.

**Unit.**

| Suite | Rows |
|---|---|
| `fs-operations.test.ts`, new | each wrapper: a plain path reaches the call as the same string; an escaped one as its bytes; both arguments of `rename` and `symlink`; the misspelling refused; a second call only on U+FFFD, and its answer used whole |
| `node-file-system*.test.ts` | listing in both orders; `rmRecursive`; the write guard on `utf8NamesPolicy`; containment rows |
| `path-policy.test.ts` | the flag of each platform |
| `wrap-fs-validator.test.ts` | the flag copied when present, absent when absent |
| `loose-ref-name.test.ts`, `ref-store`, `fetch`, `clone`, `reflog-store`, `submodule-raw-name` | both arms: the memory adapter with the flag, and without it |
| `walk-working-tree`, `apply-changeset`, `occupant-clash`, sparse | an adapter that lists an escape gives the decoded name |

What the pure test refused stays tested (lesson 095): each refusal suite runs without the flag.

**Existing suites on proto.**

| Run | Result |
|---|---|
| unit, macOS: adapters, repository, domain, primitives, commands | 35,735 rows, 47 fail |
| of those, a refusal that the memory adapter no longer gives | 40: `branch` 3, `clone` 1, `fetch` 4, `remote` 5, `submodule-raw-name` 7, `ref-store` 7, `ref-store-long-path` 1, `reflog-store` 3, `reftable-ref-store` 4, `reftable-transaction` 3, `walk-submodules` 2 |
| of those, a double that lacks a member | 6: `node-file-system-injected` 3, `node-file-system` 2, `file-system-layout-probe` 1 |
| of those, `darwin` expected to be `posixPolicy` | 1: `path-policy` |
| do not end | `ref-store-long-raw-name.test.ts`, `ref-store-long-name.properties.test.ts` |
| integration, Linux, before the text readers were added | 3 fail that pass on main: the two "not seen yet" rows and the reftable refusal for a raw worktree id. The other failures are the same on main in that container (root user, no `dist`) |
| integration, macOS | not run; the matrix was |

**Properties** (lens 1): for any bytes without `/` and NUL, a path given to a recording operation comes back as those bytes, and a listing of those bytes gives a name
whose path opens them. Real files on Linux only.

**Mutation**, one narrowed bucket at concurrency 1: `fs-operations.ts`, `loose-ref-name.ts`, `read-work-tree-directory.ts`, and the changed lines of `node-file-system.ts`,
`path-policy.ts`, `index.node.ts`, `prune-worktrees.ts`, `worktree.ts`.

**Not run:** the repository's own gates and size check, Windows, a browser, `submodule absorbgitdirs` on proto, links through `stash`, `blame` and rename pairing, reftable on Linux with a raw worktree id beyond the existing suite, Node 24 and 26, a file system that reports no entry type.

## Out of scope

- **Work-tree names** (32.28): row 12.
- **The bytes of a hook's arguments and environment**: `spawn` takes strings. Row 13 covers where it runs.
- **The message bytes of a clean `cherry-pick`** (32.115): the next item.
- **The layout of a clone** (R-1528) and **`rebase --rebase-merges` labels** (R-1512): unchanged.
- **The empty `.git/worktrees` left by `worktree.remove`**: git removes it, on a plain name too.
- **`homedir`, `XDG_CONFIG_HOME` and `core.hooksPath`-like values that hold a raw byte**: read from strings of the process or used by a child process. Not run.
