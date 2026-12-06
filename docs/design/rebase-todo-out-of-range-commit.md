<!-- cspell:ignore ttree stag deadbee nosuch mergeq sequencer insn -->
# Design — rebase-todo-out-of-range-commit

> Brief: backlog 32.10. An interactive rebase todo that names a commit outside `onto..HEAD` is
> refused by tsgit ("commit X is not in the list of commits to be rebased"). git 2.56.1 replays
> it like any other line. git refuses only what its todo parser rejects (an object that is no
> commit, a revision that does not resolve, a merge commit on a non-`drop` verb, a leading
> `squash`/`fixup`), and it dies there **after** it has started the rebase.
>
> Status: draft, decision candidates open.

## Context

### Pinning setup

Every row was pinned against git 2.56.1 (macOS APFS, arm64). Each probe ran in a `mktemp -d`
throwaway with `GIT_*` scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, fixed author and committer dates (`1700000000 +0000`), identity
`A <a@x>`. `GIT_SEQUENCE_EDITOR` copied a prepared todo over git's. `GIT_EDITOR` prefixed `RW-`
to the first message line (reword and squash rows). Recorder hooks (`pre-rebase`, `pre-commit`,
`prepare-commit-msg`, `commit-msg`, `post-commit`, `post-checkout`, `post-rewrite` with its
stdin) appended to a log. tsgit rows ran on main c3f67588 (this branch has no code change)
through `<worktree>/node_modules/.bin/jiti`, with `openRepository({ cwd })`.

The fixture (all commits at one timestamp):

| Name | Commit | Where |
|---|---|---|
| `BASE` | `base` 0818758 | `main~1` |
| `M1` | `m1` 3fdc8f0 | `main` = `onto` |
| `T1`, `T2` | `t1` 2edae37, `t2` f7f6236 | `topic` (from `base`): the rebased range |
| `S1` | `s1` 5101080 (adds `s`) | `side^1` (from `base`), outside the range |
| `MERGE` | `mergeq` 25d2106 | `side`, a `--no-ff` merge of `side2` (`q1`) |
| `O1` | `o1` 7c1ef6d | `other`, child of `M1` |
| `TREE`, `BLOB` | 895c347, b478595 | `side^{tree}`, `side:s` |
| `stag`, `ttree` | tag ed6145d (`ttree`) | annotated tags of `S1` and of `TREE` |

`git rebase -i main` on `topic`. Generated todo: `pick T1`, `pick T2`.

### Lesson 033 re-pin

The brief carries no pins. Re-pinned on main for the whole family (every verb, the leading
position, revisions, the refusal kinds, resume and abort after a refusal), against git and
tsgit. Two corrections to what one would assume:

- git does **not** refuse an out-of-range commit at all, so "pinned refusal mismatch" is a
  tsgit-only refusal; git's real refusals are its todo parser's, a different set.
- git's parser refusals are **late**: the rebase is started (ORIG_HEAD, detach, `rebase-merge/`)
  and left in progress. They are not "nothing happened" refusals.
- An all-`drop` todo is **accepted** by git (row V12). tsgit refuses it up front.

### Pinned matrix P — out-of-range lines that git replays

| # | Todo | git | tsgit main |
|---|---|---|---|
| P1 | `pick T1; pick S1; pick T2` | exit 0. `t1'` d69616e, `s1'` 74406f9, `t2'` 779eaa4. Reflog `rebase (pick): s1`. `prepare-commit-msg … message` + `post-commit` per pick. `post-rewrite rebase`: `T1 d69616e` / `S1 74406f9` / `T2 779eaa4` | `INVALID_OPTION` (`option: 'interactive'`, `reason: 'commit 5101080… is not in the list of commits to be rebased'`). No write, HEAD attached, no hook |
| P2 | `pick T1; edit S1; pick T2` | stop, exit 0. `done` = `pick T1\nedit S1\n`, `git-rebase-todo` = `pick T2\n`, `rewritten-list` = `T1 d69616e\n`, `stopped-sha` = `S1`, `amend` = 74406f9, `message` = `s1\n`, `REBASE_HEAD` = `S1`. Reflog `rebase (edit): s1` | as P1 |
| P3 | `pick T1; reword S1; pick T2` | exit 0. `s1'` a52b833 (`RW-s1`), `t2'` 5b1f8d7. Reflog `rebase (reword): s1` then `rebase (reword): RW-s1`. `post-rewrite amend`: `74406f9 a52b833`. `post-rewrite rebase`: `T1 d69616e` / `S1 a52b833` / `T2 5b1f8d7` | as P1 |
| P4 | `pick T1; squash S1; pick T2` | exit 0. Meld 1ef417c (parent `M1`), `t2'` 42e2e58. Reflog `rebase (squash): …`. `post-rewrite amend`: `d69616e 1ef417c`. `post-rewrite rebase`: `T1 1ef417c` / `S1 1ef417c` / `T2 42e2e58` | as P1 |
| P5 | `pick T1; fixup S1; pick T2` | exit 0. Meld 306d88b (`t1`), `t2'` 4d150e5. Reflog `rebase (fixup): t1`. `post-rewrite amend`: `d69616e 306d88b`. `post-rewrite rebase`: `T1 306d88b` / `S1 306d88b` / `T2 4d150e5` | as P1 |
| P6 | `pick S1; pick T1; pick T2` | exit 0. `s1'` ac8c0ee on `M1`, `t1'` ae5d318, `t2'` c36342e. `post-rewrite rebase` lists `S1` first | as P1 |
| P7 | `pick T1; drop S1; pick T2` | exit 0. `t1'` d69616e, `t2'` 74088f9. `post-rewrite` lists `T1`, `T2` only | as P1 |
| P8 | `pick T1; pick side~1; pick T2` | as P1 (git resolves any revision) | as P1 |
| P9 | `pick T1; pick stag; pick T2` | as P1: the tag peels to `S1`; `post-rewrite` lists `S1` | as P1 |
| P10 | `pick T1; pick BASE; pick T2` (ancestor of `onto`) | the empty-pick stop (`interactive-rebase-empty-pick-stop`, E1 shape): exit 1, `CHERRY_PICK_HEAD` = `REBASE_HEAD` = `stopped-sha` = `BASE`, `done` ends `pick BASE`, `message` = `base\n` | as P1 |
| P11 | `pick T1; pick M1; pick T2` (`onto` itself) | as P10 with `M1` (`message` = `m1\n`) | as P1 |
| P12 | `pick O1; pick T1; pick T2` (`O1`'s parent is `onto`) | exit 0. `O1` is folded into the start: reflog `rebase (start): checkout main` at **7c1ef6d**, `post-checkout <T2> <O1> 1`. `t1'` c3a303c, `t2'` 3a72c57. `post-rewrite rebase` lists `T1`, `T2`, **not** `O1` | as P1 |
| P13 | `pick T1; drop MERGE; pick T2` | exit 0, as P7 | as P1 |

Every git row fires `pre-rebase main` then `post-checkout <T2> <M1> 1` first (P12: `<O1>`).

### Pinned matrix V — git's parser refusals

Common to every V row except V12 and V13: exit 1. git first runs `pre-rebase`, writes
`ORIG_HEAD` = `T2`, detaches HEAD at `onto` with reflog `rebase (start): checkout main` (no
leading-pick fold, even with `O1` first: V11), fires `post-checkout <T2> <M1> 1`, then dies.
It leaves `rebase-merge/` with exactly `git-rebase-todo` (the edited todo, verbatim),
`git-rebase-todo.backup` (the generated `pick T1 # t1` / `pick T2 # t2` and git's help
block), `head-name` (`refs/heads/topic\n`), `interactive` (empty), `no-reschedule-failed-exec`
(empty), `onto` (`M1\n`), `orig-head` (`T2\n`). No `done`, `msgnum`, `end`, `message`,
`stopped-sha`, `REBASE_HEAD`. The branch ref does not move. No commit hook fires. git reports
**every** faulty line, then exits once.

| # | Todo | git stderr (before the `--edit-todo` advice) |
|---|---|---|
| V1 | `pick T1; pick 1111…1111; pick T2` (40-hex, no object) | `error: invalid line 2: pick 1111…` (no line of its own) |
| V2 | `pick T1; pick nosuch; pick T2` | `error: could not parse 'nosuch'` / `error: invalid line 2: pick nosuch` |
| V3 | `pick T1; pick deadbee; pick T2` (unknown abbreviation) | `error: could not parse 'deadbee'` / `invalid line 2` |
| V4 | `pick T1; pick TREE; pick T2` | `error: object 895c347… is a tree, not a commit` / `invalid line 2` |
| V5 | `pick T1; pick BLOB; pick T2` | `error: object b478595… is a blob, not a commit` / `invalid line 2` |
| V6 | `pick T1; pick ttree; pick T2` (tag of a tree) | `error: object ed6145d… is a tree, not a commit` (the **tag**'s oid, the peeled type) / `invalid line 2: pick ttree` |
| V7 | `pick MERGE` / `edit MERGE` / `reword MERGE` (after `pick T1`) | `error: '<verb>' does not accept merge commits` (+ `hint:` lines for `pick`) / `invalid line 2` |
| V8 | `squash MERGE` / `fixup MERGE` (after `pick T1`) | `error: cannot squash merge commit into another commit` / `invalid line 2` |
| V9 | `drop TREE` / `drop 1111…` | refused as V4 / V1: `drop` lines are parsed too |
| V10 | `squash T1; pick T2`, `squash S1; pick T2`, `drop T1; squash T2`, `drop T1; fixup T2` | `error: cannot '<verb>' without a previous commit` (no `invalid line`) |
| V11 | `pick O1; pick TREE; pick T1` | as V4. HEAD = `onto` (`M1`): the start fold is skipped |
| V12 | `drop T1; drop T2` (all-drop) | **exit 0**. `topic` = `M1`, reflog `rebase (start): checkout main`, `rebase (finish): returning to refs/heads/topic`; no `post-rewrite` |
| V13 | empty todo | `pre-rebase` fires, then `error: nothing to do`, exit 1. No ORIG_HEAD write, HEAD stays attached, no `rebase-merge/` |

Multi-fault and ordering rows:

| # | Todo / setup | git |
|---|---|---|
| V14 | `pick TREE; pick nosuch; pick T2` | both reported: `… is a tree …` / `invalid line 1` / `could not parse 'nosuch'` / `invalid line 2` |
| V15 | `squash T1; pick TREE` | `cannot 'squash' without a previous commit`, then the tree error on line 2 |
| V16 | `pick TREE; squash T1` | tree error on line 1, then `cannot 'squash' without a previous commit`: a line that failed to parse is no previous commit |
| V17 | `squash MERGE; pick T1` | only `cannot squash merge commit …` / `invalid line 1`: a line that failed to parse gets no leading-squash check |
| V18 | dirty tree, `--autostash`, V4 todo | `Created autostash`, then V4. `rebase-merge/autostash` holds the stash. `--abort` → `Applied autostash.`, ` M a` restored |
| V19 | valueless `commit.cleanup` + V4 todo | exit 128 `missing value for 'commit.cleanup'` before anything: no ORIG_HEAD, HEAD attached (tsgit's existing order: `assertCommitCleanupValued` runs first) |

### Pinned matrix S — after a parser refusal (git)

| # | Action on the V4 state | git |
|---|---|---|
| S1 | `rebase --continue` | exit 1, the same `error:` lines + `error: please fix this using 'git rebase --edit-todo'.` State unchanged |
| S2 | `rebase --skip` | identical to S1 |
| S3 | `rebase --abort` | exit 0. HEAD → `refs/heads/topic`, reflog `rebase (abort): returning to refs/heads/topic`, `rebase-merge/` gone |
| S4 | delete line 2 of `git-rebase-todo` by hand, `--continue` | exit 0. Reflog `rebase (pick): t1`, `rebase (pick): t2`, `rebase (finish)`. `post-rewrite rebase`: `T1 d69616e` / `T2 74088f9` |
| S5 | V11, fix by hand, `--continue` | `O1` is **not** folded now: reflog `rebase: fast-forward` at 7c1ef6d, then `rebase (pick): t1`. `post-rewrite rebase` lists **`O1 O1`** then `T1 c3a303c` |
| S6 | `pick T1; pick TREE; edit S1`, fix by hand, `--continue` | stops at the out-of-range `edit S1` exactly as P2 |

### Pinned matrix X — tsgit on git-made states (main)

| # | State | tsgit | git |
|---|---|---|---|
| X1 | git's V4 state, `rebase.abort()` | throws `FILE_NOT_FOUND` (`rebase-merge/done`); nothing restored | S3 |
| X2 | git's V4 state, `rebase.continue()` | throws `FILE_NOT_FOUND` (`done`) | S1 |
| X3 | git's P2-shaped stop with a subjectless todo (`pick <oid>`, no `# subject`), `continue()` / `abort()` | both throw `INVALID_SEQUENCER_TODO` (`reason: 'pick 2edae37…'`) | accepted |

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| G-a Out-of-range lines refused (the brief) | P1–P13 | `rebase.ts` `planInteractive` range check | **Fold** (the brief) |
| G-b No parser refusals for non-commits, unknown objects, merges; they surface as the range refusal (or `REF_NOT_FOUND`) | V1–V9, V14 | `planInteractive` | **Fold** (the brief's replacement validation; shape is DC-2) |
| G-c Parser refusals are thrown before any write; git starts the rebase then dies | V-common, V11, V18, S1–S3 | `rebaseRunInteractive` | **DC-1** |
| G-d All-`drop` refused; git finishes with the branch at `onto` | V12 | `planInteractive` | **Fold** (D-5: a pinned divergence in a function the change edits) |
| G-e Leading `squash`/`fixup` refused before any write; git dies late | V10, V15–V17 | `planInteractive` | Follows DC-1 (the same die point) |
| G-f tsgit cannot abort or continue git's not-started state | X1, X2 | `rebase-state.ts` `readRebaseProgress` (reads `done` unconditionally, resolves every live line) | Fold under DC-1 B (tsgit then writes that state itself); IMPACT under A |
| G-g Subjectless todo lines are unreadable | X3 | `src/domain/rebase/todo.ts` `TODO_LINE` | DC-6 |
| G-h No `post-checkout` at any rebase start | every P/V row's hook log vs. tsgit's | `rebase.ts` `detachInteractive`, flat start | DC-3 |

### Code map (names, not line numbers)

| Where | Symbol (current signature) | Today → after |
|---|---|---|
| `src/application/commands/rebase.ts` | `RebaseInstruction.oid: string` (doc: "A commit-ish in the `onto..HEAD` range") | doc: any revision naming a commit; a merge commit only on `drop` |
| same | `commitsToReplay(ctx, base: ObjectId \| undefined, head: ObjectId): Promise<ReadonlyArray<ObjectId>>` | deleted (its only caller is the range check); `walkCommits`/`walkCommitsStoppingAt` imports pruned if unused |
| same | `InteractivePlan.base`; `startInteractive(ctx, upstreamName, instructions, sides)` computes `base` via `mergeBasesOf` | `base` field and the merge-base call removed (only `planInteractive` read it) |
| same | `planInteractive(ctx, instructions, base, head): Promise<ReadonlyArray<PlannedInstruction>>` | split: `assertInstructionsWellFormed(instructions)` (tsgit-only, up front: empty list = `nothing to do`, reword without message, empty reword/squash message) and `parseTodoInstructions(ctx, instructions): Promise<TodoParse>` = `{ planned } \| { faults }` (git's parser, no throw) |
| same | `rebaseRunInteractive(ctx, plan): Promise<RebaseResult>` | on `faults`: `defaultTodoOf`, `writeOrigHead`, `detachInteractive(…, plan.onto)` (no fold), `writeRebaseNotStarted`, then throw (DC-1 B) |
| same | `leadingFold(ctx, todo, onto)` | unchanged (already range-free; P12) |
| same | `detachInteractive(ctx, fromHead, ontoName, foldedHead)` | DC-3: fires `post-checkout <fromHead> <foldedHead> 1` |
| same | `rebaseContinue(ctx)`, `rebaseSkip(ctx)` → `continueRescheduled` / `skipRescheduled` / `retryRescheduledPick(ctx, progress, head)` | a not-started state re-parses the live todo first: faults → the same refusal, no write (S1, S2); clean → `retryRescheduledPick` with `done = []` (S4–S6, DC-5) |
| same | `rebaseAbort(ctx): Promise<RebaseAbortResult>` | reads a not-started state without resolving the live todo (X1) |
| same | `freshStopOf`, `markOriginallyEmpty` use | unchanged: the ` # empty` mark comes from the generated todo only (ADR-1306's editor model), so a hand-added out-of-range line carries none |
| `src/application/commands/internal/rebase-state.ts` | `readRebaseProgress(ctx): Promise<RebaseProgress \| undefined>`; `RebaseProgress` | `done` absent → `[]`; new `started: boolean` (`done` exists); live todo resolution skipped when not started (raw lines kept for the re-parse) |
| same | `writeRescheduledPick` / `writeRescheduled` (precedent for a stateful refusal) | new `writeRebaseNotStarted(ctx, { headName, onto, origHead, todo, backup })`: the seven V-common files, nothing else |
| `src/application/commands/internal/commit-ish.ts` | `resolveCommitIshObject(ctx, target): Promise<ObjectId>` | reused (unpeeled, so V6 reports the tag's oid as git does) |
| `src/application/primitives/internal/peel-ref-to-commit.ts` | `peelRefToCommit(ctx, id)` | reused for the type check |
| `src/domain/commands/error.ts` | `invalidOption(option, reason)`; `CommandErrorData` union | new `rebaseTodoInvalid(faults)` → `{ code: 'REBASE_TODO_INVALID'; faults: ReadonlyArray<RebaseTodoFault> }` (DC-2 A) |
| `src/domain/error.ts` | message switch | one `case 'REBASE_TODO_INVALID'` |
| `src/domain/rebase/todo.ts` | `TODO_LINE = /^(pick\|…\|drop) (\S+) # (.*)$/`, `RebaseTodoEntry.subject: string`, `serializeLine` | DC-6 A: ` # <subject>` optional on read and write |
| `reports/api.json` | `TsgitErrorData` | regenerated |

Tests to extend: `test/unit/application/commands/rebase.test.ts` — the `Given an invalid
interactive todo` block (its `outside the range` row flips to a replay row; its all-drop row
flips to V12), `Given a leading squash`, `Given a drop before a squash`, `Given a leading fixup`
(each keeps its verdict, gains the late-state assertions); helpers `seedLinear`, `dataReason`,
`readMerge`. `test/unit/application/commands/internal/rebase-state.test.ts`
(`readRebaseProgress` without `done`, `writeRebaseNotStarted`).
`test/unit/domain/commands/error.test.ts` and `test/unit/domain/error.test.ts` (the factory and
its message). `test/unit/domain/rebase/` todo parser tests (DC-6).

### Constraining ADRs, doctrine, lessons

- ADR-226 (prime directive), ADR-249 (structured error data, no rendered git text).
- ADR-1320 (a sequencer refusal writes state, then throws) and ADR-1330 (rewritten from "up
  front" to git's die points): the precedent for DC-1 B.
- ADR-1302 (the state directory marks a rebase): a not-started state is "a rebase in progress"
  for `assertNoPendingOperation`, as git's is.
- ADR-1305/1307 (the default todo is built before HEAD moves): the backup in V-common comes from
  `defaultTodoOf`, already computed before `detachInteractive`.
- ADR-1306: the ` # empty` mark models an editor that only changes verbs.
- ADR-1294, ADR-1308 (a new refusal code widens an exported union → `!`).
- DOCTRINE D-2 (G-f, G-h), D-5 (G-d), D-6 (verdict flips are `fix`), D-3 (no returning method
  starts throwing: `run` already throws here).
- Lessons 033 (re-pin above), 074 (die point + state snapshot; ordering rows V19), 073 (the
  interop snapshot covers every file the change writes: the seven `rebase-merge/` files,
  `ORIG_HEAD`, HEAD, reflogs, hook log).

## Requirements

- **R1** An instruction naming any commit (any revision git resolves, tags peeled) replays as
  its verb does in range: pick, reword, edit, squash, fixup, drop, leading position, start fold,
  empty-pick stop (P1–P13). No range check remains.
- **R2** Rewritten bookkeeping treats such a line like any other: `rewritten-list`,
  `post-rewrite rebase` and `amend` stdin, `done`, `stopped-sha`, `amend`, `REBASE_HEAD`,
  `remaining` (P2–P5, S6).
- **R3** git's parser faults are detected per line, all of them, with git's rules: unresolvable
  revision, missing object, non-commit (peeled type), merge on a non-`drop` verb, a leading
  `squash`/`fixup` among parsed lines (V1–V10, V14–V17).
- **R4** Faults are returned as one structured error (DC-2), never git's text.
- **R5** Placement per DC-1. Under B: `pre-rebase` fires, then `ORIG_HEAD`, the detach at `onto`
  (no fold), `post-checkout` (DC-3), the seven `rebase-merge/` files byte-equal to git's (the
  live todo rendered per DC-6), autostash recorded (V18), then the throw.
- **R6** `continue`/`skip` on a not-started state re-parse and re-refuse without writing (S1,
  S2); a clean todo replays from HEAD as S4–S6. `abort` restores (S3). Both tools resume each
  other's not-started state (X1, X2).
- **R7** All-`drop` finishes like git (V12). An empty list keeps the up-front `nothing to do`
  (V13). tsgit-only up-front refusals (reword without message, empty message) are unchanged.
- **R8** Ledger and backlog: tick 32.10. At most one new backlog entry from this run.

## Design

### 1. Two passes instead of one

```ts
/** tsgit's own refusals: they have no git counterpart (git has an editor) and stay before any write. */
const assertInstructionsWellFormed = (instructions: ReadonlyArray<RebaseInstruction>): void => { … };

type TodoParse =
  | { readonly kind: 'parsed'; readonly planned: ReadonlyArray<PlannedInstruction> }
  | { readonly kind: 'faulty'; readonly faults: ReadonlyArray<RebaseTodoFault> };

/** git's `todo_list_parse_insn_buffer`: every line, every fault, no throw. */
const parseTodoInstructions = async (ctx: Context, instructions): Promise<TodoParse> => { … };
```

Per line `i` (git line `i + 1`):

1. `resolveCommitIshObject` → `REF_NOT_FOUND` = `unresolvable` (V2, V3); an object-read fault
   on an exact oid = `missing-object` (V1).
2. `peelRefToCommit` → none = `not-a-commit` with the peeled `type` (V4–V6).
3. `parents.length > 1` and `action !== 'drop'` = `merge-commit` (V7, V8).
4. Only a line that passed 1–3: `squash`/`fixup` with no earlier passed non-`drop` line =
   `no-previous-commit` (V10, V15–V17).

The all-`drop` guard goes (G-d). `[]` keeps `nothing to do` in the well-formed pass.

### 2. The die point (DC-1 B)

```ts
const rebaseRunInteractive = async (ctx, plan) => {
  assertInstructionsWellFormed(plan.instructions);
  const parse = await parseTodoInstructions(ctx, plan.instructions);
  const defaultTodo = await defaultTodoOf(ctx, plan);
  await writeOrigHead(ctx, plan.headCommit);
  if (parse.kind === 'faulty') return refuseNotStarted(ctx, plan, defaultTodo, parse.faults);
  const foldCount = await leadingFold(ctx, parse.planned, plan.onto);
  … // unchanged from here
};

const refuseNotStarted = async (ctx, plan, defaultTodo, faults): Promise<never> => {
  await detachInteractive(ctx, plan.headCommit, plan.ontoName, plan.onto);
  await writeRebaseNotStarted(ctx, { …sides, todo: renderedInstructions(plan), backup });
  throw rebaseTodoInvalid(faults);
};
```

`assertInstructionsWellFormed` runs first in `rebaseRunInteractive`, where `planInteractive`
runs today: after `pre-rebase`, which git also fires before its `nothing to do` (V13). The autostash is already in
`rebase-merge/autostash` (`writeAutostash` precedes), as V18 requires.

### 3. Resume and abort of a not-started state

- `readRebaseProgress`: `done` absent → `done: []`, `started: false`; the live todo is parsed but
  not resolved when not started.
- `rebaseContinue` / `rebaseSkip`: after their existing precondition checks, a not-started
  progress maps the live lines back to instructions and runs `parseTodoInstructions`. Faults →
  throw the same `REBASE_TODO_INVALID`, no write. Clean → `retryRescheduledPick(ctx, progress,
  head)` (it already replays the live todo from HEAD with `done` as `doneBefore`). Pin at
  implementation that it writes S5's `rebase: fast-forward` and `O1 O1`.
- `rebaseAbort`: unchanged flow; it only needs `headName`, `origHead`, `done` (`[]`).
- Pin at implementation, one row each: the order of `continue`'s existing checks (unstaged,
  unmerged, `commit.cleanup`) against the re-parse on a not-started state (lesson 074); and
  that an all-`pick` live todo, which `isInteractiveState` routes to the flat `replayFrom`,
  still produces S4's reflog and `post-rewrite`.

### 4. Error shape (DC-2 A)

```ts
export type RebaseTodoFault = {
  /** 1-based, as git's `invalid line <n>`. */
  readonly line: number;
  readonly action: RebaseInteractiveAction;
  /** The instruction's revision as given (sanitised). */
  readonly revision: string;
} & (
  | { readonly reason: 'unresolvable' | 'missing-object' | 'merge-commit' | 'no-previous-commit' }
  | { readonly reason: 'not-a-commit'; readonly type: ObjectType }
);
```

The interop rebuilds git's stderr lines from `faults` (ADR-249).

### 5. Public API and breaking classification

New code in `TsgitErrorData`; the range refusal and the `REF_NOT_FOUND` path change code; `run`
now leaves a rebase in progress on refusal. DC-4.

### 6. Size and perf

Removed: `commitsToReplay` (a full walk of `base`'s ancestry per interactive run: a perf win on
long histories). Added: one object read + peel per instruction (`readCommitData` already ran per
line), the not-started writer, one fault factory. Expected ~+0.3 kB gzipped; raise caps once in a
`chore(size)` commit after a clean build. No bench row (D-7 not triggered: no new hot-path work).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Where the parser refusals land (G-c, G-e) | A: up front, before any write (today's place), state never written · B: git's die point: `pre-rebase`, `ORIG_HEAD`, detach at `onto`, the seven `rebase-merge/` files, then throw; `continue`/`skip` re-refuse, `abort` restores · C: A for `run`, plus tolerant `abort`/`continue` for git-made states only (X1, X2) | B | ADR-226 and lesson 074: the refusal mirrors git, so it sits where git dies and leaves git's state. ADR-1320/1330 already ruled write-then-throw for rebase. Usability cost: with no `--edit-todo`, a tsgit caller's only exit is `abort()` (as for git without an editor); the autostash survives (V18) instead of being re-applied silently. A needs an ADR diverging on state; C keeps two refusal shapes for one fault |
| DC-2 | Error code and data | A: new `REBASE_TODO_INVALID { faults: [{ line, action, revision, reason, type? }] }`, every fault (git reports all) · B: same code, first fault only · C: reuse `REF_NOT_FOUND` / `BAD_OBJECT` / `CANNOT_PICK_NON_COMMIT` / `INVALID_OPTION` per kind | A | git's verdict is one refusal listing every line (V14–V16). B drops data git reports. C splits one refusal into four codes and loses the line number; `CANNOT_PICK_NON_COMMIT` is cherry-pick's |
| DC-3 | G-h: `post-checkout` at rebase start | A: fire `post-checkout <orig> <start> 1` at every rebase start (interactive incl. the refusal, flat, `pull --rebase`), one pin each · B: interactive start only (`detachInteractive`, the seam this change edits) · C: IMPACT line; new rows exclude `post-checkout` from the hook-log compare | A | D-2: the refusal rows this change makes reachable inherit the missing hook, and the fix is the shared start, so it folds whole; a split by mode is not git's rule (flat `git rebase main` fires `post-checkout <T2> <M1> 1` too; `pull --rebase` pinned at implementation). Cost: two call sites, three interop pins. C if the user rules hook gaps at the start out of this item |
| DC-4 | Breaking | A: `fix(rebase)!:` · B: `fix(rebase):` (D-6) | A | Verdict flips alone are D-6 `fix`, but the exported `TsgitErrorData` union widens and two existing refusals change code (ADR-1294, ADR-1308 precedent) |
| DC-5 | A not-started state whose live todo now parses (external edit, cross-tool `git rebase --edit-todo`) | A: `continue`/`skip` replay it from HEAD as git does (S4–S6) · B: always re-refuse (tsgit cannot edit the todo) | A | Cross-tool parity (R6) for the price of one branch into the existing `retryRescheduledPick`. B makes tsgit unable to finish a rebase git's user repaired |
| DC-6 | G-g: rendering a faulty line, and subjectless lines | A: ` # <subject>` optional in `TODO_LINE` and `serializeLine`; a faulty line renders as `<verb> <revision>` (git's bytes for the same instruction) · B: render `<verb> <revision> # ` and keep the parser strict; X3 becomes an IMPACT | A | tsgit must read back its own not-started state (DC-1 B), and A also closes X3 (git's subjectless lines). `RebaseTodoEntry` is internal, so no API change. B writes bytes git never writes |

### Settled by doctrine, not candidates

| Point | Settled by |
|---|---|
| Out-of-range lines replay with the line's verb, rewritten bookkeeping as any line (R1, R2) | brief, ADR-226, P rows |
| G-d: all-`drop` finishes | D-5 (pinned divergence in `planInteractive`, which this change rewrites) |
| No ` # empty` mark on a hand-added line | ADR-1306's editor model |
| Empty list keeps `nothing to do` up front; reword-message refusals stay up front | V13; no git counterpart (git has an editor) |
| `commit.cleanup` refuses first | V19 = tsgit's current order |
| No perf gate | D-7 not triggered; the range walk is removed |

## Test strategy

### Unit (red first)

- `rebase.test.ts`: one row per verb on an out-of-range commit (`pick`, `reword`, `edit` stop
  with `done`/`stopped-sha`/`amend`, `squash`, `fixup`, leading pick, `drop`, a revision
  expression, an annotated tag) asserting created commits, `rewritten` pairs and `remaining`.
  Ancestor-of-onto pick → `empty` result.
- Fault rows, one per reason (isolated guards for mutation): unresolvable, missing object, tree,
  blob, tag of a tree (`revision` = the tag name, `type: 'tree'`), merge on each of
  `pick`/`edit`/`reword`/`squash`/`fixup`, merge on `drop` accepted, leading squash, leading
  fixup, `drop` then squash, a fault then squash (V16), a faulty leading squash (V17), two
  faults (`faults.length === 2`, lines 1 and 2). try/catch on `.data`.
- Late state (DC-1 B): after the throw, `ORIG_HEAD`, detached HEAD at `onto` (also with a
  fold-eligible first line), reflog `rebase (start)`, the seven files byte-for-byte, no `done`;
  with autostash, `rebase-merge/autostash` present.
- `continue`/`skip` on the not-started state: re-throw with no file changed; after the live
  todo is rewritten in the test, replay (S4) and the fast-forward row (S5). `abort` restores.
- All-drop: `rebased`, branch at `onto`.
- `rebase-state.test.ts`: `readRebaseProgress` with no `done`; `writeRebaseNotStarted` file set.
- Parser (DC-6): subjectless round-trip, subject round-trip unchanged.

### Interop (`test/integration/rebase-todo-out-of-range-interop.test.ts`)

Peer pair per row on the Context fixture, `FIXED`/`EPOCH` dates on both tools, git's todo from a
`sequence.editor=cp <file>` written with tsgit's rendering. Reuses `runGit`, `runGitEnv`,
`tryRunGitWithExit`, `GIT_AVAILABLE` (`interop-helpers.ts`), `installHookLog`, `readHookLog`,
`installPostRewriteLog`, `rewriteGroups` (`rebase-hook-log.ts`), and the state snapshot
`readDirBytes(dir, 'rebase-merge')` with `walkFiles`, **moved** from
`rebase-todo-backup-interop.test.ts` into `rebase-hook-log.ts` (jscpd forbids a copy).

| Row | Pins | Assert (both tools) |
|---|---|---|
| I1–I5 | P1–P5 | final log oids, branch reflog, `post-rewrite` stdin per kind, hook log |
| I6 | P2 | stop snapshot: `readDirBytes('rebase-merge')` (`done`, `git-rebase-todo`, `rewritten-list`, `stopped-sha`, `amend`, `message`, …), `REBASE_HEAD`, HEAD reflog |
| I7 / I8 / I9 | P6 / P12 / P9 | leading out-of-range pick; start fold to `O1` (start reflog oid, `post-rewrite` without `O1`); tag peel |
| I10 | P10, P11 | empty-pick stop snapshot (incl. `CHERRY_PICK_HEAD`) |
| I11 | V1–V9 (one per reason, `test.each`) | tsgit `REBASE_TODO_INVALID` with git's line numbers; git's stderr rebuilt from `faults`; `readDirBytes('rebase-merge')`, `ORIG_HEAD`, HEAD, reflogs, hook log equal |
| I12 | V14–V17 | fault lists equal git's error lines, in order |
| I13 | V11 | HEAD = `onto` despite a fold-eligible first line |
| I14 | V12 | all-drop finish: branch, reflogs, no `post-rewrite` |
| I15 | V18 | autostash kept, abort re-applies |
| I16 | V19 | `commit.cleanup` refusal wins, nothing written |
| I17 | S1–S3 | each tool on its own state: re-refusal leaves bytes unchanged; abort |
| I18 | X1, X2, S4, S5 | cross-tool: git refuses → tsgit `abort`/`continue` (after a hand fix), and tsgit refuses → git `--abort`/`--continue` |
| I19 | X3 | git stop with a subjectless todo → tsgit `continue` (DC-6 A) |
| I20 | G-h | `post-checkout` at interactive, flat and `pull --rebase` start (DC-3 A) |

Each new guard row is shown to fail with the old behaviour restored in a throwaway copy.

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `rebase.ts`, `rebase-state.ts`,
`src/domain/rebase/todo.ts` and the error factory, eponymous suites. Every fault reason, the
`drop` merge exemption, the "passed line counts as previous" rule, and `started` need their own
rows.

## Out of scope

- A `rebase.editTodo()` surface (git's `--edit-todo`): a feature, not a faithfulness fix.
- Other todo verbs and forms git accepts (`exec`, `break`, `label`/`reset`/`merge` in `-i`,
  `update-ref`, `fixup -C`, one-letter verbs): not instruction kinds tsgit exposes.

## Review round

Behaviour the review added or corrected after the design:

- A resumed not-started `reword` keeps the commit's own message (ADR-1340).
- A resumed todo file left empty (zero bytes) refuses `REBASE_TODO_INVALID` with an empty `faults` list (ADR-1341).
- A resumed todo holding `label`, `reset` or `merge` (aliases included), `fixup -C`/`-c`, `exec`, `break` or `update-ref` refuses `INVALID_OPTION` (ADR-1342 and its amendment).
- A todo revision holding whitespace or a NUL refuses `INVALID_OPTION` before anything is written.
- A revision on which git's parser dies (`@{u}` with no upstream, `@{N}` out of range) propagates its own error, leaving the rebase-merge files with HEAD attached.
- A resumed todo reads git's line forms (one-letter verbs, trailing text, an unterminated last line), numbers faults by file line, and keeps lines and their comments verbatim in `done`.
- `post-checkout` fires after the rebase state is written; a refused start checkout leaves no `ORIG_HEAD` and re-applies the autostash.
- `abort` counts HEAD as attached only when it is attached to the rebased branch.
