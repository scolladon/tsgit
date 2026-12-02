<!-- cspell:ignore oconf unf reapply PATCHSAME -->
# Design — rebase-todo-backup-default-picks

> Brief: backlog 32.102. An interactive rebase writes the caller's instructions to
> `rebase-merge/git-rebase-todo.backup`. git 2.56.1 writes the all-`pick` todo it generated
> before the editor ran. Carry the generated default todo on the stop beside `backupHeader`,
> serialize that, and drop the `withoutTodoBackup` filter in
> `test/integration/rebase-empty-pick-stop-interop.test.ts`.
>
> Status: draft, decision candidates open.

## Context

### Pinning setup

Every row was pinned against git 2.56.1 (macOS APFS, arm64). Each probe ran in a `mktemp -d`
throwaway with `GIT_*` scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, `merge.conflictStyle=merge`, fixed author and committer dates
(`1700000000 +0000`) and `GIT_EDITOR=true`. A `GIT_SEQUENCE_EDITOR` script applied a `sed -E`
program to the generated todo. tsgit rows ran on main 713fe38a (this branch has no code change)
through the transpile hook:
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`,
importing `<worktree>/src/index.node.ts`. Cross-tool rows let one tool start the rebase and the
other resume it.

Fixtures:

| Name | Refs (oldest first) | Notes |
|---|---|---|
| **S** (32.93's) | `main`: `base`. `other`: `ox` (adds `x`, `w`) = `569c8e0`. `withO`: `o-y` (`e59266f`), `o-x` (`4bb8fad`, empty once replayed), `o-z` (`d5c4919`) | |
| **A** | S, plus `other` gains `oq` (adds `q`) and `oa` (line 1 of `a` = `U`); `withO` gains `o-q` (adds `q`: patch-identical to `oq`), `o-empty` (`--allow-empty`, `0651c3f`), `fixup! o-y` (`531cad1`), `o-conf` (line 1 of `a` = `W`, `22c4321`) | upstream tip `6259945` |
| **R** | S with `o-x`, `o-z` replaced by `o-f` (adds `f`) and `o-unf` (removes `f`); an untracked `f` sits in the worktree | `o-f` is refused before it runs |
| **E** | S plus `o-empty` and `o-conf`; `other` gains `oa` | flat and `--rebase-merges` conflict at `o-conf` |

### Lesson 033 re-pin

The loci the backlog names hold on main: `writeRebaseStop` and `writeRescheduled` in
`src/application/commands/internal/rebase-state.ts` both build the backup from
`[...done, ...remaining]` (`:208-209`, `:248-249`). The 3-of-4 failure the entry quotes
reproduces (rows B1–B3).

The entry's **rationale is refuted**. It says git reads the backup for
`rebase.missingCommitsCheck` on `--edit-todo`. git does read it there, but first
`--edit-todo` **rewrites the backup from the live todo** (row B13). A tsgit-made backup is then
gone before git reads it, so the check gives the same result after either tool (row B14). The
generated backup is only read by an inspector of the file. The gap is the file's bytes, not a
behaviour change in git.

### Pinned matrix B — the backup (git 2.56.1 vs tsgit main)

| # | Fixture / todo | git `git-rebase-todo.backup` | tsgit main |
|---|---|---|---|
| B1 | S, `reword o-x` (empty stop) | `pick` × 3 in generated order, `# Rebase 569c8e0..d5c4919 onto 569c8e0 (3 commands)`, help block | line 2 = `reword 4bb8fad… # o-x` |
| B2 | S, `edit o-x` (empty stop) | as B1 | line 2 = `edit …` |
| B3 | S, `drop o-y` (first line; empty stop at `o-x`) | as B1 | line 1 = `drop e59266f… # o-y` |
| B4 | S, `edit o-y` (edit stop) | as B1 | line 1 = `edit …` |
| B5 | S, reordered to `o-x, o-z, o-y` (empty stop) | as B1 (generated order) | caller's order |
| B6 | S, `pick o-y, break, pick o-x, squash o-z` (break stop) | as B1 | tsgit has no `break`; with `squash o-z` the line reads `squash …` |
| B7 | S, `pick o-y, exec true, edit o-x` | as B1: no `exec` line | tsgit has no `exec` |
| B8 | S, `edit o-y` followed by each of `reword`, `edit`, `squash`, `fixup`, `drop`, `exec true`, `break` (lesson 069) | byte-identical to B1 in all 7 rows | the next line's verb leaks in |
| B9 | A, `edit o-y` | 6 lines: `o-y`, `o-x`, `o-z`, `pick 0651c3f… # o-empty # empty`, `fixup! o-y`, `o-conf`. `o-q` absent. `(6 commands)` | verb leak, and `# o-empty` with no `# empty` |
| B10 | A, conflict stop | as B9 | not probed: the same writer as B9 |
| B11 | R, `reword o-y`, `o-f` refused by the untracked `f` (`writeRescheduled` path) | as B1 for R's commits | line 1 = `reword …` |
| B12 | S, `rebase -i main` (all picks fast-forward), `edit o-x` | the 3 folded and unfolded picks, `(3 commands)` | — (the fix builds the same set) |
| B13 | S, `edit o-y` stop, then `git rebase --edit-todo` | backup **rewritten** to the remaining live todo (`pick o-x`, `pick o-z`) + help, no `# Rebase` line | n/a (tsgit has no `--edit-todo`) |
| B14 | S, `drop o-y` stop by git / by tsgit, then `git -c rebase.missingCommitsCheck=error rebase --edit-todo` removing `o-z`, then `--continue` | both: edit-todo exit 1, `dropped` written, "Dropped commits … d5c4919 # o-z". Continue exit 1, same text | identical to git's row |

Other `git rebase -i` options, git only (tsgit has none of them):

| # | Option | git backup |
|---|---|---|
| B15 | `--autosquash` | **post**-rearrangement: `pick o-y`, `fixup 531cad1… # fixup! o-y`, … (`(6 commands)`) |
| B16 | `--exec true` | an `exec true` after every pick, `(12 commands)` |
| B17 | `--reapply-cherry-picks` | `o-q` present, `(7 commands)` |
| B18 | `--no-keep-empty` | `o-empty` absent, `(5 commands)` |
| B19 | `--empty=drop` | as B9 (`--empty` does not touch the todo) |

### Pinned matrix X — rewrite on resume

| # | Row | git | tsgit main |
|---|---|---|---|
| X1 | git starts (`edit o-y`, `edit o-z`), tsgit `continue()` to the next stop | — | backup byte-identical (tsgit resumes never write it) |
| X2 | tsgit starts (same todo), `git rebase --continue` to the next stop | backup byte-identical | — |
| X3 | git conflict stop on A, resolve, `git rebase --continue` (re-stops) | backup byte-identical | — |

The backup is written once, at the start. `--edit-todo` (B13) is the only rewrite.

### Pinned matrix M — `# empty` beyond the backup (found while pinning B9)

git's generator marks a commit that is empty by origin with ` # empty` after the subject. The
mark is in every file built from the generated lines.

| # | Row | git | tsgit main |
|---|---|---|---|
| M1 | E, flat `rebase other`, conflict at `o-conf` | `pick fb1735f… # o-empty # empty` in `done` and the backup | `# o-empty` in both |
| M2 | E, `rebase --rebase-merges other`, same conflict | the same mark on the pick line of the script, in `done` and the backup | no mark |
| M3 | A, `-i`, `edit o-y`, editor changes only verbs | the mark stays on `o-empty`'s line in the live `git-rebase-todo` | no mark |

git keeps whatever text the editor leaves after the verb. tsgit's instructions carry no text,
so tsgit writes the line the generator would have made, with only the verb changed. That is the
interop convention (only the verb is edited). The parse side already round-trips git's mark:
`parseRebaseTodo` reads `o-empty # empty` as the subject and writes it back unchanged.

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| G-a The backup holds the caller's instructions, not the generated todo (the brief) | B1–B5, B8, B9, B11 | `rebase-state.ts` `writeRebaseStop`, `writeRescheduled`; `rebase.ts` `rebaseRunInteractive` (no default todo exists) | **Fold** (the brief). Filing bar: see below |
| G-b A commit empty by origin gets no ` # empty` mark | B9, M1–M3 | no generator mark anywhere: `rebase.ts` `buildTodoEntries`, `domain/rebase/merges-script.ts` pick lines, `planInteractive` | Every default todo (B9) and the flat and `--rebase-merges` files built from it (M1, M2) are settled by **D-2**: B9 stays red without the mark, and the flat files are the same lines. Interactive instruction lines (M3) are **DC-4** |
| G-c No `--autosquash`, `--exec`, `--reapply-cherry-picks`, `--no-keep-empty` | B15–B18 | — | Feature gaps, below the bar (ADR-1170): pinned here for whoever adds them, no filing |

**Filing bar (ADR-1170) on G-a.** Rule 3 applies: tsgit writes on-disk state git would not, a
`rebase-merge/` state file with different bytes. This happens on a well-formed repository with
input a caller plausibly sends (any instruction list that is not all `pick`). The entry is
already ranked, so this run ships it. Correction to the entry: the impact is the file's bytes
only. git's own reader rewrites the file before reading it (B13, B14). DC-1 asks the user to
confirm the verdict with the corrected rationale.

### Code map (names, not line numbers)

| Where | Symbol (current) | Role today → after |
|---|---|---|
| `src/domain/rebase/todo-help.ts` | `RebaseBackupHeader`, `rebaseTodoBackup(picks, header)` | unchanged. It already serializes any line list with the header count |
| `src/application/commands/internal/rebase-state.ts` | `RebaseStop.backupHeader?`, `RescheduledPick.backupHeader`, `RescheduledLine.backupHeader` | replaced by `backup?: RebaseTodoBackup` (DC-2 A), a new exported `{ header: RebaseBackupHeader; todo: ReadonlyArray<RebaseTodoLine> }` |
| same | `writeRebaseStop`, `writeRescheduled` (`fullTodo` feeds both the backup and `end`) | the backup serializes `backup.todo`; `end` keeps `fullTodo.length` (pinned by the existing interop rows) |
| `src/application/commands/rebase.ts` | `ReplayContext.backupHeader?`, `InteractiveContext.backupHeader?`, `RescheduleSides.backupHeader?` | `fresh?: () => Promise<FreshStop>`, which builds the `RebaseTodoBackup` and the mark when the fresh run first stops (DC-3 B, §2) |
| same | `startReplay` (`backupHeaderOf(upstream, headCommit, onto)`, `todo = planTodo(…)`) | the flat default is the planned `todo` (today's bytes plus the mark) |
| same | `rebaseRunInteractive` (inline header) | the default todo is `buildTodoEntries(ctx, await resolveRebaseReplay(ctx, { upstream, head: headCommit }))`: git's `sequencer_make_script` walk, which the flat path already uses |
| same | `persistStop`, `persistInteractiveStop`, `refuseResetStep`, `refuseDirtyIndexBeforeFirstPick`, `refuseRescheduled` | await `fresh`, pass `backup`, map `done`/`remaining` through `mark` (interactive helpers: DC-4). The `Stryker disable` spreads over `backupHeader` go away with the field |
| same | `buildTodoEntries(ctx, oids)`, `rebaseMergesTodo` / `merges-script.ts` | unchanged: the mark is applied at the stop, so plan time and labels (`labelFromMessage`) keep the bare subject |
| `src/domain/rebase/todo.ts` | `serializeRebaseTodo`, `parseRebaseTodo` | new pure `markOriginallyEmpty(lines, emptyOids)` (§3) |
| `src/application/commands/internal/original-empty.ts` | `isOriginallyEmpty(ctx, data)` | reused by a new `originallyEmptyOids(ctx, oids)`, which reuses the previous commit's tree when it is the first parent |
| `src/application/commands/internal/rebase-replay.ts` | `resolveRebaseReplay` | reused unchanged |

Tests to extend: `test/unit/application/commands/internal/rebase-state.test.ts` (the `STOP`
fixture's `backupHeader` at `:66`, and the backup rows at `:120`, `:401`, `:459`, `:578`);
`test/unit/application/commands/rebase.test.ts` (interactive `describe` blocks; the backup row
at `:313`, `:3077`); `test/unit/domain/rebase/todo.test.ts` (` # empty` round-trip). Interop: a
new `test/integration/rebase-todo-backup-interop.test.ts`, and
`test/integration/rebase-empty-pick-stop-interop.test.ts`, which loses `withoutTodoBackup`
(`:473-489`). Both reuse `makePeerPair` (`interop-helpers.ts`) and the
`emptyTwin` / `startGitFromTodo` / `readDirBytes` shapes of the empty-stop suite.

### Constraining ADRs, doctrine, lessons

- ADR-226 (prime directive: state files byte for byte). ADR-249: no public surface change, the
  backup is on-disk state only.
- ADR-1170 (filing bar, net-zero cap = 1 filing: this run ships 32.102). G-c is ledger material
  only if the user wants rows for it: all four are feature gaps no caller asked for. Proposed: no
  ledger row, since the matrix lives here.
- D-2 (G-b on every default todo and the flat files), D-5 (the writers this change edits), D-6 (no type a caller
  sees changes: `fix(rebase):`), D-7 (DC-3: the clean path gains no work under B).
- Lessons 033 (the entry's rationale corrected above), 069 (B8: every next-line kind), 028
  (every resume path: X1–X3, B11's rescheduled writer).

## Requirements

- **R1** The first stop of a fresh interactive run writes `git-rebase-todo.backup` as
  `rebaseTodoBackup(<default todo>, header)`. The default todo is one `pick` per commit of git's
  generated list (`resolveRebaseReplay(upstream, origHead)`, oldest first), whatever the
  instructions say (B1–B5, B8, B9, B11, B12).
- **R2** The header count is the default todo's length (`(6 commands)` in B9, upstream-identical
  commits excluded).
- **R3** Flat and `--rebase-merges` backups stay byte-identical to today's, apart from R5.
- **R4** No resume writes the backup (X1–X3). This is already true and stays pinned.
- **R5** A commit empty by origin has ` # empty` after its subject in every default todo, and in
  the flat and `--rebase-merges` live todo and `done` (B9, M1, M2). Interactive instruction lines
  (M3) follow DC-4.
- **R6** A run that never stops does no work it skips today: the default todo and the mark are
  built at the first stop (DC-3 B).
- **R7** Every `Given a pick that became empty on …` row compares the whole `rebase-merge/`
  directory, the backup included.

## Design

### 1. One carrier for the backup

```ts
// internal/rebase-state.ts
export interface RebaseTodoBackup {
  readonly header: RebaseBackupHeader;
  readonly todo: ReadonlyArray<RebaseTodoLine>;
}
// RebaseStop / RescheduledPick / RescheduledLine
readonly backup?: RebaseTodoBackup;   // replaces backupHeader
```

`writeRebaseStop` and `writeRescheduled` write
`rebaseTodoBackup(stop.backup.todo, stop.backup.header)` when `backup` is set. `fullTodo` stays
for `end` only. A header without a todo can no longer be built (types over runtime checks).

### 2. The fresh-run stop on the replay contexts (DC-3 B)

```ts
// rebase.ts
/** What only the first stop of a fresh run writes: the backup, and git's generator marks. */
interface FreshStop {
  readonly backup: RebaseTodoBackup;
  /** Adds ` # empty` to the lines of commits empty by origin (§3). */
  readonly mark: (lines: ReadonlyArray<RebaseTodoLine>) => ReadonlyArray<RebaseTodoLine>;
}
// ReplayContext / InteractiveContext / RescheduleSides
readonly fresh?: () => Promise<FreshStop>;   // fresh run only, replaces backupHeader
```

- `startReplay`: `fresh` builds the header with `backupHeaderOf(upstream, headCommit, onto)` and
  uses the planned `todo` as the default. The flat backup is then today's
  `[...done, ...remaining]`, so its bytes change only by the §3 mark.
- `rebaseRunInteractive`: `fresh` builds the header as today. The default is
  `buildTodoEntries(ctx, await resolveRebaseReplay(ctx, { upstream: plan.upstream, head: plan.headCommit }))`.
- Each persist or refuse helper awaits `rc.fresh?.()`. When it is set, the helper spreads
  `{ backup }` and passes `done` and `remaining` through `mark`. A fresh run returns at its first
  stop, so the thunk runs at most once. A resume builds its context without `fresh`, as it omits
  `backupHeader` today (R4). Its lines come from disk with the mark already in the subject text.

`backupHeaderOf` becomes the single header builder (the interactive inline copy goes).

### 3. The ` # empty` mark (G-b)

- `src/domain/rebase/todo.ts`: a pure `markOriginallyEmpty(lines, emptyOids)` appends
  `` ` # empty` `` to the subject of each `RebaseTodoEntry` (the six commit verbs) whose oid is in
  the set. `label`, `reset` and `merge` lines are untouched.
- `src/application/commands/internal/original-empty.ts`: `originallyEmptyOids(ctx, oids)` runs
  `isOriginallyEmpty` per commit of the default todo. It reuses the previous commit's tree when
  that commit is the first parent, so a linear range costs one extra read.
- The mark is subject text, so it round-trips through `parseRebaseTodo` exactly as git's own
  line does (`o-empty # empty` is the parsed subject).
- Interactive lines outside the default set get no mark. Such a commit can only be a
  patch-identical upstream commit, and git never skips an empty commit as patch-identical (B9:
  `o-empty` is kept while `o-q` is dropped). git leaves the text the editor wrote on those lines.
- D-2 settles every default todo and the flat and `--rebase-merges` `done` and live todo. Those
  files hold the same lines as the default. DC-4 decides whether `mark` also runs on
  interactive `done`/todo lines (M3). Under §2 that is the same `mark` call, applied or not.
### 4. Public API and breaking classification

No exported type changes. `RebaseTodoBackup` is internal to `application/commands/internal`.
State-file bytes only → `fix(rebase):` (D-6). `reports/api.json` is unchanged; check it
regardless.

### 5. Size and perf

- Added: two interfaces, one thunk per start, `markOriginallyEmpty`, `originallyEmptyOids`, the
  `mark` calls in the persist helpers. Removed: the inline header and three `Stryker disable`
  spreads. Expected growth: ≤0.3 kB gzipped. The caps sit within ~100 B, so raise them once
  after review, on a clean build (`rm -rf dist .wireit`), in a `chore(size)` commit.
- Perf: under DC-3 B a run that never stops does nothing new (R6). The first stop of a fresh
  interactive run pays one `resolveRebaseReplay` walk (both sides plus patch-ids), as git's
  start does. Every first stop pays one tree compare per default commit and, in a linear range,
  one extra commit read. No bench row: the stop path is not a hot path, and D-7 is not
  triggered.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Filing verdict with the corrected rationale (B13, B14: `missingCommitsCheck` is unaffected) | A: at the bar (rule 3, state-file bytes), ship as scheduled · B: re-verdict below the bar (rare configuration), ledger row, close 32.102 with no code · C: ship only the brief's half, without G-b | A | ADR-226 names state files byte for byte. The input is common: any non-`pick` instruction. The weaker rationale lowers the impact but not the class |
| DC-2 | Carrier shape | A: one optional `backup: { header, todo }` replacing `backupHeader` · B: `backupTodo` beside `backupHeader` (the brief's wording) · C: the writer derives the todo itself from `ctx` | A | A cannot represent a header without a todo, and it removes three equivalent-mutant spreads. B leaves that pairing to a runtime convention. C puts a history walk in a state writer and breaks the layering |
| DC-3 | When the default todo and the ` # empty` mark are built | A: eagerly at plan time (`rebaseRunInteractive`, `buildTodoEntries`, the merges script), with a D-7 bench pair against a floor twin · B: lazily at the fresh run's first stop (the `fresh` thunk, §2), no bench row · C: eagerly, no bench | B | The files exist only at a stop. B adds no work to a run that completes. A gives plain values instead of a thunk on a readonly context, but it puts a patch-id walk on every `-i` start and a parent-tree compare on every flat plan, and then D-7 binds (rebase is on rule 5's list). C breaks D-7 |
| DC-4 | The mark on interactive instruction lines (M3); D-2 settles the rest of G-b | A: `persistInteractiveStop` and the interactive refuse helpers pass `done`/`remaining` through `mark`, with one interop pin · B: no mark; M3 becomes this run's one filing (the net-zero cap allows one) · C: no mark; one ledger row | A | It is the same `mark` call in a function this change edits (D-5 seam), and the pin is made (M3). It models git with an editor that changes only the verb, which is the interop convention. B spends the run's only filing on a one-call follow-up |

### Settled by doctrine, not candidates

| Point | Settled by |
|---|---|
| The ` # empty` mark on every default todo and the flat / `--rebase-merges` `done` and live todo | D-2: the change's new row (B9) inherits the generator's gap, and those files hold the same lines |
| No bench row | D-7 not triggered under DC-3 B (stop path only) |
| `fix(rebase):`, no `!` | D-6 (no type a caller sees changes) |
| `end` keeps counting `done` + `remaining` | existing interop pins; not part of the gap |
| `--autosquash` / `--exec` / `--reapply-cherry-picks` / `--no-keep-empty` stay out | ADR-1170 feature gaps; pinned in B15–B18 for later |

## Test strategy

### Unit (red first)

- `rebase-state.test.ts`: `writeRebaseStop` and `writeRescheduledPick` / `writeRescheduledLine`
  write `rebaseTodoBackup(backup.todo, backup.header)` when the todo **differs** from
  `[...done, ...remaining]`. The fixture's todo uses other verbs and another order, so a
  regression to `fullTodo` fails. `end` still counts `done` + `remaining`. No `backup` → the file
  stays untouched.
- `rebase.test.ts`, interactive block: one row each for `reword`, `edit`, a first-line `drop`, a
  reorder, a squash meld stop and a conflict stop. Each asserts the backup holds `pick` lines in
  generated order. Also: an instruction naming a patch-identical upstream commit leaves it out of
  the backup and the count. A rescheduled refusal at the start writes the default backup. A
  `continue` to a second stop leaves the backup untouched.
- Lazy build (DC-3 B): an interactive run with no stop writes no `rebase-merge/` directory
  (already true; a guard row). Assert on the files only, no call-count spies (lesson 011).
- `originallyEmptyOids`: an empty-by-origin commit is in the set; a non-empty one is not; an
  empty root commit (empty tree) is in it; a commit whose parent is not the previous one still
  gets the right verdict (the read fallback).
- `todo.test.ts`: `markOriginallyEmpty` marks each of the six commit verbs in the set, leaves
  `label` / `reset` / `merge` and out-of-set lines alone; `parseRebaseTodo` →
  `serializeRebaseTodo` round-trips `pick <oid> # s # empty`.
- `rebase.test.ts`: the flat and `--rebase-merges` stop files carry the mark; a resume re-stop
  does not mark twice (lines from disk already carry it).

### Interop (`test/integration/rebase-todo-backup-interop.test.ts`)

Peer pair per row, fixtures as in Context, `FIXED_DATE` on both tools. git's todo comes from a
`GIT_SEQUENCE_EDITOR` script file, and tsgit's from the same instructions.

| Row | Pins | Assert (both tools) |
|---|---|---|
| I1–I5 | B1–B5 | backup byte-equal; the rest of `rebase-merge/` byte-equal |
| I6 | B8 (`edit` first, next ∈ `reword`, `edit`, `squash`, `fixup`, `drop`; tsgit has no `exec`/`break`) | backup byte-equal for each next kind |
| I7 / I8 | B9 / B10 | backup with `o-q` absent, `# empty` on `o-empty`, `(6 commands)` |
| I9 | B11 | rescheduled pick: backup byte-equal |
| I10 | B12 | fast-forwarded picks present |
| I11 / I12 | X1 / X2 | the backup survives the other tool's `continue` byte for byte |
| I13 | B14 | `--edit-todo` + `missingCommitsCheck=error` on a tsgit-started stop: git's exit and `dropped` match a git-started stop (regression pin for the corrected rationale) |
| I14 / I15 | M1 / M2 | flat and `--rebase-merges`: `done`, live todo and backup carry `# empty` |
| I16 | M3 | only if DC-4 = A: the interactive live todo carries `# empty` |
| I17 | M1 resumed | git starts the flat E rebase, tsgit `continue()`s to a re-stop: no double mark |

`rebase-empty-pick-stop-interop.test.ts`: delete `withoutTodoBackup`; `expectSameStop` compares
`readDirBytes` whole (R7). Each new row is first shown red on main, then the temporary revert is
dropped.

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `rebase-state.ts`, `rebase.ts` (the changed
helpers), `todo.ts` and `original-empty.ts`, with their eponymous suites. The
`backup !== undefined` guards in both writers need their isolated rows. So do the parent-tree
reuse and its fallback in `originallyEmptyOids`, and the verb filter in `markOriginallyEmpty`.

## Out of scope

- `--autosquash`, `--exec`, `--reapply-cherry-picks`, `--no-keep-empty` (B15–B18). If one is
  added, the backup is the post-rearrangement, post-`exec` todo (B15, B16).
- `--edit-todo` (B13): tsgit has none. git's rewrite is pinned for the day it does.
- Interactive `--rebase-merges`: `rebase.run` refuses it (`invalidOption('rebaseMerges', …)`).
- The header's 7-character `shortOid` against git's unique abbreviation. This is a hunch, not
  probed. To prove it: two objects sharing a 7-hex prefix in a fixture, then compare the
  `# Rebase` line.
