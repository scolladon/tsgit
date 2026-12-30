# Plan — config writes take the lock

> Source: design doc `docs/design/config-lock.md` · Rulings R-1640 to R-1655
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

```
1 lock + turn ─> 2 wait ─> 3 the file ─> 4 fixtures ─> 5 the seven sites ─> 6 counts under the lock ─> 7 doubled keys
      ─> 8 remote ─> 9 submodule.sync ─> 10 .gitmodules ─> 11 add, init, deinit ─> 12 update ─> 13 branch sections, ledger, api
      ─> 14 push keys of a remote
```

Parts run in this order, on one working tree. Read the design section each part names before the first test.

| Requirement of the design | Parts |
|---|---|
| 1 no reported write lost | 1, 5 (concurrency rows), 6, 7, 13 |
| 2 held lock waited for, then refused | 2, 5 |
| 3 a refused command leaves what git leaves | 5, 7, 8, 9, 10, 11, 12, 13, 14 |
| 4 no lock of ours outlives a call | 1, 3 |
| 5 `Promise.all` on one object | 1, 5 |
| 6 `.gitmodules` through `.gitmodules.lock` | 10 |

## Rules for every part

- **RED before GREEN, one entry at a time.** Run each RED and see the named reason before writing its code. A `GUARD` passes already: write it, see it green, go on.
- **Titles** `describe('Given …')` > `describe('When …')` > `it('Then …')`. Body with `// Arrange`, `// Act`, `// Assert`. `sut` is the function under test, never its result. The test-pyramid audit checks this.
- Assert `error.data` fields, not the class alone. No duration is ever asserted.
- No ruling, requirement, part or backlog id in source, tests or commit messages. No suppression comment.
- Functions under 20 lines, no boolean parameter, no `any`, comments say why.
- An interop row runs git and tsgit on two copies of one fixture and compares them with each other, never with a constant. Rows under a held lock set `core.configLockTimeout` to `0` in both copies, except the one 300 ms row.
- git in tests runs through the helpers of test/integration/interop-helpers.ts (scrubbed `GIT_*`, signing off).
- `git diff` and `git show` need `--no-ext-diff`. Heavy commands run under `nice -n 19`. Never run `npm run validate`: the session does.
- A gate red on a file the part did not touch: report it, do not fix it.
- Bundle size caps are the session's.

## Facts shared by the parts

- Refusal under a held lock: `RESOURCE_LOCKED`, `resource: 'config'`, `path` = the lock file. No new error code. The only public change of this plan is that union member, plus calls that newly throw. Every new function below is **internal**: not in src/application/primitives/index.ts.
- git refuses a bad `core.configLockTimeout` (exit 128) also in the commands that go on under a held lock: `branch -d`, `submodule add`, `init`, `deinit`, `rm`. Pinned on git 2.56.1. So "warn and go on" never covers `CONFIG_BAD_NUMERIC_VALUE`, nor `OPERATION_ABORTED`.
- Memory file system: `writeUtf8` makes the parents, `writeExclusive` does not once the directory check of part 3 stands; `chmod` keeps no mode, so a mode is asserted through a spying `fs`.
- `Context` is `{ fs, session, layout, signal?, logger?, … }`; a variant is `{ ...ctx, fs: { ...ctx.fs, rename: … } }`.

## Part 1 — The lock, the turn and the error

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/domain/error.ts`: the `RESOURCE_LOCKED` member, `resource: 'index' | 'ref' | 'commit-graph' | 'sparse-checkout'`, gains `'config'`. Public type. Its message case prints the resource already; no switch changes (test/unit/domain/exhaustiveness.ts has the code). Existing message tests: test/unit/domain/error.test.ts near line 930.
- `src/application/primitives/atomic-write.ts`: `withLockFile`. Other callers, which must not change: write-split-commit-graph.ts, write-sparse-checkout.ts, ref-store.ts (three calls).
- `src/application/primitives/internal/config-lock.ts` (new)
- `test/unit/application/primitives/atomic-write.test.ts`: `describe('withLockFile')`, line 304
- `test/unit/application/primitives/internal/config-lock.test.ts` (new)
- `src/application/primitives/update-config-sections.ts`: `readConfigText` (a missing file gives an empty text) moves to config-lock.ts. This module re-exports it until part 5, so update-config.ts needs no edit here. config-lock.ts must import neither update-config module: that would be a cycle.

Today:

~~~ts
export async function withLockFile<T>(
  ctx: Context,
  path: string,
  onLocked: (lockPath: string) => TsgitError,
  body: (commit: (content: Uint8Array) => Promise<void>) => Promise<T>,
): Promise<T>;
~~~

After:

~~~ts
/** Creates the lock; `false` when another holder has it. Any other fault is thrown. */
export type CreateLock = (ctx: Context, lockPath: string) => Promise<boolean>;
export const tryCreateLock: CreateLock; // writeExclusive of zero bytes, FILE_EXISTS -> false

export async function withLockFile<T>(
  ctx, path, onLocked,
  body: (commit: (content: Uint8Array, mode?: number) => Promise<void>) => Promise<T>,
  createLock: CreateLock = tryCreateLock,
): Promise<T>;
// commit: fs.write(lock) -> fs.chmod(lock, mode) when a mode is given -> fs.rename(lock, path)

export interface ConfigEdit {
  readonly before: string;
  /** `undefined`: the edit had nothing to write, and the file was left alone. */
  readonly after: string | undefined;
}
export const editConfigFile = (
  ctx: Context,
  path: string,
  edit: (text: string) => string | undefined,
  settings: Context = ctx,
): Promise<ConfigEdit>;
~~~

In this part `editConfigFile` makes one attempt, on `path` as given, and leaves `settings` for part 2 (add the parameter there). Steps: take a turn, `withLockFile`, `readConfigText`, `edit`, `commit(encodeEscaped(after))` when `after` is defined, then `invalidateConfigCache(ctx)` (config-read.ts; it drops the scoped cache too). `encodeEscaped` is in src/domain/objects/encoding.ts: raw bytes must survive.

The turn: `WeakMap<Session, Map<string, Promise<unknown>>>`, keyed by `ctx.session` then path. A refused call does not stop the next one. The entry goes when the last call for its path ends. To test that the map ends empty, export a small `inTurn(queues, path, work)` that takes the map, and hand it one in the test.

Memory context: `createMemoryContext()` from src/adapters/memory/memory-adapter.js. Create the git directory with `ctx.fs.mkdir(ctx.layout.gitDir)`.

config-lock.ts carries the `@writes` header block that update-config.ts carries (surface `config`, kind `readback-only`, format `git-config-text`); run `npm run check:write-surfaces` once.

### TDD steps

1. RED `withLockFile`, given a mode: `chmod` gets the lock path and the mode, between `write` and `rename` — today `commit` ignores a second argument, no `chmod` call. GUARD: no mode, no `chmod`.
2. RED `withLockFile`, given a `createLock` that answers `false`: refuses through `onLocked`, body not run — today the parameter is ignored and the body runs. → GREEN: `CreateLock`, `tryCreateLock`.
3. RED `editConfigFile` (module missing): the text read under the lock reaches `edit`; the file holds what `edit` gave; the answer has `before` and `after`; no lock is left; raw bytes survive; a missing file reads as an empty text. RED: `edit` gives `undefined` → no `write` of the file, no rename, no lock left. → GREEN.
4. RED a held lock: `RESOURCE_LOCKED`, `resource` `'config'`, `path` the lock; config bytes and lock untouched. (Fails to compile, then by the missing `resource`.) → GREEN with `'config'` in the union.
5. RED, one test each: `edit` throws; `write` of the lock fails; `rename` fails. Lock removed, config intact, the first fault is the one thrown. The first run may pass thanks to `withLockFile`: then enter it as GUARD.
6. RED a value read through `readConfig` before the edit is read anew after it. Fails until the caches drop after the rename.
7. RED turns: two calls at once on one path both succeed, in call order; a refused call does not stop the next; two paths do not wait for each other (hold the first inside `writeExclusive`); the map is empty at the end, after a success and after a refusal. Fails: the second call meets the lock of the first. → GREEN `inTurn`.
8. REFACTOR: move `readConfigText`, re-exported from update-config-sections.ts. GUARD: both update-config suites stay green.

### Gate

`npx vitest run test/unit/application/primitives/atomic-write.test.ts test/unit/application/primitives/internal/config-lock.test.ts test/unit/domain/error.test.ts test/unit/application/primitives/update-config.test.ts test/unit/application/primitives/update-config-sections.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`feat(config): add a config edit that runs under the lock of its file`

## Part 2 — The wait

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Design section: "How long git waits". Files:
- `src/application/primitives/internal/config-lock.ts`: `editConfigFile` gains `settings: Context = ctx`; the waiter is a `CreateLock` that loops over `tryCreateLock`.
- `test/unit/application/primitives/internal/config-lock.test.ts`

Behaviour, pinned:

| Row | Result |
|---|---|
| `core.configLockTimeout` absent | 1000 ms |
| `0` | one attempt |
| `1k` | 1024 ms |
| negative | no limit |
| `abc`, empty, valueless, outside the C `int` range | `CONFIG_BAD_NUMERIC_VALUE`, key `core.configlocktimeout`, also with no lock held |
| held twice | the last value, over the merged scopes; an earlier bad one does not count |
| after attempt n | a wait of n squared ms, at most 1000, times 0.75 to 1.25 |
| fault other than `FILE_EXISTS` | thrown at once |

- Read: `getAllConfigValues({ ctx: settings, key })` (config-scoped-read.ts) gives `{ values: [{ value: string | null, scope }] }`, merged; take `.at(-1)`. Source of the error: `resolveConfigScopePath(settings, scope)`.
- Parse: follow `configInt` in internal/changed-paths-settings.ts: `parseGitInt`, then `GIT_C_INT_MIN` and `GIT_C_INT_MAX` (src/domain/config/config-ini.ts), then `configBadNumericValue(key, source, value, reason)` (src/domain/commands/error.ts).
- A `CONFIG_PARSE_ERROR` of that read means a malformed file: use the default, so that the edit reports the file in its own words.
- The local scope is not available when `layoutFailsAcceptance(settings.layout)` (internal/layout-verdict.ts), which is `init` over a standing config: read the key from the text of `path` with `parseIniSections` (config-read.ts) and `collectValues` (internal/config-key.ts).
- The wait counts from the call, not from the turn: take `Date.now()` before the turn. Every call tries at least once. A wait is not cut short at the limit: like git, look at the clock after a failed attempt, before the next wait.
- `ctx.signal`: aborted before or during a wait → `operationAborted()` (src/domain/error.ts), timer cleared, listener removed. `defaultDelay` in src/transport/with-retry.ts shows the shape; primitives may not import it.
- Named constants for 1000, 0.75, 0.5.
- Fake timers: `vi.useFakeTimers()` in the test, `vi.useRealTimers()` in `afterEach`; `vi.spyOn(Math, 'random')` fixes the factor. Advance with `vi.advanceTimersByTimeAsync`.

### TDD steps

1. RED a lock released during the wait: the call succeeds — today it refuses at once. RED a lock never released, no key: refused, not before 1000 ms of fake time, config and lock untouched. → GREEN loop with the default.
2. RED the schedule, timeout negative: with `Math.random` at 0, then close to 1, the delays handed to `setTimeout` (spied) are 0.75, then about 1.25, times 1, 4, 9 ms; the 40th is 1000 times the factor. → GREEN.
3. RED the timeout table, one row per test: `0`, `1k`, negative (still waiting after 60 s, then succeeds when released), last value wins, `abc` then `0`. RED bad values, no lock held: `abc`, empty, valueless, `3g`; full `data` asserted, nothing written. → GREEN.
4. RED `settings`: another context's key counts and the key of `ctx` does not. RED the layout that fails acceptance: `abc` in the file being written refuses. RED malformed file: the default is used and `edit` gets the text. → GREEN.
5. RED `FILE_EXISTS` only: `PERMISSION_DENIED` from `writeExclusive` is thrown after one attempt. RED abort: before the call's first wait, and during one; `OPERATION_ABORTED`, no lock made, no timer left (`vi.getTimerCount()` is 0). → GREEN.
6. RED three calls at once under a lock that stays: all refused within one timeout, not one after another; each made at least one attempt. → GREEN: the clock starts at the call.

### Gate

`npx vitest run test/unit/application/primitives/internal/config-lock.test.ts test/unit/application/primitives/atomic-write.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`feat(config): wait for a held config lock as long as git does`

## Part 3 — The file behind the path

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Design section: "The file". Files:
- `src/application/primitives/internal/config-lock.ts`
- `test/unit/application/primitives/internal/config-lock.test.ts`
- `src/repository.ts`: `computeConfigScopePaths(fs)`, line 66, feeds `wrapFsValidator`; it matches exact paths, so it must also hold `<path>.lock` for each scope path (use `lockSuffix` of path-layout.ts).
- `test/unit/repository/repository.test.ts`: the allowlist table near line 1520

Before the lock, the path is resolved:

| Path | Lock and rename go to |
|---|---|
| plain file, or missing file in a standing directory | the path |
| link, relative or chained, up to 5 | the target; the link stays |
| target written `l/../x`, where l is a link | resolved as the kernel does: the directory of each hop through `realPathOf(ctx, dir)` |
| dangling link | the target, created; `FILE_NOT_FOUND` when its directory is missing |
| more than 5 links | the 6th link itself, replaced by a file |
| loop | refused, nothing changed |
| missing directory | `FILE_NOT_FOUND`, nothing created |

- Helpers: `lstatIfPresent(fs, path)` (internal/fs-probes.ts), `realPathOf(ctx, absolute)` (internal/real-path.ts), `gitPathSyntaxOf(ctx).isAbsolute` (internal/git-path-syntax.ts), `ctx.fs.readlink`, `dirname` (src/domain/error.ts).
- Look for the directory with `lstat`, not `exists`: `exists` answers for files only on OPFS. The browser adapter's `lstat` is its `stat`, its `chmod` does nothing.
- A loop needs no code of its own: after 5 hops the read of the file fails.
- Mode: `ctx.fs.stat(path)` on the path **given**, which follows links, masked with `0o7777`. Not the `lstat` of the resolved file: with more than 5 links that is a link, and git copies the mode of what it opened. No file, no `chmod`.
- The turn stays keyed by the path given. Two spellings of one file meet at the lock.

### TDD steps

1. RED a link; a chain of 5; a relative one; `l/../x`: the target holds the new text, the link stands, the lock stood next to the target (spy on `writeExclusive`). Today the rename replaces the link. → GREEN.
2. RED 6 links: the 6th is a file now, the first 5 stand, the old target is untouched. RED a loop: refused, no lock left. → GREEN by the hop limit.
3. RED a dangling link: target created. RED a dangling link into a missing directory, and a plain path in a missing directory: `FILE_NOT_FOUND`, and `exists` of the directory stays false. → GREEN.
4. RED the mode: `stat` answers `0o100640` → `chmod(lock, 0o640)`; new file → no `chmod`; 6 links → the mode of the final target. RED `chmod` fails: lock removed, config intact. → GREEN.
5. RED `openRepository` allowlist: each scope path followed by `.lock` is admitted (extend the table); a path that is neither is still refused (GUARD). → GREEN.

### Gate

`npx vitest run test/unit/application/primitives/internal/config-lock.test.ts test/unit/repository/repository.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`feat(config): follow a linked config and keep its mode when it is rewritten`

## Part 4 — Test fixtures ready for a lock and a rename

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Test files only, no change in src. Part 5 makes a config write need its directory and end in a rename; 41 unit tests stand on neither. This part changes the fixtures so that they hold before and after.

- `test/unit/application/primitives/update-config.test.ts` (about 26): `updateCoreConfig` over a missing config, lines 434–568; `setConfigEntry` I/O, 4056–4158; `unset` and `unsetAll` of an absent key, 4229 and 4308; section rename and removal, 4347–4497, 4713, 4873; empty section names, 5274; `updateScopedConfigEntries`, about 5420; `updateConfigFileEntries`, 5464; raw bytes, 5495
- `test/unit/application/primitives/commondir-writes.test.ts` (2)
- `test/unit/application/commands/submodule-write.test.ts` (4): `countingFiles`, line 3142, counts `write`
- `test/unit/application/commands/sparse-checkout.test.ts` (1): `spyConfigWrites`, line 132
- `test/unit/application/commands/internal/config-batch.test.ts` (6): `noting(fault)` records `write` calls and faults every one

Two edits, and no other:
1. The context is made with its git directory: `await ctx.fs.mkdir(ctx.layout.gitDir)`, and the common directory or the scope's directory where the test writes there.
2. A helper that counts or faults config writes takes a `write` or `writeUtf8` on the config **or** a `rename` onto it as one write, and ignores the `.lock` path.

Do not weaken an assertion. "No I/O" tests on an absent key keep saying that the config is not written.

### TDD steps

1. GUARD each suite, before the edit: green.
2. Edit one suite at a time, then run it. GUARD: still green, for nothing in src changed.
3. Read each counter once more: a rename onto the config counts as one write, a write of the `.lock` path as none. No test of a test helper.

### Gate

`npx vitest run test/unit/application/primitives/update-config.test.ts test/unit/application/primitives/commondir-writes.test.ts test/unit/application/commands/submodule-write.test.ts test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/internal/config-batch.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`test(config): give the config fixtures a git directory and count renames`

## Part 5 — Every config writer goes through the lock

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/primitives/update-config.ts`: `updateConfigFileEntries(ctx, path, entries)` line 180; `updateConfigOperations(ctx, ops)` line 318; `readModifyWriteScopedConfig(ctx, scope, transform)`, behind `setConfigEntry`; `unsetConfigEntry`; `unsetAllConfigEntries`
- `src/application/primitives/update-config-sections.ts`: `renameConfigSection`, `removeConfigSection`
- `src/application/primitives/internal/config-lock.ts`: `readConfigText` becomes private, and its re-export goes, when no site uses it
- `test/unit/application/primitives/update-config.test.ts`
- `test/unit/application/primitives/update-config-sections.test.ts`
- `test/integration/config-lock-interop.test.ts` (new)

Each site becomes one `editConfigFile(ctx, path, (text) => …)`. The checks of key, value and section name stay before it. Inside the edit: `parseIniSectionsForWrite(text, path)`, then the text function. The write, the two invalidations and two equivalence comments beside them go.

- `updateConfigOperations(ctx, ops, settings: Context = ctx)`: internal, passes `settings` on.
- `unsetConfigEntry`, `unsetAllConfigEntries`: absent key → `undefined` from the edit. The lock is taken all the same, so a held lock refuses. Correct the "no I/O" in their comments: no write.
- `renameConfigSection`, `removeConfigSection`, absent section: git rewrites the file, or creates it empty, and only then refuses. So the edit gives the text back, and `CONFIG_SECTION_NOT_FOUND` is thrown after `editConfigFile` answers, from `before`.

Order of the faults with a lock held: key or section name; malformed config; bad timeout; lock; count or absent section. The commands' gate `assertAcceptedRepository` reads the whole config first, so a malformed one refuses there.

New interop suite. Header block as in test/integration/branch-tracking-interop.test.ts: `@proves`, surface `config`, bucket `cross-tool-interop`, `unique`, interopSurface `config`. Helpers: `runGit`, `tryRunGitWithExit`, `GIT_AVAILABLE` of interop-helpers.ts; `trackedContexts(createNodeContext)` of repository-lifecycle.ts. Mode, link and read-only rows skip Windows; the read-only directory row also skips root, as `HONOURS_DIRECTORY_MODE` in raw-worktree-path-interop.test.ts. Compare: refused or not, config bytes, mode, whether the link stands, whether a `.lock` is left.

### TDD steps

1. RED unit, one per function, a held lock and a timeout of 0: `setConfigEntry`, `updateConfigEntries`, `updateConfigOperations`, `unsetConfigEntry` (key present, key absent), `unsetAllConfigEntries` (same), `renameConfigSection`, `removeConfigSection` → `RESOURCE_LOCKED`, bytes untouched. Today all write or return. → GREEN, one site at a time.
2. RED unit: `updateConfigOperations` with `settings`: the other context's timeout counts. → GREEN.
3. RED unit: rename and removal of an absent section over a missing config: file created empty, then the refusal. Today nothing is created. → GREEN. Existing tests that say "untouched" for a **present** file keep their bytes.
4. RED interop, wait: held, timeout 300, refused by both; held then released during the wait, both succeed; `abc`, empty, valueless with no lock held, both refuse, a read still answers; last value wins; key in `config.worktree`; a lock that is 25 years old, a directory, a dangling link: held, left alone.
5. RED interop, order, lock held: invalid key; invalid new section name; malformed config; bad timeout; `set` and `unset` of a doubled key; `unset`, `unsetAll` of an absent key; rename and removal of an absent section. The doubled `set` and the absent `unset` through `config.set` and `config.unset` wait for part 6: write them there.
6. RED interop, file: link relative, chained, through `l/../x`; dangling; dangling into a missing directory; 5 and 6 links; loop; modes 600, 664, 640, 755, 444; read-only directory; missing directory; `set` of the same value; `unset` of an absent key; rename and removal of an absent section, config present and missing. One tsgit row without a git match: a link past the repository roots → `PERMISSION_DENIED`, target untouched.
7. RED interop, concurrency: 40 `config.set` with `Promise.all` on one object, all kept; the same with a timeout of 0; 40 over two objects; a run of `gitAsync` config writes beside a run of tsgit ones, where every write either tool reports is in the file at the end.

### Gate

`npx vitest run test/unit/application/primitives/update-config.test.ts test/unit/application/primitives/update-config-sections.test.ts test/unit/application/primitives/internal/config-lock.test.ts test/integration/config-lock-interop.test.ts test/integration/config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

Then, once, the whole unit suite: `nice -n 19 npx vitest run --project unit`. Suites at risk: remote, branch, submodule, sparse-checkout, clone, init, fetch-missing, worktree.

### Commit

`fix(config)!: take the config lock for every config write, as git does`

## Part 6 — `config.set` and `config.unset` count under the lock

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/config.ts`: `configSet`, `configUnset`, `configUnsetAll`, which read through `getAllConfigValues` before they write
- `src/application/primitives/update-config.ts`
- `test/unit/application/commands/config.test.ts`: tests at 240, 279, 306, 325, 339, 358, 412 are the guards
- `test/unit/application/primitives/update-config.test.ts`
- `test/integration/config-lock-interop.test.ts`

New, internal, exported from update-config.ts and not from the index barrel:

~~~ts
/** Removes the values of `key` and answers them; none when the key was absent. */
export const removeConfigValues = (input: {
  readonly ctx: Context;
  readonly key: string;
  readonly scope?: ConfigScope;
  /** What a key held several times gets. */
  readonly several: 'refuse' | 'remove';
  /** The repository whose lock timeout counts. */
  readonly settings?: Context;
}): Promise<ReadonlyArray<string | null>>;
~~~

- `unsetConfigEntry` and `unsetAllConfigEntries` stay `Promise<void>` and call it with `'refuse'` and `'remove'`.
- `setConfigEntry` counts with `collectValues(sections, parsed)` inside the edit; more than one → `configMultipleValues(key, count, 'overwrite', scope)`. This is a public function that newly throws.
- `configSet` only gates and calls. `configUnset` maps the answer to `removed` and `previousValue` (`null` for a valueless entry). `configUnsetAll` gives its length.
- The two equivalence comments in config.ts go with their guards, and the unused imports too.

### TDD steps

1. RED `setConfigEntry` over a doubled key: `CONFIG_MULTIPLE_VALUES`, count 2, `requested` `'overwrite'`, `scope` `'local'`, bytes untouched. Today the first value is replaced. → GREEN.
2. RED `removeConfigValues`: one value, a valueless one, several with each word, none; `settings`. Module function missing. → GREEN, and the two public functions over it.
3. RED `configSet`, lock held, doubled key: `RESOURCE_LOCKED`, today `CONFIG_MULTIPLE_VALUES`. RED `configUnset` and `configUnsetAll`, lock held, absent key: `RESOURCE_LOCKED`, today they return. → GREEN: the reads before the lock go. GUARD: the seven tests above.
4. RED unit: a value written between the call and the lock is the `previousValue` answered. Hold the lock, start `configUnset` with real timers and a timeout of 1000, change the file, release. → GREEN by step 3; enter as GUARD if already green.
5. RED interop, the rows part 5 left: `config.set` and `config.unset` of a doubled key, `config.unset` and `config.unsetAll` of an absent key, lock held.

### Gate

`npx vitest run test/unit/application/commands/config.test.ts test/unit/application/primitives/update-config.test.ts test/integration/config-lock-interop.test.ts test/integration/config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(config)!: count the values of a key under the lock that guards the write`

## Part 7 — A key that holds several values is not overwritten

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Design section: "Keys that hold several values". Files:
- `src/application/primitives/update-config.ts`: `ConfigOperation`, `updateConfigOperations`, `updateConfigFileEntries`
- `test/unit/application/primitives/update-config.test.ts`
- `src/application/commands/internal/branch-tracking.ts`: `installUpstream`, line 226
- `test/unit/application/commands/branch-tracking.test.ts`: `seed(extraConfig)`, `branchSection`, `warnings`, `refusalOf`
- `test/integration/branch-tracking-interop.test.ts`: `ROWS`, `REFUSALS`, `caseRepo(slug, config)`, `branchConfig`
- `test/integration/config-lock-interop.test.ts`

Rule: the operations run one after the other, as git writes them one by one.

~~~ts
| { kind: 'set'; …; /** A key held several times is left as it stands, with a warning, instead of refused. */ whenDoubled?: 'keep' }
| { kind: 'removeEntry'; …; whenDoubled?: 'keep' }
~~~

- A `set` on a key held more than once refuses: `configMultipleValues(qualified, count, 'overwrite')`, no scope. What the operations before it changed **is written**; those after it are not. When it is the first one, the file is left alone.
- `whenDoubled: 'keep'`: text unchanged, count noted, `ctx.logger?.warn?.('config key holds several values and is left as it stands', { key, count })` after the write.
- A plain `removeEntry` still removes every value.
- So a pure fold gives `{ text, kept, refusal }`; the edit gives `text`, and the refusal is thrown after `editConfigFile` answers.
- `updateConfigFileEntries` maps its entries to `set` operations and uses the same fold.
- Count with `collectValues(parseIniSections(text, path), { section, subsection, name })`, section and name in lower case; `qualifyKey` (internal/config-key.ts) gives the name.
- `applyConfigOpInText` and `setConfigEntryInText` are public and keep their behaviour.

`installUpstream` marks `remote` (set), `merge` (removeEntry) and `rebase` (set) with `'keep'`. The new `merge` lines are appended either way: git keeps both old values and adds the new one.

Pinned on git 2.56.1: `rebase` doubled under `branch.autoSetupRebase=always` → exit 0, a warning, both kept, `remote` and `merge` written.

Between this part and part 11, `submodule.init` and `add` refuse on a doubled key where git goes on. That is expected.

### TDD steps

1. RED `updateConfigOperations`: a doubled `set` first → refused, bytes untouched; after another `set` → refused, that one written, a third one not. Today the first value is replaced. RED the same for `updateConfigFileEntries`. → GREEN fold.
2. RED `whenDoubled: 'keep'` on `set` and on `removeEntry`: unchanged, one warning with key and count, the next operation written. GUARD a plain `removeEntry` of a doubled key removes both. → GREEN.
3. RED `branchCreate`, `branch.z.remote` twice; `merge` twice; `rebase` twice: the section as git leaves it, one warning each. → GREEN in `installUpstream`.
4. RED interop in the branch suite, the same three rows, `branch.z.*` compared with git's. `checkout` with `createBranch` over a doubled `merge`.
5. RED interop in the config suite: `remote.setUrl` for url and for push; `remote.rename` with `branch.main.remote` doubled (section renamed, both values kept); `init` over `core.bare` twice, with and without the other keys, and over `core.filemode` twice (git writes the keys before it).

### Gate

`npx vitest run test/unit/application/primitives/update-config.test.ts test/unit/application/commands/branch-tracking.test.ts test/integration/branch-tracking-interop.test.ts test/integration/config-lock-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

Then, once: `nice -n 19 npx vitest run --project unit`. Suites at risk: remote, init, clone, submodule-write, sparse-checkout.

### Commit

`fix(config)!: refuse to overwrite a key that holds several values, as git does`

## Part 8 — `remote.remove` writes in git's order

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/remote.ts`: `remoteRemove`, line 213, and `removeConfigOperations(name, referrers)`
- `test/unit/application/commands/remote.test.ts`: `describe` of the removal, lines 736–1130; `seed(ctx, content)`; `recordBatches`
- `test/integration/config-lock-interop.test.ts`
- `test/integration/promisor-lazy-fetch-interop.test.ts`: `partialClone(name, deadUrl, originUrl)`, `backendTransport(root)`, `objectsOf`, `recordedFilters`

Today: `deleteRefs`, then one `updateConfigOperations` with the section and the branch keys. After, three steps:

1. the `remote` and `merge` keys of each referrer, only when there is a referrer, each `removeEntry` with `whenDoubled: 'keep'`;
2. `deleteRefs(ctx, trackingRefs, { noDeref: true, reflogMessage: REMOTE_REMOVE_REFLOG })`;
3. `removeSection` of the remote.

| Lock held | git leaves |
|---|---|
| a branch tracks the remote | nothing changed |
| no branch tracks it | tracking refs gone, section kept |

Pinned on git 2.56.1: `branch.main.merge` or `branch.main.remote` held twice → `remote rm` exits 0 with a warning, both values kept, refs and section gone.

The comment above `deleteRefs` in `remoteRemove` describes the old order: rewrite it.

### TDD steps

1. RED unit, lock held, timeout 0, a referrer: refused, refs still there. Today they are gone. GUARD: no referrer, refs gone, section kept. → GREEN.
2. RED unit: `merge` held twice → both kept, a warning, the section and the refs gone; `remote` held twice, the same. Today both go. → GREEN.
3. GUARD the whole removal block, `clearedBranches` included.
4. GUARD interop, lock held: `remote.add`, `remote.rename`, `remote.setUrl`; `init` over a held lock. RED interop: `remote.remove`, both rows of the table, refs and config compared; the two doubled rows.
5. GUARD interop, promisor suite: lock held on both clones, the filter not recorded yet: git's lazy fetch and `fetchMissing` both refuse, no object is added.

### Gate

`npx vitest run test/unit/application/commands/remote.test.ts test/integration/config-lock-interop.test.ts test/integration/promisor-lazy-fetch-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(remote): clear the branch keys before the tracking refs when a remote goes`

## Part 9 — `submodule.sync` settles the superproject first

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/internal/submodule-sync.ts`: `syncSubmoduleRemote`, `syncSelected`, `SyncRun`, `syncLevel`
- `test/unit/application/commands/submodule-write.test.ts`: "one write of the config for a run", lines 3169–3218, with `countingFiles`
- `test/integration/submodule-init-sync-deinit-interop.test.ts`: `freshClone()`, `submoduleSections(dir)`, `moduleConfigOf(dir)`, `stateOf`, `sectionsOf`

Today the batch (`ConfigBatch` of config-batch.ts: `add`, `flush`) is flushed before a module write only when the module shares the superproject's config. git writes the superproject's url, then the module's, one submodule at a time.

After:
- The batch is flushed before the **first** module write of a level, and still when the module shares the config. A run with checkouts writes the superproject's config twice, not once per submodule.
- In `syncSelected`, right after `batch.add`: when `submodule.<name>.url` is held more than once in the local scope (`getAllConfigValues({ ctx, key, scope: 'local' })`), flush at once. It refuses there, with what came before written. git stops at that submodule, checked out or not, and touches no later module.
- `updateConfigOperations(atPrivateConfig(child), ops, ctx)`: the superproject's `core.configLockTimeout` counts, not the module's.

| Row | git leaves |
|---|---|
| superproject's config locked | no url written, in no module |
| module's config locked | the superproject's url is written, the module's is not |
| superproject's url of b doubled, a before b | a synced in both places, b's module url not changed, exit 128 |
| module's `remote.origin.url` doubled | exit 128, both values kept, the superproject's url written |
| `abc` as timeout in the module's own config | no effect |

### TDD steps

1. RED unit, superproject locked, two checkouts: refused, both module configs untouched. Today the first module is written. → GREEN flush before the first module write; correct the count in the "one write" test to two for a run with checkouts, one without (say why in its title).
2. RED unit, url of b doubled, a and b checked out: a synced in both places, module b untouched. RED the same with b not checked out and c after it: module c untouched. → GREEN flush on a doubled url.
3. RED unit, module's config holds `core.configLockTimeout = abc`: sync succeeds. RED module locked, superproject's timeout 0, no key in the module: refused without a wait. → GREEN `settings`.
4. RED interop, the five rows above.
5. GUARD a module that shares the superproject's config: existing test.

### Gate

`npx vitest run test/unit/application/commands/submodule-write.test.ts test/unit/application/commands/internal/config-batch.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(submodule): write the superproject config before the first module in sync`

## Part 10 — `.gitmodules` is edited under its lock

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/internal/submodule-add.ts`: `writeGitmodulesEntry(ctx, workDir, { name, path, rawUrl, branch })`, line 198
- `src/application/commands/rm.ts`: `dropGitmodulesSections(ctx, workDir, gitlinks, { text, rows })`, line 319
- `src/application/primitives/internal/config-fault.ts` (new, internal)
- `test/unit/application/commands/submodule-add.test.ts`: `seedSuper`, `withTransport`
- `test/unit/application/commands/rm.test.ts`: `withStagedGitmodules(text)`, `indexIdOf`, `blobIdOf`, near line 1955
- `test/integration/submodule-init-sync-deinit-interop.test.ts`: it already drives `submoduleAdd` through `backendTransport(base)`, git through `url.<base>.insteadOf`; the add and rm rows go here

~~~ts
/** Runs a config write git goes on without; its fault is logged. An abort and a bad lock timeout still refuse. */
export const warnPastConfigFault = async <T>(
  ctx: Context,
  message: string,
  write: () => Promise<T>,
): Promise<T | undefined>;
// a TsgitError other than OPERATION_ABORTED and CONFIG_BAD_NUMERIC_VALUE -> ctx.logger?.warn?.(message, { error })
~~~

- `writeGitmodulesEntry` → `editConfigFile(ctx, file, (text) => ordered.reduce(applyConfigOpInText, text))`. Strict: under a held `.gitmodules.lock`, `add` refuses with the module cloned, the url registered, the gitlink staged and `.gitmodules` as it was.
- `dropGitmodulesSections` edits the text it reads **under the lock**, inside `warnPastConfigFault`. The rows read earlier still say which sections go. A refused edit → `undefined`, so nothing is staged, and `rm` succeeds with a warning. The blob comes from `after`.
- `.gitmodules` that is a link: the edit now follows it, and the entry staged would be a regular file. git exits 128, `invalid path '.gitmodules'`, with the directory gone, the target edited and the index untouched. So after the edit, when `lstat` says link: `indexPathRulesOf(ctx).validateIndexPath(GITMODULES_FILE, NO_PARSER_OFFSET, FILE_MODE.SYMLINK)`, which refuses. submodule-add.ts shows the imports, in `stageGitlink`.

### TDD steps

1. RED `submoduleAdd`, `.gitmodules.lock` held, timeout 0: `RESOURCE_LOCKED` with the path of that lock; gitlink staged, `.gitmodules` unchanged, url registered. Today it writes. → GREEN.
2. RED `rm`, `.gitmodules.lock` held: returns, one warning with the error, the entry of `.gitmodules` as before, the submodule gone. Today it edits. → GREEN with `warnPastConfigFault`.
3. RED `rm`, timeout `abc`: refuses `CONFIG_BAD_NUMERIC_VALUE`. RED `rm` with a signal aborted during the wait: `OPERATION_ABORTED`. RED a fault that is not a `TsgitError` is thrown. → GREEN.
4. RED `rm`, a section added to `.gitmodules` after the first read and before the lock stays in the file and in the blob (change the file from a wrapped `rmRecursive`). Today it is lost. → GREEN: the text comes from the edit.
5. RED `rm`, `.gitmodules` an untracked link: refused, index untouched. Today `PERMISSION_DENIED`, target not edited. → GREEN.
6. RED interop: `add` and `rm` under a held `.gitmodules.lock`; `rm` with an untracked link; `add` with an untracked link (git: target edited, gitlink staged, exit 128). `add` with a **tracked** link: git succeeds and keeps mode 120000. If tsgit's `add` of an unchanged tracked link refuses, leave that row out and report it.

### Gate

`npx vitest run test/unit/application/commands/submodule-add.test.ts test/unit/application/commands/rm.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(submodule)!: edit .gitmodules under its lock in add and rm`

## Part 11 — `submodule.add`, `init` and `deinit` go on where git does

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/internal/submodule-add.ts`: `registerUrl`, line 336 (keep its line-feed return), `registerActive`, line 342
- `src/application/commands/internal/submodule-init.ts`: `registerSubmodule`, `writeRegistration`, `registerEach`, `initSubmodules`
- `src/application/commands/internal/submodule-deinit.ts`: `forgetWorkTree(child)`, `clearWorktree(ctx, dir, child)`, `unregister(ctx, name)`
- `test/unit/application/commands/submodule-add.test.ts`
- `test/unit/application/commands/submodule-write.test.ts`
- `test/integration/submodule-init-sync-deinit-interop.test.ts`

`warnPastConfigFault(ctx, message, write)` is in src/application/primitives/internal/config-fault.ts (part 10).

| Row | git | After |
|---|---|---|
| `add`, config locked | exit 0, gitlink and `.gitmodules` staged, url and `active` not written | returns, a warning each |
| `add`, url held twice | exit 0, both kept, `active` written | returns, a warning |
| `init`, url to write, locked | nothing registered | refused |
| `init`, only `active` to write, locked | exit 0 | returns, a warning |
| `init`, `active` held twice | exit 0, both kept, url written | returns, a warning |
| `deinit`, config locked | exit 0, cleared, module's `core.worktree` unset, section kept | returns, a warning |
| `deinit`, module locked | exit 0, section gone, `core.worktree` kept | returns, a warning |
| any of them, timeout `abc` | exit 128 | refused |

- `registerUrl`, `registerActive`, `unregister`: the write inside `warnPastConfigFault`. The read in front of it stays outside.
- `init`: the `active` operation takes `whenDoubled: 'keep'`. `registerSubmodule` also tells whether it queued a url or an update mode. When none did, `initSubmodules` runs `warnPastConfigFault(ctx, …, batch.flush)` inside the `inConfigBatch` callback: `flush` empties the batch, so the last flush has nothing to do. Otherwise nothing changes. Never return that extra field to the caller.
- `forgetWorkTree(ctx, child)`: `removeConfigValues({ ctx: child, key: 'core.worktree', scope: 'local', several: 'refuse', settings: ctx })` inside `warnPastConfigFault(ctx, …)`. Today it swallows every `TsgitError` in silence.
- `checkoutTrackingBranch(child)` in `add` stays strict and keeps the module's own settings.

### TDD steps

1. RED `add`, config locked, timeout 0: returns; two warnings; index holds the gitlink and `.gitmodules`. Today, since part 5, it refuses. RED `add` over a doubled url. RED `add`, timeout `abc`: refused. → GREEN.
2. RED `init`, only `active` to write, locked: returns, a warning. GUARD `init` with a url to write: refused, nothing registered. RED `active` doubled: both kept, url written, a warning. → GREEN.
3. RED `deinit`, config locked: returns, directory empty, section kept, a warning. RED module locked: a warning is logged (today silence), section gone. RED `core.worktree` doubled in the module: a warning, both kept. → GREEN.
4. RED `deinit`, the module's own timeout is `abc`: no effect. RED the superproject's is `abc`: refused. → GREEN `settings`.
5. RED interop, the eight rows of the table, `abc` once per command.

### Gate

`npx vitest run test/unit/application/commands/submodule-add.test.ts test/unit/application/commands/submodule-write.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(submodule): go on with a warning when git does over a locked config`

## Part 12 — `submodule.update` over a locked module

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/internal/submodule-absorb.ts`: `connectWorkTreeAndGitDir`, line 252
- `src/application/commands/internal/submodule-checkout.ts`: `recordWorkTree(child)`, line 27
- `src/application/commands/internal/submodule-update.ts`: `reconnectModule`, line 135; `updateOne`, line 257
- `test/unit/application/commands/submodule-update.test.ts`: `seedCheckedOut(path)`, `gitfileOf`, `moduleDirOf`, `refusalOf`; the "checks out where .git is missing" block, line 1550
- `test/unit/application/commands/internal/submodule-checkout.test.ts`: `describe('recordWorkTree')`, line 289; `childConfigured`, `childRecording`, `configOf`
- `test/integration/submodule-init-sync-deinit-interop.test.ts`

Today:

~~~ts
connectWorkTreeAndGitDir(ctx, path, moduleDir, writePointer: PointerWriter = writeInCheckout): Promise<Context>
recordWorkTree(child: Context): Promise<void>
~~~

After:

~~~ts
interface ConnectOptions {
  readonly writePointer?: PointerWriter;
  /** What a fault of the `core.worktree` write does; the gitfile's own faults always refuse. */
  readonly configFault?: 'refuse' | 'warn';
}
connectWorkTreeAndGitDir(ctx, path, moduleDir, options: ConnectOptions = {}): Promise<Context>
recordWorkTree(child: Context, settings: Context): Promise<void>
~~~

- Both pass the superproject as `settings` to `updateConfigOperations(child, ops, settings)`.
- Only `reconnectModule` asks for `'warn'`, through `warnPastConfigFault` (src/application/primitives/internal/config-fault.ts). The two callers in submodule-absorb.ts (the one near line 305 hands its pointer writer over in the options) and the one in submodule-clone.ts stay strict; the last needs no edit.
- `recordWorkTree`: the return on an equal value goes. git rewrites a recorded `core.worktree` even when it is right, and so refuses under a lock and on a doubled key. An unset one stays unset, and takes no lock.

Pinned on git 2.56.1:

| `submodule update`, module's config locked | git |
|---|---|
| `core.worktree` recorded, right or wrong | exit 128 |
| emptied path, `core.worktree` unset (after a deinit) | exit 0, checked out, not written |
| emptied path, `core.worktree` recorded | exit 128 |
| no lock, `core.worktree` doubled | exit 128, both kept |

### TDD steps

1. RED `recordWorkTree`, value already right: the file is rewritten, `\tworktree = <path>` (the test at line 307 says "nothing is written": change its title and its expectation). RED lock held, right value: `RESOURCE_LOCKED`. GUARD unset: byte for byte, also under a lock. → GREEN.
2. RED `recordWorkTree`, `settings`: the superproject's timeout counts, `abc` in the module does not. → GREEN.
3. RED `submoduleUpdate`, emptied path, no `core.worktree`, module locked: returns, checked out, a warning. Today it refuses. RED the same with the key recorded: refused. → GREEN `configFault`.
4. RED the gitfile that cannot be written still refuses under `'warn'` (GUARD if green at once).
5. RED interop, the four rows. A doubled one with both values right.

### Gate

`npx vitest run test/unit/application/commands/submodule-update.test.ts test/unit/application/commands/internal/submodule-checkout.test.ts test/unit/application/commands/internal/submodule-absorb.test.ts test/unit/application/commands/submodule-write.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(submodule)!: rewrite core.worktree on update and wait for its lock as git does`

## Part 13 — Branch sections, the ledger, the API report

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Design section: "Branch sections". Files:
- `src/application/commands/branch.ts`: `branchDelete`, line 291; `branchRename`, line 346
- `test/unit/application/commands/branch.test.ts`
- `test/integration/branch-tracking-interop.test.ts`
- `test/integration/sparse-checkout-worktree-config-interop.test.ts`: `bothSides`, `gitConfig`, `WRITE_ROWS`, `expectSameState`
- `docs/known-divergences.md`
- `reports/api.json`: generated, last step, by `npm run docs:json`

- Delete: after `updateRef`, `{ kind: 'removeSection', section: 'branch', subsection }` inside `warnPastConfigFault` (src/application/primitives/internal/config-fault.ts). `subsection` is the full name without its refs/heads/ prefix (`HEADS_PREFIX`).
- Rename: after `renameOntoItself` or `renameBranch`, `{ kind: 'renameSection', section: 'branch', from, to }`, strict, also when from and to are equal: git rewrites the file with the same text.
- Both operations take every block of that name, leave `[branch "tr.y"]` alone, and are no fault when there is none. The write happens in every case.

| Row | git |
|---|---|
| delete, two `[branch "tr"]` blocks and one `[branch "tr.y"]` | both go, the third stays |
| rename, same config | both renamed; no section → no fault |
| rename with force onto a branch that has a section | both blocks stand under the new name |
| rename onto itself | same bytes |
| lock held, delete | exit 0, a warning, branch gone, section kept |
| lock held, rename, onto itself too | refused, branch renamed, section kept |
| timeout `abc`, delete | exit 128, branch gone |
| lock held, `branch.create` with tracking; `worktree.add` with a new tracking branch | refused, branch created, no tracking |
| lock held, `checkout` with `createBranch`, and by guess | refused, branch created, index and work tree switched, `HEAD` not moved |

Sparse rows, which need no code:

| Row | git |
|---|---|
| first `set`, config locked | nothing written |
| first `set`, `config.worktree` locked | only `extensions.worktreeConfig` written |
| `set` in the same mode, `add`, `reapply`, `config.worktree` locked | exit 0 |
| `set` in the other mode, `disable`, `config.worktree` locked | patterns and mode kept |
| `core.sparseCheckout` doubled, `set` in the other mode | exit 1, unchanged |
| `extensions.worktreeConfig` twice `false`, first `set` | exit 1, unchanged |

Ledger, docs/known-divergences.md. A row carries the proof it was filed with, as the rows around it:
- Remove the row "(config writes over several values)", near line 1099, with its block.
- "(init over a config without `HEAD`)", near line 1318: a key held twice, `core.bare`, `core.filemode` or the format, is refused now; keep what still differs. Run the block's cases again first.
- Add: `core.sharedRepository` is read nowhere, so a new config file gets 644 where git gives 664.
- Add: the global and system files are past the roots of the Node adapter: a write there throws `PERMISSION_DENIED`, a read answers empty, so `core.configLockTimeout` set there has no effect. Produce the proof in a throwaway directory.

The pages under docs/use and docs/understand belong to the documentation phase.

### TDD steps

1. RED `branchDelete`: the section is gone, `[branch "tr.y"]` and the rest stay byte for byte; two blocks go. Today they stay. GUARD no section: returns. → GREEN.
2. RED `branchDelete`, lock held, timeout 0: returns, one warning, branch gone. RED timeout `abc`: refused, branch gone. → GREEN by the helper.
3. RED `branchRename`: section renamed; two blocks; force onto a branch with a section. RED lock held: `RESOURCE_LOCKED`, branch renamed; onto itself, the same. → GREEN.
4. RED interop, branch suite, the first seven rows. GUARD interop, the last two.
5. GUARD interop, sparse suite, its six rows.
6. The ledger, then `npm run docs:json`.

### Gate

`npx vitest run test/unit/application/commands/branch.test.ts test/integration/branch-tracking-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

Then, once: `nice -n 19 npx vitest run --project unit`. Suites at risk: branch-delete-peel, branch-tracking, checkout, worktree.

### Commit

`fix(branch)!: move or drop the config section of a branch renamed or deleted`

## Part 14 — A renamed or removed remote takes the push keys with it

### Context

Read "Rules for every part" and "Facts shared by the parts" at the top of this plan first. The three that turn gates red: RED first, one at a time; Given / When / Then titles at their own `describe` level, with `sut` the function under test and never its result; no ruling, part or backlog id in source or tests.

Files:
- `src/application/commands/remote.ts`: `remoteRemove`, `removeConfigOperations`, `remoteRename`, `renameValueOperations`, `renameTrackingRefs`
- `test/unit/application/commands/remote.test.ts`
- `test/integration/config-lock-interop.test.ts`

Today no command touches `branch.<name>.pushRemote` or `remote.pushDefault`, so `push` then aims at a remote that is gone. `ParsedConfig` already holds both: `config.branch.get(b).pushRemote` and `config.remotePushDefault`. And `remoteRename` moves the refs before it writes the values, where git writes the values between the preparation of the ref transaction and its commit.

git's order, pinned on 2.56.1:

~~~
remove  branch keys (remote + merge where remote matches, pushRemote where it matches) -> refs -> section -> remote.pushDefault
rename  section -> refs prepared (a name conflict refuses here) -> fetch -> per branch: remote, pushRemote -> refs moved -> remote.pushDefault
~~~

| Row | git leaves |
|---|---|
| remove, `branch.main.pushRemote = o` alone | key gone, and the section with it |
| the same, lock held | refused, nothing changed: refs and section stay |
| remove, `remote.pushDefault = o` | key gone |
| rename, `branch.b.pushRemote = o`, `branch.a.remote` and `.pushRemote = o` | all name the new remote |
| rename, `remote.pushDefault = o` | names the new remote |
| remove or rename, `remote.pushDefault` doubled | exit 0, a warning, both kept |
| remove, `pushRemote` doubled, last one `o` | exit 0, a warning, both kept, refs and section gone |
| rename, `branch.main.remote` or `.pushRemote` doubled, last one `o` | exit 128, both kept; section renamed, fetch rewritten, refs NOT moved, `pushDefault` not rewritten |
| rename, `pushRemote` doubled, last one another remote | exit 0, both kept as they are |
| rename onto a name whose ref exists | exit 128, section renamed, fetch, branch keys and `pushDefault` untouched |
| `remote.pushDefault` set in `config.worktree` | not touched by a remove; pin the rename before you write its row |

- The key matches by its last value, as `ParsedConfig` reads it. The case of the key in the file does not matter.
- `clearedBranches` and `rewrittenBranches` keep their meaning: the branches that TRACK the remote (`branch.<b>.remote`). A branch that only pushes there is not in them. `listBranchReferrers` has another caller, `remoteShow`: do not change what it answers.
- `renameTrackingRefs` splits in two: a preparation (read, splice, `assertRenamedNamesFree`, `assertStorable`) that answers what to move, and the move. The values are written between them. The comments that say the values wait for the refs are wrong: rewrite them.
- The value of `remote.pushDefault` counts only when it stands in the local file (`getAllConfigValues({ ctx, key, scope: 'local' })`).
- `whenDoubled: 'keep'` on `set` and `removeEntry` exists since part 7.

### TDD steps

1. RED `remoteRemove`, `pushRemote` alone: key gone. RED lock held: refused, refs there. → GREEN.
2. RED `remoteRemove`, `remote.pushDefault`: gone, written after the section; doubled: both kept, a warning. → GREEN.
3. RED `remoteRename`, `branch.main.remote` doubled: refused, refs not moved. Today they are. → GREEN by the split. GUARD a ref name conflict: values untouched.
4. RED `remoteRename`, `pushRemote` on a branch that tracks and on one that does not. RED `remote.pushDefault`, single and doubled. → GREEN.
5. RED interop, every row of the table, refs and config compared; then `push` without a remote after a rename goes to the renamed one (GUARD when green).

### Gate

`npx vitest run test/unit/application/commands/remote.test.ts test/integration/config-lock-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check <touched-files> && npm run check:spelling`

### Commit

`fix(remote): rename and drop the push keys that name a remote, as git does`
