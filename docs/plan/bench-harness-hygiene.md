# Plan — bench harness hygiene

> Source: design doc `docs/design/bench-harness-hygiene.md` · Rulings R-1352, R-1353, R-1354, R-1355
> Nine sequential parts in one working tree. No `src/` change, no new public symbol: no surface gate applies.
> Every part agent reads **Shared knowledge** below first, then its own part.

## Shared knowledge

**Nodes.** `<node-26>` is Homebrew's node (26.13.1). `<node-22>` (22.22.3, the default `node`) and `<node-24>` (24.11.0) live in the `n` version store. CI benches run on 26: a collected FileHandle is a warning on 22 and 24, an error on 26.

**Shell traps.**

- Put loops in a script file and run it as `bash /abs/script.sh`. Use `/bin/ls` and `/usr/bin/grep`: the bare names get rewritten.
- `git diff` and `git show` need `--no-ext-diff`.
- A wireit green can be cached. The real checks: `node --max-old-space-size=4096 node_modules/typescript/bin/tsc --noEmit -p tsconfig.typecheck.json` and `./node_modules/.bin/cspell --no-progress <files>`. `check:spelling` does not read `tooling/`; the second command does.
- Commit with `git commit -m "<message>"`: one line, no trailer. The pre-commit hook runs biome and the related unit tests: let it finish.

**Code rules.** Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')`, Arrange / Act / Assert comments, `sut` variable. No provenance reference and no suppression directive in code. Bench describe titles and the bench names `tsgit` / `isomorphic-git` never change: the series is keyed on them.

**The bench probe.** Save this outside the repository as `<scratch>/bench-probe.sh`, replacing `<worktree>` and `<scratch>`. It runs one bench file with its own `TMPDIR`, then reports what the run left behind, so other processes cannot blur the answer.

```bash
#!/bin/bash
# bench-probe.sh <node> <bench file> [-t filter]
cd <worktree> || exit 1
NODE=$1; FILE=$2; shift 2
RUN=$(mktemp -d <scratch>/probe.XXXX)
CACHE="$HOME/.cache/tsgit-bench"
copies() { /bin/ls "$CACHE" | /usr/bin/grep '\.scratch\.' | sort; }
copies > "$RUN.before"
TMPDIR=$RUN "$NODE" node_modules/vitest/vitest.mjs bench --run --config vitest.bench.config.ts "$FILE" "$@" > "$RUN.log" 2>&1
echo "exit $?  log $RUN.log"
echo "ERR_INVALID_STATE lines: $(/usr/bin/grep -c ERR_INVALID_STATE "$RUN.log")"
echo "left in TMPDIR:"; /bin/ls "$RUN"
echo "new cache copies:"; copies | comm -13 "$RUN.before" -
```

- **Skip probe:** `bash <scratch>/bench-probe.sh <node-26> <file> -t 'no such scenario'`. Every scenario is skipped and the run exits 0. Both "left" lists must be empty.
- **Full probe:** the same without `-t`. Exit 0, both lists empty, no `ERR_INVALID_STATE`. Some files take minutes: run in the background.
- A RED probe strands directories. Delete exactly the ones it listed (its own `TMPDIR` and the listed cache copies), nothing else.
- If another session is loading the machine, "new cache copies" may list its copies: the name carries the pid.

## Part 1 — close the pack handles

### Context

- `test/bench/pack-offset-table.bench.ts`: `measureAllOffsetTables` (lines 34-40) opens a raw context per measured call and never closes it. This is the CI red.
- `test/bench/closure.bench.ts`: `assertClosureAnsweredByBitmap` (50-63) drops a local context, also red in CI; `directTierComparison` (87-102) holds one until exit.
- `test/bench/maintenance.bench.ts`: scenarios 1 (60-84) and 4 (162-198) hold one until exit. Scenario 3 stays as is: it opens no pack it fails to close.

The release is `disposePackRegistry(ctx: Context): Promise<void>`, exported by src/application/primitives/read-object.ts, next to `getPackRegistry`. `openRepository` callers are already safe through `repo.dispose()`.

Rule (R-1352): close where each context ends. Per measured call: inside the call. Setup check: in a `finally`. Long-lived: in `teardown`, the directory first and the un-awaited dispose second.

### TDD steps

1. **RED** — full probe on the first two files with `<node-26>`. Today both exit 1: thousands of `ERR_INVALID_STATE` lines for `pack-offset-table`, 4 for `closure`. Under Node 22 both pass, so a run there proves nothing.
2. **GREEN** — `pack-offset-table`:

   ```ts
   const measureAllOffsetTables = async (cwd: string): Promise<void> => {
     const ctx = createNodeContext({ workDir: cwd, hooks: false, command: false, ssh: false });
     try {
       const packs = await (await getPackRegistry(ctx)).all();
       for (const pack of packs) await pack.offsetTable();
     } finally {
       await disposePackRegistry(ctx);
     }
   };
   ```

   `closure`: wrap everything after `openBenchContext` in `assertClosureAnsweredByBitmap` in the same `try` / `finally`. In `directTierComparison` and in `maintenance` scenarios 1 and 4, the teardown becomes:

   ```ts
   teardown: async (): Promise<void> => {
     removeSync(fixture.cwd); // maintenance: scratch.disposeSync();
     await disposePackRegistry(ctx);
   },
   ```
3. **GREEN check** — full probe on all three files: exit 0, 0 `ERR_INVALID_STATE`, nothing left. Repeat the `pack-offset-table` run twice: the fault depends on the collector.

### Gate

```bash
bash <scratch>/bench-probe.sh <node-26> test/bench/pack-offset-table.bench.ts
bash <scratch>/bench-probe.sh <node-26> test/bench/closure.bench.ts
bash <scratch>/bench-probe.sh <node-26> test/bench/maintenance.bench.ts
npm run check:types && ./node_modules/.bin/biome check test/bench/pack-offset-table.bench.ts test/bench/closure.bench.ts test/bench/maintenance.bench.ts && npm run check:spelling
```

The `bench.yml` dispatch on the branch belongs to the session, after the push.

### Commit

`fix(bench): close the pack handles the benches leave open`

## Part 2 — silence the deliberate "not pristine" warnings

### Context

- `tooling/test/unit/fixture-generator.test.ts`: the rows at lines 189, 223 and 718 corrupt their private cache on purpose and let the warning reach the job log. Their siblings capture it: copy the row at line 276.

`captureStderr()` (line 103, same file) returns `{ text, restore }`. No bench is at fault and no production file changes.

### TDD steps

1. **RED** — `./node_modules/.bin/vitest run --project unit tooling/test/unit/fixture-generator.test.ts 2>&1 | /usr/bin/grep -c 'is not pristine'` prints 3.
2. **GREEN** — in each of the three rows, call `captureStderr()` as the last Arrange line before `sut`, and wrap the Act:

   ```ts
   // Act
   let result: Awaited<ReturnType<typeof sut>>;
   try {
     result = await sut(SMALL_FIXTURE);
   } finally {
     stderr.restore();
   }
   ```

   The row at 718 keeps no result. The assertions do not change.
3. **GREEN check** — the same command prints 0 and every row passes.

### Gate

```bash
npx vitest run --project unit tooling/test/unit/fixture-generator.test.ts && npm run check:types && ./node_modules/.bin/biome check tooling/test/unit/fixture-generator.test.ts && ./node_modules/.bin/cspell --no-progress tooling/test/unit/fixture-generator.test.ts
```

### Commit

`test(tooling): capture the warnings the fixture suite provokes`

## Part 3 — sync-probe contract rows that ignore the clock

### Context

- `test/unit/ports/file-system.contract.ts`: helper `lstatReachableSync` (252-259) and its three rows (2145-2191).
- `test/unit/adapters/node/node-file-system.test.ts`: the contract runs (128-133). `buildContractEnv({ syncIo })`, `createSyncIoPolicy`, `createTurnBudget` and the type `SyncIoPolicy` are already imported or defined there.

Why the rows flake: `fs.lstatReachableSync` answers `undefined` once the turn's 1 ms budget is spent. The helper spends that budget with `fs.exists`, then probes in the same turn. One yield per helper is not enough: in the third row three helpers overlap inside `Promise.all`, and one helper's read charges a new turn just before another's probe.

Why the fix holds: the read schedules the budget's reset with `setImmediate` before the helper schedules its own, so the reset fires first. The first probe then opens a fresh turn and the next 15 skip the budget check.

The memory adapter's suite runs the same contract, so `lstatReachableSync` stays optional-chained. Signature: `createTurnBudget(budgetMs, clock?, scheduleTurnEnd?)`.

### TDD steps

1. **RED** — add a third contract run beside the sync fast path run:

   ```ts
   /** A policy whose clock outruns the budget at every reading. */
   const spentSyncIoPolicy = (): SyncIoPolicy => {
     let now = 0;
     const clock = (): number => {
       now += 2;
       return now;
     };
     return { ...createSyncIoPolicy(), budget: createTurnBudget(1, clock) };
   };

   describe('NodeFileSystem with a sync budget spent at every reading', () => {
     fileSystemContractTests(() => buildContractEnv({ syncIo: spentSyncIoPolicy() }));
   });
   ```

   Exactly the three `lstatReachableSync` rows of this run fail, with `undefined` received. Its other 232 rows pass.
2. **GREEN** — in the contract file, replace the helper:

   ```ts
   /** Settles the root set, then waits out the turn whose sync budget that read spent. */
   async function settleSyncProbe(fs: FileSystem, path: string): Promise<void> {
     await fs.exists(path).catch(() => false);
     await new Promise<void>((resolve) => setImmediate(resolve));
   }

   /** The optional synchronous presence probe, `undefined` for an adapter that declines to offer it. */
   async function lstatReachableSync(fs: FileSystem, path: string): Promise<boolean | undefined> {
     await settleSyncProbe(fs, path);
     return fs.lstatReachableSync?.(path);
   }
   ```

   Third row, Act: settle once, then probe in one turn.

   ```ts
   await settleSyncProbe(env.fs, file);
   const result = [file, link, dir].map((p) => env.fs.lstatReachableSync?.(p));
   ```
3. **GREEN check** — both adapter suites pass under `<node-22>` and `<node-26>`. Run the node suite three times on each.

### Gate

```bash
npx vitest run --project unit test/unit/adapters/node/node-file-system.test.ts test/unit/adapters/memory/memory-file-system.test.ts && npm run check:types && ./node_modules/.bin/biome check test/unit/ports/file-system.contract.ts test/unit/adapters/node/node-file-system.test.ts && npm run check:spelling
```

Red and fix land in this one commit.

### Commit

`test(node): probe the sync contract rows on a fresh turn`

## Part 4 — the regex oracle on Node 26

### Context

- `test/unit/domain/regex/extended-regex.properties.test.ts`: `answers(ecma, subject)` at line 145; the failing property at 241-257 (`numRuns: 200`).

V8 14.6 (Node 26) answers wrongly under the `u` flag for a fixed-length pattern that ends at `$` and reads an astral character through a class. The `v` flag answers correctly on every version, and every class the generators emit means the same under both flags. The library itself is not affected.

### TDD steps

1. **RED** — temporarily, in the property at 241-257, replace its options with `{ numRuns: 200, seed: -803700868, path: '136', endOnFailure: true }` and run the file under `<node-26>`. It fails: the matcher says yes, RegExp says no.
2. **GREEN** — with the replay still in place, change line 145 to:

   ```ts
   const answers = (ecma: string, subject: string): boolean => new RegExp(ecma, 'sv').test(subject);
   ```

   The replay passes.
3. **Clean** — put `{ numRuns: 200 }` back. The committed diff is the one line.
4. **GREEN check** — for each of `<node-22>`, `<node-24>` and `<node-26>`: `<node> node_modules/vitest/vitest.mjs run --project unit test/unit/domain/regex/extended-regex.properties.test.ts`.

### Gate

```bash
npx vitest run --project unit test/unit/domain/regex/extended-regex.properties.test.ts && npm run check:types && ./node_modules/.bin/biome check test/unit/domain/regex/extended-regex.properties.test.ts && npm run check:spelling
```

### Commit

`test(regex): run the property's oracle under the v flag`

## Part 5 — build a bench fixture in `setup`: DSL and first conversions

### Context

- `test/bench/support/bench-dsl.ts`: `BenchComparison` (36-55), `onMeasuredRun` (61), `MeasuredRunOptions` (72), `throwingOptions` (92), `hooksFor` (106), the `benchScenario` doc comment (124-130).
- `tooling/test/unit/bench-dsl.test.ts`: imports at line 3, `noop` and `noTask` helpers, one `describe` per DSL function.
- `test/bench/checkout.bench.ts`: five tiered scenarios (50-149) and the pool (151-205).
- `test/bench/stash.bench.ts`: one factory.
- `test/bench/branch-list.bench.ts`: one factory.

How vitest drives it: every `describe` callback runs, filtered out or not. tinybench awaits `setup(task, 'warmup')` then `setup(task, 'run')`, outside the samples, and never for a skipped bench. It calls `teardown` without awaiting it.

Decisions:

- New symbols `prepared` and `Prepared` are internal to test/bench.
- `hooksFor` memoises `setup` and puts it on **both** benches, so a filter that keeps only the baseline still gets a fixture.
- The wrappers need no change. scaled-bench.ts and tiered-bench.ts return the caller's `BenchComparison` whole, so `setup` passes through. write-scratch.ts and fixture-scratch.ts keep their builders: call them inside `prepared(...)`.
- `exactOptionalPropertyTypes` is on: omit an absent hook with a spread, as `throwingOptions` already does.

### TDD steps

**Cycle 1 — the `setup` hook.**

- RED, in `describe('hooksFor')`. All fail because no `setup` option is attached today:
  - Given a tsgit-only comparison with a setup, When its hooks fire for the warmup then the run, Then the setup is called once, at the warmup.
  - Given a baseline and a setup, When both benches warm up, Then the setup is called once.
  - Given a baseline and a setup, When only the baseline warms up, Then the setup is called once.
  - Given a setup that rejects, When the hook fires for the warmup, Then it rejects with that same error (try/catch, assert the error object).
- GUARD — Given no setup, Then neither bench carries a `setup` option. Passes today; keeps the spread honest.
- GREEN:

  ```ts
  type Hook = () => Promise<void> | void;

  // BenchComparison
  /** Runs once, awaited and unmeasured, before the scenario's first call. Never for a filtered-out scenario. */
  readonly setup?: () => Promise<void> | void;

  // MeasuredRunOptions
  readonly setup?: (task: unknown, mode: HookMode) => Promise<void> | void;

  const onWarmup =
    (setup: Hook) =>
    (mode: HookMode): Promise<void> | void =>
      mode === 'warmup' ? setup() : undefined;

  /** Both benches of a scenario share one fixture: the first to warm up builds it. */
  const once = (hook: Hook): Hook => {
    let pending: Promise<void> | undefined;
    const run = async (): Promise<void> => hook();
    return () => {
      pending ??= run();
      return pending;
    };
  };
  ```

  `throwingOptions` takes `{ setup, teardown }: { readonly setup: Hook | undefined; readonly teardown: Hook | undefined }` first. `hooksFor` wraps `comparison.setup` in `once`, gives it to both benches, and keeps `teardown` on the last one.

**Cycle 2 — `prepared`.**

- RED, in a new `describe('prepared')`. Fails because the export does not exist:
  - Given a fixture not set up, When `get` is called, Then it throws `bench fixture read before its setup ran` (exact message).
  - Given a fixture set up, When `get` is called twice, Then it returns the built value and `build` ran once.
  - Given a fixture not set up, When its `release` hook fires, Then the disposer is not called.
  - Given a fixture set up, When its `release` hook fires, Then the disposer receives the built value.
- GREEN:

  ```ts
  /** A fixture built on demand: pass `setup` to the scenario, read `get` inside the measured calls. */
  export interface Prepared<T> {
    readonly setup: () => Promise<void>;
    /** Throws when read before `setup`. */
    readonly get: () => T;
    /** The scenario's `teardown`: disposes the fixture, or does nothing when it was never built. */
    readonly release: (dispose: (fixture: T) => Promise<void> | void) => () => Promise<void> | void;
  }

  export const prepared = <T>(build: () => Promise<T>): Prepared<T> => {
    let built: { readonly value: T } | undefined;
    return {
      setup: async () => {
        built = { value: await build() };
      },
      get: () => {
        if (built === undefined) throw new Error('bench fixture read before its setup ran');
        return built.value;
      },
      release: (dispose) => () => (built === undefined ? undefined : dispose(built.value)),
    };
  };
  ```

- REFACTOR — rewrite the `benchScenario` doc comment: `build` runs for filtered-out scenarios too, so it must touch nothing outside memory; disk and servers go in `setup`.

**The conversion recipe** (used by parts 6 to 8 too).

```ts
// before
async () => {
  const fixture = await buildFixture();
  const repo = await openRepository({ cwd: fixture.cwd });
  return {
    teardown: async () => { removeSync(fixture.cwd); await repo.dispose(); },
    sut: async () => { await repo.status(); },
    baseline: async () => { await git.statusMatrix({ fs, dir: fixture.cwd }); },
  };
}

// after
() => {
  const opened = prepared(async () => {
    const fixture = await buildFixture();
    return { cwd: fixture.cwd, repo: await openRepository({ cwd: fixture.cwd }) };
  });
  return {
    setup: opened.setup,
    teardown: opened.release(async ({ cwd, repo }) => { removeSync(cwd); await repo.dispose(); }),
    sut: async () => { await opened.get().repo.status(); },
    baseline: async () => { await git.statusMatrix({ fs, dir: opened.get().cwd }); },
  };
}
```

1. Everything the factory awaited moves into `prepared(...)`, in the same order. The factory becomes synchronous.
2. `get()` is called inside `sut` and `baseline`, never in the factory body.
3. Every `sut` and `baseline` is declared `async`. tinybench makes one extra unmeasured call per phase to one that is not, and the checkout pool would run dry.
4. Directory removal stays synchronous and first in `release`; the handle close may float.
5. Counters and lists the `sut` fills (`counter`, `scratches`, `tmpdirs`, `lastCall`) stay in the factory: they touch memory only.
6. A factory that only declares such a list (its `sut` builds per call) is already correct: leave it alone.

**Cycle 3 — three conversions.**

- RED — skip probe on each bench file. `stash` and `branch-list` leave one directory in `TMPDIR`; `checkout` leaves 10 cache copies plus 39 pool repositories, and takes a while. Delete what it lists.
- GREEN:
  - `stash`: `prepared(() => buildStashScratch(MODIFIED_COUNT, UNTRACKED_COUNT))`, `release((scratch) => scratch.disposeSync())`.
  - `branch-list`: `prepared(setupLooseBranchesFixture)`, recipe as is.
  - `checkout`, tiered scenarios: `prepared(() => openFixtureCopy(fixture))`, released by one shared helper that calls `scratch.disposeSync()` then awaits `repo.dispose()`. The two alternating scenarios also read the root commit in the build, and differ only by `force`:

    ```ts
    const alternatingCheckout =
      (options: { readonly force: boolean }) =>
      (fixture: ScaledFixture): BenchComparison => {
        const copy = prepared(async () => {
          const opened = await openFixtureCopy(fixture);
          const history = await opened.repo.log({ order: 'first-parent' });
          return { ...opened, rootCommitId: history.at(-1)?.id ?? fixture.headCommitId };
        });
        let atTip = true;
        const sut = async (): Promise<void> => {
          const { repo, rootCommitId } = copy.get();
          const rev = atTip ? rootCommitId : fixture.headCommitId;
          atTip = !atTip;
          await repo.checkout({ rev, ...options });
        };
        return { setup: copy.setup, sut, teardown: copy.release(releaseCopy) };
      };
    ```

    Keep the comment that explains why the un-forced alternation never refuses.
  - `checkout`, pool: `const pool = prepared(() => buildCheckoutPool(startRev))`; `sut` calls `pool.get().next().checkout(...)`; `teardown: pool.release(({ teardown }) => teardown())`. `POOL_SIZE` 12 and `FIXED_ITERATIONS` 2 + 10 stay. "checkout pool exhausted" means a `sut` lost its `async`.
- GREEN check — skip probe, then full probe, on the three files: nothing left.

### Gate

```bash
bash <scratch>/bench-probe.sh <node-26> test/bench/checkout.bench.ts -t 'no such scenario'
bash <scratch>/bench-probe.sh <node-26> test/bench/checkout.bench.ts
bash <scratch>/bench-probe.sh <node-26> test/bench/stash.bench.ts
bash <scratch>/bench-probe.sh <node-26> test/bench/branch-list.bench.ts
npx vitest run --project unit tooling/test/unit/bench-dsl.test.ts && npm run check:types && ./node_modules/.bin/biome check test/bench/support/bench-dsl.ts tooling/test/unit/bench-dsl.test.ts test/bench/checkout.bench.ts test/bench/stash.bench.ts test/bench/branch-list.bench.ts && npm run check:spelling
```

### Commit

`fix(bench): build a scenario's fixture only when it runs`

## Part 6 — conversions: write scratches, shared fixtures, the clone server

### Context

Recipe: "The conversion recipe" in Part 5. `prepared` comes from ./support/bench-dsl.js.

- `test/bench/add.bench.ts`: the first three scenarios build inside `sut`, leave them. Convert the six from line 95 on. Each is `prepared(() => build…Scratch(…))` and `release((scratch) => scratch.disposeSync())`. The "already holds the object" scenario also writes `present` in its build.
- `test/bench/commit.bench.ts`: leave the first scenario, convert the second (line 47).
- `test/bench/diff-whitespace.bench.ts`: leave the medium-fixture scenario (shared cache, writes nothing). Convert the loose and the packed ones. See the special case below.
- `test/bench/alternates.bench.ts`: module-scope `source` and `borrower` (16-22) shared by three scenarios, removed by the last.
- `test/bench/loose-read.bench.ts`: module-scope `fixture` (30-31) shared by two scenarios, removed by the last.
- `test/bench/clone-small-repo.bench.ts`: the factory starts an HTTP server.

Special cases:

- **alternates and loose-read:** each scenario gets its own fixture and its own `teardown`. Delete the module-scope fixture, `disposeFixtures`, and both "must stay the last scenario" comments. For alternates, one builder returns `source` and `borrower`; its release removes the parent directory of `borrower.cwd`, then `source.cwd`. The per-call scenarios open and dispose their repository inside `sut`, unchanged: only the directory is prepared.
- **diff-whitespace packed:** delete `resolvePackedScratch` and its catch-all. Build with `prepared(() => buildWhitespacePairsScratch({ packed: true }))`. The scenario skips on `ctx.fixture === undefined`, the file's existing sign that git is missing or Stryker is running. A failing repack now fails the file instead of skipping silently.
- **clone-small-repo:** prepare `{ server, url }`. `tmpdirs` stays in the factory. Release removes every `tmpdirs` entry, then awaits `server.close()`. `skip: SKIP` stays. Fix the header comment that says the server boots "in the scenario body".

### TDD steps

1. **RED** — skip probe on the six files: every one but `clone-small-repo` leaves directories. `clone-small-repo` leaves none because its server writes nothing; its proof is the diff: the factory holds no `await`.
2. **GREEN** — convert one file at a time, with a skip probe after each: nothing left.
3. **GREEN check** — full probe on the six files: exit 0, nothing left, `iso-bench-clone-*` included.
4. **GUARD** — `bash <scratch>/bench-probe.sh <node-26> test/bench/loose-read.bench.ts -t 'isomorphic-git$'` runs the baselines alone: exit 0, nothing left. It passes before the change too, through the module-scope fixture.

### Gate

```bash
bash <scratch>/bench-probe.sh <node-26> <each of the six files> -t 'no such scenario'
bash <scratch>/bench-probe.sh <node-26> <each of the six files>
npm run check:types && ./node_modules/.bin/biome check test/bench/add.bench.ts test/bench/commit.bench.ts test/bench/diff-whitespace.bench.ts test/bench/alternates.bench.ts test/bench/loose-read.bench.ts test/bench/clone-small-repo.bench.ts && npm run check:spelling
```

### Commit

`fix(bench): defer the write, read and clone fixtures to setup`

## Part 7 — conversions: packs, closures, maintenance

### Context

Recipe: "The conversion recipe" in Part 5. Part 1 already closes the pack handles here: keep every `disposePackRegistry` call. The two parts stay apart because Part 1 alone turns CI green and the recipe arrives in Part 5.

- `test/bench/pack-offset-table.bench.ts`: `offsetTableComparison` takes a build function instead of a built fixture. `measureAllOffsetTables` does not change.
- `test/bench/closure.bench.ts`: `closureComparison` and `directTierComparison`. Leave the "not side" scenarios (143-168): they read the shared cache.
- `test/bench/closure-wide-tree.bench.ts`: `wideTreeComparison`; prepare `{ fixture, repo, ctx }`.
- `test/bench/fsck-artefacts.bench.ts`: `fsckComparison`; recipe as is.
- `test/bench/maintenance.bench.ts`: scenarios 1, 3 and 4. Leave scenario 2: its `sut` builds per call. The module-scope `resolveScaledContext` calls stay.
- `test/bench/name-rev.bench.ts`: the many-tags scenario only (171-187). Leave the tiered one: its tag write into the shared cache is settled.

Special cases:

- **closure:** `buildSut` is called inside the build, once the repository is open, and the prepared value carries the resulting function. `assertClosureAnsweredByBitmap` moves into the build with it, so it still runs before any measurement.
- **maintenance 1 and 4:** prepare `{ scratch, ctx }`. Release calls `scratch.disposeSync()`, then awaits `disposePackRegistry(ctx)`. Scenario 4's first `gc` and its size-ratio `console.log` move into the build; the line still prints once.
- **maintenance 3:** prepare `{ cwd, ctx }` with the whole seeding loop and the first `gc`; release is `removeSync(cwd)`.

### TDD steps

1. **RED** — skip probe on the six files: each leaves directories in `TMPDIR` (`maintenance` also leaves cache copies).
2. **GREEN** — one file at a time, with a skip probe after each. Shapes:

   ```ts
   // pack-offset-table
   const offsetTableComparison =
     (build: () => Promise<OffsetTablePackFixture>) => (): BenchComparison => {
       const fixture = prepared(build);
       return {
         setup: fixture.setup,
         sut: async () => {
           await measureAllOffsetTables(fixture.get().cwd);
         },
         teardown: fixture.release(({ cwd }) => removeSync(cwd)),
       };
     };
   // call sites: offsetTableComparison(() => setupManyObjectPackFixture(true))

   // closure
   const opened = prepared(async () => {
     const fixture = await setupBitmapClosureFixture(CLOSURE_FIXTURE_COMMITS);
     await assertClosureAnsweredByBitmap(fixture);
     const repo = await openRepository({ cwd: fixture.cwd });
     return { fixture, repo, run: buildSut(repo, fixture.headCommitId, fixture.cwd) };
   });
   // sut: async () => { await opened.get().run(); }
   ```
3. **GREEN check** — full probe on the six files under `<node-26>`: exit 0, 0 `ERR_INVALID_STATE`, nothing left.
4. **GREEN check** — the design's own case: `bash <scratch>/bench-probe.sh <node-26> test/bench/pack-offset-table.bench.ts -t 'same many-object pack'` measures one scenario and leaves nothing (three directories before the change).

### Gate

```bash
bash <scratch>/bench-probe.sh <node-26> <each of the six files> -t 'no such scenario'
bash <scratch>/bench-probe.sh <node-26> <each of the six files>
npm run check:types && ./node_modules/.bin/biome check test/bench/pack-offset-table.bench.ts test/bench/closure.bench.ts test/bench/closure-wide-tree.bench.ts test/bench/fsck-artefacts.bench.ts test/bench/maintenance.bench.ts test/bench/name-rev.bench.ts && npm run check:spelling
```

### Commit

`fix(bench): defer the pack, closure and maintenance fixtures to setup`

## Part 8 — conversions: status, tags, rebase

### Context

Recipe: "The conversion recipe" in Part 5.

- `test/bench/status.bench.ts`: `buildTierScenario` (59-82) and `buildRenameScenario` (113-138), on cache copies.
- `test/bench/status-dirty.bench.ts`: recipe as is; the settle delay and the first `status()` go in the build.
- `test/bench/status-sparse.bench.ts`: `sparseStatusScenario`; same delay and first call in the build.
- `test/bench/status-racy-window.bench.ts`: `racyWindowScenario`; `prepared(buildFixture)`.
- `test/bench/rebase-pick-hooks.bench.ts`: `pickHooksScenario`; `prepared(() => buildFixture(hooks))`.
- `test/bench/tag-list.bench.ts`: `tagListScenario`; `prepared(() => setupPackedTagsFixture(tagCount))`.

Special cases:

- **status:** both builders become synchronous and return a `BenchComparison`. The build keeps its order: copy, open, prepare, `assertIndexUntouched`. The rename build moves to its own function; its local repository is already named `setup`, so rename it `staging` to keep it apart from the hook. The call sites do not change.
- **sparse, racy-window, rebase:** `let lastCall` stays in the factory. Release awaits `lastCall` first, as today, then removes the directory, then disposes. Keep the comment that says why.

### TDD steps

1. **RED** — skip probe on the six files. `status` leaves eight cache copies; the others leave directories in `TMPDIR`.
2. **GREEN** — one file at a time, with a skip probe after each. Shape for the `lastCall` files:

   ```ts
   const fixture = prepared(buildFixture);
   let lastCall: Promise<unknown> = Promise.resolve();
   return {
     setup: fixture.setup,
     // A scan still in flight would recreate files under the directory being removed.
     teardown: fixture.release(async ({ cwd, repo }) => {
       await lastCall;
       removeSync(cwd);
       await repo.dispose();
     }),
     sut: async (): Promise<void> => {
       lastCall = scan(fixture.get());
       await lastCall;
     },
   };
   ```
3. **GREEN check** — full probe on the six files: exit 0, nothing left. `status` is slow on the medium tier.
4. **GREEN check** — no bench file outside the list still builds on collection: run the skip probe over every `test/bench/*.bench.ts` from a script. Both lists stay empty for all of them; report a file that breaks this, do not convert it.

### Gate

```bash
bash <scratch>/bench-probe.sh <node-26> <every bench file> -t 'no such scenario'
bash <scratch>/bench-probe.sh <node-26> <each of the six files>
npm run check:types && ./node_modules/.bin/biome check test/bench/status.bench.ts test/bench/status-dirty.bench.ts test/bench/status-sparse.bench.ts test/bench/status-racy-window.bench.ts test/bench/rebase-pick-hooks.bench.ts test/bench/tag-list.bench.ts && npm run check:spelling
```

### Commit

`fix(bench): defer the status, tag and rebase fixtures to setup`

## Part 9 — the Write/Edit hooks read their input

### Context

- `.claude/hooks/validate-filename.sh`: line 7 reads an unset variable; lines 24-34 hold the pattern and the refusal.
- `.claude/hooks/auto-format.sh`: line 14.
- `.claude/hooks/check-md-spelling.sh`: line 10.

Hooks receive JSON on stdin; `CLAUDE_FILE_PATH` does not exist. The working model is check-forbidden-patterns.sh in the same directory. Exit 2 with the reason on stderr is what blocks a tool call; exit 1 does not.

The filename pattern must change too: once it reads its input it would refuse nearly 300 tracked names such as a.properties.test.ts or index.node.ts. The new pattern was checked against every tracked `.ts` name under src and test, and under macOS bash 3.2.

### TDD steps

1. **RED** — from the worktree root, pipe each payload below. Today the filename hook exits 1 ("unbound variable") on every row, and the other two exit 0 having done nothing.

   Example: `printf '%s' '{"tool_input":{"file_path":"/x/src/Bad_Name.ts"}}' | .claude/hooks/validate-filename.sh; echo $?`

   | Hook | Path in the payload | After |
   |---|---|---|
   | filename | `/x/src/Bad_Name.ts` | exit 2, reason on stderr |
   | filename | `/x/src/BadName.ts` | exit 2, reason on stderr |
   | filename | `/x/src/good-name.ts` | exit 0, silent |
   | filename | `/x/test/a.properties.test.ts` | exit 0, silent |
   | filename | `/x/README.md`, and `{}` | exit 0, silent |
   | format | a badly formatted throwaway `.ts` inside the worktree | exit 0, file rewritten, one line on stderr |
   | spelling | a throwaway `.md` inside the worktree with a misspelt word | exit 2, word on stderr |
   | spelling | a clean throwaway `.md` | exit 0, silent |

   Delete the throwaway files right after.
2. **GREEN** — in all three:

   ```bash
   FILE_PATH=$(jq -r '.tool_input.file_path // empty')
   ```

   In the filename hook, drop the `NAME` lines and use:

   ```bash
   if [[ ! "${BASENAME%.ts}" =~ ^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$ ]]; then
   ```

   Group the three `echo` lines in `{ …; } >&2`, then `exit 2`. Say in the comment that dotted segments are allowed, each in kebab case.
3. **GREEN check** — every row above, then a script that feeds every path of `git ls-files 'src/*.ts' 'test/*.ts'`, prefixed with `/x/`, to the filename hook: 0 refusals.

### Gate

```bash
bash -n .claude/hooks/validate-filename.sh && bash -n .claude/hooks/auto-format.sh && bash -n .claude/hooks/check-md-spelling.sh
# then the payload table; `git status --short` shows the three hooks only
```

### Commit

`chore(harness): read the Write and Edit hooks' path from their input`
