# Plan — rebase-todo-backup-default-picks

> Source: design doc docs/design/rebase-todo-backup-default-picks.md · Rulings: ADR-1303 (DC-1 A:
> ship 32.102 at the filing bar), ADR-1304 (DC-2 A: one `backup: { header, todo }` carrier),
> ADR-1305 (DC-3 B: a `fresh` thunk builds the default todo at the first stop of a fresh run),
> ADR-1306 (DC-4 A: interactive instruction lines carry the ` # empty` mark). Out of scope, no
> part touches them: `--autosquash` / `--exec` / `--reapply-cherry-picks` / `--no-keep-empty`
> (B15–B18), `--edit-todo` (B13), interactive `--rebase-merges`, the header's 7-character
> abbreviation.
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
  files in its `### Context` block, is two parts. What counts is a path in backticks:
  backtick the files the part CREATES or EDITS, and write read-only reference paths in
  plain text.

## Shared facts (every part reads this first)

Conventions. Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')` (or the
2-level `describe('Given …, When …')` shortcut), `// Arrange` / `// Act` / `// Assert`. The
system under test is the FUNCTION, bound to `sut` (`const sut = rebaseRun;` then
`const result = await sut(…)`): never bind `sut` to a result value — the test-pyramid check
`sutBindsResult` fails otherwise. Error data asserted via try/catch on `.data` (code AND the
key/value), never `toThrow(Class)` alone. No call-count spies (lesson 011): assert files and
results. No ADR / backlog / phase / design-row ids (B9, M1, R7, DC-4 …) in source or test text.
No suppression comments of any kind (no `@ts-ignore`, `biome-ignore`, `v8 ignore`, new
`Stryker disable`). 100% coverage; every conjunct of a new guard gets its own row. Small
functions (<20 lines), early returns, no boolean parameters, named constants (the mark text
` # empty` is one named constant in src/domain/rebase/todo.ts).

TDD discipline. One RED per function, run before its code: write the test, run it, see it fail
for the stated reason, then write the code. Never batch REDs across functions, and never write
an interop row's code before the row has been seen red. A test that already passes at its step
is a GUARD (say why it passes), never RED.

Tooling. Implementer agents have no MCP tools: read with sed/awk line ranges, edit with Edit.
The rtk hook rewrites `grep` / `cat` / `npx vitest --version`; use `rtk proxy grep …` for raw
grep and keep gate commands as written. A command whose output may pass ~100 lines writes to a
file in the scratchpad; read back only what matters.

Probe protocol (any git or tsgit probe). Run in a `mktemp -d` throwaway, never the worktree:
`GIT_*` scrubbed, `HOME` = a fresh temp dir, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, `merge.conflictStyle=merge`, author/committer dates `1700000000 +0000`,
`GIT_EDITOR=true`. tsgit probe: a `run.mjs` importing `<worktree>/src/index.node.ts`, run as
`node --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs run.mjs`
(the transpile hook; never the Node type stripper). macOS has no `timeout`.

Code map today (verified on this branch; line numbers approximate):

| File | Symbol | Today |
|---|---|---|
| src/domain/rebase/todo.ts | `RebaseTodoEntry` (six commit verbs, `oid`, `subject`), `RebaseLabelLine`, `RebaseResetLine`, `RebaseMergeLine`, `serializeRebaseTodo`, `parseRebaseTodo` | `parseRebaseTodo` already reads `pick <oid> # s # empty` as subject `s # empty` |
| src/domain/rebase/todo-help.ts | `RebaseBackupHeader`, `rebaseTodoBackup(picks, header)` | serializes any line list + `# Rebase a..b onto c (<n> command[s])` + help. Unchanged by this plan |
| src/domain/rebase/index.ts | barrel | internal (no public entry re-exports domain/rebase) |
| src/application/commands/internal/original-empty.ts | `isOriginallyEmpty(ctx, data)` | tree equals first parent's tree (or the empty tree for a root) |
| src/application/commands/internal/rebase-state.ts | `RebaseStop.backupHeader?` (~line 81), `RescheduledPick.backupHeader` (~129, required `\| undefined`), `RescheduledLine.backupHeader` (~149), `writeRebaseStop` (~200), `writeRescheduled` (~240), `writeRescheduledPick` (~260), `writeRescheduledLine` (~284) | both writers build the backup from `fullTodo` = done + remaining (rescheduled: `done.slice(0, -1)` + remaining); `end` counts `fullTodo.length` |
| src/application/commands/rebase.ts | `ReplayContext.backupHeader?` (~511), `persistStop` (~533, a `Stryker disable` spread over `backupHeader` at ~553), `refuseResetStep` (~629), `refuseDirtyIndexBeforeFirstPick` (~701), `RescheduleSides.backupHeader?` (~728), `refuseRescheduled` (~747), `planTodo` (~916), `startReplay` (~1009, sets `backupHeader: backupHeaderOf(upstream, headCommit, onto)`), `backupHeaderOf` (~1037), `InteractiveContext.backupHeader?` (~1637), `persistInteractiveStop` (~1663, a `Stryker disable` spread over `backupHeader` at ~1680), `refuseInteractiveLine` (~2059, calls `refuseRescheduled(ctx, ic, …)`), `rebaseRunInteractive` (~2184, inline header object) | resumes (`rebaseContinue` ~1100, ~2254, ~2397) build contexts with no `backupHeader` |
| same | `buildTodoEntries(ctx, oids)` (~282), `resolveRebaseReplay` import (~114, from internal/rebase-replay.ts), `isOriginallyEmpty` import (~102), `RebaseBackupHeader` type import (~35) | `tsconfig` has `exactOptionalPropertyTypes`: an optional field is spread only when set |

Fixtures (interop, git side; the tsgit twin is built by the same git commands in a second dir).
All commits under `DATED_ENV`. `main`: `base` adds `a` = `1\n2\n3\n`.

| Name | Build | Notes |
|---|---|---|
| S | `other` off main: `ox` adds `x` = `x\n` and `w` = `w\n`. `withO` off main: `o-y` adds `y`, `o-x` adds `x`, `o-z` adds `z` (each `<f>\n`) | = `setUpEmptyPick` in test/integration/rebase-empty-pick-stop-interop.test.ts. `o-x` becomes empty on `other` |
| A | S, then `other` gains `oq` (adds `q` = `q\n`) and `oa` (`a` = `U\n2\n3\n`); `withO` gains `o-q` (adds `q` = `q\n`, patch-identical to `oq`), `o-empty` (`commit --allow-empty`), `fixup! o-y` (adds `v` = `v\n`), `o-conf` (`a` = `W\n2\n3\n`) | git's default todo: 6 picks, `o-q` absent, `o-empty` line ends ` # empty` |
| R | main, `other` as S; `withO`: `o-y` adds `y`, `o-f` adds `f` = `f\n`, `o-unf` removes `f`; then an untracked `f` = `untracked\n` is written to the worktree | `o-f` is refused before it runs (rescheduled-pick writer) |
| E | S, then `withO` gains `o-empty` (`--allow-empty`) and `o-conf` (`a` = `W\n2\n3\n`); `other` gains `oa` (`a` = `U\n2\n3\n`) | flat and `--rebase-merges` both stop on `o-conf`'s conflict |

Pinned git 2.56.1 facts (design matrices B, X, M): the backup is written once, at the start of
an interactive or flat run, and holds the generated todo: one `pick` per commit of
`sequencer_make_script` (`<upstream>...<head>` right side, `--cherry-pick`, no merges, oldest
first), whatever the editor did, with `# Rebase <up>..<orig> onto <onto> (<n> commands)` counting
those picks. No resume rewrites it. A commit empty by origin (tree equals its first parent's,
or the empty tree for a root) gets ` # empty` after its subject in the generated lines, and the
mark is in every file built from them (backup, `done`, `git-rebase-todo`, flat, `--rebase-merges`
and interactive). git keeps whatever text follows the verb when the editor changes only verbs.

Target shape (design §1–§3; names are binding, bodies are the implementer's):

    // internal/rebase-state.ts — exported, internal only
    export interface RebaseTodoBackup {
      readonly header: RebaseBackupHeader;
      readonly todo: ReadonlyArray<RebaseTodoLine>;
    }
    // RebaseStop / RescheduledPick / RescheduledLine: `readonly backup?: RebaseTodoBackup;`
    // replaces backupHeader; the writers serialize rebaseTodoBackup(backup.todo, backup.header)

    // rebase.ts — module-private
    interface FreshStop {
      readonly backup: RebaseTodoBackup;
      readonly mark: (lines: ReadonlyArray<RebaseTodoLine>) => ReadonlyArray<RebaseTodoLine>; // Part 3
    }
    // ReplayContext / InteractiveContext / RescheduleSides: `readonly fresh?: () => Promise<FreshStop>;`

    // domain/rebase/todo.ts
    export const markOriginallyEmpty = (
      lines: ReadonlyArray<RebaseTodoLine>,
      emptyOids: ReadonlySet<string>,
    ): ReadonlyArray<RebaseTodoLine> => …
    // internal/original-empty.ts
    export const originallyEmptyOids = (
      ctx: Context,
      oids: ReadonlyArray<ObjectId>,
    ): Promise<ReadonlySet<ObjectId>> => …

Public surface (decided up front): every new symbol is INTERNAL. `markOriginallyEmpty` is
re-exported from the internal barrel src/domain/rebase/index.ts only; `originallyEmptyOids` and
`RebaseTodoBackup` are exported from their internal modules only; `FreshStop` is module-private.
No public barrel, facade, `Repository` method, error code, doc page or `reports/api.json` change:
no surface gate applies. knip (`check:dead-code`) treats test files as entries (vitest plugin),
so Part 1's exports are not dead before Part 3 consumes them.

Requirement map: R1 → Part 2 (default todo, every interactive path) and Part 3 (B9's mark) ·
R2 → Part 2 (count, patch-identical excluded) · R3 → Part 2 (GUARD: flat / merges bytes) and
Part 3 (mark only) · R4 → Part 2 (X1, X2 rows) and Part 3 (X3 row on A) · R5 → Part 1 (domain
mark, empty set) and Part 3 (wired on every path) · R6 → Part 2 (lazy thunk + no-stop GUARD) ·
R7 → Part 3 (`withoutTodoBackup` removed).

Why parts share files (plan-lint overlap warnings): rebase.ts is the one module the replay
lives in; Part 2 swaps the carrier and adds the `fresh` thunk, Part 3 adds the mark to the same
thunk and helpers. The unit sibling suite and the new interop file grow one row family per part.
Merging Parts 2 and 3 breaks the 6-file / 5-cycle sizing.

Phase-boundary reminders (not parts): bundle size caps sit within ~100 B; after review, rebuild
clean (`rm -rf dist .wireit`) and raise them in a `chore(size)` commit. `reports/api.json`
should not move (no public change); confirm with `npm run docs:json` at the boundary. Backlog
tick for 32.102 is the documentation phase's.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | How the interop rows feed git its edited todo | A: the test writes git's generator text itself (`git log --reverse --right-only --cherry-pick --no-merges --format='%H %P %T %s' <up>...withO`, ` # empty` appended when the commit's tree equals its first parent's tree, or the empty tree for a root), changes only verbs and order, and hands it to `-c sequence.editor="cp <file>"` · B: a POSIX `awk` sequence-editor script rewriting verbs/order inside git's real generated todo, `mv` over `$1` · C: compare only the backup and ignore `done` / live todo when they disagree | A | A reuses the existing `cp` harness (no `.bak`/tmp litter, no awk dialect drift between macOS and CI), and git's own backup, compared byte for byte, proves the hand-built set and mark are the generator's. B is equally faithful but adds a shell program to every row. C hides M3 |
| DC-P2 | Where the unit rows for the default todo and the mark live | A: a new top-level `describe` appended to test/unit/application/commands/rebase-empty-pick.test.ts, reusing its `seedEmptyPick` (S) plus a new `seedDefaultTodo` extension · B: a new sibling suite rebase-todo-backup.test.ts with its own copied seed · C: the 5.8k-line rebase.test.ts | A | S is `seedEmptyPick` already (o1 = o-y, o2 = o-x, o3 = o-z); B duplicates ~60 lines of seed; C is already past every reading budget |
| DC-P3 | X3 as a cross-tool row (the design pins git's own continue) | A: tsgit starts A interactively, every line `pick` (stops empty at `o-x`); git `--continue` re-stops at `o-conf`'s conflict; the backup equals the one tsgit wrote and the git-started twin's · B: git-only row (git starts and continues), no tsgit in it · C: drop X3, X1/X2 suffice | A | A pins the resume rule on fixture A (marked backup) across tools; B tests git, not tsgit; C leaves the marked backup unpinned across a resume |

## Part 1 — git's ` # empty` mark and the set of commits empty by origin

### Context

Commit type `fix(rebase):` (D-6: no type a caller sees changes). Pure building blocks the
`fresh` thunk uses in Part 3. Both new exports are INTERNAL (see Shared facts → Public surface).

Files created / edited:
- `src/domain/rebase/todo.ts` — add `markOriginallyEmpty(lines, emptyOids)` and the named
  constant for ` # empty` (a space, `#`, space, `empty`). For each line whose `action` is one of
  the six commit verbs (`RebaseTodoEntry`: `pick`, `reword`, `edit`, `squash`, `fixup`, `drop`)
  and whose `oid` is in `emptyOids`, return a copy with the mark appended to `subject`. `label`,
  `reset` and `merge` lines are returned as they are (a `merge` carries an `oid`: it must still
  be left alone). Never mutate the input. The six verbs already exist as `RebaseTodoAction`; a
  `ReadonlySet` of them (or a type guard) is the filter — name it, do not inline the list twice.
  Add one sentence to the file's top JSDoc: the generator's mark is subject text, so it
  round-trips through `parseRebaseTodo`.
- `src/domain/rebase/index.ts` — add `markOriginallyEmpty` to the re-export block of ./todo.js
  (alphabetical inside the braces).
- `test/unit/domain/rebase/todo.test.ts` — new `describe('Given markOriginallyEmpty')` block
  after the `parseRebaseTodo` block (~line 54–132).
- `test/unit/domain/rebase/todo.properties.test.ts` — new properties (lenses 1 and 4 of
  .claude/workflow/property-testing.md fit: round-trip with the mark; a counting invariant).
  Generators from test/unit/domain/rebase/arbitraries.ts (read-only): `arbRebaseTodoList`,
  `arbRebaseMergesTodo`, `arbOid`. Pick the empty set as `fc.subarray` of the generated lines'
  oids. `numRuns` 200 for the round-trip, 100 for the invariant.
- `src/application/commands/internal/original-empty.ts` — add
  `originallyEmptyOids(ctx, oids)`: walk `oids` in order, read each commit
  (`readCommitData`, exported by src/application/commands/internal/history-rewrite.ts beside the
  already-imported `treeOf`), and keep the previous commit's tree: when the commit's first
  parent IS the previous oid, compare against that kept tree (no read); otherwise fall back to
  `isOriginallyEmpty(ctx, data)` (which reads the parent's tree, or uses
  `emptyTreeOid(ctx.hashConfig)` for a root). Return a new `ReadonlySet<ObjectId>`. Keep each
  function under 20 lines (extract the per-commit verdict).
- `test/unit/application/commands/internal/original-empty.test.ts` — NEW suite. Build commits
  directly in a seeded context like test/unit/application/commands/internal/rebase-replay.test.ts
  lines 1–80 does (`buildSeededContext` from test/unit/application/primitives/fixtures.ts,
  `writeObject` blobs, `writeTree`, `createCommit` with a fixed `AuthorIdentity`). Cover
  `isOriginallyEmpty` through the new function only if its own rows are missing (there is no
  eponymous suite today; keep the existing behaviour pinned by one GUARD row).

Read-only: src/domain/rebase/todo-help.ts (`rebaseTodoBackup` is unchanged), the design's §3.

Surface gates: none (internal). Do not touch src/application/commands/rebase.ts in this part.

### TDD steps

1. RED (todo.test.ts) 'Given a todo with one line of each commit verb whose oid is in the set,
   When markOriginallyEmpty runs, Then each subject ends with " # empty"' (`it.each` over the six
   verbs) — fails: `markOriginallyEmpty` is not exported (TypeError: not a function).
2. GREEN — `markOriginallyEmpty` + the barrel entry.
3. GUARD (todo.test.ts) 'Given label, reset and merge lines whose oid (merge) is in the set,
   When …, Then they are returned unchanged' — passes because step 2 wrote the verb filter (it
   kills the filter-removal mutant). Also 'Given a commit line whose
   oid is not in the set, Then it is unchanged', and 'Given the input array, Then it is not
   mutated' (compare to a frozen copy).
4. GUARD (todo.test.ts) 'Given "pick <oid> # s # empty", When parsed then serialized, Then the
   bytes round-trip' — passes today: the subject regex captures the rest of the line.
5. GUARD (todo.properties.test.ts) 'Given an arbitrary todo and an arbitrary subset of its oids,
   When marked, serialized and parsed, Then the marked lines round-trip' and 'Then exactly the
   commit-verb lines whose oid is in the subset change, each by the mark suffix' (count them;
   do not recompute the expected lines with a copy of the function).
6. RED (original-empty.test.ts) 'Given a linear range base → c1 (adds f) → c2 (--allow-empty
   tree) → c3 (adds g), When originallyEmptyOids runs over [c1, c2, c3], Then the set is {c2}' —
   fails: `originallyEmptyOids` is not exported.
7. GREEN — `originallyEmptyOids` with the previous-tree reuse and the read fallback.
8. GUARD rows (original-empty.test.ts), each isolated: an empty ROOT commit (tree = the empty
   tree) is in the set; a commit whose first parent is NOT the previous oid in the list (list
   `[c3, c2]` out of order, or a commit on another branch) gets the right verdict through the
   fallback (one row where the fallback says empty, one where it says not empty — this pair kills
   a mutant forcing the reuse branch); an empty list gives an empty set.
9. REFACTOR — named constant for the mark; no duplicated verb list.

### Gate

```
npx vitest run test/unit/domain/rebase/todo.test.ts test/unit/domain/rebase/todo.properties.test.ts test/unit/application/commands/internal/original-empty.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/rebase/todo.ts src/domain/rebase/index.ts src/application/commands/internal/original-empty.ts test/unit/domain/rebase/todo.test.ts test/unit/domain/rebase/todo.properties.test.ts test/unit/application/commands/internal/original-empty.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): build git's empty-by-origin todo mark and the set of commits it marks`

## Part 2 — the backup holds git's default pick todo, built at the first stop of a fresh run

### Context

Commit type `fix(rebase):` (D-6). ADR-1304 (carrier) and ADR-1305 (lazy thunk). No mark yet:
`FreshStop` has only `backup` in this part; Part 3 adds `mark`. Every row here uses fixtures
with no commit empty by origin (S, R), so the mark is not needed for them to pass.

Files edited / created:
- `src/application/commands/internal/rebase-state.ts` — add and export (internal)
  `interface RebaseTodoBackup { header: RebaseBackupHeader; todo: ReadonlyArray<RebaseTodoLine> }`
  (readonly fields). Replace `RebaseStop.backupHeader?` with `readonly backup?: RebaseTodoBackup`
  (rewrite its JSDoc: git writes the backup once, from the generated todo, at the first stop of a
  fresh run; a resume omits it and leaves the file untouched). Replace the required
  `backupHeader: RebaseBackupHeader | undefined` of `RescheduledPick` and `RescheduledLine` with
  the same optional `backup?`. In `writeRebaseStop` and `writeRescheduled`, write
  `rebaseTodoBackup(stop.backup.todo, stop.backup.header)` when `stop.backup !== undefined`;
  `fullTodo` stays and feeds `end` only.
- `test/unit/application/commands/internal/rebase-state.test.ts` — the `STOP` fixture
  (~line 52–67) swaps `backupHeader` for `backup: { header, todo: DEFAULT_TODO }` where
  `DEFAULT_TODO` differs from done (`pick T1, pick T2`) + remaining (`pick T3`) in BOTH verb and
  order, e.g. `reword T3, pick T2, pick T1`, so a `fullTodo` regression cannot produce it.
  Rows to update: the backup row (~112–123), the `RESCHEDULED` constants of the reset-step block
  (~395–402) and the refused-pick block (~452–460), the rescheduled backup row (~570–583) and the
  "no backup when none is given" row (~585–597, becomes `backup` omitted). `end` rows keep
  counting done + remaining.
- `src/application/commands/rebase.ts` — replace `backupHeader?` on `ReplayContext`,
  `RescheduleSides` and `InteractiveContext` with `readonly fresh?: () => Promise<FreshStop>`
  (module-private `FreshStop { readonly backup: RebaseTodoBackup }`; import the type from
  ./internal/rebase-state.js beside the writers). One shared helper (suggested name
  `freshStopLines`) takes the sides and the stop's `done` / `remaining`, awaits `sides.fresh?.()`
  and returns `{ done, remaining }` plus `backup` only when the thunk is set (early return, no
  boolean parameter). Use it in `persistStop`, `refuseResetStep`,
  `refuseDirtyIndexBeforeFirstPick`, `refuseRescheduled` (it serves both flat and interactive
  through `RescheduleSides`) and `persistInteractiveStop`. Delete the two `Stryker disable` spread
  comments over `backupHeader` (~553 and ~1680) with the spreads. Make `backupHeaderOf`
  (~1037) the single header builder: `rebaseRunInteractive` (~2184) stops inlining its header.
  `startReplay` (~1009): `fresh: async () => ({ backup: { header: backupHeaderOf(upstream,
  headCommit, onto), todo } })` where `todo` is the planned todo already in scope (flat and
  `--rebase-merges`: the bytes stay today's). `rebaseRunInteractive`: `fresh` builds the default
  todo as `buildTodoEntries(ctx, await resolveRebaseReplay(ctx, { upstream: plan.upstream, head:
  plan.headCommit }))`, inside the thunk so a run that never stops pays nothing. Drop the
  `RebaseBackupHeader` type import if nothing else uses it. Resume contexts (~1100, ~2254, ~2397)
  stay without `fresh`.
- `test/unit/application/commands/rebase-empty-pick.test.ts` — append a top-level
  `describe('rebaseRun -i todo backup', …)` (DC-P2 A). Reuse `seedEmptyPick` (o1 = o-y, o2 = o-x,
  o3 = o-z) and `readMerge`. Add one seeder `seedDefaultTodo(extra)` that calls `seedEmptyPick`
  and then, when asked, checks out `other` to add an `oq` commit (adds `q` = `q\n`) and back on
  `withO` adds `oqTwin` (adds the same `q` = `q\n`: patch-identical), or adds a conflict pair
  (`other` gains `oa` with `a` = `U\n2\n3\n`, `withO` gains `oc` with `a` = `W\n2\n3\n`). Expected
  backup bytes come from `rebaseTodoBackup` imported from src/domain/rebase/index.ts with the
  `pick` lines built from the seed's oids and subjects and a header of `slice(0, 7)` oids.
- `test/integration/rebase-todo-backup-interop.test.ts` — NEW. Copy the harness shape of
  test/integration/rebase-empty-pick-stop-interop.test.ts (read-only): its header JSDoc with an
  `@proves` block (`surface: rebase, rebase.continue`, `bucket: cross-tool-interop`,
  `unique: the interactive todo backup holds git's generated pick list on every stop and survives
  every resume`, `interopSurface: rebaseMerge`), `DATED_ENV`, `dated`, `commitFile`, `emptyTwin`
  (fake `Date` at `EPOCH * 1000` before `openRepository({ cwd })`, `afterEach(vi.useRealTimers)`),
  `walkFiles` / `readDirBytes`, `startGitFromTodo` (`-c sequence.editor=cp <file>`), the
  `ROW_TIMEOUT` of 60 s, `describe.skipIf(!GIT_AVAILABLE)`, a `beforeAll` mkdtemp root and
  `afterAll` rm. Helpers from test/integration/interop-helpers.ts: `GIT_AVAILABLE`, `runGit`,
  `runGitEnv`, `tryRunGitWithExit`. Git's todo text follows DC-P1 A: a `generatedLines(dir,
  upstream)` helper (`log --reverse --right-only --cherry-pick --no-merges --format=%H %P %T %s
  <upstream>...withO`) and a `todoFrom(lines, plan)` that applies `[verb, index]` pairs (verb
  and order change only). The tsgit side gets `interactive` from the same oids and verbs; a
  `reword` passes the commit's own subject as `message` so both tools write the same commit.

Read-only: src/application/commands/internal/rebase-replay.ts (`resolveRebaseReplay` walk),
src/domain/rebase/todo-help.ts, test/unit/application/commands/rebase.test.ts rows ~313 (flat
backup header `(3 commands)`) and ~3077 (backup exists after a meld stop) — both GUARDs.

Surface gates: none (`RebaseTodoBackup` is internal; `FreshStop` is module-private).

### TDD steps

1. RED (rebase-state.test.ts) 'Given a stop carrying a backup whose todo differs from done and
   remaining, When writeRebaseStop persists it, Then the backup is rebaseTodoBackup(backup.todo,
   backup.header)' — fails: the writer reads `backupHeader`, which the fixture no longer sets, so
   no backup file exists (ENOENT).
2. RED (rebase-state.test.ts) the same for `writeRescheduledPick` and for `writeRescheduledLine`
   (two rows, one per exported writer) — fail the same way.
3. GREEN — the carrier in rebase-state.ts, and in rebase.ts the `fresh` thunk + `freshStopLines`
   with BOTH defaults equal to today's bytes: flat = the planned `todo`; interactive = the full
   planned instruction list (`todo` from `planInteractive`, folded prefix included). Existing
   suites stay green.
4. GUARD (rebase-state.test.ts) isolated rows: 'Given no backup, When writeRebaseStop / the
   rescheduled writers persist, Then no backup file is written'; 'Then end still counts done +
   remaining'. GUARD (rebase.test.ts, unchanged) the flat backup header row ~313.
5. RED (rebase-empty-pick.test.ts) `it.each` over instruction lists on S, each asserting the
   backup equals `pick o1, pick o2, pick o3` with `(3 commands)`: `reword o2` (empty stop), `edit
   o2` (empty stop), `drop o1` first (empty stop at o2), `edit o1` (edit stop), the reorder `o2,
   o3, o1` (empty stop); on the conflict pair (`seedDefaultTodo`, default = o1, o2, o3, oc): a
   squash meld conflict stop `pick o1, drop o2, pick o3, squash oc` and a plain conflict stop
   `pick o1, drop o2, pick o3, pick oc` (both drop o2, or its empty stop comes first). Fails: the
   backup holds the caller's verbs / order.
6. RED (rebase-empty-pick.test.ts) 'Given `edit o1, pick o3, pick oqTwin` (oqTwin
   patch-identical to other's oq), When the run stops at the edit, Then the backup is `pick o1,
   pick o2, pick o3` with (3 commands)' — fails: the instruction list is backed up. 'Given addF
   (adds f) and removeF (removes f) after o3 and an untracked f in the worktree, When `reword o1,
   drop o2, pick o3, pick addF, pick removeF` runs and addF is refused, Then the backup is the five
   default picks' — fails: the instructions are backed up (rescheduled-pick writer).
7. RED (interop) rows, each run and seen red before step 8: B1 `reword o-x`, B2 `edit o-x`, B3
   `drop o-y`, B4 `edit o-y`, B5 reorder `o-x, o-z, o-y` — whole `rebase-merge/` directory
   byte-equal (`readDirBytes`) plus `git-rebase-todo.backup` asserted on its own; B8 `edit o-y`
   then each of `reword`, `edit`, `squash`, `fixup`, `drop` on `o-x` (`it.each`) — backup
   byte-equal; B11 fixture R `reword o-y` with `o-f` refused — tsgit throws
   `WORKING_TREE_DIRTY` (assert `.data.code` and `.data.untracked` = `['f']` via try/catch), git
   exits 1, backup byte-equal; B12 `rebase -i main`
   (all picks fast-forward, upstream `main`) with `edit o-x` — backup byte-equal.
8. GREEN — the interactive `fresh` builds the default todo with `resolveRebaseReplay` +
   `buildTodoEntries` (steps 5–7 pass).
9. GUARD (interop) X1: git starts S with `edit o-y, pick o-x, edit o-z`, tsgit
   `repo.rebase.continue()` to its next stop — backup unchanged byte for byte (no resume writes
   it). X2: tsgit starts the same todo, `git rebase --continue` to the next stop — backup
   unchanged. B14 regression pin: a stop with `drop o-y` started by git and by tsgit, then
   `git -c rebase.missingCommitsCheck=error rebase --edit-todo` with a `GIT_SEQUENCE_EDITOR`
   that removes the `o-z` line (`sequence.editor` = a `cp` of a prepared todo without it), then
   `git rebase --continue`: both twins give the same exit codes, the same `dropped` file and the
   same stderr. GUARD (rebase-empty-pick.test.ts) 'Given an interactive run that never stops,
   Then no rebase-merge directory exists' (true today; pins R6 by files, no spy).
10. REFACTOR — one header builder; `freshStopLines` under 20 lines; no leftover `backupHeader`
    identifier anywhere (`rtk proxy grep -rn backupHeader src test` is empty).

### Gate

```
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-todo-backup-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): back up git's generated pick todo at the first interactive stop, as git does`

## Part 3 — every fresh stop writes git's ` # empty` mark, and the empty-stop rows compare the backup

### Context

Commit type `fix(rebase):` (D-6). D-2 (default todo, flat and `--rebase-merges` files) and
ADR-1306 (interactive instruction lines). Depends on Part 1 (`markOriginallyEmpty`,
`originallyEmptyOids`) and Part 2 (`fresh`, `freshStopLines`).

Files edited:
- `src/application/commands/rebase.ts` — `FreshStop` gains
  `readonly mark: (lines: ReadonlyArray<RebaseTodoLine>) => ReadonlyArray<RebaseTodoLine>`. One
  builder (suggested `freshStopOf(ctx, header, defaultTodo)`) computes
  `originallyEmptyOids(ctx, <oids of the default todo's commit-verb lines>)` (import from
  ./internal/original-empty.js beside `isOriginallyEmpty`), sets
  `mark = (lines) => markOriginallyEmpty(lines, empty)` (import from the domain/rebase barrel),
  and returns `{ backup: { header, todo: mark(defaultTodo) }, mark }`. Both `startReplay` and
  `rebaseRunInteractive` thunks call it. `freshStopLines` passes `done` and `remaining` through
  `mark` when the thunk is set; this covers flat, `--rebase-merges` and interactive stops and
  every refuse helper (DC-4 A: same call). Resumes have no thunk, so lines read from disk (already
  carrying the mark as subject text) are written back once. `merge` / `label` / `reset` lines are
  left alone by the domain function. Plan time (`buildTodoEntries`, `rebaseMergesTodo`,
  `labelFromMessage`) is NOT touched.
- `test/unit/application/commands/rebase-empty-pick.test.ts` — extend `seedDefaultTodo` with an
  `oe` option (`commit({ allowEmpty: true })` with message `oe`, after o3 and before the conflict
  pair's `oc`). Rows in the `describe('rebaseRun -i todo backup')` block plus a flat and a
  merges block.
- `test/integration/rebase-todo-backup-interop.test.ts` — add fixtures A and E (Shared facts),
  and the rows below. `generatedLines` already appends ` # empty` for a commit whose tree equals
  its first parent's (DC-P1 A); verify it does, against git's backup bytes, on the first A row.
- `test/integration/rebase-empty-pick-stop-interop.test.ts` — delete `withoutTodoBackup`
  (~lines 471–481) and its doc comment; `expectSameStop` (~483) compares
  `readDirBytes(…, 'rebase-merge')` whole (R7); drop its now-unused `actions` parameter only if
  biome flags it, updating every caller. `todoWithSubjects` (~452) must write git's generator
  text, so append ` # empty` to the line of a commit empty by origin (`setUpEmptyPickWithOe`'s
  `oe` and `setUpFixupOnEmptyBase`'s rows): today git's live todo there lacks the mark while
  tsgit will write it. Read `%T` and the first parent's tree to decide, as in the new file.

Read-only: test/integration/rebase-merges-interop.test.ts (`withEmptyCommit` shape ~154; runs as
a GUARD in the gate), src/application/commands/internal/rebase-merges-todo.ts.

Surface gates: none (all internal).

### TDD steps

1. RED (rebase-empty-pick.test.ts) 'Given oe and a conflict after it, When rebased flat onto
   other, Then done and the backup carry "pick <oe> # oe # empty"' — fails: the subject is bare
   `oe`. A second RED row, same seed with `rebaseMerges: true`: the script's pick line for oe
   carries the mark in done and the backup; `label` / `reset` lines unchanged.
2. RED (rebase-empty-pick.test.ts) 'Given `edit o1` and oe later in the todo, When the run stops,
   Then the backup lists oe with the mark and the live todo line for oe carries it too' — fails:
   no mark anywhere.
3. RED (new interop file), each run and seen red before step 5: B9 fixture A `edit o-y` —
   backup with `o-q` absent, `# empty` on `o-empty`, `(6 commands)`, whole `rebase-merge/`
   byte-equal (the live todo line keeps the mark); B10 fixture A `pick o-y, drop o-x, pick o-z,
   pick o-empty, pick fixup! o-y, pick o-conf` — conflict stop at `o-conf`, backup and directory
   byte-equal; M1 fixture E flat (`rebase other` / `repo.rebase.run({ upstream: 'other' })`) —
   `done`, `git-rebase-todo` and backup byte-equal at the `o-conf` conflict; M2 fixture E with
   `--rebase-merges` / `rebaseMerges: true` — the same three files byte-equal; X3 (DC-P3 A) tsgit
   starts A all-pick (empty stop at `o-x`), then `git rebase --continue` re-stops at `o-conf`'s
   conflict — the backup equals the git-started twin's, before and after the continue.
4. RED (rebase-empty-pick-stop-interop.test.ts) test change first: delete `withoutTodoBackup` so
   `expectSameStop` compares the whole directory, and make `todoWithSubjects` write git's
   generator text (` # empty` on a commit empty by origin). The 'a fixup onto an originally empty
   base' `FIXUP_STOP_ROWS` row fails: git's `done` / live todo / backup carry ` # empty` on `oe`,
   tsgit's do not. Every other row stays green (GUARD: Part 2 already writes the default backup).
5. GREEN — `FreshStop.mark`, `freshStopOf`, the mark in `freshStopLines` (steps 1–4 pass).
6. GUARD (rebase-empty-pick.test.ts) 'Given the `edit o1` stop of step 2, When continued to o2's
   empty stop, Then oe's live todo line carries the mark exactly once' — passes: a resume has no
   thunk and writes the lines it read. GUARD 'Given addF refused by an untracked f with oe in the
   default todo, Then the rescheduled backup carries the mark' — passes through
   `refuseRescheduled`.
7. GUARD (interop, new file) resume without a double mark: git starts E with `edit o-y`
   (generator text, so `o-empty`'s line carries the mark) in BOTH twins; then `git rebase
   --continue` in the git twin and `repo.rebase.continue()` in the tsgit twin — both re-stop at
   `o-x`'s empty pick and the whole `rebase-merge/` directory is byte-equal (the mark appears once).
8. REFACTOR — one builder for the thunk body in both start paths; no function over 20 lines.

### Gate

```
npx vitest run test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/domain/rebase/todo.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts test/integration/rebase-merges-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-stop-messages-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): mark commits empty by origin with git's ' # empty' on every rebase stop`
