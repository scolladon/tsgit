# Design — bench harness hygiene

> Brief: make CI on main green. Close the FileHandle leak in the benches, explain the "not pristine" warning, stop a filtered bench run from building what it skips, remove two clock- and engine-dependent unit reds, and make the Write/Edit hooks read their input.
> Status: draft → self-reviewed ×2

## Context

Test infrastructure only. No `src/` change.

### How `vitest bench` drives a scenario

Read in vitest 4.1.11 (`runBenchmarkSuite`) and tinybench 2.9.0 (`Task`), then confirmed with a two-scenario probe, unfiltered and with `-t two`:

| Event | Behaviour | Consequence |
|---|---|---|
| `describe` callback | runs for every scenario, filtered out or not | `build` runs for skipped scenarios (part a) |
| `setup(task, 'warmup')`, then `setup(task, 'run')` | awaited, outside the samples, never called for a skipped bench | the right place to build a fixture |
| `teardown(task, 'warmup'\|'run')` | called, not awaited; never called for a skipped bench, nor after a throwing warmup for `'run'` | removal must be synchronous |
| `beforeEach` / `afterEach` | exist in tinybench, but vitest passes no task options | no unmeasured per-call cleanup |
| `process.on('exit')` in the worker | never fires | nothing can be swept from the worker |
| `globalSetup` teardown | fires, in the main process | the only end-of-run hook |

The existing DSL (`test/bench/support/bench-dsl.ts`) forwards `teardown` on `'run'` only and sets `throws: true` (R-800, kept).

### The benches run on Node 26, not 24

`.github/actions/setup` resolves `lts/*`, which the failing nightly (run 47645515015) resolved to 26.13.1. A FileHandle closed by the garbage collector is a warning on Node 24 and an error on 26:

| 20 undisposed calls, then forced GC | 24.11.0 | 26.13.1 |
|---|---|---|
| as on main | warnings | 19 `ERR_INVALID_STATE` |
| with `disposePackRegistry(ctx)` per call | clean | clean |

## Requirements

1. No bench drops a FileHandle for the collector to close. `bench.yml`, dispatched on the branch, ends green.
2. No test prints `cached fixture "small" is not pristine` to the job log.
3. A `-t` filtered bench run neither builds nor leaves behind the fixtures of the scenarios it skips.
4. The three `lstatReachableSync` contract rows give the same answer whatever the clock does.
5. The regex property passes on Node 22.22.3, 24.11.0 and 26.13.1, the replayed seed included.
6. Each Write/Edit hook acts on the path in its JSON input. The filename hook refuses a bad name with exit 2 and accepts every name already in the tree.

## Design

### (c) FileHandle leak

vitest runs each bench file in its own process, so the file it names is the owner. Both failing runs name the same two files: `pack-offset-table.bench.ts` (2,650 and 26,251 errors) and `closure.bench.ts` (4 and 4). Every leaked path is a `.pack`.

The handle belongs to the pack registry of a raw `createNodeContext` context. `openRepository` callers are safe because `repo.dispose()` closes the registry; a raw context has no `dispose`. The release exists: `disposePackRegistry(ctx)`, exported by `src/application/primitives/read-object.ts`.

A tracker wrapping `fs.promises.open` counted opens and closes per file:

| Site | `.pack` opened / closed | Collected mid-run | Fix |
|---|---|---|---|
| `pack-offset-table.bench.ts` `measureAllOffsetTables` | 5,633 / 130 | yes, a context per measured call | dispose inside the measured call |
| `closure.bench.ts` `assertClosureAnsweredByBitmap` | 4 of the 12 / 6 | yes, a dropped local context | `try`/`finally` dispose |
| `closure.bench.ts` `directTierComparison` | 2 of the 12 / 6 | no, held by the `sut` closure | dispose in `teardown` |
| `maintenance.bench.ts` scenarios 1 and 4 | 2 unclosed | no, held by the `sut` closure | dispose in `teardown` |

The tracker ran to the end on 17 bench files; `checkout` was cut short under load, and its pool repositories hold loose objects only. Every other tracked file closed each pack it opened. The files not tracked either open through `openRepository` and dispose, or run in memory.

The first two sites are the CI red. The other two are the same omission, so they are fixed with it.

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

In a `teardown`, the directory goes first (`removeSync`), then the dispose floats, as the other benches already do.

**Effect on the series.** There is no per-call hook outside the measurement, so the close is measured. It adds 3.3–7.0 % to the four `pack-offset-table` rows (three interleaved runs on Node 26, on a loaded machine). Both rows of each pair move together. The alert threshold of the snapshot series is 150 %, so no alert fires. The cold-open rows of `midx-lookup` and `pack-read` already measure their dispose.

### (b) The "not pristine" warning is a test printing on purpose

No bench detaches HEAD in the shared cache.

- Neither bench job prints the message: 0 lines in the nightly log and 0 in the `benchmark-snapshot` log of run 47695724805.
- All nine unit-test jobs of that run print it, the same three lines each. `tooling/test/unit/fixture-generator.test.ts`, run alone, prints the same three.
- That suite sets `XDG_CACHE_HOME` to its own directory, so the shared cache is out of its reach.

Three rows corrupt their private cache on purpose without capturing stderr, where their siblings call `captureStderr()`: the rows at `:189`, `:223` and `:718`. The fix wraps the Act of those three in `captureStderr()` / `restore()`. `copyFixtureToScratch` routing has no target.

### (a) A filtered run builds what it skips

Pinned: `vitest bench test/bench/pack-offset-table -t 'same many-object pack'` measures one scenario and leaves the directories of the other three in `$TMPDIR`. In `checkout.bench.ts` every collection builds 10 tier copies and 39 pool repositories. One developer machine holds 250-odd stranded copies in a 33 GB `~/.cache/tsgit-bench`.

Scenarios that write to disk or start a server in their factory:

- **Factory:** `add`, `branch-list`, `checkout`, `clone-small-repo`, `closure`, `closure-wide-tree`, `commit`, `diff-whitespace`, `fsck-artefacts`, `maintenance` (1, 3, 4), `name-rev` (many tags), `pack-offset-table`, `rebase-pick-hooks`, `stash`, `status`, `status-dirty`, `status-racy-window`, `status-sparse`, `tag-list`.
- **Module scope:** `alternates`, `loose-read`, `diff-whitespace` (packed scratch). The first two share one fixture that the last scenario removes, so each scenario gets its own.

`resolveScaledContext` at module scope stays: it fills the shared cache and leaves nothing behind.

The recommended shape adds one optional field to `BenchComparison`, wired to the awaited `setup` hook on `'warmup'`:

```ts
export interface BenchComparison {
  /** Runs once, awaited and unmeasured, before the scenario's first call. Never for a filtered-out scenario. */
  readonly setup?: () => Promise<void> | void;
  readonly sut: () => Promise<void> | void;
  // baseline, teardown unchanged
}

/** A fixture built on demand; `get` throws when read before `setup`. */
export const prepared = <T>(build: () => Promise<T>): Prepared<T>;
```

With a `setup`, both benches carry it and the `teardown`: each builds and removes its own fixture, so a filter that keeps one bench neither runs without a fixture nor leaves one behind. Without a `setup`, the `teardown` stays on the last bench. `prepared` also gives the `release` hook that becomes the `teardown`. A rejected `setup` rejects the warmup and fails the file. A setup that fails halfway strands its own directory, as a throwing warmup does today.

The `sut` functions stay declared `async`. tinybench makes one extra call per phase to a function that is not, and the 12-copy checkout pool would run dry.

**Effect on the series.** Fixtures are built just before they are measured instead of minutes earlier, so the page cache is warmer. Checkout rows may step once.

### (d) Contract rows that depend on the clock

`lstatReachableSync` answers `undefined` once the turn's 1 ms budget is spent. The contract helper spends that budget itself with `fs.exists`, then probes in the same turn.

Probe with a clock that advances 2 ms at every reading (Node 22.22.3 and 26.13.1 agree):

| Helper | one probe | three in `Promise.all` | three in sequence |
|---|---|---|---|
| main | `undefined` | all `undefined` | all `undefined` |
| + one `setImmediate` yield | `false`, correct | **`undefined`, `undefined`, `true`** | all `true` |

The yield alone does not fix the third row. Its three helpers overlap: one helper's read charges a new turn just before another's probe. The fix is the yield plus one settling read for the whole batch:

```ts
/** Settles the root set, then waits out the turn whose sync budget that read spent. */
async function settleSyncProbe(fs: FileSystem, path: string): Promise<void> {
  await fs.exists(path).catch(() => false);
  await new Promise<void>((resolve) => setImmediate(resolve));
}
```

The third row settles once, then probes its three paths synchronously. The first probe opens a fresh turn and the next 15 are not checked against the budget (`BUDGET_CHECK_EVERY` is 16).

Red first, kept as the regression guard: a third contract run in `node-file-system.test.ts`, whose policy spends its budget at every reading.

```ts
fileSystemContractTests(() => buildContractEnv({ syncIo: spentPolicy() }));
// spentPolicy: { ...createSyncIoPolicy(), budget: createTurnBudget(1, () => (now += 2)) }
```

Run against main, it fails exactly the three rows and passes the other 232 of its run, in about 1 s.

### (e) The RegExp oracle on Node 26

Under the `u` flag, V8 14.6 gives wrong answers for a fixed-length pattern that ends at `$` and reads an astral character through a class:

| Pattern on `𝐀` | 24.11.0 `u` | 26.13.1 `u` | 26.13.1 `v` | 26.13.1 `u`, `$` as `(?![^])` |
|---|---|---|---|---|
| `[^a]$`, `[^ab]$`, `([^a])$` | true | **false** | true | true |
| `[\p{L}\p{N}_]$` | true | **false** | true | true |
| `.$`, `\W$`, `𝐀$`, `[^a]?$`, `a\|[^a]$` | true | true | true | true |

`v` keeps the meaning of everything the generator emits. Its classes are `[ab]`, `[^a]`, `[\p{L}\p{N}_]`, its negation and `[^]`. None holds a v-mode reserved character, a double punctuator or a set operator, and no pattern carries `i`, the flag under which the complement differs.

The property's own generator was run as a fuzz, seed replay included. The `v` and `(?![^])` oracles agree with the matcher on all three versions: 11,894 to 18,915 patterns each, plus 5,000 with back-references. The `u` oracle fails on 26.13.1 only.

The edit is one line:

```ts
const answers = (ecma: string, subject: string): boolean => new RegExp(ecma, 'sv').test(subject);
```

No other oracle shares the defect. `extended-regex.perf.test.ts:94` is the only other `su` RegExp in the tests; it times ASCII patterns and compares no answer. The library is not affected: `extended-regex.ts` builds RegExps from single character classes, never with `$`.

Red first: the replay `{ seed: -803700868, path: '136', endOnFailure: true }` under 26.13.1, not committed.

### Rider — Write/Edit hooks

`validate-filename.sh`, `auto-format.sh` and `check-md-spelling.sh` read the path as `check-forbidden-patterns.sh` does:

```bash
FILE_PATH=$(jq -r '.tool_input.file_path // empty')
```

`validate-filename.sh` refuses on stderr with exit 2.

**Its pattern must change too.** It strips only `.ts`, `.test` and `.bench`, so once it reads its input it would refuse nearly 300 names already in the tree: 203 `*.properties.test.ts`, 48 `*.scenario.ts`, `*.contract.ts`, `index.node.ts` and others. Dotted segments are accepted, each in kebab case, and every tracked name passes:

```bash
if [[ ! "${BASENAME%.ts}" =~ ^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$ ]]; then
```

| Payload path | Today | After |
|---|---|---|
| `/x/src/Bad_Name.ts` | exit 1, unbound variable | exit 2, reason on stderr |
| `/x/src/good-name.ts` | exit 1, unbound variable | exit 0 |
| `/x/test/a.properties.test.ts` | exit 1, unbound variable | exit 0 |

`check-md-spelling.sh` runs the `cspell` of the edited file's checkout. Now that it has a path, it does so only in a worktree this repository registered: another checkout's `cspell` is an executable of its own.

For the other two: a badly formatted `.ts` is rewritten, and a misspelt `.md` exits 2.

### Parts

| # | Commit | Files | Reuses |
|---|---|---|---|
| 1 | `fix(bench)`: (c) | `test/bench/{pack-offset-table,closure,maintenance}.bench.ts` | `disposePackRegistry(ctx: Context): Promise<void>` |
| 2 | `test(tooling)`: (b) | `tooling/test/unit/fixture-generator.test.ts` `:189`, `:223`, `:718` | `captureStderr()` in the same file |
| 3 | `test(node)`: (d) | `test/unit/ports/file-system.contract.ts` `:256`, `:2147-2190`; `test/unit/adapters/node/node-file-system.test.ts` `:132` | `createTurnBudget(budgetMs, clock?, scheduleTurnEnd?)`, `buildContractEnv({ syncIo })` |
| 4 | `test(regex)`: (e) | `test/unit/domain/regex/extended-regex.properties.test.ts` `:145` | `answers(ecma, subject)` |
| 5 | `fix(bench)`: (a) | `test/bench/support/bench-dsl.ts` (`BenchComparison`, `hooksFor`, `throwingOptions`), `tooling/test/unit/bench-dsl.test.ts`, the files listed under (a) | `onMeasuredRun` as the model for the `'warmup'` hook |
| 6 | `chore(harness)`: rider | `.claude/hooks/{validate-filename,auto-format,check-md-spelling}.sh` | `check-forbidden-patterns.sh:25-27` |

Part 1 goes first: the nightly dispatch takes the longest to answer.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| D1 | (c) Where a bench closes its handles | 1. Where each context ends: in the measured call for the per-call one, `finally` for the setup check, `teardown` for the long-lived ones. 2. Collect every context and close them all in `teardown`. 3. Close inside the call without awaiting. | 1 | Adds 3.3–7.0 % to four rows, once, and matches the existing cold-open benches. 2 holds every handle until teardown: the nightly leaked 24,128 on the small-pack scenarios alone, so it risks running out of descriptors. 3 lets closes overlap the next sample. |
| D2 | (a) How a filtered run avoids skipped fixtures | 1. Lazy: build in the awaited `setup` hook, in every bench that writes to disk (about 20 files). 2. The same, in `checkout.bench.ts` only. 3. A registry swept by a `globalSetup` teardown. | 1 | Skipped scenarios build nothing and leave nothing. 2 leaves the rest of the leak. 3 still pays every build, and is the only sweep possible since no exit hook fires in the worker. |
| D3 | (d) How the contract rows stop depending on the clock | 1. `setImmediate` yield with one settling read, plus a contract run on a budget spent at every reading. 2. The yield alone. 3. A frozen clock in the contract environment. | 1 | 2 stays red on the third row, by probe. 3 is deterministic but the sync contract run would never reach the spent-budget path again. 1 asserts what the port documents: yield, then ask. It costs about 1 s. |
| D4 | (e) The oracle's spelling | 1. The `v` flag. 2. `$` spelt `(?![^])`. | 1 | Both are correct on every version tested. 1 is one character and keeps the patterns readable; 2 only avoids the one shape known to fail. |

## Test strategy

| Part | Red first | Green |
|---|---|---|
| (c) | Node 26 with `--expose-gc`, 20 undisposed calls then `gc()`: 19 `ERR_INVALID_STATE` | 0 faults, then `bench.yml` dispatched on the branch ends green |
| (b) | `fixture-generator.test.ts` alone prints three warnings | prints none, same assertions |
| (a) | `bench-dsl.test.ts`: `setup` fires on `'warmup'` only, once across both benches | filtered `pack-offset-table` run leaves no directory |
| (d) | the spent-budget contract run: three rows red | all rows green |
| (e) | seed replay red under 26.13.1 | full suite green under 22.22.3, 24.11.0 and 26.13.1 |
| rider | piped payloads, table above | same payloads |

A local bench pass proves nothing for (c): on this machine the leaking file exits 0, because the default Node is 22.

## Out of scope

- The integration broken-pipe flake in `alternates-stream-interop.test.ts`: excluded by the brief. The `integration` job also failed in run 47695724805, so main may need it to go green.
- The `docs/understand/performance.md` refresh: waits for the first green nightly.
- Tag writes into the shared cache by `describe` and `name-rev`: settled by R-795.
- Copies already stranded on developer machines: `npm run bench:fixture -- --prune` reclaims them.
