<!-- cspell:ignore autocrlf smudge smudged unsmudged lstat EACCES rebases vbase backticked -->
# Plan — merge-conflict-over-ignored-directory

> Source: design doc `docs/design/merge-conflict-over-ignored-directory.md` · Rulings R-1403 to R-1416 (this run), D-2, D-5, D-6, D-7, D-10, D-11; older rulings on the touched paths as listed in the design's "Context" table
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

## Overview

```
design commit plan item          part   commit                                                         src delta
1 fix(merge) writer rule   ──┬── 1      test(merge): share the occupant helpers of the twin harness    none (test infra)
                             └── 2      fix(merge): clear an ignored-only directory a conflict writes   write-working-tree-file.ts
2 refactor(status)         ───── 3      refactor(status): share the write-the-index-if-able rule       status.ts, refresh-index.ts
3 fix(checkout) attributes ───── 4      fix(checkout): read a carried .gitattributes from the index     materialize-tree.ts
4 fix(rebase) write-back   ───── 5      fix(rebase): write back the stat data the clean-tree check ...  clean-work-tree.ts
```

Item 1 is split in two because the fix part already holds 6 files (the source, two unit
suites, three interop files). The fixture changes have no `src/` delta and land first as
test infra. Parts are sequential, share one working tree, and build on each other.

Rules that bind every part (read once, they are not repeated):

- **One RED per function, run it red before writing its code.** Write the RED rows, run
  them, see the failure reason the step names, then write the GREEN. Never write GREEN
  before RED. A row that passes before its GREEN is a GUARD; if a RED row passes, or
  fails for a reason other than the one its step names, or a GUARD fails, stop and report
  it as a blocker (it means the plan's claim about tsgit is wrong).
- Interop rows run real git 2.56.1 with scrubbed `GIT_*` (the twin harness does it:
  `runBoth` passes `MERGE_ENV`; `prepare` callbacks call git through `git()` from
  test/integration/interop-helpers.ts, which scrubs too). Never set `GIT_*` by hand.
- Row arrays are built with `flatMap` and `filter`; never `describe.skipIf(...).each`
  (`check:test-pyramid` does not read it). Outer wrapper:
  `describe.skipIf(!GIT_AVAILABLE)('<title>', { timeout: 60_000 }, () => { … describe.each(ROWS)(…) })`,
  exactly as test/integration/merge-file-directory-rename-interop.test.ts lines 927-1078 do
  (pairs collected in an array, disposed in `afterEach`).
- POSIX-only rows (symlinks; the `tr`/`cat` filters) are filtered out of the arrays off
  POSIX: `bothWays` already drops link rows; filter rows use `POSIX` from
  test/integration/merge-twin-fixtures.ts.
- Test conventions: `describe('Given …')` > `describe('When …')` > `it('Then …')`;
  `// Arrange` / `// Act` / `// Assert`; the system under test bound to `sut`; refusal
  data asserted through try/catch on `.data` (or `toMatchObject` on the harness's
  `outcome`, which is already the error data); no call-count spies (lesson 011); 100%
  coverage, every branch reached by an example row.
- No phase, ruling, backlog, doctrine or lesson reference in any source, test or comment.
- No suppression directive of any kind. No property test, no bench row (design Gates;
  R-1410, R-1416).
- Every new file name is dictionary words (megalinter spells file names); each planned
  name was checked with `printf '%s\n' <words> | ./node_modules/.bin/cspell --no-progress stdin`
  (0 issues): merge conflict over ignored directory replays rebases interop carried
  attributes clean work tree refresh.
- Probes that write repo state run in a `mktemp -d` throwaway, never in the worktree.
- A row that times out under foreign load is rerun alone before it is called red.

Public surface: this change adds **no public symbol**. Every new export is internal:
`updateIndexIfAble` (commands/internal), the test fixtures exports. No barrel, facade,
error code, `reports/api.json` or doc-coverage gate is tripped. `DIRECTORY_NOT_EMPTY`
stays in the error union (other paths still throw it).

## Decision candidates

Load-bearing choices the design does not pre-decide. The parts below are written to the
recommendation; the session confirms or rules otherwise before the part runs.

| # | Choice | Options | Recommendation |
|---|---|---|---|
| P1 | The `rebase -r, at a merge` × rdc row of the rebases occupant file is red until the clean-tree fix (part 5). Nothing lands red. | A: the rebases file lands in part 2 without that one row; part 5 adds it as its first RED. B: the whole rebases file moves to part 5 (commit 1 then carries two of R-1408's three files). | **A.** Commit 1 keeps all three files of R-1408; the row lands with the fix that turns it green, red first. No row is narrowed (D-11): it is added whole, every file compared. |
| P2 | The design's "writer-level units in the merge-worktree-write suite": no such suite exists (writeConflictingWorkingTree is reached only through test/unit/application/commands/merge.test.ts, 9,442 lines), and part 2 is at the 6-file ceiling. | A: per-arm writer units only in apply-merge-to-worktree.test.ts; writeConflictingWorkingTree's arms are pinned by the 23 red rows of the merge-family interop file. B: add three rows to merge.test.ts ("merge — rename/rename to two paths" describe, line 6990) and move the apply-merge rows to a later part (a test-only part for feature code, which the sizing rules refuse). | **A.** Every arm of both writers stays pinned red-first (unit for writeConflictWorktree, interop for writeConflictingWorkingTree). |
| P3 | Consumer `rebase -r, at a merge` in the carried-attributes file. Its `recreated` build gives `topic` the tree `{keep, z/keep, resolved}` only (rename-twin-fixtures.ts line 135), so the checked-out tree holds no `.gitattributes`: the drops, adds and deleted modes cannot set a disagreement between an index copy and a work-tree copy. | A: a local build in the carried-attributes file, `recreated` with `topic` also carrying the base's `.gitattributes`, so all 13 rows express (188 rows). B: drop the three modes for that consumer (4 rows; 179 rows). C: run drops and adds with an untracked work-tree copy and drop deleted (pin whatever git does). | **A.** It keeps the design's 188 rows and pins the same modes for every consumer. It shapes the fixture to express the rows, not to avoid a divergence: if a row then mismatches git, stop and escalate (D-11 fold). |

## Requirements map

| Req | Where |
|---|---|
| 1 (every expressible cell, 11 consumers) | Part 2 (505 − 1 rows), Part 5 (the rdc × at-a-merge row) |
| 2 (both writers) | Part 2 (merge-family file: writeConflictingWorkingTree; replays and rebases files plus unit rows: writeConflictWorktree) |
| 3 (ignored-only removed; untracked still refuses with today's data) | Part 2 (unt/both rows assert today's refusal data) |
| 4 (no new refusal, error code, signature or public type) | Parts 2, 4, 5 (private or internal edits only); Part 3 (internal move) |
| 5 (no extra syscall, no ignore matcher when no directory) | Part 2 (`clearOccupant` is one `lstatIfPresent` + `rm`, as `rmIfExists` was one `lstat` + `rm`; the "nothing at the path" GUARD) |
| 6 (clean-tree check writes back, also before refusing, not under a held lock) | Part 3 (shared helper), Part 5 |
| 7 (reset step leaves a stat-drifted unchanged file with git's bytes under 4 conversions) | Part 5 |
| 8 (two-way write reads a carried `.gitattributes` from the result index) | Part 4 |

## Part 1 — share the occupant helpers of the twin harness

### Context

Test infra only, no `src/` delta. It prepares every export parts 2, 4 and 5 import, so
those parts never touch the fixtures file.

Files this part edits:

- `test/integration/rename-twin-fixtures.ts` (401 lines). Current exports: `lines`,
  `link`, `exec`, `gitlink`, `RenameCase`, `RenameRow`, `bothWays`, `titled`, `Consumer`,
  `MERGE`, `OVER_A_VIRTUAL_BASE`, `REPLAYS` (7: cherry-pick, revert, rebase,
  `rebase -r, at a pick`, `rebase -r, at a merge`, stash apply, stash pop), `PULLS`
  (2: pull, pull --rebase), `stagesAt`, `stopState`, `pullState`, `ConsumerRuns`, `Local`,
  `put`, `untracked`, `edited`, `runBoth`. Private: `REST` (`keep` = "keep\n" and `z/keep`
  = "z keep\n" in every commit), the builds `forked`, `reverted`, `stashed`,
  `recreated`, `crossed`, `pulled` (type `Build = (row: RenameRow) => HistorySpec`),
  `PULL`, `integrated`, `isPosixOnly`.
- `test/integration/merge-file-directory-rename-interop.test.ts`: lines 780-786 hold a
  private `ignoredInside(name)` (puts `<name>/secret`, writes `.git/info/exclude` =
  "secret\n"); used at lines 846 (`ignoredInside('n~HEAD')`). Replace the private copy by
  the import from the fixtures (add `ignoredInside` to the import list at lines 30-50;
  `join` stays imported, it is used elsewhere).

Add to the fixtures file (all exports internal to the test tree):

1. `ignoredInside` moved verbatim from the rename interop file (keep its doc comment,
   reworded to be general: "An ignored file inside `name`; git removes it when a write
   needs the path, and leaves it otherwise.").
2. Occupants of a directory at a written path. A new exported interface and table builder:
   - `Occupant` = `{ readonly label: string; readonly change: (dir: string) => void; readonly untracked: boolean; readonly ignored?: string }`
     (`untracked`: the occupant holds an untracked file, so the pre-flight refuses;
     `ignored`: the repo-relative path of the ignored file a row checks after the run,
     absent when the occupant holds none).
   - `occupantsAt(name: string): ReadonlyArray<Occupant>`, in this order and with these labels
     (the order is the row order everywhere):
     | label | change (in each dir) | untracked | ignored |
     |---|---|---|---|
     | `nothing` | no-op | false | — |
     | `an ignored file` | `ignoredInside(name)` | false | name + "/secret" |
     | `a nested ignored file` | put name + "/d/secret", exclude "secret\n" | false | name + "/d/secret" |
     | `an ignored directory` | put name + "/build/x", exclude "build/\n" | false | name + "/build/x" |
     | `an empty directory` | `mkdirSync(path.join(dir, name), { recursive: true })` | false | — |
     | `an untracked file` | put name + "/u" | true | — |
     | `an untracked and an ignored file` | put name + "/u", then `ignoredInside(name)` | true | name + "/secret" |
     Use the existing `put(name, text)` helper (line 371) for files; it overwrites
     `.git/info/exclude`, which is what each occupant wants.
3. `CONSUMERS: ReadonlyArray<Consumer> = [MERGE, OVER_A_VIRTUAL_BASE, ...REPLAYS, ...PULLS]`
   (11, in this order; doc comment: "Every consumer the twin harness lists.").
4. `whoFor(consumer: Consumer): RenameRow['who']` = `consumer.checkout === 'side' ? 'they rename' : 'we rename'`
   (doc: "The side whose checked-out commit lacks the renamed path: a directory can stand there.").
5. `stateFor(consumer: Consumer): (dir: string) => ReturnType<typeof stopState>` =
   `consumer.open === undefined ? stopState : pullState` (only the pulls carry `open`).
   Check the `pullState` return type is assignable; if not, type the result as
   `(dir: string) => unknown`.
6. Two consumers that stay OUT of `CONSUMERS`, `REPLAYS` and `PULLS` (the harness lists
   stay as they are; parts 4 and 5 use them as local consumers):
   - `REBASE_INTERACTIVE: Consumer` = `{ ...REPLAYS[2], command: 'rebase -i', git: ['-c', 'sequence.editor=true', 'rebase', '-i', 'main'], run: (repo) => repo.rebase.run({ upstream: 'main', interactive: [{ action: 'pick', oid: 'side' }] }) }`
     (git runs its generated todo unchanged; the `forked` build puts one commit, `side`,
     above `base`, so the todo is `pick side`). Index `REPLAYS[2]` with a guard that
     throws when absent, or find it by `command === 'rebase'`, so `noUncheckedIndexedAccess`
     is satisfied.
   - `PULL_REBASE_MERGES: Consumer` = `{ ...PULLS[1], command: 'pull --rebase=merges', git: [...<PULLS[1].git without its last element '--rebase'>, '--rebase=merges'], run: (repo) => repo.pull({ rebase: 'merges' }).then(integrated) }`.
     (`pull` options: `rebase?: boolean | 'merges'`, `autostash?: boolean` —
     src/application/commands/pull.ts lines 90 and 98.)

Read-only references: test/integration/merge-twin-fixtures.ts (`POSIX` line 47,
`twinState` line 152, `stashTheSide` line 224, `IDENTITY_CONFIG` line 60);
test/integration/virtual-base-fixtures.ts (`buildHistory` line 137: init, config, commits,
`reset -q --hard`, the build's own `prepare` in the peer only, then `cp` to ours — so
tsgit's copy has a fresh inode/ctime/mtime on every file).

### TDD steps

1. GUARD — `npx vitest run test/integration/merge-file-directory-rename-interop.test.ts`
   stays green after `ignoredInside` moves (the row "an ignored file in n~HEAD" at line
   843 uses it; same behaviour, new home).
2. No RED: this part adds helpers only; parts 2, 4 and 5 exercise every one of them.
3. REFACTOR — none beyond the move. `npm run check:types` proves the new exports type-check.

### Gate

```bash
npx vitest run test/integration/merge-file-directory-rename-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check test/integration/rename-twin-fixtures.ts test/integration/merge-file-directory-rename-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/rename-twin-fixtures.ts test/integration/merge-file-directory-rename-interop.test.ts
```

### Commit

`test(merge): share the occupant helpers and consumer list of the twin harness`

## Part 2 — clear an ignored-only directory a conflict writes

### Context

Files this part edits or creates (6):

- `src/application/primitives/internal/write-working-tree-file.ts` — the fix.
- `test/unit/application/primitives/internal/write-working-tree-file.test.ts` — unit rows.
- `test/unit/application/primitives/apply-merge-to-worktree.test.ts` — writer-level rows
  (decision candidate P2).
- `test/integration/merge-conflict-over-ignored-directory-interop.test.ts` — new; merge,
  over a virtual base, pull (129 rows).
- `test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts` — new;
  cherry-pick, revert, stash apply, stash pop (172 rows) plus 32 skip-worktree rows = 204.
- `test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts` — new;
  rebase, `rebase -r, at a pick`, `rebase -r, at a merge`, pull --rebase (172 − 1 = 171
  rows; the rdc × at-a-merge row is added by part 5, decision candidate P1). Build the
  rows with the full `flatMap`, then one `.filter` that drops exactly the row whose
  consumer is `rebase -r, at a merge` and whose shape is rdc, with a why-comment in plain
  words ("git leaves keep and z/keep with LF here; tsgit rewrites them until its
  clean-tree check writes the refreshed index back"). Part 5 deletes that filter and comment.

**The source today** (write-working-tree-file.ts):

- `rmIfExists(ctx, fullPath)` (line 46): `lstat` in try/catch, then `ctx.fs.rm` — `rm`
  throws `DIRECTORY_NOT_EMPTY` on a non-empty directory (memory adapter
  memory-file-system.ts line 308-330; Node maps ENOTEMPTY to the same code). It keeps its
  two other callers: `writeServedBlob`'s failure cleanup (line 264) and
  `removeWorkingTreeFile` (line 350). Do not change it.
- `writeRegularFile(ctx, fullPath, content, mode?): Promise<FileStat>` (line 78): calls
  `rmIfExists` then `ctx.fs.write`. Its callers: `writeWorkingTreeFile` (line 88) and
  the regular arm of `writeWorkingTreeEntry`.
- `writeWorkingTreeEntry(ctx, path, content, mode, scanner?)` (line 121): symlink arm
  (line 131-136) calls `rmIfExists` then `ctx.fs.symlink`; gitlink arm calls
  `makeGitlinkDirectory` (leave as is, R-1208); regular arm returns `writeRegularFile`.
  Its only src caller is src/application/primitives/internal/write-converted-entry.ts
  (lines 109, 118, 122, 141: merged bytes, in-core conversion, symlink).
- `clearOccupant(ctx, fullPath)` (line 271, private, with the comment "git's
  checkout_entry: the dirty and untracked checks have already passed, so a directory in
  the way of a file is a subtree to remove, not content to protect."): `lstatIfPresent`;
  absent → return; directory → `ctx.fs.rmRecursive`; else `ctx.fs.rm`. Used by
  `writeStreamedBlob` (line 291).

**The fix (R-1403):** move `clearOccupant` (with its comment) above `writeRegularFile`;
`writeRegularFile` and the symlink arm call `clearOccupant(ctx, fullPath)` instead of
`rmIfExists`. Update the prose that names the old rule: the file header (line 4-5 "always
unlinks an occupant before a regular write"), `writeRegularFile`'s doc ("it `rmIfExists`
unconditionally before the write"), `writeWorkingTreeEntry`'s doc ("rm-if-exists
first"): say the occupant is cleared, a directory removed with its subtree. No other
change. No signature changes. `rmRecursive` runs only where today's code throws.

**Why it is safe** (no new data loss): every caller judges first — merge/pull conflict stop
via `findOverwriteRefusal` → `classifyAddedPath`/`holdsSurvivor`
(src/application/primitives/internal/occupant-clash.ts), the replays via
`findWouldOverwrite` in `applyMergeToWorktree`, checkout via `clearOccupants` first, stash
untracked restore skips occupied paths, `checkOutSkippedChanges` is refused by the stash
pre-flight first (the 32 skip-worktree rows pin that).

**Unit suite to extend** — write-working-tree-file.test.ts (memory adapter via
`buildSeededContext()` from test/unit/application/primitives/fixtures.js; helpers
`encode`/`decode` at lines 21-22; the file imports `writeRegularFile` and
`writeWorkingTreeEntry` already). Put the new rows in `describe('writeRegularFile')`
(line 77) and `describe('writeWorkingTreeEntry')` (line 205). A directory occupant:
`await ctx.fs.write(workDir + '/q/child', encode('kept?'))` makes `q` a non-empty
directory; an empty one: `await ctx.fs.mkdir(workDir + '/q')`.

**Writer-level unit suite** — apply-merge-to-worktree.test.ts, `describe('applyMergeToWorktree')`
(line 88). Helpers in the file: `writeBlob(ctx, text)`, `treeWith(ctx, entries)`,
`indexEntry(path, id, mode?)`, `index(entries)`, `readWork(ctx, path)`,
`treeEntry(FILE_MODE.X, name as FilePath, id)`, `buildSeededContext()`. Pattern to follow:
the row "Given each side renames the same file to a different path" (line 140). Config is
written raw: `await ctx.fs.writeUtf8(gitDir + '/config', '[core]\n\tautocrlf = true\n')`
(the `AUTOCRLF` constant at line 3010 holds that text inside its describe; define your
own or reuse by lifting). Ignored file: write `gitDir + '/info/exclude'` = "secret\n" and
`workDir + '/q/secret'`.

**Interop harness** (test/integration/rename-twin-fixtures.ts after part 1):
`runBoth(pair, consumer, row, prepare)` builds `consumer.build(row)` in the peer, checks
out `consumer.checkout`, copies to ours, runs `prepare` in both dirs, runs git
(`consumer.git` + `-X` options, env `MERGE_ENV`) in the peer and `consumer.run` in ours
under a fake clock; returns `{ exitCode, stderr, outcome, written }`; `outcome` is the
result `kind` or the refusal's `TsgitError['data']`. `bothWays([shape])` returns the two
`RenameRow`s (drops link rows off POSIX); keep the one whose `who === whoFor(consumer)`.
`occupantsAt`, `CONSUMERS`, `whoFor`, `stateFor`, `lines`, `link`, `put`, `ignoredInside`
come from part 1. `makePeerPair(slug)` and `GIT_AVAILABLE` from
test/integration/interop-helpers.ts. `existsSync`/`path.join` from node.

**Shapes** (a `RenameCase` each: `base`, `renaming` = the side whose checked-out commit
lacks the written path, `other`; `exitCode: 1`, `stages: {}` — stages are compared through
the state, not `stagesAt`). With `F = lines()` (8 lines "line 1".."line 8"),
`F1 = lines({ 1: 'edited 1' })`, `F8 = lines({ 8: 'edited 8' })`. Pinned for `merge`
against git 2.56.1 in a throwaway while planning: every shape below stops rc 1 and removes
the ignored file, with these exact contents.

| key | title | base | renaming | other | occupants (labels of `occupantsAt`) | at |
|---|---|---|---|---|---|---|
| rr | a rename/rename to two paths | q/f: F | w: F1 | q: F8 | all 7 | q |
| sc | a clean line merge beside a conflict | q/f: F, c: "c\n" | q/f: F1, c: "ours\n" | q: F8, c: "theirs\n" | all but `an empty directory` (6) | q |
| rdl | a symlink rename/delete | q/f: link('target') | (none) | q: link('target') | all 7 (POSIX only) | q |
| rrx | a rename/rename beside a clean change | as rr | as rr | as rr plus keep: "keep edited\n", zz: "zz\n" | nothing, an ignored file, an untracked file | q |
| rd | a rename/delete | q/f: F | (none) | q: F8 | nothing, an ignored file, an untracked file | q |
| rdi | a rename/delete under ident | rd plus `.gitattributes`: "* ident\n" on all three | | | an ignored file | q |
| rdc | a rename/delete under eol=crlf | rd plus `.gitattributes`: "* text eol=crlf\n" on all three | | | an ignored file | q |
| rda | a rename/delete under core.autocrlf | rd, `config: [['core.autocrlf', 'true']]` | | | nothing, an ignored file, an untracked file | q |
| fd | a modify/delete | q: F | (none) | q: F8 | nothing, an ignored file, an untracked file | q |
| mv | a rename/delete of another path | a: F | (none) | q: F8 | nothing, an ignored file, an untracked file | q |
| ad | a rename against a delete and an add | q/f: F | w: F1 | q: "x\n" | nothing, an ignored file, an untracked file | q |
| lv | a file moved aside beside a new directory | a: F | a: F1, n/x: "x\n" | n: F8 | nothing, `ignoredInside('n~side')`, `ignoredInside('n~HEAD')` | n~side / n~HEAD |

43 cells per consumer (7+6+7+3+3+1+1+3+3+3+3+3). Off POSIX the 7 rdl rows drop (36).
For lv build its two occupants inline as `Occupant`s (labels `an ignored file in n~side`,
`an ignored file in n~HEAD`; `ignored` = "n~side/secret" / "n~HEAD/secret";
`untracked: false`) beside `occupantsAt('q')[0]` (nothing).

**Expected verdict per row** (pure function of consumer, shape key and occupant; put it in
one helper per file, e.g. `verdictOf`):

- Refusal when `occupant.untracked`, with git's rc and tsgit's data:
  - merge, over a virtual base, pull: `[2, { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['q'] }]`
  - cherry-pick, revert: `[128, same data]`
  - stash apply, stash pop: `[128, { code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['q'], localChanges: [], untracked: ['q'] }]`
  - the four rebases: `[1, { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['q'] }]`
  - **Exceptions, over a virtual base only:** sc → `[1, 'conflict']`; rdl → `[0, 'merge']`;
    ad → `[1, 'conflict']` (the inner merge leaves no write at `q`).
- Otherwise `[1, 'conflict']`, except rdl over a virtual base → `[0, 'merge']`.
- Assert with `expect([result.exitCode, result.outcome]).toMatchObject(expected)`.

**Ignored-file fate** (assert `existsSync(path.join(result.peer, occupant.ignored))` equals
`kept`, so no row passes by both tools keeping it; only when `occupant.ignored` is set):

- removed (`kept = false`) by default;
- kept over a virtual base for sc, rdl and ad;
- lv: `n~side/secret` removed only by `merge`; `n~HEAD/secret` removed only by `rebase`,
  `rebase -r, at a pick` and `pull --rebase`; kept everywhere else.

Then `expect(stateFor(consumer)(result.ours)).toEqual(stateFor(consumer)(result.peer))`
(HEAD, stages, every file on disk including ignored ones, message, `AUTO_MERGE`, stash list,
state files). Display is never compared (R-249).

**The 32 skip-worktree rows** (replays file only; stash apply and stash pop =
`CONSUMERS` entries with `command` 'stash apply' / 'stash pop'). Seed: one `RenameRow`
built directly (no `bothWays`): `{ title, base: { p: P0 }, ours: { p: P0 }, theirs: { p: P1 }, who: 'we rename', exitCode: 1, stages: {} }`
plus the arm's `config`/`.gitattributes`. The `stashed` build stores `side`'s tree as a stash
over `base` and checks `main` out. Arms:

| arm | P0 → P1 | extra | POSIX only |
|---|---|---|---|
| a symlink | link('a') → link('b') | — | yes |
| core.autocrlf | "p\n" → "p changed\n" | `config: [['core.autocrlf', 'true']]` | no |
| a smudge filter | "p\n" → "p changed\n" | `.gitattributes` "p filter=x\n" in base, ours and theirs; `config: [['filter.x.smudge', 'cat'], ['filter.x.clean', 'cat']]` | yes |
| no conversion | "p\n" → "p changed\n" | — | no |

`prepare` (both dirs): `git(dir, 'update-index', '--skip-worktree', 'p')`, remove `p`
(`rmSync`), then the occupant at `p` — `occupantsAt('p')` entries `an ignored file`,
`an untracked file`, `an untracked and an ignored file`, `an empty directory` (4).
Expected: `[128, { code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'], localChanges: ['p'], untracked: [] }]`
and equal `stopState`. No no-occupant row (it is the recorded `p.stash.<random>` divergence
in docs/known-divergences.md).

**Red at the start of this part (tsgit at the parent commit):** 67 interop rows throw
`{ code: 'DIRECTORY_NOT_EMPTY', path: '<abs ours>/q' }`. It is a `TsgitError`, so the
harness's `outcome` is that data and the row fails on the verdict (git's rc is 1):

| consumer | red rows |
|---|---|
| merge, pull, cherry-pick, revert, stash apply, stash pop | rr × {ign, nested, ign-dir}, sc × {ign, nested, ign-dir}, rdl × {ign, nested, ign-dir}, rrx × ign, rda × ign — 11 each, 66 |
| over a virtual base | rda × ign — 1 |
| the four rebases | none (their checkout of the upstream clears the occupant first) |

Per file: merge family 23 of 129; replays 44 of 204; rebases 0 of 171. Of the 67, the 18
rdl rows stay red after GREEN 1 (symlink arm) and turn green at GREEN 2.

**File headers** (each new interop file; `check:test-pyramid` reads `@proves` from the
first block comment: `surface` matches `^[a-z][a-zA-Z0-9.-]{1,40}$` per entry,
`bucket` from the enum, `unique` 12-200 chars and distinct across files; a shared
surface+bucket pair is reported but does not fail, as the 28 existing `merge` files show):

```
/**
 * Cross-tool interop — a conflict stop that writes a file where a directory holds only
 * ignored files, for merge, a merge over a virtual base and pull. git removes the ignored
 * files and stops on the conflict; an untracked file still refuses before any write.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge or pull conflict stop clears an ignored-only directory at a path it writes, as git does
 *   interopSurface: merge
 */
```

Replays: `surface: cherryPick, revert, stash`, unique "a cherry-pick, revert or stash conflict
stop clears an ignored-only directory at a path it writes, and a skip-worktree path under a
directory refuses, as git does", `interopSurface: merge`. Rebases: `surface: rebase, pull`,
unique "every rebase flavour stops on a conflict over an ignored-only directory as git does,
the occupant met first by its checkout of the upstream", `interopSurface: rebase`.

Row titles: `describe.each(ROWS)('Given %s, with %s, where %s', …)` with
`[consumer.command, shape.title + ' / ' + occupant.label, who, …]`, then
`describe('When both tools run the command')` > `it("Then the verdict, the ignored file and the state match git's")`.
In each `it`: `const sut = run;` then `const result = await sut(consumer, row, occupant.change);`
where `run` is the `makePeerPair` + `runBoth` helper the neighbour file defines (lines 935-941).

### TDD steps

One RED per function; run each batch red before writing its code.

1. RED (batch, `writeRegularFile`): write and run these, all failing with a rejected
   promise `TsgitError { code: 'DIRECTORY_NOT_EMPTY' }` thrown by `rm` inside `rmIfExists`:
   - unit, `describe('writeRegularFile')`: "Given a directory holding a file at the target
     path" > "When a regular file is written" > "Then the directory and its child are gone
     and the bytes land" — assert `await ctx.fs.exists(workDir + '/q/child')` is false
     (names the child: kills a mutant of the `isDirectory` branch) and `decode(read(q))`.
   - unit, `describe('writeWorkingTreeEntry')`: same Given with `FILE_MODE.REGULAR`.
   - apply-merge, "Given each side renames q/f apart and an ignored file fills q" (rr in
     memory: base tree `q/f`: F, ours `w`: F1, theirs `q`: F8; work tree `w` = F1 and
     `q/secret`; `info/exclude` "secret\n"; `currentIndex` = [indexEntry('w', F1 blob)]) >
     "When the merge is applied" > "Then it stops on the conflict, q holds the merged
     bytes and the ignored file is gone": `result.kind === 'conflict'`,
     `exists(q/secret)` false, `readWork(ctx, 'q')` contains `edited 1` and `edited 8`.
   - apply-merge, in-core arm: core.autocrlf true, rd (base `q/f`: F, ours tree without
     it, theirs `q`: F8, `q/secret` ignored; put a `keep` blob in every tree, the index and
     the work tree, so no tree is empty) → conflict, `q/secret` gone, `q` reads F8
     with CRLF line ends.
   - the three interop files written whole and run: the 49 non-rdl red rows of the table
     fail on the verdict (`outcome` is the `DIRECTORY_NOT_EMPTY` data, git's rc 1);
     every other row passes now — those are GUARDs (the rebases file: all 171; the 32
     skip-worktree rows: tsgit already refuses as git, design table "checkOutSkippedChanges,
     pinned").
2. GREEN 1: move `clearOccupant` above `writeRegularFile`; `writeRegularFile` calls it.
   Rerun: the batch above passes; the rdl rows (18) and the symlink rows below stay red.
3. RED (`writeWorkingTreeEntry` symlink arm): run red, failing with `DIRECTORY_NOT_EMPTY`:
   - unit: "Given a symlink mode and a directory holding a file at the path" > "Then the
     directory and its child are gone and the link points at the target" (`exists(q/child)`
     false, `readlink(q)`).
   - apply-merge, symlink arm: rdl in memory (base `q/f` symlink 'target', ours without it,
     theirs `q` symlink 'target', `q/secret` ignored) → conflict, `readlink(q)` 'target',
     `q/secret` gone.
   - the 18 rdl interop rows (already written; still red after GREEN 1).
4. GREEN 2: the symlink arm calls `clearOccupant`. Everything above passes.
5. GUARD rows (write with step 1, they pass before and after):
   - unit "Given an empty directory at the path" > regular entry replaces it — passes
     today because memory `rm` deletes an empty directory (memory-file-system.ts line 320-328).
   - "nothing at the path": already proven by the existing rows "Given no entry exists at
     the target path" (line 96) and "Given a regular-file mode" (line 206); add nothing.
6. REFACTOR: update the three doc comments; keep functions under 20 lines; run the full
   eponymous unit suite and `test/unit/application/primitives/internal/` occupant rows
   (lines ~617 and ~835 of the unit file stay unchanged).

Row counts: interop 129 + 204 + 171 = 504 (POSIX); off POSIX 108 + 160 + 144 = 412.
Unit: 4 RED + 1 GUARD; apply-merge: 3 RED.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/write-working-tree-file.test.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/merge-conflict-over-ignored-directory-interop.test.ts test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/write-working-tree-file.ts test/unit/application/primitives/internal/write-working-tree-file.test.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/merge-conflict-over-ignored-directory-interop.test.ts test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/write-working-tree-file.ts test/unit/application/primitives/internal/write-working-tree-file.test.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/merge-conflict-over-ignored-directory-interop.test.ts test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts
npm run check:test-pyramid
npx vitest run test/integration/merge-file-directory-rename-interop.test.ts test/unit/application/primitives/
```

### Commit

`fix(merge): clear an ignored-only directory a conflict writes, as git does`

## Part 3 — share the write-the-index-if-able rule

### Context

Behaviour-preserving move (R-1411). Files (3):

- `src/application/commands/status.ts` — today holds the private
  `updateIndexIfAble(lock: IndexLock, index: GitIndex, scan: TrackedScan): Promise<void>`
  (lines 479-490, doc "Write the refreshed stat data back, only when something is worth
  persisting: a drifted entry, or an entry racy against the index file's own mtime."):
  racy = `index.indexMtime !== undefined && hasRacyTimestamp(index.entries, index.indexMtime)`;
  nothing refreshed and not racy → `return lock.release()`; else
  `await lock.commitRefresh(index, scan.refreshed, verifiedBy(scan))`. Its one call
  site (line 270, inside the `try` of the locked scan, `finally` releases with
  `await lock?.release()`): `if (lock) await updateIndexIfAble(lock, index, trackedScan);`.
  Imports to revisit: `hasRacyTimestamp` (line 44, used only there → remove), `IndexLock`
  (line 43, still used at line 244), `verifiedBy` (line 50, still used at the call site).
- `src/application/commands/internal/refresh-index.ts` (46 lines; exports `QUIET_SCAN`,
  `RefreshedIndex`, `refreshedIndex`, `refreshAndWriteIndex`; already imports
  `acquireIndexLock`, `withRefreshedStat` from ../../primitives/internal/index-lock.js and
  the `IsVerified` type).
- `test/unit/application/commands/internal/refresh-index.test.ts` (helpers already there:
  `committedRepo()` at T0 with fake `Date`, `write`, `entryF`, `touchF` (rewrites `f` at
  T0 + 10 s), `afterEach` restoring real timers).

New internal export in refresh-index.ts (not barrel-exported, not public):

```ts
/** git's `repo_update_index_if_able`: write the refreshed stat data back when an entry
 *  drifted or the index holds a racy entry; with no lock, write nothing. */
export const updateIndexIfAble = async (
  lock: IndexLock | undefined,
  index: GitIndex,
  refreshed: ReadonlyArray<IndexEntry>,
  verified: IsVerified,
): Promise<void> => { … }
```

Body: `lock === undefined` → return; then today's racy test and release-or-commitRefresh,
unchanged. Imports: `type IndexLock` from ../../primitives/internal/index-lock.js,
`hasRacyTimestamp` from ../../primitives/internal/is-entry-stat-clean.js. status.ts calls
`await updateIndexIfAble(lock, index, trackedScan.refreshed, verifiedBy(trackedScan));`
(the `if (lock)` guard moves into the helper; `finally` keeps `lock?.release()`, which is
idempotent per the `IndexLock` doc in index-lock.ts line 69).

Lock API (index-lock.ts): `acquireIndexLock(ctx)` and `acquireOptionalIndexLock(ctx)`
(`undefined` when `index.lock` exists, after logging `status: index refresh skipped` through
`ctx.logger?.warn`); `lock.commitRefresh(read, refreshed, verified)`; `lock.release()`.

### TDD steps

1. RED (one function, `updateIndexIfAble`): add rows to refresh-index.test.ts importing
   `updateIndexIfAble`; the suite fails to load (its existing rows with it, for that one
   run): "refresh-index.js does not export
   updateIndexIfAble" (vitest reports the missing export / TypeError on call). Write and
   run them before moving the code:
   - "Given f rewritten with the same bytes later" > "When the index is written if able
     with the lock and the refreshed entries" (`const index = await readIndex(ctx)`;
     `const { refreshed, verified } = await refreshedIndex(ctx, index)`; lock from
     `acquireIndexLock`) > "Then f carries its new mtime and the lock is gone"
     (`entryF(ctx).mtimeSeconds` grows; `exists(gitDir + '/index.lock')` false).
   - "Given an entry racy against the index mtime and nothing refreshed" (write and add `f`
     at T0 in a fresh repo, `refreshed = []`, set the clock to T0 + 3 s) > "Then the index
     file is rewritten" — assert `(await ctx.fs.lstat(gitDir + '/index')).mtimeMs` equals
     the new clock time (state, not a spy).
   - "Given nothing drifted and no racy entry" (`committedRepo()`, clock moved to T0 + 9 s,
     `refreshed = []`) > "Then the index file keeps its mtime and the lock is gone".
   - "Given no lock and a refreshed entry" (`lock = undefined`) > "Then the index is
     unchanged" (index file mtime and `entryF` stat unchanged).
2. GREEN: move the function into refresh-index.ts with the new signature; status.ts calls
   it; delete the private copy and the dead import.
3. GUARD: `npx vitest run test/unit/application/commands/status-refresh.test.ts` and the
   other status suites pass unchanged (behaviour preserved; that suite proves the
   write-back, racy and nothing-to-persist arms today).

### Gate

```bash
npx vitest run test/unit/application/commands/internal/refresh-index.test.ts test/unit/application/commands/status-refresh.test.ts test/unit/application/commands/status.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/status.ts src/application/commands/internal/refresh-index.ts test/unit/application/commands/internal/refresh-index.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/status.ts src/application/commands/internal/refresh-index.ts test/unit/application/commands/internal/refresh-index.test.ts
```

### Commit

`refactor(status): share git's write-the-index-if-able rule through the refresh helper`

## Part 4 — read a carried .gitattributes from the index

### Context

Files (3):

- `src/application/primitives/materialize-tree.ts` — the fix (R-1413, R-1414).
- `test/unit/application/primitives/materialize-tree.test.ts` — unit rows.
- `test/integration/carried-attributes-interop.test.ts` — new, 188 rows (R-1415).

**The source today:**

- `checkoutDirection(opts: MaterializeTreeOpts, plan: MaterializePlan): AttributeDirection`
  (line 431, private; doc "Git reads `.gitattributes` for a checkout from the index it is
  producing: a path restore keeps the work tree first over the current index overlaid with
  the restored paths, every other checkout reads the result index first."). Whole-tree
  branch (`paths === undefined`, lines 435-441):
  `{ kind: 'index-first', index: attributeBlobLookup([...plan.target, ...plan.excluded]) }`.
  The path-restore branch (lines 442-446, with a Stryker equivalence comment that stays)
  is not touched.
- `materializeTreeJudging(ctx, requested, staleRule, hidden = 'leave')` (line 1134):
  destructures `const { opts, allTarget, carried, removals, leftDirty, verifiedClean } = carry;`
  from `carryHeadAgreement` (line 970), and calls `checkoutDirection(opts, plan)` at line 1156.
  `carried: ReadonlyArray<IndexEntry>` = the stage-0 entries HEAD and the target agree on
  plus the surfaced ones; `assembleIndexEntries` (line 1117) puts exactly them back into
  the result index; with no `headTree` it is `[]` (line 905).
- `attributeBlobLookup(entries: ReadonlyArray<AttributeBlobEntry>)` in
  src/application/primitives/internal/read-gitattributes.ts line 346 builds a `Map` over
  attribute paths only; `IndexEntry` fits `AttributeBlobEntry` (path + id). `carried` is
  disjoint from `plan.target` (carryHeadAgreement removes kept paths from `allTarget`).

**The fix:** `checkoutDirection(opts, plan, carried: ReadonlyArray<IndexEntry>)`; the
whole-tree branch looks up `[...plan.target, ...plan.excluded, ...carried]`; the call passes
`carried`. The doc comment stays true; no other change. Private, no exported signature,
type, refusal or error code changes. No bench row (R-1416).

Consumers whose bytes change (every caller passing `headTree`): `materializeSwitch`
(commands/checkout.ts, unforced checkout/switch), `attemptNonConflictTree`
(commands/internal/merge-worktree-write.ts: clean merge, fast-forward, virtual base,
pull merge, octopus), the clean arm of `applyMergeToWorktree` (cherry-pick, revert,
stash apply/pop, every rebase pick), `attemptCheckoutWorktreeToCommit` (the rebase's
checkout of the upstream). Not affected: forced checkout, `reset`, `merge --abort`,
`worktree add`, the conflict writers (`resultAttributeLookup` already reads every outcome).

**Unit suite** — materialize-tree.test.ts, `describe('materializeTree carrying staged changes (headTree)')`
(line 2100; helpers inside it: `flatTree(ctx, { name: id })`, `writeWork`, `readWork`,
`indexOf(entries)`; file-level helpers `writeBlob` line 28, `makeIndexEntry(path, id, stage = 0)`
line 38, `buildSeededContext`, `EMPTY_INDEX`). The neighbouring describe "Given the index
records .gitattributes eol=crlf and the work tree records eol=lf" (line 1760) is the
pattern; its "When restoring paths [f.txt]" row (line 1793, expects LF) is the existing
GUARD of the unchanged path-restore branch.

**Interop file** — uses `runBoth`, `bothWays` not needed (rows are built directly as
`RenameRow`s with `who: whoFor(consumer)`, `exitCode: 1`, `stages: {}`), `CONSUMERS`,
`REBASE_INTERACTIVE`, `PULL_REBASE_MERGES`, `stateFor`, `MERGE` (its `build` is `forked`),
`REPLAYS`, `lines`, `put` from test/integration/rename-twin-fixtures.ts; `POSIX` from
test/integration/merge-twin-fixtures.ts; `git`, `makePeerPair`, `GIT_AVAILABLE` from
test/integration/interop-helpers.ts. A third local consumer, defined in the file:
`CHECKOUT: Consumer = { command: 'checkout', build: MERGE.build, checkout: 'main', git: ['checkout', 'side'], run: (repo) => repo.checkout({ rev: 'side' }).then(() => ({ kind: 'checked out' })) }`
(`CheckoutResult` has no `kind`; the row compares the written state only).
14 consumers: the 11 of `CONSUMERS` + `CHECKOUT`, `REBASE_INTERACTIVE`, `PULL_REBASE_MERGES`.

Conversions (`rule`, `s` bytes the index copy gives; `S0 = 's $Id$\n'` is the blob of `s`):

| conv | rule | expected s when the rule governs | POSIX only |
|---|---|---|---|
| filter | "* filter=x\n" with `config: [['filter.x.smudge', 'tr a-z A-Z'], ['filter.x.clean', 'tr A-Z a-z']]` | "S $ID$\n" | yes |
| eol | "* text eol=crlf\n" | "s $Id$\r\n" | no |
| ident | "* ident\n" | "s $Id: " + blob id of S0 + " $\n" (read the id with `git(peer, 'rev-parse', ':s')` after the run, or `git hash-object --stdin`) | no |

When the index copy holds "# none\n" (adds mode) the expected `s` is S0 raw.

History per row (the incoming commit = `side`, the branch the command brings in or replays;
`main` is checked out for merge, over a virtual base, cherry-pick, revert, stash apply/pop,
pull, checkout; `side` for rebase, `rebase -r, at a pick`, pull --rebase, rebase -i,
pull --rebase=merges, whose upstream is `main`):

| mode | base | ours (`main`) | theirs (`side`) | prepare, after `git update-index -q --refresh` |
|---|---|---|---|---|
| drops | .gitattributes: rule | same | .gitattributes: rule, s: S0 | write work-tree .gitattributes = "# none\n" |
| adds | .gitattributes: "# none\n" | same | .gitattributes: "# none\n", s: S0 | write work-tree .gitattributes = rule |
| deleted | .gitattributes: rule | same | .gitattributes: rule, s: S0 | remove work-tree .gitattributes |
| self-smudged (filter only) | main-checkout consumers: as drops with the filter rule; side-checkout consumers: base {}, ours {.gitattributes: "* filter=x\n"}, theirs {s: S0} | | | main-checkout: nothing to write — the build's `reset --hard` under the filter config already smudged the work-tree copy to "* FILTER=X\n", stat-clean; assert the disagreement. side-checkout: nothing (the rebase's own checkout of `main` smudges it — the R-1413 cell) |
| incoming (control) | .gitattributes: "# none\n" | same | .gitattributes: rule, s: S0 | nothing |

Every prepare that sets a mode then asserts, in each dir, that the work-tree copy differs
from the index copy (`git(dir, 'show', ':.gitattributes')` against `readFileSync`, or
absence for deleted), so a row cannot pass with no disagreement. Not asserted for
self-smudged side-checkout and incoming rows (the disagreement arises during the command).

Consumer `rebase -r, at a merge` (decision candidate P3, recommendation A): its build is
local, `recreated` with `topic` also carrying the base's `.gitattributes` — wrap
`REPLAYS[4].build(row)` and map the `topic` commit's `files` to
`{ ...files, '.gitattributes': row.base['.gitattributes'] }` when the base holds one. Its
upstream is `onto` (= base + `onto`), checkout `main` (= topic). Same five modes; its rows
are GUARDs (matched on `s` in the design's matrix B). Its histories are the
main-checkout ones of the table (its `topic` now carries the base's copy, so every mode,
self-smudged included, sets its disagreement before the command); its verdicts are the
side-checkout ones below (drops, adds, deleted refuse with rc 1; self-smudged and incoming
`[0, 'rebased']`). If a row of it mismatches git, stop and escalate.

Conflict controls (6): drops × 3 conversions × {merge, cherry-pick}, with `c` added to the
history (base "c\n", ours "ours\n", theirs "theirs\n") → `[1, 'conflict']`, `s` converted.

Expected verdicts:

- main-checkout consumers, every mode: `[0, kind]` with kind `merge` (merge, over a virtual
  base, pull), `picked` (cherry-pick), `reverted` (revert), `applied` (stash apply and pop),
  `checked out` (checkout).
- side-checkout consumers and `rebase -r, at a merge`: self-smudged and incoming →
  `[0, 'rebased']`; drops, adds, deleted → git rc 1 for the rebases, 128 for pull --rebase and
  pull --rebase=merges, and tsgit `outcome` matching `{ code: 'WORKING_TREE_DIRTY', untracked: [] }`
  with `localChanges` containing '.gitattributes' (`expect(outcome.localChanges).toContain('.gitattributes')`;
  git names no path and `s` may join when racy, so only containment).
- Then `stateFor(consumer)` equal in both dirs (every file, `.gitattributes` included, the
  stages, the state files), and, for every row that writes `s`, a byte check:
  `readFileSync(path.join(result.ours, 's'), 'latin1')` equals the expected `s` of the
  table (the index copy's rule, or S0 for adds), so a row cannot pass by both tools reading
  the work-tree copy.

Header:

```
/**
 * Cross-tool interop — a two-way write converts each file with the .gitattributes the
 * result index holds, also when HEAD and the target agree on it and the work-tree copy
 * was edited, deleted or rewritten by its own smudge filter.
 *
 * @proves
 *   surface:        checkout, merge, pull, cherryPick, revert, stash, rebase
 *   bucket:         cross-tool-interop
 *   unique:         a two-way write reads a .gitattributes HEAD and the target agree on from the result index, as git does
 *   interopSurface: checkout
 */
```

Row count: 14 × 13 = 182 + 6 = 188 (filter rows POSIX only: 14 × 5 + 2 = 72; off POSIX 116).

**Red at the start of this part:** 85 rows, all on the `s` byte check (and the `files` of
the state): drops, adds, deleted (× 3 conversions) and self-smudged for merge, over a
virtual base, cherry-pick, revert, stash apply, stash pop, pull, checkout (10 × 8 = 80);
self-smudged for rebase, `rebase -r, at a pick`, pull --rebase, rebase -i,
pull --rebase=merges (5). Failure reason: tsgit wrote `s` with the work-tree copy's rules
(drops: raw; adds: converted; deleted and self-smudged: raw) where git used the index copy.
GUARDs: incoming controls, rebase refusals, conflict controls, every `rebase -r, at a merge` row.

### TDD steps

One RED per function (`checkoutDirection`); run red before the GREEN.

1. RED (unit, in the headTree describe): run red, each failing on the bytes of `f.txt`:
   - "Given HEAD, the target and the index hold .gitattributes '*.txt eol=crlf', the work
     tree holds '*.txt eol=lf', and the target adds f.txt" > "When the branch switch
     materialises" > "Then f.txt is CRLF" (`a\r\nb\r\n`; today `a\nb\n`: the lookup misses
     the carried entry and falls back to the work-tree copy).
   - same with the work-tree .gitattributes removed → `a\r\nb\r\n` (today LF).
   - HEAD, target and index hold '# none', the work tree holds '*.txt eol=crlf' → `a\nb\n`
     (today CRLF).
   Setup: `rules = writeBlob(ctx, '*.txt eol=crlf\n')`, `fileBlob = writeBlob(ctx, 'a\nb\n')`,
   `headTree = flatTree(ctx, { '.gitattributes': rules })`,
   `targetTree = flatTree(ctx, { '.gitattributes': rules, 'f.txt': fileBlob })`,
   `currentIndex = indexOf([makeIndexEntry('.gitattributes', rules)])`, work file via
   `writeWork`; act `materializeTree(ctx, { targetTree, currentIndex, headTree })`.
2. RED (interop): write the whole file, run it; the 85 rows above fail on `s`; every
   other row passes (GUARD).
3. GREEN: add the `carried` parameter and pass it. Rerun unit + interop: green.
4. GUARD: the existing "When restoring paths [f.txt]" row (line 1793) and the whole
   materialize-tree*.test.ts family, apply-merge-to-worktree.test.ts,
   test/integration/eol-conversion-interop.test.ts and
   test/integration/filter-clean-smudge-interop.test.ts pass unchanged (the design's spike
   ran them: 538 of 538).

### Gate

```bash
npx vitest run test/unit/application/primitives/materialize-tree.test.ts test/integration/carried-attributes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/materialize-tree.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/carried-attributes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/materialize-tree.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/carried-attributes-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/primitives/ test/integration/eol-conversion-interop.test.ts test/integration/filter-clean-smudge-interop.test.ts
```

### Commit

`fix(checkout): read a carried .gitattributes from the result index, as git does`

## Part 5 — write back the stat data the clean-tree check refreshed

### Context

Files (4):

- `src/application/commands/internal/clean-work-tree.ts` — the fix (R-1409).
- `test/unit/application/commands/internal/clean-work-tree.test.ts` — unit rows.
- `test/integration/clean-work-tree-refresh-interop.test.ts` — new, 33 rows (R-1412).
- `test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts` — add the
  rdc × `rebase -r, at a merge` × an ignored file row (decision candidate P1): remove the
  filter part 2 put there, nothing else.

**The source today** (clean-work-tree.ts):

- `unstagedDirty(ctx, stage0, indexMtime): Promise<ReadonlyArray<FilePath>>` (line 155,
  private): builds `scope` (`scopeOf(buildCheckinAttributeProvider(ctx), indexMtime, createLeadingPathScanner(ctx))`
  plus `executableBit`, `statCheck`), loops `stage0`, skips `flags.skipWorktree` and
  gitlinks, calls `compareAndRefresh(ctx, entry, scope)` (returns `{ delta, refreshed }`,
  src/application/primitives/compare-working-tree-entry.ts line 427) and keeps only
  `delta` (dirty when `delta.status !== 'unchanged'`).
- `cleanWorkTreePreflight(ctx, headTree): Promise<WorkTreePreflight>` (line 193, exported,
  internal): `readIndex`, `partitionIndex`, `flattenEscapedTree`, `policiesFor`,
  `stagedDirtyAgainst`, `refuseDirtyWorkTree([...unmerged, ...refused, ...await unstagedDirty(...)])`,
  returns `{ modes, carried: carriedPast(headFlat, stage0, refused) }`. It never writes the
  index. Callers: rebase.ts line 1117 (every rebase flavour), `assertCleanWorkTree`
  (line 222, used by pull.ts line ~303 for a rebasing pull).
- `unstagedChangePaths(ctx)` (line 260): the `--continue` check (rebase.ts line 1496);
  reads, writes nothing — must stay read-only.

**The fix** (design "The folded rebase fix"):

- `unstagedDirty` becomes `scanUnstaged(ctx, stage0, indexMtime): Promise<UnstagedScan>`
  with private `interface UnstagedScan { readonly dirty: ReadonlyArray<FilePath>; readonly refreshed: ReadonlyArray<IndexEntry>; readonly verified: IsVerified }`.
  `refreshed` collects each defined `refreshed` from `compareAndRefresh`; `verified` is git's
  `CE_UPTODATE`: a path is verified when its delta was `unchanged` or its entry is
  skip-worktree — key by `escapedPathOf(entry)`, as `verifiedBy` in
  src/application/primitives/internal/scan-tracked-entries.ts line 122 does. Keep the loop
  under 20 lines (extract a collector if needed).
- `cleanWorkTreePreflight`: `const lock = await acquireOptionalIndexLock(ctx);` first, then
  `try { … read, staged and unmerged checks as today …; const unstaged = await scanUnstaged(…);
  await updateIndexIfAble(lock, index, unstaged.refreshed, unstaged.verified);
  refuseDirtyWorkTree([...unmerged, ...refused, ...unstaged.dirty]); return …; } finally { await lock?.release(); }`.
  The write happens before the refusal, as git's `require_clean_work_tree` does. The lock is
  released before the rebase's checkout of `onto` takes it. A held lock: `acquireOptionalIndexLock`
  returns `undefined`, logs today's `status: index refresh skipped` warning, nothing is written.
- `unstagedChangePaths` reads `(await scanUnstaged(…)).dirty`; no lock, no write.
- Imports: `updateIndexIfAble` from ./refresh-index.js (part 3), `acquireOptionalIndexLock`
  from ../../primitives/internal/index-lock.js, `type IsVerified` from
  ../../primitives/internal/smudge-racily-clean.js.
- No new refusal, error code or type; `WorkTreePreflight` unchanged. No bench row (R-1410).

**Unit suite** — clean-work-tree.test.ts (memory adapter; `seedClean(name, content)` at line
37, `codeOf`, `work(ctx, name)`; imports `assertCleanWorkTree`, `unstagedChangePaths`, …;
add `cleanWorkTreePreflight` to the import). Drift seeding as
test/unit/application/commands/internal/refresh-index.test.ts does: `vi.useFakeTimers({ toFake: ['Date'] })`,
`vi.setSystemTime(T0)` before the seed, then `vi.setSystemTime(T0 + 10_000)` and rewrite the
file with the same bytes; `afterEach(() => vi.useRealTimers())` scoped to the new describe.
Index state is read with `invalidateIndexCache(ctx)` then `readIndex(ctx)`, and the index
file's own mtime with `(await ctx.fs.lstat(gitDir + '/index')).mtimeMs`; raw bytes with
`ctx.fs.read(gitDir + '/index')`. The head tree is the `tree` `commit` returns.

**Interop file** — `runBoth` with `prepare`; consumers: `REPLAYS` entries `rebase`,
`rebase -r, at a pick`, `rebase -r, at a merge`, `PULLS` entry `pull --rebase`, plus
`REBASE_INTERACTIVE` and `PULL_REBASE_MERGES` (part 1). Rows are built as `RenameRow`s
directly (`who: whoFor(consumer)`, `exitCode: 1`, `stages: {}`).

History (the upstream alone brings the conversion; the branch adds `s` = "s\n"):

| build | base | ours (`main`, the upstream for forked and pulled) | theirs (`side`, checked out) |
|---|---|---|---|
| forked, pulled (rebase, at a pick, pull --rebase, rebase -i, pull --rebase=merges) | a: "a\n" | a: "a\n", .gitattributes: rule | a: "a\n", s: "s\n" |
| recreated (`rebase -r, at a merge`; upstream `onto` = base + onto, checkout `main` = topic whose tree is keep, z/keep, resolved) | .gitattributes: rule | {} | s: "s\n" |

Conversions: eol (`.gitattributes` "* text eol=crlf\n"), autocrlf (no `.gitattributes`;
`git config core.autocrlf true` in prepare, both dirs), ident (".gitattributes" "* ident\n",
and `keep` = "keep $Id$\n" in base, ours and theirs), filter ("* filter=x\n" — every path,
`.gitattributes` included, so its work-tree copy reads "* FILTER=X\n"; `config:
[['filter.x.smudge', 'tr a-z A-Z'], ['filter.x.clean', 'tr A-Z a-z']]`; POSIX only).

`prepare` (both dirs): `git(dir, 'update-index', '-q', '--refresh')` (tsgit's `cp` copy is
drifted, git's is not; this starts both fresh), then the start state; `touch` =
`utimesSync(path.join(dir, name), LATER, LATER)` on `keep` and `z/keep` with
`LATER = 1_893_452_400` (2030-01-01, one fixed later mtime). Record the bytes of `keep` in a
`Map` keyed by dir right after touching, to assert after the run.

| rows | start state | count | expected |
|---|---|---|---|
| keep the bytes | touch | 6 consumers × 4 conversions = 24 | `[0, 'rebased']`; `stateFor` equal; `keep` in ours equals the recorded bytes |
| write back before refusing | touch; edit the file the checked-out tree tracks: `a` (forked, pulled) or `resolved` (recreated; topic tracks no `a`) | 6 | git rc 1 (rebases) or 128 (both pulls; confirm on the first run and pin per row); tsgit `{ code: 'WORKING_TREE_DIRTY', localChanges: [<edited>], untracked: [] }`; `git(dir, 'diff-files', '--name-only')` equal in both dirs and equal to `[<edited>]` |
| a held lock | as the refusal row of `rebase -r, at a pick`, plus `writeFileSync(path.join(dir, '.git', 'index.lock'), '')` in both | 1 | both refuse (git rc 1; tsgit `WORKING_TREE_DIRTY` `localChanges: ['a']`); `diff-files` equal in both dirs and holding `keep` (git writes nothing either; note the design's list `['a', 'keep']` omits `z/keep`, which is touched too — compare the two tools, not a literal); `index.lock` still exists in both |
| controls | touch, `a` edited, eol; `rebase -r --autostash` (local consumer: git `['rebase', '-r', '--autostash', 'main']`, tsgit `rebase.run({ upstream: 'main', rebaseMerges: true, autostash: true })`) and pull --rebase=merges --autostash (`[...PULL_REBASE_MERGES.git, '--autostash']`, `pull({ rebase: 'merges', autostash: true })`) | 2 | `stateFor` equal; `keep` in ours equals the recorded bytes |

33 rows (POSIX); the 6 filter rows drop off POSIX (27).

Header:

```
/**
 * Cross-tool interop — the clean-tree check that starts a rebase writes back the stat data
 * it refreshed, before it refuses or goes on, so a later reset step leaves an unchanged
 * file with git's bytes whatever converts it on the new base.
 *
 * @proves
 *   surface:        rebase, pull
 *   bucket:         cross-tool-interop
 *   unique:         a rebase writes back the index stat data its clean-tree check refreshed, before it refuses or goes on, as git does
 *   interopSurface: rebase
 */
```

**Red at the start of this part:** 18 + 1 interop rows.
- keep the bytes: 12 — `rebase -r, at a pick`, `rebase -r, at a merge` and
  pull --rebase=merges × 4 conversions (they have a `reset` step; tsgit rewrites `keep` to
  "keep\r\n", "keep\r\n", "keep $Id: <oid> $\n", "KEEP\n" where git keeps it). The other
  12 are GUARDs (rebase, pull --rebase and rebase -i have no reset step; their filter rows
  were red on `s` before part 4 and are green now).
- write back before refusing: 6 — tsgit leaves `diff-files` listing the edited file and
  `keep`, `z/keep` (the index was not written).
- held lock: GUARD (today the check never writes, and after the fix the lock arm writes
  nothing). Controls: 2 GUARDs (the design's classification table, already-matches).
- rebases occupant file: the rdc × `rebase -r, at a merge` × an ignored file row — tsgit
  writes `keep` and `z/keep` with CRLF, git keeps LF.

### TDD steps

One RED per function (`cleanWorkTreePreflight`/`scanUnstaged`); run red before the GREEN.

1. RED (unit, through `cleanWorkTreePreflight`), each failing because the index is never written:
   - "Given a committed file rewritten with the same bytes after the index" > "When the
     check runs" > "Then it returns and the index gives that entry the file's new mtime"
     (today: old mtime).
   - "Given that drift plus an unstaged edit of a" > "Then it refuses naming a and the index
     on disk already carries the refreshed entry" — try/catch, assert `.data` equals
     `{ code: 'WORKING_TREE_DIRTY', localChanges: ['a'], untracked: [] }`, then the entry's
     mtime (today: refusal right, index stale).
   - "Given an entry racy against the index mtime and unchanged content" > "Then the index
     file is rewritten" (index file mtime moves to the check time; today unchanged).
2. GUARD (unit, write with step 1):
   - "Given index.lock present and a drifted file" > "Then it returns, the index bytes are
     unchanged and the lock file is still there" — passes today because
     `cleanWorkTreePreflight` (clean-work-tree.ts lines 193-208) never takes the lock nor writes.
   - "Given no drift and no racy entry" > "Then the index bytes are unchanged" — same reason.
   - "Given a drifted file and no edit" > "When `unstagedChangePaths` runs" > "Then it
     returns [] and the index bytes are unchanged" — same reason (lines 260-264).
3. RED (interop): write the refresh file whole and add the rebases-file row; run: the 19
   rows above fail (on `keep` bytes / `files` of the state, or on `diff-files`); the rest pass.
4. GREEN: `scanUnstaged`, the lock, `updateIndexIfAble` before `refuseDirtyWorkTree`,
   `unstagedChangePaths` on `.dirty`. Rerun: all green.
5. GUARD: the existing clean-work-tree.test.ts rows, test/unit/application/commands/rebase*.test.ts,
   test/unit/application/commands/pull*.test.ts, and the rebase interop suites
   (test/integration/rebase-*-interop.test.ts) pass unchanged.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/clean-work-tree.test.ts test/integration/clean-work-tree-refresh-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/clean-work-tree.ts test/unit/application/commands/internal/clean-work-tree.test.ts test/integration/clean-work-tree-refresh-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/clean-work-tree.ts test/unit/application/commands/internal/clean-work-tree.test.ts test/integration/clean-work-tree-refresh-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/rebase-reset-interop.test.ts test/integration/rebase-start-interop.test.ts
```

### Commit

`fix(rebase): write back the stat data the clean-tree check refreshed, as git does`

## Notes for the session (not parts)

**Mutation bucket** (one narrowed bucket, concurrency 1, design Gates): mutate
src/application/primitives/internal/write-working-tree-file.ts,
src/application/commands/internal/clean-work-tree.ts,
src/application/commands/internal/refresh-index.ts, src/application/commands/status.ts (the
call site only), src/application/primitives/materialize-tree.ts limited to
`checkoutDirection` and its call in `materializeTreeJudging`; each against its eponymous
suites (`materialize-tree*.test.ts` for the last; `status-refresh.test.ts` for status).
A survivor on `removeHiddenDirectories` (internal/left-alone.ts) follows R-1407.

**Public doc pages the behaviour may touch** (documentation phase owns them):
- docs/use/commands/merge.md line 209 ("Attributes come from the result index, falling back
  to the worktree") — now true for carried paths too; check the wording of the two-way case.
- docs/use/commands/checkout.md around line 162 (filter attributes on checkout).
- docs/use/commands/rebase.md around line 101 (the clean-tree refusal): it may state the
  index stat write-back before the refusal.
- docs/use/errors.md (lists `DIRECTORY_NOT_EMPTY`): no longer thrown by a conflict stop over
  an ignored-only directory; the code stays.

**Known deviations from the design's text, resolved in the parts:** the lv shape's columns
(the renaming side edits `a` and adds `n/x`; the other side renames `a` to `n`), pinned
against git while planning; the refusal row of `rebase -r, at a merge` edits `resolved`
(its topic tracks no `a`); the held-lock row compares `diff-files` between the tools
(`z/keep` is touched too).
