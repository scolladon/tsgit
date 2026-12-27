# Plan — loose ref files whose name is not UTF-8

> Source: design doc `docs/design/loose-raw-ref-paths.md` · Rulings R-1533 to R-1547 · Doctrine D-15, D-16
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.

## Sizing rules

- Every part costs a full agent lifecycle: it must earn it. Tests fold into the part whose code they
  exercise. Test-infra-only and docs-only parts (no `src/` delta) stand alone.
- A part should land in ~100 tool calls. More than ~5 RED→GREEN cycles, or more than 6 files in its
  `### Context` block, is two parts. A path in backticks in `### Context` is a file the part CREATES or EDITS;
  a read-only reference is in plain text.

## Shared knowledge — read before any part

**Vocabulary.** An *escape* is the lone surrogate `U+DC00 + byte` (byte `80` to `FF`) that stands for a byte that is
not UTF-8. The codec is src/domain/objects/encoding.ts:

| Function | Gives |
|---|---|
| `encodeEscaped(text)` | the bytes, each escape as its byte |
| `decodeEscapingInvalid(bytes)` | the text, each invalid byte as an escape; keeps a BOM |
| `hasEscapedBytes(text)` | whether it holds an escape |
| `lossyView(text)` | each escape as U+FFFD |
| `wellFormed(text)` | each lone surrogate as U+FFFD |
| `REPLACEMENT_CHARACTER` | U+FFFD |

`readEscapedUtf8(fs, path)` and `readEscapedUtf8IfPresent(fs, path)` are in
src/application/primitives/internal/fs-probes.ts. They call `fs.readUtf8` first and read the bytes only when the text
holds U+FFFD, so a spy on `readUtf8` and a double without `read` keep working.

**The memory adapter already holds escapes**: its paths are map keys, `readdir` returns the key as it is, `readlink`
the target as it is. It is the Linux arm of the unit tests on every host.

**Why the order is what it is.** No commit of the branch may lose data that main keeps.

```
 1 write guard        macOS stops writing the U+FFFD path
 2 gitdir readers  ┐
 3 .git readers    ├ before the listing, else gc deletes the admin directory of a live worktree
 4 decoded listing ┘ before the listing, else add/status/checkout see an escape
 5 child processes    before the seam: the seam makes the hazard reachable
 6 exact listing      before the seam, else gc no longer sees a raw-id worktree
 7 seam + worktree writers, in one commit (see below)
 8 public flag        no consumer
 9 10 refusal suites  move to an adapter without the flag, still green
11 files refs  12 reftable ids  13 submodules  14 15 links  16 alternates  17 18 19 docs
```

- **The writers of `worktree.ts` go with the seam, not before it.** Before the seam `worktree.add` to an escaped path makes
  the directory `w` + U+FFFD. A writer that recorded `w\xE9` in `gitdir` would make `gc` delete the admin
  directory of that live worktree. The seam without the writers is the mirror defect.
- **An escaped listed name before part 11.** `walkRefDir` lists it; `resolveListed` finds no loose path and answers the
  packed value or `missing`; `looseDuplicates` skips it. So `branch.list`, `packRefs` and `gc` do on it what
  main does, less main's U+FFFD line written once per raw file.
- Both intermediate states were built from a scratch copy of the whole change and run on Linux: after part 6, and after part 7
  (with links). Each gives main's answer or git's on every row of the design's matrices, and
  `raw-ref-name-interop` + `worktree-interop` pass (0 failed of 138). **No interop row may flip before
  the part that names it.**

Files met in two parts: `fs-operations.ts` and `node-file-system.ts` (1, 6, 7, 8) because the order above is a safety property;
`loose-ref-name.ts` (11, 12) because files refs and reftable ids are each a full matrix of rows.

**Rules for every part.** GWT split over `describe('Given …')` > `describe('When …')` > `it('Then …')`; AAA comments; the
subject is `sut`. A refusal is caught with try/catch (`expect.unreachable()` after the call) and its `.data`
compared whole: code, operation, reason. One test per condition of a guard. No ruling, phase or backlog
id in source, test titles or comments. No suppression directive. git runs with `GIT_*` scrubbed and signing off through
test/integration/interop-helpers (the suites already do). A new integration file needs the
`@proves surface / bucket / unique / interopSurface` header; copy the shape from a neighbour. Comments say why, and
"as git does" in a comment is no pin: an interop row is.

**New exported symbols are internal, all but one.** The port member `holdsRawBytes` (part 8) is public. Nothing else is
exported from a package entry; no barrel changes.

**Gate caches.** `check:types` and `check:spelling` may be cached by wireit; to bypass:
`npx tsc --noEmit -p tsconfig.json` and `npx cspell --no-progress <files>`.

**Linux rows.** They cannot run on macOS (APFS refuses the name). The runner is a script outside the repository; the
caller of the part gives its absolute path, written `<linux-test>` here:

```bash
bash <linux-test> [--user node|root] [--src <checkout>] [--title <pattern>] <test file>...
```

It mounts the checkout read-only in the local image `tsgit-linux-git:2.56.1` (Node 22, git 2.56.1), copies the sources inside,
keeps Linux `node_modules` in a named volume, runs vitest as a non-root user, prints each `FAILED ROW:` and
`FAILED COUNT: N of M`, and exits with vitest's code. Uncommitted edits are seen. Proof on the base:
`test/integration/raw-ref-name-interop.test.ts` gives 0 of 126 (105 passed, 21 skipped). A Linux RED is watched there,
and a part with Linux rows is not done until its call prints `FAILED COUNT: 0`.

**Host gates in the interop files.** Linux: `describe.skipIf(process.platform !== 'linux')`. macOS:
`skipIf(process.platform !== 'darwin')`. Both: `POSIX = process.platform !== 'win32'`. Windows and browser behaviour does
not change: no row, and the existing suites of those adapters stay as they are.

**Out.** The message bytes of a clean cherry-pick, and work-tree entry names (they stay U+FFFD; guard rows pin main's answers).

## Part 1 — A host whose paths cannot hold the byte refuses to write

### Context

- `src/adapters/node/path-policy.ts`: `PathPolicy` (line 64) has five capability flags, the last `honoursRmdirKinds`; so
  has `PathPolicyCapabilities` (194). Add `readonly holdsRawBytes: boolean` to both, fix the "Five independent
  capability flags" header, set `true` in `posixPolicy` (245) and `false` in `windowsPolicy` (252). Add
  `export const applePolicy: PathPolicy = { ...posixPolicy, holdsRawBytes: false }` (internal).
  `selectNativePolicy(platform)` (267) is a two-way ternary: `darwin` must give `applePolicy`. Use early returns, not a nested
  ternary.
- `src/repository/portable-posix-policy.ts` line 29: object literal of the same type, add `holdsRawBytes: false`.
- `src/adapters/node/node-file-system.ts`: `private async resolveWrite(path: string): Promise<string>` (2015) is the one
  function every write surface goes through (lines 1221, 1237, 1279, 1480, 1489, 1513, 1555, 1556, 1722, 1733, 1741, 1750, 1779).
  First statement, before any system call:
  `unsupportedOperation('filesystem', 'the path holds a byte that is not UTF-8')` when
  `!this.pathPolicy.holdsRawBytes && hasEscapedBytes(path)`. The refusal does not echo the path. A read is not guarded: absent
  is the right answer. The target of `symlink` (1716) is opaque text and stays unguarded; only the link path passes `resolveWrite`.
- `test/unit/adapters/node/path-policy.test.ts` line 24: the row `"darwin" returns posixPolicy` flips to
  `applePolicy`.
- `test/unit/adapters/node/node-file-system-injected.test.ts`: existing doubles of `FsOperations`; the constructor takes
  `(rootDir, { pathPolicy, fsOps, … })`, see its neighbours. Rows for the guard go here, with recording ops.
- New file test/integration/raw-worktree-path-interop.test.ts. Model: test/integration/worktree-interop.test.ts and the
  twin-repository helpers of test/integration/raw-ref-name-interop.test.ts (`initRepo`, `raw`, `shell`; they are not exported,
  copy what is needed). Part 7 adds the Linux rows to it.

### TDD steps

1. RED unit: `selectNativePolicy('darwin')` is `applePolicy` with `holdsRawBytes: false`; `linux` and `freebsd` `true`; `win32`
   `false`. Fails: the member and `applePolicy` do not exist (compile error, `undefined`).
   GREEN: the flag and the policy.
2. RED unit, one row per write surface (`write`, `writeUtf8`, `writeStream`, `writeExclusive`, `append`, `mkdir`, `rename` from, `rename`
   to, `symlink` path, `chmod`, `rm`, `rmdir`, `rmRecursive`): on `applePolicy` an escaped path is refused with the exact data and
   **no operation is recorded**. Fails: the recording ops receive the escaped path.
   GREEN: the guard.
3. GUARD unit: the same surfaces take a plain path and a real U+FFFD path on `applePolicy`, and `symlink` takes an escaped target.
   They pass because the guard looks only at escapes of the path.
4. GUARD unit: on `posixPolicy` an escaped path reaches the ops. Passes: no guard on main.
5. RED interop, macOS only: `worktree.add({ path: 'w\uDCE9', detach: true })`, the same with a new branch, and `worktree.move` to
   it. tsgit throws the refusal; the refs, the `worktrees` directory and the work tree equal what git leaves after its own failure
   (with a new branch, git keeps the branch). Fails: main creates `w` + U+FFFD and succeeds.
   GREEN: the guard already; if a state differs, stop and report rather than reorder `worktree.add`.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/adapters/node test/unit/repository/portable-posix-policy.test.ts test/integration/raw-worktree-path-interop.test.ts test/integration/worktree-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/adapters/node/path-policy.ts src/adapters/node/node-file-system.ts src/repository/portable-posix-policy.ts test/unit/adapters/node/path-policy.test.ts test/unit/adapters/node/node-file-system-injected.test.ts test/integration/raw-worktree-path-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(fs)!: refuse to write a path whose bytes the host cannot hold`

(The message holds `!`: commit it with `git commit -F <file outside the working tree>`.)

## Part 2 — The gitdir file of a worktree is read with its bytes

### Context

Each reader takes the text of `<common>/worktrees/<id>/gitdir`. Swap `ctx.fs.readUtf8(x)` for
`readEscapedUtf8(ctx.fs, x)`; nothing else changes (trims, empty-file rule, `isUnopenableFile`).

- `src/application/primitives/internal/linked-worktrees.ts` line 49, `readAdmin`.
- `src/application/primitives/list-worktrees.ts` line 158, the pointer given to `resolveWorktreePath(adminDir, …)`.
- `src/application/commands/internal/prune-worktrees.ts` line 61, `readGitdirPointer`. Its `undefined` means "prune".
- `test/unit/application/primitives/internal/linked-worktrees.test.ts`: `repoWithWorktrees(ids)`, `failReadOf` (spies `readUtf8`),
  `admin(ctx, id, gitdirPointer)`.
- `test/unit/application/primitives/list-worktrees.test.ts`: seeds with `writeUtf8` at lines 38 and 95.
- `test/unit/application/commands/internal/prune-worktrees.test.ts`: `seed()` at line 16.

Seed raw bytes with `ctx.fs.write(path, encodeEscaped('/w\uDCE9/sub/.git\n'))`. On the memory adapter the directory
`/w\uDCE9/sub` exists under that very string.

### TDD steps

1. RED `linkedWorktreeAdmins`: the pointer holds `\uDCE9`. Fails: it holds U+FFFD.
2. RED `listWorktrees`: the path holds the escape and `prunable` is absent, the `.git` file being there. Fails: U+FFFD, and prunable.
3. RED `pruneWorktrees`: a live worktree below a raw directory, id `sub`, past every cutoff, keeps its admin directory.
   Fails: it is deleted, for `/w` + U+FFFD + `/sub/.git` is absent.
4. RED `pruneWorktrees`: two admins whose pointers differ only by the raw byte (`E8`, `E9`) are both kept.
   Fails: they decode to one path and are judged as one.
   GREEN for 1 to 4: the three swaps.
5. GUARD: a pointer holding a real U+FFFD (`EF BF BD`) leads to the U+FFFD directory. Passes: valid UTF-8 has no escape.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/linked-worktrees.test.ts test/unit/application/primitives/list-worktrees.test.ts test/unit/application/commands/internal/prune-worktrees.test.ts test/unit/application/commands/worktree.test.ts test/integration/worktree-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives/internal/linked-worktrees.ts src/application/primitives/list-worktrees.ts src/application/commands/internal/prune-worktrees.ts test/unit/application/primitives/internal/linked-worktrees.test.ts test/unit/application/primitives/list-worktrees.test.ts test/unit/application/commands/internal/prune-worktrees.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(worktree): read the gitdir file of a worktree with its bytes`

## Part 3 — The .git file and commondir are read with their bytes

### Context

- `src/application/primitives/internal/gitlink-head.ts` line 347, `gitfileCheckout`: `parseGitfilePointer(await ctx.fs.readUtf8(…))`.
- `src/repository/file-system-layout-probe.ts` line 22: `readUtf8: (path) => fs.readUtf8(path).catch(() => undefined)`. Use
  `readEscapedUtf8(fs, path).catch(() => undefined)`. **Do not call `fs.read` directly**: doubles in
  test/unit/repository/file-system-layout-probe.test.ts (1 row) and test/unit/index.browser.test.ts (8 rows) have no `read`.
- `src/index.node.ts`: `readUtf8OrUndefined(syncIo, p)` (241–250) has two arms, `readFile(p, 'utf8')` and
  `DECODER.decode(bytes)`; both become bytes then `decodeEscapingInvalid`. `DECODER` (59) and its comment go; keep the reason it
  states (a BOM must not be stripped) as one line at the function: `decodeEscapingInvalid` keeps the BOM.
- Consequence, wanted: `core.worktree` and `HEAD` read at layout time carry escapes too.
- `test/unit/application/primitives/internal/gitlink-head.test.ts`: the describe at line 197 seeds a gitfile.
- `test/unit/repository/file-system-layout-probe.test.ts`.
- `test/unit/index.node.test.ts`: real files; file *contents* can hold raw bytes on every host.

### TDD steps

1. RED `gitlinkHeadOf`: a gitfile `gitdir: ../.git/modules/s\xE9` leads to the repository under the escape on the memory adapter.
   Fails: it looks under U+FFFD and finds none. GREEN: the swap.
2. RED `file-system-layout-probe`: `readUtf8` of a file holding `E9` gives the escape. Fails: U+FFFD. GREEN: the swap.
3. GUARD, same file: absent file gives `undefined`; a double without `read` still answers a plain text. Passes: `readUtf8` goes first.
4. RED `index.node`, one row for each `io` (`sync-fast-path`, `threadpool`): `.git/config` holds `worktree = <root>/w` + byte `E9` under `[core]`;
   the opened layout's `workDir` ends in `w\uDCE9`. Fails: `w` + U+FFFD on both arms (run). A raw `gitdir:` line cannot be used here: its refusal,
   `NOT_A_REPOSITORY`, names the root only. GREEN: both arms.
5. GUARD, both `io`: a `.git` file that starts with a BOM is refused as today. Passes: both decoders keep the BOM. Add it only if no row has it.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/gitlink-head.test.ts test/unit/repository test/unit/index.node.test.ts test/unit/index.browser.test.ts test/unit/index.node-io-strategy.test.ts test/unit/index-node-caller-uid-fallback.test.ts test/unit/index-node-searchable-probe.test.ts test/unit/index-node-root-canonicalisation.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives/internal/gitlink-head.ts src/repository/file-system-layout-probe.ts src/index.node.ts test/unit/application/primitives/internal/gitlink-head.test.ts test/unit/repository/file-system-layout-probe.test.ts test/unit/index.node.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(repository): read the .git file and commondir with their bytes`

## Part 4 — A work-tree walk reads names on the decoded view

### Context

New file src/application/primitives/internal/read-work-tree-directory.ts (internal):

```ts
/** A listing whose names become repository paths: a byte that is not UTF-8 reads as U+FFFD there. */
export const readWorkTreeDirectory = async (
  fs: FileSystem,
  directory: string,
): Promise<ReadonlyArray<DirEntry>> =>
  (await fs.readdir(directory)).map((entry) => {
    const name = lossyView(entry.name);
    return name === entry.name ? entry : { ...entry, name };
  });
```

Four callers move to it, each now `ctx.fs.readdir(dir)`:

- `src/application/primitives/walk-working-tree.ts` line 59, `readDirectoryFrame` (used by add, status, clean).
- `src/application/primitives/apply-changeset.ts` line 846, `removeIgnoredBelow`.
- `src/application/primitives/internal/occupant-clash.ts` line 96, `holdsSurvivor`.
- `src/application/commands/internal/apply-sparse-checkout.ts` line 398, `holdsUntracked`. **Line 448 of the same file
  (`emptyBehindLink`) keeps `readdir`**: it removes the file listed.

Every other `readdir` caller keeps the exact name, do not touch: commands/internal/working-tree.ts:180 (moves files); ref-store.ts:1183, 1214,
1626, 1986; internal/empty-directories.ts:53; internal/linked-worktrees.ts:33; list-worktrees.ts:202; worktree.ts:120, 167;
prune-worktrees.ts:142, 185, 192; counts at submodule.ts:450 and submodule-absorb.ts:82; ASCII-filtered names in object-store.ts:88,
resolve-oid-prefix.ts:112, enumerate-objects.ts:88, write-split-commit-graph.ts:186, write-commit-graph.ts:215, loose-oid-cache.ts:74,
pack-registry.ts:765, reftable-transaction.ts:1294, gc-pipeline.ts:186, 225.

- `test/unit/application/primitives/walk-working-tree.test.ts`
- `test/unit/application/primitives/internal/occupant-clash.test.ts`

Rows for the other two go in test/unit/application/primitives/apply-changeset.test.ts and
test/unit/application/commands/internal/apply-sparse-checkout.test.ts. New suite
test/unit/application/primitives/internal/read-work-tree-directory.test.ts.

### TDD steps

1. RED helper: an entry `f\uDCE9` comes back as `f` + U+FFFD with its three type fields; a plain entry comes back as the same object.
   Fails: the module does not exist. GREEN: the helper.
2. RED `walkWorkingTree` on the memory adapter with a file at `f\uDCE9`: the path yielded is the decoded name.
   Fails: it yields the escape.
3. RED for each of the other three: the predicate the caller is given (`isIgnoredPath`, the clash scope, `isIgnored`) receives the decoded
   path. Fails: it receives the escape. GREEN for 2 and 3: the four swaps.
4. GUARD: `emptyBehindLink` and `collect` of `working-tree.ts` act on the escaped name listed. Passes: they are untouched.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/read-work-tree-directory.test.ts test/unit/application/primitives/walk-working-tree.test.ts test/unit/application/primitives/walk-working-tree.properties.test.ts test/unit/application/primitives/apply-changeset.test.ts test/unit/application/primitives/internal/occupant-clash.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/primitives test/unit/application/commands/internal/apply-sparse-checkout.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`refactor(primitives): list a work-tree directory on the decoded view in one place`

## Part 5 — A child process does not start in a raw directory

### Context

Node's `spawn` turns an escape into U+FFFD. If the U+FFFD directory exists, the child runs in it.

- `src/adapters/node/node-hook-runner.ts`: `run(request)` calls `isRunnable(scriptPath)` then
  `spawnHook(this.ops.spawn, scriptPath, request)`. After a runnable hook is found, when `request.workDir`, `request.gitDir`
  or `scriptPath` holds an escape, answer without spawning:
  `{ kind: 'ran', exitCode: NOT_EXECUTABLE_EXIT, stdout: '', stderr: <constant text> }` (`NOT_EXECUTABLE_EXIT = 126`). The text does not
  echo the path. A hook that is not runnable stays `skipped`, escape or not.
  `realHookRunnerOps = { stat, spawn }` takes `stat` from `node:fs/promises`: after part 7 it would look at the U+FFFD
  path, find nothing and **skip** the hook. Take `realFsOps.stat` (fs-operations.ts) now; it is the same function until part 7.
- `src/adapters/node/node-command-runner.ts`: `startChild(ops, launcher, request)` returns `{ child } | { error }`; both the
  one-shot arm (`spawnCommand` → `failedStartResult`) and the conversation arm (`converse` → `failedStartProcess`) go through it.
  Return an `error` there, before `launcher.resolve`, when one of these holds an escape: `request.cwd`; `request.env.GIT_DIR`;
  `request.command` when `request.args` is present (it is then the program's path). A shell command line (`args` absent)
  is not a path and is left alone, as are arguments. The exit code of a command that never started is
  `SPAWN_ERROR_EXIT = 127` in this runner today, for an absent directory too: **keep 127 here**, 126 is the hook runner's.
  Who sets `GIT_DIR`: run-merge-driver.ts:91, run-filter-driver.ts:25, filter-process-pool.ts:93, apply-textconv.ts:69,
  sign-payload.ts:99 and 126, verify-commit-signature.ts:120.
- `test/unit/adapters/node/node-hook-runner.test.ts`: `makeHarness`, `runWithChild`, `baseRequest(name, over)`, `ran(result)`.
- `test/unit/adapters/node/node-command-runner.test.ts`: `makeHarness`, `baseRequest(over)`; the describe at line 204 has
  the synchronous spawn failure for both arms.

### TDD steps

1. RED hook, three rows, one value escaped in each (`workDir`, `gitDir`, `hooksDir`): exit 126, empty stdout, the text, and `spawn` never
   called. Fails: it is spawned. GREEN: the check.
2. GUARD hook: an escaped `workDir` with no runnable hook is `skipped`; an escape in `args` alone still spawns; a real U+FFFD in
   `workDir` still spawns. Pass: none of them meets the condition.
3. RED command, `run`, three rows (`cwd`, `env.GIT_DIR`, `command` with `args`): exit 127, no spawn. Fails: spawned.
4. RED command, `spawn` conversation, the same three rows: `write` rejects, `output` ends at once, `close` gives 127.
   Fails: spawned. GREEN for 3 and 4: one check in `startChild`.
5. GUARD command: an escape in a shell command line, in `args`, or in another variable still spawns. Passes: not one of the three.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/adapters/node/node-hook-runner.test.ts test/unit/adapters/node/node-command-runner.test.ts test/integration/posix-only/node-hooks-e2e.test.ts
npm run check:types
./node_modules/.bin/biome check src/adapters/node/node-hook-runner.ts src/adapters/node/node-command-runner.ts test/unit/adapters/node/node-hook-runner.test.ts test/unit/adapters/node/node-command-runner.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`fix(hooks): do not start a child process in a directory whose bytes spawn would change`

## Part 6 — A listing keeps the bytes of its names

### Context

- `src/adapters/node/fs-operations.ts`: add
  `export const mayHaveLostBytes = (text: string): boolean => text.includes(REPLACEMENT_CHARACTER);` (internal).
- `src/adapters/node/node-file-system.ts`: `toDirEntry(entry: fs.Dirent): DirEntry` (463); `readdir` (1458), `readdirInOsOrder`
  (1468), `removeTree` (about 1836, its `readdir` at 1846). Two helpers replace the three calls:

```ts
const toDirEntry = (entry: fs.Dirent | fs.Dirent<Buffer>): DirEntry => ({
  name: typeof entry.name === 'string' ? entry.name : decodeEscapingInvalid(entry.name),
  …
});

/** A listing is asked again as bytes when a name may have lost one, and taken whole from there. */
const listEntries = async (ops: FsOperations, real: string): Promise<ReadonlyArray<DirEntry>> => {
  const entries = await ops.readdir(real, { withFileTypes: true });
  if (!entries.some((entry) => mayHaveLostBytes(entry.name))) return entries.map(toDirEntry);
  return (await ops.readdir(real, { withFileTypes: true, encoding: 'buffer' })).map(toDirEntry);
};
// listEntriesInOsOrder: the same through the directory-stream call `readdirInOsOrder` makes today,
// then that call again with { encoding: 'buffer' as BufferEncoding }
```

  The stream with that encoding gives `Buffer` names and working type methods on Node 22 and 26 (run). `readdir` sorts and
  the stream does not: the second call must be the same function as the first, or the OS order is lost. Both calls sit inside the
  same `runFs(…, path)`, so an errno of the second is mapped as one of the first.
- `test/unit/adapters/node/node-file-system-injected.test.ts`: 3 rows (the `rmRecursive` cache row, two `removeTreeConcurrency` rows) use fake
  `fs.Dirent` objects without `isFile`. Add `isFile` to the doubles.
- `test/unit/adapters/node/node-file-system.test.ts`: the same for the double at line 59 (rows at 839 and 867).
- `test/integration/posix-only/node-fs-real-symlinks.test.ts` is the model for a new file
  test/integration/posix-only/node-fs-raw-names.test.ts (own `@proves`; Linux only; seed with `Buffer` paths). Do not edit the model.

Until part 7, an escaped name given back to the adapter opens the U+FFFD path, as on main. `rmRecursive` over a raw file is still broken here: no
row for it in this part.

### TDD steps

1. RED injected, `readdir`: a first listing with a U+FFFD name, a second of `Buffer` names `f\xE9` and `EF BF BD`: the result is the second
   whole (`f\uDCE9`, and the real U+FFFD). Fails: one call, U+FFFD names. GREEN.
2. GUARD injected, `readdir`: no U+FFFD, one call, no `encoding`. Passes on main; keep it, it pins the cost.
3. RED injected, `readdirInOsOrder`: the second call is the directory stream too, and its order is kept (give the two calls different orders).
   Fails: one call. GREEN.
4. RED injected, both orders and `rmRecursive`: the second call fails with `ENOENT`, then `EACCES`: the mapped codes, as for a first call.
   Fails: no second call. GREEN with the same helpers.
5. RED real files, Linux: a directory with `caf\xE8`, `caf\xE9`, a real U+FFFD file and a plain one: `readdir` gives four distinct names,
   `readdirInOsOrder` the same set, types right for a file, a directory and a link. Fails: U+FFFD three times.
6. GUARD Linux: the two suites of the last command below. They pass, see "Shared knowledge".

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/adapters/node test/integration/posix-only
npm run check:types
./node_modules/.bin/biome check src/adapters/node/fs-operations.ts src/adapters/node/node-file-system.ts test/unit/adapters/node/node-file-system-injected.test.ts test/unit/adapters/node/node-file-system.test.ts test/integration/posix-only/node-fs-raw-names.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/posix-only/node-fs-raw-names.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/worktree-interop.test.ts
```

### Commit

`fix(fs): keep the bytes of a directory entry whose name is not UTF-8`

## Part 7 — An escape in a path is its byte in every system call

### Context

- `src/adapters/node/fs-operations.ts`: today `realFsOps: FsOperations = fsPromises` and
  `realSyncFsOps: SyncFsOperations = { ...fs, readAsync }`. Both become explicit objects of wrapped operations.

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

  | Wrapper | Operations |
  |---|---|
  | one path | `access` (add it to the `FsOperations` pick), `appendFile`, `chmod`, `lstat`, `mkdir`, `open`, `readdir`, `readFile`, `rm`, `rmdir`, `stat`, `writeFile`, and the pick's two others (link times, directory stream); sync `statSync`, `lstatSync`, `accessSync`, `openSync` |
  | two paths | `rename`, `symlink` (its target too: that is what keeps a link's bytes) |
  | exact answer | `readlink`, `realpath`, `readlinkSync`, `realpathSync.native`: ask again with `'buffer'` when `mayHaveLostBytes(text)`, and return the decoded second answer |
  | untouched | `fstatSync`, `readSync`, `closeSync`, `readAsync` |

  **An asynchronous wrapper rejects, it never throws in the caller's turn**: src/index.node.ts does `stat(p).catch(…)`. Check the two
  `Pick` lists for members added since. No cast to `any`; confine the unavoidable casts to the wrapper factories.
  `runFs` and `runSync` rethrow a `TsgitError` unchanged.
- `src/index.node.ts`: line 8 imports `access, lstat, readFile, readlink, realpath, stat` from `node:fs/promises`; take them from
  `realFsOps` (keep `constants`). Uses: 214, 226, 245, 249, 299, 329, 361, 419, 420. Else the ownership check judges the U+FFFD
  directory and the adapter opens the raw one. Line 99, `opts.cwd ?? process.cwd()`: when `process.cwd()` holds U+FFFD, take
  `realFsOps.realpath('.')`; a U+FFFD given in `opts.cwd` is the caller's and stays.
  src/repository/default-cwd.ts:13 is the core factory's; the Node shim always overrides it: untouched.
- `src/application/commands/worktree.ts`: `writeUtf8(p, text)` becomes `write(p, encodeEscaped(text))` at 195 (`gitdir`), 200–203
  (`.git`, through `worktreeScopedFs`), 352 (`gitdir` of a move). 194 (`commondir`) is the constant `../..`: untouched.
- `test/integration/raw-worktree-path-interop.test.ts` (part 1): the Linux rows.
- `test/unit/index.node.test.ts`.
- New: test/unit/adapters/node/fs-operations.test.ts and fs-operations.properties.test.ts. If a wrapper cannot be observed without
  mocking `node:fs`, export the wrapper factories (internal) and give them recording functions; do not count calls on a spy of a
  frozen module. Property layout and `numRuns`: .claude/workflow/property-testing.md.

Suites that mock `node:fs/promises` or `realSyncFsOps` and must stay green: test/unit/index-node-caller-uid-fallback, index-node-searchable-probe,
index.node-io-strategy, index-node-root-canonicalisation, index.node, adapters/node/sync-io-budget (line 505).

### TDD steps

1. RED unit, table per wrapper: a plain path reaches the call as the same string; an escaped one as its bytes; both arguments of
   the two-path calls, each alone; options pass through; a misspelling (`\uDCC3\uDCA9`, the bytes of `é`) rejects with the exact data and
   makes no call; the asynchronous form returns a rejected promise. Exact answers: one call without U+FFFD, two with, the second used
   whole. Fails: no wrappers.
   Property: any bytes without `/` and NUL, decoded then given to a recording call, come back as those bytes. GREEN: `fs-operations.ts`.
2. RED `index.node`: with `process.cwd()` stubbed to hold U+FFFD, the open uses the real path of `.`; without it `realpath('.')` is not asked.
   Fails: U+FFFD is used. GREEN.
3. RED `worktree` writers, in test/unit/application/commands/worktree.test.ts on the memory adapter: `add` and `move` to `w\uDCE9` write the byte
   `E9` in `gitdir` and in `.git`. Fails: `EF BF BD`. GREEN.
4. RED Linux interop, state compared with git's, for detached worktrees:
   - `worktree.list` of `w\xE9`, and of `w\xE9/sub`: the escape (compare `encodeEscaped` of it with git's bytes);
   - `worktree.add`, `move`, `remove`, `lock`, `unlock` at `w\xE9`, each also with a real `w` + U+FFFD directory beside it, which is unchanged;
   - `worktree.remove` forced over a worktree that holds a raw file;
   - `gc` with `gc.pruneExpire=now` and `gc.worktreePruneExpire=now`: a live worktree `w\xE9` with a detached commit keeps it; a live
     `w\xE9/sub` keeps its admin directory;
   - open in `w\xE9`, detach `HEAD`: the worktree's `HEAD` moves, the main one does not; open a repository in `w\xE9` beside another in the U+FFFD
     directory: the first; both rows for each `io`;
   - a runnable `pre-commit` in the worktree `w\xE9` with a U+FFFD directory beside: exit 126, `HOOK_FAILED`, no commit, and the hook leaves no
     file in the U+FFFD directory. git runs it: assert that too, the difference is ruled;
   - containment through `NodeFileSystem`: a write through a raw link that leaves the root is `PERMISSION_DENIED` and creates nothing; through a
     plain link to a raw directory inside it lands there; `w\uDCE9/../../x` is refused; `\uDCC3\uDCA9` is refused and `é` untouched.
   Fails: each acts on, or misses, the U+FFFD path. `worktree.remove` leaves an empty `worktrees` directory where git removes it, on a plain name
   too: leave it out of the compared state.
5. GUARD Linux: `status` and `add .` on a raw untracked file, `checkout` over a tracked raw file, `clean`: write down **main's** answers (measure them
   first with `--src` on a checkout of the base) and pin them. They pass through part 4.

`worktree.add` that creates a branch from a raw directory name still refuses here, until part 11: no row.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/adapters/node test/unit/index.node.test.ts test/unit/index.node-io-strategy.test.ts test/unit/index-node-caller-uid-fallback.test.ts test/unit/index-node-searchable-probe.test.ts test/unit/index-node-root-canonicalisation.test.ts test/unit/application/commands/worktree.test.ts test/integration/raw-worktree-path-interop.test.ts test/integration/worktree-interop.test.ts test/integration/posix-only
npm run check:types
./node_modules/.bin/biome check src/adapters/node/fs-operations.ts src/index.node.ts src/application/commands/worktree.ts test/unit/adapters/node test/unit/index.node.test.ts test/unit/application/commands/worktree.test.ts test/integration/raw-worktree-path-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-worktree-path-interop.test.ts test/integration/worktree-interop.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/posix-only/node-fs-raw-names.test.ts test/integration/posix-only/node-hooks-e2e.test.ts
```

### Commit

`fix(fs)!: open the path whose bytes the caller named`

(Commit with `-F <file>`.)

## Part 8 — An adapter says whether its paths hold raw bytes

### Context

**Public symbol**: the optional member `holdsRawBytes` of `FileSystem`. Its gates: reports/api.json (`npm run docs:json`, checked at
prepush only), and the port's documentation (its doc comment). No barrel, facade, count or doc-coverage gate: it is a member of a type
already exported. No consumer in this part.

- `src/ports/file-system.ts`, first member of `FileSystem`:

```ts
  /**
   * Whether a path can hold a byte that is not UTF-8. When `true`, every member takes a path in
   * which an escape stands for its byte, and `readdir` returns such a name with its escape.
   * Absent: no ref path built from such a name is ever given to the adapter.
   */
  readonly holdsRawBytes?: boolean;
```

- `src/adapters/node/node-file-system.ts`: `readonly holdsRawBytes: boolean`, set in the constructor (992–1010) from `pathPolicy.holdsRawBytes`.
- `src/adapters/memory/memory-file-system.ts`: `readonly holdsRawBytes = true;`. The browser adapter sets nothing.
- `src/repository/wrap-fs-validator.ts`, the returned object (about 183): it lists its members, so a forgotten flag would turn every repository opened
  through the facade back to refusals. Add `...(fs.holdsRawBytes === undefined ? {} : { holdsRawBytes: fs.holdsRawBytes })`.
- `test/unit/repository/wrap-fs-validator.test.ts`
- `reports/api.json`: regenerate; the large id diff is normal.

Rows for the two adapters go in test/unit/adapters/node/node-file-system-injected.test.ts and
test/unit/adapters/memory/memory-file-system.test.ts. Before writing, list every other place that rebuilds a `FileSystem` member by member
(`rg "readUtf8:" src`) and report any that drops the flag.

### TDD steps

1. RED wrapper, three rows: `true` copied, `false` copied, and the key absent when the inner one has none. The first two fail: `undefined`. The third is
   a GUARD. GREEN.
2. RED Node: the value follows the policy (`posixPolicy` true, `applePolicy` and `windowsPolicy` false). RED memory: `true`. Fail: `undefined`. GREEN.
3. GUARD: a custom `FileSystem` literal without the member type-checks (existing doubles prove it through `check:types`).

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/repository test/unit/adapters test/unit/ports
npm run check:types
./node_modules/.bin/biome check src/ports/file-system.ts src/adapters/node/node-file-system.ts src/adapters/memory/memory-file-system.ts src/repository/wrap-fs-validator.ts test/unit/repository/wrap-fs-validator.test.ts test/unit/adapters
npm run check:spelling
npm run check:test-pyramid
npm run docs:json
npm run check:doc-typedoc
```

(If `test/unit/ports` does not exist, drop it from the call.)

### Commit

`feat(ports): let a file system say that its paths hold raw bytes`

## Part 9 — The refusal suites of the ref store run on an adapter without raw bytes

### Context

No `src/` delta. These suites pin what the files backend refuses. Part 11 lifts the refusal where the adapter holds the byte, and the memory adapter
does; so they move, unchanged in what they assert, to a memory adapter without the flag.

- `test/unit/application/primitives/fixtures.ts`, beside `withNameLimit` (327) and `refuseReadOnSymlink` (456, same spread idiom):

```ts
/** `base` on a file system whose paths cannot hold a byte that is not UTF-8, as on macOS. */
export const withoutRawBytes = (base: Context): Context => ({
  ...base,
  fs: { ...base.fs, holdsRawBytes: false },
});
```

  The spread is safe: every public member of `MemoryFileSystem` is an instance arrow function. `withNameLimit` is a proxy and carries the flag.
  **`instrumentedContext` (528) does not**: it rebuilds the file system member by member. Give its `wrappedFs`
  `...(base.fs.holdsRawBytes === undefined ? {} : { holdsRawBytes: base.fs.holdsRawBytes })`, else a row through it would pass as a refusal for the wrong reason.
- `test/unit/application/primitives/ref-store.test.ts`: `describe('ref-store — a name the files backend has no path for')` (7390 to about 7770: its seeds are
  `buildSeededContext()`), and the row "assertStorable is given a name that has no path" (about 7922). The "import" describe that follows (7955) keeps the
  flagged adapter: `isPackedImport` stays a test of the name alone.
- `test/unit/application/primitives/ref-store-long-path.test.ts`: the row at 196 (`losingRawBytes(refusing(ctx, …))`).
- `test/unit/application/primitives/ref-store-long-raw-name.test.ts`: the whole file. With the flag it does not end: 30,000 components cost about N³
  on the memory adapter.
- `test/unit/application/primitives/ref-store-long-name.properties.test.ts`: the second describe (line 42), for the same reason.
- `test/unit/application/primitives/reflog-store.test.ts`: the describe at 589, 3 rows.

### TDD steps

1. GUARD: every moved row passes before and after, for no code reads the flag yet. Run the five suites, then move them, then run them again: the same count of
   rows, none skipped.
2. RED, one new row in ref-store.test.ts: `instrumentedContext(withoutRawBytes(ctx))` has `holdsRawBytes: false`, and `instrumentedContext(ctx)` has `true`.
   Fails: `undefined`. GREEN: the copy in the fixture. Do it after the move, so that no row changes adapter unseen.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/ref-store-long-path.test.ts test/unit/application/primitives/ref-store-long-raw-name.test.ts test/unit/application/primitives/ref-store-long-name.properties.test.ts test/unit/application/primitives/reflog-store.test.ts
npm run check:types
./node_modules/.bin/biome check test/unit/application/primitives
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`test(refs): pin the refusals of a raw ref name on an adapter without raw bytes`

## Part 10 — The refusal suites of the commands run on an adapter without raw bytes

### Context

No `src/` delta. As part 9, with its `withoutRawBytes` from test/unit/application/primitives/fixtures.ts (`fetch` and `remote` already import that file).

- `test/unit/application/commands/branch.test.ts`: 2229, 3 rows.
- `test/unit/application/commands/clone.test.ts`: 1633, `HEAD` on a raw name, 1 row.
- `test/unit/application/commands/fetch.test.ts`: 3385, 3477, 3525, 4 rows.
- `test/unit/application/commands/remote.test.ts`: 3136, 3174 (2), 3210 (2), 5 rows.

Neighbouring rows that expect success on a raw name (a clone that packs raw tracking refs, a fetch that is up to date) keep the flagged adapter only if they pass
on it after part 11; to be sure, move a whole describe when its title is about a name without a path. The rows of `submodule-raw-name`,
`walk-submodules`, `reftable-ref-store` and `reftable-transaction` move in parts 12 and 13.

### TDD steps

1. GUARD: the 13 rows pass before and after the move, the same count of rows. No code reads the flag yet.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/commands/branch.test.ts test/unit/application/commands/clone.test.ts test/unit/application/commands/fetch.test.ts test/unit/application/commands/remote.test.ts
npm run check:types
./node_modules/.bin/biome check test/unit/application/commands/branch.test.ts test/unit/application/commands/clone.test.ts test/unit/application/commands/fetch.test.ts test/unit/application/commands/remote.test.ts
npm run check:spelling
npm run check:test-pyramid
```

### Commit

`test(commands): pin the refusals of a raw ref name on an adapter without raw bytes`

## Part 11 — The files backend stores a raw name where the file system does

### Context

- `src/application/primitives/internal/loose-ref-name.ts`. Today `hasLoosePath(name: RefName): boolean` is `!hasEscapedBytes(name)` and
  `assertLoosePaths(names)`. Now:

```ts
/** Whether `fs` has a path for `text`. */
export const hasPath = (fs: FileSystem, text: string): boolean =>
  !hasEscapedBytes(text) || fs.holdsRawBytes === true;
export const assertLoosePaths = (fs: FileSystem, names: ReadonlyArray<RefName>): void
```

  `hasLoosePath` goes. The refusal text stays: `('write a loose ref', 'the ref name holds a byte that is not UTF-8')`. The header comment says "Node writes an
  escaped byte as U+FFFD": rewrite it. `hasStorePath` and `assertStorePaths` change in part 12, not here.
- `src/application/primitives/ref-store.ts`. Import at 88. `isPackedImport` (395–396) **keeps the pure test** → `hasEscapedBytes(update.name)`: a clone packs
  raw names on every host. Inside the store factory define `hasLoosePath = (name) => hasPath(ctx.fs, name)` and
  `assertStorable = (names) => assertLoosePaths(ctx.fs, names)`; users: 1124, 1136, 1178, 1259 (`refsWalkRoot`), 1892 (`readReflogBytes`), 1948 and 1959
  (`moveReflog`, `copyReflog`), 1974 (`hasReflog`), 2442 (`loosePathKind`), 2690 (`looseDuplicates`).
- `src/application/primitives/reflog-store.ts`: 14, 41, 60. `src/application/primitives/path-layout.ts`: 11, 79 (`refReflogPath`).
- `test/integration/raw-ref-name-interop.test.ts`. Reusable: `raw(octal)`, `shell`, `initRepo(backend)`, `runRow(row, backend)`, `refsOf`, `filesStateOf`, `logsOf`,
  `renameStateOf`, `readAsBothTools`, `runFetch`, `runTrackingFetch`, `runClone`, `runPush`, `PROTOCOLS`; the row tables `RAW_BRANCH_WRITES`, `OTHER_WRITES`,
  `PACKED_WRITES`, `REFUSED_WRITES`, `REFUSED_RENAMES`, `FILES_FETCHES`, `RAW_PUSHES`, `RAW_REMOTE_RENAME`. Tables that run on `reftable` today can run on `files` under a
  Linux gate. The refused tables are gated to macOS already (1350, 1376, 1526, 1738): unchanged.
  The group "a loose file whose name is not UTF-8 is not seen yet" (1459–1504, 2 rows) flips: rewrite it as the first refs rows.
- New: test/unit/application/primitives/internal/loose-ref-name.test.ts.

On a name of thousands of components the raw one now costs what a plain one costs, and is `PATH_TOO_LONG` on Linux from about 4,000. Ruled; no change.

### TDD steps

1. RED unit `loose-ref-name`: `hasPath` over {plain, escaped} × {flag true, false, absent}; `assertLoosePaths` refuses when the first, or the last, of three names has
   no path, and does not echo it. Fails: the function takes no file system.
2. RED unit, memory adapter with the flag, through `createRefStore`: write, list, resolve, `packRefs`, delete, log append, read, move and copy of `refs/heads/caf\uDCE9`
   beside a real U+FFFD ref, each keeping its own value; a raw name held by a loose *symbolic link* and by a symref resolves. The last goes through the
   handler that reads a file again (`isSymrefToNoName`, `isLooseFileListed`): it must take the same route on a raw name. Fails: refused or absent.
   GREEN for 1 and 2. The suites of parts 9 and 10 stay green: they are the arm without the flag.
3. RED Linux, refs, git's state against tsgit's, files backend, with and without a real U+FFFD ref beside: `branch.list`; `packRefs`; `branch.create`, `tag.create`, a nested
   `d\xE9/n\xE8/x`; `branch.delete` with its empty raw parents pruned; `branch.rename` both ways with the log; `commit` with `HEAD` on it; `merge` fast-forward; `reset --hard`;
   `checkout` and `checkout -`; an update through a symref; a ref file that is a symbolic link to it; `caf\xE9/x` beside `caf\xE9` and `d\xE9` beside
   `d\xE9/x` (git 128; `NOT_A_DIRECTORY`, `FILE_EXISTS`); an empty raw directory in the way; `caf\xE9.lock` held (`REF_LOCKED`); a wrong old value
   (`REF_UPDATE_CONFLICT`); `reflog delete`; `remote.rename`; `worktrees/w\xE9/refs/bisect/bad`; `worktree.add` with a new raw branch.
4. RED Linux, `gc` with `gc.pruneExpire=now`, reflogs expired, `gc.auto=0`: a commit reached only by a raw branch is kept; only by a raw log is kept. `fsck` of a bad raw ref file reports
   `badRefContent` on the escaped name, and no ref with U+FFFD.
5. RED Linux, transfer: `fetch` v0 and v2, `fetch --prune`, `push` with its tracking ref (`FETCH_HEAD` compared); `clone` with `HEAD` on a raw branch (raw tracking names in
   `packed-refs`, the local branch loose). 3 to 5 fail: refused, or the ref is absent. They turn green with the GREEN of step 2; a row that does not is a defect to fix here.

If the interop file cannot hold every row under its timeouts, split the new groups into test/integration/loose-raw-ref-interop.test.ts with its own header.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/loose-ref-name.test.ts test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/ref-store-long-path.test.ts test/unit/application/primitives/ref-store-long-raw-name.test.ts test/unit/application/primitives/ref-store-long-name.properties.test.ts test/unit/application/primitives/reflog-store.test.ts test/unit/application/commands/branch.test.ts test/unit/application/commands/clone.test.ts test/unit/application/commands/fetch.test.ts test/unit/application/commands/remote.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives test/unit/application/primitives test/integration/raw-ref-name-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-ref-name-interop.test.ts test/integration/raw-worktree-path-interop.test.ts
```

### Commit

`fix(refs): read and write a loose ref whose file name is not UTF-8`

## Part 12 — Reftable reaches the store of a raw worktree id

### Context

- `src/application/primitives/internal/loose-ref-name.ts`: `hasStorePath(target: WorktreeRefTarget): boolean` and `assertStorePaths(names)` take `fs` first:
  `target.kind !== 'other' || hasPath(fs, target.id)`. Refusal text unchanged:
  `('write a ref of another worktree', 'the worktree id holds a byte that is not UTF-8')`.
- `src/application/primitives/reftable-ref-store.ts`: 21, 168 (`stackFor`: a target without a path reads as an empty stack), 418 (`assertStorable: assertStorePaths`).
- `src/application/primitives/reftable-transaction.ts`: 97, 1419.
- `test/unit/application/primitives/reftable-ref-store.test.ts`: 1215 (2 rows), 1246 (2): move to `withoutRawBytes` (part 9).
- `test/unit/application/primitives/reftable-transaction.test.ts`: 1338 (3 rows): the same.
- `test/integration/raw-ref-name-interop.test.ts` 1766–1830: the refusal for a raw worktree id. On Linux the store now has a path, so the code changes; git still exits 128.
  macOS keeps the group as it is.

New rows for the predicates go in test/unit/application/primitives/internal/loose-ref-name.test.ts.

### TDD steps

1. RED unit predicates: `hasStorePath` with the flag, for a raw id and for a raw name under a plain id; `assertStorePaths` refuses on the id alone. Fails: no `fs` argument.
2. RED unit, memory adapter with the flag: a ref of the worktree `w\uDCE9` is read from, and written to, its own stack. Fails: empty, and refused. GREEN for both.
3. GUARD: the 7 moved rows on `withoutRawBytes`. They pass before the change (no flag read) and after.
4. RED Linux: measure git and tsgit on the rows of 1766–1830 for a worktree git made at `w\xE9` and for an absent one, then pin: same state, git exit 128 where it refuses, and
   tsgit's code for the same case under a plain id. Fails: `UNSUPPORTED_OPERATION`. If a present raw worktree is refused by git and accepted by tsgit, stop and report.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/loose-ref-name.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives test/unit/application/primitives test/integration/raw-ref-name-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-ref-name-interop.test.ts
```

### Commit

`fix(refs): reach the reftable store of a worktree whose id is not UTF-8`

## Part 13 — A submodule whose name is not UTF-8

### Context

- `src/application/primitives/internal/submodule-context.ts`: `hasModulePath(name)` (13) is `wellFormed(name) === name`; used by `moduleGitDir(ctx, name)` (20) and
  `deriveSubmoduleContext` (128). It takes `ctx` and answers
  `wellFormed(name) === name || (ctx.fs.holdsRawBytes === true && decodeEscapingInvalid(encodeEscaped(name)) === name)`. **The flag alone is not enough**: a lone surrogate that is no
  escape (`\uD800`) and a misspelling (`\uDCC3\uDCA9`) stay refused on every adapter. `moduleGitDir` is also called from submodule-absorb.ts:256, 274.
- `src/application/commands/submodule.ts` 734, `cloneSubmoduleInto`: the `.git` file, `submoduleGitfile(name, path)` → `write(…, encodeEscaped(…))`.
- `src/application/commands/internal/submodule-absorb.ts` 216, `connectWorkTreeAndGitDir`: the same.
- `test/unit/application/commands/submodule-raw-name.test.ts`: 202 (5 rows: 3 commands, 2 absorb) and 296. Move them to `withoutRawBytes`; at 296 the row
  "a lone surrogate" runs on **both** adapters.
- `test/unit/application/primitives/walk-submodules.test.ts`: 810–875, the 2 rows about the lossy store and the refusal: the same move.
- New: test/integration/raw-submodule-name-interop.test.ts. Model: test/integration/submodule-init-sync-deinit-interop.test.ts, line 314 (raw names there), and
  its peer over a local URL.

The `path` of an entry stays on the decoded view.

### TDD steps

1. GUARD: the moved rows on `withoutRawBytes`; they pass before and after.
2. RED unit, with the flag: `moduleGitDir` of `s\uDCE9` gives the path with the escape. GUARD, with the flag: `\uD800` and `\uDCC3\uDCA9` are refused with the exact data.
   The RED fails: refused. GREEN: the predicate.
3. RED unit, with the flag, beside a store of the lossy name that must stay untouched: `update`, `sync`, `deinit`, absorb and the recursive walk use
   `modules/caf\uDCE9`; the `.git` file written by a clone and by an absorb holds the byte `E9`. Fails: refused, then `EF BF BD`. GREEN: the two writers.
4. RED Linux: `submodule update --init`, `absorbgitdirs` and `deinit` of `s\xE9`: the files under `.git/modules`, the `.git` file, the two configs, the checkout, as git.
   `absorbgitdirs` was never run on a prototype: measure git first. Fails: refused.
5. GUARD macOS: `update --init` refuses as today. Passes: `applePolicy` has no flag.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/commands/submodule-raw-name.test.ts test/unit/application/commands/submodule.test.ts test/unit/application/commands/submodule-update.test.ts test/unit/application/commands/internal/submodule-absorb.test.ts test/unit/application/primitives/walk-submodules.test.ts test/integration/raw-submodule-name-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives/internal/submodule-context.ts src/application/commands/submodule.ts src/application/commands/internal/submodule-absorb.ts test/unit/application/commands/submodule-raw-name.test.ts test/unit/application/primitives/walk-submodules.test.ts test/integration/raw-submodule-name-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-submodule-name-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts
```

### Commit

`fix(submodule): use the git directory of a submodule whose name is not UTF-8`

## Part 14 — checkout and status keep the bytes of a link target

### Context

`fs.readlink` returns the escape since part 7, and `fs.symlink` writes its byte. `TextEncoder` turns an escape into `EF BF BD`; `encodeEscaped` gives the byte.

- `src/application/primitives/internal/write-working-tree-file.ts` 142: `ctx.fs.symlink(decoder.decode(content), fullPath)` → `decodeEscapingInvalid(content)`; the `decoder` const (27)
  goes if unused. `TextDecoder` drops a leading BOM and `decodeEscapingInvalid` keeps it: git keeps it, add a row.
- `src/application/primitives/compare-working-tree-entry.ts` 466 (`LINK_ENCODER`, 90): `encodeEscaped`.
- `src/application/primitives/apply-changeset.ts` 181 (`LINK_ENCODER`, 146): the same.
- `src/application/primitives/snapshot/workdir-entry.ts` 54–55, `readSymlinkBytes`: the same; `BLOB_HEADER_ENCODER` stays for the header. `readLink()` (96) returns the escape: no change, one row.
- `test/unit/application/primitives/internal/write-working-tree-file.test.ts`
- New: test/integration/raw-link-target-interop.test.ts, Linux and macOS (a raw link *target* is accepted by APFS), Windows skipped. Part 15 adds rows.

Rows for the other sources: test/unit/application/primitives/compare-working-tree-entry.test.ts, apply-changeset.test.ts, snapshot/workdir-entry.test.ts.

Follow the string to every length: compare the link's byte length with `stat.size` on bytes, never on `target.length`; `workdir-entry` hashes a header with the byte length.

### TDD steps

1. RED unit write: content `74 6F E9` makes a link to `to\uDCE9`; with a BOM first, the BOM stays. Fails: U+FFFD; BOM lost. GREEN.
2. RED unit, one per reader: a link to `to\uDCE9` whose blob is `74 6F E9` is unmodified (`compare`), clean for the dirty guard (`apply-changeset`), and hashes to git's id
   (`workdir-entry`, id written as a literal taken from `git hash-object`). Fails: the bytes are `EF BF BD`. GREEN.
3. GUARD unit: a link to a real U+FFFD, and one to a two-byte `é`, keep their ids. Passes: no escape.
4. RED interop, both hosts: `checkout` writes `to\xE9` (compare `readlink` as bytes) and `status` of the committed link is clean after git's checkout and after tsgit's. Fails: `to\xEF\xBF\xBD`, modified.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/write-working-tree-file.test.ts test/unit/application/primitives/compare-working-tree-entry.test.ts test/unit/application/primitives/apply-changeset.test.ts test/unit/application/primitives/snapshot test/integration/raw-link-target-interop.test.ts test/integration/posix-only/node-fs-real-symlinks.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives test/unit/application/primitives test/integration/raw-link-target-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-link-target-interop.test.ts
```

### Commit

`fix(checkout): keep the bytes of a symbolic link target that is not UTF-8`

## Part 15 — add, stash, blame and rename pairing keep the bytes of a link target

### Context

The same swap to `encodeEscaped(await ctx.fs.readlink(…))`:

- `src/application/commands/add.ts` 2333, `readContent`: the cap check just below reads `bytes.byteLength`; it stays on the bytes.
- `src/application/commands/stash.ts` 260, `cleanedContent`.
- `src/application/commands/blame.ts` 321 (`LINK_ENCODER`, 68).
- `src/application/commands/internal/status-rename-pairing.ts` 149 (`LINK_ENCODER`, 139).
- `test/unit/application/commands/add.test.ts`
- `test/integration/raw-link-target-interop.test.ts` (part 14).

Rows for the others: test/unit/application/commands/stash.test.ts, blame.test.ts, status-renames.test.ts. Remove each `LINK_ENCODER` left without a use. At the end
`rg "encode\(await .*readlink|LINK_ENCODER" src` finds nothing.

### TDD steps

1. RED unit `add`: a link to `to\uDCE9` is staged as the blob `74 6F E9` (id literal from `git hash-object`). Fails: blob `74 6F EF BF BD`. GREEN.
2. GUARD: the cap rows of `add` (describe at 967) stay green. No row at the cap for a link: it takes a target of 256 MiB. The refusal and its `size` read
   `bytes.byteLength`, never the string's length; review checks it.
3. RED unit `stash`, `blame`, rename pairing: one each, the byte is kept, the pair is exact. Fails: U+FFFD. GREEN.
4. RED interop, both hosts: `add`, `stash` push then pop, `blame` of a changed link, `merge` that takes a raw link, `diff` of the work tree. git's blob ids and link bytes against
   tsgit's. Fails as above. Links through `stash`, `blame` and rename pairing were never run on a prototype: measure git first.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/commands/add.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/blame.test.ts test/unit/application/commands/status-renames.test.ts test/unit/application/commands/status.test.ts test/integration/raw-link-target-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/commands test/unit/application/commands/add.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/blame.test.ts test/unit/application/commands/status-renames.test.ts test/integration/raw-link-target-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-link-target-interop.test.ts
```

### Commit

`fix(add): stage the bytes of a symbolic link target that is not UTF-8`

## Part 16 — An alternates entry keeps the bytes of its path

### Context

git writes the raw path in `objects/info/alternates` (`git clone -s` of a repository under `p\xE9`). tsgit decodes the entry strictly, calls it
`unresolvable`, and every object of the alternate is `OBJECT_NOT_FOUND`.

- `src/application/primitives/internal/alternate-chain.ts`: `decodeEntry(entry: Uint8Array): string | undefined` (strict decoder, `undefined` on a bad
  byte) is called by `normalise(resolution, entry, holder)` only. Where `resolution.ctx.fs.holdsRawBytes === true`, decode with
  `decodeEscapingInvalid(entry)`; elsewhere keep today's answer, the `unresolvable` diagnostic with the decoded view. The strict decoder drops a
  leading BOM and the codec keeps it: keep today's answer on a valid entry, or pin git's answer first and match it.
  The reader stays confined to each alternate's own directory; nothing else moves.
- `test/unit/application/primitives/internal/alternate-chain.test.ts`: its neighbours build the chain on the memory adapter; `withoutRawBytes` is in
  test/unit/application/primitives/fixtures.ts (part 9).
- New file test/integration/raw-alternates-interop.test.ts, Linux only. Model: the header and helpers of test/integration/alternates-stream-interop.test.ts.

### TDD steps

1. RED unit, memory adapter: an absolute entry, and a relative one, holding the byte `E9` each link the source at the escaped path, with no diagnostic.
   Fails: `unresolvable`. GREEN.
2. GUARD unit, `withoutRawBytes`: the same entry stays `unresolvable`, its `path` the decoded view, with a real U+FFFD directory present that is never
   linked. Passes before and after.
3. RED Linux interop: `git clone -s` of a repository under `p\xE9`, with a real `p` + U+FFFD repository beside it that holds other objects: `log` and
   `catFile` of the shared commit equal git's, and an object only the U+FFFD repository holds is not found by either tool. The same through a nested
   alternate. Fails: `OBJECT_NOT_FOUND`.
4. RED Linux: `gc` in the shared clone keeps what git keeps, and `fsck` agrees with git's on the clone. If either already passes, keep it as a GUARD.

### Gate

```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/alternate-chain.test.ts test/unit/application/primitives/internal/alternate-chain.properties.test.ts test/integration/raw-alternates-interop.test.ts
npm run check:types
./node_modules/.bin/biome check src/application/primitives/internal/alternate-chain.ts test/unit/application/primitives/internal/alternate-chain.test.ts test/integration/raw-alternates-interop.test.ts
npm run check:spelling
npm run check:test-pyramid
bash <linux-test> test/integration/raw-alternates-interop.test.ts
```

### Commit

`fix(objects): find the objects of an alternate whose path is not UTF-8`

## Part 17 — Docs: ref commands

### Context

Docs only. Each page states the refusal for the files backend on every host. The new rule, stated once in resolve-ref.md (part 18) and linked:

> Where a file name can hold the byte (Linux and other POSIX hosts, the memory adapter) such a ref is stored, listed and logged as any other. Where it cannot (macOS, Windows, the
> browser, a custom adapter without `holdsRawBytes`), a write throws `UNSUPPORTED_OPERATION` before any ref of the run is written.

- `docs/use/commands/branch.md` 50, 78
- `docs/use/commands/tag.md` 45, 66
- `docs/use/commands/checkout.md` 57
- `docs/use/commands/fetch.md` 57, 95
- `docs/use/commands/clone.md` 49, 85 (raw tracking names still go to `packed-refs` everywhere)
- `docs/use/commands/push.md` 71 (not in the design's list)

### TDD steps

1. No RED: prose only. GUARD: `check:spelling` passes now and after.
2. Edit the sentences that say "on the files backend … throws"; keep the link target `names-that-are-not-utf-8`. No new option, no marketing.

### Gate

```bash
set -eo pipefail
npx cspell --no-progress docs/use/commands/branch.md docs/use/commands/tag.md docs/use/commands/checkout.md docs/use/commands/fetch.md docs/use/commands/clone.md docs/use/commands/push.md
npm run check:doc-coverage
npm run check:spelling
```

### Commit

`docs(refs): say on which hosts a command stores a ref name that is not UTF-8`

## Part 18 — Docs: ref primitives, remote, reflog, errors

### Context

Docs only. The same rule as part 17.

- `docs/use/primitives/resolve-ref.md` 32–44: the home of the rule; the section anchor `names-that-are-not-utf-8` stays.
- `docs/use/primitives/update-ref.md` 164–166
- `docs/use/primitives/internals.md` 157, 378 (names `hasLoosePath`: now `hasPath(fs, …)`, `assertLoosePaths(fs, …)`, `hasStorePath(fs, …)`, `assertStorePaths(fs, …)`; add `readWorkTreeDirectory`)
- `docs/use/errors.md` 49: add the two `operation: 'filesystem'` reasons, "the path holds a byte that is not UTF-8" and "the path is not the spelling of its bytes"
- `docs/use/commands/remote.md` 57, 108
- `docs/use/commands/reflog.md` 72

### TDD steps

1. No RED: prose only. GUARD: `check:spelling` and `check:doc-coverage` pass now and after.

### Gate

```bash
set -eo pipefail
npx cspell --no-progress docs/use/primitives/resolve-ref.md docs/use/primitives/update-ref.md docs/use/primitives/internals.md docs/use/errors.md docs/use/commands/remote.md docs/use/commands/reflog.md
npm run check:doc-coverage
npm run check:spelling
```

### Commit

`docs(primitives): say where a ref name that is not UTF-8 has a path`

## Part 19 — Docs: worktrees, submodules, links, the ledger and the API report

### Context

No `src/` delta. Last part, after every source line has moved.

- `docs/use/commands/worktree.md`: `path` and `id` hold an escape and may be passed back; `add` and `move` to such a path refuse on macOS; a hook, filter or merge driver does not start under such a directory.
- `docs/use/commands/submodule.md` 42 and `docs/use/primitives/walk-submodules.md` 21: a raw name is used where the adapter holds the byte, refused elsewhere.
- `docs/known-divergences.md`: remove 712 (raw submodule names) and 1043 (raw symbolic link targets). Reword 296 (work-tree entry names): the port exists now; `add .` throws `FILE_NOT_FOUND` on Linux.
  703 (commands that write no ref) stays, for macOS. 710 (hook arguments) stays. Add where a child process does not start under a raw directory while git runs it, if 710 does not cover it.
- `reports/api.json`: `npm run docs:json`; line numbers moved since part 8.

The backlog row, RULINGS and the changelog belong to the documentation phase, not to this part.

### TDD steps

1. No RED: prose and generated files. GUARD: `check:doc-typedoc` passes after the regeneration.
### Gate

```bash
set -eo pipefail
npx cspell --no-progress docs/use/commands/worktree.md docs/use/commands/submodule.md docs/use/primitives/walk-submodules.md docs/known-divergences.md
npm run check:doc-coverage
npm run check:doc-typedoc
npm run check:spelling
```

### Commit

`docs(worktree): say what a raw byte does in a worktree path, a submodule name and a link`

## Size caps — after part 19, by the orchestrator

From the worktree root, clean build (`rm -rf ./dist ./.wireit`, those two paths and nothing else), then `npm run check:size` and `npm run check:tarball`.
Used before this change: domain chunk 140.8 of 141.5 kB, browser bundle 403.9 of 404.5 kB; the tarball cap is 1646 KiB. A cap that is exceeded is raised to just above the
measure, in `.size-limit.json` or in `SIZE_CAP` of `tooling/verify-tarball.sh` (line 687, with its "Raised …" comment), in one commit:
`chore(size): raise the caps for paths that hold raw bytes`. None exceeded, no commit.

## For the validation phase

Mutation, one narrowed bucket at concurrency 1:

| File | Scope |
|---|---|
| src/adapters/node/fs-operations.ts | whole |
| src/application/primitives/internal/loose-ref-name.ts | whole |
| src/application/primitives/internal/read-work-tree-directory.ts | whole |
| src/adapters/node/node-file-system.ts | changed lines: `listEntries`, `listEntriesInOsOrder`, `toDirEntry`, the write guard |
| src/adapters/node/path-policy.ts | changed lines |
| src/index.node.ts | changed lines |
| src/application/commands/internal/prune-worktrees.ts | changed line |
| src/application/commands/worktree.ts | changed lines |
| src/adapters/node/node-hook-runner.ts, node-command-runner.ts | the refusals (not in the design's list: they came with the ruling) |
| src/application/primitives/internal/submodule-context.ts | `hasModulePath` |
| src/application/primitives/internal/alternate-chain.ts | the entry decoder |

Replay every timeout by hand and require a failed-test count. A survivor on a git-visible choice is probed against git before its kill test.

Lessons and the rows that carry them:

| Lesson | Row |
|---|---|
| 026, `readdir` is sorted and git reads the OS order | part 6, step 3 |
| 032, a ported walk answers every errno | part 6, step 4 |
| 083, a comment is no pin | every interop row; no "as git" in a comment without one |
| 093, a decoder change is followed to every length | part 14 (link length, hash header); part 15 keeps `add`'s cap on the byte length |
| 095, a loosened guard is tested on what it refused | parts 9, 10, 12, 13 (suites without the flag; the lone surrogate and the misspelling with it) |
| 096, a second read takes the route of the first | part 11, step 2 |
