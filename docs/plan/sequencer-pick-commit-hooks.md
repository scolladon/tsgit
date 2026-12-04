<!-- cspell:ignore hookc noff backticked handback -->
# Plan — sequencer-pick-commit-hooks

> Source: design doc `docs/design/sequencer-pick-commit-hooks.md` · Rulings ADR-1324..1329 (DC-1..DC-5, all A)
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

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
  files in its `### Context` block, is two parts. What counts is a backticked path:
  backtick the files the part CREATES or EDITS, and write read-only reference paths in
  plain text.

## Shared notes for every part (read first)

- Worktree root: `<worktree>` (branch fix/sequencer-pick-commit-hooks). Run every command from it.
  Activate serena on the worktree before editing (CLAUDE.md, Code Navigation). Part agents have
  no MCP tools in some runs: then use Read/Edit.
- Test conventions: describe('Given …') > describe('When …') > it('Then …'), AAA comments,
  the system under test is `sut`. Error assertions read the error's data (try/catch + `.data`),
  never `toThrow(Class)` alone. No call-count spies (lesson 011): assert by request order in the
  runner's log and by files on disk. No ignore/suppression directives. No ADR/phase/backlog
  numbers in source or tests.
- Pins: every git fact below was produced on git 2.56.1 in a mktemp throwaway (GIT_* scrubbed,
  HOME isolated, GIT_CONFIG_NOSYSTEM=1, gpgsign off, dates 1700000000 +0000, GIT_EDITOR=true).
  A part that needs a fact not listed here pins it the same way in a mktemp throwaway, never in
  the worktree. Fixture F (the design's) has side off c2; the interop `forked()` has side off c1.
  Both give the same hook shape.
- Interop subjects in `forked()`: picks `c1`, `c2`, `y`, `c3` (commitFile uses the file name as
  the message, so a message is `c2\n`); merge `Merge branch 'side' into topic`. The interop hook
  script logs `<hook> <basename of arg 1> <other args>`, then for message hooks the file's size
  and bytes.
- Why rebase.ts and its suites recur across Parts 3–6: each part owns one runner path (flat
  pick, two-parent merge, interactive pick steps, melds) with its own RED cycles and interop
  rows; merged they exceed the 5-cycle / 100-call budget. The parts are sequential on one tree.
- Hot-path rule (lesson 072, P7): the `prepare-commit-msg` lookup runs on every pick; never
  cache its answer across picks.

## Pins recorded in planning (git 2.56.1)

Re-pinned in a throwaway with the design's pin scripts plus planning probes. Contradictions with
the design are flagged **[contradicts design]**.

| Id | Probe | git 2.56.1 |
|---|---|---|
| PL1 | `-r`, `prepare-commit-msg` refuses `Merge side` | refs-to-delete = `refs/rewritten/onto`, `refs/rewritten/branch-point`, `refs/rewritten/side` (three lines). **[contradicts design]** design R2 lists two; the third is the `label side` that ran before the merge. tsgit's existing merge-stop writer already records every label run so far; the interop row compares the file, so no code follows from this. rewritten-list = c1→c1', c2→c2', y→y', Merge side→c2' (HEAD). msgnum 9, end 10. MERGE_MODE `no-ff`. |
| PL2 | lesson 069, `-r`, refusal on `c2` (next line `label branch-point`) | exit 1; HEAD = c1'; CHERRY_PICK_HEAD = REBASE_HEAD = stopped-sha = c2; MERGE_MSG = message = COMMIT_EDITMSG = `c2\n`; no amend; refs-to-delete = `refs/rewritten/onto` only; rewritten-list = c1 → c1'; msgnum 4, end 10; todo starts `label branch-point`; `A c2.txt` staged; AUTO_MERGE = index tree. `--continue`: the pair for c2 (`rebase (continue): c2`), then y, the merge, c3 (4 pairs). |
| PL3 | lesson 069, `-r`, refusal on `y` (next line `label side`) | as PL2 with HEAD = c2'; refs-to-delete = onto, branch-point; rewritten-list = c1, c2; msgnum 6. |
| PL4 | lesson 069, `-r`, refusal on `Merge side` (next line `pick c3`) | R2 of the design (with PL1's refs-to-delete); `--continue`: the merge pair (`rebase (continue): Merge side`, two parents), then c3's pair. A `reset` or `merge` line never directly follows a pick in a generated `-r` todo for F; those next-line kinds are not reachable here. |
| PL5 | `fixup c2` (last member), hook refuses the meld's call | exit 1. Hook log: pair for c1, then `prepare-commit-msg` only. The hook saw `c1\n` (the group base message, i.e. message-fixup). Stop = the existing meld stop: HEAD = c1' = amend; MERGE_MSG = message = message-squash = git's fixup template (`# This is a combination of 2 commits.` … `# The commit message #2 will be skipped:` … `# c2`); message-fixup `c1\n`; current-fixups `fixup <c2>`; rewritten-pending `<c1>`; no rewritten-list; no CHERRY_PICK_HEAD; REBASE_HEAD = stopped-sha = c2; AUTO_MERGE = index tree; COMMIT_EDITMSG `c1\n`; `A c2.txt` staged; msgnum 2, end 4. `--continue` (hook no longer refusing): 3 pairs (the group commit `rebase (continue): c1`, y, c3); group commit message `c1\n`. |
| PL6 | `squash c2` (last member), hook refuses the meld's call | as PL5 with the squash template (`# This is the commit message #2:` / `c2`), no message-fixup, current-fixups `squash <c2>`. The hook saw the template plus git's editor help block (ADR-1322 divergence). `--continue`: 3 pairs, group commit `c1\n\nc2\n`. |
| PL7 | `fixup c2, fixup y` with an appending hook (`\n# hookc\nadded  \n\n`) | every meld fires the pair (4 pairs: c1, meld 1, meld 2, c3). Meld 1 (not last): the hook gets the template, the commit is template + hook text **verbatim** (comments kept), reflog `rebase (fixup): # This is a combination of 2 commits.`. Meld 2 (last, fixup-only group): the hook gets the base's committed message verbatim (`c1\n\n# hookc\nadded  \n\n`), the commit is that plus the hook text, verbatim (= design M10). |
| PL8 | `squash c2, squash y`, same hook | 4 pairs; meld 1 verbatim template + hook; meld 2 (last): template + editor block + hook, stripped: `c1\n\nadded\n\nc2\n\ny\n\nadded\n` (= design M11 shape). |
| PL9 | PL7/PL8 shapes under `commit.cleanup=strip` | meld 1 is cleaned too (`c1\n\nadded\n\nadded\n` for fixup-then-squash); the last fixup-only meld is cleaned (`c1\n\nadded\n\nadded\n`). So melds honour `commit.cleanup` like picks: not-last melds and a fixup-only last meld use the R4 mapping. |
| PL10 | last `squash` under `commit.cleanup=verbatim` / `whitespace` | the commit keeps git's editor help block (`# Please enter the commit message …`, date, progress, staged list) with the hook text. tsgit writes no editor block (ADR-1322), so these two modes cannot match byte for byte. See DC-P2. |
| PL11 | `fixup c2, fixup …` last fixup meld, hook empties the file | commits an **empty** message, exit 0. |
| PL12 | last `squash` meld, hook empties the file | exit 1, `Aborting commit due to empty commit message.`; the meld stop of PL6 is left. tsgit's `sanitizeMessage(…, { allowEmpty: false })` throws `EMPTY_COMMIT_MESSAGE`, which `hookRefusal` already treats as a refusal. |
| PL13 | plain and `-r`, `commit.cleanup=strip`, hook rewrites the file to `# only\n` | every pick and the merge commit an **empty** message, exit 0; reflog `rebase (pick):` / `rebase (merge):` (no trailing space). R4's "strip emptying a message" is answered: it commits. |
| PL14 | valueless `[commit] cleanup` (no `=`) | `git rebase main`: exit 128, `error: missing value for 'commit.cleanup'` + `fatal: bad config variable …`, before any state change (HEAD stays on topic). `rebase --continue` from a stop: exit 128 after its unstaged/unmerged check (exit 1 first), the stop untouched; `--skip`: exit 128 after the reset, which drops `AUTO_MERGE`, `CHERRY_PICK_HEAD` and `MERGE_MSG`. `rebase --autostash`: exit 128 after `rebase-merge/autostash` is written. `--abort`: succeeds. Not covered by the design. See DC-P1. |

## Decision candidates (new in planning; the plan follows each recommendation)

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | Valueless `commit.cleanup` (PL14) | **A** refuse with `CONFIG_MISSING_VALUE` (via `assertNoValuelessConfig(ctx, 'commit', undefined, ['cleanup'])`) at the start of `rebaseRun`, `rebaseContinue` and `rebaseSkip`, before any state change; `rebaseAbort` untouched · **B** read it as unset (verbatim) and add one `docs/known-divergences.md` row · **C** refuse lazily at the first pick (after HEAD detached) | A | git refuses up front on all three entry points (PL14). D-8: a key tsgit now reads gets git's config refusal. C leaves a half-started rebase git never leaves. Cost of A: one guard call per entry point. Folded into Part 3 |
| DC-P2 | Last `squash` meld under `commit.cleanup` = `verbatim`/`whitespace`/`scissors` (PL10) | **A** the last squash meld always strips (as under unset/`strip`), and the existing ADR-1322 ledger row in `docs/known-divergences.md` is amended: under those modes git's commit also keeps the editor block · **B** apply the mode to tsgit's block-free message (still not byte-equal) · **C** write git's editor block into the message (a new rendering surface; ADR-249 forbids) | A | git's bytes there contain the date, progress and staged-file list of its editor block; no mode tsgit applies reproduces them. A keeps today's output and records the gap where ADR-1322 already lives. Folded into Part 6 |
| DC-P3 | Hook lookup signature on the public port | **A** `find?: (lookup: Pick<HookRequest, 'name' \| 'hooksDir'>) => Promise<boolean>`, no new exported type · **B** a new exported `HookLookup` interface (design § 1 sketch) | A | Same shape, one fewer public symbol and no ports barrel edit; api.json still regenerates because `HookRunner` changes. Part 1 |
| DC-P4 | D-7 gate value | **A** measure in Part 8 on the fixed code (row A / floor twin B, and the defect twin), set the gate between the two ratios, record all three numbers in design § 7 · **B** set a gate now from an estimate | A | D-7 forbids an unmeasured ratio, and the fixed code does not exist at planning time; the design asked planning to record the ratios, which only Part 8 can do |

## Requirement map

| Req | Parts |
|---|---|
| R1 (picks fire the pair, pre-hook tree, cleaned message, hooked reflog subject) | 3 (flat), 5 (interactive pick, edit, reword pick step) |
| R2 (fast-forward fires nothing) | 3, 5 (GUARD rows) |
| R3 (two-parent `merge -C` always writes COMMIT_EDITMSG, fires the pair; kept merge fires nothing) | 4 |
| R4 (`commit.cleanup` mapping) | 2 (mapper + config), 3, 4, 6 |
| R5 (no `prepare-commit-msg` ⇒ no COMMIT_EDITMSG on a pick; lookup per pick) | 1, 2, 3 |
| R6 (refused pick: conflict-shaped stop, CHERRY_PICK_HEAD, no amend, `HOOK_FAILED`) | 3, 5 |
| R7 (refused `merge -C`: merge stop, `HOOK_FAILED`) | 4 |
| R8 (continue/skip/abort after R6/R7) | 3, 4 (interop rows; no new code expected) |
| R9 (hook-staged change rides into the next commit) | 3, 4 (interop rows) |
| R10 (no runner / `hooks: false` fire nothing; `merge -C` still writes) | 2, 3, 4 |
| DC-5 melds | 6 |
| Docs, bench, size | 7, 8, 9 |

## Part 1 — Hook runners report whether a hook would run

### Context

Public-surface decision: `HookRunner` is public (re-exported through the ports barrel and
`export type *` in src/public-types.ts). This part adds an **optional** member to it — additive,
no new exported symbol (DC-P3 A). Surface gates to pre-pay in this part: `reports/api.json`
(prepush `check:doc-typedoc`, not caught by validate) — regenerate with `npm run docs:json` and
commit it. No barrel edit, no README count change, no doc-coverage entry (no new command).
The recipes doc line lands in Part 7.

Files:
- `src/ports/hook-runner.ts` — `interface HookRunner { readonly run: (request: HookRequest) => Promise<HookResult> }`.
  Add, with a JSDoc saying it is git's `find_hook` (whether `run` would execute
  `${hooksDir}/${name}`), and that a runner without it is treated as having every hook:
  `readonly find?: (lookup: Pick<HookRequest, 'name' | 'hooksDir'>) => Promise<boolean>;`
- `src/adapters/node/node-hook-runner.ts` — class `NodeHookRunner` (constructor
  `(platform = process.platform, ops: HookRunnerOps = realHookRunnerOps)`), `run(request)` builds
  `scriptPath = nodePath.join(request.hooksDir, request.name)` then `private isRunnable(scriptPath)`
  (stat via `this.ops.stat`; false on a stat error, on `!isFile()`; true on Windows; else
  exec bits). Add `find(lookup)` = `this.isRunnable(nodePath.join(lookup.hooksDir, lookup.name))`.
  Keep `run` on the same join (extract a tiny `scriptPathOf` if it removes duplication).
- `test/unit/adapters/node/node-hook-runner.test.ts` — existing describe
  `adapters/node NodeHookRunner — isRunnable` builds runners with fake ops (`stat:` option,
  line ~60 factory; rows at ~88–135 for ENOENT, directory, mode 0o644, Windows). Add a sibling
  describe for `find` reusing that factory.
- `src/adapters/memory/memory-hook-runner.ts` — class `MemoryHookRunner(outcomes)`, `calls`,
  `run` records then answers `outcomes[name] ?? SKIPPED`. Add `find(lookup)` =
  `Promise.resolve(lookup.name in this.outcomes)`; it must NOT push to `recorded` (`calls` lists
  runs only). Document that on `find`.
- `test/unit/adapters/memory/memory-hook-runner.test.ts` (80 lines) — extend.
- `reports/api.json` — regenerated, never hand-edited.

### TDD steps

1. RED — node runner `find`: Given an executable regular file (mode 0o755, isFile true), When
   `find({ name: 'prepare-commit-msg', hooksDir: '/h' })`, Then true and the stat path is
   `/h/prepare-commit-msg` (assert the path the fake `stat` received by recording it in an
   array, not a call count). Fails: `sut.find` is undefined (TypeError).
   Same describe, separate `it`s (they fail the same way until GREEN): stat rejects ⇒ false;
   directory ⇒ false; mode 0o644 on linux ⇒ false; mode 0o644 with platform `win32` ⇒ true.
2. RED — memory runner `find`: Given `new MemoryHookRunner({ 'post-commit': { kind: 'ran', exitCode: 0, stdout: '', stderr: '' } })`,
   When `find` for `post-commit` ⇒ true, for `prepare-commit-msg` ⇒ false, and `calls` stays
   `[]` after both. Fails: `find` is undefined.
3. GREEN — add the port member and both implementations.
4. REFACTOR — share the script-path join in the node runner; JSDoc on both `find`s.
5. Regenerate `reports/api.json` with `npm run docs:json`; check the diff only touches the
   `HookRunner` entry plus typedoc id renumbering.

### Gate

`npx vitest run test/unit/adapters/node/node-hook-runner.test.ts test/unit/adapters/memory/memory-hook-runner.test.ts && npm run check:types && ./node_modules/.bin/biome check src/ports/hook-runner.ts src/adapters/node/node-hook-runner.ts src/adapters/memory/memory-hook-runner.ts test/unit/adapters/node/node-hook-runner.test.ts test/unit/adapters/memory/memory-hook-runner.test.ts && npm run check:spelling`

### Commit

`feat(hooks): let a hook runner report whether a hook would run`

## Part 2 — The sequencer's message-hook step, `commit.cleanup`, and the lookup primitive

### Context

All symbols here are **internal** (exported from their module only, never added to
src/application/primitives/index.ts or any barrel): `hookExists`, `applySequencerMessageHook`,
`sequencerCleanup`. `ParsedConfig.commit.cleanup` is a field on an existing exported type
(it reaches the public surface if the primitives barrel's `export type *` carries it): run
`npm run docs:json` in this part and commit reports/api.json if it changed (a generated file,
kept out of the backticked list on purpose).
Consumers land in Parts 3–6 (sequential parts in one PR).

Files:
- `src/application/primitives/run-hook.ts` — private `invokeHook(ctx, name, input)`: returns
  `undefined` with no runner; else `assertNoValuelessConfig(ctx, 'core', undefined, ['hookspath'])`,
  `readConfig(ctx)`, request with `hooksDir: resolveHooksDir(config.core?.hooksPath, ctx.layout)`.
  Extract private `hooksDirOf(ctx): Promise<string>` (guard + read + resolve) and use it in
  `invokeHook`. Add exported:
  ```ts
  /** git's find_hook: whether the hook would run. No runner ⇒ false; a runner without `find`
   *  is treated as having every hook. */
  export const hookExists = async (ctx: Context, name: HookName): Promise<boolean> => {
    const runner = ctx.hooks;
    if (runner === undefined) return false;
    if (runner.find === undefined) return true;
    return runner.find({ name, hooksDir: await hooksDirOf(ctx) });
  };
  ```
  Note the order: the valueless `core.hooksPath` guard runs only when a runner with `find` is
  wired, exactly like `invokeHook` (runner-less contexts never read it).
- `test/unit/application/primitives/run-hook.test.ts` — top describes `primitives/run-hook resolveHooksDir`
  (empty hooksPath ⇒ `NO_HOOKS_SUBDIR` sentinel) and `primitives/run-hook runHook`. Add
  `primitives/run-hook hookExists`. Build contexts with `createMemoryContext({ hooks })` and seed
  config the way the file already does for `core.hooksPath` rows (reuse its seeding helper).
- `src/application/commands/internal/commit-hooks.ts` — has `applyCommitMessageHooks` (unchanged;
  it writes whenever a runner is wired, always cleans, runs `commit-msg`), `hookRefusal`,
  `HookRun<T>`, `type MessageCleanup = 'whitespace' | 'strip'`. Add:
  ```ts
  /** git's sequencer commit: COMMIT_EDITMSG is written when prepare-commit-msg exists, or always
   *  (`alwaysWrite`: the two-parent merge -C); the hook's text comes back uncleaned. */
  export const applySequencerMessageHook = async (
    ctx: Context, message: string, options: { readonly alwaysWrite: boolean },
  ): Promise<string>
  ```
  Body per design § 2: `exists = await hookExists(ctx, 'prepare-commit-msg')`; neither ⇒
  return `message`; write `${ctx.layout.gitDir}/COMMIT_EDITMSG`; not exists ⇒ return `message`;
  `runHook(ctx, 'prepare-commit-msg', { args: [path, 'message'] })`; return
  `ctx.fs.readUtf8(path)`. Never refuses an empty result (PL13, design M8).
  Add `sequencerCleanup(mode: string | undefined): (message: string) => string`: `'strip'` ⇒
  `sanitizeMessage(stripComments(m), { allowEmpty: true })`; `'whitespace'` or `'scissors'` ⇒
  `sanitizeMessage(m, { allowEmpty: true })`; anything else (unset, `verbatim`, `default`,
  `bogus`, `STRIP` — case-sensitive, design M5) ⇒ identity. Name the three literals as constants.
  Helpers already imported there: `sanitizeMessage`, `stripComments` (from
  internal/commit-message.ts), `runHook`.
- `test/unit/application/commands/internal/commit-hooks.test.ts` (503 lines) — extend with two
  describes. Use the scripted runner from test/unit/application/commands/fixtures.ts
  (`scriptedHookRunner(() => ctx, script)`; `HookScript.installed: false` ⇒ `skipped`;
  `rewrite` writes over args[0]; the log records the file bytes the hook saw) and
  `MemoryHookRunner` (has `find` after Part 1).
- `src/application/primitives/config-read.ts` — `ParsedConfig.commit?: { readonly gpgSign?: boolean }`
  (line ~192), internal accumulator type (~1423, `commit?: { gpgSign?: boolean }`), and
  `mergeCommit(acc, sec)` (~2076) which reads only `gpgsign`. Add `cleanup?: string` to both
  types (JSDoc: `commit.cleanup`, raw, unknown values kept — the reader maps them) and read key
  `cleanup` (case-insensitive key, value kept verbatim) when `value !== null`. A valueless entry
  is not stored (the refusal is Part 3's entry-point guard, DC-P1).
- `test/unit/application/primitives/config-read.test.ts` — next to `Given [commit] gpgsign = true`
  (~7960) add cleanup rows; the row `Given [commit] with only a non-gpgsign key` (~7976) uses
  `template` and stays valid.

### TDD steps

1. RED — `hookExists`: no runner ⇒ false (fails: not exported, import error → write the
   test file block, the whole suite fails to load; that is the expected failure). Then the
   same describe: a runner without `find` (plain `{ run }` object) ⇒ true; a runner with `find`
   ⇒ its answer, and the lookup it received is `{ name: 'prepare-commit-msg', hooksDir: '<gitDir>/hooks' }`
   (record received lookups in an array); `core.hooksPath` absolute ⇒ that dir; empty ⇒ the
   `NO_HOOKS_SUBDIR` sentinel dir; valueless `core.hooksPath` ⇒ throws the same
   `CONFIG_MISSING_VALUE` data as `runHook` does in the existing valueless row (copy its asserted
   fields).
2. GREEN — extract `hooksDirOf`, add `hookExists`. GUARD: the existing `runHook` /
   `runInformationalHook` rows stay green (same resolution, extracted).
3. RED — `applySequencerMessageHook` (fails: not exported):
   - no runner, `alwaysWrite: false` ⇒ returns the message, COMMIT_EDITMSG absent
     (`ctx.fs.exists` false);
   - `MemoryHookRunner({})` (find ⇒ false), `alwaysWrite: false` ⇒ no file, `calls` = [];
   - `MemoryHookRunner({})`, `alwaysWrite: true` ⇒ file = message, `calls` = [];
   - no runner, `alwaysWrite: true` ⇒ file written (design § 2: git has no runner-less mode);
   - scripted runner with `prepare-commit-msg: { rewrite: 'c3\n\n# hookc\nadded  \n\n' }` ⇒ the log's
     single call is `{ name: 'prepare-commit-msg', args: ['<gitDir>/COMMIT_EDITMSG', 'message'], file: 'c3\n' }`
     and the return is the rewrite **verbatim**;
   - `rewrite: ''` ⇒ returns `''` (no throw);
   - `exitCode: 1` ⇒ throws `HOOK_FAILED` with `hook: 'prepare-commit-msg'`, `exitCode: 1`
     (try/catch, assert `.data`), and the file holds the original message.
4. GREEN — implement it.
5. RED — `sequencerCleanup` (fails: not exported): one `it.each` over
   `[mode, input, expected]` using the M1 input `c3\n\n# hookc\nadded  \n\n`:
   `strip` ⇒ `c3\n\nadded\n`; `whitespace` and `scissors` ⇒ `c3\n\n# hookc\nadded\n`;
   `undefined`, `verbatim`, `default`, `bogus`, `STRIP` ⇒ input unchanged; `strip` on
   `# only\n` ⇒ `''`. Then config: `[commit]\n  cleanup = strip\n` ⇒ `commit.cleanup === 'strip'`;
   `cleanup = Bogus` ⇒ `'Bogus'` (raw); `[commit]\n  cleanup\n` (valueless) ⇒ `commit` undefined;
   `gpgsign = true` + `cleanup = whitespace` ⇒ both fields.
6. GREEN — mapper + config read.
7. REFACTOR — named constants for the cleanup literals and for `'message'`; functions <20 lines.
8. `npm run docs:json`; commit reports/api.json with this part when it changed.

### Gate

`npx vitest run test/unit/application/primitives/run-hook.test.ts test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/primitives/config-read.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/run-hook.ts src/application/commands/internal/commit-hooks.ts src/application/primitives/config-read.ts test/unit/application/primitives/run-hook.test.ts test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/primitives/config-read.test.ts && npm run check:spelling`

### Commit

`feat(hooks): look up prepare-commit-msg and read commit.cleanup for sequencer commits`

## Part 3 — Flat-runner picks fire prepare-commit-msg and post-commit (breaking)

### Context

First part where a returning method can throw (`rebase.run`, `continue`, `skip`, and `pull` with
`rebase`, under a refusing `prepare-commit-msg`): carries `!` and the BREAKING CHANGE footer
(DC-4 A). No new exported symbol.

Files:
- `src/application/commands/rebase.ts` (2692 lines; use symbol navigation):
  - `replayOne(ctx, source, cData, ourId, { reflogAction, onEmpty })` (~447) → returns
    `ReplayOutcome`; on a clean non-empty merge calls `commitPick(ctx, outcome.mergedTree, cData, ourId, reflogAction)`.
    Fast-forward (`cData.parents[0] === ourId`) returns before any hook (R2).
  - `commitPick` (~475): `resolveCurrentIdentity`, `createCommit({ tree, parents: [ourId], author, committer, message: cData.message, extraHeaders: [] })`,
    `updateRef(HEAD, id, { expected: ourId, reflogMessage: rebasePickReflog(subjectLine(cData.message), reflogAction) })`,
    `clearMergeMsg`. Change: before the commit, `message = await pickMessage(ctx, cData.message)`
    where `pickMessage` = `applySequencerMessageHook(ctx, m, { alwaysWrite: false })` then
    `sequencerCleanup((await readConfig(ctx)).commit?.cleanup)`; commit `message`; reflog subject
    from `subjectLine(message)`; after `clearMergeMsg`, `runInformationalHook(ctx, 'post-commit')`.
    The tree stays `outcome.mergedTree` (computed before the hook, S1). Split so each function
    is <20 lines.
  - `ReplayOutcome` (~245): add `| { readonly kind: 'hook-refused'; readonly error: TsgitError }`;
    `replayOne` wraps the commit in `hookRefusal(() => commitPick(...))` and maps `refused` to it.
    `LineOutcome` (~677) already has the same member.
  - `advanceFlat` (~870) `case 'hook-refused'` today does `stopOnConflict(ctx, rc, { index, cur }, [], rewritten)`
    then throws (octopus only). Branch on `rc.todo[index].action`: `merge` keeps today's call;
    `pick` calls a new `stopOnPickRefusal(ctx, rc, index, flat)` then throws `outcome.error`.
    `stopOnPickRefusal` = `stopOnEmptyFlat`'s body (~909: `persistStop(ctx, rc, index, { source, cData, message: cData.message }, flat.rewritten)`
    which writes message + MERGE_MSG for a single-parent commit, then `writeCherryPickHead(ctx, source)`)
    **without** `assertDiffConfigValid` (that belongs to `concludeEmptyStop`, the empty stop
    only). Extract the shared persist+CHERRY_PICK_HEAD into one helper used by both;
    `concludeEmptyStop` (~2345) keeps its status-config check.
  - Never route a pick through `stopOnConflict` (it writes `conflictMergeMsg`, i.e.
    `c2\n\n# Conflicts:\n`, git writes `c2\n`).
  - DC-P1 A: at the top of `rebaseRun` (~1039, right after `assertOperationalRepositoryWithDiffConfig`),
    `rebaseContinue` (~1172) and `rebaseSkip` (~1400), call
    `assertNoValuelessConfig(ctx, 'commit', undefined, ['cleanup'])`
    (from src/application/primitives/internal/valueless-config-guard.ts; throws
    `configMissingValue(key, source, line)`). Before placing it, pin its order against one
    earlier refusal git reports (e.g. a valueless cleanup with a rebase already in progress:
    which error wins) in a mktemp throwaway; place the guard so the first refusal matches.
- `test/unit/application/commands/rebase.test.ts` (6987 lines) — flat rows. Fixtures: `scriptedHookRunner`,
  `HookScript`, `ScriptedHookCall` from ./fixtures.js (a runner with no `find` ⇒ every hook
  "exists"); `seedScriptedReword` (~2343) shows the seeding pattern (`createMemoryContext({ hooks: runner })`,
  `init`, `setUser`, `writeAddCommit`); `rebaseRewrites(runner)` (~59). `MemoryHookRunner`
  (with `find`) for the absent-hook rows.
  After GREEN, existing flat rows that assert a whole hook log will gain the pick pairs: update
  only those whose new lines are exactly `prepare-commit-msg [<gitDir>/COMMIT_EDITMSG, message]`
  + `post-commit` per pick (pinned P1). Any other diff is a finding: stop and report.
- `test/unit/application/commands/rebase-merges.test.ts` — only if a flat `rebaseMerges` row's
  hook log changes for its picks (`scriptedHookRunner` at ~372 and ~807); same rule.
- `test/integration/rebase-merges-interop.test.ts` (1632 lines) — helpers: `DATED_ENV` (~64),
  `commitFile` (~96), `forked(opts)` (~118), `setUp(label, shape)` (~175), `readGit`, `state(dir)`
  (~194), `tsgitAt`, `rebaseBoth(dirs, gitArgs, input)` (~213), `hooked(label, shape)` (~1008,
  installs MERGE_HOOKS + post-rewrite log), `rebaseSettled` (~1016, returns the tsgit error).
  - Lesson 073 first: extend `state()` with `CHERRY_PICK_HEAD` (add to the `merge` file list),
    `editMsg` = COMMIT_EDITMSG cut at git's editor block (the text before
    `\n# Please enter the commit message`; tsgit never writes that block — ADR-1322 — so the cut
    is a no-op on tsgit's side; say so in a one-line comment) and `index: git(dir, 'ls-files', '-s')`.
    Run the whole suite before adding rows: a new red is a finding to report, not to absorb.
  - `mergeHookLines` (~1071) and the comment above it ("git also fires … for every pick, which
    tsgit does not") go; the row `When the first head fails to merge, then the stop is continued with nothing staged`
    (~1078) compares full logs instead (`readHookLog(ours)` vs `readHookLog(theirs)`, at the stop
    and after continue). That row turns red at GREEN (tsgit's pick `p` now fires) — fix it here.
- `test/integration/rebase-hook-log.ts` — `hookScript(name)` shell lines, `HookFlag = 'fail' | 'rewrite' | 'stage' | 'empty'`,
  `setHookFlag(dir, flag, name, onlySource = '')` writes `hook-<flag>-<name>` with that content.
  Add flags: `append` (`printf '\n# hookc\nadded  \n\n' >> "$1"`) and `refuse-subject`
  (exit 1 when `head -n1 "$1"` equals the flag file's content). Place both after the message
  dump and before `exit 0`, beside the existing flag lines. Update the `setHookFlag` JSDoc: the
  4th argument is the flag file's content (the source a `fail` matches, the subject a
  `refuse-subject` matches).

Interop rows to add in this part (describe `Given a forked topic under logging pick hooks`, plain
`git rebase main` vs `rebaseRun(tsgitAt(ours), { upstream: 'main' })`, hooks installed with
`installHookLog` **before** the run on both sides):
J1 (P1/P4: all four commit hooks installed; full logs equal; 4 pairs, no `pre-commit`/`commit-msg`),
J5-plain (`rewrite` flag: `log --format=%B` and `reflog --format=%gs` equal),
J6-plain (`append`: `git cat-file commit HEAD` bodies equal),
J7-plain (`it.each` over `strip`, `whitespace`, `scissors`, `verbatim`, `bogus` set with
`git config commit.cleanup` on both: `cat-file` bodies of every new commit equal),
J8 (no hook, `strip`, a topic commit whose message is `c4\n\n# kept comment\n` made with
`commit --cleanup=verbatim`: bodies equal),
J9-plain (`empty` flag, and `strip` + `rewrite`-to-comment: empty bodies and `rebase (pick):`
reflog lines equal, no throw),
J10 E1–E4, E6 (COMMIT_EDITMSG bytes: no hook / `post-commit` only / non-executable
`prepare-commit-msg` / `core.hooksPath ''` / with the hook),
J11 (`refuse-subject c2`: git exits 1, tsgit throws `HOOK_FAILED` with `hook` and `exitCode`;
extended `state()` equal; no `post-commit` after the refused line),
J11b (lesson 069, `-r` with `refuse-subject c2` — next line `label`, PL2 — and with
`refuse-subject y` — PL3: `state()` equal),
J14-pick (`it.each` over `continue`/`skip`/`abort` after J11, flags cleared, log truncated: history,
reflog, hook log, `post-rewrite` groups equal),
X1-pick (git continues tsgit's J11 stop and tsgit continues git's: `log --format=%P %s` and hook
logs equal; lesson 028),
J15 (`fail` on `post-commit`: both complete, logs equal),
J16 (a `post-commit` that installs a logging `prepare-commit-msg` after the first call: logs
equal),
J17-plain (`stage` on `prepare-commit-msg`, and on `post-commit`: `git ls-tree -r --name-only`
of every new commit equal, `z` absent from the first, no refusal).
J4/J15 are regression pins and may be green on main; every other row must be shown red on main
first (run it before GREEN).

### TDD steps

1. RED — lesson 073: extend `state()`, run the full rebase-merges-interop suite on the
   unchanged code. Expected reds: only rows that run a pick with `prepare-commit-msg` installed
   (git writes COMMIT_EDITMSG for the pick, tsgit does not yet — e.g. the octopus-refusal
   `continue`/`skip` rows that then pick `q`); they turn green at step 3. Any other red is a
   finding: report it before going on.
2. RED — unit, flat pick fires the pair: scripted runner (no `find`), two topic commits replayed
   onto an advanced base, When `rebaseRun({ upstream })`, Then the log (names + args) is
   `[pcm [<gitDir>/COMMIT_EDITMSG, 'message'], post-commit, pcm …, post-commit, post-rewrite [rebase]]`
   and the pcm `file` bytes are each commit's original message; with
   `prepare-commit-msg: { rewrite: 'NEW c2\n\n# hookc\nadded  \n\n' }` the commit message is
   that text verbatim and the HEAD reflog reads `rebase (pick): NEW c2`. Fails: today the log
   holds only `post-rewrite` and the original message is committed.
   Same step, separate `it`: `MemoryHookRunner({})` ⇒ no COMMIT_EDITMSG file afterwards and
   `calls` names are `post-commit`, `post-commit`, `post-rewrite` (the runner is still asked to
   run post-commit; it skips). Fails: no `post-commit` call today.
   Same step: `hooks: false` / no runner ⇒ no COMMIT_EDITMSG (GUARD: passes today and after).
   Same step: fast-forwarding picks (topic already on upstream's tip lineage) ⇒ no hook call
   (GUARD, R2).
3. GREEN — `commitPick` runs `applySequencerMessageHook`, commits its text uncleaned with the
   reflog subject of that text, then `post-commit`. No cleanup yet.
4. RED — cleanup: the same rewrite with `[commit] cleanup = strip` ⇒ `NEW c2\n\nadded\n`
   (fails: step 3 commits verbatim); `whitespace` ⇒ `NEW c2\n\n# hookc\nadded\n`.
   Same step, GUARD: `rewrite: ''` ⇒ empty message, reflog `rebase (pick):` with no trailing
   space (`sanitizeReflogMessage` already trims it).
4b. GREEN — apply `sequencerCleanup(config.commit?.cleanup)` after the hook (the `pickMessage`
   helper).
5. RED — refused pick (R6): `prepare-commit-msg: { exitCode: 1 }` on a 2-commit flat rebase ⇒
   try/catch `HOOK_FAILED` (`hook: 'prepare-commit-msg'`, `exitCode: 1`); HEAD = the base
   (the first pick refused); files: rebase-merge `message` = MERGE_MSG = the original message
   (no `# Conflicts:`), CHERRY_PICK_HEAD = REBASE_HEAD = the commit + `\n`, no `amend`;
   COMMIT_EDITMSG = original message; no `post-commit` in the log after the refusal. Fails: today
   the commit lands (no hook) and the run returns `rebased`.
6. GREEN — `hook-refused` outcome + `stopOnPickRefusal`.
7. RED — DC-P1: valueless `[commit]\n\tcleanup\n` ⇒ `rebaseRun` throws `CONFIG_MISSING_VALUE`
   (assert key/source/line data like the existing valueless rows) and HEAD/branch unchanged, no
   rebase state dir; from a refused stop, `rebaseContinue` and `rebaseSkip` throw the same and
   the stop files are unchanged; `rebaseAbort` succeeds. Fails: no guard today.
8. GREEN — the three guard calls.
9. Interop: the J-rows listed in Context (red on main first, green now); un-cut the
   `mergeHookLines` row. Run `npx vitest run test/integration/rebase-interop.test.ts` too:
   a flat row there that now diffs only by pinned pick pairs is updated here (it would add
   that file to this part — report it in the handback); anything else is a finding.
10. REFACTOR — functions <20 lines, no duplicated persist logic between the empty and refused
    pick stops.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-merges-interop.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts test/integration/rebase-hook-log.ts && npm run check:spelling`

### Commit

Message file (outside the worktree, `git commit -F`), header ≤ 100 chars, lower-case subject:

```
fix(rebase)!: fire prepare-commit-msg and post-commit on every pick, as git does

BREAKING CHANGE: with a prepare-commit-msg hook that exits non-zero, rebase.run, rebase.continue, rebase.skip and pull with rebase now stop on the pick and throw HOOK_FAILED where they returned; a valueless commit.cleanup now throws CONFIG_MISSING_VALUE.
```

## Part 4 — The recreated two-parent `merge -C` fires the pair

### Context

No new exported symbol. Not breaking beyond Part 3's footer (same methods, same error).

Files:
- `src/application/commands/internal/rebase-merges-steps.ts` (489 lines):
  - `recreateTwoHead(ctx, step)` (~393): `keepOriginal` / `keepUpToDate` return before any hook
    (R3: kept merges fire nothing — leave them). Clean branch today:
    `commitMerge(ctx, step, merged.mergedTree, [theirs.id], twoHeadReflog(step))`. Change: run
    `applySequencerMessageHook(ctx, step.original.message, { alwaysWrite: true })` inside
    `hookRefusal`; on `refused`, `persistMergeStop(ctx, theirs.id, step.original.message)` (~443;
    MERGE_HEAD without `\n`, MERGE_MODE `never` rendered `no-ff`, MERGE_MSG verbatim) and return
    `{ kind: 'hook-refused', error }` (the `MergeStepOutcome` member exists, ~214); on `done`,
    clean with `sequencerCleanup(config.commit?.cleanup)`, call
    `commitMerge(ctx, step, tree, [theirs.id], rebaseMergeReflog(subjectLine(message), step.reflogAction), message)`,
    then `runInformationalHook(ctx, 'post-commit')`. AUTO_MERGE must survive a refusal (git keeps
    it = index tree; `commitMerge` is what removes it).
  - `twoHeadReflog(step)` (~470) takes the message instead of the step (or inline it).
  - Octopus arm (`commitOctopus`, `runMergeHooks`) is untouched.
- `test/unit/application/commands/internal/rebase-merges-steps.test.ts` (770 lines) — extend for
  `recreateMerge` two-head rows.
- `test/unit/application/commands/rebase-merges.test.ts` (1458 lines) — `scriptedHookRunner` rows
  (~372, ~807 `live` script) for end-to-end `rebaseRun({ rebaseMerges: true })`.
- `src/application/commands/rebase.ts` — only if `advanceFlat`'s merge arm needs a change (it
  should not: Part 3 kept `stopOnConflict(…, [])` for `merge`, which records `[merge, HEAD]` in
  rewritten-list and writes the original message). Do not edit if not needed.
- `test/integration/rebase-merges-interop.test.ts` — un-cut the helpers that cut pick lines:
  `mergeCommitHooks` (~508: drop the "a pick after the merge is out of the comparison" slice;
  keep the editor-template filter — comment lines, sizes — per ADR-1322 and say so),
  `resumeHooks` (~1027: drop the slice at the next pick `q`; the `fired` arrays at ~1209 gain
  q's pair for `continue` and for `skip`), `octopusWindow` (~1002) and the inline `mergeHooks`
  (~879) only where their slice exists solely to cut pick lines.

Interop rows to add (`-r`, `rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true })`, hooks
installed before the run): J2 (all four hooks: full logs equal, 5 pairs, the merge's 4th),
J5-r (`rewrite`: bodies and reflogs, incl. `rebase (merge): rewritten by prepare-commit-msg`),
J6/J7-merge (bodies of `HEAD~1` = the merge, per mode), J9-r (`empty`: empty merge body,
`rebase (merge):`), J10-E5 (topic tip = the merge, `post-commit` only: COMMIT_EDITMSG =
merge message), J12 (`refuse-subject` with the merge subject: `HOOK_FAILED`; `state()` equal incl.
MERGE_HEAD, MERGE_MODE, rewritten-list with merge → HEAD, refs-to-delete with three labels —
PL1), J14-merge (`continue`/`skip` after J12), X1-merge, J17-r (`stage`: per-commit trees
equal, merge included).

### TDD steps

1. RED — steps unit: a two-head `recreateMerge` with a scripted runner (no `find`) ⇒ log
   `[pcm [<gitDir>/COMMIT_EDITMSG, 'message'] file = original message, post-commit]`, merge
   committed with two parents, reflog `rebase (merge): <subject>`. Fails: no hook call today.
2. RED — `MemoryHookRunner({})` (no pcm) ⇒ COMMIT_EDITMSG = the original message anyway (E5),
   `calls` = [post-commit]; no runner ⇒ COMMIT_EDITMSG written too (R10). Fails: not written.
3. GREEN — wire the pair with `alwaysWrite: true`; commit the hook's text uncleaned, reflog
   subject from it. No cleanup yet.
4. RED — cleanup: `rewrite: 'NEW m\n\n# c\n'` with `strip` ⇒ `NEW m\n`, reflog
   `rebase (merge): NEW m` (fails: step 3 commits verbatim). GREEN: apply `sequencerCleanup`.
5. RED — refusal: `exitCode: 1` ⇒ outcome `hook-refused` carrying `HOOK_FAILED`; MERGE_HEAD = theirs
   (no `\n`), MERGE_MODE `no-ff`, MERGE_MSG = original, AUTO_MERGE present, HEAD unmoved, no
   `post-commit`. End-to-end in rebase-merges.test.ts: `rebaseRun` throws `HOOK_FAILED`,
   rewritten-list ends with `<merge> <HEAD>`, no CHERRY_PICK_HEAD. Fails: commit lands today.
6. GREEN — refusal branch.
7. GUARD — kept merge (`keepsOriginalParents`) and up-to-date merge fire nothing and write no
   COMMIT_EDITMSG (pass before and after).
8. Interop rows + un-cuts (red on main first for J2/J5-r/J6/J7/J9-r/J10-E5/J12/J14/X1/J17-r).
9. REFACTOR — `recreateTwoHead` <20 lines (extract `commitTwoHead`).

### Gate

`npx vitest run test/unit/application/commands/internal/rebase-merges-steps.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-merges-steps.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): fire prepare-commit-msg and post-commit on a recreated merge -C, as git does`

## Part 5 — Interactive pick, and the pick step of edit and reword, fire the pair

### Context

No new exported symbol.

Files:
- `src/application/commands/rebase.ts`:
  - `produceOnto(ctx, inst, cData, head, reflog: string, onEmpty): Promise<Produced>` (~1659):
    fast-forward via `fastForwardProduced` (no hook, R2), `mergeUnderLock`, `becameEmpty`, then
    `commitAndAdvance(ctx, { tree, parent: head, expected: head, author, message: cData.message, reflog })`.
    Change `reflog` to `(subject: string) => string`; between the empty check and the commit run
    the Part 3 `pickMessage` (hook + cleanup) inside `hookRefusal`; commit the cleaned message
    with `reflog(subjectLine(message))`; then `runInformationalHook(ctx, 'post-commit')`.
    Reuse the Part 3 helper — do not duplicate it.
  - `Produced` (~1646) gains `| { readonly kind: 'pick-refused'; readonly error: TsgitError }`;
    `Step` (~1638) gains the same `pick-refused` kind, distinct from the reword amend's
    `hook-refused` (which carries `created`).
  - `stepPick` / `stepEdit` / `stepReword` (~1683/1703/1729) pass `rebasePickReflog`,
    `rebaseEditReflog`, `rebaseRewordReflog` (from src/domain/reflog/reflog-messages.ts;
    check each one's arity — `rebasePickReflog(subject, action?)` must be wrapped so the default
    action is kept) and pass `pick-refused` through.
  - `replayStep` (~2254): route `pick-refused` to a new `stopOnInteractivePickRefusal(ctx, line, replay, error)`:
    `persistInteractiveStop(ctx, line.ic, line.index, { ...stoppedLineFields(line, line.cData.message), rewritten: replay.rewritten, mergeMsg: line.cData.message })`,
    then `writeCherryPickHead(ctx, line.inst.oid)`, then throw. No `amend` (R4: even for `edit`).
    This is `stopOnEmptyPick`'s shape (~2331, which calls `concludeEmptyStop`) minus the
    status-config check: share the persist part, as Part 3 did for the flat runner.
  - The reword amend (`amendMessage`, `stopOnHookRefusal` ~2316) is unchanged.
- `test/unit/application/commands/fixtures.ts` — `HookScript` (~298: `exitCode`, `installed`,
  `rewrite`, `effect`) and `scriptedHookRunner` (~321). Add `readonly refuses?: (call: ScriptedHookCall) => boolean`:
  when set, `exitCode` applies only to the calls it accepts (the call carries `name`, `args`,
  `file` — the message bytes the hook saw). Covers a hook refusing source `commit` only (the
  amend: `call.args[1] === 'commit'`), `message` only (the pick), or one meld's input (Part 6).
  Needed because a pcm `exitCode: 1` now refuses the reword's pick step before its amend.
- `test/unit/application/commands/rebase.test.ts`:
  - `describe.each(['pre-commit', 'prepare-commit-msg', 'commit-msg'])('Given a %s hook that exits 1')`
    (~2509, "When a reword amends … stopping on the picked commit"): for `prepare-commit-msg` the
    refusal now hits the pick step. Keep the amend-refusal coverage by scripting
    `{ exitCode: 1, refuses: (call) => call.args[1] === 'commit' }` for pcm in that table; add
    the pick-step refusal as new rows.
  - Rows ~2740–2830 (edit-stop continue under pcm) and ~6460–6650, ~6860–6910 (group re-commit,
    pcm rewrite/refusal) assert hook logs: after GREEN they gain pick pairs where a pick runs;
    update only those diffs (pinned P3/I1/I2), report any other.
- `test/integration/rebase-interop.test.ts` (3468 lines) — interactive helpers in the K-rows block
  (~2040–2100): `withRepo`, `tsgitStep(dir, '--continue' | '--skip')`, `startBoth(files, lines)`
  (builds the topic, `gitRebaseTodo(peer, 'main', todo)`, `repo.rebase.run({ upstream, interactive })`),
  `stateFile`, `pair.{peer,ours}`; `startHooked(COMMIT_HOOKS)` (~2579 block) installs hooks
  before the run; `hookLog(dir)` (~2601) names oids by first appearance and drops editor lines.
  From rebase-hook-log.ts: `gitRebaseTodo`, `gitRebaseStep`, `installHookLog`, `readHookLog`,
  `truncateHookLog`, `setHookFlag` (incl. Part 3's `refuse-subject`).

Interop rows to add: J3 (all-`pick`, `reword` line 2 — the pick pair precedes the amend's four
—, `edit` line 2 then `continue`: full `hookLog` equal), J4 (fast-forwarding interactive picks:
empty logs, COMMIT_EDITMSG untouched — regression pin, may be green on main), J13
(`refuse-subject` on the line-2 commit for `pick`, `edit`, `reword` — the reword's amend sees
its new message, so only the pick step matches —: git exits 1, tsgit throws
`HOOK_FAILED`; `stateFile` of message, done, git-rebase-todo, git-rebase-todo.backup, no `amend`,
CHERRY_PICK_HEAD, MERGE_MSG, COMMIT_EDITMSG, `ls-files -s` equal).

### TDD steps

1. Fixture: add `refuses` to `HookScript` and honour it in `scriptedHookRunner`. GUARD: every
   existing suite using the fixture stays green (no script sets it yet).
2. RED — interactive all-`pick` with a scripted runner ⇒ pick pairs in the log, each pcm file =
   the original message. Fails: no hook today.
3. RED — `edit` line ⇒ the pair fires for the edit's pick, then `stopped`; `reword` line with
   message `R` ⇒ log = pick pair (`file` = original message), then the amend's
   `pre-commit`, pcm `[…, 'commit', 'HEAD']`, `commit-msg`, `post-commit`; reflogs
   `rebase (edit): <subject>` / `rebase (reword): <hooked subject>` for the pick step.
   Fails: no pick-step hooks today.
4. GREEN — `produceOnto` with the reflog builder + `pickMessage` + `post-commit`.
5. RED — pick-step refusal for `pick`, `edit`, `reword` (pcm `{ exitCode: 1, refuses: (call) => call.args[1] === 'message' }`):
   `HOOK_FAILED` data; HEAD = previous commit; message = MERGE_MSG = original;
   CHERRY_PICK_HEAD present; no `amend` file; `done` ends with the refused line; remaining todo
   excludes it. Fails: commit lands today.
6. GREEN — `pick-refused` + `stopOnInteractivePickRefusal`.
7. GUARD — reword amend refusal with `refuses: (call) => call.args[1] === 'commit'` keeps
   today's stop (HEAD = the picked commit, no CHERRY_PICK_HEAD) — the ~2509 table.
8. Update existing log assertions per Context; interop J3/J4/J13 (red on main first except J4).
9. REFACTOR.

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/fixtures.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): fire the pick hooks on interactive pick, edit and reword steps, as git does`

## Part 6 — fixup and squash melds fire the pair (DC-5 A)

### Context

No new exported symbol.

Pinned behaviour this part reproduces (PL5–PL12): every meld (not only the last) fires
`prepare-commit-msg <COMMIT_EDITMSG> message` (when it exists) then `post-commit`, before the
existing `post-rewrite amend`. The text the hook gets and the cleanup after it:

| Meld | Hook input | After the hook |
|---|---|---|
| not last | the combined template (today's `joinMeldGroup` non-last value) | R4 mapping of `commit.cleanup` (unset ⇒ verbatim) |
| last, group is fixup-only | the group base's message **verbatim** (git's message-fixup; today tsgit strips the template's comments instead — M10 needs the base's `# hookc` lines kept) | R4 mapping (unset ⇒ verbatim; PL11: empty commits) |
| last, group holds a squash | today's final message input: `group.inline ?? stripComments(template)` — i.e. the hook then the existing `sanitizeMessage(…, { allowEmpty: false })` strip | always strip (DC-P2 A); empty ⇒ `EMPTY_COMMIT_MESSAGE` refusal (PL12) |

A refusal (`HOOK_FAILED`, or `EMPTY_COMMIT_MESSAGE` on a last squash) leaves the existing meld
stop (`persistInteractiveStop(ctx, ic, index, meldStopFields(line, replay))` — the conflicted
meld's stop: amend = HEAD, current-fixups, message-squash, rewritten-pending, message-fixup for
fixup-only, MERGE_MSG = template) then throws. PL5/PL6 match that writer file for file; no
CHERRY_PICK_HEAD.

Open check (do first, in a throwaway): whether git's last squash sees the inline squash message
(`group.inline`) or the template when a squash carries one; tsgit's interactive API carries an
inline squash message git's todo cannot. If the bytes cannot be pinned, keep `group.inline`
as the hook input and record that in the handback.

Files:
- `src/application/commands/rebase.ts`:
  - `meldGroupMember(ctx, inst, cData, head, group, isLast, onEmpty): Promise<MeldOutcome>`
    (~1946): after `meldEmptiesGroup`, `message = joinMeldGroup(group, inst, cData, isLast)`,
    then `commitAndAdvance({ …, message, reflog: rebaseActionReflog(inst.action, subjectLine(message)), carried })`.
    Insert the hook (`applySequencerMessageHook(…, { alwaysWrite: false })`) and the per-row
    cleanup between them inside `hookRefusal`; reflog subject from the committed message;
    `post-commit` after the ref update. `MeldOutcome` (~1923) gains
    `{ kind: 'hook-refused'; error }`.
  - `joinMeldGroup` (~1986): the last fixup-only member returns `group.baseMessage` verbatim (the
    message the hook gets); the squash case keeps `group.inline ?? stripComments(template)` and
    moves the `sanitizeMessage(…, { allowEmpty: false })` after the hook. Keep the existing
    Stryker-equivalence comment only if still true; otherwise drop it (never add new ones).
  - `replayMeld` (~2090): route `hook-refused` to `persistInteractiveStop(… meldStopFields(line, replay))`
    then throw (the conflict branch at ~2109 shows the call).
  - `fixupOnlyMessage` (~1876) already decides fixup-only (`members.every(action === 'fixup')`);
    reuse it or the same predicate.
- `test/unit/application/commands/rebase.test.ts` — meld rows (search `fixup`, `squash`,
  `message-squash`); group re-commit rows (~6460–6650) assert logs that gain meld pairs: update
  only pinned diffs.
- `test/integration/rebase-interop.test.ts` — K-rows block: `recommitWindow` (~2737, "git fires
  commit hooks for every pick, tsgit only for a re-commit") now compares the whole log: delete
  the split and its comment, compare `readHookLog` in full. Add J18 (I3/I4/M10/M11 via
  `append`: hook logs and `git cat-file commit` bodies of the group commit equal; PL7/PL8 two-member
  groups; PL9 under `strip`), meld refusal rows (PL5/PL6 via `refuse-subject` on the meld's
  input first line — `c1` for the fixup, `# This is a combination of 2 commits.` for the
  squash — with `stateFile` of the group files and MERGE_MSG equal, then `continue` equal),
  PL11/PL12 (`empty` on the meld call).
- `docs/known-divergences.md` — amend the ADR-1322 row (line ~135, "COMMIT_EDITMSG editor
  template"): add the last `squash` meld to the editor paths, and state that under
  `commit.cleanup` = `verbatim`/`whitespace`/`scissors` git's commit itself keeps the editor
  block, which tsgit does not write (DC-P2 A). Keep its pin block format (the lines under it,
  ~139).

### TDD steps

1. RED — `pick c1, fixup c2` with a scripted runner whose pcm appends `\n# hookc\nadded  \n\n`
   (use `effect` reading/writing args[0], or `rewrite` with the full expected text): log has a
   pair for the meld before its `post-rewrite amend`; the group commit body =
   `c1\n\n# hookc\nadded  \n\n\n# hookc\nadded  \n\n` (M10). Fails: no meld hook, and the body
   today is the stripped base.
2. RED — `pick c1, squash c2` same hook ⇒ body `c1\n\nadded\n\nc2\n\nadded\n` (M11).
3. RED — `pick c1, fixup c2, fixup c3` ⇒ two meld pairs; the first meld commit (reachable as the
   reflog's previous HEAD entry) = template + hook text verbatim, reflog
   `rebase (fixup): # This is a combination of 2 commits.` (PL7).
4. GREEN — hook + per-row cleanup + `post-commit` in `meldGroupMember`; `joinMeldGroup`
   change.
5. RED — `commit.cleanup = strip` on the PL9 shapes ⇒ cleaned meld bodies; pcm emptying the
   last fixup ⇒ empty body, no throw (PL11); emptying the last squash ⇒ `EMPTY_COMMIT_MESSAGE`
   and the meld stop (PL12). RED for whatever step 4 did not cover; GUARD otherwise.
6. RED — meld refusal: rebase `pick c1, fixup c2` (and `squash c2`) onto the topic's own base, so
   `pick c1` fast-forwards (no hook, R2) and the meld is the only `prepare-commit-msg` call; pcm
   `{ exitCode: 1 }` ⇒ `HOOK_FAILED`, stop files per
   PL5/PL6 (amend = HEAD, current-fixups, message-squash, rewritten-pending, message-fixup only
   for fixup), no CHERRY_PICK_HEAD. Fails: no meld hook today.
7. GREEN — `hook-refused` route in `replayMeld`.
8. Interop rows + `recommitWindow` un-cut; ledger row edit.
9. REFACTOR — `meldGroupMember` <20 lines (extract `meldMessage(ctx, group, inst, cData, isLast)`).

### Gate

`npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling`

### Commit

`fix(rebase): fire the pick hooks on fixup and squash melds, as git does`

## Part 7 — Document the hooks picks, merges and melds fire

### Context

Docs-only part (no src delta). Files:
- `docs/use/commands/rebase.md` — section `## Hooks the sequencer fires` (~line 246): table rows
  exist for `reword` amend, group re-commit, `continue` commit, octopus. Delete the sentence
  "Ordinary picks and a two-parent `merge -C` do not yet fire `prepare-commit-msg` or
  `post-commit`." Add rows: "Pick (also the pick step of `edit` and `reword`)", "Two-parent
  `merge -C`", "`fixup` / `squash` meld": `prepare-commit-msg` (`COMMIT_EDITMSG message`) …
  `post-commit` (the meld also `post-rewrite amend`). Extend the refusing-hook bullet (a pick
  and a meld stop as on a conflict — pick: plain message, MERGE_MSG, CHERRY_PICK_HEAD, no amend;
  merge: MERGE_HEAD, MERGE_MODE; meld: the group files — then `HOOK_FAILED`; a last squash whose
  hook empties the message throws `EMPTY_COMMIT_MESSAGE`; a pick, a merge or another meld commits
  an empty message). Extend the `COMMIT_EDITMSG` bullet (a pick or meld writes it only when
  `prepare-commit-msg` exists; `merge -C` always). Add one bullet: the message these commits get is
  cleaned per `commit.cleanup` (`strip`, `whitespace`/`scissors`, anything else verbatim; a last
  squash always strips) and a valueless `commit.cleanup` refuses `run`, `continue`, `skip` with
  `CONFIG_MISSING_VALUE`. Add `CONFIG_MISSING_VALUE` to `## Throws` (~279) if it is not listed.
  A hook-staged change: rides into the next commit, no refusal.
- `docs/use/recipes.md` — `## Hook integration` (~84): one paragraph for custom runners: an
  optional `find({ name, hooksDir })` answers git's hook lookup; without it tsgit assumes every
  hook exists, so a pick writes `COMMIT_EDITMSG` before asking `run`.

### TDD steps

1. GUARD — `npm run check:doc-coverage` and `npm run check:spelling` pass before the edit.
2. Edit both docs (no code).
3. GUARD — the same two commands pass after; every statement matches a pin (PL/P/M/E/R rows).

### Gate

`npm run check:spelling && npm run check:doc-coverage`

### Commit

`docs(rebase): document the hooks picks, merges and melds fire`

## Part 8 — D-7 bench pair for the per-pick hook lookup

### Context

Test-infra-only part (bench + design record). Files:
- `test/bench/rebase-pick-hooks.bench.ts` — new, tsgit-only, layout of
  test/bench/status-racy-window.bench.ts (`benchScenario(given, whenThen, async () => ({ teardown, sut }))`
  from ./support/bench-dsl.js, `removeSync` from ./support/fixture-scratch.js, `openRepository`
  from src/index.node.ts, fixture under `os.tmpdir()` with prefix `tsgit-bench-rebase-pick-hooks-`).
  Fixture: `main` with one extra commit; `topic` with N = 200 commits, one new file each. Before
  each sample restore `topic` to its original tip and check it out through tsgit's API; the
  DSL has no per-sample setup (vitest bench hooks do not run), so both rows do the same restore
  inside `sut` and its cost cancels in the ratio. Rows:
  - A: `repo.rebase.run({ upstream: 'main' })` on `openRepository({ cwd })` (node runner wired,
    no hook files).
  - B (floor twin, same process): the same rebase on `openRepository({ cwd, hooks: false })`
    plus 2×N synchronous probes `statSync(p, { throwIfNoEntry: false })` of
    `<gitDir>/hooks/prepare-commit-msg` and `<gitDir>/hooks/post-commit` (the two lookups git
    makes per pick).
  - Defect twin (measured once, NOT committed): B + one `writeFileSync` + one `readFileSync` of
    `<gitDir>/COMMIT_EDITMSG` per pick.
- `docs/design/sequencer-pick-commit-hooks.md` — § 7 "D-7 bench pair": record the measured A/B
  ratio on the fixed code, the defect-twin ratio, machine/load note, and the gate (between the
  two). Also correct § Pinned matrix R row R2's refs-to-delete to three labels (PL1).

Quiet machine first: `uptime` load < 2 and no foreign Stryker/vitest process (memory: quiet-machine
check); run benches through the repo's bench script so the transpile hook is used (the Node type
stripper biases timing). Median of ≥ 9 samples; two runs.

### TDD steps

1. Write the bench (A and B); run `npx vitest bench test/bench/rebase-pick-hooks.bench.ts --run`
   (or the repo's bench runner command from package.json `bench:*`) twice; record medians.
2. Add the defect twin locally, measure, remove it.
3. Set the gate between the A/B ratio and the defect ratio; write the three numbers and the gate
   into design § 7. If A/B ≥ the defect ratio, stop and escalate `{ unit, reason, options }`.
4. GUARD — `npm run check:types` and biome on the bench file.

### Gate

`npm run check:types && ./node_modules/.bin/biome check test/bench/rebase-pick-hooks.bench.ts docs/design/sequencer-pick-commit-hooks.md && npm run check:spelling`

### Commit

`test(bench): pair a hooked pick rebase with its hook-lookup floor twin`

## Part 9 — Size caps after a clean rebuild

### Context

Files: `.size-limit.json` (entries "Core (main entry)", "Facade (Node shim)", "Facade (memory
shim)", "Primitives", "Browser bundle (no-build)" at 382.17 kB, "Command (…)" rows; headroom is
~100 B). Rule (user's standing order): never ask; clean-rebuild first (`rm -rf dist .wireit`,
then `npm run build`), run `npm run check:size`, read every failing row, raise each failing
cap to its measured size plus the repo's usual small margin, in a `chore(size)` commit. If
`check:size` is green after the clean rebuild, this part commits nothing and says so.

### TDD steps

1. GUARD — clean rebuild, `npm run check:size`; list failing rows with measured sizes.
2. Raise only the failing caps.
3. GUARD — `npm run check:size` green.

### Gate

`npm run check:size && npm run check:spelling`

### Commit

`chore(size): raise the caps the sequencer hook lookup grew`
