<!-- cspell:ignore nosuch insn sequencer -->
# Plan — rebase-todo-out-of-range-commit

> Source: design doc docs/design/rebase-todo-out-of-range-commit.md · Rulings: ADR-1334 (DC-1 B:
> refuse at git's die point, no range check, all-`drop` finishes), ADR-1335 (DC-2 A: one
> `REBASE_TODO_INVALID` carrying every fault), ADR-1336 (DC-3 A: `post-checkout` at every rebase
> start: interactive, flat, `pull` rebasing), ADR-1337 (DC-4 A: breaking, `fix(rebase)!:`),
> ADR-1338 (DC-5 A: `continue`/`skip` replay a repaired not-started state), ADR-1339 (DC-6 A:
> ` # <subject>` optional on read and write; a faulty line is written `<verb> <revision>`).
> Out of scope, no part touches them: `rebase.editTodo()`, the `exec` / `break` / `label` /
> `update-ref` / `fixup -C` / one-letter verbs, a free-text todo argument without ` # `.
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

Shared files, on purpose: src/application/commands/rebase.ts is the one module holding the
interactive engine, so Parts 1, 3, 4, 5, 6 and 7 each edit a different function in it, in
sequence, each a separately breaking-or-not commit (ADR-1337 needs the `!` commits apart from the
plain fixes). rebase-state.ts (Parts 1, 5, 6) and rebase.test.ts (Parts 1, 3, 4, 7) follow the
same layering. Merging them would put more than 5 RED→GREEN cycles into one part.

Parts 8 and 9 are the cross-tool interop suite (the cross-tool-interop bucket, a harness suite
pinned against real git). They are standalone because the orchestrator ordered them so and
because each row spans several implementation parts; a row that goes red there exposes a defect
in code an earlier part landed, and that part's fix lands in Part 8/9 with a unit RED first.

## Shared facts (every part reads this first)

Conventions. Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')` (or the
2-level `describe('Given …, When …')` shortcut when one `it` lives under it), linted by
check:test-pyramid. Bodies `// Arrange` / `// Act` / `// Assert`. The system under test is the
FUNCTION, bound to `sut` (`const sut = rebaseRun;` then `const result = await sut(…)`), never a
result value. Error data via try/catch on `.data` (`toEqual` on the whole data object: code AND
every key), never `toThrow(Class)` alone. No call-count spies: assert files, refs, results and
the recorded hook calls' contents. No ADR / backlog / design-row ids (V4, S5, DC-1, 32.10 …) in
source or test text, titles included. No suppression comments (`@ts-ignore`, `biome-ignore`,
`v8 ignore`, new `Stryker disable`). Editing the rationale TEXT of an existing
`// Stryker disable … equivalent — …` comment is allowed (the hook only blocks added directives
without `equivalent`); never add one. 100% coverage; every conjunct of a new guard gets its own
row. Functions < 20 lines, early returns, no boolean parameters, named constants.

TDD discipline. One RED per function, run before its code: write the test, run it, see it fail
for the stated reason, then write the code. A test that already passes at its step is a GUARD
(say why it passes), never RED. Never break code to watch a test fail.

Tooling. Implementers have no MCP tools: navigate with `rtk proxy grep -n '<anchor>' <file>` and
`sed -n 'a,bp'`, edit with Edit. The rtk hook rewrites `grep` / `cat` / `ls` and turns
`npx vitest --version` into a full run; use `rtk proxy grep` for raw output, `./node_modules/.bin/…`
for binaries. Any output over ~100 lines goes to a scratchpad file. After a vitest watchdog kill,
kill orphaned workers by pid. Line numbers below are approximate (this branch at 0fa70b02); the
quoted anchors are exact.

Probe protocol (any git or tsgit probe). In a `mktemp -d` throwaway, never the worktree: `GIT_*`
scrubbed, `HOME` = a fresh temp dir, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`, `commit.gpgsign=false`,
author/committer dates `1700000000 +0000`, `GIT_EDITOR=true`. tsgit probe: a `run.mjs` importing
`<worktree>/src/index.node.ts`, run as `node --no-experimental-strip-types --import
<worktree>/tooling/register-typescript-hooks.mjs run.mjs`. macOS has no `timeout`.

Public surface (decided here, not later):

| New symbol | Where | Public? | Gates the creating part pre-pays |
|---|---|---|---|
| `REBASE_TODO_INVALID` member of `CommandError` (so of the exported `TsgitErrorData`) | src/domain/commands/error.ts | PUBLIC (reachable through `TsgitErrorData`, exported by src/index.ts) | message `case` in src/domain/error.ts; `case` in test/unit/domain/exhaustiveness.ts; message-table row in test/unit/domain/commands/error.test.ts; row in docs/use/errors.md; `npm run docs:json` → commit reports/api.json (prepush gate check:doc-typedoc) |
| `RebaseTodoFault` (type) | src/domain/commands/error.ts | PUBLIC by reachability only (as `SymmetricRangeNonCommit`): NOT added to src/domain/commands/index.ts | covered by the row above |
| `rebaseTodoInvalid(faults)` factory | src/domain/commands/error.ts | INTERNAL (not barrelled; consumed by rebase.ts) | none |
| `RebaseNotStarted`, `writeRebaseNotStarted`, `readLiveTodo`, `RebaseProgress.started` | src/application/commands/internal/rebase-state.ts | INTERNAL | none |
| `RebaseTodoEntry.subject` made optional | src/domain/rebase/todo.ts | INTERNAL (domain/rebase is not re-exported by a public entry) | none |
| `RebaseInstruction.oid` doc comment | src/application/commands/rebase.ts | PUBLIC doc text | `npm run docs:json` → commit reports/api.json in the part that edits it |

Breaking surface (ADR-1337): Parts 2–5 carry `fix(rebase)!:` (new error code; the range and
all-`drop` refusals disappear; leading `squash`/`fixup` changes code; `run` leaves a rebase in
progress on refusal). Parts 1, 6, 7 are `fix(rebase):`.

Code map today (verified on this branch):

| File | Symbol / anchor | Today |
|---|---|---|
| src/domain/rebase/todo.ts | `const TODO_LINE = /^(pick\|reword\|edit\|squash\|fixup\|drop) (\S+) # (.*)$/;`, `RebaseTodoEntry` (`readonly subject: string;`), `const serializeLine`, `const parseLine`, `export const markOriginallyEmpty`, `const EMPTY_MARK = ' # empty';` | a subjectless line throws `INVALID_SEQUENCER_TODO`; `parseLine` imports `invalidSequencerTodo` (value) from ../commands/error.js |
| src/application/commands/internal/rebase-state.ts | `export type ResolvedRebaseTodoEntry` (first branch `readonly subject: string;`), `export interface RebaseProgress`, `export const readRebaseProgress`, `const resolveEntries`, `export const writeRescheduledLine`, `const file = (ctx: Context, name: string)` | `readRebaseProgress` reads `done` unconditionally (`FILE_NOT_FOUND` without it) and resolves every live line (`INVALID_SEQUENCER_TODO` on `nosuch`); `rescheduled: !(await ctx.fs.exists(file(ctx, 'message')))` |
| src/application/commands/rebase.ts | `interface PlannedPick` (~268), `const commitsToReplay = async (` (~290), `export interface RebaseInstruction` (~181, its oid JSDoc reads "A commit-ish in the onto..HEAD range."), `const detachHead = async (` (~397), `const freshStopOf = async (` (~548), `const replayFrom = async (` (~996), `const startInteractive = async (` (~1041, `const [base] = await mergeBasesOf(`), `export const rebaseRun = async (` (~1088), `export const rebaseContinue` (~1229), `const continueRescheduled` (~1254), `const retryRescheduledPick` (~1267), `const skipRescheduled` (~1340), `export const rebaseSkip` (~1466), `export const rebaseAbort` (~1504), `interface PlannedInstruction` (~1549), `interface InteractivePlan` (~1558, `readonly base: ObjectId \| undefined;`), `const planInteractive = async (` (~1574), `const leadingFold` (~1621), `const detachInteractive = async (` (~1638), `const rewordMessage` (~1837, its `// Stryker disable next-line BooleanLiteral: equivalent — planInteractive refuses …`), `const defaultTodoOf` (~2486), `const backupHeaderOf` (~1203), `const rebaseRunInteractive = async (ctx: Context, plan: InteractivePlan)` (~2513), `const isInteractiveState` (~2549) | `planInteractive` refuses all-`drop`, a leading `squash`/`fixup`, a reword without message, an empty reword/squash message, and any oid outside `commitsToReplay(base, head)`, all `INVALID_OPTION` before any write |
| same | imports: `import { mergeBasesOf } from '../primitives/merge-base.js';`, `import { walkCommits, walkCommitsStoppingAt } from '../primitives/walk-commits.js';`, `import { resolveCommitIsh } from './internal/commit-ish.js';`, `runInformationalHook` (from ../primitives/run-hook.js, already imported) | each of the first three is used only by the range check / `startInteractive`'s merge base |
| src/application/commands/rev-parse.ts | `export const evaluateRevision = (ctx: Context, expression: string): Promise<ObjectId>` | git's `get_oid` over one expression (full revision grammar: `side~1`, tag names, abbreviations), no misspelt-name diagnosis |
| src/application/commands/internal/misspelt-revision.ts | `export const namesNoObject` | true for `OBJECT_NOT_FOUND`, `REVPARSE_UNRESOLVED`, `PATH_NOT_IN_TREE`, `AMBIGUOUS_OID_PREFIX` |
| src/application/commands/internal/commit-ish.ts | `export const isObjectReadFault` | true for `OBJECT_NOT_FOUND`, `INVALID_OBJECT_ID` |
| src/application/primitives/internal/peel-chain.ts | `export async function peelChain<T>(ctx, startId, read, nextHop)` → `{ id, result }`; `export const tagHop` | peels annotated tags to the first non-tag object (used so by commit-ish.ts `resolveCommitIsh`) |
| src/application/commands/internal/post-checkout.ts | `BRANCH_FLAG` | `'1'`, as checkout.ts fires `runInformationalHook(ctx, 'post-checkout', { args: [oldOid, oid, BRANCH_FLAG] })` |
| src/domain/commands/error.ts | `\| { readonly code: 'INVALID_SEQUENCER_TODO'; readonly reason: string }` (~518), `export const invalidSequencerTodo` (~1553), `export const invalidSymmetricRange` (~1601, the pattern for a list-carrying factory), `sanitizeForDisplay` import | — |
| src/domain/error.ts | `case 'INVALID_SEQUENCER_TODO':` (~767) inside the message switch ending `const _exhaustive: never = data;` | — |

git's todo parser (sequencer.c `todo_list_parse_insn_buffer` + `parse_insn_line`), the rule every
fault row follows, per line i (reported as line i + 1):

1. the revision goes through `repo_get_oid` (any revision; a full-width hex is taken as is,
   without reading). Failure → `unresolvable` (`error: could not parse '<rev>'`).
2. `lookup_commit_reference` peels tags; an absent object → `missing-object` (no line of its
   own); a non-commit → `not-a-commit` with the PEELED type (`object <rev's oid> is a <type>,
   not a commit`).
3. a commit with more than one parent on any verb but `drop` → `merge-commit`.
4. only for a line that passed 1–3: a `squash`/`fixup` before any passed non-`drop` line →
   `no-previous-commit`; a passed non-`drop` line opens the way for every later one. A line
   that failed 1–3 neither opens the way nor gets this check.

Every faulty line is collected; git then dies once. tsgit-only refusals (no git counterpart, git
has an editor) stay up front, before any write: an empty list (`INVALID_OPTION`, reason exactly
`nothing to do`), a `reword` without `message`, a `reword`/`squash` whose message cleans to empty.

git's not-started state (what the die leaves; Parts 5–6): `pre-rebase` fired, `ORIG_HEAD` = the
branch tip, HEAD detached at `onto` (never the leading-pick fold) with HEAD reflog
`rebase (start): checkout <ontoName>`, `post-checkout <tip> <onto> 1` (Part 7), the branch ref
unmoved, and the state directory holding exactly seven files: `git-rebase-todo` (the
instructions, one `<verb> <revision as given>\n` each), `git-rebase-todo.backup` (git's generated
pick list + header + help, as `freshStopOf` builds it), `head-name` (`refs/heads/<b>\n` or
`detached HEAD\n`), `interactive` (empty), `no-reschedule-failed-exec` (empty), `onto`
(`<oid>\n`), `orig-head` (`<oid>\n`) — plus `autostash` when one was recorded before. No `done`,
`msgnum`, `end`, `message`, `stopped-sha`, `REBASE_HEAD`.

Unit fixture R (memory repo, built in the NEW suite test/unit/application/commands/rebase-todo-parse.test.ts;
copy the helpers `AUTHOR`, `setUser`, `writeAddCommit`, `readMerge`, `readGit`,
`reflogMessages`, `exists` from the top of test/unit/application/commands/rebase-empty-pick.test.ts):

| Name | Build |
|---|---|
| `base` | on `main`: adds `a` = `1\n` |
| `t1`, `t2` | branch `topic` from `base`: `t1` adds `t1`, `t2` adds `t2` (HEAD ends on `topic`) |
| `s1`, `q1`, `merge` | branch `side` from `base`: `s1` adds `s`; branch `side2` from `s1`: `q1` adds `q`; `merge` = `createCommit` (src/application/primitives/create-commit.ts) with `q1`'s tree, parents `[s1, q1]`, message `merge side2\n`; `updateRef` `refs/heads/side` → `merge` |
| `m1` | `main` after `base`: adds `m` (`onto`) |
| `o1` | branch `other` from `m1`: adds `o` |
| `tree`, `blob` | `merge`'s tree id; the blob id of `s` in it |
| `tag-side`, `tag-tree` | annotated tags (`tagCreate` from src/application/commands/tag.ts, `{ name, target, message }`) of `s1` and of `tree` (if `tagCreate` refuses a tree target, write the tag object with `writeObject` and `updateRef` `refs/tags/tag-tree`) |

`rebaseRun(ctx, { upstream: 'main', interactive })` from `topic`. Wire hooks with
`createMemoryContext({ hooks: runner })` and `new MemoryHookRunner()` (src/adapters/memory/memory-hook-runner.ts,
`runner.calls` = `{ name, args, stdin }`). Revisions used for faults (dictionary-safe for
cspell): unresolvable `nosuch`, unknown abbreviation `0000000`, missing object `'1'.repeat(40)`.

Requirements → parts: R1 → 3 (+4 for the merge-on-`drop` exemption), R2 → 3, R3 → 4, R4 → 2+4,
R5 → 5 (+7 for `post-checkout`), R6 → 6, R7 → 3, R8 → 10. G-g (subjectless lines) → 1, G-h → 7.
Interop rows I1–I10 → 8, I11–I20 → 9.

Mutation focus (validation phase, scoped Stryker on rebase.ts, rebase-state.ts, todo.ts and the
error factory): each fault reason, the `drop` merge exemption, the "a passed line opens the way"
rule, the full-width fast path, `started`. Every one of them has its own unit row below.

Size: one `chore(size)` raise may follow Part 10 after a clean build (`rm -rf dist .wireit`);
the session does it, it is not a part.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | How a todo line's revision resolves | A: `evaluateRevision` (git's `get_oid`, full grammar), with a full-width hex taken as is (git's `get_oid_hex` fast path, no read), then `peelChain(…, tagHop)` · B: `resolveCommitIshObject` as the design's code map says · C: `readCommittish` (rev-parse.ts, filters candidates to commit-ish) | A | B's `resolveNamed` (commit-ish.ts) tries only an exact oid, `@{-n}`, the ref ladder and an oid prefix: `side~1` refuses `REF_NOT_FOUND`, so R1's revision row (design P8) cannot pass. C disambiguates abbreviations toward commits, git's todo parser does not. A is git's call; the fast path makes a 40-hex absent object `missing-object` (design V1) whatever `evaluateRevision` does with it |
| DC-P2 | Bytes of a well-formed line in the not-started live todo | A: every line `<verb> <revision as given>`, no subject · B: well-formed lines `<verb> <full oid> # <subject>`, faulty ones `<verb> <revision>` | A | git keeps the editor's bytes verbatim; tsgit's "editor output" is the instruction list, so one rule renders it. The interop feeds git the same bytes, so either is byte-equal; A keeps the re-parse on `continue` reading exactly what `run` was given |
| DC-P3 | Subject of a line replayed after a repaired not-started state | A: the live line's own subject (absent stays absent), as git's `todo_list_to_strbuf` writes the line's argument back verbatim into `done` / `git-rebase-todo` · B: the commit's subject, as a fresh run plans it | A | B writes `pick <oid> # t1` where git writes `pick <oid>` after a resume of A-rendered lines: a later stop's `done` differs (design S6) |
| DC-P4 | Not-started state carrier | A: `RebaseProgress.started: boolean` (`done` exists) with `done`/`remaining` empty when not started, plus an internal `readLiveTodo(ctx)` returning the raw parsed lines · B: `RebaseProgress` becomes a union `{ started: true; … } \| { started: false; liveTodo }` | A | A touches one interface and one reader; B forces a narrowing at every `progress.done` reader (abort, continue, skip, rescheduled paths) for one branch |
| DC-P5 | Home of the new unit rows | A: new suite test/unit/application/commands/rebase-todo-parse.test.ts with fixture R; existing rows of rebase.test.ts flipped in place · B: all in the 8.2k-line rebase.test.ts | A | rebase.test.ts is far past any reading budget; the sibling-suite precedent is rebase-empty-pick.test.ts, and narrowed Stryker buckets pick up `rebase-*.test.ts` |
| DC-P6 | `REBASE_TODO_INVALID` message text (tsgit's, not git's: ADR-249) | A: `invalid rebase todo: line 2 (not-a-commit), line 3 (unresolvable)` · B: `invalid rebase todo (<n> faulty lines)` | A | names each line and reason without rendering git's text; B drops what a log reader needs |

Order pins the design leaves to implementation, each settled by a probe in its part: `continue`
on a repaired not-started state with a STAGED change (Part 6: route through `continueRescheduled`,
which refuses `WORKING_TREE_DIRTY`; a git probe must agree, else blocker); `skip` on a
not-started state resets hard BEFORE it re-parses (builtin/rebase.c `ACTION_SKIP` calls
`reset_head(RESET_HEAD_HARD)` then runs the sequencer; Part 6 pins it with a git probe);
`post-checkout` under `pull` rebasing (Part 9, I20).

## Part 1 — a todo line may carry no subject

### Context

Commit `fix(rebase):` — internal types only. Makes ` # <subject>` optional on read and write, so
tsgit reads git's subjectless lines (design X3: a git stop whose todo is `pick <oid>` makes
tsgit's `continue`/`abort` throw `INVALID_SEQUENCER_TODO`) and can later write a faulty line as
`<verb> <revision>`.

Files edited:
- `src/domain/rebase/todo.ts`:
  - `RebaseTodoEntry`: `readonly subject: string;` → `readonly subject?: string;`.
  - `TODO_LINE` → `/^(pick|reword|edit|squash|fixup|drop) (\S+)(?: # (.*))?$/`.
  - `parseLine`: the pick branch spreads `subject` only when group 3 matched (the `reset` branch
    below it is the pattern; under `exactOptionalPropertyTypes` never write `subject: undefined`).
  - `serializeLine` default branch: `${line.action} ${line.oid}` + (` # ${line.subject}` only when
    `line.subject !== undefined`) + `\n`. A small named helper shared with nothing else is fine;
    `merge` keeps its required subject.
  - `markOriginallyEmpty`: mark only a commit line that HAS a subject
    (`isCommitLine(line) && line.subject !== undefined && emptyOids.has(line.oid)`): the mark
    models git's generator, which always writes a subject.
  - top JSDoc: say the ` # <subject>` part is optional, as git accepts it.
- `src/application/commands/internal/rebase-state.ts`: `ResolvedRebaseTodoEntry` first branch
  `readonly subject: string;` → optional.
- `src/application/commands/rebase.ts`: `interface PlannedPick` and `interface PlannedInstruction`
  `readonly subject: string;` → optional. Then follow `npm run check:types`: every site that
  builds a planned line from a commit keeps setting `subject` (e.g. `buildTodoEntries`'s
  `subject: subjectLine(…)`, `planInteractive`'s `subject`); no site may read a subject as a
  required string (grep `\.subject` in rebase.ts: today none reads it besides serialization).
- `test/unit/domain/rebase/todo.test.ts`: block `describe('Given parseRebaseTodo'` (~line 55);
  the row titled "When a pick line has no ` # ` subject separator" (~118) asserts a throw
  today — it flips.
- `test/unit/domain/rebase/todo.properties.test.ts`: generators in
  test/unit/domain/rebase/arbitraries.ts (read-only): derive a subjectless list inline
  (`arbRebaseTodoList().map((lines) => lines.map(({ action, oid }) => ({ action, oid })))`).
  `numRuns` 200.
- `test/unit/application/commands/rebase.test.ts`: new describe near the edit-stop rows
  (anchor `describe('rebaseRun (interactive)'`), using `seedLinear` and `readMerge`.

### TDD steps

1. RED (todo.test.ts) flip 'When a pick line has no ` # ` subject separator' → 'Then it parses
   the verb and oid with no subject key': `parseRebaseTodo('pick aaaaaaa\n')` equals
   `[{ action: 'pick', oid: 'aaaaaaa' }]` and `'subject' in result[0]` is false — fails: throws
   `INVALID_SEQUENCER_TODO`.
2. RED (todo.test.ts) 'Given a subjectless drop line, When serialized, Then it is "drop nosuch\n"'
   — fails: writes `drop nosuch # undefined\n`.
3. RED (todo.test.ts, `Given markOriginallyEmpty` area) 'Given a subjectless commit line whose
   oid is in the set, Then it is returned unchanged' — fails: subject becomes `undefined # empty`.
4. RED (rebase.test.ts) 'Given an edit stop whose done and todo lines carry no subject (written
   over by the test: `pick <c1>\nedit <c2>\n` over done, `pick <c3>\n` over the live todo), When
   continue runs, Then the rebase finishes with main at c3' and a sibling 'When abort runs, Then HEAD returns to
   refs/heads/main at c3' —
   fail: `readRebaseProgress` throws `INVALID_SEQUENCER_TODO` (`pick <c1>`).
5. GREEN — regex, parse spread, serializer, mark guard, the type changes in the three files.
6. GUARD (todo.test.ts) 'Given "pick <oid> # " (empty subject), Then the subject is ""' and
   round-trips byte for byte — passes: group 3 matches the empty string.
7. GUARD (todo.properties.test.ts) 'Given an arbitrary subjectless todo, When serialized then
   parsed, Then it round-trips' — passes after step 5.
8. REFACTOR — no duplicated verb list; the existing `// Stryker disable` on the reset spread
   stays untouched.

### Gate

```
npx vitest run test/unit/domain/rebase/todo.test.ts test/unit/domain/rebase/todo.properties.test.ts test/unit/application/commands/rebase.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/rebase/todo.ts src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/domain/rebase/todo.test.ts test/unit/domain/rebase/todo.properties.test.ts test/unit/application/commands/rebase.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): read and write a todo line that carries no subject, as git does`

## Part 2 — the todo-invalid error listing every faulty line

### Context

Commit `fix(rebase)!:` — widens the exported `TsgitErrorData`. Nothing throws it yet (Part 4
does); knip counts the test files as entries (vitest plugin), so the factory is not dead.

Files edited:
- `src/domain/commands/error.ts`:
  - new exported type, placed just above the `CommandError` union (or beside
    `SymmetricRangeNonCommit`):
    ```ts
    /** One todo line git's parser rejects. */
    export type RebaseTodoFault = {
      /** 1-based, as git numbers the todo's lines. */
      readonly line: number;
      readonly action: RebaseTodoAction;
      /** The line's revision as given, sanitised. */
      readonly revision: string;
    } & (
      | { readonly reason: 'unresolvable' | 'missing-object' | 'merge-commit' | 'no-previous-commit' }
      | { readonly reason: 'not-a-commit'; readonly type: ObjectType }
    );
    ```
    `RebaseTodoAction`: `import type { RebaseTodoAction } from '../rebase/todo.js';` — a
    type-only cycle (todo.ts imports this module's `invalidSequencerTodo` value), which
    .dependency-cruiser.cjs `no-circular` allows ("type-only cycles are safe"). Run
    `npm run check:architecture` once; if it objects, inline the six-verb literal union instead.
    `ObjectType` is already imported (`import { MAX_OBJECT_ID_IN_ERROR, type ObjectType }`).
  - `CommandError` member right after `| { readonly code: 'INVALID_SEQUENCER_TODO'; readonly reason: string }`:
    `| { readonly code: 'REBASE_TODO_INVALID'; readonly faults: ReadonlyArray<RebaseTodoFault> }`.
  - factory after `export const invalidSequencerTodo`: `rebaseTodoInvalid(faults)` →
    `new TsgitError({ code: 'REBASE_TODO_INVALID', faults: faults.map((f) => ({ ...f, revision: sanitizeForDisplay(f.revision) })) })`.
    A comment says git's parser reports every faulty line, then dies once.
- `src/domain/error.ts`: `case 'REBASE_TODO_INVALID':` after `case 'INVALID_SEQUENCER_TODO':`
  returning (DC-P6 A) ``invalid rebase todo: ${data.faults.map((f) => `line ${f.line} (${f.reason})`).join(', ')}``
  (extract a named renderer if the switch arm grows past one line, like `renderBundleBadHeader`).
- `test/unit/domain/commands/error.test.ts`: message-table row next to
  `"CANNOT_PICK_NON_COMMIT: HEAD:d/f: can't cherry-pick a blob"` (~2322); a factory describe
  modelled on `describe('Given the invalidSymmetricRange error helper'` (~2481).
- `test/unit/domain/exhaustiveness.ts`: `case 'REBASE_TODO_INVALID':` next to
  `case 'INVALID_SEQUENCER_TODO':`.
- `docs/use/errors.md`: a row right after the `INVALID_SEQUENCER_TODO` row (~178), in the
  table's three-column shape:
  ```
  | `REBASE_TODO_INVALID` | `faults` | An interactive `rebase.run` todo has lines git's parser rejects; each fault carries `line` (1-based), `action`, `revision` as given, `reason` (`unresolvable`, `missing-object`, `not-a-commit` with the peeled `type`, `merge-commit`, `no-previous-commit`). The rebase is left started, as git leaves it. |
  ```
- `reports/api.json`: `npm run docs:json`, commit the regenerated file (large typedoc-id diff is
  normal).

### TDD steps

1. RED (error.test.ts) 'Given the rebaseTodoInvalid error helper, When called with a
   not-a-commit fault and an unresolvable fault whose revision carries a control byte, Then
   data carries every fault in order with the revision sanitised' (`toEqual` the whole data;
   `not.toEqual(expect.objectContaining(…raw revision…))`) — fails: `rebaseTodoInvalid` is not
   exported.
2. RED (error.test.ts) message-table row `{ code: 'REBASE_TODO_INVALID', faults: [line 2
   not-a-commit tree, line 3 unresolvable] }` → `'REBASE_TODO_INVALID: invalid rebase todo: line 2 (not-a-commit), line 3 (unresolvable)'`
   — fails to compile until the union member exists (then the switch's `never` arm).
3. GREEN — type, union member, factory, message case, exhaustiveness case.
4. REFACTOR — errors.md row; `npm run docs:json`; `npm run check:architecture`.

### Gate

```
npx vitest run test/unit/domain/commands/error.test.ts test/unit/domain/error.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/commands/error.ts src/domain/error.ts test/unit/domain/commands/error.test.ts test/unit/domain/exhaustiveness.ts && npm run check:spelling
```

### Commit

`fix(rebase)!: add the todo-invalid refusal that lists every faulty todo line`

## Part 3 — a todo line replays any commit git resolves

### Context

Commit `fix(rebase)!:` — the `INVALID_OPTION` range refusal and the all-`drop` refusal vanish.
Faults are NOT classified yet: a line naming no commit still throws whatever resolution throws
(Part 4 turns those into faults). Up-front refusals stay up front.

Files created / edited:
- `src/application/commands/rebase.ts`:
  - delete `commitsToReplay` (anchor `const commitsToReplay = async (`) and its imports
    `walkCommits, walkCommitsStoppingAt` and `mergeBasesOf` (grep first: each must have no other
    use), `InteractivePlan.base`, `startInteractive`'s `const [base] = await mergeBasesOf(…)`;
    `sides: Omit<InteractivePlan, 'instructions' | 'base'>` → `Omit<InteractivePlan, 'instructions'>`;
    the `{ ...sides, instructions, base }` spread loses `base`; `startInteractive`'s JSDoc drops
    the `base` sentence.
  - split `planInteractive` (anchor `const planInteractive = async (`):
    `assertInstructionsWellFormed(instructions): void` — an empty list throws
    `invalidOption('interactive', 'nothing to do')`; the leading `squash`/`fixup` check stays here
    unchanged for now (Part 4 moves it); the per-instruction reword checks (`reword requires a
    message (no editor in a library)`, `${inst.action} message must not be empty`) move here,
    over every instruction, before any read. The all-drop guard is deleted.
    `planTodoInstruction(ctx, inst): Promise<PlannedInstruction>` — resolve (DC-P1 A) then plan:
    ```ts
    const todoLineObject = async (ctx: Context, revision: string) => {
      const id = isOid(revision, ctx.hashConfig) ? (revision as ObjectId) : await evaluateRevision(ctx, revision);
      return peelChain(ctx, id, readObject, tagHop);   // { id, result }
    };
    ```
    the planned line is `{ action, oid: <peeled id>, subject: subjectLine(<commit>.data.message) }`
    plus the existing message spread, KEEPING the existing line
    `// Stryker disable next-line ConditionalExpression: equivalent — forcing this …` above it
    verbatim. Read the commit message from the peeled `result` (a `Commit`; check the field path
    in src/domain/objects) or keep `readCommitData(ctx, oid)` as today.
    Imports: `evaluateRevision` from './rev-parse.js'; `peelChain`, `tagHop` from
    '../primitives/internal/peel-chain.js'; `readObject` from '../primitives/read-object.js';
    `isOid` from '../../domain/objects/index.js' (skip any already imported); drop the
    `resolveCommitIsh` import if unused.
  - `rebaseRunInteractive`: `assertInstructionsWellFormed(plan.instructions)` first, then
    `defaultTodoOf` (git generates its todo before the editor runs), then plan every instruction,
    then `writeOrigHead`… (rest unchanged).
  - existing `// Stryker disable next-line BooleanLiteral: equivalent — planInteractive refuses an
    empty reword message up front …` in `rewordMessage` (~1846): replace the name
    `planInteractive` with `assertInstructionsWellFormed` in its rationale text only.
  - `RebaseInstruction.oid` doc comment (today "A commit-ish in the onto..HEAD range.") →
    "Any revision naming a commit, in or out of onto..HEAD, as git's todo accepts it; a merge
    commit only on drop." (code-format onto..HEAD and drop as the file's JSDoc does).
- `reports/api.json`: `npm run docs:json` (the doc comment above is public).
- `test/unit/application/commands/rebase-todo-parse.test.ts` — NEW suite, fixture R (Shared
  facts). Top-level `describe('rebaseRun with todo lines outside the rebased range')`.
- `test/unit/application/commands/rebase.test.ts`: block `describe('Given an invalid interactive todo'`
  (~2167): `When every instruction is a drop` flips to a finish; `When an instruction names a
  commit outside the range` (`pick base` with `upstream: base`) flips to the empty-pick stop
  `{ kind: 'empty', commit: base, remaining: 0 }`; add `When the list is empty` (reason exactly
  `nothing to do`). Move the flipped rows out of `Given an invalid interactive todo` into a
  `Given …` that names them truly. Helper `dataReason` (~1973).

### TDD steps

1. RED (rebase-todo-parse.test.ts) 'Given topic t1, t2 and side s1 outside main..topic, When
   run with pick t1, pick s1, pick t2, Then s1 replays between them' — `result.kind` `rebased`,
   `commits` sources `[t1, s1, t2]`, each created commit's parent the previous created one
   (first = `m1`), the tip tree has `s`; HEAD reflog holds `rebase (pick): s1`. Also the flipped
   rebase.test.ts row (`pick base` → `kind: 'empty'`). Both fail: `INVALID_OPTION` (`…is not in
   the list of commits to be rebased`).
2. GREEN — delete the range check and the `base` plumbing; split `planInteractive`.
3. GUARD rows (rebase-todo-parse.test.ts), each its own `it`, passing because the range check is
   gone and the replay engine treats every planned line alike:
   `reword s1` with `message: 'RW-s1'` (tip-1 message `RW-s1\n`; runner records `post-rewrite`
   `amend`); `edit s1` → `{ kind: 'stopped', commit: s1, remaining: 1 }`, `done` =
   `pick <t1> # t1\nedit <s1> # s1\n`, `git-rebase-todo` = `pick <t2> # t2\n`, `stopped-sha` and
   `REBASE_HEAD` = s1, `amend` = HEAD; `squash s1` (meld parent `m1`, one created commit for
   t1+s1); `fixup s1` (meld keeps message `t1\n`); leading `pick s1` (s1' parent `m1`); `drop s1`
   (commits t1', t2' only); `pick tag-side` (source recorded as `s1`, the peeled commit);
   `pick base` and `pick m1` mid-list → `{ kind: 'empty', commit }`; `pick o1` first → the HEAD
   reflog entry `rebase (start): checkout main` has new id `o1` (the fold) and the post-rewrite
   stdin lists t1, t2 only; `drop merge` → finishes (merge on `drop` accepted).
4. RED (rebase-todo-parse.test.ts) 'When run with pick t1, pick side~1, pick t2, Then side~1
   replays as s1' — fails: `REF_NOT_FOUND` (`resolveCommitIsh` has no `~` grammar).
5. GREEN — `todoLineObject` (DC-P1 A) replaces `resolveCommitIsh`.
6. RED (rebase.test.ts) flipped all-drop row: 'When every instruction is a drop, Then it finishes
   with main at onto' (`result` `{ kind: 'rebased', commits: [] }`, `refs/heads/main` = `base`,
   HEAD reflog newest `rebase (finish): returning to refs/heads/main`) and the new empty-list row
   (`{ code: 'INVALID_OPTION', option: 'interactive', reason: 'nothing to do' }` via try/catch,
   and no `ORIG_HEAD`) — fail: `INVALID_OPTION` with reason `nothing to do (every instruction
   drops a commit)`.
7. GREEN — `assertInstructionsWellFormed` keeps only the empty-list guard.
8. GUARD (rebase.test.ts) existing reword-without-message and empty-message rows still refuse
   before any write (they assert no `ORIG_HEAD` / HEAD attached; add that assertion where a row
   lacks it).
9. REFACTOR — `npm run docs:json`; run the rebase cluster once
   (`npx vitest run test/unit/application/commands/rebase test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/pull.test.ts`)
   and fix any red it exposes in this part.

### Gate

```
npx vitest run test/unit/application/commands/rebase-todo-parse.test.ts test/unit/application/commands/rebase.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-todo-parse.test.ts test/unit/application/commands/rebase.test.ts && npm run check:spelling
```

### Commit

`fix(rebase)!: replay a todo line naming any commit git resolves, as git does`

## Part 4 — git's parser faults, all of them, as one refusal

### Context

Commit `fix(rebase)!:` — a leading `squash`/`fixup` changes code from `INVALID_OPTION` to
`REBASE_TODO_INVALID`; unresolvable / non-commit lines change from `REF_NOT_FOUND` /
`OBJECT_NOT_FOUND` / … to it. The throw still happens up front (before `ORIG_HEAD`); Part 5
moves it to git's die point.

Files edited:
- `src/application/commands/rebase.ts`:
  ```ts
  type TodoParse =
    | { readonly kind: 'parsed'; readonly planned: ReadonlyArray<PlannedInstruction> }
    | { readonly kind: 'faulty'; readonly faults: ReadonlyArray<RebaseTodoFault> };
  const parseTodoInstructions = async (ctx: Context, instructions: ReadonlyArray<RebaseInstruction>): Promise<TodoParse> => …
  ```
  git's rule (Shared facts, steps 1–4). Per line: `isOid` fast path else `evaluateRevision`, a
  `namesNoObject(error)` (from './internal/misspelt-revision.js') → `unresolvable`, any other
  error rethrows; `peelChain` with `isObjectReadFault(error)` (from './internal/commit-ish.js')
  → `missing-object`, other errors rethrow; `result.type !== 'commit'` → `not-a-commit` with
  `type: result.type`; `parents.length > 1 && action !== 'drop'` → `merge-commit`; then the
  `no-previous-commit` check with an `opened` flag set by a passed non-`drop` line. Keep each
  helper < 20 lines (a per-line `classifyTodoLine` returning `{ kind: 'planned' } | { kind:
  'fault' }`, a fold over lines). `revision: inst.oid`, `line: index + 1`.
  `assertInstructionsWellFormed` loses the leading-`squash`/`fixup` check.
  `rebaseRunInteractive`: `const parse = await parseTodoInstructions(…)`; `if (parse.kind ===
  'faulty') throw rebaseTodoInvalid(parse.faults);` (import from ../../domain/commands/error.js)
  before `writeOrigHead`.
- `test/unit/application/commands/rebase-todo-parse.test.ts`: new
  `describe('rebaseRun with a faulty todo')`.
- `test/unit/application/commands/rebase.test.ts`: `describe('Given a leading squash'` (~3481),
  `describe('Given a drop before a squash'` (~3761), `describe('Given a leading fixup'` (~3786)
  flip to `REBASE_TODO_INVALID` data (`faults: [{ line, action, revision: <oid>, reason:
  'no-previous-commit' }]`) asserted with try/catch `.data` `toEqual`.
- `test/integration/commit-ish-corrupt-candidate-interop.test.ts`: the `describe.each` over
  `non-hex` / `truncated` / `absent` / `missing-ref` with `When git rebase -i and rebaseRun take
  the todo pick x` (~495): tsgit's expected `data` becomes `{ code: 'REBASE_TODO_INVALID',
  faults: [{ line: 1, action: 'pick', revision: 'x', reason }] }`, `reason` per variant taken
  from git's own stderr in that row (`error: could not parse 'x'` present → `unresolvable`,
  absent → `missing-object`); add the matching `expect(expected.stderr)` line so the reason is
  pinned. Keep its "no rebase-merge" / HEAD assertions (Part 5 flips them).

### TDD steps

1. RED (rebase-todo-parse.test.ts) `it.each` 'Given a todo whose second line <kind>, When run,
   Then it refuses with that one fault on line 2': `nosuch` → `unresolvable`; `0000000` →
   `unresolvable`; `'1'.repeat(40)` → `missing-object`; `<tree>` → `not-a-commit` `type: 'tree'`;
   `<blob>` → `not-a-commit` `type: 'blob'`; `tag-tree` → `not-a-commit`, `type: 'tree'`,
   `revision: 'tag-tree'`; `drop <tree>` → `not-a-commit` and `drop` 40×`1` → `missing-object`
   (a `drop` line is parsed like any other) — each fails: today the resolution error propagates
   (`REVPARSE_UNRESOLVED` / `OBJECT_NOT_FOUND` / a non-commit read error), not
   `REBASE_TODO_INVALID`.
2. GREEN — `parseTodoInstructions` steps 1–2 and the throw.
3. RED `it.each` over `pick`, `edit`, `reword` (with message), `squash`, `fixup`: 'Given pick t1
   then <verb> merge, Then it refuses merge-commit on line 2' — fails: a merge parses today.
4. GREEN — step 3 (the `drop` exemption; the Part 3 `drop merge` GUARD keeps it honest).
5. RED rows for step 4 of git's rule, each isolated: `squash t1` alone, `fixup t1; pick t2`,
   `drop t1; squash t2`, `drop t1; fixup t2`, `squash s1; pick t2` → `no-previous-commit` on line
   1 (2 for the drop rows); `squash t1; pick <tree>` → `[line 1 no-previous-commit, line 2
   not-a-commit]`; `pick <tree>; squash t1` → `[line 1 not-a-commit, line 2 no-previous-commit]`
   (a failed line opens nothing); `squash merge; pick t1` → only `[line 1 merge-commit]` (a
   failed line gets no leading check); `pick <tree>; pick nosuch; pick t2` → two faults, lines 1
   and 2; `squash t1; squash t2; pick s1` → two `no-previous-commit`. Plus the three flipped
   rebase.test.ts rows and the interop row. They fail: the leading check is still the up-front
   `INVALID_OPTION`, and no list is collected.
6. GREEN — move the leading check into the fold with the `opened` flag.
7. GUARD — every fault row also asserts no `ORIG_HEAD`, HEAD still `ref: refs/heads/topic`, no
   state directory (true until Part 5; Part 5 rewrites exactly these assertions).
8. REFACTOR — helpers under 20 lines; no duplicated verb sets (reuse a named
   `MELD_ACTIONS`-style set if one exists, grep `'squash' || ` in rebase.ts).

### Gate

```
npx vitest run test/unit/application/commands/rebase-todo-parse.test.ts test/unit/application/commands/rebase.test.ts test/integration/commit-ish-corrupt-candidate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase-todo-parse.test.ts test/unit/application/commands/rebase.test.ts test/integration/commit-ish-corrupt-candidate-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase)!: refuse every faulty todo line at once with the todo-invalid error`

## Part 5 — the refusal starts the rebase and leaves git's state

### Context

Commit `fix(rebase)!:` — `run` now leaves a rebase in progress on a faulty todo (ADR-1334). Until
Part 6, tsgit's `abort`/`continue` cannot read that state yet (they read `done`); the git side
can.

Files edited:
- `src/application/commands/internal/rebase-state.ts`: after `export const writeRescheduledLine`:
  ```ts
  /** What git leaves when its todo parser dies before the first line: the rebase is started, nothing replayed. */
  export interface RebaseNotStarted {
    readonly headName: string;
    readonly onto: ObjectId;
    readonly origHead: ObjectId;
    readonly todo: ReadonlyArray<RebaseTodoLine>;
    readonly backup: RebaseTodoBackup;
  }
  export const writeRebaseNotStarted = async (ctx: Context, state: RebaseNotStarted): Promise<void> => …
  ```
  writes exactly the seven files of Shared facts (`head-name`, `onto`, `orig-head`,
  `git-rebase-todo` via `serializeRebaseTodo`, `git-rebase-todo.backup` via
  `rebaseTodoBackup(backup.todo, backup.header)`, `interactive` and `no-reschedule-failed-exec`
  empty), the way `writeRescheduled` writes its shared ones (`const write = (name, body) =>
  ctx.fs.writeUtf8(file(ctx, name), body)`). Nothing else.
- `test/unit/application/commands/internal/rebase-state.test.ts`: new describe after the
  rescheduled-line rows (grep `writeRescheduledLine`), using the file's `read` helper and its
  `ONTO`/`ORIG`/`T1` constants.
- `src/application/commands/rebase.ts`: `rebaseRunInteractive` becomes (design §2):
  ```ts
  assertInstructionsWellFormed(plan.instructions);
  const defaultTodo = await defaultTodoOf(ctx, plan);
  const parse = await parseTodoInstructions(ctx, plan.instructions);
  await writeOrigHead(ctx, plan.headCommit);
  if (parse.kind === 'faulty') return refuseNotStarted(ctx, plan, defaultTodo, parse.faults);
  …unchanged fold / detach / replay…
  ```
  `refuseNotStarted(ctx, plan, defaultTodo, faults): Promise<never>`: `detachInteractive(ctx,
  plan.headCommit, plan.ontoName, plan.onto)` (no fold); `backup` = `(await freshStopOf(ctx,
  backupHeaderOf(plan.upstream, plan.headCommit, plan.onto), defaultTodo)).backup`;
  `writeRebaseNotStarted(ctx, { headName: plan.branch ?? 'detached HEAD', onto: plan.onto,
  origHead: plan.headCommit, todo: plan.instructions.map(({ action, oid }) => ({ action, oid })),
  backup })` (DC-P2 A: `<verb> <revision as given>`, no subject); then `throw
  rebaseTodoInvalid(faults)`.
- `test/unit/application/commands/rebase-todo-parse.test.ts`: the `rebaseRun with a faulty
  todo` rows' Part 4 "nothing written" assertions are replaced by the late-state ones.
- `test/integration/commit-ish-corrupt-candidate-interop.test.ts` (same row as Part 4): tsgit now
  leaves the state as git does — assert the tsgit dir has the state directory, `git rev-parse
  HEAD` = `c1` there (onto), and the live todo file under the state directory = `pick x\n` in both
  (read git's before its `rebase --abort`); then `rebase --abort` the tsgit dir with git too and
  check HEAD returns to `c2`.

### TDD steps

1. RED (rebase-state.test.ts) 'Given a not-started state, When writeRebaseNotStarted persists
   it, Then the directory holds exactly the seven files with their bytes' (list the directory
   with `ctx.fs.readdir`, sort, `toEqual` the seven names; each file's bytes; no `done`) —
   fails: not exported.
2. GREEN — `writeRebaseNotStarted`.
3. RED (rebase-todo-parse.test.ts) 'Given pick t1, pick <tree>, pick t2, When run refuses,
   Then …' — one `it` each: `ORIG_HEAD` = `t2\n`; HEAD file = `${m1}\n` (detached at onto) and
   HEAD reflog newest `rebase (start): checkout main`; `refs/heads/topic` = `t2`, its reflog
   unchanged; `git-rebase-todo` = `pick ${t1}\npick ${tree}\npick ${t2}\n`;
   `git-rebase-todo.backup` = `rebaseTodoBackup([{ action: 'pick', oid: t1, subject: 't1' },
   { action: 'pick', oid: t2, subject: 't2' }], { shortUpstream: m1.slice(0, 7), shortOrigHead:
   t2.slice(0, 7), shortOnto: m1.slice(0, 7) })` (import from src/domain/rebase/index.js as
   rebase-empty-pick.test.ts does); `head-name` = `refs/heads/topic\n`; no `done`, no
   `REBASE_HEAD`; the error data still equals the Part 4 fault list. All fail: the throw happens
   before `writeOrigHead`.
4. GREEN — `refuseNotStarted` and the reordered `rebaseRunInteractive`.
5. GUARDs (rebase-todo-parse.test.ts), each isolated with its reason:
   - `pick o1; pick <tree>; pick t1` → HEAD = `m1`, not `o1` (refuseNotStarted detaches at onto).
   - dirty tracked `a` + `autostash: true` → the state directory also holds `autostash`
     (the stash oid), the work tree is clean at `m1` (`writeAutostash` precedes the start).
   - valueless `commit.cleanup` (append `\n[commit]\n\tcleanup\n` to the config) + the faulty todo
     → the cleanup refusal (assert its `.data`), no `ORIG_HEAD`, HEAD attached
     (`assertCommitCleanupValued` runs in `rebaseRun` before `startInteractive`).
   - empty list → `nothing to do`, no `ORIG_HEAD` (up-front guard).
   - a second `run` on the not-started state → `operationInProgress('rebase')` data
     (`rebaseStateExists`).
   - detached start (`checkout` `t2` detached first) → `head-name` = `detached HEAD\n`.
6. REFACTOR — rebase cluster run (as Part 3 step 9).

### Gate

```
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-todo-parse.test.ts test/integration/commit-ish-corrupt-candidate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-todo-parse.test.ts test/integration/commit-ish-corrupt-candidate-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase)!: start the rebase and leave git's state before refusing a faulty todo`

## Part 6 — continue, skip and abort a not-started rebase

### Context

Commit `fix(rebase):` — resumes now read git's (and tsgit's) not-started state.

Files edited:
- `src/application/commands/internal/rebase-state.ts`:
  - `RebaseProgress` gains `readonly started: boolean;` (DC-P4 A) with a JSDoc saying: the
    `done` file exists, so a line has run; a rebase whose todo parser died has none.
  - `readRebaseProgress`: `const started = await ctx.fs.exists(file(ctx, 'done'));`; when not
    started, `done: []` and `remaining: []` (the live lines may name no commit, so they are not
    resolved); otherwise as today.
  - `export const readLiveTodo = async (ctx: Context): Promise<ReadonlyArray<RebaseTodoLine>> =>
    parseRebaseTodo(await ctx.fs.readUtf8(file(ctx, 'git-rebase-todo')));`
- `test/unit/application/commands/internal/rebase-state.test.ts`: rows for both.
- `src/application/commands/rebase.ts`:
  - `rebaseContinue`: right after `await assertEverySourceLoadable(ctx);` (after the unstaged,
    unmerged and `commit.cleanup` checks git also runs first) and before `if (progress.rescheduled)`:
    `if (!progress.started) return continueNotStarted(ctx, progress);`.
  - `rebaseSkip`: right after its `await assertEverySourceLoadable(ctx);`:
    `if (!progress.started) return skipNotStarted(ctx, progress);`.
  - `replanNotStarted(ctx, progress): Promise<RebaseProgress>`: `lines` = the commit-verb lines
    of `readLiveTodo` (reuse `COMMIT_ACTIONS`); `parseTodoInstructions(ctx, lines.map(({ action,
    oid }) => ({ action, oid })))`; `faulty` → `throw rebaseTodoInvalid(parse.faults)` (nothing
    written); `parsed` → `{ ...progress, remaining: planned }` where each planned line takes the
    live line's subject, absent staying absent (DC-P3 A; lines and planned are 1:1 when clean).
    Fault line numbers count the commit-verb lines: tsgit writes no other line, and a git-made
    todo carries only its trailing help comments, which `parseRebaseTodo` drops.
  - `continueNotStarted = async (ctx, progress) => continueRescheduled(ctx, await replanNotStarted(ctx, progress))`
    (it writes `end`, refuses a staged change with `WORKING_TREE_DIRTY`, then
    `retryRescheduledPick` replays the live todo from HEAD with `done` = `[]`).
  - `skipNotStarted`: `head = resolveRef(ctx, HEAD)`; `protectedResetWorktreeToCommit(ctx,
    head)`; `assertCommitCleanupValued(ctx)`; then `retryRescheduledPick(ctx, await
    replanNotStarted(ctx, progress), head)` — git's `--skip` resets hard before the sequencer
    parses (builtin/rebase.c `ACTION_SKIP`).
  - `rebaseAbort` is unchanged: it needs `headName`, `origHead`, `done` only.
- `test/unit/application/commands/rebase-todo-parse.test.ts`: new
  `describe('Given a rebase whose todo refused')` built by a refused `run` (pick t1, pick
  `<tree>`, pick t2), and its repairs written over `git-rebase-todo` by the test.

Probe first (Shared facts protocol), before step 4: on git's state from `pick t1; pick <tree>;
pick t2`, repair the todo, stage a change, `git rebase --continue` — expect a refusal that
leaves the state (as tsgit's `continueRescheduled` does). If git commits or proceeds, stop and
escalate `{ unit: Part 6, reason, options }`.

### TDD steps

1. RED (rebase-todo-parse.test.ts) 'When abort runs, Then HEAD returns to refs/heads/topic with
   reflog "rebase (abort): returning to refs/heads/topic", the state directory is gone and
   topic is t2' and (rebase-state.test.ts) 'Given a state with no done and a live line naming
   nosuch, When readRebaseProgress reads it, Then started is false and done and remaining are
   empty' — fail: `FILE_NOT_FOUND` on `done`.
2. GREEN — `started`, the not-started branch of `readRebaseProgress`.
3. RED (rebase-state.test.ts) 'When readLiveTodo reads it, Then the raw lines come back' —
   fails: not exported. GREEN — `readLiveTodo`.
4. RED (rebase-todo-parse.test.ts), the `continueNotStarted` batch, each its own `it`:
   - 'When continue runs on the faulty todo, Then it refuses with the same faults and no file
     changes' (snapshot every state file, ORIG_HEAD and HEAD before; equal after) — fails: the
     `rescheduled` path writes `end` and finishes the rebase.
   - 'Given the faulty line deleted (todo `pick t1\npick t2\n`), When continue runs, Then it
     finishes' — HEAD reflog has `rebase (pick): t1`, `rebase (pick): t2`, `rebase (finish):
     returning to refs/heads/topic`; the runner's `post-rewrite` `rebase` stdin maps t1 and t2.
   - 'Given pick t1, pick <tree>, edit s1 repaired to `pick ${t1}\nedit ${s1}\n`, When continue
     runs, Then it stops at s1 and done is `pick ${t1}\nedit ${s1}\n`' (no subjects: DC-P3 A).
5. GREEN — `replanNotStarted`, `continueNotStarted`, the branch in `rebaseContinue`.
6. GUARD 'Given pick o1, pick <tree>, pick t1 repaired to `pick ${o1}\npick ${t1}\n`, When
   continue runs, Then o1 is fast-forwarded (HEAD reflog `rebase: fast-forward` at o1) and
   post-rewrite lists o1 → o1 first' — passes: an all-`pick` todo resumes through `replayFrom`,
   whose `replayLine` fast-forwards a pick whose first parent is HEAD (`fastForwardReplayed`).
   GUARD 'Given an unstaged change, When continue runs, Then the existing unstaged refusal wins'
   (`assertNothingUnstaged` runs first).
7. GUARD 'Given the repaired todo and a staged change, When continue runs, Then it refuses
   WORKING_TREE_DIRTY with the path in localChanges and the state kept' — matches the probe;
   passes because step 5 routes through `continueRescheduled`, whose staged check refuses.
8. RED (skip batch) 'When skip runs on the faulty todo, Then it refuses with the same faults
   and no state file changes'; 'Given a dirty tracked file, When skip runs on the faulty todo,
   Then the file is reset to HEAD before the refusal'; 'Given the repaired todo, When skip runs,
   Then it finishes as continue does' — fail: `skipRescheduled` path.
9. GREEN — `skipNotStarted` and its branch.
10. REFACTOR — functions < 20 lines; rebase cluster run.

### Gate

```
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-todo-parse.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase-todo-parse.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): continue, skip and abort a rebase whose todo refused, as git does`

## Part 7 — post-checkout at every rebase start

### Context

Commit `fix(rebase):` (ADR-1336). git's `reset_head` with `RESET_HEAD_RUN_POST_CHECKOUT_HOOK`
fires `post-checkout <old head> <new head> 1` once HEAD is detached at the start: flat,
`rebaseMerges`, interactive (at the fold position), the refusal of a faulty todo (at onto), and
`pull` rebasing (it runs `rebaseRun`). Not on `continue`/`skip`/`abort`/finish.

Files edited:
- `src/application/commands/rebase.ts`: a named helper
  `firePostCheckoutAtStart(ctx, from, to)` → `runInformationalHook(ctx, 'post-checkout', { args:
  [from, to, BRANCH_FLAG] })` (`BRANCH_FLAG` from './internal/post-checkout.js'); call it last in
  `detachHead` (after `await restageCarried(ctx, carried);`, args `fromHead, onto`) and last in
  `detachInteractive` (after `applyRefUpdates`, args `fromHead, foldedHead`).
- `test/unit/application/commands/rebase.test.ts`: new rows (MemoryHookRunner) for the flat and
  interactive starts; then fix every existing hook-sequence assertion the hook now breaks. Anchors:
  `call.name !== 'pre-rebase'`, `name !== 'pre-rebase'`, `hookNames(log)`, `runner.calls` (~2389,
  4268–4373, 6627–6682, 7186, 7241, 7586, 7631, 7655, 7829). In each, add `post-checkout` to
  the excluded start hooks (`call.name !== 'pre-rebase' && call.name !== 'post-checkout'`) —
  the start hook is pinned by the new rows, not by every test.
- `test/unit/application/commands/rebase-merges.test.ts`: same sweep (one filter at ~1047 already
  drops `post-checkout`; `hookCalls` ~1026 and the others may not).
- `test/unit/application/commands/rebase-empty-pick.test.ts`: same sweep (MemoryHookRunner users).
- `test/unit/application/commands/rebase-todo-parse.test.ts`: the refusal start row.

### TDD steps

1. RED (rebase.test.ts) 'Given a flat rebase of main onto other, When run starts, Then
   post-checkout fires once with [orig head, onto, "1"] after pre-rebase' (filter `runner.calls`
   by name `post-checkout`, `toEqual` the args list; assert its index is after `pre-rebase`'s);
   'Given a rebaseMerges run, When it starts, Then …' same; 'Given an interactive run whose first
   pick folds, When it starts, Then the args are [orig head, folded head, "1"]'. Fail: the hook
   never fires.
2. RED (rebase-todo-parse.test.ts) 'Given pick t1, pick <tree>, pick t2, When run refuses, Then
   post-checkout fired with [t2, m1, "1"] and no commit hook fired' — fails likewise.
3. GREEN — the helper and its two calls.
4. Run every rebase suite (`npx vitest run test/unit/application/commands/rebase test/unit/application/commands/pull.test.ts test/unit/application/commands/index-carry-pick-rebase.test.ts`);
   each newly red hook-sequence assertion is fixed as described. GUARD: `continue`/`skip`/`abort`
   rows record no `post-checkout` (assert once in rebase-todo-parse.test.ts after a refused run's
   `abort`).
5. REFACTOR — none expected.

### Gate

```
npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase-todo-parse.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/unit/application/commands/rebase-todo-parse.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): fire post-checkout when a rebase starts, as git does`

## Part 8 — interop: out-of-range lines replay as git replays them

### Context

Commit `test(rebase):`. Harness part (no planned `src/` delta). Rows I1–I10 of the design.

Files created / edited:
- `test/integration/rebase-hook-log.ts`: move `walkFiles` and `readDirBytes(dir, sub)` here
  (exported `readDirBytes`; `walkFiles` stays module-private), byte-identical to the copies at
  test/integration/rebase-todo-backup-interop.test.ts (~209–224) and
  test/integration/rebase-empty-pick-stop-interop.test.ts (~390–405). Add `readdirSync` to its
  `node:fs` import.
- `test/integration/rebase-todo-backup-interop.test.ts` and
  `test/integration/rebase-empty-pick-stop-interop.test.ts`: delete the local copies, import
  `readDirBytes` from './rebase-hook-log.js'; drop now-unused `node:fs` names.
- `test/integration/rebase-todo-out-of-range-interop.test.ts` — NEW. Header:
  ```
  /**
   * Cross-tool interop — interactive todo lines naming commits outside onto..HEAD. …
   *
   * @proves
   *   surface:        rebase, rebase.continue, rebase.skip, rebase.abort
   *   bucket:         cross-tool-interop
   *   unique:         a todo line naming any commit replays as git replays it, and git's todo parser refusals leave git's state
   *   interopSurface: rebaseMerge
   */
  ```
  Harness from test/integration/rebase-todo-backup-interop.test.ts (read-only): `EPOCH`,
  `DATED_ENV`, `dated`, `commitFile`, `openAtEpoch` (fake `Date` at the epoch), `freshDir`,
  `twin`, `beforeAll`/`afterAll` temp root under `realpathSync(mkdtempSync(…))`, `afterEach(() =>
  vi.useRealTimers())`, `GIT_AVAILABLE` skip, `ROW_TIMEOUT`. From './rebase-hook-log.js':
  `gitRebaseTodo(dir, upstream, lines, editor)`, `gitRebaseStep`, `installHookLog`,
  `readHookLog`, `rewriteGroups`, `readDirBytes`. Hooks installed in both twins: `pre-rebase`,
  `pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`, `post-checkout`,
  `post-rewrite`.
  Fixture `setUpRange(dir)` with git commands (both twins built the same way): `main`: `base`
  adds `a`; `topic` from `base`: `t1` adds `t1`, `t2` adds `t2`; `side` from `base`: `s1` adds
  `s`; `side2` from `s1`: `q1` adds `q`; `side`: `merge --no-ff -m 'merge side2' side2`; `main`:
  `m1` adds `m`; `other` from `main`: `o1` adds `o`; `tag -a tag-side -m tag-side side^1`;
  `tag -a tag-tree -m tag-tree side^{tree}`; end on `topic`.
  Row driver: tsgit `repo.rebase.run({ upstream: 'main', interactive })`; git
  `gitRebaseTodo(theirs, 'main', lines, editor)` with `lines` = each instruction rendered
  `<verb> <full oid> # <subject>` (resolve oids with `git rev-parse` in the git twin; the
  subject from `git log -1 --format=%s`); reword rows use an editor that prefixes `RW-` to the
  first line (a `sed -i.bak '1s/^/RW-/'` wrapper script written to the temp root) and tsgit's
  `message: 'RW-s1'`.
  Compared per row: `git log --format='%H %P %s' topic` (or HEAD on a stop), `git reflog
  --format='%H %gs' HEAD` and `topic`, the hook log (`readHookLog`) with object ids equal
  (dates fixed, so oids are equal), `rewriteGroups` where post-rewrite fires.

### TDD steps

All rows are GUARDs: Parts 3–7 landed the behaviour. Each new row is first shown to fail
against the old behaviour in a throwaway copy, without touching the repository's worktree list:
`git archive c3f67588 | tar -x -C <tmp>` into a `mktemp -d`, symlink the worktree's
node_modules into it, copy the new test file and rebase-hook-log.ts in, run the file there (it
must be red), then delete the copy.
1. Helper move (rebase-hook-log.ts + the two suites); run both suites green.
2. GUARD I1 `pick t1; pick s1; pick t2`; I2 `edit s1` stop (+ I6: `readDirBytes(…, 'rebase-merge')`
   equal, `REBASE_HEAD` equal, HEAD reflog equal); I3 `reword s1` (`RW-s1`); I4 `squash s1`;
   I5 `fixup s1` — log, reflogs, post-rewrite groups, hook log equal.
3. GUARD I7 leading `pick s1`; I8 `pick o1; pick t1; pick t2` (start fold: HEAD reflog start
   entry at `o1`, post-rewrite without `o1`, `post-checkout <t2> <o1> 1`); I9 `pick tag-side`.
4. GUARD I10 `pick base` and `pick m1` mid-list: empty-pick stop snapshot (`readDirBytes`,
   `CHERRY_PICK_HEAD`, `REBASE_HEAD`).
5. Any red row → stop and fold: a unit RED in the owning suite reproducing it, the src fix,
   committed first as its own `fix(rebase): <what>` commit (named in the hand-off report); then the
   interop rows land under this part's commit.

### Gate

```
npx vitest run test/integration/rebase-todo-out-of-range-interop.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/rebase-hook-log.ts test/integration/rebase-todo-out-of-range-interop.test.ts test/integration/rebase-todo-backup-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts && npm run check:spelling
```

### Commit

`test(rebase): pin todo lines naming out-of-range commits against git`

## Part 9 — interop: refusals, their state, resumes and the start hook

### Context

Commit `test(rebase):`. Harness part. Rows I11–I20.

Files edited:
- `test/integration/rebase-todo-out-of-range-interop.test.ts` (Part 8's file, same fixture and
  driver). For a refusal row git exits 1; capture `stderr` from `gitRebaseTodo`'s result.
  Rebuild git's error lines from tsgit's `faults` (ADR-249: the library emits no text) with a
  test-local `gitErrorLines(fault, oidOf)`:
  `unresolvable` → `error: could not parse '<rev>'` then `error: invalid line <n>: <verb> <rev>`;
  `missing-object` → `error: invalid line <n>: <verb> <rev>`; `not-a-commit` → `error: object
  <oid of rev in the git twin, git rev-parse> is a <type>, not a commit` then the invalid-line
  line; `merge-commit` → `error: '<verb>' does not accept merge commits` (pick/edit/reword) or
  `error: cannot squash merge commit into another commit` (squash/fixup), then the invalid-line
  line; `no-previous-commit` → `error: cannot '<verb>' without a previous commit` only. Compare
  with git's `error:` lines in order, stopping before the `--edit-todo` advice (drop `hint:`
  lines). Pin the exact advice boundary on the first row and reuse it.
  State compared after a refusal: `readDirBytes(…, 'rebase-merge')`, `ORIG_HEAD` bytes, the HEAD file's
  bytes, `git reflog --format='%H %gs'` of HEAD and topic, hook log.
- `test/integration/pull-rebase-interop.test.ts`: one I20 row reusing its `setUp(label)` /
  `publish` / `pullBoth` drivers, with `installHookLog(dir, ['post-checkout'])` in both clones
  (import from './rebase-hook-log.js'); the hook logs are equal and name the rebase start.

### TDD steps

All GUARDs, each first shown red against c3f67588 in a throwaway archive copy (as Part 8).
1. GUARD I11 `test.each` one row per reason: `nosuch`, `0000000`, 40×`1`, tree, blob,
   `tag-tree`, `pick merge`, `edit merge`, `reword merge`, `squash merge`, `fixup merge`,
   `drop <tree>`, `drop` 40×`1` — tsgit `REBASE_TODO_INVALID` with git's line numbers; rebuilt
   lines equal git's; state equal.
2. GUARD I12 the multi-fault rows (`pick <tree>; pick nosuch; pick t2`, `squash t1; pick <tree>`,
   `pick <tree>; squash t1`, `squash merge; pick t1`): fault lists equal git's lines in order.
3. GUARD I13 `pick o1; pick <tree>; pick t1`: HEAD = `m1` in both. I14 `drop t1; drop t2`:
   both finish, `topic` = `m1`, reflogs equal, no post-rewrite. I15 dirty `a` + `--autostash` /
   `autostash: true` with the tree row: `autostash` kept in the state, then `rebase --abort` /
   `repo.rebase.abort()` re-applies it (` M a` in `git status --porcelain` for both). I16
   valueless `commit.cleanup` + the tree row: both refuse before any write (no `ORIG_HEAD`,
   HEAD attached).
4. GUARD I17 each tool on its own state: `--continue` / `continue()` and `--skip` / `skip()`
   re-refuse with state bytes unchanged; `--abort` / `abort()` restore (HEAD reflog `rebase
   (abort): returning to refs/heads/topic`, no state directory). I18 cross-tool: git refuses →
   tsgit `abort()`; git refuses → the test deletes line 2 → tsgit `continue()` finishes equal to
   git finishing its twin (reflogs, post-rewrite); tsgit refuses → git `rebase --abort` and,
   after the same repair, `git rebase --continue`. Include the `pick o1; pick <tree>; pick t1`
   repair (`rebase: fast-forward` at `o1`, post-rewrite `o1 o1` first).
5. GUARD I19 git stops at `edit t1` from a subjectless todo (`pick <t1>` lines without ` # `,
   fed through `gitRebaseTodo`) → tsgit `continue()` finishes as `git rebase --continue` does
   in the twin.
6. GUARD I20 `post-checkout` hook log equal for a flat `rebase main` (tsgit `run({ upstream:
   'main' })`), an interactive run, and `pull` rebasing (pull-rebase-interop.test.ts).
7. Any red row → as Part 8 step 5.

### Gate

```
npx vitest run test/integration/rebase-todo-out-of-range-interop.test.ts test/integration/pull-rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/rebase-todo-out-of-range-interop.test.ts test/integration/pull-rebase-interop.test.ts && npm run check:spelling
```

### Commit

`test(rebase): pin todo refusals, their state, resumes and the start hook against git`

## Part 10 — docs: any commit on a todo line, the todo refusal, the start hook

### Context

Commit `docs(rebase):`. Docs-only part. reports/api.json was regenerated by Parts 2 and 3;
re-run `npm run docs:json` only to confirm it is clean (`git diff --exit-code -- reports/api.json`).

Files edited:
- `docs/use/commands/rebase.md`:
  - the `RebaseInstruction` block (~38): the comment after `oid: string;` ("a commit-ish in the
    onto..HEAD range") → "any revision naming a commit, in or out of onto..HEAD; a merge only on
    drop".
  - Interactive bullets (~186–245): rewrite `- **Refusals.**` (~240): tsgit-only up-front
    refusals (`INVALID_OPTION`: an empty list, a `reword` without `message`, a `reword`/`squash`
    message that cleans to empty) leave nothing; git's todo faults (unresolvable revision,
    missing object, non-commit by peeled type, merge commit on any verb but `drop`, a
    `squash`/`fixup` before any applied line) throw `REBASE_TODO_INVALID` listing every faulty
    line, AFTER `pre-rebase`, `ORIG_HEAD`, the detach at `onto` and `post-checkout`, leaving
    git's not-started state (the seven files; `autostash` kept). `continue`/`skip` re-refuse
    while the todo still has a fault; once `git-rebase-todo` is repaired (for example by
    `git rebase --edit-todo`) they replay it from HEAD; `abort` restores. An all-`drop` list
    finishes with the branch at `onto`. Add a bullet: any commit git resolves may be named,
    including one outside the range, an ancestor of `onto` (it stops empty), a tag (peeled) or a
    revision expression.
  - "Hooks the sequencer fires" table, new first row:
    ```
    | Rebase start (flat, `rebaseMerges`, interactive, a refused todo, `pull` rebasing) | `post-checkout` (`<orig head> <start> 1`) |
    ```
  - the `git-rebase-todo.backup` bullet (~125): a refused todo writes it too.
- `docs/BACKLOG.md`: line `- [ ] **32.10** Interactive rebase todo commits outside the rebased
  range are refused …` → `- [x]` with ` · ADRs 1334–1339 · design/rebase-todo-out-of-range-commit.md`
  appended (house style of the `32.102` row); in the Release order table row `| 4 | **sequencer** |`
  strike `32.10` → `~~32.10~~`.

### TDD steps

1. GUARD — `npm run check:doc-links` and `npm run check:spelling` pass on the edited docs.
2. GUARD — `npm run docs:json` leaves reports/api.json unchanged.

### Gate

```
npm run check:spelling && npm run check:doc-links && npm run check:doc-coverage
```

### Commit

`docs(rebase): document todo lines naming any commit and the todo refusal`
