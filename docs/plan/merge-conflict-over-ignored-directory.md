<!-- cspell:ignore addc addn audel backticked commitm cosw cpick deepdel deepempty deepign deepigndir deepignnest deepskip deepunt emptyobj emptyside emptysub expclean expdrift expmod expunt FFFD gdel gdiff gplain gsame hclean hdrift headu hforgedmin hinmod hmod hsame ignnested ignoreddir knip lseed mgutd misdescribe narrowau nexp nexpclean nexpmod nnarrow nnarrowau nwide occc ocell qseed rawidx rbabort rbar rbcont rbff rbid rbiempty rbskip rbstop rbutd reapc reapn reapw reapwn REFLAG rmixed rootempty rsoft seqn seqr setc setn setw setwn skipabs spdis spset spush trackedign umod untlink vbase wcell wobs -->
# Plan — merge-conflict-over-ignored-directory

> Source: design doc `docs/design/merge-conflict-over-ignored-directory.md` · Rulings R-1403 to R-1481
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

Parts run in this order, one atomic commit each, sharing one working tree. A part labelled
`C<n>` plans commit `<n>` of the design's commit plan; `.1`, `.2` split one commit's work into
several commits only where the part says so. Parts 1 to 5 keep the numbers of the first plan.

| Part | Design commit | Commit message |
|---|---|---|
| Part 1 | 1 | test(merge): share the occupant helpers and consumer list of the twin harness |
| Part 2 | 1 | fix(merge): clear an ignored-only directory a conflict writes, as git does |
| Part C1a | 1a | fix(merge)!: refuse a merge or a pull over unmerged files before any write, as git does |
| Part C1b.1 | 1b | refactor(index): add a stage-zero rewrite that keeps every unmerged entry |
| Part C1b.2 | 1b | fix(sparse-checkout): keep every stage of an unmerged path a sparse verb rewrites, as git does |
| Part C1b.3 | 1b | feat(mv): add the MV_SOURCE_CONFLICTED refusal code |
| Part C1b.4 | 1b | fix(mv)!: refuse a conflicted source and keep every stage mv or submodule add rewrites, as git does |
| Part C1c | 1c | feat(sparse-checkout): report the unmerged paths a sparse-checkout verb leaves despite the patterns |
| Part 3 | 2 | refactor(status): share git's write-the-index-if-able rule through the refresh helper |
| Part 4 | 3 | fix(checkout): read a carried .gitattributes from the result index, as git does |
| Part 5 | 4 | fix(rebase): write back the stat data the clean-tree check refreshed, as git does |
| Part C5.1 | 5 | test(merge): share real git's stat observables and a wide drifted scratch |
| Part C5.2 | 5 | fix(cherry-pick): refresh the index stat data when a cherry-pick or a revert starts, as git does |
| Part C5.3 | 5 | fix(merge): refresh the index stat data when a merge starts, as git does |
| Part C5a | 5a | fix(cherry-pick): refuse a pick or a revert over unmerged files as git does, after the refresh |
| Part C5b | 5b | fix(reset): refresh the index stat data at the end of a mixed reset, as git does |
| Part C5c | 5c | fix(cherry-pick)!: run a pick or a revert over a leftover marker on a clean index, as git does |
| Part C5d.1 | 5d | refactor(repo-state): check the operation markers through one per-command table |
| Part C5d.2 | 5d | fix(repo-state): refuse under an operation in progress only where git refuses, for merge and pull |
| Part C5d.3 | 5d | fix(repo-state): refuse under an operation in progress only where git refuses, for rebase |
| Part C5d.4 | 5d | fix(repo-state): refuse under an operation in progress only where git refuses, per command |
| Part C5e.1 | 5e | test(cherry-pick): share the no-commit twin seed of the cherry-pick and revert interop rows |
| Part C5e.2 | 5e | fix(cherry-pick): keep the -x footer in the draft a resumed no-commit sequence leaves, as git does |
| Part C5e.3 | 5e | fix(cherry-pick)!: keep the sequencer a stopped no-commit sequence leaves, as git does |
| Part C5e.4 | 5e | fix(cherry-pick): leave git's no-commit state: the message and the revert marker |
| Part C5f | 5f | fix(rebase): clear a leftover merge or cherry-pick marker at each rebase pick, as git does |
| Part C5g | 5g | fix(commit): take MERGE_MSG as the draft whenever it exists, as git does |
| Part C5h | 5h | fix(cherry-pick): write the abbreviated ids git writes in sequencer/todo |
| Part C5h.2 | 5h | test(cherry-pick): pin the sequencer a refused pick sequence leaves over unmerged files |
| Part C5i.1 | 5i | test(sparse-checkout): add the up-to-date twin fixtures and give clean unit entries their stat |
| Part C5i.2 | 5i | fix(sparse-checkout): leave a stat-drifted file outside the patterns, as git's up-to-date check does |
| Part C5j | 5j | fix(rebase): keep a leftover AUTO_MERGE across a dropped todo line, as git does |
| Part C5k.1 | 5k | test(sparse-checkout): add the flag-out interop file with its index observables and guard rows |
| Part C5k.2 | 5k | fix(sparse-checkout): keep the assume-unchanged bit and stat data of a flagged-out entry as git does |
| Part C5l | 5l | fix(sparse-checkout): remove the directory an absent file leaves empty when a verb flags it |
| Part C5m.1 | 5m | refactor(sparse-checkout): let the apply engine clean the directories outside a given cone |
| Part C5m.2 | 5m | feat(sparse-checkout): remove tracked directories out of the cone, report those untracked files keep |
| Part C5m.3 | 5m | test(bench): measure the cone cleanup of a sparse-checkout verb against a floor twin |
| Part C5n | 5n | fix(sparse-checkout): keep the flags of a file a sparse verb brings back, as git does |
| Part C5o | 5o | fix(sparse-checkout): leave a flagged entry under sparse.expectFilesOutsideOfPatterns, as git does |
| Part C6.1 | 6 | test(merge): add the octopus label check and pin the octopus writer on the bytes it is given |
| Part C6.2 | 6 | fix(merge): label a conflict git-merge-one-file leaves with git's temporary-file names |
| Part C6a | 6a | fix(merge): leave our side of an add/add conflict git-merge-one-file cannot merge, as git does |
| Part C7 | 7 | refactor(merge): share the per-entry conflict-stop stat rule |
| Part C8.1 | 8 | fix(merge): keep the index stat data a merge conflict stop keeps, as git does |
| Part C8.2 | 8 | test(bench): measure the stat pass of a merge conflict stop against its floor twin |
| Part C9.1 | 9 | fix(stash): move the file at a skipped path aside to <path>.stash.XXXXXX, as git does |
| Part C9.2 | 9 | feat(stash): report the files stash apply and stash pop move aside |
| Part C10 | 10 | fix(stash): check out a skipped change with the work-tree .gitattributes first, as git does |
| Part C11 | 11 | fix(stash): clear the skip-worktree bit of a staged path an indexed apply restores, as git does |
| Part C12 | 12 | fix(merge): keep the skip-worktree bit at a replayed conflict stop, as git does |
| Part C13.1 | 13 | fix(checkout): keep the flags and stat data of an unchanged entry a writer flags out, as git does |
| Part C13.2 | 13 | fix(cherry-pick): keep the flags and stat data of an entry a conflict stop flags out, as git does |
| Part C14.1 | 14 | fix(ignore): read a skip-worktree .gitignore absent from the work tree from the index, as git does |
| Part C14.2 | 14 | perf(ignore): hand the index a caller already holds to the ignore reader |
| Part C15.1 | 15 | test(sparse-checkout): add the hand-flagged states, the raw index bits and their guard rows |
| Part C15.2 | 15 | refactor(index): clear the skip-worktree bit of present files under a given sparse config |
| Part C15.3 | 15 | fix(sparse-checkout): read the index under the sparse config the verb started with, as git does |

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
  attributes clean work tree refresh check out skipped changes.
- Probes that write repo state run in a `mktemp -d` throwaway, never in the worktree.
- A row that times out under foreign load is rerun alone before it is called red.
- Cell, state and seed labels in this plan (`trackedign`, `nnarrow`, `rbcont`, …) are labels of
  the pinned matrices, not required identifiers. In code, name a state or a seed in dictionary
  words so `check:spelling` passes; a row title may quote a label only if it is spelt cleanly.
- **Parts were pre-chewed in parallel.** A later part's `### Context` may assume a helper
  name or a row shape for a file an earlier part creates. The names the earlier part actually
  committed win: read the file first and adapt the later part to it. That is not a blocker
  unless no helper of that kind exists. The Notes at the end list the shared fixtures by the
  names their creating parts give them.
- A part labelled `C<n>` lands design commit `<n>`; `C<n>.1`, `C<n>.2` are separate commits,
  each with the message its own `### Commit` gives. Refer to other work by commit label.

Requirements: the design's requirement-to-commit map (design doc, `## Requirements`) is the
single map; each part names the commit it lands.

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
- `test/unit/application/primitives/apply-merge-to-worktree.test.ts` — writer-level rows,
  one per arm, for `writeConflictWorktree`. `writeConflictingWorkingTree` has no suite of
  its own (only test/unit/application/commands/merge.test.ts, 9,442 lines, reaches it):
  its arms are pinned by the 23 red rows of the merge-family interop file.
- `test/integration/merge-conflict-over-ignored-directory-interop.test.ts` — new; merge,
  over a virtual base, pull (129 rows).
- `test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts` — new;
  cherry-pick, revert, stash apply, stash pop (172 rows) plus 32 skip-worktree rows = 204.
- `test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts` — new;
  rebase, `rebase -r, at a pick`, `rebase -r, at a merge`, pull --rebase (172 − 1 = 171
  rows; the rdc × at-a-merge row is added by part 5, red first: it needs part 5's
  clean-tree write-back, and no row is narrowed to land it here). Build the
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
and equal `stopState`. No no-occupant row here: that cell is git's `p.stash.<random>` side
copy, which a later commit of this change folds and pins in
check-out-skipped-changes-interop.test.ts (it is no longer a recorded divergence).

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

## Part C1a — refuse a merge or a pull over unmerged files before any write

### Context

Lands commit 1a. Needs no other commit of the change. Fixes a data loss: today a merge over an
unmerged index deletes the conflicted file and drops its three stages (design section "The folded
merge refusal over unmerged files (R-1448, edges H and G)").

Files this part creates or edits (6):

- `src/application/commands/merge.ts` — `computeMerge` (line 508). Current lines 524-526:

  ```ts
  const input = overBranchOptions(await branchMergeOptions(ctx, branch), given);
  await assertSquashCompatible(ctx, input);
  await assertNoPendingOperation(ctx);
  ```

  Target: one new line `await assertNoUnmergedEntries(ctx);` between the first and the second
  line (after the configuration checks, before `assertSquashCompatible`, before the marker
  check: git's `repo_read_index_unmerged` runs first, `builtin/merge.c:1472`). Import: line 90
  reads `import { indexDifferences } from './internal/clean-work-tree.js';` and becomes
  `import { assertNoUnmergedEntries, indexDifferences } from './internal/clean-work-tree.js';`.
- `src/application/commands/pull.ts` — `planPull` (line 368). Current lines 369-370:
  `const settled = await settleFastForward(ctx, given);` then `await assertNoPendingOperation(ctx);`.
  Target: `await assertNoUnmergedEntries(ctx);` between them (before the fetch, as git's pull
  dies before it fetches). Import: line 39 `import { assertCleanWorkTree } from
  './internal/clean-work-tree.js';` gains `assertNoUnmergedEntries`.
- `test/unit/application/commands/merge.test.ts` (9,442 lines) — the describe
  `merge.4b conflict persistence` (line 1469) and its local `setupConflictingMerge(ctx)`
  (line 1470: `file.txt` = `base\n` on `main`, `feature` writes `FEATURE\n`, `main` writes
  `MAIN\n`; returns `{ preMergeMain, featureTip }`; `mergeRun(ctx, { rev: 'feature', author })`
  then stops with `file.txt` at stages 1, 2, 3 and `MERGE_HEAD`).
- `test/unit/application/commands/pull.test.ts` (3,138 lines) — helpers `REMOTE_URL` (49),
  `commitFile` (58), `emptyPack` (107), `buildPullRemote` (119, returns `{ transport, requests }`),
  `withTransport` (144), `seedConfig` (146); the model row is "Given an in-progress merge
  (MERGE_HEAD present)" (line 1128).
- `test/integration/unmerged-state-fixtures.ts` (new; test code shared with commits 1b and 1c).
- `test/integration/merge-unmerged-refusal-interop.test.ts` (new, 72 rows).

Read-only references: `assertNoUnmergedEntries` in
src/application/commands/internal/clean-work-tree.ts line 255 (already exported; throws
`workingTreeDirty({ localChanges: <unmerged paths, deduplicated, raw-byte order>, untracked: [] })`
through `refuseDirty`, line 236); `MergeRunInput` merge.ts:167 (`rev` 169, `fastForward` 178,
`autostash` 191, `squash` 204, `commit` 212); `PullOptions` pull.ts:60 (`remote`, `ref`, `rebase`
`boolean | 'merges'`); `pull` pull.ts:337; test/integration/pull-rebase-interop.test.ts lines
15-118 (the pull context: `{ ...createTrackedNodeContext({ workDir }), transport:
backendTransport(peerRoot) }`, `trackedContexts(createNodeContext)` from
test/integration/repository-lifecycle.ts:88, the peer URL `https://example.com/peer.git`);
test/integration/http-backend-transport.ts:51 (`backendTransport(projectRoot)`: the URL path
`/peer.git` maps to `<projectRoot>/peer.git`); test/integration/interop-helpers.ts (`runGit` 177,
`tryRunGitWithExit` 430, `runGitEnv` 245, `GIT_AVAILABLE` 301, `git` 352);
`trackedRepositories` repository-lifecycle.ts:48.

**Public surface: none.** No new export outside the test tree. `WORKING_TREE_DIRTY` exists.
Breaking under D-3: six calls that returned now throw (st × `merge ff`, `--ff-only ff`,
`merge base`, `--autostash`; co × `merge base`, `--autostash`).

**The fixtures module** (`unmerged-state-fixtures.ts`; dictionary words checked). A port of the
designer's seed script (scratchpad/r1448/seed.sh, read for reference only). Exports:

- `EPOCH = 1_700_000_000`; `DATED_ENV` = `runGitEnv()` plus `GIT_AUTHOR_NAME`/`GIT_COMMITTER_NAME`
  `a`, `GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_EMAIL` `a@a`, `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE`
  `1700000000 +0000`; every git call adds `-c commit.gpgsign=false -c core.editor=true`.
- `PEER_URL = 'https://example.com/peer.git'`.
- `type StateLayout = 'flat' | 'nested'` (this part implements `flat` only; commit 1b adds
  `nested`). `type StateName` = `'st' | 'co' | 'cp' | 'rv' | 'mg' | 'rb'` here (1b extends it).
- `interface StateRoot { readonly root: string; readonly peerRoot: string; readonly peerPath: string }`
  and `createStateRoot(slug: string, layout: StateLayout): StateRoot` — `realpathSync(mkdtempSync(...))`,
  builds the template history once in `<root>/template`, then `clone -q --bare template
  <root>/peer/peer.git`, then `remote add origin <peerPath>` in the template. Disposal: the caller's
  `afterAll` removes `root`.
- The template history (flat), in this order: `git -c init.defaultBranch=main init -q`,
  `config user.name a`, `config user.email a@a`; `keep` = `k\n`, `c` = `base\n`; `add .`,
  `commit -qm base`, `branch base`; `checkout -qb u3`, `n` = `n\n`, add, `commit -qm u3`;
  `checkout -q base`, `checkout -qb u4`, `o` = `o\n`, add, `commit -qm u4`; `checkout -q base`,
  `checkout -qb u5`, `c` = `u5\n`, `commit -qam u5`; `checkout -q base`, `checkout -qb x`,
  `c` = `x\n`, `commit -qam x`; `checkout -q main`; `c` = `stash\n`, `stash push -q`;
  `c` = `main\n`, `commit -qam main`; `c` = `main2\n`, `commit -qam main2`; `checkout -qb ff`,
  `f` = `f\n`, add, `commit -qm ff`; `checkout -q main`.
- `buildState(root: StateRoot, state: StateName): string` — memoised per state: `cpSync(template,
  <root>/states/<state>, { recursive: true })`, then the state's commands, exit codes ignored
  (each stops on a conflict): **st** `stash apply`; **co** `c` = `wt\n`, `checkout -m x`;
  **cp** `cherry-pick x`; **rv** `revert --no-edit HEAD~1`; **mg** `merge --no-edit x`; **rb**
  `checkout -q x`, `rebase main` (HEAD detached). Each leaves `c` at stages 1, 2, 3 (probe
  re-run while planning, git 2.56.1: st gives `1 c, 2 c, 3 c, 0 keep`).
- `interface Twins { readonly gitDir: string; readonly tsDir: string }`;
  `twinsOf(root, state, label): Twins` — copies the built state twice under `<root>/rows/<label>/`
  (`git-x`, `ts-x`), and sets `remote set-url origin PEER_URL` in `ts-x`. No refresh (git refuses
  before reading the work tree; no stat is compared).
- `gitRun(dir, args): { exitCode: number; stderr: string }` through `tryRunGitWithExit` with
  `DATED_ENV`.
- `stateDump(dir)` — the comparison record: every work-tree file outside `.git` (path, mode
  class file/executable/link, bytes as text), `git ls-files -s -v`, `git rev-parse HEAD`, the
  parents (`git log -1 --format=%P HEAD`), `git symbolic-ref -q HEAD` (through `gitRun`, empty
  when detached), `git for-each-ref --format='%(refname) %(objectname)'`, `git stash list
  --format='%H %gs'`, the raw bytes (or absent) of `MERGE_HEAD`, `CHERRY_PICK_HEAD`,
  `REVERT_HEAD`, `AUTO_MERGE`, `ORIG_HEAD`, `MERGE_MSG`, `MERGE_MODE`, `MERGE_AUTOSTASH`,
  `SQUASH_MSG`, `FETCH_HEAD`, `REBASE_HEAD`, and the sorted file → bytes maps of `sequencer/`,
  `rebase-merge/`, `rebase-apply/`.

**The interop file** (`merge-unmerged-refusal-interop.test.ts`). Header, exact shape:

```
/**
 * Cross-tool interop — a merge or a pull over an index with unmerged entries. git refuses
 * before any write, with or without an operation's marker, and pull refuses before it
 * fetches; the conflicted file and its three stages survive.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge or a pull over unmerged files refuses before any write and keeps the conflicted file and its stages, as git does
 *   interopSurface: merge
 */
```

`beforeAll` (skipped when `!GIT_AVAILABLE`): `createStateRoot('merge-unmerged-refusal', 'flat')`.
Fake `Date` at `EPOCH * 1000` (`vi.useFakeTimers({ toFake: ['Date'] })`, `vi.useRealTimers()` in
`afterEach`). The ten merges, one named array `MERGES` of `{ label, git, input: MergeRunInput }`:

| label | git argv | input |
|---|---|---|
| `merge u3` | `merge --no-edit u3` | `{ rev: 'u3' }` |
| `merge u5` | `merge --no-edit u5` | `{ rev: 'u5' }` |
| `merge ff` | `merge --no-edit ff` | `{ rev: 'ff' }` |
| `merge u3 u4` | `merge --no-edit u3 u4` | `{ rev: ['u3', 'u4'] }` |
| `merge --squash u3` | `merge --squash u3` | `{ rev: 'u3', squash: true }` |
| `merge --no-commit u3` | `merge --no-commit u3` | `{ rev: 'u3', commit: false }` |
| `merge --autostash u3` | `merge --autostash --no-edit u3` | `{ rev: 'u3', autostash: true }` |
| `merge base` | `merge --no-edit base` | `{ rev: 'base' }` |
| `merge --ff-only u3` | `merge --ff-only u3` | `{ rev: 'u3', fastForward: 'only' }` |
| `merge --ff-only ff` | `merge --ff-only ff` | `{ rev: 'ff', fastForward: 'only' }` |

The two pulls, `PULLS`: `pull merging` = git `pull --no-rebase --no-edit origin u3`, tsgit
`pull(ctx, { remote: 'origin', ref: 'u3', rebase: false })`; `pull rebasing` = git
`pull --rebase origin u3`, tsgit `{ remote: 'origin', ref: 'u3', rebase: true }`; `ctx` =
`{ ...createTrackedNodeContext({ workDir: tsDir }), transport: backendTransport(peerRoot) }`.
Merges run through `repo.merge.run(input)` on `open({ cwd: tsDir })`
(`const open = trackedRepositories()`).

Rows, built with `flatMap` (no POSIX-only row):

- st, co × `MERGES` and `pull merging`: 22 rows, **red** (17 of them the data loss).
- st, co × `pull rebasing`: 2 rows, **GUARD** (tsgit already throws `WORKING_TREE_DIRTY
  { localChanges: ['c'] }` there and writes nothing; design "already-matches").
- cp, rv, mg, rb × `MERGES` and both pulls: 48 rows, **red** on the refusal class (tsgit
  throws `OPERATION_IN_PROGRESS` of the marker's operation today).

Each row: `twinsOf`, git runs in `gitDir`, tsgit in `tsDir` (refusal caught by try/catch), then:
`expect(git.exitCode).toBe(128)`; `expect(git.stderr).toMatch(/(Merging|Pulling) is not
possible because you have unmerged files/)`; `expect(caught.data).toEqual({ code:
'WORKING_TREE_DIRTY', localChanges: ['c'], untracked: [] })`; `expect(stateDump(tsDir))
.toEqual(stateDump(gitDir))` (the data-loss assertion: `c`'s bytes and its three `ls-files -s -v`
lines, `ORIG_HEAD`, `AUTO_MERGE`, `FETCH_HEAD` absent, no `refs/remotes/origin/u3`). Each
row's `it` title names that the conflicted file and its stages survive.

Today's tsgit outcomes (design table; designer re-run): st × `merge ff` and `--ff-only ff` return
`fast-forward`; st, co × `merge base` return `up-to-date`; st, co × `--autostash` return a merge
with `c` deleted; st, co × `merge u3 u4` throw `MERGE_STRATEGY_FAILED { strategy: 'octopus' }`;
co × `--ff-only *` and st × `--ff-only u3` throw `NON_FAST_FORWARD`; the rest of st and co throw a
late `WORKING_TREE_DIRTY` after deleting `c`; every cp/rv/mg/rb cell throws `OPERATION_IN_PROGRESS`.

**Existing rows.** Re-run while planning on a scratch copy holding exactly this part's two lines:
every `test/unit/application/commands/{merge,pull,submodule-update,index-carry-merge-pull,
continue-merge,abort-merge}*.test.ts` suite (835 tests) and every
`test/integration/{merge,pull,fetch-pull,submodule}*.test.ts` file (29 files, 1,729 tests) stay
green except one unit row: merge.test.ts line 1694, "Given a conflicting merge already in
progress > When merge is called again > Then throws OPERATION_IN_PROGRESS" (an unmerged index
under `MERGE_HEAD`). This part rewrites it (below). Any other red is a blocker.

### TDD steps

1. Write the fixtures module and the interop file. Run it. **RED**: the 70 rows fail — st/co on
   `stateDump` (`c` missing or its stages gone, `ORIG_HEAD` overwritten) or on the verdict (a
   returned result, `NON_FAST_FORWARD`, `MERGE_STRATEGY_FAILED`), cp/rv/mg/rb on
   `caught.data.code` (`OPERATION_IN_PROGRESS`). **GUARD**: the 2 pull-rebasing rows over st, co
   pass (tsgit's clean-tree check refuses first). A RED row that passes, or a GUARD that fails,
   is a blocker.
2. **RED** — merge.test.ts, inside `merge.4b conflict persistence`, a new describe "Given an
   unmerged index and no marker" (arrange: `setupConflictingMerge`, `mergeRun(ctx, { rev:
   'feature', author })`, then remove `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` through `ctx.fs`):
   a. When a true merge runs (a new branch `side` off `base` with its own file, committed before
      the stop) — Then `WORKING_TREE_DIRTY { localChanges: ['file.txt'], untracked: [] }`, and the
      index entries, `file.txt`'s bytes, `ORIG_HEAD` and `AUTO_MERGE` equal their values before
      the call. Fails today: `file.txt` is deleted and its stages dropped.
   b. When the target is a fast-forward (a branch `ahead` = `main` plus one commit, created before
      the stop) — Then the same refusal and `HEAD` unmoved. Fails today: it returns
      `fast-forward`.
   c. When the target is already merged (`rev: 'HEAD~1'`) — Then the same refusal. Fails today:
      it returns `up-to-date`.
   d. With `squash: true, fastForward: 'never'` — Then `WORKING_TREE_DIRTY`, not the
      incompatible-options code `assertSquashCompatible` (merge.ts:585) throws today.
   e. Rewrite line 1694's row: "Given a conflicting merge already in progress > When merge is
      called again > Then throws WORKING_TREE_DIRTY naming the unmerged path, not
      OPERATION_IN_PROGRESS". Fails today: `OPERATION_IN_PROGRESS { merge }`.
   **GUARD** f. "Given a clean index and MERGE_HEAD, When merge runs, Then it still throws
   OPERATION_IN_PROGRESS { operation: 'merge' }" (write `MERGE_HEAD` over a committed clean repo;
   passes before and after: the guard finds no unmerged entry).
   Every refusal asserted through try/catch on `.data` (`toEqual` on the whole data object).
3. **GREEN** — the merge guard line and import. Steps 2a-2e pass, and the 60 merge rows of the
   interop file pass. Still red, as expected: the 8 pull rows over cp, rv, mg, rb (pull refuses
   `OPERATION_IN_PROGRESS` before its merge) and the 2 `pull merging` rows over st, co (the fetch
   ran: `FETCH_HEAD` and `refs/remotes/origin/u3` exist). Any other red row is a blocker.
4. **RED** — pull.test.ts, beside line 1128: (a) "Given an unmerged entry, When pull, Then it
   throws WORKING_TREE_DIRTY naming it before any fetch: no request, no FETCH_HEAD, no
   remote-tracking ref" — index seeded with `seedIndex` from
   test/unit/application/commands/add-index-fixtures.ts:51 (rows `{ path: 'a.txt', text: 'a' }`,
   `{ path: 'c', text: 'base', stage: 1 }`, `… 'ours', stage: 2`, `… 'theirs', stage: 3`), remote
   built by `buildPullRemote`, `seedConfig(ctx, { url: REMOTE_URL, upstream: true })`; fails
   today: the fetch runs (requests non-empty). (b) "Given an unmerged entry and MERGE_HEAD,
   When pull, Then WORKING_TREE_DIRTY, not OPERATION_IN_PROGRESS"; fails today on the code.
5. **GREEN** — the pull guard line and import. All 72 interop rows and the unit rows pass.
6. **REFACTOR** — none needed; re-run the merge and pull suites listed under "Existing rows".

### Gate

```bash
npx vitest run test/integration/merge-unmerged-refusal-interop.test.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/merge.ts src/application/commands/pull.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/integration/unmerged-state-fixtures.ts test/integration/merge-unmerged-refusal-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/merge.ts src/application/commands/pull.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/integration/unmerged-state-fixtures.ts test/integration/merge-unmerged-refusal-interop.test.ts
```

Before committing, also run the suites of "Existing rows" (the unit globs and the merge, pull,
fetch-pull and submodule interop files): all green.

### Commit

`fix(merge)!: refuse a merge or a pull over unmerged files before any write, as git does`

## Part C1b.1 — add the stage-zero rewrite that keeps every unmerged entry

### Context

First of the four parts of commit 1b (see Notes G1, deviation 1). A domain helper with its example
and property suites and no caller yet: legitimate as its own part because it lands green and
100% covered by its own suites (the brief's allowance for this helper), and the 6-file ceiling
of the writer parts leaves no room for it. knip reads the test files as entries (knip.json
`vitest.config`), so the exports used by the suites count as used.

Files (3, all new):

- `src/domain/git-index/stage-zero-rewrite.ts`
- `test/unit/domain/git-index/stage-zero-rewrite.test.ts`
- `test/unit/domain/git-index/stage-zero-rewrite.properties.test.ts`

Target code (design, "The fix: one stage-preserving rewrite, in the domain"; D-12: dropping a
stage is impossible by construction):

```ts
import type { IndexEntry } from './index-entry.js';
import { indexPathKey } from './index-path-key.js';

/** A merged entry: the only kind a writer that does not resolve conflicts may build. */
export type StageZeroEntry = IndexEntry & {
  readonly flags: IndexEntry['flags'] & { readonly stage: 0 };
};

export const isStageZero = (entry: IndexEntry): entry is StageZeroEntry => entry.flags.stage === 0;

/**
 * git's `add_index_entry` over an index with unmerged paths: the rewrite sees and returns merged
 * entries only; every unmerged entry of a path the result does not hold at stage 0 is kept as read.
 * A stage-0 entry at an unmerged path resolves it, as git's add does.
 */
export const rewriteStageZero = (
  read: ReadonlyArray<IndexEntry>,
  rewrite: (merged: ReadonlyArray<StageZeroEntry>) => ReadonlyArray<StageZeroEntry>,
): IndexEntry[] => {
  const merged = rewrite(read.filter(isStageZero));
  const resolved = new Set(merged.map(indexPathKey));
  return [...merged, ...read.filter((entry) => !isStageZero(entry) && !resolved.has(indexPathKey(entry)))];
};
```

Paths are keyed by `indexPathKey` (src/domain/git-index/index-path-key.ts:25), so a lossy path
is matched by its raw bytes. Order: the index writer sorts entries
(src/domain/git-index/index-writer.ts, `compareEntryPath`), so appending the kept stages is
enough. Internal: not exported from `src/domain/index.ts` nor `src/domain/git-index/index.ts`
(no package surface; reports/api.json unchanged by this part). The type typing of the callback
is decision candidate G1-1 (Notes G1); this part implements the recommendation, exactly the
signature above.

Fixtures: build entries as test/unit/domain/git-index/directory-file-conflict.properties.test.ts
lines 1-20 do; arbitraries in test/unit/domain/git-index/arbitraries.ts (`arbIndexEntry` 84,
`arbFlags` 39, `arbFilePath` 76). The property file follows .claude/workflow/property-testing.md
(invariant lens; `NUM_RUNS = 100`, the composition/invariant tier; `fc.assert(fc.property(…),
{ numRuns: NUM_RUNS })`).

### TDD steps

1. **RED** — `stage-zero-rewrite.test.ts` (module does not exist: the import fails):
   a. Given an index with `c` at stages 1, 2, 3 and `keep` at stage 0, When the rewrite returns
      the merged entries unchanged, Then the result is `keep` followed by `c`'s three entries,
      each as read.
   b. Given the same index, When the rewrite returns a stage-0 `c` beside `keep`, Then no stage
      of `c` remains (resolution).
   c. Given `a`, `b` at stage 0 and `c` unmerged, When the rewrite drops `a`, Then `b` and `c`'s
      three stages remain and only `a` goes.
   d. Given an index with no unmerged entry, Then the result equals the rewrite's output.
   e. Given a lossy unmerged path (raw `pathBytes`) and a stage-0 entry with the same view but
      other bytes, Then the unmerged stages stay (keyed by bytes, not by view).
   f. `isStageZero`: true for stage 0, false for stages 1, 2, 3 (one row per stage).
   Write in the same step the property file, also **RED** (same missing import); for any index
   (an array of `arbIndexEntry` with stages drawn from 0-3) and any rewrite (a drawn subset of
   the merged entries, optionally plus stage-0 entries at drawn unmerged paths):
   - every unmerged entry whose path the output does not hold at stage 0 is in the result, once;
   - no unmerged entry of a resolved path is in the result;
   - the result's stage-0 part is the rewrite's output, unchanged and in order.
   They are invariants, not a copy of the production loop as oracle.
2. **GREEN** — the module above. Both files pass; 100% coverage of the module by the example
   rows alone (no branch reached only by a property).
3. **REFACTOR** — none.

### Gate

```bash
npx vitest run test/unit/domain/git-index/stage-zero-rewrite.test.ts test/unit/domain/git-index/stage-zero-rewrite.properties.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/git-index/stage-zero-rewrite.ts test/unit/domain/git-index/stage-zero-rewrite.test.ts test/unit/domain/git-index/stage-zero-rewrite.properties.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/domain/git-index/stage-zero-rewrite.ts test/unit/domain/git-index/stage-zero-rewrite.test.ts test/unit/domain/git-index/stage-zero-rewrite.properties.test.ts
```

Also `npx knip` must report nothing new for the module.

### Commit

`refactor(index): add a stage-zero rewrite that keeps every unmerged entry`

## Part C1b.2 — keep every stage when a sparse-checkout verb rewrites the index

### Context

Second part of commit 1b. Needs C1a (the fixtures module) and C1b.1 (the helper).

Files (5):

- `src/application/commands/internal/apply-sparse-checkout.ts` — `applySparseCheckout` (line 262).
  Current lines 269-280:

  ```ts
  const index = await readIndex(ctx);
  const stage0 = index.entries.filter((entry) => entry.flags.stage === 0);
  const judging = await withEntryKinds(ctx, 'sparse-checkout', opts.matcher, [stage0]);
  const part = await partition(ctx, workdir, stage0, { ...opts, matcher: judging });
  …
  const newEntries = assembleEntries(part, applied.writtenEntries);
  await lock.commit(newEntries, 'update');
  ```

  Target: `lock.commit(rewriteStageZero(index.entries, (merged) => …), 'update')`, with `merged`
  in place of `stage0` for `withEntryKinds`, `partition` and `attributeBlobLookup` (they keep
  reading stage 0 only), and the callback returning `assembleEntries(part,
  applied.writtenEntries)`. The work-tree changeset is computed before the commit as today, so
  the simplest shape is: `const merged = index.entries.filter(isStageZero);` up front, then
  `lock.commit(rewriteStageZero(index.entries, () => newEntries), 'update')`. `assembleEntries`
  (242) and `clearSkipWorktree` (232) must return `StageZeroEntry` (decision candidate G1-1);
  `skipWorktreeEntry` (src/domain/git-index/index-entry.ts:144) and `applied.writtenEntries`
  (src/application/primitives/apply-changeset.ts:138) are their sources. If typing the callback
  needs an edit outside this part's files, stop: blocker G1-1 (Notes G1).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — local `seedIndex`
  (54), `seedWorkFile`, `readBackIndex`, `makeEntry`, `srcOnly` matcher. The row "Given a non-stage-0
  entry > When applySparseCheckout > Then it is ignored and absent from the new index"
  (line 559) encodes the stage drop and is **rewritten** here (planning scratch run: the only
  unit row the rewrite turns red across mv, sparse and submodule suites, 352 tests).
- `test/integration/unmerged-state-fixtures.ts` — extend: `nested` layout (the template's base
  commit also holds `dir/d` = `d\n` and `other/o2` = `o2\n`, `mkdir dir other` first); states
  **stk** (`stash apply`, then `keep` = `kk\n`), **sts** (`sparse-checkout set dir`, then
  `stash apply`), **stx** (`other/o2` = `w\n`, `stash push -q`, `other/o2` = `m\n`,
  `commit -qam m3`, `stash apply`: `other/o2` unmerged, `c` clean), **am** (`format-patch -1 x
  --stdout > <root>/am.patch`, `am -3 <root>/am.patch`: `c` unmerged, `rebase-apply/applying`);
  `refreshTwins(twins)` (`update-index -q --refresh` in both copies, exit code ignored); the
  dump gains `info/sparse-checkout`, `config.worktree` and `git config --get-regexp
  '^(extensions\.|core\.sparse)'` (exit code 1 = none); `sparseWarning(stderr):
  ReadonlyArray<string>` (the tab-indented paths after "The following paths are unmerged and
  were left despite sparse patterns:"; used by commit 1c).
- `test/integration/unmerged-index-writers-interop.test.ts` (new; this part writes 22 of its 31
  rows).
- `test/integration/pending-marker-policy-interop.test.ts` (new; this part writes 4 of the 6 rows
  commit 1b owns; commit 5d extends the file to its matrix).

Read-only: `SparseCheckoutSetInput` sparse-checkout.ts:56, `SparseCheckoutAddInput` 62,
`SparseCheckoutReapplyInput` 67, `SparseCheckoutDisableInput` 71; `AddOptions` add.ts:149;
`ResetOptions` reset.ts:46; `CommitOptions` commit.ts:65; `StashPushInput` stash.ts:164;
`CheckoutSwitchOptions` checkout.ts:96; `RmOptions`, `CheckoutPathsOptions`, `StatusOptions`
(read each declaration before use: only declared members).

**Public surface: none** (behaviour only; `SparseCheckoutAppliedResult` unchanged here).

**Writers file header:**

```
/**
 * Cross-tool interop — the index writers over an unmerged path: mv, the sparse-checkout verbs
 * and submodule add keep every stage git keeps, a conflicted mv source refuses, and the
 * commands that already match are pinned beside them.
 *
 * @proves
 *   surface:        mv, sparseCheckout, submodule
 *   bucket:         cross-tool-interop
 *   unique:         mv, the sparse-checkout verbs and submodule add keep every stage of an unmerged path, as git does
 *   interopSurface: index
 */
```

Seed: `createStateRoot('unmerged-index-writers', 'nested')`, states st, stk, sts, stx. Each row:
`twinsOf`, then `refreshTwins` (design: each copy refreshed with real git in both twins — the
unrefreshed twins are commit 5i's rows), git in `gitDir`, tsgit in `tsDir`, then the verdict
(git rc 0 ⇔ tsgit returns; git rc ≠ 0 ⇔ tsgit throws, code asserted) and
`expect(stateDump(tsDir)).toEqual(stateDump(gitDir))`.

Rows this part writes:

- 9 sparse rows, **red** (tsgit drops every stage of the unmerged path, which turns untracked):
  st × `sparse-checkout set dir` (`set({ patterns: ['dir'] })`) and `sparse-checkout disable`
  (`disable({})`); sts × `set other`, `add other` (`add({ patterns: ['other'] })`), `reapply`
  (`reapply({})`), `disable`; stx × `set dir`, `set other`, `disable`. Re-run while planning
  (git 2.56.1): st × `set dir` exits 0, warns `c`, leaves `M 1 c, M 2 c, M 3 c, H dir/d, H keep,
  S other/o2` with `c` on disk.
- 13 controls, **GUARD** (green before and after): st × `add -A` (`add([], { all: true })`),
  `rm -q keep`, `rm -q --cached keep`, `reset -q` (mixed), `reset -q --hard`,
  `status --porcelain`, the refusals of `stash push -q` (`MERGE_HAS_CONFLICTS`),
  `checkout ff` (`MERGE_HAS_CONFLICTS`), `commit -qm x` (`MERGE_HAS_CONFLICTS`),
  `reset -q --soft HEAD` (`OPERATION_IN_PROGRESS { operation: 'merge' }`); stk × `add keep`,
  `checkout -- keep` (`{ paths: ['keep'] }`), `checkout HEAD -- keep`
  (`{ paths: ['keep'], source: 'HEAD' }`). The refusal codes are the design's mappings; a
  control that throws another code is a blocker.

**Policy file header:**

```
/**
 * Cross-tool interop — each guarded command under each operation's leftover or stopped
 * markers: it runs or refuses exactly where git does, and a run keeps every stage.
 *
 * @proves
 *   surface:        mv, sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a command under an operation's markers runs or refuses where git does and keeps every unmerged stage
 *   interopSurface: index
 */
```

Seed: `createStateRoot('pending-marker-policy', 'flat')`, states st and am; no refresh (the
designer's policy cells copy unrefreshed; with the flat layout no file leaves the cone). Rows:
st, am × `sparse-checkout set dir`, `sparse-checkout disable`: 4 rows, **red** (stages
dropped). Commit 5d widens `surface` when it adds merge, pull and rebase rows.

### TDD steps

1. Extend the fixtures; write the writers file (22 rows) and the policy file (4 rows). Run.
   **RED**: the 9 sparse rows and the 4 policy rows fail on `ls-files -s -v` (no stage of `c` or
   `other/o2`). **GUARD**: the 13 controls pass. Otherwise blocker.
2. **RED** — apply-sparse-checkout.test.ts: rewrite line 559's row as "Given a stage-2 entry,
   When applySparseCheckout, Then it stays in the new index as read"; add "Given `c` at stages 1,
   2, 3 inside the patterns and `src/x` at stages 1, 2, 3 outside them, When applySparseCheckout,
   Then both keep their three stages, no skip-worktree bit, and their work-tree files" and the
   same with `matcher: undefined` (the disable path). Fail today: the stages are absent.
3. **GREEN** — `applySparseCheckout` commits through `rewriteStageZero`. Steps 1 and 2 pass.
4. **REFACTOR** — name `merged` consistently; no other change.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts test/integration/merge-unmerged-refusal-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/unmerged-state-fixtures.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/unmerged-state-fixtures.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts
```

Before committing, re-run every `test/unit/application/commands/sparse*.test.ts` and
`test/integration/sparse*.test.ts` suite (planning scratch run with the three writers changed:
13 interop files, 341 tests, all green).

### Commit

`fix(sparse-checkout): keep every stage of an unmerged path a sparse verb rewrites, as git does`

## Part C1b.3 — add the conflicted mv source refusal code

### Context

Third part of commit 1b. Adds public surface (a new error-union member) with its every gate, so
the mv part stays within 6 files. No `src/` behaviour: nothing throws it until C1b.4.

Files (4):

- `src/domain/commands/error.ts` — the union member beside `MV_BAD_SOURCE` (line 458):
  `| { readonly code: 'MV_SOURCE_CONFLICTED'; readonly source: FilePath; readonly destination: FilePath }`;
  the constructor beside `mvBadSource` (line 1467):
  `export const mvSourceConflicted = (source: FilePath, destination: FilePath): TsgitError =>
  new TsgitError({ code: 'MV_SOURCE_CONFLICTED', source, destination });`
- `src/domain/error.ts` — the message switch, beside `case 'MV_BAD_SOURCE':` (line 736):
  `case 'MV_SOURCE_CONFLICTED': return \`conflicted, source=${data.source}, destination=${data.destination}\`;`
  (git: `fatal: conflicted, source=c, destination=c2`, re-run while planning).
- `test/unit/domain/exhaustiveness.ts` — add `case 'MV_SOURCE_CONFLICTED':` beside line 233.
- `test/unit/domain/error.test.ts` — a row beside "Given mvBadSource('a.txt', 'z.txt')" (line
  990): data `{ code: 'MV_SOURCE_CONFLICTED', source: 'c', destination: 'c2' }`, message
  `MV_SOURCE_CONFLICTED: conflicted, source=c, destination=c2`.

**Public: yes** (an exported error code). Surface gates (.claude/workflow/surface-gates.md):
the union (above), the exhaustiveness switches (above; the compiler lists any other
`switch` over the union at `npm run check:types`), the barrel: if `mvBadSource` is re-exported
from a barrel (grep `mvBadSource` in src/**/index.ts and in
test/unit/api-surface/*.test.ts), export `mvSourceConflicted` beside it and update that surface
test in this part (the file count then reaches 6 at most); reports/api.json is regenerated by
the session before the push (npm run docs:json, a prepush gate); the documentation phase adds
the code to docs/use/commands/mv.md (its refusal list, line 133) and docs/use/errors.md.

### TDD steps

1. **RED** — the error.test.ts row: `mvSourceConflicted` is not exported (import fails).
2. **GREEN** — the union member, the constructor, the message case, the exhaustiveness case.
3. **REFACTOR** — none.

### Gate

```bash
npx vitest run test/unit/domain/error.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/commands/error.ts src/domain/error.ts test/unit/domain/exhaustiveness.ts test/unit/domain/error.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/domain/commands/error.ts src/domain/error.ts test/unit/domain/exhaustiveness.ts test/unit/domain/error.test.ts
```

### Commit

`feat(mv): add the MV_SOURCE_CONFLICTED refusal code`

## Part C1b.4 — refuse a conflicted mv source and keep every stage mv and submodule add rewrite

### Context

Last part of commit 1b; carries its `!` (D-3, R-1459: `mv` of an unmerged source returned and
now throws). Needs C1b.1, C1b.2 (the files and fixtures), C1b.3 (the code).

Files (6):

- `src/application/commands/mv.ts` (748 lines):
  - `IndexAsRead` (333) `{ byPath: Map<IndexPathKey, IndexEntry>; indexMtime }` and
    `readIndexMap` (340: keys every entry by path, so the last stage wins) become
    `readIndexForMove`, returning `read` (the entries as read), `byPath` over the stage-0
    entries only, and the unmerged paths (design: `unmerged: ReadonlySet<IndexPathKey>`; a
    `ReadonlyMap<IndexPathKey, IndexEntry>` to the path's first read entry is allowed when a
    member must be named or repathed).
  - `classifySource(byPath, source)` (576) takes the unmerged paths too: an exact unmerged key
    is a `file`; a directory's members include its unmerged paths, so neither is untracked
    (git's "not under version control" does not fire).
  - `validateMove` (457): after `sourceExistsOnDisk` (467) and the into-self test (472), before
    `refuseDestination` (473): a file source that is unmerged → `{ skip: 'conflicted' }`; a
    directory holding an unmerged member → without `skipErrors`, `{ skip: 'conflicted', source:
    member.path, target: repath(member, source, target) }` (git names the member: `fatal:
    conflicted, source=other/o2, destination=other2/o2`, re-run while planning); with
    `skipErrors`, the unmerged members join `retained` beside the lossy members (not
    `entries`), so the directory renames on disk and their stages stay at the old path (git's
    `-k` arm, copied under D-4; re-run while planning: other2/o2 on disk, `1/2/3 other/o2` in the
    index).
  - `MvSkipReason` (100) gains `| 'conflicted'`; `PlanSkipReason` follows; `refusal` (710) gains
    `case 'conflicted': return mvSourceConflicted(source, target);`.
  - `executePlan` (231): line 249 `lock.commit(Array.from(byPath.values()), 'update', {…})`
    becomes `lock.commit(rewriteStageZero(index.read, () => Array.from(byPath.values())),
    'update', {…})`, still only when `moves.length > 0` (R-1270).
  - `destinationFree` (623) tests `byPath.has(keyOfPath(target))`: with `byPath` stage-0 only, an
    unmerged destination would read as free. Keep today's refusal: also test the unmerged
    paths (GUARD row below). `removeAbandonedSources` (320) calls `classifySource`: pass the
    unmerged paths too.
- `test/unit/application/commands/mv.test.ts` (2,957 lines) — helpers `seedAndStage` (25),
  `expectError` (55), `indexEntry` (38); seed unmerged entries through `acquireIndexLock` +
  `lock.commit` as `markSkipWorktree` (44) does, or with `seedIndex` from
  test/unit/application/commands/add-index-fixtures.ts:51 plus `seedRepo` work-tree files.
- `src/application/commands/submodule.ts` — `stageSubmodule` (642): line 657 `new
  Map<IndexPathKey, IndexEntry>(index.entries.map((e) => [indexPathKey(e), e]))` builds from
  `index.entries.filter(isStageZero)`; line 675 `lock.commit([...entries.values()], 'update')`
  becomes `lock.commit(rewriteStageZero(index.entries, () => [...entries.values()]), 'update')`.
  `indexEntryFromStat` (src/application/primitives/internal/index-entry-from-stat.ts:38) builds
  the two new entries (G1-1 typing).
- `test/unit/application/commands/submodule-add.test.ts` (416 lines) — `seedSuper` (48) commits
  the index through `acquireIndexLock` with the local `indexEntry(path, id)` builder
  (STAGE0_FLAGS); `SUB_URL`, `submoduleAdd(ctx, { url: SUB_URL, path: 'libs/sub' })` (95).
- `test/integration/unmerged-index-writers-interop.test.ts` — add 9 rows.
- `test/integration/pending-marker-policy-interop.test.ts` — add 2 rows.

**Public: yes.** `MvSkipReason` gains `'conflicted'` (an exported type); `mv` starts throwing
`MV_SOURCE_CONFLICTED` (C1b.3 holds the code's gates). Gates: reports/api.json regenerated by
the session before the push; documentation phase: docs/use/commands/mv.md (the `MvSkipReason`
block, line 36, and the refusal list, line 133). No barrel change (the type is already exported).

Interop rows (writers file, each refreshed in both twins as C1b.2's rows; **red** today):
st × `mv keep keep2` (`repo.mv(['keep'], 'keep2', {})`; `MvOptions` mv.ts:82); sts ×
`mv keep keep2`; stx × `mv keep keep2`; st × `mv dir dir2`; st × `mv c c2` (git rc 128 `fatal:
conflicted, source=c, destination=c2` ⇔ `MV_SOURCE_CONFLICTED { source: 'c', destination:
'c2' }`, re-run while planning); stx × `mv other other2` (⇔ `{ source: 'other/o2',
destination: 'other2/o2' }`); st × `mv -k c c2` (`{ skipErrors: true }`; git rc 0, nothing
moved); stx × `mv -k other other2` (git rc 0, directory renamed, stages left); st ×
`submodule add` — git `-c protocol.file.allow=always submodule add -q <peerPath> sub`; tsgit
`open({ cwd: tsDir, transport: backendTransport(peerRoot), allowInsecureHttp: true, config: {
allowInsecure: true, allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] } })`
then `repo.submodule.add({ url: PEER_URL, path: 'sub' })` (`SubmoduleAddOptions`
submodule.ts:567; `OpenNodeRepositoryOptions` src/index.node.ts:67, `transport`/`config`
src/repository.ts:192-194); .gitmodules compared with the peer URL and path normalised to one
token. For a refusal row the parsed git `source=`/`destination=` pair must equal tsgit's
`.data`.

Policy rows (flat seed, no refresh; **red** today): st, am × `mv keep keep2`.

### TDD steps

1. Add the 9 writer rows and the 2 policy rows. Run. **RED**: the 8 mv rows on `ls-files -s -v`
   (only stage 3 kept, or `c2`/`other2/o2` at stage 3) or on the verdict (`mv c c2` and `mv
   other other2` return today); the submodule row on `ls-files` (only `3 c`). Otherwise blocker.
2. **RED** — mv.test.ts: (a) "Given an unmerged `c` beside a clean `keep`, When mv renames
   `keep`, Then `c`'s three stages stay" (today only stage 3); (b) "Given an unmerged source,
   When mv, Then MV_SOURCE_CONFLICTED with source and destination" (today it moves); (c) the same
   with `skipErrors` → `skipped: [{ source: 'c', reason: 'conflicted' }]`, nothing moved; (d)
   "Given a directory holding an unmerged member and a clean one, When mv without skipErrors,
   Then MV_SOURCE_CONFLICTED naming the member"; (e) the same directory with `skipErrors` → the
   directory renamed on disk, the clean member's entry moved, the unmerged member's stages at
   the old path. **GUARD** (f): "Given an unmerged destination, When mv a clean file onto it,
   Then MV_DESTINATION_EXISTS" (today's refusal, which must stay).
3. **GREEN** — the mv changes. Step 2 rows and the 8 mv interop rows and 2 policy rows pass.
4. **RED** — submodule-add.test.ts: "Given an unmerged `c` in the superproject index, When
   submodule add stages, Then `c`'s three stages stay" (today only stage 3). **GUARD**: "Given
   `.gitmodules` at stages 1, 2, 3, When submodule add stages, Then the new stage-0 `.gitmodules`
   alone remains" (today's path-keyed map already collapses it).
5. **GREEN** — `stageSubmodule`. The submodule interop row passes.
6. **REFACTOR** — keep each touched function under 20 lines; extract the conflicted test of
   `validateMove` into a named helper if it grows the function.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/submodule-add.test.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts test/integration/mv-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/submodule.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/submodule-add.test.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/mv.ts src/application/commands/submodule.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/submodule-add.test.ts test/integration/unmerged-index-writers-interop.test.ts test/integration/pending-marker-policy-interop.test.ts
```

Before committing, re-run every `mv*`, `sparse-checkout*` and `submodule*` suite, unit and
interop (design: a red there is a blocker, not a reorder).

### Commit

`fix(mv)!: refuse a conflicted source and keep every stage mv or submodule add rewrites, as git does`

## Part C1c — report the unmerged paths a sparse-checkout verb leaves

### Context

Lands commit 1c (R-1460). Needs C1b.2 (only it leaves an unmerged path in place to report).

Files (5):

- `src/application/commands/internal/apply-sparse-checkout.ts` — `ApplySparseCheckoutResult`
  (47) gains `readonly unmerged?: ReadonlyArray<FilePath>`; `applySparseCheckout` returns it as
  every distinct path of the index's non-stage-0 entries, in index order, present only when
  non-empty: `...(unmerged.length > 0 ? { unmerged } : {})` (`exactOptionalPropertyTypes`).
  git warns for every unmerged path, inside or outside the patterns, for every verb (re-run
  while planning: `disable` over st warns `c`).
- `src/application/commands/sparse-checkout.ts` — `SparseCheckoutAppliedResult` (49) gains
  `readonly unmerged?: ReadonlyArray<FilePath>` with a doc comment ("the unmerged paths left
  despite the patterns; absent when none"); `toApplied` (268) copies it only when present.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts` (local `seedIndex` line 49)
- `test/integration/unmerged-index-writers-interop.test.ts` — the 9 sparse rows of C1b.2 gain
  `expect(result.unmerged ?? []).toEqual(sparseWarning(git.stderr))` (the fixtures' parser; st
  and sts rows list `c`, stx rows list `other/o2`). No new row.

**Public: yes, additive** (D-6: `feat`, no `!`). Gates: `SparseCheckoutAppliedResult` is already
exported, so no barrel edit; reports/api.json regenerated by the session before the push;
documentation phase: docs/use/commands/sparse-checkout.md (the result shape). Grep test/ for a
type-level snapshot of `SparseCheckoutAppliedResult` (expect-type) and update it here if one
exists.

### TDD steps

1. Add the assertion to the 9 rows. **RED**: each fails, `[]` where git lists the path.
2. **RED** — apply-sparse-checkout.test.ts: "Given an unmerged path inside and one outside the
   patterns, When applySparseCheckout, Then `unmerged` names both, in index order"; "Given no
   unmerged entry, Then the result has no `unmerged` key" (`expect('unmerged' in result)
   .toBe(false)`). sparse-checkout.test.ts: the same pair through `sparseCheckoutSet` and
   `sparseCheckoutDisable` (both `toApplied` branches). The first rows fail (no field); the
   absent-key rows are GUARDs (green today).
3. **GREEN** — the field in both results.
4. **REFACTOR** — none.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/unmerged-index-writers-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/unmerged-index-writers-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/unmerged-index-writers-interop.test.ts
```

### Commit

`feat(sparse-checkout): report the unmerged paths a sparse-checkout verb leaves despite the patterns`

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

Consumer `rebase -r, at a merge`: the harness's `recreated` build gives `topic` the tree
`{keep, z/keep, resolved}` only, so no mode could set a disagreement; its build is
therefore local (the fixture is shaped to express the rows, not to step around a
divergence), `recreated` with `topic` also carrying the base's `.gitattributes` — wrap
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
  rdc × `rebase -r, at a merge` × an ignored file row, which needs this part's write-back:
  remove the filter part 2 put there, nothing else.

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

## Part C5.1 — share real git's stat observables and a wide drifted scratch

### Context

Test infrastructure for commit 5 (design "The folded start refresh", R-1439, R-1438, R-1443). No
`src/` delta. Lands its own `test(...)` commit, before the fix parts C5.2 and C5.3. It exists
because commit 5 would otherwise touch 12 files; the split follows the sizing rule "test infra
with no `src/` delta lands first".

Files (2):

- `test/integration/stat-observables.ts`: new shared interop fixture (R-1439: "the stat
  comparison helper becomes a shared fixture"). Commit 5 creates it. Commit 8
  (merge-conflict-stop-stat-interop.test.ts, R-1433) imports it later, unchanged. Its users:
  start-refresh-interop.test.ts (commits 5, 5a, 5b, 5c, 5e, 8) and the stat file of commit 8.
- `test/bench/support/write-scratch.ts`: add the start-refresh bench scratch and the settled copy
  pool. Three bench files use them: cherry-pick.bench.ts (C5.2), merge.bench.ts (C5.3) and
  reset.bench.ts (C5b).

**stat-observables.ts, the exact shape** (the design's helper, Test strategy, "The stat fold
rows"). It never compares raw stat fields: two copies share no inode or ctime. Every value comes
from real git run on a tool's result:

```ts
/** What stat data makes observable, never the raw fields: two copies share no inode or ctime. */
export interface StatObservables {
  /** Per index entry `<path> <stage>`: which of ctime, mtime, dev, ino, size are zero. */
  readonly zeroes: Readonly<Record<string, string>>;
  /** `git diff-files --name-only` on the result as it stands (reads the index, writes nothing). */
  readonly dirty: string;
  /** On a throwaway copy: `update-index -q --refresh`, then `diff-files --name-only`. */
  readonly refreshed: string;
}
export const statObservables = (dir: string): StatObservables => ({
  zeroes: zeroFieldsPerEntry(git(dir, 'ls-files', '--debug', '-s')),
  dirty: git(dir, 'diff-files', '--name-only'),
  refreshed: onCopy(dir, (copy) => {
    tryRunGit(copy, ['update-index', '-q', '--refresh']); // exits 1 when an entry needs an update
    return git(copy, 'diff-files', '--name-only');
  }),
});
```

- `zeroFieldsPerEntry(debug: string): Record<string, string>` parses `ls-files --debug -s`. Each
  entry is one header line `<mode> <oid> <stage>\t<path>` followed by indented lines
  `  ctime: <s>:<ns>`, `  mtime: <s>:<ns>`, `  dev: <n>\tino: <n>`, `  uid: <n>\tgid: <n>`,
  `  size: <n>\tflags: <hex>`. It maps `` `${path} ${stage}` `` to the space-joined names, in that
  order, of the fields that are zero (`ctime` when both its parts are 0, the same for `mtime`).
  It returns `''` when none is zero. Check the exact line shape once with git 2.56.1 on any repo
  before writing the parser. Keep each function under 20 lines.
- `onCopy<T>(dir, run: (copy: string) => T): T` copies `dir` to a `mkdtempSync` sibling with
  `cpSync(dir, copy, { recursive: true })`, runs `run(copy)`, and removes the copy in a
  `finally` block. The result under test is never refreshed in place.
- `git`, `tryRunGit` and `GIT_AVAILABLE` come from test/integration/interop-helpers.ts (`git`
  line 352, `tryRunGit` line 466; both scrub `GIT_*`). Check what `tryRunGit` takes and returns
  before using it.
- The module is a fixture: no `@proves` header and no test of its own, like
  test/integration/merge-twin-fixtures.ts. Kebab-case name, checked with cspell ("stat
  observables": 0 issues).

**write-scratch.ts additions** (the file today: `newScratch` line 49, `commitAll`,
`buildWideCommitScratch(directories, filesPerDirectory)` line 376, `wideFilePath` line 340,
`SCRATCH_AUTHOR` line 25, `ScratchRepo` line 32). The pool follows
test/bench/checkout.bench.ts lines 126-163 (`POOL_SIZE`, `openPoolCopy` through
`copyFixtureToScratch` from test/bench/support/fixture-scratch.ts line 57, which keeps timestamps
but not inode or ctime):

- `export const START_REFRESH_FILES = 3_000;` and `buildStartRefreshScratch(): Promise<ScratchRepo>`:
  - `buildWideCommitScratch(750, 4)` gives 3,000 files.
  - Add `keep` = "k\n", `c` = "c\n" and `t` = "t\n" in the same `seed` commit, so the history
    is: write the three files, then `commitAll(scratch, 'base')` on top of the wide seed. Branch
    `base` marks that commit.
  - Branch `u3` from `base`: `t` = "t3\n", committed as `u3`.
  - `main` = `base` + `later` (`c` = "later\n").
  - Branch `ff` from `main` adds `f` = "f\n".
  - HEAD is left on `main`. Use `repo.branch.create`, `repo.checkout`, `repo.add` and
    `repo.commit` with `SCRATCH_AUTHOR`, as `commitTipBranch` does.
  - That is about 3,004 index entries, the size of the design's counting fixture (3,006).
- `export interface SettledPool { readonly next: () => ScratchRepo; readonly teardown: () => void }`
  and `buildSettledPool(source: ScratchRepo, size: number, shape: PoolShape): Promise<SettledPool>`
  with `type PoolShape = 'drifted' | 'flagged'` (a named union, not a boolean). For each copy:
  1. `copyFixtureToScratch(source.cwd)` and `openRepository({ cwd })`.
  2. Once for the whole pool, after every copy exists: wait `SETTLE_DELAY_MS = 1_100` (the
     status.bench.ts constant, line 37), so the refresh write is not skipped as racily clean.
  3. Settle each copy with `await repo.status()`: it refreshes and writes the stat back, so no
     entry is drifted.
  4. `'flagged'` only: set `assumeValid: true` on every entry. Follow `flagF` in
     test/unit/application/commands/internal/refresh-index.test.ts lines 50-60:
     `acquireIndexLock(repo.ctx)` from src/application/primitives/internal/index-lock.js, then
     `readIndex`, then `lock.commit(entries.map(withAssumeValid), 'update')`, then `release`.
     A refresh then skips every entry without an `lstat` (`isTrusted`,
     src/application/primitives/compare-working-tree-entry.ts line 368). Check `repo.ctx`
     exists on `Repository` (merge.bench.ts uses `tips.scratch.repo.ctx`).
  5. `utimes(join(cwd, 'keep'), KEEP_TOUCHED, KEEP_TOUCHED)` with
     `KEEP_TOUCHED = new Date('2020-01-01T00:00:00Z')`: same bytes, drifted stat, as the probe's
     `touch -t 202001010000 keep`.

  `next()` throws `'start-refresh pool exhausted'` when it runs out (checkout.bench.ts line
  158). `teardown()` disposes every copy and is idempotent.

Public surface: none. No `src/` delta, no barrel, no reports/api.json.

### TDD steps

No feature behaviour, so no RED. Fixture code is checked by the parts that use it.

1. GUARD (type and lint): write both modules, then run `npm run check:types` and biome on them.
   They pass because nothing imports them yet and the code is typed.
2. GUARD (one-off smoke, not committed): in a scratch vitest file under the scratchpad (never in
   the worktree), call `statObservables` on a `mktemp -d` repo. Seed a file, `touch` it after an
   `update-index --refresh`, and check that `dirty` lists it, `refreshed` does not, and
   `zeroes[<path> 0]` is `''`. Then call `buildStartRefreshScratch()` and
   `buildSettledPool(…, 2, 'flagged')`, and check that `git ls-files -v` on one copy prints only
   lowercase tags and `git diff-files --name-only` prints exactly `keep`. If a check fails, fix
   the fixture before committing. The smoke file is deleted.

### Gate

```bash
npm run check:types \
  && ./node_modules/.bin/biome check test/integration/stat-observables.ts test/bench/support/write-scratch.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/stat-observables.ts test/bench/support/write-scratch.ts
```

### Commit

`test(merge): share real git's stat observables and a wide drifted scratch`

## Part C5.2 — refresh the index when a cherry-pick or a revert starts

### Context

Lands the cherry-pick and revert half of design commit 5 (design "The folded start refresh";
R-1435, R-1436, R-1438, R-1439), red first. C5.3 lands the merge half. C5.1 is in.
**Commit 2 has moved `updateIndexIfAble` into refresh-index.ts.** Read the file as it stands
now; the line numbers below are from before commit 2.

Files (6):

- `src/application/commands/internal/refresh-index.ts`: add `refreshIndexIfChanged` and
  `commitIfRefreshed` (R-1436).
- `src/application/commands/internal/replay-sequence.ts`: one call in `openReplayRun`.
- `test/unit/application/commands/internal/refresh-index.test.ts`: unit rows.
- `test/unit/application/commands/internal/replay-sequence.test.ts`: unit rows.
- `test/integration/start-refresh-interop.test.ts`: new file (R-1439), with the 15 cherry-pick and
  revert rows of commit 5.
- `test/bench/cherry-pick.bench.ts`: new, the clean cherry-pick bench pair (R-1438).

**refresh-index.ts today** (46 lines before commit 2): `QUIET_SCAN`, `RefreshedIndex`
(`currentIndex`, `refreshed`, `verified`), `refreshedIndex(ctx, index)` line 22,
`refreshAndWriteIndex(ctx)` line 35 (pool, then `acquireIndexLock`, then read, refresh, `commit`
and `rejectUnmergedIndex`), plus `updateIndexIfAble(lock | undefined, index, refreshed, verified)`
since commit 2. Lock API in src/application/primitives/internal/index-lock.ts:
`acquireOptionalIndexLock(ctx)` (line 142) resolves `undefined` when `index.lock` exists or
cannot be made; its `reportDegrade` logs today's refresh-skipped warning through `ctx.logger`.
`lock.commitRefresh(read, refreshed, verified): Promise<boolean>` (line 87) writes only the
refreshed stat data, **and releases the lock itself** (`commitRefreshed` line 447 calls
`releaseLock` on every path). `lock.release()` is idempotent (line 69).

**Target** (internal exports, not in a barrel, not in reports/api.json, no new error code):

```ts
/** git's `read_and_refresh_cache` (`SKIP_IF_UNCHANGED`): write the refreshed index only when an entry was refreshed; a held lock skips the write. */
export const refreshIndexIfChanged = (ctx: Context): Promise<void> =>
  withFilterProcessPool(ctx, async () => {
    const lock = await acquireOptionalIndexLock(ctx);
    if (lock === undefined) return;
    try {
      const index = await readIndex(ctx);
      await commitIfRefreshed(lock, index, await refreshedIndex(ctx, index));
    } finally {
      await lock.release();
    }
  });

/** The write half, shared with the merge snapshot, which already holds the lock and the scan. */
export const commitIfRefreshed = async (
  lock: IndexLock,
  index: GitIndex,
  scan: Pick<RefreshedIndex, 'refreshed' | 'verified'>,
): Promise<void> => {
  if (scan.refreshed.length === 0) return;
  await lock.commitRefresh(index, scan.refreshed, scan.verified);
};
```

There is deliberately no racy test, unlike `updateIndexIfAble`. git's `SKIP_IF_UNCHANGED` writes
nothing for a racy entry alone (pinned twice by probe; R-1436 refused reusing the status
helper). `scanTrackedEntries` reads only stage-0 entries, so an unmerged index keeps its stages
(`commitRefresh` rewrites stat data only).

**replay-sequence.ts `openReplayRun`** (line 136 today). The order is: `requireWorkTree`, then
`assertNoPendingOperation(ctx)` (line 142), then `assertEverySourceLoadable`, then the detached
refusal (line 146), then `resolveHeadCommit`, then `resolveSequencerRevisions` (line 148), then
`return`. Add `await refreshIndexIfChanged(ctx);` right after `resolveSequencerRevisions`. git's
`setup_revisions` dies on a bad revision before the refresh, so a bad revision writes nothing;
every later refusal (`assertIndexAcceptsRun`, a merge commit with no mainline) comes after it.
Import `refreshIndexIfChanged` from ./refresh-index.js. Callers: `cherryPickRun`
(src/application/commands/cherry-pick.ts line 313) and `revertRun` (revert.ts line 278), only.

**Unit suites:**

- refresh-index.test.ts (180 lines). Helpers: `committedRepo()` (fake `Date` at `T0`, commits
  `f` = "v1\n"), `write`, `entryF`, `flagF(ctx, flags)` (rewrites the index under the lock),
  `touchF(ctx)` (clock to `T0 + 10 s`, rewrites `f` with the same bytes), and `afterEach`
  restoring real timers. Read the index file's bytes with
  `ctx.fs.read(`${ctx.layout.gitDir}/index`)` and its mtime with
  `(await ctx.fs.lstat(...)).mtimeMs`. Re-read entries with `readIndex` after
  `invalidateIndexCache` if the suite needs it (see how the existing rows re-read).
- replay-sequence.test.ts (136 lines). It imports `vi`. `ReplayCommand` stand-in, as at line 51:
  `const COMMAND = { operation: 'cherry-pick', todoCommand: 'pick', detachedRefusal: 'cherry-pick' } as ReplayCommand;`
  (`openReplayRun` reads only `operation` and `detachedRefusal`). Seed: memory context, `init`,
  `add` and `commit` of `f` under fake `Date` (copy the refresh-index.test.ts helpers locally),
  then `touchF`. Call `openReplayRun(ctx, COMMAND, ['HEAD'])`.

**Interop file `test/integration/start-refresh-interop.test.ts`** (new; commits 5a, 5b, 5c, 5e
and 8 extend it later). Header:

```
/**
 * Cross-tool interop — a merge, a cherry-pick and a revert refresh the index stat data when they
 * start and write it back as git does; a pick over unmerged files and a mixed reset meet the same
 * refresh.
 *
 * @proves
 *   surface:        merge, cherryPick, revert, pull, submodule, reset
 *   bucket:         cross-tool-interop
 *   unique:         a merge, a cherry-pick and a revert leave the index stat data git's start refresh leaves
 *   interopSurface: merge
 */
```

Structure. Follow test/integration/sequencer-range-order-interop.test.ts lines 1-90 and its row
helpers:

- A module root from `mkdtempSync` in `beforeAll`, removed in `afterAll`.
- `describe.skipIf(!GIT_AVAILABLE)('…', { timeout: 60_000 }, …)` with `describe.each(ROWS)`.
- **Seed** (the probe's; recover it from the design's Test strategy paragraph "The start-refresh
  rows"). Built once per state name and cached in a `Map`. Run `git` in the seed dir with
  `user.name a`, `user.email a@a`, `merge.conflictStyle merge` and `core.editor true` in the repo
  config:
  - `keep` = "k\n", `m` = "1\n2\n3\n4\n5\n", `c` = "c\n", `t` = "t\n", `d` = "d\n"; `add .`,
    commit `base`, branch `base`.
  - Branch `u`: `c` = "theirs\n", `m` = "1\n2\n3\n4\n5u\n", `n` = "n\n", commit `theirs`.
  - Branch `u2` from `base`: `o2` = "o2\n".
  - Branch `u3` from `base`: `t` = "t3\n".
  - `main`: `c` = "ours\n", `m` = "1o\n2\n3\n4\n5\n" (commit `ours`), then `c` = "later\n"
    (commit `later`).
  - Branch `ff` from `main`: `f` = "f\n".
  - Check out `main`.
- **Per row:**
  1. `cpSync(seed, peer, { recursive: true })` and `cpSync(seed, ours, { recursive: true })`.
  2. In both, `tryRunGit(dir, ['update-index', '-q', '--refresh'])`, then
     `utimesSync(join(dir, 'keep'), KEEP_TOUCHED, KEEP_TOUCHED)` with
     `KEEP_TOUCHED = new Date('2020-01-01T00:00:00Z')`.
  3. The row's `afterCopy(dir)` hook, applied to both dirs (a dirty `c`, an untracked `f`, an
     empty .git/index.lock).
  4. Run git in `peer` with `tryRunGitWithExit` (exit code and stderr).
  5. Run tsgit in `ours` through `openRepository({ cwd: ours, ...row.open?.(ours) })`. Map the
     result to `result.kind`, or catch to `(error as TsgitError).data`, then `dispose`.
- **Comparison, in this order** (a later step may refresh):
  1. `statObservables(peer)` against `statObservables(ours)`, from C5.1's fixture.
  2. Every work-tree file (bytes) outside `.git`.
  3. `git ls-files -s -v`.
  4. The state files present: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `MERGE_MSG`,
     `MERGE_MODE`, `SQUASH_MSG`, `AUTO_MERGE`, `ORIG_HEAD`, and the `sequencer/` file list, each
     compared by content. A new commit's id differs between the tools (the committer date is
     now), so ids are not compared: compare `git rev-parse HEAD^{tree}`,
     `git rev-list --count HEAD`, `git log -1 --format=%an%n%ae%n%at%n%B` and the parent trees.
  5. `index.lock` presence.
  6. The verdict: git's exit code against the row's expected `[exitCode, kindOrCode]`, and
     tsgit's kind or `.data`.

Typed calls: `CherryPickRunInput` (cherry-pick.ts line 76: `commits`, `recordOrigin?`,
`allowEmpty?`, `noCommit?`), `RevertRunInput` (revert.ts line 80: `commits`, `noCommit?`), and
`repo.cherryPick.continue()`, `.abort()` and `.skip()` (check each facade name in
src/repository.ts; the revert namespace is the same).

**The 15 rows of this part** (from the design's start-refresh table; the stopped states are
prepared with real git in the seed, before the copy):

| Row | git | tsgit | Expected verdict | Before GREEN |
|---|---|---|---|---|
| cherry-pick, clean | `cherry-pick u3` | `cherryPick.run({ commits: ['u3'] })` | `[0, 'picked']` | RED |
| cherry-pick, conflict | `cherry-pick u` | `commits: ['u']` | `[1, 'conflict']` | RED |
| cherry-pick refused over a dirty `c` (`afterCopy`: `c` = "dirty\n") | `cherry-pick u` | `commits: ['u']` | git 128; tsgit `{ code: 'WORKING_TREE_DIRTY', localChanges: ['c'], untracked: [] }` | RED |
| cherry-pick of a merge commit, no mainline (seed: `checkout -b mc base`, `merge --no-ff --no-edit u2`, `checkout main`) | `cherry-pick mc` | `commits: ['mc']` | git 128; tsgit `{ code: 'CHERRY_PICK_MERGE_NO_MAINLINE', commit: <mc id> }` | RED |
| revert, clean | `revert --no-edit HEAD` | `revert.run({ commits: ['HEAD'] })` | `[0, 'reverted']` | RED |
| revert, conflict | `revert --no-edit HEAD~1` | `commits: ['HEAD~1']` | `[1, 'conflict']` | RED |
| revert refused over a dirty `c` | `revert --no-edit HEAD` | `commits: ['HEAD']` | git 128; `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }` | RED |
| cherry-pick, `index.lock` held | `cherry-pick u` | `commits: ['u']` | git 128; `{ code: 'RESOURCE_LOCKED', resource: 'index', … }`; the lock kept in both; `keep` still in `dirty` | GUARD: the optional lock skips the write, and today nothing writes |
| cherry-pick of a bad revision | `cherry-pick nosuch` | `commits: ['nosuch']` | git 128; `{ code: 'REF_NOT_FOUND', … }` | GUARD: fails if the refresh is placed before `resolveSequencerRevisions` |
| cherry-pick `--continue` (seed: `cherry-pick u` stopped, `c` = "resolved\n", `add c`) | `cherry-pick --continue` | `cherryPick.continue()` | `[0, …]` | GUARD: the commit refreshes in both tools today |
| cherry-pick `--abort` (seed: the stop) | `cherry-pick --abort` | `.abort()` | `[0, …]` | GUARD |
| cherry-pick `--skip` (seed: the stop) | `cherry-pick --skip` | `.skip()` | `[0, …]` | GUARD |
| revert `--continue` (seed: `revert --no-edit HEAD~1` stopped, `c` resolved and added) | `revert --continue` | `revert.continue()` | `[0, …]` | GUARD |
| revert `--abort` | `revert --abort` | `.abort()` | `[0, …]` | GUARD |
| revert `--skip` | `revert --skip` | `.skip()` | `[0, …]` | GUARD |

The RED reason for all 7: `dirty` (and `refreshed` where it differs) lists `keep` on tsgit's
result and not on git's, because tsgit never refreshes. For the refused rows git writes the
refresh before it refuses (design table). Confirm each GUARD's tsgit result kind on its first run
and pin it. If a RED row passes, fails on anything but `keep` in the stat observables, or a GUARD
fails, stop: that is a blocker.

**Bench `test/bench/cherry-pick.bench.ts`** (new; written to Decision candidate G2-1,
recommendation A). Copy the doc-header style of test/bench/merge.bench.ts lines 1-8 and 141-160.
There is no tooling gate: the gate is recorded in the header and checked by hand, as
status.bench.ts lines 11-21 do. Uses `benchScenario` and `prepared` from ./support/bench-dsl.js,
`{ fixedIterations: { warmup: 2, measured: 10 } }`, and one `buildSettledPool` per row with
`POOL_SIZE = 12` (each sample burns one copy, so nothing is restored):

- **new work:** `copy.repo.cherryPick.run({ commits: ['u3'] })` on a `'drifted'` copy (one
  refresh).
- **floor twin:** the same call on a `'flagged'` copy. Every entry is assume-unchanged, so the
  refresh skips each one with no `lstat`: today's command. Then one bare
  `lstat(join(cwd, entry.path))` per stage-0 entry of that copy's index (read once in pool setup,
  outside the timed body), all awaited.
- **defect twin:** the new work, then `refreshIndexIfChanged(copy.repo.ctx)` a second time. A
  second pass is the defect the gate guards.

Titles: `'Given a 3,000-file repository whose keep file drifted'` with
`'When cherryPick.run() picks u3, Then measure tsgit alone (new work)'`, `… (floor twin)` and
`… (defect twin)`.

### TDD steps

One RED per function, each run red before its code.

1. RED (unit, `refreshIndexIfChanged`). Add to refresh-index.test.ts; each row fails at import,
   because refresh-index.js has no `refreshIndexIfChanged` export:
   - "Given f rewritten with the same bytes later" > "When the index is refreshed if changed" >
     "Then the index on disk carries f's new mtime" (`entryF(ctx).mtimeSeconds` grows).
   - "Given nothing drifted but an entry racy against the index mtime" (add `f2` at `T0` in a
     fresh repo, clock at `T0`) > "Then the index file is not rewritten" (bytes equal before and
     after; mtime unchanged).
   - "Given the index lock held" (`ctx.fs.writeExclusive(lockPath, new Uint8Array())` after
     `touchF`) > "Then it resolves, the index bytes are unchanged and index.lock still exists".
   - "Given an unmerged index (stages 1 to 3 of x) and f drifted" (append the three stage
     entries through `acquireIndexLock` and `commit`, as `flagF` does) > "Then f carries its new
     stat and x keeps its three stages".
2. RED (unit, `commitIfRefreshed`): "Given an empty refreshed list" > "When committed if
   refreshed with a held lock" > "Then index.lock still exists until the caller releases it".
   It fails at import, as above. Release the lock in the test after asserting.
3. GREEN: both helpers as in Context. Rerun steps 1 and 2: green.
4. RED (unit, `openReplayRun`) in replay-sequence.test.ts:
   - "Given f drifted and a resolvable revision" > "When the replay run opens" > "Then the index
     on disk carries f's new stat". Today it fails on the old `mtimeSeconds`: no refresh.
5. GUARD (unit, with step 4): "Given f drifted and an unknown revision" > "Then it refuses
   REF_NOT_FOUND and the index bytes are unchanged". Assert `.data.code` with try/catch. It
   passes today: nothing writes. After the GREEN it still passes, because the refresh comes after
   `resolveSequencerRevisions`.
6. RED (interop): write the file with the 15 rows. Run it: the 7 RED rows fail on `keep` in the
   stat observables and the 8 GUARDs pass.
7. GREEN: the one call in `openReplayRun`. Rerun steps 4 to 6: green.
8. GUARD: the whole of test/unit/application/commands/cherry-pick.test.ts, revert.test.ts and
   test/integration/cherry-pick-interop.test.ts, revert-interop.test.ts and
   sequencer-*-interop.test.ts pass unchanged.
9. Bench (after the GREEN, D-7). Write the three rows. Check the machine is quiet first (`uptime`
   load under 4, no foreign Stryker or vitest), then run
   `npx vitest bench --run --config vitest.bench.config.ts test/bench/cherry-pick.bench.ts` 9
   times. In the header, record: the new/floor and defect/floor mean ratios of each run, Node
   version, load average, and the gate, set between the highest new/floor and the lowest
   defect/floor ratio. If the ranges overlap, stop and report a blocker; never set a gate
   between overlapping ranges. Before the 9 runs, check that the floor copy's refresh skipped
   every entry: one floor copy's index read after the call still has `assumeValid` on every
   entry. If the pick drops the flags, stop and report.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/refresh-index.test.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/refresh-index.ts src/application/commands/internal/replay-sequence.ts test/unit/application/commands/internal/refresh-index.test.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/start-refresh-interop.test.ts test/bench/cherry-pick.bench.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/refresh-index.ts src/application/commands/internal/replay-sequence.ts test/unit/application/commands/internal/refresh-index.test.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/start-refresh-interop.test.ts test/bench/cherry-pick.bench.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
```

### Commit

`fix(cherry-pick): refresh the index stat data when a cherry-pick or a revert starts, as git does`

## Part C5.3 — refresh the index when a merge starts

### Context

Lands the merge half of design commit 5 (R-1435, R-1437, R-1438), red first. C5.1 and C5.2 are
in: `refreshIndexIfChanged` and `commitIfRefreshed` exist in refresh-index.ts, and
start-refresh-interop.test.ts exists with its seed, row runner and comparison.

Files (6):

- `src/application/commands/stash.ts`: `classifyEntry` keeps the refreshed entry, and
  `snapshotLocalChanges` writes it (R-1437).
- `src/application/commands/internal/merge-worktree-write.ts`: `attemptNonConflictTree` gains
  `basis`.
- `src/application/commands/merge.ts`: `MergeWrite.basis`, passed by the fast-forward and the
  fast-forward squash.
- `test/unit/application/commands/merge.test.ts`: unit rows.
- `test/integration/start-refresh-interop.test.ts`: add the 15 merge rows of commit 5.
- `test/bench/merge.bench.ts`: add the fast-forward bench pair (R-1438).

**stash.ts today:**

- `interface IndexedEntry { kind: 'indexed'; entry; state: SnapshotState }` (line 299).
- `classifyEntry(ctx, entry, scope)` (line 364). The stage≠0 skip and the skip-worktree, gitlink
  and beyond-symlink arms return early. At line 383,
  `const comparison = await compareAndRefresh(ctx, entry, comparisonScope);` returns
  `RefreshedComparison { delta, refreshed?, directoryInPlace? }`
  (src/application/primitives/compare-working-tree-entry.ts line 219), and `refreshed` is dropped
  there.
- `interface LocalChanges` (line 598) holds `indexEntries` but not the `GitIndex`.
- `findLocalChanges(ctx, opts, base)` (line 647) reads `const index = await readIndex(ctx)`.
- `snapshotLocalChanges(ctx, workDir, identities)` (line 843, exported, one caller
  `snapshotBeforeStrategies` merge.ts line 764):

  ```ts
  const lock = await acquireIndexLock(ctx);
  try {
    const found = await findLocalChanges(ctx, {}, base);
    if (!hasLocalChanges(found)) return undefined;
    return (await createStashCommits(ctx, workDir, { base, found, opts: {}, identities })).stash;
  } finally { await lock.release(); }
  ```

**stash.ts target:**

- `IndexedEntry` gains `readonly refreshed?: IndexEntry`. `classifyEntry` spreads it in when
  `comparison.refreshed` is defined. Use `exactOptionalPropertyTypes`-safe spreading; check
  tsconfig.
- `LocalChanges` gains `readonly index: GitIndex`, which `findLocalChanges` returns.
- `snapshotLocalChanges` writes the refresh **on both branches**. The design's sketch writes only
  after `createStashCommits`. That misses the commonest cell: only `keep` drifted, nothing dirty,
  so `hasLocalChanges` is false. The designer's spike (patch in the r1435 scratch dir) writes on
  both branches, and its 49 matching cells depend on it:

  ```ts
  const found = await findLocalChanges(ctx, {}, base);
  const stash = hasLocalChanges(found)
    ? (await createStashCommits(ctx, workDir, { base, found, opts: {}, identities })).stash
    : undefined;
  await commitIfRefreshed(lock, found.index, { refreshed: refreshedOf(found.tracked), verified: verifiedOf(found.tracked) });
  return stash;
  ```

  - `refreshedOf(tracked)` collects each `IndexedEntry.refreshed`.
  - `verifiedOf(tracked): IsVerified` (type from
    src/application/primitives/internal/smudge-racily-clean.ts line 22) is true for the path of
    an `IndexedEntry` whose `state === 'unchanged'`. Key it as
    `verifiedBy` (src/application/primitives/internal/scan-tracked-entries.ts line 122) keys its
    map. Check which path form `writeRefreshed` (index-lock.ts line ~393) passes to `verified`,
    and match it.
  - `commitIfRefreshed` comes from ./internal/refresh-index.js. It releases the lock when it
    writes, and the `finally` block's `release` is then a no-op.
- `stash push` does not use `snapshotLocalChanges` (`refreshAndWriteIndex`, unchanged). The
  stash commits read the work tree, not the index stat, so writing after them is not observable.
- The Stryker comments at lines 366-368 stay as they are.

**merge-worktree-write.ts `attemptNonConflictTree(ctx, targetTree, headTree, hidden = 'leave')`**
(line 82). It does `const currentIndex = await readIndex(ctx)` and passes `refreshedIndex: true`
to `materializeTreeJudging`, which is a claim with no refresh behind it. Target:

```ts
/** git's `checkout_fast_forward` refreshes the index in memory before its two-way write. */
export type IndexBasis = 'as-written' | 'refreshed';
export const attemptNonConflictTree = async (ctx, targetTree, headTree, hidden: HiddenDeletions = 'leave', basis: IndexBasis = 'as-written') => {
  const read = await readIndex(ctx);
  const currentIndex = basis === 'refreshed' ? (await refreshedIndex(ctx, read)).currentIndex : read;
  … // unchanged
};
```

Import `refreshedIndex` from ./refresh-index.js. Callers: merge.ts line 1205 and
src/application/commands/internal/octopus-worktree.ts line 118. The octopus caller keeps the
default: it reads the index the snapshot wrote.

**merge.ts:**

- `interface MergeWrite { target; head; hidden }` (line 1184) gains
  `readonly basis?: IndexBasis`, and `type MergeProduct = Pick<MergeWrite, 'target' | 'hidden'>`
  (line 1190) becomes `Pick<MergeWrite, 'target' | 'hidden' | 'basis'>`.
- `attemptMaterialiseAndApply` (line 1198) passes `trees.basis` as the fifth argument.
- `fastForward` (line 1159) passes `basis: 'refreshed'` in its `MergeWrite`.
- `fastForwardOrSquash`'s squash arm (line 733) passes
  `{ target, hidden: 'remove', basis: 'refreshed' }`.
- Every true-merge write keeps the default: it reads the index the snapshot wrote.
- `IndexBasis` and `attemptNonConflictTree` are internal, not public. No refusal, no error code
  and no exported type changes.

**Unit suite merge.test.ts** (9,442 lines). It imports `vi`, `createMemoryContext`, `add`,
`branchCreate`, `checkout`, `commit`, `init`, `readIndex`, `mergeRun`, `* as stashMod` (line 26)
and `author`. Fast-forward pattern: "Given an ancestor target that adds a file" (line 313). Add
one top-level `describe('merge start refresh', …)` with fake `Date` (`vi.useFakeTimers({ toFake: ['Date'] })`
and `setSystemTime(T0)` before the seed; `afterEach` restores real timers; drift = clock
`+10 s`, then rewrite the same bytes). For direct calls, import `attemptNonConflictTree` from
src/application/commands/internal/merge-worktree-write.js and use
`stashMod.snapshotLocalChanges(ctx, ctx.layout.workDir, { author, committer: author })`.

**Interop: the 15 merge rows added by this part** (same runner and comparison as C5.2):

| Row | git | tsgit (`MergeRunInput`, merge.ts line 167) | Verdict | Before GREEN |
|---|---|---|---|---|
| merge, fast-forward | `merge --no-edit ff` | `merge.run({ rev: 'ff' })` | `[0, 'fast-forward']` | RED |
| merge, clean | `merge --no-edit u3` | `{ rev: 'u3' }` | `[0, 'merge']` | RED |
| `--no-ff` of a fast-forwardable head | `merge --no-edit --no-ff ff` | `{ rev: 'ff', fastForward: 'never' }` | `[0, 'merge']` | RED |
| octopus, clean | `merge --no-edit u2 u3` | `{ rev: ['u2', 'u3'] }` | `[0, 'merge']` | RED |
| `--squash`, clean | `merge --squash u3` | `{ rev: 'u3', squash: true }` | `[0, 'squashed']` | RED |
| `--no-commit` | `merge --no-commit u3` | `{ rev: 'u3', commit: false }` | `[0, <kind>]` (pin on first run) | RED |
| pull merging, clean | the PULL shape of test/integration/rename-twin-fixtures.ts lines 233-282 | `repo.pull({ rebase: false })` | `[0, …]` | RED (predicted from `mergeRun`) |
| `submodule update --merge` | see below | `repo.submodule.update({ mode: 'merge' })` (`SubmoduleUpdateOptions`, submodule.ts line 809) | `[0, …]` | RED (predicted from `mergeRun` in the child) |
| "Already up to date" | `merge --no-edit base` | `{ rev: 'base' }` | `[0, 'up-to-date']`; `keep` stays in `dirty` in both | GUARD |
| fast-forward refused, `afterCopy`: untracked `f` = "untracked\n" | `merge --no-edit ff` | `{ rev: 'ff' }` | git 1; `{ code: 'WORKING_TREE_DIRTY', untracked: ['f'], … }`; `keep` stays listed | GUARD: fails if the refresh is written at the start of a fast-forward (git refreshes in memory only) |
| `--ff-only` refused | `merge --ff-only u3` | `{ rev: 'u3', fastForward: 'only' }` | git 128; `NON_FAST_FORWARD` | GUARD |
| merge, `index.lock` held | `merge --no-edit u3` | `{ rev: 'u3' }` | git 128; `RESOURCE_LOCKED`; the lock kept; `keep` listed | GUARD |
| `merge --abort` (seed: `merge --no-edit u` stopped) | `merge --abort` | `merge.abort()` | `[0, …]` | GUARD |
| `merge --continue` (seed: the stop, `c` resolved and added) | `merge --continue` | `merge.continue()` | `[0, …]` | GUARD |
| pull `--rebase` | the PULL shape, `--rebase` | `repo.pull({ rebase: true })` | `[0, …]` | GUARD (green since commit 4) |

- **Pull seed:** `git clone -q --bare . .git/pulled.git` in the seed, and the config
  `remote.origin.url=https://example.com/pulled.git`,
  `remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*`, `branch.main.remote=origin`,
  `branch.main.merge=refs/heads/u3`.
  - git runs `-c url..git/pulled.git.insteadOf=https://example.com/pulled.git pull --no-rebase --no-edit`.
  - tsgit opens with `{ transport: backendTransport(join(dir, '.git')), config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] } }`
    (`backendTransport` from test/integration/http-backend-transport.ts line 51).
  - The constants in rename-twin-fixtures.ts are private; copy the shape locally.
- **Submodule seed:**
  - Build the start-refresh seed as `child`.
  - In a `super` repo: `git -c protocol.file.allow=always submodule add <child path> sub`,
    then commit.
  - Point the gitlink at `u3`: `git update-index --cacheinfo 160000,<u3 id>,sub` and commit, so
    the child stays at `main`.
  - Copy the whole `super`. Refresh and touch `sub/keep` in each copy's child.
  - The stat observables, files and `ls-files` run in each copy's `sub` directory.
  - If tsgit cannot open or update this shape (relative URL, `protocol.file`), stop and report:
    it is a predicted row.

RED reason for the 8 rows: `keep` is in `dirty` on tsgit's result only (no refresh on any merge
path). GUARD rows: confirm each kind on the first run.

**Bench pair in merge.bench.ts** (Decision candidate G2-1, recommendation A). Same trio shape
as C5.2. Pool from `buildSettledPool(await buildStartRefreshScratch(), 12, shape)`:

- **new:** `repo.merge.run({ rev: 'ff', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR })` on
  a drifted copy.
- **floor:** the same on a flagged copy, plus one bare `lstat` per stage-0 entry.
- **defect:** the new work, then
  `refreshedIndex(repo.ctx, await readIndex(repo.ctx))` a second time (the in-memory pass the
  fast-forward makes).

Put them after the existing component rows with their own header comment (measured ratios, the
gate). The existing rows stay unchanged.

### TDD steps

One RED per function. The interop rows come first: every GREEN below turns some of them.

0. RED (interop): add the 15 rows and run them before any source change. The 8 RED rows fail
   on `keep` in the stat observables; the 7 GUARDs pass. They turn green step by step (the
   fast-forward row at step 4, the rest at step 7) and are rerun after each GREEN.
1. RED (unit, `attemptNonConflictTree`): "Given f drifted and a target tree that adds g" > "When
   the non-conflict tree is written with basis refreshed" > "Then the returned f entry carries
   its new stat". It fails on type-check or at runtime: the fifth parameter does not exist, and
   the entry keeps the old stat. GUARD beside it: "When written with the default basis" > "Then
   f keeps the stat as read".
2. GREEN: `IndexBasis` and `basis`.
3. RED (unit, through `mergeRun`): "Given f drifted and an ancestor target" > "When merge
   fast-forwards" > "Then the index on disk carries f's new stat". It fails today: the old stat.
   GUARD beside it: "When the fast-forward is refused over an untracked file in the way" > "Then
   the index on disk keeps f's drifted stat" (git refreshes in memory only; nothing writes
   today).
4. GREEN: `MergeWrite.basis`, `MergeProduct`, the hand-off and the two `'refreshed'` call sites.
5. RED (unit, `snapshotLocalChanges`):
   - "Given f drifted and g modified" > "When the snapshot is taken" > "Then it returns a stash
     id and the index on disk carries f's new stat" (today: the old stat).
   - "Given only f drifted" > "Then it returns undefined and the index on disk carries f's new
     stat" (today: the old stat; this row kills a write placed only after `createStashCommits`).
6. GUARD (with step 5): "Given nothing drifted and nothing racy" (clock moved past the index
   second) > "Then it returns undefined and the index bytes are unchanged". It passes today:
   nothing writes.
7. GREEN: `IndexedEntry.refreshed`, `LocalChanges.index`, `refreshedOf`, `verifiedOf` and the
   write on both branches.
8. Rerun the interop file: all 15 green.
9. GUARD: the whole of merge.test.ts, octopus-worktree.test.ts, stash*.test.ts, pull*.test.ts,
   and the merge, octopus, pull and stash interop files pass unchanged. The design's commit-plan
   note asks for this on commit 5: re-run the commits 9 to 12 rows' current files
   (test/integration/check-out-skipped-changes-interop.test.ts if it exists in the tree by then)
   and the autostash rows. A red there is a blocker, not a reorder.
10. Bench: as C5.2 step 9, for the fast-forward trio.

### Gate

```bash
npx vitest run test/unit/application/commands/merge.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/stash.ts src/application/commands/internal/merge-worktree-write.ts src/application/commands/merge.ts test/unit/application/commands/merge.test.ts test/integration/start-refresh-interop.test.ts test/bench/merge.bench.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/stash.ts src/application/commands/internal/merge-worktree-write.ts src/application/commands/merge.ts test/unit/application/commands/merge.test.ts test/integration/start-refresh-interop.test.ts test/bench/merge.bench.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/merge-octopus-interop.test.ts
```

### Commit

`fix(merge): refresh the index stat data when a merge starts, as git does`

## Part C5a — refuse a pick or a revert over unmerged files as git does

### Context

Design commit 5a (design "The folded unmerged-files refusal (R-1441, fold D)"; R-1441, R-1444,
R-1446), red first. C5.2 is in: `openReplayRun` calls `refreshIndexIfChanged(ctx)` after
`resolveSequencerRevisions`. Commit 5c (another part) later replaces this part's conditional
`except` list and `unmerged` gate. Write it as the design states it for 5a alone.

Files (5):

- `src/application/commands/internal/replay-sequence.ts`: the fix.
- `test/unit/application/commands/internal/replay-sequence.test.ts`: unit rows.
- `test/unit/application/commands/cherry-pick.test.ts` and
  `test/unit/application/commands/revert.test.ts`: one row each.
- `test/integration/start-refresh-interop.test.ts`: add 13 rows (Decision candidate G2-2; the
  design says 17, and 4 are held for 5h).

**The source today** (`openReplayRun`, after C5.2):
`requireWorkTree(ctx, command.operation); await assertNoPendingOperation(ctx); await assertEverySourceLoadable(ctx);`
then the detached refusal, `resolveHeadCommit`, `resolveSequencerRevisions`,
`await refreshIndexIfChanged(ctx);` and `return { ourId, revisions }`.

`assertNoPendingOperation(ctx, { except?: PendingOperation | ReadonlyArray<PendingOperation> })`
(src/application/primitives/internal/repo-state.ts line 702) checks `MERGE_HEAD`,
`CHERRY_PICK_HEAD`, `REVERT_HEAD` and the rebase state, and the first one present throws
`operationInProgress(op)`. Constants `MERGE`, `CHERRY_PICK` and `REVERT` (type
`PendingOperation`) come from src/domain/sequencer/operation-labels.ts. `operationInProgress`
comes from src/domain/commands/error.ts line 860. `readSequencerTodo(ctx)`
(src/application/commands/internal/sequencer-state.ts line 69) returns
`ReadonlyArray<ResolvedTodoEntry> | undefined`, and each entry's `command` is a `TodoCommand`
(`'pick' | 'revert'`). `isSequence(args, revisions)`
(src/application/commands/internal/sequencer-revisions.ts line 81) is
`args.length > 1 || revisions.kind === 'walked'`.

**Target:**

```ts
/** git's sequencer reads none of these markers: over unmerged entries its index check refuses instead. */
const MARKERS_THE_SEQUENCER_IGNORES: ReadonlyArray<PendingOperation> = [MERGE, CHERRY_PICK, REVERT];

export const openReplayRun = async (ctx, command, commits) => {
  requireWorkTree(ctx, command.operation);
  const unmerged = holdsUnmergedEntry(await readIndex(ctx));
  await assertNoPendingOperation(ctx, unmerged ? { except: MARKERS_THE_SEQUENCER_IGNORES } : {});
  await assertEverySourceLoadable(ctx);
  // the detached refusal, HEAD's commit, the revisions, the refresh: unchanged
  if (unmerged && isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};

/** git's `create_seq_dir`: a new sequence refuses while `sequencer/todo` names a command. */
const assertNoSequenceInProgress = async (ctx: Context): Promise<void> => {
  const first = (await readSequencerTodo(ctx))?.[0];
  if (first !== undefined) throw operationInProgress(first.command === 'revert' ? REVERT : CHERRY_PICK);
};
const holdsUnmergedEntry = (index: GitIndex): boolean => index.entries.some((e) => e.flags.stage !== 0);
```

- Everything new is private. The function stays under 20 lines; extract if needed.
- The refusal itself is today's: `assertIndexAcceptsRun` (line ~157) gives
  `WORKING_TREE_DIRTY { localChanges, untracked: [] }` through `assertCleanIndex` (the unmerged
  plus the staged paths) or, under `noCommit`, `assertNoUnmergedEntries`. `stopThenRethrow`
  writes a sequence's `sequencer/` first. No new error code and no data shape (R-1444).
- Imports: `readSequencerTodo` from ./sequencer-state.js, `isSequence` from
  ./sequencer-revisions.js (check that replay-sequence.ts does not already import it), the
  three constants, and `operationInProgress`.
- Not D-3: every cell that threw still throws. `fix(cherry-pick):`, no `!` (D-6).

**Unit rows (replay-sequence.test.ts, `openReplayRun`).** Memory adapter. The index holds stages
1 to 3 of `x` (write them through `acquireIndexLock` and `lock.commit(entries, 'update')`), plus
`f` drifted as in C5.2. Markers: `ctx.fs.writeUtf8(`${gitDir}/CHERRY_PICK_HEAD`, `${id}\n`)`,
the same for `REVERT_HEAD` and `MERGE_HEAD`. The rebase state is a `rebase-merge/` directory:
check what `rebaseStateExists` reads in repo-state.ts. `sequencer/todo` goes through
`writeSequencerTodo` in sequencer-state.ts.

**cherry-pick.test.ts / revert.test.ts.** Use each suite's seed helpers: `seedFeature` and
`writeMergeHeads` are used by the row at cherry-pick.test.ts line 1515; find revert's
equivalents. Make a conflicted stop with a real `cherryPickRun` / `revertRun` that conflicts. The
existing "Given another operation already in progress" rows (clean index plus a stray
`MERGE_HEAD`) stay unchanged and green: they are commit 5c's to rewrite.

**Interop: the rows added by this part.** Same runner and comparison as C5.2. The states are
prepared with real git in the seed, then copied, refreshed and `keep` touched (the design's fold D
states; the commands are those of the designer's seed script):

- cp: `cherry-pick u` (stopped on `c`; `m`, `n` staged).
- rv: `revert --no-edit HEAD~1` (stopped on `c`; `m` staged).
- seq: `cherry-pick u u3` (stopped on `u`; `sequencer/` and `CHERRY_PICK_HEAD`).
- mg: `merge --no-edit u`.
- st: `c` = "st\n", `stash -q`, `c` = "later2\n", `commit -qam later2`, `stash apply` (conflict,
  no marker).

| State × command | git (rc 128, message class) | tsgit | Before GREEN |
|---|---|---|---|
| cp, rv, mg × `cherry-pick u3` (`commits: ['u3']`) | `/Cherry-picking is not possible because you have unmerged files/` | `{ code: 'WORKING_TREE_DIRTY', localChanges: ['c', 'm', 'n'], untracked: [] }` (rv: `['c', 'm']`) | RED × 3: `OPERATION_IN_PROGRESS` and no refresh |
| cp, rv, mg × `revert HEAD` (`revert.run({ commits: ['HEAD'] })`) | `/Reverting is not possible because you have unmerged files/` | the same data | RED × 3 |
| cp × `cherry-pick -n u3` (`commits: ['u3'], noCommit: true`) | `/your index file is unmerged/` | `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }` | RED |
| seq × `cherry-pick u3`, `revert HEAD` | the unmerged message; `sequencer/` kept as it was | `WORKING_TREE_DIRTY` (`localChanges` as git's index holds: `['c', 'm', 'n']`) | RED × 2 |
| seq × `cherry-pick u3 u2` | `/cherry-pick is already in progress/` | `{ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' }`, after the refresh | RED (stat only: no refresh today) |
| st × `cherry-pick u3`, `revert HEAD`, `cherry-pick -n u3` | the unmerged messages | `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }` | GUARD × 3 (no marker, today's path; refreshed since C5.2) |

- Under G2-2 recommendation A: 13 rows here (10 RED, 3 GUARD).
- Held for commit 5h, written there red first: cp, rv, mg × `cherry-pick u3 u2` (3 rows) and
  st × `cherry-pick u3 u2` (1 row). They leave a `sequencer/todo` that git writes with
  abbreviated ids and tsgit with full ids (`serializeTodo`, src/domain/sequencer/todo.ts line 22,
  writes `e.oid` whole; the ledger entry 5h closes). That makes 4 held rows, so 13 + 4 = 17,
  the design's count. The 4 rows' other observables (refusal, files, index, stat) match on the
  designer's spike.
- Check every `localChanges` list on the first run against `git status` of the prepared state,
  and pin the order tsgit returns. If a RED row fails for another reason, or a GUARD fails, stop.

### TDD steps

1. RED (unit, `openReplayRun`), each run red first:
   - "Given unmerged entries and CHERRY_PICK_HEAD" (and one row each for `REVERT_HEAD` and
     `MERGE_HEAD`) > "When the replay run opens on one revision" > "Then it returns and the index
     on disk carries f's new stat". Today it throws `OPERATION_IN_PROGRESS`.
   - "Given unmerged entries, a sequence ['HEAD', 'HEAD'] and a sequencer/todo whose first
     command is pick" > "Then it refuses OPERATION_IN_PROGRESS cherry-pick and the index on disk
     is already refreshed". Today it returns, refreshed, with no refusal.
   - The same with a first command `revert` > `OPERATION_IN_PROGRESS { operation: 'revert' }`.
2. GUARD (unit), with step 1:
   - "Given unmerged entries and the rebase state" > "Then it refuses OPERATION_IN_PROGRESS
     rebase". Passes today and after: the rebase marker is not excepted.
   - "Given unmerged entries, a single revision and a sequencer/todo" > "Then it returns". Passes
     today: no marker file, so no refusal; after the fix a single pick skips the todo check.
   - "Given a clean index and CHERRY_PICK_HEAD" > "Then it refuses OPERATION_IN_PROGRESS
     cherry-pick and the index bytes are unchanged". Passes today and after: the refresh comes
     after the marker check.
   - "Given unmerged entries, a sequence and no sequencer/todo" > "Then it returns". Kills the
     `?.[0]` branch where `todo` is undefined.
3. RED (unit): cherry-pick.test.ts and revert.test.ts, "Given a conflicted stop" > "When a pick
   (revert) of several revisions runs" > "Then it throws WORKING_TREE_DIRTY and sequencer/todo
   holds the requested picks". Assert `.data` with try/catch and read the todo with
   `readSequencerTodo`. Today: `OPERATION_IN_PROGRESS`, no `sequencer/`.
4. RED (interop): add the 13 rows. The 10 RED rows fail on the refusal (code and data) and on
   `keep`; the seq × sequence row fails on `keep` only. The 3 GUARDs pass.
5. GREEN: the target code. Rerun steps 1 to 4: green.
6. GUARD: the whole of cherry-pick.test.ts and revert.test.ts, cherry-pick-interop,
   revert-interop and sequencer-*-interop pass, the "another operation already in progress" rows
   included.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/replay-sequence.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts test/unit/application/commands/internal/replay-sequence.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/replay-sequence.ts test/unit/application/commands/internal/replay-sequence.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts
npm run check:test-pyramid
npx vitest run test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
```

### Commit

`fix(cherry-pick): refuse a pick or a revert over unmerged files as git does, after the refresh`

## Part C5b — refresh the index stat data at the end of a mixed reset

### Context

Design commit 5b (design "The folded mixed-reset refresh (R-1441, fold C)"; R-1442, R-1443,
R-1446, R-1447), red first. It needs no other commit; C5.1 (the pool) and C5.2 (the interop file)
are in.

Files (4):

- `src/application/commands/reset.ts`: the fix.
- `test/unit/application/commands/reset.test.ts`: unit rows.
- `test/integration/start-refresh-interop.test.ts`: add 6 rows.
- `test/bench/reset.bench.ts`: new, the bench pair (R-1443).

**The source today** (reset.ts). `rebuildIndexFromCommit(ctx, commitId)` (line 109): read the
commit, `loadSparseMatcher`, `acquireIndexLock(ctx)` (imported from ./internal/index-update.js,
a re-export of the primitives lock), then under `try`:

```ts
const currentIndex = await readIndex(ctx);
const rebuilt = await buildIndexFromTree(ctx, { targetTree: commit.data.tree, currentIndex });
const judging = await withEntryKinds(ctx, 'reset', matcher, [rebuilt]);
const newEntries = applyResetSkipWorktree(rebuilt, currentIndex, judging);
await lock.commit(newEntries, 'update');
```

`finally` releases the lock. `ResetOptions` (line 46): `mode: ResetMode`, `rev: string`.
`ResetMode` is `'soft' | 'mixed' | 'hard'` (line 44). `ResetResult` stays unchanged (R-1447).
The private `hasUnmergedEntry` is at line 106.

**Target** (R-1442: an in-memory refresh before the existing unconditional write; no second lock,
no second write):

```ts
// rebuildIndexFromCommit, in place of `await lock.commit(newEntries, 'update');`
await commitRefreshed(ctx, lock, { ...currentIndex, entries: newEntries });

/** git's mixed reset refreshes the rebuilt index before its unconditional write; with no work tree it only writes. */
const commitRefreshed = (ctx: Context, lock: IndexLock, rebuilt: GitIndex): Promise<void> => {
  if (ctx.layout.workDir === undefined) return lock.commit(rebuilt.entries, 'update');
  return withFilterProcessPool(ctx, async () => {
    const { currentIndex, verified } = await refreshedIndex(ctx, rebuilt);
    await lock.commit(currentIndex.entries, 'update', { verified });
  });
};
```

- Imports: `refreshedIndex` from ./internal/refresh-index.js, `withFilterProcessPool` from
  ../primitives/internal/filter-process-pool.js, `type IndexLock`.
- `refreshedIndex` skips flagged entries (skip-worktree, assume-unchanged) and leaves a content
  change as read; it only replaces stat data, so the bits `applyResetSkipWorktree` settled stay.
- `rebuilt.indexMtime` is the read index's: the racy test inside the scan uses it, as git's
  refresh uses the index's own mtime.
- `commitRefreshed` is private. No refusal, no error code, no type change. `fix(reset):`, no
  `!`.

**Unit suite** (reset.test.ts, 1,178 lines). Helpers: `seedTwoCommits()` (line 32: `a.txt`,
then `b.txt`; returns `{ ctx, c1, c2 }`) and `asBareContext` from ./fixtures.js. There is no fake
timer in the suite today: add a describe with `vi.useFakeTimers({ toFake: ['Date'] })` and an
`afterEach` that restores real timers, and import `vi`. Drift: clock `+10 s`, then rewrite
`a.txt` with the same bytes. The existing "Given an index.lock already on disk" row (line 242)
is the held-lock GUARD.

**Interop: the 6 rows added by this part** (same runner, seed and comparison as C5.2):

| Row | git | tsgit | Before GREEN |
|---|---|---|---|
| mixed `HEAD~1`, list rebuilt | `reset --mixed HEAD~1` (no `-q`): stdout `Unstaged changes after reset:\nM\tc\n` | `repo.reset({ mode: 'mixed', rev: 'HEAD~1' })` | RED: `keep` listed on tsgit's result |
| mixed `HEAD` | `reset -q` | `{ mode: 'mixed', rev: 'HEAD' }` | RED |
| mixed `HEAD` over a merge stop (seed: `merge --no-edit u` stopped) | `reset -q --mixed HEAD` | `{ mode: 'mixed', rev: 'HEAD' }` | RED |
| `--soft HEAD~1` | `reset -q --soft HEAD~1` | `{ mode: 'soft', rev: 'HEAD~1' }` | GUARD: index untouched in both |
| `--hard HEAD~1` | `reset -q --hard HEAD~1` | `{ mode: 'hard', rev: 'HEAD~1' }` | GUARD: both rewrite the drifted file |
| mixed, `index.lock` held | `reset -q --mixed HEAD~1` | `{ mode: 'mixed', rev: 'HEAD~1' }` | GUARD: git 128, tsgit `RESOURCE_LOCKED`, nothing written, the lock kept |

The first row also rebuilds git's list from tsgit (R-1447, R-249). The stat observables must be
taken **first**, because a refreshing `status` would hide the defect. Then call
`repo.status({ refresh: false })` (`StatusOptions.refresh`, status.ts line ~157) on the tsgit
copy and render
`'Unstaged changes after reset:\n' + changes.filter((c) => c.unstaged !== undefined).map((c) => `${LETTER[c.unstaged]}\t${c.path}\n`).join('')`
with `LETTER = { modified: 'M', deleted: 'D', 'type-changed': 'T' }`. Check the `ChangeKind`
members in status.ts. Compare the result to git's stdout. Before the GREEN, does the list hold
`keep`? No: status re-hashes and reports `keep` clean (design: "status reports keep clean in
both"), so that half is a GUARD inside a RED row. Say so in the row.

**Bench `test/bench/reset.bench.ts`** (new; R-1443, the same trio as C5.2 and Decision candidate
G2-1). Pool of `buildStartRefreshScratch()`:

- **new:** `repo.reset({ mode: 'mixed', rev: 'HEAD' })` on a drifted copy (one in-memory
  refresh). `rev: 'HEAD'` costs 0 `lstat` at the base.
- **floor:** the same on a flagged copy, plus a bare `lstat` per entry. Check first that the
  rebuilt index keeps `assumeValid` on a flagged copy: `buildIndexFromTree` takes stat from a
  donor, and the flag may not survive. If the flag is dropped, the floor would pay a refresh
  too. In that case stop and report a blocker with the observed flags, instead of shaping the
  fixture.
- **defect:** the new work, then `refreshedIndex(ctx, await readIndex(ctx))` once more.

The header records the measured ratios and the gate.

### TDD steps

1. RED (unit, `rebuildIndexFromCommit` through `reset`): "Given a.txt drifted and the target
   tree keeping it" > "When a mixed reset to HEAD runs" > "Then the index on disk carries a.txt's
   new stat". Today: the donor's old stat.
2. GUARD (unit), with step 1:
   - "Given a.txt changed in content" > "Then its entry keeps the target's stat and stays dirty".
     Passes today and after: a content change is not refreshed.
   - "Given a skip-worktree entry" > "Then its stat and bit stay as built". Passes: flagged
     entries are skipped.
   - "Given no work tree" (a context with `layout.workDir` undefined but not bare; check how
     fixtures.js or the memory adapter builds one, since mixed refuses `layout.bare`) > "Then
     the index is written with the rebuilt stat and nothing is scanned". Assert state: the
     entries equal the rebuilt ones. If no such context can be built through public helpers,
     report it: the branch would be uncovered.
3. RED (interop): add the 6 rows. The 3 RED rows fail on `keep` in the observables; the 3 GUARDs
   pass.
4. GREEN: `commitRefreshed`. Rerun steps 1 to 3: green.
5. GUARD: reset.test.ts whole, test/integration/reset-interop.test.ts,
   sparse-reset-merge.test.ts and skip-worktree-present-files-reset-interop.test.ts pass
   unchanged (the commit plan asks for the reset suites on 5b; a red there is a blocker).
6. Bench: as C5.2 step 9.

### Gate

```bash
npx vitest run test/unit/application/commands/reset.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/reset.ts test/unit/application/commands/reset.test.ts test/integration/start-refresh-interop.test.ts test/bench/reset.bench.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/reset.ts test/unit/application/commands/reset.test.ts test/integration/start-refresh-interop.test.ts test/bench/reset.bench.ts
npm run check:test-pyramid
npx vitest run test/integration/reset-interop.test.ts test/integration/sparse-reset-merge.test.ts test/integration/skip-worktree-present-files-reset-interop.test.ts
```

### Commit

`fix(reset): refresh the index stat data at the end of a mixed reset, as git does`

## Part C5c — run a pick or a revert over a leftover marker on a clean index

### Context

Lands commit 5c. Files (6):

- `src/application/commands/internal/replay-sequence.ts` — `openReplayRun`, a new `clearPickStopState`.
- `src/application/commands/cherry-pick.ts` — the committed arm and the end of `runSequence`.
- `src/application/commands/revert.ts` — the same two lines in its `runSequence`.
- `test/unit/application/commands/cherry-pick.test.ts` — rewritten and new unit rows.
- `test/unit/application/commands/revert.test.ts` — rewritten and new unit rows.
- `test/integration/start-refresh-interop.test.ts` — 18 new rows (created by commit 5, extended by 5a and 5b).

**git's rule (2.56.1, pinned by the design).** git's sequencer reads no MERGE_HEAD, CHERRY_PICK_HEAD or
REVERT_HEAD before it picks. A committing pick or revert writes commits with one parent. A leftover
MERGE_HEAD does not make a merge commit. Then CHERRY_PICK_HEAD and MERGE_MSG are gone. MERGE_HEAD,
MERGE_MODE and REVERT_HEAD stay. AUTO_MERGE is rewritten. A single pick or revert keeps a sequencer
directory it did not write. A sequence (several revisions, or a range) refuses "cherry-pick is already
in progress" (rc 128) while sequencer/todo stands, with or without a marker. That happens after git's
start refresh. Over a rebase in progress git picks onto the detached HEAD. tsgit keeps
`OPERATION_IN_PROGRESS { operation: 'rebase' }` there: tsgit's replay refuses a detached HEAD, so the
cells cannot be expressed.

**The code as commit 5a leaves it** (replay-sequence.ts; read it on disk first, the line numbers moved):

```ts
/** git's sequencer reads none of these markers: over unmerged entries its index check refuses instead. */
const MARKERS_THE_SEQUENCER_IGNORES: ReadonlyArray<PendingOperation> = [MERGE, CHERRY_PICK, REVERT];

export const openReplayRun = async (ctx, command, commits) => {
  requireWorkTree(ctx, command.operation);
  const unmerged = holdsUnmergedEntry(await readIndex(ctx));
  await assertNoPendingOperation(ctx, unmerged ? { except: MARKERS_THE_SEQUENCER_IGNORES } : {});
  await assertEverySourceLoadable(ctx);
  // detached refusal, resolveHeadCommit, resolveSequencerRevisions
  await refreshIndexIfChanged(ctx);                         // commit 5
  if (unmerged && isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};
```

The code also has a private `holdsUnmergedEntry` and a private `assertNoSequenceInProgress`, which
reads `readSequencerTodo(ctx)?.[0]` and throws `operationInProgress(first.command === 'revert' ? REVERT : CHERRY_PICK)`.
If the code on disk differs in shape, stop and report a blocker.

**The target code:**

```ts
export const openReplayRun = async (ctx, command, commits) => {
  requireWorkTree(ctx, command.operation);
  await assertNoPendingOperation(ctx, { except: MARKERS_THE_SEQUENCER_IGNORES });
  await assertEverySourceLoadable(ctx);
  // detached refusal, resolveHeadCommit, resolveSequencerRevisions: unchanged
  await refreshIndexIfChanged(ctx);
  if (isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};

/** git's committed pick removes a leftover CHERRY_PICK_HEAD and MERGE_MSG, whichever command left them. */
export const clearPickStopState = async (ctx: Context): Promise<void> => {
  await clearCherryPickHead(ctx);
  await clearMergeMsg(ctx);
};
```

- Delete `holdsUnmergedEntry` and the `readIndex` call in `openReplayRun`. Keep the `readIndex` import:
  `replayOntoHead` and `accumulateReplays` still use it. Import `clearCherryPickHead` from
  ./cherry-pick-state.js. `clearMergeMsg` is already imported from ./merge-state.js.
- Update the doc comment of `openReplayRun`: the work tree, no rebase in progress, every source
  loadable, an attached HEAD, and the sequencer refusal for a sequence.
- `clearPickStopState` is internal: it is exported for `cherry-pick.ts` and `revert.ts` only. It is
  not in a barrel or in reports/api.json, so no surface gate applies.
- cherry-pick.ts, `runSequence` (line 165 at the base): in the `outcome.kind === 'committed'` arm,
  call `await clearPickStopState(ctx);` before `applied.push`. Replace the final
  `await clearSequencer(ctx);` (line 207) with `if (seq.multiPick) await clearSequencer(ctx);`.
  `resumePicks` builds `seq` with `multiPick: true`, so the resume path still clears.
- revert.ts, `runSequence` (line 231): the same two edits (committed arm at line 259, `clearSequencer`
  at line 272). REVERT_HEAD stays: a committing revert does not call `clearStopHead`.
- `isSequence` is in sequencer-revisions.ts line 81: `args.length > 1 || revisions.kind === 'walked'`.
- No new error code and no type change.

**Unit rows** (cherry-pick.test.ts; helpers at the top: `seedFeature` line 110, which returns
`{ ctx, feature, base }`, `seedRange` line 151, `codeOf` line 70, `dataOf` line 79; `writeMergeHeads`
is imported at line 15; `writeSequencerTodo(ctx, entries: ReadonlyArray<TodoEntry>)` and
`TodoEntry = { command, oid, subject }` come from sequencer-state.ts line 59):

- Rewrite "Given another operation already in progress" (line 1515). It writes a stray MERGE_HEAD
  over a clean index and expects `OPERATION_IN_PROGRESS`. New form: "Given a clean index and a
  leftover MERGE_HEAD" > "When a pick runs" > "Then it commits with one parent and MERGE_HEAD
  stays".
- "Given a clean index and CHERRY_PICK_HEAD with MERGE_MSG" > "Then it commits and both files are
  gone". Write them with `writeCherryPickHead` and `writeMergeMsg`.
- "Given a clean index and REVERT_HEAD" > "Then it commits and REVERT_HEAD stays".
- "Given a rebase in progress (rebase-merge/head-name written)" > "When a pick runs" > "Then it throws
  `{ code: 'OPERATION_IN_PROGRESS', operation: 'rebase' }`" (assert `.data`).
- "Given a sequencer todo and no marker" > "When a sequence runs (two commits from `seedRange`)" >
  "Then it throws `{ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' }`, HEAD has not moved
  and the todo bytes are unchanged". Under the same Given, "When a single pick runs" > "Then it
  commits and the sequencer directory stays".
- "Given a clean start" > "When a single pick commits" > "Then neither CHERRY_PICK_HEAD nor MERGE_MSG
  exists". This GUARD replaces the design's replay-sequence.test.ts row for the helper over absent
  files (see Notes G3).

revert.test.ts (helpers: `seedLinear` line ~96, which returns `{ ctx, c1, c2 }`, `gitDir`, `work`,
`exists`, `codeOf`): drop the `it.each` entry 'another operation is already in progress' (line 425)
from "Given an invalid repository state". Add the same five Givens for `revertRun`: MERGE_HEAD
(commits, one parent, MERGE_HEAD stays); CHERRY_PICK_HEAD with MERGE_MSG (both gone); REVERT_HEAD
(stays); a rebase in progress (`OPERATION_IN_PROGRESS { rebase }`); a todo whose first command is
`revert`, with a sequence `['HEAD', 'HEAD~1']` → `OPERATION_IN_PROGRESS { revert }`, and a single
revert → commits, sequencer kept.

**Interop rows**, start-refresh-interop.test.ts. Commit 5 created the file and 5a added its stopped
states cp, rv, mg and seq on the start-refresh seed (keep, c, m, t, d on base; u changes c and m and
adds n; u2 adds o2; u3 changes t; ff). Read the file first and reuse its state builder, its copy step
(copy, refresh both with real git, `touch -t 202001010000 keep` in both) and its comparison. The
comparison covers the verdict, every file, `ls-files -s -v`, the state files with sequencer included,
and R-1433's stat observables. Add HEAD's commit text (`cat-file commit HEAD`, which shows one parent
line) and `for-each-ref` to the comparison for these rows, if the file's helper does not already
compare them. New derived states, each built with real git in the seed after its source state:

| State | Built as |
|---|---|
| cpr, rvr, mgr, seqr | cp, rv, mg, seq, then `git read-tree --reset -u HEAD`. This keeps the markers, MERGE_MSG, MERGE_MODE, AUTO_MERGE and sequencer; index and work tree go back to HEAD; the staged n is removed. Probed on git 2.56.1. |
| seqn | seqr, then `git update-ref -d CHERRY_PICK_HEAD` and `rm .git/MERGE_MSG` (sequencer alone) |
| none | the plain seed (the file already has it) |

Commands, typed (`CherryPickRunInput`, cherry-pick.ts line 76; `RevertRunInput`, revert.ts line 80):

| Command | git | tsgit |
|---|---|---|
| pick | `cherry-pick u3` | `repo.cherryPick.run({ commits: ['u3'] })` |
| sequence | `cherry-pick u3 u2` | `repo.cherryPick.run({ commits: ['u3', 'u2'] })` |
| revert | `revert --no-edit HEAD` | `repo.revert.run({ commits: ['HEAD'] })` |

18 rows. Expected verdicts, then the red status at the start of this part:

| States × commands | git | tsgit after the fix | Red now |
|---|---|---|---|
| cpr, mgr, rvr × pick, sequence, revert (9) | rc 0; one-parent commits; CHERRY_PICK_HEAD and MERGE_MSG removed; MERGE_HEAD, MERGE_MODE, REVERT_HEAD kept | `picked` or `reverted` | yes: `OPERATION_IN_PROGRESS` |
| seqr × pick, revert (2) | rc 0; sequencer kept; CHERRY_PICK_HEAD and MERGE_MSG removed | commits | yes: `OPERATION_IN_PROGRESS { cherry-pick }` |
| seqr × sequence (1) | rc 128 "already in progress", after the refresh | `OPERATION_IN_PROGRESS { cherry-pick }`, after the refresh | yes, on `keep`'s stat only: the 5a code refuses before `refreshIndexIfChanged` on a clean index (see Notes G3) |
| seqn × pick, revert (2) | rc 0; sequencer kept | commits | yes: tsgit deletes sequencer |
| seqn × sequence (1) | rc 128 "already in progress"; nothing committed | `OPERATION_IN_PROGRESS { cherry-pick }` | yes: tsgit returns `picked` with two commits |
| none × the three (3) | commits | commits | no: GUARD (commit 5 refreshes; nothing else differs) |

The four `-n` cells (cpr, mgr, rvr, seqr × `cherry-pick -n u3`) and none × `-n` are NOT rows of this
part. They belong to commit 5e. Over rbr git picks on the detached HEAD; tsgit cannot express that
cell, so it gets no row.

### TDD steps

1. RED (unit, cherry-pick.test.ts): the rewritten MERGE_HEAD row, CHERRY_PICK_HEAD with MERGE_MSG,
   REVERT_HEAD, todo × sequence and todo × single. Run them. Expected failures: the three marker rows
   and the todo × single row throw `OPERATION_IN_PROGRESS`
   (the 5a code checks all markers over a clean index). The todo × sequence row returns `picked`
   (the 5a sequencer check runs only over unmerged entries). The rebase row is a GUARD: today's check
   already refuses REBASE. The clean-start row is a GUARD: no stop file is ever written.
2. RED (unit, revert.test.ts): the same rows for `revertRun`, failing for the same reasons.
3. RED (interop): add the derived states and the 18 rows. Run them: 15 fail as the table says, and the 3
   none rows pass. If any row fails for another reason, or a none row fails, stop and report a blocker.
4. GREEN: replay-sequence.ts (target code above), then the two `runSequence` edits. Rerun the
   unit and interop rows: all green.
5. REFACTOR: every function stays under 20 lines. Remove imports left unused by `holdsUnmergedEntry`'s
   removal.
6. GUARD: test/unit/application/commands/cherry-pick*.test.ts, revert*.test.ts,
   internal/replay-sequence.test.ts, internal/sequencer-state.test.ts, and
   test/integration/cherry-pick-interop.test.ts, revert-interop.test.ts and
   start-refresh-interop.test.ts all pass. Only the two rewritten rows encode the old refusal. Any
   other red is a blocker.

### Gate

```bash
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/start-refresh-interop.test.ts
npx vitest run test/unit/application/commands/ test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
```

### Commit

`fix(cherry-pick)!: run a pick or a revert over a leftover marker on a clean index, as git does`

## Part C5d.1 — one per-command marker table, for add and the replays

### Context

Lands the first of four commits for design commit 5d. This one changes no behaviour. Files (5):

- `src/application/primitives/internal/repo-state.ts` — `MarkerGuardedCommand`, `MARKER_PRESENT`,
  `REFUSING_MARKERS`, `assertNoRefusingMarker`.
- `src/application/commands/add.ts` — the call in `addInScope`.
- `src/application/commands/internal/replay-sequence.ts` — the call in `openReplayRun`.
- `test/unit/application/primitives/internal/repo-state.test.ts` — the unit sweep.
- `test/integration/pending-marker-policy-interop.test.ts` — the controls of add, commit, reset
  --soft and the two picks: 80 rows.

**Why a split.** knip (check:dead-code, project src/**/*.ts, no test entries) flags an exported
symbol that has no caller in src. So the table cannot land alone. It lands with the two callers whose
behaviour stays the same. `add` excepts every marker today, so its row is `[]`. The replay excepts
everything but REBASE since commit 5c, so its row is `[REBASE]`. The commands that change behaviour
follow in C5d.2 (merge, pull), C5d.3 (rebase) and C5d.4 (mv, sparse-checkout). Each part stays
within 6 files and each commit is green.

**Today** (primitives/internal/repo-state.ts):
- `rebaseStateExists` (line 663): true for a rebase-merge directory, or for rebase-apply without
  `applying`.
- `amInProgress` (line 671).
- private `markerPresent` (line 675) and `markerProbe(name)` (line 678).
- `PENDING_MARKERS` (line 683): MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, rebase.
- `assertNoPendingOperation(ctx, { except? })` (line 702).

The imports at lines 23-29 bring `CHERRY_PICK`, `MERGE`, `PendingOperation`, `REBASE` and `REVERT`.
Add `AM`. `PendingOperation` is `'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am'`
(domain/sequencer/operation-labels.ts line 24). `operationInProgress` is imported at line 8.

**Add, beside `PENDING_MARKERS`** (`PENDING_MARKERS` and `assertNoPendingOperation` keep their shape,
because `commit` and C5d.2 to C5d.4 still use it):

```ts
/** A command that refuses to start under some in-progress operation markers. */
export type MarkerGuardedCommand =
  | 'merge' | 'pull' | 'rebase' | 'mv' | 'sparse-checkout' | 'add' | 'replay';

const MARKER_PRESENT: Readonly<Record<PendingOperation, (ctx: Context) => Promise<boolean>>> = {
  [MERGE]: markerProbe(MERGE_HEAD),
  [CHERRY_PICK]: markerProbe(CHERRY_PICK_HEAD),
  [REVERT]: markerProbe(REVERT_HEAD),
  [REBASE]: rebaseStateExists,
  [AM]: amInProgress,
};

/** git's per-command marker checks, in git's order; a command git never checks refuses none. */
const REFUSING_MARKERS: Readonly<Record<MarkerGuardedCommand, ReadonlyArray<PendingOperation>>> = {
  merge: [MERGE, CHERRY_PICK],
  pull: [MERGE],
  rebase: [AM, REBASE],
  mv: [],
  'sparse-checkout': [],
  add: [],
  replay: [REBASE],
};

export const assertNoRefusingMarker = async (
  ctx: Context,
  command: MarkerGuardedCommand,
): Promise<void> => {
  const row = REFUSING_MARKERS[command];
  const present = await Promise.all(row.map((operation) => MARKER_PRESENT[operation](ctx)));
  const found = row.find((_, at) => present[at] === true);
  if (found !== undefined) throw operationInProgress(found);
};
```

In this part, the rows `merge`, `pull`, `rebase`, `mv` and `sparse-checkout` are data with no caller
yet. Their unit rows cover them. Both `MarkerGuardedCommand` and `assertNoRefusingMarker` are
internal: they are not in a barrel or in reports/api.json, so no surface gate applies. Do NOT add them
to the deprecated shim commands/internal/repo-state.ts: its header asks new callers to import from
primitives.

**Callers in this part:**
- add.ts `addInScope` (line 268): replace
  `await assertNoPendingOperation(ctx, { except: [MERGE, CHERRY_PICK, REVERT, REBASE] });` with
  `await assertNoRefusingMarker(ctx, 'add');`. Keep the comment's reason in one line: git's add checks
  no marker. Remove the now unused import line 52 (`CHERRY_PICK, MERGE, REBASE, REVERT`) and
  `assertNoPendingOperation` from the repo-state import at line 115. Import `assertNoRefusingMarker`
  from ../primitives/internal/repo-state.js.
- replay-sequence.ts `openReplayRun`: replace commit 5c's
  `await assertNoPendingOperation(ctx, { except: MARKERS_THE_SEQUENCER_IGNORES });` with
  `await assertNoRefusingMarker(ctx, 'replay');`. Delete `MARKERS_THE_SEQUENCER_IGNORES` and the
  imports it alone used (`PendingOperation` stays: `ReplayCommand.operation` uses it).

**Unit rows**, test/unit/application/primitives/internal/repo-state.test.ts. It imports from the
primitives repo-state module at lines 9-14 and uses `createMemoryContext` and `init`. Plant markers
by writing files under `ctx.layout.gitDir`:

| Marker | File |
|---|---|
| MERGE | MERGE_HEAD (40 hex and a newline) |
| CHERRY_PICK | CHERRY_PICK_HEAD |
| REVERT | REVERT_HEAD |
| REBASE | rebase-merge/head-name |
| AM | rebase-apply/applying |

- A `describe.each` sweep over 7 commands × 5 markers, built with `flatMap`. Then: it throws
  `{ code: 'OPERATION_IN_PROGRESS', operation }` (assert `.data` through try/catch) exactly when
  the command's row names the marker, else it returns.
- Row order: MERGE_HEAD and CHERRY_PICK_HEAD both present, `'merge'` → names `merge`. An am and a
  rebase-merge directory both present, `'rebase'` → names `am`.
- No marker, every command → returns.
- An empty row reads no marker. Build a context whose file system `exists` rejects, for example by
  wrapping `ctx.fs` the way test/unit/application/fixtures.ts `instrumentedContext` wraps one.
  `'mv'`, `'sparse-checkout'` and `'add'` resolve.

**Interop file** test/integration/pending-marker-policy-interop.test.ts. **What this part assumes
from commit 1b:** the file exists with its `@proves` header. It has a seed built with real git from
the policy seed below (at least the states st and am), a peer bare repository, a per-row copy of one
state into a git twin and a tsgit twin (the tsgit twin's origin set to
`https://example.com/peer.git`), a comparison helper, and the 6 rows `mv`, `set`, `disable` × st, am.
Read it first. Reuse its builder, copy and comparison, and extend them. Never duplicate them. If the
file is missing or has none of these, stop and report a blocker.

The policy seed (design "The folded marker policy", a TS port of the designers' seed script). git runs
with scrubbed env, identity `a <a@a>`, dates `1700000000 +0000`, `-c commit.gpgsign=false -c
init.defaultBranch=main -c core.editor=true`:

```
init; config user.name a; config user.email a@a
keep="k\n"; c="base\n"; add .; commit -m base; branch base
checkout -b u3; n="n\n"; add n; commit -m u3
checkout base; checkout -b u4; o="o\n"; add o; commit -m u4
checkout base; checkout -b u5; c="u5\n"; commit -am u5
checkout base; checkout -b x; c="x\n"; commit -am x
checkout main; c="stash\n"; stash push -q
c="main\n"; commit -am main; c="main2\n"; commit -am main2
checkout -b ff; f="f\n"; add f; commit -m ff; checkout main
clone --bare <seed> <root>/peer/peer.git (once); remote add origin <root>/peer/peer.git
```

States (each built from a fresh seed; the git exit code of the step is ignored):

| State | Step |
|---|---|
| none | nothing |
| st | `stash apply` |
| cp | `cherry-pick x` |
| rv | `revert --no-edit HEAD~1` |
| mg | `merge --no-edit x` |
| rb | `checkout -q x; rebase main` |
| seq | `cherry-pick x u3` |
| rba | `checkout -q x; rebase --apply main` |
| am | `format-patch -1 x --stdout > ../am.patch; am -3 ../am.patch` |
| mas | `keep="dirty\n"; merge --autostash --no-edit x` |
| cpr, rvr, mgr, rbr, seqr, rbar, amr | cp, rv, mg, rb, seq, rba, am, then `checkout HEAD -- c` |
| seqn | seqr, then `update-ref -d CHERRY_PICK_HEAD; rm .git/MERGE_MSG` |
| bis | `bisect start` |
| asr | mas, then `checkout HEAD -- c; rm .git/MERGE_HEAD .git/MERGE_MODE .git/MERGE_MSG` |

The 13 commands, typed (git argv / tsgit call). The tsgit side runs under
`vi.useFakeTimers({ toFake: ['Date'] })` and `vi.setSystemTime(1_700_000_000_000)`:

| Key | git | tsgit |
|---|---|---|
| m-true | `merge --no-edit u3` | `repo.merge.run({ rev: 'u3' })` (`MergeRunInput` merge.ts line 167) |
| m-ff | `merge --no-edit ff` | `repo.merge.run({ rev: 'ff' })` |
| p-merge | `pull --no-rebase --no-edit origin u3` | `pull(ctx, { remote: 'origin', ref: 'u3', rebase: false })` (`PullOptions` pull.ts line 65), `ctx = { ...createNodeContext({ workDir }), transport: backendTransport(<root>/peer) }`, as test/integration/pull-rebase-interop.test.ts lines 109-118 do |
| p-rebase | `pull --rebase origin u3` | the same with `rebase: true` |
| rebase | `rebase u3` | `repo.rebase.run({ upstream: 'u3' })` (`RebaseRunInput` rebase.ts line 208) |
| commit | `commit -qm x` | `repo.commit({ message: 'x' })` (`CommitOptions` commit.ts line 65) |
| add | `add keep` | `repo.add(['keep'])` (`AddOptions` add.ts line 149) |
| mv | `mv keep keep2` | `repo.mv(['keep'], 'keep2')` (`MvOptions` mv.ts line 82) |
| spset | `sparse-checkout set dir` | `repo.sparseCheckout.set({ patterns: ['dir'] })` (`SparseCheckoutSetInput` sparse-checkout.ts line 56) |
| spdis | `sparse-checkout disable` | `repo.sparseCheckout.disable()` (`SparseCheckoutDisableInput` line 71) |
| cp1 | `cherry-pick u3` | `repo.cherryPick.run({ commits: ['u3'] })` |
| rv1 | `revert --no-edit HEAD` | `repo.revert.run({ commits: ['HEAD'] })` |
| rsoft | `reset -q --soft HEAD` | `repo.reset({ mode: 'soft', rev: 'HEAD' })` (`ResetOptions` reset.ts line 46) |

Comparison (extend 1b's helper to it): every work-tree file (bytes and mode), `ls-files -s -v`, HEAD's
symbolic target and `cat-file commit HEAD`, `for-each-ref` (stash excluded), `reflog refs/stash`
subjects, and the state files. The state files are MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD,
AUTO_MERGE, ORIG_HEAD, MERGE_MSG, MERGE_MODE, MERGE_AUTOSTASH, SQUASH_MSG, FETCH_HEAD, REBASE_HEAD,
sequencer/todo, sequencer/head, BISECT_LOG, BISECT_START, rebase-apply/applying, rebase-merge/done,
rebase-apply/next, and whether the rebase-merge, rebase-apply and sequencer directories exist. Also
compare the sparse files and keys (info/sparse-checkout, config.worktree, `config --local
--get-regexp 'extensions|core.sparse'`) and the verdict class. A git rc 0 maps to a tsgit return. A
git refusal maps to the tsgit code, asserted on `.data` through try/catch.

Cell exclusions for the whole file. Never write these rows here:
- cp1, rv1 × rbr, rbar, rb, rba: cannot be expressed.
- m-true, m-ff, p-merge, p-rebase × st, cp, rv, mg, rb: commit 1a's file.
- cp1, rv1 × cpr, mgr, rvr, seqr, seqn, none: commit 5c's rows.
- mv, spset, spdis × st, am: commit 1b.
- rebase × mgr, cpr, seqr and p-rebase × cpr, seqr: commit 5f.

**Rows of this part (80, every one a GUARD).** These commands' guards do not change, or already
match:

| Command | States | git verdict / tsgit |
|---|---|---|
| add (20) | all 20 | rc 0 / returns |
| commit (20) | none, cpr, rvr, seqr, seqn, rbr, rbar, amr, bis, asr | rc 1 "nothing to commit" / `{ code: 'NOTHING_TO_COMMIT' }` |
| commit | mgr | rc 0 / commits the merge |
| commit | the 9 unmerged states | rc 128 / `{ code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['c'] }` |
| rsoft (20) | mgr and the 9 unmerged states | rc 128 / `{ code: 'OPERATION_IN_PROGRESS', operation: 'merge' }` |
| rsoft | the other 10 | rc 0 / returns |
| cp1, rv1 (10 each) | amr, bis, asr | rc 0 / returns |
| cp1, rv1 | st, cp, rv, mg, seq, am, mas | rc 128 "unmerged files" / `{ code: 'WORKING_TREE_DIRTY', localChanges: ['c'], untracked: [] }` |

**Red count:** 0 interop rows (all GUARD), plus 2 unit REDs.

### TDD steps

1. RED (unit): write the sweep, the order rows, the no-marker rows and the empty-row read test. Run
   them. They fail because `assertNoRefusingMarker` is not exported from
   primitives/internal/repo-state.ts (import error).
2. GREEN: add the type, the two tables and the function. Rerun: all green.
3. GUARD (interop): extend the seed to all 20 states and the command table to the 5 commands above.
   Write the 80 rows and run them: all pass. The code does not change these commands until step 4,
   and the rows match on the design's spike. A failing row is a blocker: it means 1b's harness or
   seed differs from the design's.
4. GREEN (callers, no behaviour change): `add` and `openReplayRun` move to the table. Rerun the 80
   rows, test/unit/application/commands/add.test.ts, cherry-pick.test.ts, revert.test.ts,
   internal/replay-sequence.test.ts and pending-rebase-marker.test.ts: all still green.
5. REFACTOR: drop the unused imports in add.ts and replay-sequence.ts. biome's noUnusedImports
   enforces it.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/repo-state.test.ts test/integration/pending-marker-policy-interop.test.ts test/unit/application/commands/add.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/pending-rebase-marker.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/repo-state.ts src/application/commands/add.ts src/application/commands/internal/replay-sequence.ts test/unit/application/primitives/internal/repo-state.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/repo-state.ts src/application/commands/add.ts src/application/commands/internal/replay-sequence.ts test/unit/application/primitives/internal/repo-state.test.ts test/integration/pending-marker-policy-interop.test.ts
npm run check:dead-code
npm run check:test-pyramid
```

### Commit

`refactor(repo-state): check the operation markers through one per-command table`

## Part C5d.2 — merge and pull refuse only the markers git refuses

### Context

Lands the second commit for design commit 5d. Files (6):

- `src/application/commands/merge.ts` — `computeMerge`.
- `src/application/commands/pull.ts` — `planPull`.
- `test/unit/application/commands/merge.test.ts`
- `test/unit/application/commands/pull.test.ts`
- `test/unit/application/commands/pending-rebase-marker.test.ts`
- `test/integration/pending-marker-policy-interop.test.ts` — 57 rows.

**Source edits:**
- merge.ts `computeMerge` (line 508 at the base; `await assertNoPendingOperation(ctx);` at line 526).
  Commit 1a put `assertNoUnmergedEntries` ahead of it. Replace that marker line with
  `await assertNoRefusingMarker(ctx, 'merge');`, keeping it AFTER 1a's unmerged guard (git checks the
  unmerged files first, R-1449). Drop `assertNoPendingOperation` from the import at line 142 (from
  ./internal/repo-state.js). Import `assertNoRefusingMarker` from
  ../primitives/internal/repo-state.js. `mergeRun` covers pull merging and `submodule update
  --merge`.
- pull.ts `planPull` (line 368; `await assertNoPendingOperation(ctx);` at line 370, after 1a's
  unmerged guard): replace it with `await assertNoRefusingMarker(ctx, 'pull');`. The import at line 51
  keeps `branchRefFromHead` and `readHeadRaw`. After the fetch, pull merging reaches merge's row, so
  CHERRY_PICK_HEAD refuses there. Pull rebasing reaches `rebaseRun`, whose am and rebase checks refuse
  there. Both refuse after `FETCH_HEAD` and the remote-tracking ref are written, as git does.

**Verdict changes** (D-3; none from returning to throwing):
- `merge.run` under REVERT_HEAD or a rebase in progress now runs.
- `pull` merging under the same now runs.
- `pull` merging under CHERRY_PICK_HEAD still refuses, but now after the fetch.
- `pull` rebasing under a rebase in progress still refuses `{ rebase }`, but now after the fetch.

**Unit rows:**
- merge.test.ts: a new top-level describe with a local divergent seed (memory context: commit a.txt
  on main, branch feature, commit b.txt, back to main, commit c.txt; `author` is the file's existing
  constant). Rows: "Given a clean index and REVERT_HEAD" > "When merge runs" > "Then it merges and
  REVERT_HEAD stays", and "Given a rebase-merge directory" > the same, with the directory kept. The
  existing "Given a conflicting merge already in progress" (line 1694) stays a GUARD (MERGE_HEAD is in
  merge's row).
- pull.test.ts: "Given CHERRY_PICK_HEAD" > "When pull merges" > "Then it fetches, then throws
  `{ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' }` and FETCH_HEAD is written". Build it
  like the "refuses after fetching" rows: `divergedRepo` in the describe 'pull merges what
  FETCH_HEAD marks for merging' (line 1708), with `updateConfigEntries(ctx,
  remoteEntries(ORIGIN_FETCH))`, `buildPullRemote([{ name: 'refs/heads/side', id: b }], await
  emptyPack(ctx))` and `withTransport`, as lines 2229-2244 do. The existing "Given an in-progress
  merge (MERGE_HEAD present)" (line 1129) stays a GUARD: it still refuses before any fetch.
- pending-rebase-marker.test.ts: `CONSUMERS` (line 60) lists `mergeRun` and `pull` as refusing under
  a rebase-merge directory. Remove `mergeRun` from it and add it to a "proceeds" block. The block takes
  the shape of the REBASE_HEAD block at line 139, with Then "it merges" and `refusalOf` returning
  `'resolved'`. Remove `pull` from `CONSUMERS`. Under a rebase directory it now goes on to its fetch,
  which has no remote in this seed. The policy interop rows p-merge × rbr, rbar and p-rebase × rbr,
  rbar pin pull there.

**Interop rows (57):**

| Command | States | git / tsgit after the fix | Red now |
|---|---|---|---|
| m-true, m-ff (15 each) | none, seqn, amr, bis, asr | rc 0 / runs | GUARD |
| | rvr, rbr, rbar | rc 0 / runs | RED: `OPERATION_IN_PROGRESS { revert }` or `{ rebase }` |
| | mgr | rc 128 / `{ operation: 'merge' }` | GUARD |
| | cpr, seqr | rc 128 / `{ operation: 'cherry-pick' }` | GUARD |
| | seq, rba, am, mas | rc 128 / `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }` (1a) | GUARD |
| p-merge (15) | none, seqn, amr, bis, asr | runs | GUARD |
| | rvr, rbr, rbar | runs | RED (refuses before the fetch) |
| | mgr | refuses `{ merge }` before the fetch | GUARD |
| | cpr, seqr | refuse `{ cherry-pick }` after the fetch | RED (tsgit refuses before it: no FETCH_HEAD, no origin/u3) |
| | seq, rba, am, mas | WORKING_TREE_DIRTY (1a) | GUARD |
| p-rebase (12) | none, seqn, bis, asr | runs | GUARD |
| | mgr | `{ merge }` before the fetch | GUARD |
| | amr | `{ am }` after the fetch | GUARD (pull checks no am today) |
| | rbr, rbar | `{ rebase }` after the fetch | RED (before it today) |
| | seq, rba, am, mas | WORKING_TREE_DIRTY (1a) | GUARD |

p-rebase × rvr is NOT a row here. It needs the rebase row of C5d.3: after this part, pull fetches and
then today's `rebaseRun` still refuses REVERT_HEAD. 13 rows are red.

**Pull comparison.** The peer URL differs between the twins: git uses the path `<root>/peer/peer.git`,
tsgit uses `https://example.com/peer.git`. It shows in FETCH_HEAD and in a pull merge's commit
message ("Merge branch 'u3' of …"), and so in that commit's id. Before comparing a pull row,
normalise both URL forms, without their .git suffix, to one token. Compare `cat-file commit HEAD`
with the URL normalised. When HEAD is a new merge commit, replace its id, and every ref that equals
it, with one token in both dumps. pull-rebase-interop.test.ts normalises the URL the same way. Add
this to the file's comparison helper.

### TDD steps

1. RED (unit): the two merge.test.ts rows (today `OPERATION_IN_PROGRESS { revert }` and `{ rebase }`)
   and the pull.test.ts row (today it throws before the fetch, so FETCH_HEAD is absent).
2. RED (interop): add the URL normalisation and the 57 rows. Run them: the 13 rows above fail for the
   reasons given and the 44 GUARDs pass. Any other result is a blocker.
3. GREEN: the two call lines. Rerun the rows: all green. Then edit pending-rebase-marker.test.ts
   (mergeRun proceeds, pull removed) and run it green.
4. REFACTOR: drop the imports these edits leave unused.
5. GUARD: test/unit/application/commands/merge*.test.ts, pull*.test.ts, submodule*.test.ts, and every
   merge and pull interop file (test/integration/merge-*interop.test.ts,
   pull-*interop.test.ts, merge-unmerged-refusal-interop.test.ts,
   reftable-pseudo-ref-interop.test.ts, rebase-empty-pick-stop-interop.test.ts). A red row that
   encodes the old refusal under REVERT_HEAD or a rebase is rewritten here. Any other red is a
   blocker.

### Gate

```bash
npx vitest run test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/merge.ts src/application/commands/pull.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/merge.ts src/application/commands/pull.ts test/unit/application/commands/merge.test.ts test/unit/application/commands/pull.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts
npx vitest run test/unit/application/commands/ test/integration/merge-unmerged-refusal-interop.test.ts test/integration/pull-rebase-interop.test.ts test/integration/reftable-pseudo-ref-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts
```

### Commit

`fix(repo-state): refuse under an operation in progress only where git refuses, for merge and pull`

## Part C5d.2b — every rebase pick writes abort-safety beside a sequencer it did not write

### Context

A fold found by C5d.2 (R-1483); the first of two parts. Files (5):

- `src/application/commands/internal/replay-sequence.ts` — `advanceAbortSafety` (added by C5c) is
  the seam; add one helper beside it, e.g. `touchAbortSafety(ctx)`, that writes HEAD's id to
  the abort-safety file when a sequencer directory exists.
- `src/application/commands/rebase.ts` — the pick steps of the replay loop (`commitPick`,
  `fastForwardReplayed`, `stopOnConflict`, `stopOnPick` and their callers; read on disk).
- `test/integration/abort-safety-interop.test.ts` — new.
- `test/integration/pending-marker-policy-interop.test.ts` — put `sequenceBare` back into
  `PULL_REBASE_STATES` (C5d.2 took it out while this part was pending).
- `test/unit/application/commands/internal/replay-sequence.test.ts` — the helper's unit rows.

**git's rule (believed from sequencer.c, to be pinned against git 2.56.1 before any source change).**
`update_abort_safety_file()` writes HEAD to the abort-safety file when a sequencer directory exists, and
does nothing otherwise. `do_pick_commit` calls it on its way out (the `leave:` label), so every pick
writes it: one that commits, one that fast-forwards, and one that stops on a conflict (HEAD then is
the commit before the pick). A rebase pick goes through `do_pick_commit`, so a rebase over a leftover
a sequencer directory directory it did not write leaves `abort-safety` = HEAD after its last pick. Probe each
claim with real git before writing its row; where git disagrees, git wins and the row follows git.

**Proof already on disk.** C5d.2's `sequenceBare` × `pull --rebase` row: the two state dumps differ
only in the abort-safety file (git: the new HEAD; tsgit: the stale id the fixture wrote).

### TDD steps

1. RED rows in the new interop file, each over the `sequenceBare` and `sequenceDone` states of the
   shared unmerged-state fixtures, comparing the whole state dump with git's:
   - `rebase` that replays two picks and finishes;
   - `rebase` that stops on a conflict at its second pick;
   - `rebase --continue` after that stop, after resolving;
   - a `rebase` whose picks all fast-forward (probe git first; the row follows git).
   GUARD rows: the same commands with no a sequencer directory directory leave none (both tools).
2. RED: restore `sequenceBare` in `PULL_REBASE_STATES`; the row fails on `abort-safety`.
3. RED then GREEN: the helper's unit rows (directory present: writes HEAD; absent: writes nothing),
   then call it where each rebase pick ends. Do not write it where git does not; prove every call
   site with a row.

### Gate

```bash
npx vitest run test/integration/abort-safety-interop.test.ts test/integration/pending-marker-policy-interop.test.ts test/unit/application/commands/ \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/rebase.ts test/integration/abort-safety-interop.test.ts test/integration/pending-marker-policy-interop.test.ts test/unit/application/commands/internal/replay-sequence.test.ts \
  && npm run check:spelling && npm run check:test-pyramid && npm run check:dead-code
```

### Commit

`fix(rebase): write abort-safety after each pick beside a foreign sequencer, as git does`

## Part C5d.2c — a single pick or revert that stops writes abort-safety beside a foreign sequencer

### Context

The second part of the R-1483 fold. Files (5):

- `src/application/commands/cherry-pick.ts`, `src/application/commands/revert.ts` — the stop arm of
  `runSequence` (its committed arm already calls `advanceAbortSafety`, added by C5c).
- `src/application/commands/internal/replay-sequence.ts` — `advanceAbortSafety` and the helper
  C5d.2b added; fold them into one if they become the same.
- `test/integration/abort-safety-interop.test.ts` — the file C5d.2b created.
- `test/unit/application/commands/cherry-pick.test.ts` — the unit rows of the stop arm.

**git's rule.** As in C5d.2b: `do_pick_commit` writes HEAD to the abort-safety file on its way
out when a sequencer directory exists, so a single pick or revert that stops on a conflict beside a sequencer
it did not write leaves `abort-safety` = HEAD (the commit before the pick). Probe it with real git
2.56.1 first; git wins.

### TDD steps

1. RED rows in the interop file: a single `cherry-pick` and a single `revert` that stop on a
   conflict, over `sequenceBare` and `sequenceDone`, whole state dump against git's. GUARD rows: no
   a sequencer directory directory leaves none.
2. RED then GREEN: unit rows for the stop arm, then the call in both stop arms. A multi-pick's own
   sequencer already holds the right value at each stop: add no call there unless a row proves it.

### Gate

```bash
npx vitest run test/integration/abort-safety-interop.test.ts test/unit/application/commands/ \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/cherry-pick.ts src/application/commands/revert.ts src/application/commands/internal/replay-sequence.ts test/integration/abort-safety-interop.test.ts test/unit/application/commands/cherry-pick.test.ts \
  && npm run check:spelling && npm run check:test-pyramid && npm run check:dead-code
```

### Commit

`fix(cherry-pick): write abort-safety when a lone pick stops beside a foreign sequencer, as git does`

## Part C5d.2d — interactive rebase picks write abort-safety beside a foreign sequencer

### Context

The third part of the R-1483 fold, found by C5d.2c's probes. Files (3):

- `src/application/commands/rebase.ts` — the interactive engine (`rebaseRunInteractive` and the pick
  steps it runs; read on disk). C5d.2b's `settleAbortSafety` covers only the non-interactive
  `replayLine`.
- `test/integration/abort-safety-interop.test.ts` — the file C5d.2b created.
- `test/unit/application/commands/rebase.test.ts` — only if a new branch needs a unit row.

**Proof on disk (C5d.2c's probe).** A pick-only interactive rebase beside the `sequenceBare` state,
after a plain commit past the stale id: git `rebase -i main` with a no-op sequence editor leaves
abort-safety at the new HEAD; tsgit `rebase.run({ upstream: 'main', interactive })` keeps the stale
id. With a conflict at the second pick, git leaves HEAD at the stop; tsgit keeps the stale id.

**Also re-probe** the non-interactive rebase pick that is refused before it runs (an untracked file
in the way): C5d.2b assumed a refused pick writes nothing, and C5d.2c found that a refused lone
cherry-pick does write HEAD. The row follows git; fix `headAfterPick` if git writes there.

### TDD steps

1. RED rows: the interactive rebase that finishes and the one that stops on a conflict, over the
   `sequenceBare` and `sequenceDone` states, whole state dump against git's; `none` rows as GUARDs.
2. Probe the refused non-interactive pick; RED row when git writes HEAD, GUARD row when it does not.
3. GREEN: call C5d.2b's helper where each interactive pick ends (and in the refused arm, if step 2
   was red). Every call site is proven by a row.

### Gate

```bash
npx vitest run test/integration/abort-safety-interop.test.ts test/unit/application/commands/ \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/integration/abort-safety-interop.test.ts test/unit/application/commands/rebase.test.ts \
  && npm run check:spelling && npm run check:test-pyramid && npm run check:dead-code
```

### Commit

`fix(rebase): write abort-safety after each interactive pick beside a foreign sequencer, as git does`

## Part C5d.2e — a lone pick or revert refused before it commits writes abort-safety

### Context

The last part of the R-1483 fold, found by C5d.2c's probes. Files (6):

- `src/application/commands/internal/replay-sequence.ts` — `touchAbortSafety`, `advanceAbortSafety`
  and the refusal path of a lone run (read on disk: `openReplayRun`, `assertIndexAcceptsRun` and the
  dirty-tree check the pick runs before it merges).
- `src/application/commands/cherry-pick.ts`, `src/application/commands/revert.ts` — only if the
  refusal is raised there.
- `test/integration/abort-safety-interop.test.ts`
- `test/unit/application/commands/cherry-pick.test.ts`, `test/unit/application/commands/revert.test.ts`

**Proof on disk (C5d.2c's probe)**, beside `sequenceBare` after a plain commit past the stale id:

- `cherry-pick u3` with an untracked file in the way: git refuses and writes abort-safety = HEAD;
  tsgit throws `WORKING_TREE_DIRTY` and keeps the stale id.
- `cherry-pick --no-commit u4` with a dirty tracked `keep`: git refuses and writes HEAD; tsgit throws
  nothing and keeps the stale id, and the rest of the dump differs too.

### TDD steps

1. Probe each refusal with real git first: where it refuses, its exit code, and what it writes.
2. RED rows over `sequenceBare` and `sequenceDone` (whole dump), `none` rows as GUARDs, for the
   untracked-file refusal of a lone cherry-pick and of a lone revert.
3. The `--no-commit` dirty case: if tsgit's verdict differs from git's beyond abort-safety (tsgit
   picks where git refuses), that is a separate gap — leave the code alone, keep no row for it, and
   report it with its proof in the final report.
4. GREEN: the refusal arm writes HEAD through `touchAbortSafety` for a lone run beside a sequencer
   directory, then rethrows the same error.

### Gate

```bash
npx vitest run test/integration/abort-safety-interop.test.ts test/unit/application/commands/ \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/integration/abort-safety-interop.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts \
  && npm run check:spelling && npm run check:test-pyramid && npm run check:dead-code
```

### Commit

`fix(cherry-pick): write abort-safety when a lone pick is refused beside any sequencer, as git does`

## Part C5d.2f — a lone revert that ends empty leaves its MERGE_MSG

### Context

A fold found by C5d.2c's probes (R-1484). Files (3):

- `src/application/commands/revert.ts` — the empty outcome of `runSequence` (read on disk; compare
  with how a lone cherry-pick that ends empty writes its message).
- `test/unit/application/commands/revert.test.ts`
- `test/integration/revert-interop.test.ts`

**Proof on disk (C5d.2c's probe).** No sequencer directory; commit `extra`, then `git rm extra` and
commit the removal; git `revert --no-edit HEAD~1` ends empty and leaves MERGE_MSG = `Revert "extra"`,
a blank line, then `This reverts commit <extra-oid>.`; tsgit `repo.revert.run({ commits:
['HEAD~1'] })` leaves no MERGE_MSG. Probe the rest of git's state there (REVERT_HEAD, exit code,
the sequencer directory) and pin the whole dump.

### TDD steps

1. RED row in the revert interop file: the whole state dump against git's for that scenario.
2. RED unit row: a lone revert that ends empty writes MERGE_MSG with git's revert message.
3. GREEN: write MERGE_MSG in the empty arm, through the same message builder the conflict arm uses.

### Gate

```bash
npx vitest run test/integration/revert-interop.test.ts test/unit/application/commands/revert.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/revert.ts test/unit/application/commands/revert.test.ts test/integration/revert-interop.test.ts \
  && npm run check:spelling && npm run check:test-pyramid
```

### Commit

`fix(revert): leave MERGE_MSG when a lone revert ends empty, as git does`

## Part C5d.3 — rebase refuses only an am or a rebase in progress

### Context

Lands the third commit for design commit 5d. Files (3):

- `src/application/commands/rebase.ts` — `rebaseRun`.
- `test/unit/application/commands/rebase.test.ts`
- `test/integration/pending-marker-policy-interop.test.ts` — 18 rows.

**Source edit.** rebase.ts `rebaseRun` (line 1099), lines 1109-1111 today:

```ts
if (await amInProgress(ctx)) throw operationInProgress(AM);
if (await rebaseStateExists(ctx)) throw operationInProgress(REBASE);
await assertNoPendingOperation(ctx);
```

become `await assertNoRefusingMarker(ctx, 'rebase');`, still before `resolveRunSides` and the
clean-tree preflight. The row `[AM, REBASE]` keeps today's order and kinds. Then remove what only those
lines used: `operationInProgress` (line 13 import), `AM, REBASE` (line 61), and `amInProgress`,
`assertNoPendingOperation`, `rebaseStateExists` (lines 76-80). Re-check with biome that nothing else
in the file uses them. Over unmerged entries under a marker, the rebase now reaches
`cleanWorkTreePreflight`, which throws `WORKING_TREE_DIRTY { localChanges: ['c'], untracked: [] }`.
That is git's "cannot rebase: You have unstaged changes" (rc 1), the pair st × rebase already throws.

**Verdict changes:**
- `rebase.run` under MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD or a leftover sequence now runs.
- Over unmerged entries under a marker, it throws `WORKING_TREE_DIRTY` in place of
  `OPERATION_IN_PROGRESS` (D-6).

Edge N (a rebase keeps the leftover MERGE_HEAD or CHERRY_PICK_HEAD that git's picks remove) is commit
5f's. No row here runs a rebase under MERGE_HEAD or CHERRY_PICK_HEAD over a clean index.

**Unit rows**, rebase.test.ts (`seedDivergent` line 124; `dataOf`; `codeOf`):
- Rewrite the `it.each` entry `{ code: 'OPERATION_IN_PROGRESS', … MERGE_HEAD of zeros }` in "Given
  refusal conditions" (line 538). It encodes the old refusal. Plant rebase-merge/head-name in its
  place: the code stays `OPERATION_IN_PROGRESS`, now from the rebase row.
- "Given REVERT_HEAD over a clean index" > "When a rebase runs" > "Then it rebases and REVERT_HEAD
  stays" (`kind: 'rebased'`).
- "Given an unmerged entry and CHERRY_PICK_HEAD" > "Then it throws
  `{ code: 'WORKING_TREE_DIRTY', localChanges: [<the path>], untracked: [] }`, not
  `OPERATION_IN_PROGRESS`". Build the unmerged entry as the file's conflict seeds do (`seedConflict`
  line 1449 stops a rebase on a conflict; or write stage entries through the index helpers the file
  already imports). Clear the rebase state so that only the unmerged index and CHERRY_PICK_HEAD remain.
- The existing am rows (line 568: am alone, beside rebase-merge, beside MERGE_HEAD → `am`) stay
  GUARDs.

**Interop rows (18):**

| Command | States | git / tsgit after the fix | Red now |
|---|---|---|---|
| rebase (17) | none, seqn, bis, asr | rc 0 / rebases | GUARD |
| | rvr | rc 0 / rebases | RED (`{ revert }`) |
| | rbr, rbar, rb, rba | rc 128 / `{ operation: 'rebase' }` | GUARD |
| | amr, am | rc 128 / `{ operation: 'am' }` | GUARD |
| | st | rc 1 / WORKING_TREE_DIRTY `['c']` | GUARD |
| | cp, rv, mg, seq, mas | rc 1 "unstaged changes" / WORKING_TREE_DIRTY `{ localChanges: ['c'], untracked: [] }` | RED (refusal kind: `OPERATION_IN_PROGRESS`) |
| p-rebase (1) | rvr | rc 0 / rebases | RED (after C5d.2 pull fetches; `rebaseRun` still refuses `{ revert }`) |

7 rows are red. rebase × mgr, cpr, seqr are commit 5f's.

### TDD steps

1. RED (unit): the REVERT_HEAD row (today `{ revert }`) and the unmerged + CHERRY_PICK_HEAD row (today
   `OPERATION_IN_PROGRESS { cherry-pick }`). The rewritten refusal row is a GUARD: a rebase-merge
   directory refuses today too.
2. RED (interop): the 18 rows. 7 fail as listed, 11 pass. Any other result is a blocker.
3. GREEN: the one call. Rerun: all green.
4. REFACTOR: remove the dead imports.
5. GUARD: test/unit/application/commands/rebase*.test.ts, pull*.test.ts,
   pending-rebase-marker.test.ts (rebaseRun under a rebase directory still refuses `rebase`, with
   CHERRY_PICK_HEAD or MERGE_HEAD beside it), and the rebase interop files
   (test/integration/rebase-*interop.test.ts, pull-rebase-interop.test.ts). Any red that is not a row
   encoding the old refusal is a blocker.

### Gate

```bash
npx vitest run test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts
npx vitest run test/unit/application/commands/ test/integration/pull-rebase-interop.test.ts test/integration/rebase-empty-pick-stop-interop.test.ts
```

### Commit

`fix(repo-state): refuse under an operation in progress only where git refuses, for rebase`

## Part C5d.4 — mv and sparse-checkout refuse no marker

### Context

Lands the fourth commit for design commit 5d, with the design's message. Files (6):

- `src/application/commands/mv.ts` — `mv`.
- `src/application/commands/sparse-checkout.ts` — `assertSparseReady`.
- `test/unit/application/commands/mv.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/unit/application/commands/pending-rebase-marker.test.ts`
- `test/integration/pending-marker-policy-interop.test.ts` — 54 rows.

**Precondition: commit 1b.** `mv` and every sparse verb keep every stage of an unmerged path. Without
1b, removing these checks turns 21 refusals into dropped stages (edge M). Before writing code, check
that 1b's `rewriteStageZero` is in mv.ts and in the sparse apply path. If it is not, stop and report a
blocker.

**Source edits:**
- mv.ts `mv` (line 155): `await assertNoPendingOperation(ctx);` at line 163 becomes
  `await assertNoRefusingMarker(ctx, 'mv');`. The import at lines 68-72 drops
  `assertNoPendingOperation`.
- sparse-checkout.ts `assertSparseReady` (line 82): line 86 becomes
  `await assertNoRefusingMarker(ctx, 'sparse-checkout');`. The import at lines 38-42 drops
  `assertNoPendingOperation`.
- Both rows are `[]`: the call reads no marker. Keep the call so that the next marker git adds is a
  row, not a code change (design). After this part `assertNoPendingOperation` has one caller,
  commit.ts line 120. It keeps its signature and stays re-exported by the shim.

**Verdict changes:** `mv` and every sparse-checkout verb (list, set, add, reapply, disable) now run
under any marker. They keep every stage (1b). The 1c `unmerged` field reports the unmerged paths a
sparse verb leaves. No returning call starts throwing.

**Unit rows:**
- mv.test.ts (`seedAndStage(workingTree)` line 26, `exists`, `readWork`): "Given MERGE_HEAD over a
  clean index" > "When mv runs" > "Then it moves the file" (today `OPERATION_IN_PROGRESS { merge }`).
- sparse-checkout.test.ts: rewrite "Given a pending merge" > "When sparseCheckout list" > "Then
  throws OPERATION_IN_PROGRESS" (line 199). New form: "Then it lists", asserting the `list` result
  for `seedRepoWithTree()` (line 118) with a MERGE_HEAD written.
- pending-rebase-marker.test.ts: move `mv` and `sparseCheckoutSet` from `CONSUMERS` to the "proceeds"
  block C5d.2 created, Then "it runs" (`'resolved'`). `CONSUMERS` keeps cherryPickRun, revertRun and
  rebaseRun.

**Interop rows (54):** mv, spset, spdis × 18 states each (all 20 but st and am, which are 1b's).

| States | git / tsgit after the fix | Red now |
|---|---|---|
| none, seqn, amr, bis, asr | rc 0 / runs | GUARD (no marker tsgit checks; am's marker is not in `PENDING_MARKERS`) |
| mgr, cpr, rvr, seqr, rbr, rbar | rc 0 / runs | RED: `OPERATION_IN_PROGRESS` |
| cp, rv, mg, rb, seq, rba, mas | rc 0 / runs, the three stages of c kept (1b) | RED: `OPERATION_IN_PROGRESS` |

Per command: 5 GUARD and 13 RED. In total, 39 rows are red. Under seed2, cone `set dir` keeps the top-level files (cone mode always
includes them), so no file leaves the patterns. These rows cannot meet edge O (commit 5i).

### TDD steps

1. RED (unit): the mv row and the rewritten sparse list row, both failing with
   `OPERATION_IN_PROGRESS { merge }`.
2. RED (interop): the 54 rows. 39 fail with `OPERATION_IN_PROGRESS`, 15 pass. Any other result is a
   blocker.
3. GREEN: the two calls. Rerun: all green. Then edit pending-rebase-marker.test.ts and run it green.
4. REFACTOR: drop the unused imports.
5. GUARD: test/unit/application/commands/mv*.test.ts, sparse-checkout*.test.ts,
   internal/apply-sparse-checkout*.test.ts, and the mv and sparse interop files
   (test/integration/mv-*interop.test.ts, sparse-checkout*interop.test.ts,
   unmerged-index-writers-interop.test.ts). Then the whole policy file: its 215 rows so far (1b's 6
   and these 209) are green.

### Gate

```bash
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/mv.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/pending-rebase-marker.test.ts test/integration/pending-marker-policy-interop.test.ts
npm run check:dead-code
npx vitest run test/unit/application/commands/ test/integration/unmerged-index-writers-interop.test.ts
```

### Commit

`fix(repo-state): refuse under an operation in progress only where git refuses, per command`

## Part C5e.1 — a shared no-commit twin seed

### Context

The first of four commits for design commit 5e. Test infrastructure only, with no src delta. Files (3):

- `test/integration/no-commit-state-fixtures.ts` — new.
- `test/integration/cherry-pick-interop.test.ts` — one GUARD row.
- `test/integration/revert-interop.test.ts` — one GUARD row.

**Why a split.** One source change (`runNoCommitReplay`) moves rows in three interop files and two
unit suites, across three source files. That is 8 or more files, and plan-lint blocks more than 6.
The seed both interop files need lands first, with the two rows that are already green. C5e.2 to
C5e.4 then each carry one source behaviour with its own red rows.

**The fixture module** (named with dictionary words: no, commit, state, fixtures; cspell-checked). It
exports:
- `buildNoCommitSeed(root: string): string`, which builds the none state with real git, through
  `runGit` from ./interop-helpers.js with a scrubbed env, identity `a <a@a>`, and
  `GIT_AUTHOR_DATE`, `GIT_COMMITTER_DATE` `1700000000 +0000`. The history is the policy seed of
  C5d.1 without the peer: keep, c=base on base; u3 adds n; u4 adds o; u5 sets c; x sets c to "x\n";
  main: a stash entry, then c=main, then c=main2; ff. It returns the seed directory, built once per
  file in `beforeAll`.
- `copyTwins(seed, root, label): { git: string; ours: string }`: copies the seed twice.
- `runGitSteps(dir, steps: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<number>`: runs each
  argv with `-c core.editor=true -c commit.gpgsign=false` and the fixed dates, and returns the exit
  codes.
- `noCommitState(dir)`: every work-tree file (path, mode, bytes), `ls-files -s -v`, `rev-parse
  HEAD`, `cat-file commit HEAD`, `for-each-ref` without refs/stash, and the contents of MERGE_MSG,
  CHERRY_PICK_HEAD, REVERT_HEAD, AUTO_MERGE, ORIG_HEAD, sequencer/todo, sequencer/head,
  sequencer/opts, sequencer/abort-safety, plus whether the sequencer directory exists.
- `withFixedClock(run)`: runs the tsgit side under `vi.useFakeTimers({ toFake: ['Date'] })`,
  `vi.setSystemTime(1_700_000_000_000)`, then restores real timers. tsgit opens the twin with
  `openRepository({ cwd })` from src/index.node.js.

Commit ids match between the twins: git's fixed dates and tsgit's frozen clock, with the config
identity `a`, give equal commits on the designers' spike. Rows compare `noCommitState` in full.

**Rows of this part (GUARD, both green at the base):**
- cherry-pick-interop.test.ts, a new top-level `describe.skipIf(!GIT_AVAILABLE)('no-commit state
  interop', …)` with a `describe.each` over a row array, built with `flatMap`. Row cp1-commitm: git
  `cherry-pick -n u3`, then `commit -qm given`; tsgit
  `repo.cherryPick.run({ commits: ['u3'], noCommit: true })`, then `repo.commit({ message: 'given' })`
  (`CommitOptions` commit.ts line 65). Then `noCommitState` is equal: the commit is "given", one
  parent, MERGE_MSG gone in both.
- revert-interop.test.ts, the same describe and shape. Row rv1-commitm: git `revert -n HEAD`, then
  `commit -qm given`; tsgit `repo.revert.run({ commits: ['HEAD'], noCommit: true })`, then
  `repo.commit({ message: 'given' })`.

Both files keep their existing `@proves` headers. Extend their `surface`, `unique` lines only if
check:test-pyramid asks for it. The new describe blocks use the Given/When/Then split and AAA, with
`sut` bound to the tsgit step.

### TDD steps

1. GUARD: write the fixture module and the two rows. Run them: both pass. tsgit leaves no MERGE_MSG
   after `-n` and git's `commit -m` removes it, so the states are equal (designers' classification:
   already-matches). A failure means the fixture differs from the design's seed, which is a blocker.
2. No GREEN step: there is no src delta.

### Gate

```bash
npx vitest run test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check test/integration/no-commit-state-fixtures.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/no-commit-state-fixtures.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
npm run check:test-pyramid
```

### Commit

`test(cherry-pick): share the no-commit twin seed of the cherry-pick and revert interop rows`

## Part C5e.2 — the -x footer in a resumed no-commit message

### Context

The second commit for design commit 5e. It closes the ledger entry "a resumed --no-commit sequence run
with -x writes MERGE_MSG without the footer". Files (4):

- `src/application/commands/internal/replay-sequence.ts` — `ReplayCommand.writeNoCommitMarkers`,
  `resumeNoCommitReplay`.
- `src/application/commands/cherry-pick.ts` — `CHERRY_PICK_COMMAND.writeNoCommitMarkers`, a new
  `noCommitDraft`.
- `test/unit/application/commands/cherry-pick.test.ts`
- `test/integration/cherry-pick-interop.test.ts` — 1 row.

**Source edits:**
- replay-sequence.ts `ReplayCommand.writeNoCommitMarkers` (line 92) gains a fourth parameter
  `opts: SequencerOpts`. Its doc says the opts carry `-x` into the draft. `resumeNoCommitReplay` (line
  310) passes `resume.opts` at both calls (lines 320 and 327).
- cherry-pick.ts: add, after `messageDraft` (line 242):

  ```ts
  /** git's no-commit MERGE_MSG: the source message, `-x`-stamped and ending in a newline. */
  const noCommitDraft = (message: string, source: ObjectId, recordOrigin: boolean): string =>
    recordOrigin ? `${appendCherryPickOrigin(message, source)}\n` : message;
  ```

  `CHERRY_PICK_COMMAND.writeNoCommitMarkers` (line 134) becomes
  `(ctx, { source, cData }, conflicts, opts) => writeMergeMsg(ctx, withConflictBlock(noCommitDraft(cData.message, source, opts.recordOrigin), conflicts))`.
  `conflictMergeMsg` trims trailing whitespace, so the added newline does not change the conflicted
  form.
- revert.ts is not edited. Its `writeNoCommitMarkers` takes three parameters, and a function with
  fewer parameters is assignable. Revert has no `-x`.
- test/unit/application/commands/internal/replay-sequence.test.ts builds its `ReplayCommand` stub
  `as unknown as ReplayCommand` (line ~118), so it needs no edit.

**git's rule** (probed while planning, git 2.56.1, scrubbed, on the none seed):
1. `cherry-pick -n x` stops: c unmerged, rc 1.
2. `cherry-pick -n -x u3 u4` refuses "your index file is unmerged", rc 128. It writes sequencer with
   opts `no-commit = true` and `record-origin = true`.
3. `checkout HEAD -- c` restores the index.
4. `cherry-pick --continue` drops u3, which was todo's first entry, applies u4 unstaged, and leaves
   MERGE_MSG `u4\n\n(cherry picked from commit <u4's full id>)\n` with no sequencer. rc 0.

At step 4, tsgit today leaves MERGE_MSG `u4\n` with no footer.

**Unit row**, cherry-pick.test.ts, in describe 'cherryPick resume — a refused --no-commit sequence'
(line 2156). Extend `refusedNoCommit` with an options object
`extra: Pick<CherryPickRunInput, 'recordOrigin'> = {}`, spread into the run (no boolean parameter).
Add the row: "Given the refused -x no-commit sequence, its unmerged entry resolved to HEAD" > "When it
continues" > "Then MERGE_MSG is the second pick's message, a blank line, the footer naming it, and one
newline". The expected value is `` `c2 add g\n\n(cherry picked from commit ${feature})\n` ``. The
sibling row at line 2187 expects the message 'c2 add g\n'.

**Interop row** (no-commit describe from C5e.1). Row "-x resume": steps 1 and 3 run with real git in
both twins, as preparation. Steps 2 and 4 run with each tool. tsgit step 2 is
`repo.cherryPick.run({ commits: ['u3', 'u4'], noCommit: true, recordOrigin: true })`, expected to throw
`{ code: 'WORKING_TREE_DIRTY', localChanges: ['c'], untracked: [] }` (assert `.data`; git rc 128).
Step 4 is `repo.cherryPick.continue()` (`CherryPickNamespace`,
internal/cherry-pick-namespace.ts line 18), expected to return `{ kind: 'no-commit', sources: [u4] }`
(git rc 0). Then `noCommitState` is equal.

### TDD steps

1. RED (unit): the resumed -x row fails: MERGE_MSG is `c2 add g\n`, with no footer.
2. RED (interop): the -x resume row fails on MERGE_MSG only.
3. GREEN: the parameter, the two passes in `resumeNoCommitReplay`, `noCommitDraft`. Rerun: green.
4. GUARD: test/unit/application/commands/cherry-pick*.test.ts, revert*.test.ts,
   internal/replay-sequence.test.ts, and test/integration/cherry-pick-interop.test.ts and
   revert-interop.test.ts pass.

### Gate

```bash
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts
npx vitest run test/unit/application/commands/
```

### Commit

`fix(cherry-pick): keep the -x footer in the draft a resumed no-commit sequence leaves, as git does`

## Part C5e.3 — a stopped no-commit sequence keeps its sequencer

### Context

The third commit for design commit 5e, and the breaking one (R-1458). Files (6):

- `src/application/commands/internal/replay-sequence.ts` — `runNoCommitReplay`.
- `src/application/commands/cherry-pick.ts` — the no-commit call in `cherryPickRun`.
- `src/application/commands/revert.ts` — the no-commit call in `revertRun`.
- `test/unit/application/commands/cherry-pick.test.ts`
- `test/integration/cherry-pick-interop.test.ts` — 2 rows.
- `test/integration/revert-interop.test.ts` — 2 rows.

**Source edits:**
- replay-sequence.ts `runNoCommitReplay` (line 281) gains `resume: NoCommitResume` (interface at line
  298: `seq`, `opts`, `currentHead`). In its conflict arm, before it returns
  `noCommitConflict(replayed, todo.length)`, call
  `await stopSequence(ctx, command, { ...resume, remaining: todo.slice(replayed.at) }, resume.opts);`.
  `stopSequence` (line 429) writes only for `seq.multiPick`. The markers come in C5e.4. Replace the
  doc comment ("Unlike git, a fresh run writes no MERGE_MSG …") with what the run now leaves.
- cherry-pick.ts `cherryPickRun` line 330:
  `return runNoCommitReplay(ctx, CHERRY_PICK_COMMAND, todo, { seq, opts: { ...sequencerOptsOf(opts), noCommit }, currentHead: ourId });`.
- revert.ts `revertRun` line 291:
  `return runNoCommitReplay(ctx, REVERT_COMMAND, todo, { seq, opts: { ...REVERT_SEQUENCER_OPTS, noCommit }, currentHead: ourId });`.
- Both values already exist at the call: `assertIndexAcceptsRun` takes the same ones. Write the opts
  once in a local `const` if biome or jscpd flags the repetition.
- git writes the sequencer before the first replay. tsgit writes it after the replays. Both leave the
  same files on every observable path: a run that cannot start fails in `assertIndexAcceptsRun`,
  which already writes the sequencer (`stopThenRethrow`).

**Breaking (D-3, R-1458).** A no-commit cherry-pick or revert sequence started over the sequencer
that a conflicted no-commit sequence now leaves (its conflict staged) used to return. It now throws
`OPERATION_IN_PROGRESS`, from 5c's `assertNoSequenceInProgress`. A committing sequence there used to
throw `WORKING_TREE_DIRTY` and now throws `OPERATION_IN_PROGRESS` (D-6). A single pick or revert
still runs (R-1448).

**Unit rows**, cherry-pick.test.ts. The design put the first row in replay-sequence.test.ts. It is
written here to keep the part within 6 files: it runs through `cherryPickRun`. `seedCleanThenConflict`
is at line 211 and `seedDoubleConflict` at line 239; extend one into three commits where the second
conflicts.
- "Given a fresh no-commit run of three commits whose second conflicts" > "When it returns" > "Then
  the sequencer todo holds the stopped commit and the third, opts holds `no-commit = true`, and head
  and abort-safety are written".
- "Given the sequencer a conflicted no-commit sequence left, its conflict staged" > "When a no-commit
  sequence runs" > "Then it throws `{ code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' }`"
  (it returned). Under the same Given, "When a committing sequence runs" > "Then the same" (it threw
  `WORKING_TREE_DIRTY`).
- GUARD: "Given a clean no-commit run of two commits" > "Then no sequencer is written" (the existing
  row at line 1296 already shows this; assert the sequencer is absent there if it does not).

**Interop rows** (the no-commit describes from C5e.1; git with `core.editor=true`):

| Row | git steps | tsgit steps |
|---|---|---|
| cpNX-abort | `cherry-pick -n u3 x u4` (rc 1), `cherry-pick --abort` (rc 0) | `cherryPick.run({ commits: ['u3', 'x', 'u4'], noCommit: true })` → conflict, `cherryPick.abort()` |
| cpNX-skip | the same run, `cherry-pick --skip` (rc 0) | the run, `cherryPick.skip()` → `{ kind: 'no-commit' }` |
| rvN-abort | `revert -n HEAD HEAD~2` (rc 1), `revert --abort` | `revert.run({ commits: ['HEAD', 'HEAD~2'], noCommit: true })`, `revert.abort()` |
| rvNX-abort | `revert -n HEAD~2 HEAD~1` (rc 1), `revert --abort` | `revert.run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true })`, `revert.abort()` |

All 4 are RED today. The follower throws `NO_OPERATION_IN_PROGRESS` because no sequencer was left,
where git restores the pre-run tree (abort) or applies u4 (skip). After this part they match: the
follower clears every state file, so the full-id todo (commit 5h) is never compared.

### TDD steps

1. RED (unit): the stopped-sequence row (no sequencer today) and the two refusal rows (today: return,
   and `WORKING_TREE_DIRTY`).
2. RED (interop): the 4 rows, failing on the follower's verdict and the work tree.
3. GREEN: the parameter, the `stopSequence` call, the two call sites. Rerun: all green.
4. REFACTOR: `runNoCommitReplay` stays under 20 lines.
5. GUARD: test/unit/application/commands/cherry-pick*.test.ts, revert*.test.ts,
   internal/replay-sequence.test.ts, sequencer-state.test.ts, and every cherry-pick and revert
   interop file. A revert.test.ts row that asserts no sequencer after a stopped no-commit revert
   sequence is outside this part's files. If one turns red, report a blocker. None was found while
   planning: the row at revert.test.ts line ~1389 asserts only `remaining`.

### Gate

```bash
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
npx vitest run test/unit/application/commands/
```

### Commit

`fix(cherry-pick)!: keep the sequencer a stopped no-commit sequence leaves, as git does`

## Part C5e.4 — the message and the revert marker a fresh no-commit run leaves

### Context

The fourth commit for design commit 5e. Files (6):

- `src/application/commands/internal/replay-sequence.ts` — `runNoCommitReplay`, `resumeNoCommitReplay`,
  a new private `applyNoCommit`.
- `test/unit/application/commands/cherry-pick.test.ts`
- `test/unit/application/commands/revert.test.ts`
- `test/integration/cherry-pick-interop.test.ts` — 12 rows.
- `test/integration/revert-interop.test.ts` — 9 rows.
- `test/integration/start-refresh-interop.test.ts` — the 5 F `-n` rows held since commit 5c.

**Source edit** (the design's shape):

```ts
const applyNoCommit = async (ctx, command, todo, resume: NoCommitResume): Promise<NoCommitResult> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const replayed = await accumulateReplays(ctx, lock, command, todo);
    if (replayed.kind === 'conflict') {
      await command.writeNoCommitMarkers(ctx, replayed.replayed, replayed.conflicts, resume.opts);
      await stopSequence(ctx, command, { ...resume, remaining: todo.slice(replayed.at) }, resume.opts);
      return noCommitConflict(replayed, todo.length);
    }
    await lock.commit(replayed.index.entries, 'replace');
    if (replayed.last !== undefined)
      await command.writeNoCommitMarkers(ctx, replayed.last, undefined, resume.opts);
    return { kind: 'no-commit', sources: todo };
  } finally {
    await lock.release();
  }
};

export const runNoCommitReplay = (ctx, command, todo, resume) => applyNoCommit(ctx, command, todo, resume);

export const resumeNoCommitReplay = async (ctx, command, rest, resume) => {
  const result = await applyNoCommit(ctx, command, rest, resume);
  if (result.kind === 'no-commit') await clearSequencer(ctx);
  return result;
};
```

- `applyNoCommit` may need an extracted helper for its conflict arm to stay under 20 lines.
  `resumeNoCommitReplay`'s `clearSequencer` now runs after the lock is released; the files it leaves
  are the same.
- Cherry-pick's markers write MERGE_MSG: `noCommitDraft` from C5e.2, with the conflict block on a stop.
  Revert's markers write REVERT_HEAD and the `Revert "…"` MERGE_MSG (revert.ts line 131).
- After the run: cherry-pick writes no CHERRY_PICK_HEAD, so `continue`, `skip` and `abort` after a
  single `-n` pick keep refusing `NO_OPERATION_IN_PROGRESS`, as git's "no cherry-pick or revert in
  progress" does. A revert's REVERT_HEAD makes `revert.continue` commit the draft, `skip` and `abort`
  reset, and `commit({ message: '' })` take MERGE_MSG (commit reads MERGE_MSG under a marker).
- REVERT_HEAD now refuses no command: C5d's table has no REVERT row. That is why commit 5d precedes 5e.
- Not breaking (D-3): `revert.continue`, `revert.skip` and `revert.abort` after a no-commit revert
  threw `NO_OPERATION_IN_PROGRESS`, and `commit({ message: '' })` threw `EMPTY_COMMIT_MESSAGE`. They
  now return.

**Unit rows:**
- cherry-pick.test.ts:
  - "Given recordOrigin" > "When a clean no-commit pick runs" > "Then MERGE_MSG ends with the footer
    and one newline" (RED: no MERGE_MSG today).
  - The design's replay-sequence.test.ts rows, moved here: the three-commit run stopping on its
    second → "MERGE_MSG holds the stopped commit's message and the `# Conflicts:` block" (RED); "Given
    a clean two-commit no-commit run" → "MERGE_MSG holds the last message and no sequencer is
    written" (RED on MERGE_MSG).
- revert.test.ts:
  - Rewrite the two rows that assert today's divergence:
    - "Given --no-commit and a staged change on a path the revert does not touch" (line ~1133): it
      asserts REVERT_HEAD and MERGE_MSG are absent. Assert REVERT_HEAD = c2 and MERGE_MSG = the
      `Revert "…"` draft.
    - "Given a conflicting revert with --no-commit" (line ~1152), whose Then is "persists no resume
      state": REVERT_HEAD = c2, and MERGE_MSG = the draft with `# Conflicts:`.
  - Add "Given a clean no-commit revert" > "When it returns" > "Then REVERT_HEAD names the reverted
    commit, and `revertContinue` commits the draft" (RED: no REVERT_HEAD; continue throws
    `NO_OPERATION_IN_PROGRESS`).

**Interop rows** (C5e.1's describes; git with `core.editor=true`; "add" = `add c` with each tool, git
`add c` / `repo.add(['c'])`; followers: git `commit` (editor form, which strips comments) ↔
`repo.commit({ message: '' })`, `--continue`, `--abort`, `--skip` ↔ the namespace calls):

cherry-pick file (12), all RED today on MERGE_MSG (and on the follower where noted):

| Row | git steps | Expected tsgit |
|---|---|---|
| cp1 | `cherry-pick -n u3` | no-commit; MERGE_MSG `u3\n` |
| cp1x | `cherry-pick -n -x u3` | MERGE_MSG `u3\n\n(cherry picked from commit <u3>)\n` |
| cp1-cont, cp1-abort, cp1-skip | cp1 then `--continue`, `--abort`, `--skip`, rc 128 | the follower throws `NO_OPERATION_IN_PROGRESS { cherry-pick }`; MERGE_MSG kept |
| cpN | `cherry-pick -n u3 u4` | MERGE_MSG `u4\n`; no sequencer |
| cpN-cont, cpN-abort | cpN then `--continue`, `--abort`, rc 128 | `NO_OPERATION_IN_PROGRESS` |
| cpX | `cherry-pick -n x` (rc 1) | conflict; MERGE_MSG `x\n\n# Conflicts:\n#\tc\n` |
| cpX-abort, cpX-skip | cpX then `--abort`, `--skip`, rc 128 | `NO_OPERATION_IN_PROGRESS` |
| cpX-cont | cpX, add, `--continue`, rc 128 | `NO_OPERATION_IN_PROGRESS` |

revert file (9), all RED today:

| Row | git steps | Expected tsgit |
|---|---|---|
| rv1 | `revert -n HEAD` | REVERT_HEAD = main2's id; MERGE_MSG `Revert "main2"…` |
| rv1-commit | rv1, `commit` | commits the draft (today `EMPTY_COMMIT_MESSAGE`) |
| rv1-cont | rv1, `revert --continue` | `{ kind: 'reverted' }` with the commit |
| rv1-abort | rv1, `revert --abort` | resets to HEAD |
| rv1-skip | rv1, `revert --skip` | `{ kind: 'reverted', commits: [] }` |
| rvX | `revert -n HEAD~1` (rc 1) | conflict; REVERT_HEAD; MERGE_MSG with the block |
| rvX-commit | rvX, add, `commit` | commits; comments stripped, as git's editor form strips them |
| rvX-abort | rvX, `revert --abort` | resets |
| rvX-cont | rvX, add, `revert --continue` | commits |

start-refresh file (5): the F states of commit 5c (cpr, mgr, rvr, seqr, none) × git `cherry-pick -n u3`
↔ `repo.cherryPick.run({ commits: ['u3'], noCommit: true })`. git rc 0 rewrites MERGE_MSG to u3's
message and keeps the markers (`-n` removes nothing). After 5c tsgit runs but leaves the old MERGE_MSG
(or none for none), so all 5 are RED. The file's comparison applies (stat observables included).

**Held rows, not written in 5e** (never narrowed; the ledger gives them to later commits):
- 5g: cp1-commit, cpN-commit, cpX-commit, cpNX-commit (4; edge L).
- 5h: cpNX, cpNX-cont, cpNXx, cpNXx-cont, rvN, rvN-commit, rvNX, rvNX-cont, rvNX-commit (9; the
  full-id todo).

5e has written 28 rows in the two files: 1 in C5e.1 per file, 1 in C5e.2, 2 + 2 in C5e.3, and 12 + 9
here.

### TDD steps

1. RED (unit): the footer row, the two moved MERGE_MSG rows, the REVERT_HEAD + continue row. Run them:
   no MERGE_MSG or REVERT_HEAD is written.
2. RED (interop): the 26 rows. Each fails on MERGE_MSG, REVERT_HEAD, or the follower's verdict, as the
   tables say. A row failing on anything else (notably the commit text of rvX-commit) is a blocker.
3. GREEN: `applyNoCommit`, the two wrappers. Rerun: unit and interop green. Then rewrite the two
   revert.test.ts rows listed above and run the suite green.
4. REFACTOR: each function stays under 20 lines.
5. GUARD: test/unit/application/commands/cherry-pick*.test.ts, revert*.test.ts, commit*.test.ts,
   internal/replay-sequence.test.ts (line ~121: an empty resume writes nothing), and every
   cherry-pick, revert and start-refresh interop row so far. pending-marker-policy-interop.test.ts
   stays green: no row has a no-commit revert behind it.

### Gate

```bash
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/replay-sequence.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/start-refresh-interop.test.ts
npx vitest run test/unit/application/commands/ test/integration/pending-marker-policy-interop.test.ts
```

### Commit

`fix(cherry-pick): leave git's no-commit state: the message and the revert marker`

## Part C5f — clear a leftover merge or cherry-pick marker at each rebase pick

### Context

Lands commit 5f. It follows 5e and needs 5d (the `rebase` row of the marker policy is
`[AM, REBASE]`, so `rebase.run` runs under `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` and
a stopped sequence). It needs no later commit. Public surface: **none**. The new export
`clearLeftoverPickState` is internal (commands/internal/, consumed only by rebase.ts). No
barrel, facade, error code, reports/api.json or doc-coverage gate is touched.

Files (4):

- `src/application/commands/internal/merge-state.ts` — the new remover.
- `src/application/commands/rebase.ts` — two call lines.
- `test/unit/application/commands/rebase.test.ts` — unit rows.
- `test/integration/pending-marker-policy-interop.test.ts` — 44 rows: the 5 edge N rows of the
  policy matrix and 39 rebase rows. Commit 5d created this file.

**git's rule** (git 2.56.1; design section "The folded rebase marker clearing"):

- Each pick, clean or stopped, removes `MERGE_HEAD`, `CHERRY_PICK_HEAD` and `MERGE_MSG` before
  its merge. A stop then writes its own `MERGE_MSG`.
- `MERGE_MODE` stays until the commit that concludes a stop. tsgit already removes it there:
  `commitStoppedResolution` (rebase.ts line 1534) calls `removeCommittedState` at line 1556,
  and that removes `MERGE_HEAD`, `MERGE_MSG`, `MERGE_MODE` and `SQUASH_MSG`.
- `REVERT_HEAD`, `SQUASH_MSG` and sequencer/ stay.
- A rebase with no pick keeps every marker: up to date, an empty todo, a todo of drops only.
- `--abort` removes every marker, in both tools already.

**The history corruption this removes.** Over a leftover `MERGE_HEAD` the first pick stops. The
marker is still there, so `continueStop` (rebase.ts line 1451) reads it at line 1457:
`const mergeParents = (await readMergeHeads(ctx)) ?? [];`. `commitResolution` then commits the
resolution with **two parents**. After the fix the marker is gone at the stop, so the commit has
one parent. Do not edit `continueStop`: the fix acts at the pick.

**The source today:**

- merge-state.ts already imports `removeIfPresent` from
  ../../primitives/internal/fs-probes.js. Its signature is
  `removeIfPresent(fs: FileSystem, path: string): Promise<void>` (fs-probes.ts line 90). It
  tolerates only absence. It has the private `mergeHeadPath(ctx)` (line 33) and the export
  `clearMergeMsg(ctx)` (line ~130: an `exists` check, then `rm`). No single remover for
  `MERGE_HEAD` exists: `clearMergeStopFiles` also removes `MERGE_MODE`, so it does not fit.
- `clearCherryPickHead(ctx: Context): Promise<void>` is in
  src/application/commands/internal/cherry-pick-state.ts line 24 (`deleteRootRef` on
  `CHERRY_PICK_HEAD`, which tolerates absence). cherry-pick-state.ts does not import
  merge-state.ts, so importing it from merge-state.ts makes no cycle.
- The flat loop: `replayFrom` (rebase.ts line 1008) runs `beginReplay`, then for each line
  `settleStagedCheck`, `removeAutoMerge`, then `replayLine` (line 743). `replayLine` sends a
  pick to `replayOne` (line 466). The body of `replayOne` today:

  ```ts
  const replayOne = async (ctx, source, cData, ourId, { reflogAction, onEmpty }) => {
    if (cData.parents[0] === ourId) return fastForwardReplayed(ctx, source, reflogAction);
    const outcome = await mergeUnderLock(ctx, source, cData, ourId);
  ```

  `label`, `reset` and `merge` lines never reach `replayOne`, so they clear nothing. That is
  git's rule: only a pick clears. A `merge` line in a `rebaseMerges` todo is not probed: leave it
  alone.
- The interactive loop: `replayInstruction` (line 2394) → `replayStep` → `stepPick` (line
  2002), `stepEdit`, `stepReword` (lines 2094–2096) → `produceOnto` (line 1975). Its body today:

  ```ts
  const produceOnto = async (ctx, inst, cData, head, reflog, onEmpty): Promise<Produced> => {
    if (cData.parents[0] === head) return fastForwardProduced(ctx, inst.oid);
    const outcome = await mergeUnderLock(ctx, inst.oid, cData, head);
  ```

  A squash group's first line is a `pick`, so it goes through `produceOnto`. `meldGroupMember`
  (line 2250, the `squash` and `fixup` lines) does not. The design names `produceOnto` only.
  Leave `meldGroupMember` unchanged: a squash or fixup line always follows a pick that has just
  cleared, so the two placements leave the same files (see Notes G4).

**Target code:**

```ts
// merge-state.ts — beside clearMergeMsg; add `import { clearCherryPickHead } from './cherry-pick-state.js';`
/** git's pick drops what a leftover merge or cherry-pick left; `MERGE_MODE` waits for the commit. */
export const clearLeftoverPickState = async (ctx: Context): Promise<void> => {
  await removeIfPresent(ctx.fs, mergeHeadPath(ctx));
  await clearCherryPickHead(ctx);
  await clearMergeMsg(ctx);
};
```

```ts
// rebase.ts — extend the merge-state import (line 121) with clearLeftoverPickState
const replayOne = async (/* unchanged */) => {
  await clearLeftoverPickState(ctx);
  if (cData.parents[0] === ourId) return fastForwardReplayed(ctx, source, reflogAction);
  …
};
const produceOnto = async (/* unchanged */) => {
  await clearLeftoverPickState(ctx);
  if (cData.parents[0] === head) return fastForwardProduced(ctx, inst.oid);
  …
};
```

A pick that fast-forwards clears too, because the call comes before the fast-forward test (an
unprobed corner, design "Out of scope"). No new error code. No type change. The policy row of
`rebase` stays `[AM, REBASE]`.

**Unit suite** — rebase.test.ts (memory adapter). Helpers in the file: `seedDivergent()` (line
123: main = base + m1, topic = base + t1 + t2, HEAD on topic; it returns `{ ctx, mainTip }`),
`seedConflict(ctx?)` (line 1449: it already RUNS `rebaseRun(ctx, { upstream: 'main' })` and
stops on t2, so plant the markers in a copy of its body before the run: add a local
`seedConflictUnder(markers)` that does the same seeding, writes the markers, then runs),
`seedLinear()` (line 1985: main = base, c1, c2, c3), `readCommit`, `resolveRef`,
`gitFileExists(ctx, name)` (line 6543; move it above the new describe if it is declared later),
`work(ctx, name)`, `add`. A marker is planted raw:
`ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${oid}\n`)`. `oid` must be a commit
that exists (`mainTip`), because `readMergeHeads` validates the id and the 2-parent commit
needs a real parent. Use `CHERRY_PICK_HEAD` = `${mainTip}\n`, `MERGE_MSG` = `'leftover\n'`,
`MERGE_MODE` = `''`. Add one new describe at the end of the file:
`describe('rebase — leftover merge and cherry-pick markers', …)`.

**Interop rows** — added to test/integration/pending-marker-policy-interop.test.ts. Before
writing, read its header, its seed builder (one `case` per state name, built with real git
into the file's temp root) and its cell runner (it copies a state twice, refreshes both copies
with real git `update-index -q --refresh`, runs the git steps in one copy and the tsgit act in
the other, then compares every work-tree file with bytes and mode, `ls-files -s -v`, `HEAD` and
its parents, every ref, the stash list, the state files and the sparse files and keys, plus the
verdict class). Reuse them. Do not write a second runner. If 5d's runner takes a single git
argv per cell, extend its row type with an optional list of git steps, without changing its
existing rows.

States (design "The folded marker policy"; seed = the file's history: `keep`, `c` = "base",
branches `base`, `u3` (adds `n`), `u4` (adds `o`), `u5`, `x` (`c` = "x"), then main = base →
main (`c` = "main") → main2 (`c` = "main2"), branch `ff` (adds `f`), remote `origin`):

| state | built by 5d's seed? | git steps after the seed |
|---|---|---|
| none | yes | — |
| mgr | yes | `merge --no-edit x` (conflicts), `checkout HEAD -- c` |
| cpr | yes | `cherry-pick x`, `checkout HEAD -- c` |
| rvr | yes | `revert --no-edit HEAD~1`, `checkout HEAD -- c` |
| seqr | yes | `cherry-pick x u3`, `checkout HEAD -- c` |
| **sqr** | **no: add this `case` to the seed** | `merge --squash x` (conflicts), `checkout HEAD -- c` (it leaves `SQUASH_MSG`, `MERGE_MSG` and `AUTO_MERGE`, and no marker) |

Commands (git twin runs with `core.editor=true`, as the seed does; tsgit types:
`RebaseRunInput` rebase.ts line 208, `RebaseInstruction` line 193, `RebaseNamespace`
internal/rebase-namespace.ts line 17, `AddOptions` add.ts line 149):

| key | git steps | tsgit act |
|---|---|---|
| rb (clean) | `rebase u3` | `repo.rebase.run({ upstream: 'u3' })` |
| rbutd (up to date) | `rebase base` | `repo.rebase.run({ upstream: 'base' })` |
| rbff (empty todo) | `rebase ff` | `repo.rebase.run({ upstream: 'ff' })` |
| rbstop | `rebase x` (stops on main) | `repo.rebase.run({ upstream: 'x' })` → `kind: 'conflict'` |
| rbabort | `rebase x`, `rebase --abort` | `run({ upstream: 'x' })`, then `repo.rebase.abort()` |
| rbcont | `rebase x`, write `c` = "r\n", `add c`, `rebase --continue` (it stops again, on main2) | `run({ upstream: 'x' })`, `writeFileSync(join(dir, 'c'), 'r\n')`, `repo.add(['c'], {})`, `repo.rebase.continue()` |
| rbi (`rebase -i`, two picks) | `-c sequence.editor=true rebase -i u3` | `run({ upstream: 'u3', interactive: [{ action: 'pick', oid: 'HEAD~1' }, { action: 'pick', oid: 'HEAD' }] })` |

The edge N rows (5): `rb` × mgr, cpr, seqr, and pull rebasing × cpr, seqr. A pull row uses the
pull-rebasing act of 5d's rows on the same states: git `pull --rebase origin u3`, tsgit
`PullOptions` (pull.ts line 60) `{ remote: 'origin', ref: 'u3', rebase: true }` through the
bare peer behind `backendTransport`, with the peer URL normalised in `FETCH_HEAD` and the merge
message, as 5d's pull rows do.

The 39 rows: the 6 states × the 7 commands, minus `rb` × mgr, cpr, seqr (those are 3 of the
edge N rows). Build them with `flatMap` over `STATES × COMMANDS`, then `filter` out those 3
pairs. Name the array `PICK_MARKER_ROWS` and the 5 rows `LEFTOVER_PICK_ROWS`.

`rbcont` × mgr carries one extra assertion beyond the shared comparison: in the tsgit copy,
`git rev-list --parents -1 HEAD` (through the scrubbed `git()` of
test/integration/interop-helpers.ts) splits into exactly 2 fields, the commit and **one**
parent, and it equals git's. HEAD is the commit that concludes the first stop, because the
continue stops again on main2.

**Red at the start of this part** (after 5e, design "R-1455 rows"):

- The 5 edge N rows: tsgit keeps `MERGE_HEAD` (mgr) or `CHERRY_PICK_HEAD` (cpr, seqr). git
  removed them.
- 9 of the 39: `rbstop` × mgr, cpr, seqr (marker kept); `rbi` × mgr, cpr, seqr, rvr, sqr
  (`MERGE_MSG`, and the marker where there is one, kept); `rbcont` × mgr (a second parent from
  the leftover `MERGE_HEAD`, and every ref after it differs).
- The other 30 are GUARDs. They are green since 5d: no pick runs (`rbutd`, `rbff`), the abort
  removes everything in both tools (`rbabort`), the state has no marker a pick clears (none),
  or the commit concluding the stop already removes the marker (`rbcont` × cpr, seqr).

### TDD steps

One RED per function (`replayOne`, `produceOnto`, `clearLeftoverPickState`). Run each red
before its GREEN. If a RED passes, or fails for another reason, or a GUARD fails, stop and
report a blocker.

1. RED (unit, flat path, through `replayOne`): "Given a leftover MERGE_HEAD, CHERRY_PICK_HEAD,
   MERGE_MSG and MERGE_MODE" > "When a flat rebase picks cleanly" (`seedDivergent`, markers
   planted, `rebaseRun(ctx, { upstream: 'main' })`) > three `it`s, one per file: "Then
   MERGE_HEAD is gone", "Then CHERRY_PICK_HEAD is gone", "Then MERGE_MSG is gone", plus "Then
   MERGE_MODE stays". Each of the first three fails today: the file is still there.
   The `MERGE_MODE` row is a GUARD (nothing removes it during a clean rebase).
2. RED (unit, stop): "When the rebase stops on its first conflicting pick"
   (`seedConflictUnder`) > "Then MERGE_HEAD and CHERRY_PICK_HEAD are gone, MERGE_MSG holds the
   stop's own conflict draft and MERGE_MODE stays". Assert `MERGE_MSG` equals
   `conflictMergeMsg('t2\n', ['f.txt'])` from src/application/commands/internal/cherry-pick-state.ts.
   It fails today: `MERGE_HEAD` is still there.
3. RED (unit, history): "Given that stop resolved with add" > "When continued" > "Then the
   resolution commit has one parent and MERGE_MODE is gone". Write `f.txt` = "l1\nRESOLVED\n",
   run `add(ctx, ['f.txt'])` and `rebaseContinue(ctx)`. Read the topic tip and assert
   `parents.length === 1` and that `parents[0]` is the HEAD at the stop (the replayed t1, read
   from the topic tip's history before continuing). It fails today with 2 parents.
4. RED (unit, interactive, through `produceOnto`): `seedLinear` with the markers planted, then
   `rebaseRun(ctx, { upstream: base, interactive: [{ action: 'pick', oid: c2 }, { action:
   'pick', oid: c1 }] })` (a reorder, so neither pick fast-forwards). Then the three files are
   gone. It fails today. Add a second row with `[pick c1, pick c2, pick c3]`: they all
   fast-forward, and the clearing still happens (it comes before the fast-forward test). It
   fails today too.
5. GUARD (unit, write them with step 1): with the markers planted, "When every instruction is a
   drop" (`seedLinear`, three drops), "When the branch is already on its upstream"
   (`seedDivergent`, upstream = main's parent, as the AUTO_MERGE lifecycle row at line ~5160
   does), and "When the todo is empty" (it refuses `INVALID_OPTION`). Then `MERGE_HEAD`,
   `CHERRY_PICK_HEAD`, `MERGE_MSG` and `MERGE_MODE` all stay. These pass today: none of these
   paths reaches a pick, and nothing else removes these files.
6. RED (interop): add the `sqr` seed arm, `LEFTOVER_PICK_ROWS` and `PICK_MARKER_ROWS`. Run the
   file: exactly the 14 rows listed above fail, for the reasons listed. The 30 GUARDs and 5d's
   rows pass.
7. GREEN: `clearLeftoverPickState` in merge-state.ts, then the two call lines. Rerun steps 1–6:
   all green.
8. REFACTOR: none expected. Keep the new describe's arrange under 20 lines per helper. The
   `seedConflictUnder` helper takes a record of marker files, not a boolean.
9. GUARD (wider): every rebase and pull suite, unit and interop (`test/unit/application/commands/rebase*.test.ts`,
   `test/unit/application/commands/pull*.test.ts`, `test/integration/rebase-*-interop.test.ts`,
   `test/integration/pull-*-interop.test.ts`,
   `test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts`). If one is
   red, report a blocker, not a reorder.

### Gate

```bash
npx vitest run test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/merge-state.ts src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/merge-state.ts src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/rebase-reset-interop.test.ts test/integration/rebase-start-interop.test.ts test/integration/pull-rebase-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts
```

### Commit

`fix(rebase): clear a leftover merge or cherry-pick marker at each rebase pick, as git does`

## Part C5g — take MERGE_MSG as the commit draft whenever it exists

### Context

Lands commit 5g. It follows 5f. Its three held rows need 5e's no-commit state (`MERGE_MSG`
written by a no-commit pick). Its own rows need nothing. It shares no code with 5h. Public
surface: **none**: a private function changes, and so does a verdict (throwing → returning).
That is not breaking (D-3).

Files (3):

- `src/application/commands/commit.ts` — the draft lines.
- `test/unit/application/commands/commit.test.ts` — unit rows (one existing row rewritten).
- `test/integration/cherry-pick-interop.test.ts` — 7 rows in the no-commit block commit 5e
  added (see Notes G4 for the eighth row, which moves to 5h).

**git's rule** (git 2.56.1, builtin/commit.c; design section "The folded commit draft").
`commit({ message: '' })` models `git commit` with `core.editor=true`, so comment lines are
stripped. With no given message, git takes `MERGE_MSG` whenever the file exists, whatever marker
stands, with `SQUASH_MSG` prepended when it exists too. Otherwise it takes `SQUASH_MSG` alone.
The `prepare-commit-msg` source is `merge` over `MERGE_MSG`, and `squash` when `SQUASH_MSG` is
prepended. After the commit, git removes `MERGE_MSG`, `SQUASH_MSG`, `MERGE_MODE`, `MERGE_HEAD`,
`AUTO_MERGE`, `CHERRY_PICK_HEAD` and `REVERT_HEAD`. tsgit's cleanup already does that
(`removeCommittedState`, commit.ts line 183), so leave it unchanged.

**The source today** (commit.ts):

- Lines 128–135 in `commit`:

  ```ts
  const resolvingPending =
    mergeHead !== undefined || cherryPickHead !== undefined || revertHead !== undefined;
  // A given message never reads the drafts, as git's `-m` does not.
  const squashDraft = opts.message.length > 0 ? undefined : await readSquashMsg(ctx);
  const draftSource: DraftSource = resolvingPending ? 'merge' : 'message';
  const messageSource = messageSourceOf(opts.message, draftSource, squashDraft);
  const resolved = await resolveCommitMessage(ctx, opts, resolvingPending, squashDraft);
  ```

- `resolveCommitMessage(ctx, opts, usePendingDraft: boolean, squashDraft)` (line 272, private):

  ```ts
  if (opts.message.length > 0) return sanitizeMessage(opts.message, { allowEmpty });
  const pending = usePendingDraft ? ((await readMergeMsg(ctx)) ?? '') : '';
  return sanitizeMessage(stripComments(`${squashDraft ?? ''}${pending}`), { allowEmpty });
  ```

  With no marker the draft is `SQUASH_MSG` or nothing, so `commit({ message: '' })` throws
  `EMPTY_COMMIT_MESSAGE` over a `MERGE_MSG`. `readMergeMsg` is already imported (line ~54).

**Target code** (the boolean parameter goes away; one `MERGE_MSG` read):

```ts
const resolvingPending =
  mergeHead !== undefined || cherryPickHead !== undefined || revertHead !== undefined;
// A given message never reads the drafts, as git's `-m` does not.
const drafts = opts.message.length > 0 ? NO_DRAFTS : await readDrafts(ctx);
const draftSource: DraftSource =
  resolvingPending || drafts.merge !== undefined ? 'merge' : 'message';
const messageSource = messageSourceOf(opts.message, draftSource, drafts.squash);
const resolved = resolveCommitMessage(opts, drafts);
```

```ts
/** git's two drafts: `SQUASH_MSG`, then `MERGE_MSG` whenever it exists. */
interface CommitDrafts {
  readonly squash: string | undefined;
  readonly merge: string | undefined;
}
const NO_DRAFTS: CommitDrafts = { squash: undefined, merge: undefined };
const readDrafts = async (ctx: Context): Promise<CommitDrafts> => ({
  squash: await readSquashMsg(ctx),
  merge: await readMergeMsg(ctx),
});
const resolveCommitMessage = (opts: CommitOptions, drafts: CommitDrafts): string => {
  const allowEmpty = opts.allowEmptyMessage ?? false;
  if (opts.message.length > 0) return sanitizeMessage(opts.message, { allowEmpty });
  // An empty user message falls back to git's draft: SQUASH_MSG, then MERGE_MSG, comment lines
  // stripped as git's editor cleanup does.
  return sanitizeMessage(stripComments(`${drafts.squash ?? ''}${drafts.merge ?? ''}`), { allowEmpty });
};
```

Read `SQUASH_MSG` before `MERGE_MSG`, as today. The unit row at line ~1309 ("Given an
unreadable SQUASH_MSG and a given message") pins that a given message reads neither, and it
must stay green. `resolvingPending` stays in the hook source: a marker with no `MERGE_MSG`
keeps today's `merge` source. Update the comment at line 127 so it says why: git reuses
`MERGE_MSG` whenever it exists. `DraftSource`'s doc comment says "while resolving a pending
operation": extend it to "or over a `MERGE_MSG`".

**Unit suite** — commit.test.ts (memory adapter; `seed()` line 58, `author` line 36,
`expectError`, `readObject`; hook source rows: the `describe.each` at line 1275 with
`MemoryHookRunner`; `sideCommit(ctx)` line 44).

- The existing table row at line 473, `'an empty message with a stray MERGE_MSG but no
  MERGE_HEAD'` → `EMPTY_COMMIT_MESSAGE`, encodes the old divergence. Remove it from that
  `it.each`. It is replaced by the RED rows below.

**Interop rows** — test/integration/cherry-pick-interop.test.ts, inside the no-commit describe
block commit 5e added. Reuse its `none` state builder and its twin step runner. The git
follower runs `commit` with `core.editor=true` (never `--no-edit`), and the tsgit follower runs
`repo.commit({ message: '' })` (`CommitOptions` commit.ts line 65). Read that block first and
add rows to its cell table in its own shape. Cells (seed: the `none` state of 5e's block, the
same history as the marker-policy seed):

| cell | git steps | tsgit steps | red today |
|---|---|---|---|
| cp1-commit (held since 5e) | `cherry-pick -n u3`, `commit` | `cherryPick.run({ commits: ['u3'], noCommit: true })`, `commit({ message: '' })` | yes: `EMPTY_COMMIT_MESSAGE` |
| cpN-commit (held) | `cherry-pick -n u3 u4`, `commit` | `run({ commits: ['u3', 'u4'], noCommit: true })`, `commit({ message: '' })` | yes: `EMPTY_COMMIT_MESSAGE` |
| cpX-commit (held) | `cherry-pick -n x` (conflict), `add c`, `commit` | `run({ commits: ['x'], noCommit: true })`, `add(['c'])`, `commit({ message: '' })` | yes: `EMPTY_COMMIT_MESSAGE` |
| hand-draft | write .git/MERGE_MSG = "hand\n\n# comment\n", write `z` = "z\n", `add z`, `commit` | the same file writes, `add(['z'])`, `commit({ message: '' })` | yes: `EMPTY_COMMIT_MESSAGE` (git commits "hand") |
| hand-given | the same, then `commit -m given` | the same, then `commit({ message: 'given' })` | no: GUARD (`MERGE_MSG` removed in both) |
| squash-draft | `merge --squash x` (conflicts), write `c` = "r\n", `add c`, `commit` | `merge.run({ rev: 'x', squash: true })` (`MergeRunInput` merge.ts line 167, `squash` line 204), the same write, `add(['c'])`, `commit({ message: '' })` | no: GUARD (see below) |
| squash-given | the same, then `commit -m given` | the same, then `commit({ message: 'given' })` | no: GUARD |

The squash cells: a clean `merge --squash` writes `SQUASH_MSG` alone (probed while planning,
git 2.56.1). The conflicted squash is the only git state with both `SQUASH_MSG` and `MERGE_MSG`.
Its `MERGE_MSG` is "\n# Conflicts:\n#\tc\n", which strips to nothing, so both tools commit the
`SQUASH_MSG` text ("Squashed commit of the following: …") today, with `MERGE_MSG`, `SQUASH_MSG`
and `AUTO_MERGE` removed. The non-empty prepend is pinned by the unit row instead.

### TDD steps

One RED per function (`resolveCommitMessage` through `commit`). Run red before the GREEN. If a
RED passes, or fails for another reason, or a GUARD fails, stop and report a blocker.

1. RED (unit): "Given a MERGE_MSG and no marker" > "When commit runs with an empty message" >
   "Then the commit takes the draft without its comment lines and MERGE_MSG is removed"
   (`MERGE_MSG` = "draft\n# note\n"; the stored message is "draft\n"). It fails today with
   `EMPTY_COMMIT_MESSAGE`.
2. RED (unit): "Given a SQUASH_MSG and a MERGE_MSG and no marker" > "Then SQUASH_MSG is prepended"
   (`SQUASH_MSG` = "squash\n", `MERGE_MSG` = "merge\n"; the stored message is "squash\nmerge\n").
   It fails today: the message is "squash\n".
3. RED (unit, hook source): add `['a stray MERGE_MSG drafted with no marker', '', ['MERGE_MSG'],
   'merge']` to the `describe.each` at line 1275. It fails today: the source is `message`.
4. GUARD (unit): "Given neither draft and no marker" > "Then it throws EMPTY_COMMIT_MESSAGE"
   (try/catch, `.data.code`). It passes today and after: both drafts are absent. The existing
   rows at lines 122 and 309 (a marker plus `MERGE_MSG`), 625 (an explicit message wins), 714
   (a stray `MERGE_MSG` is removed) and the hook table rows also stay green.
5. RED (interop): add the 7 cells. Run: the 4 red cells fail on the follower verdict
   (`EMPTY_COMMIT_MESSAGE` where git committed). The 3 GUARDs pass.
6. GREEN: the target code. Rerun steps 1–5: all green.
7. REFACTOR: none beyond the target code. `commit` must not grow: the two drafts are read by
   `readDrafts`.
8. GUARD (wider): `test/unit/application/commands/commit*.test.ts`,
   `test/unit/application/commands/merge-no-commit.test.ts`, the commit interop suites
   (`test/integration/commit-*-interop.test.ts`) and `test/integration/revert-interop.test.ts`
   pass unchanged.

### Gate

```bash
npx vitest run test/unit/application/commands/commit.test.ts test/integration/cherry-pick-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/commit.ts test/unit/application/commands/commit.test.ts test/integration/cherry-pick-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/commit.ts test/unit/application/commands/commit.test.ts test/integration/cherry-pick-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/revert-interop.test.ts
```

### Commit

`fix(commit): take MERGE_MSG as the draft whenever it exists, as git does`

## Part C5h — write the abbreviated ids git writes in sequencer/todo

### Context

Lands commit 5h. It follows 5g. Its held rows need 5e's stopped no-commit sequencer/, and its
`cpNX-commit` row needs 5g's draft (see Notes G4). Public surface: **none**:
`writeSequencerTodo` is internal and keeps its signature and stays asynchronous.

Files (6, plus a seventh only if the measurement rule fires: see step 1):

- `src/application/commands/internal/sequencer-state.ts` — the fix.
- `test/unit/application/commands/internal/sequencer-state.test.ts` — unit rows (two rewritten).
- `test/unit/application/commands/cherry-pick.test.ts` — full-id assertions rewritten.
- `test/unit/application/commands/revert.test.ts` — full-id assertions rewritten.
- `test/integration/cherry-pick-interop.test.ts` — 8 rows.
- `test/integration/revert-interop.test.ts` — 5 rows.
- (conditional) test/bench/cherry-pick.bench.ts — commit 5 created it for the R-1438 pair.
  This part extends it only if step 1's rule fires.

**git's rule** (git 2.56.1; design "The folded abbreviated sequencer/todo ids"): only
sequencer/todo is abbreviated, with git's unique-prefix rule. That is `pick c18f02b x` by
default, `c18f02bbba64` under `core.abbrev=12`, `c18f` under `core.abbrev=4`, and the full id
under `core.abbrev=no`. sequencer/head, sequencer/abort-safety and every rebase-merge/ file
stay full. tsgit keeps reading both forms: `readSequencerTodo` already resolves each id through
`resolveOidPrefix`.

**The source today** (sequencer-state.ts line 58):

```ts
/** Write the todo work-list. Callers pass full oids; git re-resolves either way. */
export const writeSequencerTodo = (
  ctx: Context,
  entries: ReadonlyArray<TodoEntry>,
): Promise<void> => ctx.fs.writeUtf8(todoPath(ctx), serializeTodo(entries));
```

Its only caller is `stopSequence` in src/application/commands/internal/replay-sequence.ts line
408: `await writeSequencerTodo(ctx, await buildTodoEntries(ctx, command.todoCommand,
stop.remaining));`. Leave it unchanged. `TodoEntry` (src/domain/sequencer/todo.ts line 14) is
`{ command, oid: string, subject }`. The helper to reuse:
`abbreviateObjectId(ctx: Context, id: ObjectId): Promise<string>`
(src/application/primitives/abbreviate-object-id.ts line 76). It validates `core.abbrev`, reads
the base length (`core.abbrev`, or the automatic length from the packed object count, floor 7),
then lengthens the prefix past every rival found by `scanLooseIn` (one `readdir` of the
prefix's fan-out directory per object source) and `scanPacksIn` (a fan-out lookup per pack,
whose index is memoised by the registry). The file header (lines 1–13) says "Written with
**full** oids": update it to "Written with git's abbreviated oids".

**Target code:**

```ts
import { abbreviateObjectId } from '../../primitives/abbreviate-object-id.js';

/** Write the todo work-list with git's unique abbreviation of each id; reads resolve either form. */
export const writeSequencerTodo = async (
  ctx: Context,
  entries: ReadonlyArray<TodoEntry>,
): Promise<void> => {
  const abbreviated = await Promise.all(entries.map((entry) => abbreviatedEntry(ctx, entry)));
  await ctx.fs.writeUtf8(todoPath(ctx), serializeTodo(abbreviated));
};

const abbreviatedEntry = async (ctx: Context, entry: TodoEntry): Promise<TodoEntry> => ({
  ...entry,
  oid: await abbreviateObjectId(ctx, entry.oid as ObjectId),
});
```

`entry.oid` is typed `string` in `TodoEntry`, and every caller passes a full `ObjectId`. Narrow
it with a typed parameter instead of the cast if `buildTodoEntries` can return
`ReadonlyArray<TodoEntry & { readonly oid: ObjectId }>`. Pick the form that needs no `as`.
Otherwise keep the single cast and give the reason in a comment.

**Unit suite** — sequencer-state.test.ts (memory adapter; `seqPath(ctx, name)`, `OID_A`, `OID_B`
are 'a' and 'b' repeated 40 times, which are NOT in the store; `blobOf(n)` with `writeObject` makes real
objects).

- The rows "When full-oid entries are written then read" (line 111) and "When revert-keyword
  entries are written then read" (line 134) assert full ids and read them back. After the fix,
  `OID_A` abbreviates to `aaaaaaa`, and the read then throws `INVALID_SEQUENCER_TODO` (no such
  object). Rewrite both over real objects (`writeObject(ctx, blobOf(1))`, `blobOf(2)`).
  Assert the written lines hold `id.slice(0, 7)` and the read returns the full ids. The
  `clearSequencer` row at line 272 only writes, so it stays.
- In cherry-pick.test.ts, rewrite each assertion that expects a full id in sequencer/todo to
  `id.slice(0, 7)`. Lines found while planning: 511, 534, 586, 684, 1604, 1820, 1989, 2015, 2130
  and 2256. Lines 435, 665 and 757 count lines only, so they stay. Line 790 already abbreviates
  by hand, so it stays. Line 2269 writes a todo, so it stays.
- In revert.test.ts the lines are 569, 600, 643, 683, 1611, 1669, 1822, 1862 and 1890. At line
  2004, the regex `/^revert [0-9a-f]{40} c2 mid\n$/` becomes `[0-9a-f]{7}`. Lines 1484, 1519,
  1529 and 1681 stay.
- test/unit/application/commands/merge-driver-no-output.test.ts line 151 already matches
  `first.slice(0, 7)`. It stays (GUARD).

A memory store this small never makes two ids share 7 hex digits, so `slice(0, 7)` is
deterministic. A collision would show as a red row, never as a flake.

**Interop rows.** Each row compares sequencer/todo bytes along with the rest of 5e's
comparison. Seed: the `none` state of 5e's no-commit block. The git follower runs `commit` with
`core.editor=true`.

Cherry-pick file (8 rows; `CherryPickRunInput` cherry-pick.ts line 76,
`CherryPickNamespace` internal/cherry-pick-namespace.ts line 18):

| cell | git steps | tsgit steps |
|---|---|---|
| cpNX (held since 5e) | `cherry-pick -n u3 x u4` (stops on x) | `run({ commits: ['u3', 'x', 'u4'], noCommit: true })` |
| cpNX-cont (held) | the same, `add c`, `cherry-pick --continue` (rc 128) | the same, `add(['c'])`, `cherryPick.continue()` → `WORKING_TREE_DIRTY { localChanges: ['c', 'n'], untracked: [] }` |
| cpNXx (held) | `cherry-pick -n -x u3 x u4` | `run({ commits: ['u3', 'x', 'u4'], noCommit: true, recordOrigin: true })` |
| cpNXx-cont (held) | the same, `add c`, `cherry-pick --continue` (rc 128) | the same, `add(['c'])`, `cherryPick.continue()` → `WORKING_TREE_DIRTY` |
| cpNX-commit (held; moved from 5g, see Notes G4) | `cherry-pick -n u3 x u4`, `add c`, `commit` | the same run, `add(['c'])`, `commit({ message: '' })` |
| abbrev-12 | `config core.abbrev 12` in both twins, then `cherry-pick x u3` (stops on x) | the same config write in prepare, `run({ commits: ['x', 'u3'] })` → `kind: 'conflict'` |
| abbrev-4 | the same with `4` | the same |
| abbrev-no | the same with `no` | the same |

Revert file (5 rows; `RevertRunInput` revert.ts line 80, `RevertNamespace`
internal/revert-namespace.ts line 18):

| cell | git steps | tsgit steps |
|---|---|---|
| rvN (held) | `revert -n HEAD HEAD~2` (stops, modify/delete on `c`) | `revert.run({ commits: ['HEAD', 'HEAD~2'], noCommit: true })` |
| rvN-commit (held) | the same, `commit` (rc 128, unmerged) | the same, `commit({ message: '' })` → `MERGE_HAS_CONFLICTS` |
| rvNX (held) | `revert -n HEAD~2 HEAD~1` | `run({ commits: ['HEAD~2', 'HEAD~1'], noCommit: true })` |
| rvNX-cont (held) | the same, `add c`, `revert --continue` (rc 1) | the same, `add(['c'])`, `revert.continue()` → the refusal 5e's sibling rows map to rc 1 |
| rvNX-commit (held) | the same, `add c`, `commit` | the same, `add(['c'])`, `commit({ message: '' })` |

Before the GREEN, 12 of the 13 are red: tsgit's todo holds full ids where git wrote
`pick 14bc925 x\npick 6c4b83d u4\n`-style lines. **abbrev-no is a GUARD**: under
`core.abbrev=no` git writes full ids, as tsgit does today. If abbrev-no fails before the fix,
or any of the 12 passes, report a blocker.

**Measurement (R-1461), before the GREEN and again after it.** The script lives in a scratch
directory outside the worktree (`<scratch>`), never committed.

- Fixture: a `mktemp -d` repo built with real git (scrubbed env, fixed dates). Make 1,000
  commits on a branch `pile` off `main`, each adding its own file, plus one first commit that
  conflicts with `main`. Run `git repack -ad`, then make 3 loose commits.
- Context: `createNodeContext` from src/adapters/node/node-adapter.ts line 100. Wrap its `fs`
  in a counting proxy BEFORE any object-store access, because the store memo keys on the
  session. Count `readdir` calls whose path ends in `objects/<2 hex>`, and every read of a
  path ending in `.idx`.
- Act: call `writeSequencerTodo(ctx, entries)` directly with the 999 todo entries (full ids,
  `command: 'pick'`), once before and once after the change. Time each call with
  `performance.now()`, median of 5.
- Report both counts and both times in the part's hand-back, so the session puts them in the PR
  body (the design: "The change states both numbers").
- **Decision rule (recommendation A, Notes G4):** the expected cost is one `readdir` of the
  line's own fan-out directory per object source, plus a constant number of `.idx` reads. That
  is the design's "one loose-directory read per object source, as git does for each line". It
  adds no bench pair. A bench pair is added only if the counts show a scan of the object store
  per line: more than one fan-out directory listed per line, or an `.idx` read per line. Then
  test/bench/cherry-pick.bench.ts gets three rows in its existing style: the 999-line write; a
  floor twin writing full ids (`serializeTodo` + `writeUtf8`); a defect twin listing every
  fan-out directory per line. Set the gate between the measured ratio and the defect's ratio
  (D-7). That is the conditional seventh file.

### TDD steps

One RED per function (`writeSequencerTodo`). Run red before the GREEN. If a RED passes, or
fails for another reason, or a GUARD fails, stop and report a blocker.

1. MEASURE (before): run the measurement script against the current code. Record the counts and
   the time.
2. RED (unit): "Given full ids of objects in the store" > "When writeSequencerTodo writes" >
   "Then each line holds the id's 7-character abbreviation" (two real blobs). It fails today:
   the lines hold 40 characters.
3. RED (unit): "Given a rival object sharing the first 7 hex digits" > "Then that line is
   lengthened past the shared prefix". Script the rival by writing a loose-object file name
   into the memory store's fan-out directory: a loose file named `id.slice(2, 7)`, then one hex digit that differs from `id[7]`, then 32
   zeros (38 characters, the loose-name shape), inside the fan-out directory `id.slice(0, 2)` of
   the objects directory, as the `abbreviate-object-id.test.ts` suite
   scripts rivals (copy its approach; read that suite first). Assert the line holds
   `id.slice(0, 8)`. It fails today (full id).
4. RED (unit): "Given core.abbrev = 12 in the config" > "Then each line holds 12 characters";
   and "Given core.abbrev = no" > "Then each line holds the full id". Write the config raw
   (`[core]\n\tabbrev = 12\n`) and call `invalidateConfigCache(ctx)` from
   src/application/primitives/config-read.js if the suite caches config. The 12 row fails
   today. The `no` row is a GUARD: today's line is already the full id.
5. GUARD (unit): "When the written todo is read back" > "Then the full ids return" (the
   rewritten rows above, read side). The existing "When the todo holds git's abbreviated oids"
   row reads by hand-written abbreviated ids, and it stays green.
6. RED (interop): add the 13 rows. Run: 12 fail on `sequencer/todo` bytes, and abbrev-no
   passes (GUARD).
7. GREEN: the target code and the header comment. Rerun steps 2–6: all green.
8. Rewrite the full-id assertions in cherry-pick.test.ts and revert.test.ts (lines above) and
   the two sequencer-state rows. Run `test/unit/application/commands/cherry-pick*.test.ts`,
   `revert*.test.ts` and `internal/sequencer-state*.test.ts`. Rewrite only an assertion that
   expects a full id in `sequencer/todo`. Any other red is a blocker.
9. MEASURE (after): rerun the script. Apply the decision rule. If it fires, add the bench
   pair, run `npx vitest bench test/bench/cherry-pick.bench.ts --run`, and set the ratio from
   the measured numbers.
10. GUARD (wider): `test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts`
    (its `stopState` compares `sequencer/todo`), `test/integration/diff-config-lazy-read-interop.test.ts`,
    and both full interop files pass.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/sequencer-state.ts test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/sequencer-state.ts test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts test/integration/diff-config-lazy-read-interop.test.ts
```

If the bench pair was added, also run `./node_modules/.bin/biome check test/bench/cherry-pick.bench.ts`
and `npx cspell --no-progress test/bench/cherry-pick.bench.ts`.

### Commit

`fix(cherry-pick): write the abbreviated ids git writes in sequencer/todo`

## Part C5h.2 — pin the sequencer a refused pick sequence leaves over unmerged files

### Context

Test-only part, no `src/` delta. The design's commit 5a plans 17 rows in the start-refresh
file. Four of them compare `.git/sequencer/todo`, which matches git only once commit 5h
writes abbreviated ids, so part C5a wrote 13 and held these four. Part C5h is at the six-file
ceiling, so they land here, right after it. This is the remainder of a fix part, not a new
test pass: the rule that a pure test pass merges into its neighbour cannot apply, the
neighbour is full.

File (1):

- `test/integration/start-refresh-interop.test.ts`: add 4 rows to the row table of the block
  part C5a wrote for a pick or a revert over unmerged files.

Read that block first and reuse what it defines: its state names (`cp`, `rv`, `mg`, `st`), its
seed builder, its cell runner and its state comparison. Add entries to its table; add no
helper. If the comparison does not already read every file under `.git/sequencer/` byte for
byte, extend it so it does, for these four rows and for the existing sequence row alike.

The four rows (state × command):

| State × command | git 2.56.1 | tsgit |
|---|---|---|
| cp, rv, mg × `cherry-pick u3 u2` | rc 128, the "unmerged files" message class; git has first written `sequencer/` with `todo` = `pick <abbreviated id> u3` and `pick <abbreviated id> u2`, `head`, `abort-safety` | `repo.cherryPick.run({ commits: ['u3', 'u2'] })` (options type `CherryPickRunInput`, src/application/commands/cherry-pick.ts) throws `WORKING_TREE_DIRTY` with the `localChanges` part C5a's single-pick row pins for the same state and `untracked: []`; the same `sequencer/` files |
| st × `cherry-pick u3 u2` | the same, with no marker of an operation in progress | the same call; `localChanges: ['c']`, `untracked: []` |

Each row compares what part C5a's rows compare (the refusal, every work-tree file, the index
with its flags, the stat observables, the state files) plus every file under
`.git/sequencer/`.

### TDD steps

1. GUARD × 4: add the four rows and run them. They are green because commit 5h writes the
   abbreviated ids git writes in `sequencer/todo`. They were red at commit 5a: the planner's
   probe (scrubbed `GIT_*`, a throwaway directory) showed git leaving `pick f494f64 u3` and
   `pick ae91824 u2` where tsgit wrote the full ids.
2. If a row is red, stop and report a blocker `{ unit, reason, options }` with the first
   differing file: it is a divergence in the sequencer state beyond the ids, and a row is never
   narrowed to step around it.

### Gate

`npx vitest run test/integration/start-refresh-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/start-refresh-interop.test.ts && npm run check:spelling`

Bare bypasses, because wireit can report a cached green: `npx tsc --noEmit -p tsconfig.json`
and `npx cspell --no-progress test/integration/start-refresh-interop.test.ts`.

### Commit

`test(cherry-pick): pin the sequencer a refused pick sequence leaves over unmerged files`

## Part C5i.1 — the twin fixtures and the green rows of the sparse up-to-date interop file

Lands a test-infra commit (no `src/` delta) ahead of commit 5i. Commit 5i is split in two
because the fix would edit 7 files (two sources, three unit suites, the docs page, the new
interop file) and would build a 13-seed fixture module in the same part. Everything here is
green on the code as it stands after commits 1 to 5h: every row is a GUARD.

### Context

Files this part creates or edits:

- `test/integration/sparse-checkout-twin-fixtures.ts` (create): the shared twin fixture of the
  two sparse interop files, including the states, forge helper, command and marker seeds
  C5i.2's rows use (listed under "Fixture additions used only by C5i.2"). Commits 5k, 5l, 5m, 5n, 5o, 13 and 14 extend it.
- `test/integration/sparse-checkout-uptodate-interop.test.ts` (create): 42 green matrix rows
  and 8 guard rows.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` (edit): give the
  clean entries of 6 tests their recorded stat.
- `test/unit/application/commands/sparse-checkout.test.ts` (edit): the same for 8 tests.

**Why the two unit suites change here.** Commit 5i judges a file leaving the patterns by its
stat data. Both suites build entries with `makeEntry` (zero stat, `fileSize: 0`), which git's
rule reads as never up to date. A planning spike (the judge copied in a throwaway tree, the
sparse unit suites run) turned exactly 14 tests red, all of them "clean file is removed" rows:

- apply-sparse-checkout.test.ts: "Given an excluded clean file" (line 86); "Given an excluded
  tracked dangling symlink" and "Given an excluded tracked live symlink" (both "Then the link is
  removed and skip-worktree is set"); "Given a mix of widen, narrow and noop entries" (line 471);
  "Given a workdir path that ends with a slash" (line 688); "Given a changeset with add/delete
  entries" (line 713).
- sparse-checkout.test.ts: "Then the emptied directory is removed" (line 424); "Given a cone of
  docs" (438); "Given a cone of src/app" (461); "Given non-cone patterns" (497); add "Given a cone
  repo" (619); "Given a cone repo whose pattern file was hand-written non-cone-shaped" (638);
  reapply "Given a cone repo with a re-created excluded file" (773); disable "Given a cone repo"
  (815). Most go through `seedRepoWithTree` (line 117), which seeds the index BEFORE the files.

Fix, in both suites: write the work file first, then build its entry from the file's own lstat.
`recordedStatOf(stat)` (test/unit/application/primitives/fixtures.ts:814) gives ctime, mtime,
uid, gid, ino and size in whole seconds:

```ts
/** A clean entry: the stat data its seeded work file would have recorded. */
const cleanEntry = async (ctx: Context, path: string, id: ObjectId): Promise<IndexEntry> => ({
  ...makeEntry(path, id),
  ...recordedStatOf(await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`)),
});
```

In `seedRepoWithTree`, move the three `seedWorkFile` calls above `seedIndex` and build the three
entries with `cleanEntry`. Rows that mean "dirty" (lines 397, 421, 657) keep `makeEntry`: zero
stat is never up to date, before and after 5i. Each migrated row is deterministic under both
rules. The memory adapter stamps every write with `Date.now()`
(src/adapters/memory/memory-file-system.ts:681). If the file and the index land in the same
second, the entry is racy and its equal content settles it. If they land in different seconds,
its matching stat settles it. Either way: up to date, removed.

**The fixture module, API (exported, consumed by later commits; names are binding):**

```ts
export type SeedName =
  | 'full' | 'wide' | 'nonConeWide' | 'narrow' | 'wideBranch'          // this part
  | `marker:${MarkerState}`;                                          // the 13 marker seeds, used by C5i.2
export type StateName = keyof typeof STATES;
export interface TwinCommand {
  readonly label: string;                       // e.g. 'set dir'
  readonly git: ReadonlyArray<string>;          // args after `git -C <repo>`
  readonly tsgit: (repo: Repository) => Promise<unknown>;
  readonly patternFile?: string;                // written to .git/info/sparse-checkout in both twins first
}
export type Baseline = 'settled' | 'drifted';
export interface TwinRow {
  readonly label: string;                       // `${seed}, ${states joined by ' + '}, ${command.label}`, set by rowsOn
  readonly seed: SeedName;
  readonly baseline: Baseline;
  readonly states: ReadonlyArray<StateName>;    // applied in order, in both twins
  readonly command: TwinCommand;
  readonly posixOnly: boolean;
}
export type TsgitOutcome =
  | { readonly kind: 'resolved'; readonly value: unknown }
  | { readonly kind: 'refused'; readonly data: TsgitErrorData };
export interface TwinRun {
  readonly gitRepo: string;
  readonly tsgitRepo: string;
  readonly git: { readonly exitCode: number; readonly stderr: string };
  readonly tsgit: TsgitOutcome;
}
export interface SeedCache {
  readonly run: (row: TwinRow) => Promise<TwinRun>;
  readonly dispose: () => Promise<void>;
}
export const createSeedCache: (prefix: string) => Promise<SeedCache>;
export const STATES: Readonly<Record<string, (repo: string) => Promise<void>>>;   // `as const satisfies`
export const COMMANDS: Readonly<Record<string, TwinCommand>>;                     // `as const satisfies`
export const rowsOn: (seedsByCommand, states, baseline) => ReadonlyArray<TwinRow>; // see below
export const onThisPlatform: (row: TwinRow) => boolean;    // !row.posixOnly || POSIX
export interface SparseState { files; index; refs; head; operation; sparseFile; sparseKeys }
export const sparseState: (repo: string) => Promise<SparseState>;
export const NOT_UP_TO_DATE_WARNING: string;
export const UNMERGED_WARNING: string;
export const warnedPaths: (stderr: string, header: string) => ReadonlyArray<string>;
export const sparseReport: (outcome: TsgitOutcome) => { retained?: ReadonlyArray<string>; unmerged?: ReadonlyArray<string> };
export const gitReport: (stderr: string) => { retained: ReadonlyArray<string>; unmerged?: ReadonlyArray<string> };
```

Imports the module builds on, all read-only references:

- test/integration/skip-worktree-uptodate-fixtures.ts: `gitIn(repo, args)` (:62, scrubbed env
  plus `GIT_AUTHOR_DATE` or `GIT_COMMITTER_DATE` pinned to `@1700000000 +0000`), `tryGitIn` (:65,
  returns `{ stdout, stderr, exitCode }`), `diskOf(repo)` (:131: every work-tree path under the
  top level except `.git`, directories as `'dir'`, files as `file:` or `exec:` + bytes, links as
  `link:` + target; empty directories included, which commits 5l and 5m need).
- test/integration/merge-twin-fixtures.ts: `POSIX` (:47).
- test/integration/interop-helpers.ts: `GIT_AVAILABLE` (:301), `runGit` (:177).
- test/integration/virtual-base-fixtures.ts: `EPOCH` (:34, `1_700_000_000`).
- src/index.node.js `openRepository({ cwd })`; src/repository.ts `Repository`;
  src/domain/error.ts `TsgitError`, `TsgitErrorData`.

Typed tsgit calls (each options type read; use only declared members):

- src/application/commands/sparse-checkout.ts: `SparseCheckoutSetInput` (:56, `patterns`, `cone?`,
  `force?`), `SparseCheckoutAddInput` (:62, `patterns`, `force?`), `SparseCheckoutReapplyInput`
  (:67, `force?`), `SparseCheckoutDisableInput` (:71, `force?`), `SparseCheckoutAppliedResult`
  (:49: `cone`, `materialized`, `removed`, `retained`, and after commit 1c the optional
  `unmerged`). Namespace: src/application/commands/internal/sparse-checkout-namespace.ts:22
  (`repo.sparseCheckout.set/add/reapply/disable`).
- `CheckoutSwitchOptions` (src/application/commands/checkout.ts:96) `{ rev: 'ff' }` through
  `repo.checkout`; `MergeRunInput` (merge.ts:167) `{ rev: 'ff' }` through `repo.merge.run`;
  `ResetOptions` (reset.ts:46, `{ mode, rev }`) `{ mode: 'hard', rev: 'HEAD' }` through
  `repo.reset`; `CherryPickRunInput` (cherry-pick.ts:76) `{ commits: ['ff'] }` through
  `repo.cherryPick.run`.

Seeds (built once per suite by real git through `gitIn`, memoised by name, under one
`mkdtemp` root; each repository gets `user.name A` and `user.email a@a` in its config):

| SeedName | Build (the designer's seed scripts in the r1463 probe folder) |
|---|---|
| `full` | `init -b main`; `keep`=`k\n`, `dir/d`=`d\n`, `other/o2`=`o2\n`; `add .`; `commit -qm base` |
| `wide` | `full` + `sparse-checkout set dir other` |
| `nonConeWide` | `full` + `sparse-checkout set --no-cone /dir/ /other/` |
| `narrow` | `full` + `sparse-checkout set dir` |
| `wideBranch` | `full`; `checkout -qb ff`; `f`=`f\n`; `add f`; `commit -qm ff`; `checkout -q main`; `sparse-checkout set dir other` |

`run(row)` steps, per row:

1. Copy the memoised seed to `git-<n>` and `tsgit-<n>` with `cp(seed, twin, { recursive: true })`
   (node:fs/promises; no timestamp preservation).
2. Baseline, in each twin. `settled`: `settleFresh(repo)`: set every work path's atime and mtime
   to one whole second 10 s ago (`utimes`), run `git update-index -q --refresh` (plain refresh,
   as the designer's cells do; tolerate exit 1, throw on more), then `utimes` `.git/index` to now.
   No entry is racy, every stat is fresh. This replaces the designer's "wait one second, refresh"
   with no sleep. `drifted` (C5i.2's held rows): `utimes` every work path to `DRIFT_DATE` and
   refresh nothing.
3. Apply `row.states` in order in the tsgit twin, then in the git twin.
4. If `row.command.patternFile` is set, write it to `.git/info/sparse-checkout` in both.
5. Run `tryGitIn(gitRepo, row.command.git)`; keep `exitCode` and `stderr`.
6. Run tsgit as the rename twin harness does (test/integration/rename-twin-fixtures.ts:342-356):
   `vi.useFakeTimers({ toFake: ['Date'] })`, `vi.setSystemTime(EPOCH * 1000)`, open, call, map a
   thrown `TsgitError` to `{ kind: 'refused', data: err.data }` and rethrow anything else, then
   `repo.dispose()` and `vi.useRealTimers()` in `finally`.

Constants: `DRIFT_DATE = new Date('2020-01-01T00:00:00Z')` (the designer's `touch -t
202001010000`); `SETTLE_AGE_MS = 10_000`; `CONE_NARROWED = '/*\n!/*/\n/dir/\n'`;
`NON_CONE_NARROWED = '/dir/\n'`; `CONE_WIDENED = '/*\n!/*/\n/dir/\n/other/\n'`.

`STATES` this part defines (designer cell → name → steps; `O2` is `other/o2`):

| Name | Steps |
|---|---|
| `fresh` | nothing (`absent` on the `narrow` seed is the same no-op: git already removed `O2`) |
| `racy` | write `o2\n` to `O2`; `update-index -q --refresh`; `utimes(.git/index, mtime of O2)` (the index in the file's own second: racy, by construction) |
| `modified` | write `mod\n` |
| `staged` | write `st\n`; `git add other/o2` |
| `assumeUnchangedModified` | `update-index --assume-unchanged other/o2`; write `mod\n` |
| `touchedThenStatus` | `utimes(O2, DRIFT_DATE)`; `git status --porcelain` (git refreshes and writes the index) |
| `skipWorktreeAbsent` | `update-index --skip-worktree other/o2`; `rm O2` |
| `untrackedOtherBytes` | `mkdir -p other`; write `u\n` |
| `untrackedSameBytes` | `mkdir -p other`; write `o2\n` |
| `untrackedSameBytesTouched` | the same, then `utimes(O2, DRIFT_DATE)` |

`COMMANDS` this part defines:

| Name | git | tsgit | patternFile |
|---|---|---|---|
| `setCone` | `sparse-checkout set dir` | `set({ patterns: ['dir'] })` | |
| `setNonCone` | `sparse-checkout set --no-cone /dir/` | `set({ patterns: ['/dir/'], cone: false })` | |
| `reapplyCone` | `sparse-checkout reapply` | `reapply({})` | `CONE_NARROWED` |
| `reapplyNonCone` | `sparse-checkout reapply` | `reapply({})` | `NON_CONE_NARROWED` |
| `reapplyWide` | `sparse-checkout reapply` | `reapply({})` | `CONE_WIDENED` |
| `addCone` | `sparse-checkout add other` | `add({ patterns: ['other'] })` | |
| `disable` | `sparse-checkout disable` | `disable({})` | |
| `setWide` | `sparse-checkout set dir other` | `set({ patterns: ['dir', 'other'] })` | |
| `checkoutBranch` | `checkout -q ff` | `checkout({ rev: 'ff' })` | `CONE_NARROWED` |
| `mergeBranch` | `merge -q ff` | `merge.run({ rev: 'ff' })` | `CONE_NARROWED` |
| `resetHard` | `reset -q --hard HEAD` | `reset({ mode: 'hard', rev: 'HEAD' })` | `CONE_NARROWED` |
| `cherryPickBranch` | `cherry-pick ff` | `cherryPick.run({ commits: ['ff'] })` | `CONE_NARROWED` |

The module exports the matrix pairs, each leaving verb with its seed: `LEAVING = [[setCone, 'full'], [setNonCone,
'full'], [reapplyCone, 'wide'], [reapplyNonCone, 'nonConeWide']]`; the entering verbs all use
`narrow`: `ENTERING = [addCone, disable, setWide, reapplyWide]` (also exported). `rowsOn(pairs, states,
baseline)` is the `flatMap` of states × pairs into `TwinRow`s.

`sparseState(repo)`, read through real git on each tool's result:

- `files`: `diskOf(repo)`.
- `index`: `git ls-files -s -v` (a plain read, as the designer's `dump.sh` reads it).
- `refs`: `git for-each-ref --format=%(refname) %(objectname)`; `head`: `git symbolic-ref -q
  HEAD`, else `git rev-parse HEAD`, plus `git rev-parse HEAD` (the cherry-pick guard compares the
  commit id: both tools commit at `1700000000 +0000`, git through `gitIn`'s pinned dates, tsgit
  under the faked `Date`; TZ is `UTC` in vitest.config.ts:29).
- `operation`: the bytes of each of `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
  `REBASE_HEAD`, `AUTO_MERGE`, `ORIG_HEAD`, `MERGE_MSG`, `MERGE_MODE`, `MERGE_AUTOSTASH`,
  `SQUASH_MSG` (`''` when absent), and every file under `sequencer/`, `rebase-merge/` and
  `rebase-apply/` with its bytes. Only ENOENT reads as absent; any other error is rethrown. Do
  not reuse `operationState` from skip-worktree-uptodate-fixtures.ts: its list lacks
  `REVERT_HEAD`, `sequencer/`, `rebase-apply/` and `MERGE_AUTOSTASH`, which C5i.2's marker rows
  hold.
- `sparseFile`: `.git/info/sparse-checkout` bytes, or `''`.
- `sparseKeys`: `git config --get-regexp ^(core\.sparsecheckout|core\.sparsecheckoutcone|index\.sparse)$`
  (exit 1 means no key: `''`).

Warnings, rebuilt as data (R-249: never compared as text). git prints
`warning: The following paths are not up to date and were left despite sparse patterns:`, then one
`\t<path>` line per path, then a blank line. The unmerged list uses `are unmerged and were left
despite sparse patterns:`. `warnedPaths(stderr, header)` returns the tab-indented lines that
follow `warning: <header>`, tab stripped, up to the first line without a tab; `[]` when the
header is absent. `gitReport(stderr)` = `{ retained: warnedPaths(…NOT_UP_TO_DATE…),
...(unmerged non-empty ? { unmerged } : {}) }`. `sparseReport(outcome)` picks `retained` and
`unmerged` (only when present) off a resolved `SparseCheckoutAppliedResult`.

**The interop file** (`describe.skipIf(!GIT_AVAILABLE)('sparse-checkout up-to-date interop', {
timeout: 60_000 }, …)`; one `createSeedCache('tsgit-sparse-uptodate-')` in `beforeAll`, disposed
in `afterAll`). Header, the first block comment:

```
/**
 * Cross-tool interop — what a sparse-checkout verb does with a tracked file leaving the patterns.
 * git judges it by its cached stat data and reads the content only for a racy entry: a file whose
 * stat data drifted is left in place and warned, one whose stat data still match is removed.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a sparse-checkout verb removes a file leaving the patterns only when git's up-to-date check passes on its stat data
 *   interopSurface: sparseCheckout
 */
```

Row arrays (named, built with `flatMap` and `filter(onThisPlatform)`, never `describe.skipIf`):

- `MATCHING_LEAVING_ROWS` = `rowsOn(LEAVING, ['fresh', 'racy', 'modified', 'staged',
  'assumeUnchangedModified', 'touchedThenStatus'], 'settled')`: 24 rows.
- `SKIP_WORKTREE_NON_CONE_ROWS` = `skipWorktreeAbsent` × `[setNonCone, 'full']` and
  `[reapplyNonCone, 'nonConeWide']`: 2 rows. The two cone `skipWorktreeAbsent` rows are held for
  commit 5m (the empty `other/` git removes).
- `ENTERING_ROWS` = `rowsOn(ENTERING on 'narrow', ['fresh', 'untrackedOtherBytes',
  'untrackedSameBytes', 'untrackedSameBytesTouched'], 'settled')`: 16 rows.
- `GUARD_ROWS` (the other callers of the content judge keep their compare) = `['fresh',
  'touched']` × `[checkoutBranch, mergeBranch, resetHard, cherryPickBranch]` on `wideBranch`: 8
  rows. `touched` is `utimes(O2, DRIFT_DATE)`. Define it in `STATES` now: C5i.2's matrix uses it.

One test per row:

```ts
describe.each(SPARSE_ROWS)('Given $label', (row) => {
  describe('When both tools run it', () => {
    it('Then the work tree, the index, the refs, the state files, the sparse files and the report match git', async () => {
      // Arrange
      const sut = cache;
      // Act
      const run = await sut.run(row);
      // Assert
      expect(run.git.exitCode).toBe(0);
      expect(run.tsgit.kind).toBe('resolved');
      expect(sparseReport(run.tsgit)).toEqual(gitReport(run.git.stderr));
      expect(await sparseState(run.tsgitRepo)).toEqual(await sparseState(run.gitRepo));
    });
  });
});
```

The guard rows assert exit 0, `resolved` and the state only: no sparse report. Row labels name
the seed, the states and the command (for example `full, modified, set dir`). This part adds no
`posixOnly: true` row.

**Fixture additions used only by C5i.2** (defined here so C5i.2 edits 6 files; records and
seeds are not dead code, and the dead-code check audits `src/**` only):

- Fixture states added to `STATES`: `rewritten` (write `o2\n` to `O2` with no refresh: its mtime
  is now, the entry's is 10 s old), `madeExecutable` (`chmod(O2, 0o755)`), `stagedTouched` (write
  `st\n`; `git add other/o2`; `utimes(O2, DRIFT_DATE)`), `assumeUnchangedTouched`
  (`--assume-unchanged other/o2`; `utimes(O2, DRIFT_DATE)`), `forgedMinimal`, `forgedDefault`.
  `touched` already exists.
- Forged states (the designer's two forged cells, default config and minimal stat check, in the r1463 cell script):
  `touch -t 202001010000 other/o2; update-index -q --refresh; printf 'O2\n' > other/o2;
  touch -t 202001010000 other/o2`. The entry then records mtime `DRIFT_DATE`, size 3, and the
  ctime of the refresh. The rewrite keeps size and mtime. Only the ctime can differ, and only
  when the rewrite crosses a second boundary after the refresh. The 3 cells that went red under
  parallel load were that crossing. `forgedMinimal` first sets `core.trustctime false` and
  `core.checkStat minimal`, which drop ctime and inode from the compare, so it is deterministic
  as is. `forgedDefault` must keep the ctime in the refresh's second, by check, not by luck:

```ts
const FORGE_ATTEMPTS = 5;
const FORGE_LATEST_MS_IN_SECOND = 600;
/** Other bytes under the recorded size, mtime and ctime second: only the content tells them apart. */
const forgeUnderRecordedStat = (name: string): Step => async (repo) => {
  for (let attempt = 0; attempt < FORGE_ATTEMPTS; attempt += 1) {
    await startEarlyInASecond();                  // sleep to the next second if ms-in-second > 600
    await writeFile(abs, 'o2\n'); await utimes(abs, DRIFT_DATE, DRIFT_DATE);
    refresh(repo);                                // update-index -q --refresh
    await writeFile(abs, 'O2\n'); await utimes(abs, DRIFT_DATE, DRIFT_DATE);
    if (recordedCtimeSecond(repo, name) === Math.floor((await lstat(abs)).ctimeMs / 1000)) return;
  }
  throw new Error(`${name}: rewrite left the second of its refresh ${FORGE_ATTEMPTS} times`);
};
```

  `recordedCtimeSecond` parses `ctime: <sec>:` from `git ls-files --debug -- <name>` (format
  checked on git 2.56.1: `  ctime: 1797707711:212230706`). Each twin is forged and checked on
  its own. The row's precondition is asserted, so its verdict never depends on timing. If it
  cannot be met, the row throws by name and does not pass by accident. Both git and tsgit
  compare ctime in whole seconds (`matchesStatData`, is-entry-stat-clean.ts:73).
- Command `setOther`: git `sparse-checkout set other`, tsgit `set({ patterns: ['other'] })`.
- `MarkerState` seeds, `marker:<state>`. They port
  the designer's r1455/seed3.sh, trimmed to what these states need. Base: `keep`=`k\n`,
  `c`=`base\n`, `dir/d`, `other/o2`; commit `base`; `branch base`; `checkout -qb u3` + `n`=`n\n`
  commit `u3`; from base, `checkout -qb x` + `c`=`x\n` commit `x`; `checkout -q main`; `c`=`stash\n`
  then `stash push -q`; `c`=`main\n` commit `main`; `c`=`main2\n` commit `main2`. Then, with
  `-c core.editor=true` and the exit code ignored (`tryGitIn`: a conflict exits non-zero by
  design):

| MarkerState | Command(s) |
|---|---|
| `none` | nothing |
| `stashApplied` (st) | `stash apply` |
| `narrowedStashApplied` (sts) | `sparse-checkout set dir`; `stash apply` |
| `cherryPicked` (cp) | `cherry-pick x` |
| `reverted` (rv) | `revert --no-edit HEAD~1` |
| `merged` (mg) | `merge --no-edit x` |
| `rebased` (rb) | `checkout -q x`; `rebase main` |
| `sequence` (seq) | `cherry-pick x u3` |
| `applyRebased` (rba) | `checkout -q x`; `rebase --apply main` |
| `mailbox` (am) | `format-patch -1 x --stdout` to a file beside the seed; `am -3 <file>` |
| `autostashMerged` (mas) | `keep`=`dirty\n`; `merge --autostash --no-edit x` |
| `mergedResolved` (mgr) | `merge --no-edit x`; `checkout HEAD -- c` |
| `cherryPickedResolved` (cpr) | `cherry-pick x`; `checkout HEAD -- c` |

### TDD steps

1. GUARD (unit migration): convert the 6 + 8 tests listed above to `cleanEntry`; run both suites.
   They pass: today's partition reads content (`createWorkingTreeDirtyCheck`,
   src/application/primitives/apply-changeset.ts:256), so recorded stat changes no verdict. If
   any fails, stop and report a blocker.
2. Write the fixture module with only the seeds, states and commands listed above. Export only
   what this part's rows use plus the types (`TwinRow`, `TwinCommand`, `TsgitOutcome`, `TwinRun`,
   `SeedName`, `StateName`). The dead-code check's project is `src/**` (its config, line 24), so test exports are not
   audited. Still, add no unused helper.
3. GUARD: `MATCHING_LEAVING_ROWS` (24), `SKIP_WORKTREE_NON_CONE_ROWS` (2), `ENTERING_ROWS` (16).
   They pass: the designer's 80-cell run classed these 42 cells already-matches on cfb53d39
   (design "The folded sparse up-to-date judgement", table rows 1, 6 and 7). Nothing in commits
   1 to 5h changes a sparse verb over a clean, marker-free index: `rewriteStageZero` is the
   identity without an unmerged entry, and `unmerged` stays absent.
4. GUARD: `GUARD_ROWS` (8). They pass: design "Lesson 038", 6 cells matched, plus the 2
   cherry-pick cells once both sides commit at a fixed date.
5. If any GUARD row fails, stop and report a blocker naming the row and the differing field.
   Never narrow a comparison and never reshape a seed to step around it (D-11). A row that times
   out under foreign load is rerun alone before it is called red.

### Gate

```
npx vitest run test/integration/sparse-checkout-uptodate-interop.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-uptodate-interop.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-uptodate-interop.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts
npm run check:test-pyramid
```

### Commit

`test(sparse-checkout): add the up-to-date twin fixtures and give clean unit entries their stat`

## Part C5i.2 — judge a file leaving the patterns by git's up-to-date check

Lands commit 5i. Follows C5i.1 and commits 1b (`rewriteStageZero`), 1c (`unmerged`) and 5d
(the sparse verbs no longer refuse under a marker).

### Context

Files this part edits:

- `src/application/primitives/internal/verify-uptodate.ts`: export `createUptodateJudge`.
- `src/application/commands/internal/apply-sparse-checkout.ts`: the partition asks the judge.
- `test/unit/application/primitives/internal/verify-uptodate.test.ts`: the judge's rows.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts`: the partition rows.
- `test/integration/sparse-checkout-uptodate-interop.test.ts`: 28 red matrix rows and 13 held
  rows. The fixture module is not edited: C5i.1 defined every state, seed and command these rows use.
- `docs/use/commands/sparse-checkout.md`: lines 60-61 describe the content check this replaces.

**Current code** (src/application/commands/internal/apply-sparse-checkout.ts; lines as of
d73a6e49, before commits 1b and 1c move them):

```ts
const isDirtyEntry = async (                                      // :80
  isDirty: ReturnType<typeof createWorkingTreeDirtyCheck>,
  absPath: string,
  entry: IndexEntry,
  stat: { readonly isDirectory: boolean },
): Promise<boolean> => {
  if (entry.mode === FILE_MODE.GITLINK) return false;
  return stat.isDirectory || isDirty(absPath, entry.id);          // :87 content compare
};
const partition = async (ctx, workdir, entries, opts): Promise<Partitioned> => {   // :102
  …
  const isDirty = createWorkingTreeDirtyCheck(ctx);               // :111
  …
    const stat = await lstatIfReachable(ctx.fs, absPath);         // FileStat | undefined (fs-probes.ts:46)
    const present = stat !== undefined;
    const dirty = stat === undefined ? false : await isDirtyEntry(isDirty, absPath, entry, stat);
    if (dirty && opts.force !== true) retained.push(entry);
    else removable.push({ entry, present });
```

`applySparseCheckout` (:262) reads `const index = await readIndex(ctx)` and calls
`partition(ctx, workdir, stage0, { ...opts, matcher: judging })` (:272). `index.indexMtime`
(`GitIndex.indexMtime?`, src/domain/git-index/index-entry.ts:102) is the racy reference.

**Target.**

```ts
// verify-uptodate.ts, beside notUptodatePaths (:110)
/** git's verify_uptodate for one present file: its cached stat settles it; a racy entry, its content. */
export const createUptodateJudge = (
  ctx: Context,
  indexMtime: IndexMtime | undefined,
): ((entry: IndexEntry, absPath: string, stat: FileStat) => Promise<boolean>) => {
  const judgement = judgementOf(ctx, indexMtime);
  return (entry, absPath, stat) => isNotUptodate(judgement, entry, absPath, stat);
};
```

- `judgementOf(ctx, indexMtime): Judgement` is a private extraction of the literal at :116-122
  (`executableBit: lazily(() => readExecutableBitTrust(ctx))`, `statCheck: lazily(() =>
  readStatCheck(ctx))`, `racy: racyContentMatcher(ctx)`, `indexMtime`). `notUptodatePaths` calls
  it in place of its literal (REFACTOR, no behaviour change). The judge returns `true` when the
  file is NOT up to date. `isNotUptodate` (:82) goes through `matchesCachedStat`
  (is-entry-stat-clean.ts:134): mode under the executable-bit trust, then `matchesStatData`
  (whole seconds; ctime, owner and inode only where `core.trustctime` or `core.checkStat` allow;
  size; racily smudged). It never looks at `assumeValid` or `skipWorktree` (git's
  `CE_MATCH_IGNORE_VALID`), then reads content only for a racy entry or an unknown index mtime.
- `isDirtyEntry(judge, absPath, entry, stat: FileStat)`: keeps the gitlink (`false`) and
  directory (`true`) arms; the last line becomes `stat.isDirectory || judge(entry, absPath,
  stat)`. Import `FileStat` from `../../../ports/file-system.js` and `type IndexMtime` from
  `../../primitives/internal/is-entry-stat-clean.js`.
- `partition(ctx, workdir, entries, opts, indexMtime: IndexMtime | undefined)` builds
  `createUptodateJudge(ctx, indexMtime)` in place of `createWorkingTreeDirtyCheck(ctx)`.
  `applySparseCheckout` passes `index.indexMtime`. Drop the `createWorkingTreeDirtyCheck`
  import, which `sparse-left-dirty.ts:126` and `apply-changeset.ts:273` still use. `force`, a
  lossy path and an absent file keep today's arms.
- `ApplySparseCheckoutResult.retained` comment (:52): "Excludees git's up-to-date check left in
  place (skip-worktree NOT set)". This is internal; the public `SparseCheckoutAppliedResult`
  carries no comment there, so `reports/api.json` does not move.
- No public surface: `createUptodateJudge` is internal (`primitives/internal`, not in any
  barrel). No error code, no type change, no barrel, no api report.
- Cost: 0 work-file reads and 0 hashes for a stat-clean file (300 → 0 in the designer's
  measure); one lstat per file stays.

**Unit rows, verify-uptodate.test.ts** (new top-level `describe('createUptodateJudge')` after
`notUptodatePaths` at :286). Reuse `buildSeededContext`, `writeWork`, `writeBlob`,
`statEntryOf` (:41), `RACY_INDEX_MTIME` or `SETTLED_INDEX_MTIME` (:51-52), `writeConfig`,
`withExecutableWorkFile` (test/unit/support/executable-work-file.ts, a mock implementation and
not a call-count spy). `const sut = createUptodateJudge(ctx, mtime)`; `stat = await
ctx.fs.lstat(abs)`:

| Given | mtime | Expected |
|---|---|---|
| entry from the file's stat, file `indexed`, entry id = `writeBlob('INDEXED')` (other bytes, same size) | settled | `false`: stat settles it, no read (git's outcome) |
| entry from the stat with `mtimeSeconds - 1` | settled | `true` |
| entry from the stat, id = `writeBlob` of the same bytes | racy | `false` after the content read |
| entry from the stat, id = `writeBlob('INDEXED')` | racy | `true`: the content read decides |
| entry from the stat, exec bit set by `withExecutableWorkFile`, trusted (no config) | settled | `true` |
| the same with `[core]\n\tfilemode = false\n` | settled | `false` |

**Unit rows, apply-sparse-checkout.test.ts** (append one describe per row; add
`afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); })` at the top of the file):

- RED A: "Given a clean file leaving the patterns whose recorded mtime is a second older than the
  file, When applySparseCheckout narrows, Then it stays on disk without the bit and is listed in
  retained". Entry `{ ...await cleanEntry(ctx, 'docs/b', docId), mtimeSeconds: recorded - 1 }`.
  No fake timers are needed: the entry's mtime is older than the index, so it is not racy and
  the stat mismatch settles it. Today: removed, `retained: []`.
- RED B: "Given a settled stat-clean file whose bytes differ from its blob under the same size,
  When applySparseCheckout narrows, Then it is removed and flagged". Use
  `vi.useFakeTimers({ toFake: ['Date'] })`: `vi.setSystemTime(T)` before `seedWorkFile(ctx,
  'docs/b', 'bbb')`, entry = `cleanEntry` with id = `writeBlob('BBB')`, then
  `vi.setSystemTime(T + 2_000)` before `seedIndex`. The index is a later second, so nothing is
  racy. Today: retained (the content differs).
- RED C (pins 0 reads): "Given a settled stat-clean file whose read would fail, When
  applySparseCheckout narrows, Then it is removed". Same timing as B with the blob of the same
  bytes, plus `vi.spyOn(ctx.fs, 'read').mockImplementation(async (path) => { if
  (path.endsWith('/docs/b')) throw new Error('read docs/b'); return original(path); })`
  (`original = ctx.fs.read.bind(ctx.fs)` taken first; the content compare reads through
  `ctx.fs.read`, compare-working-tree-entry.ts:467). This is not a call-count spy: it asserts an
  outcome. Today: rejects with `read docs/b`.
- GUARDs, existing: fresh stat → removed and flagged (line 86, migrated in C5i.1); `force` →
  removed (line 421); gitlink (lines 111, 159) and directory (line 518) → today's verdicts;
  dirty with zero stat → retained (line 397).

**Interop rows added to sparse-checkout-uptodate-interop.test.ts** (the states, the forge
helper, the `setOther` command and the 13 marker seeds they use were added to the fixture
module by C5i.1; this part does not edit the module):

- `DRIFTED_LEAVING_ROWS` = `rowsOn(LEAVING, ['touched', 'rewritten', 'madeExecutable',
  'stagedTouched', 'assumeUnchangedTouched'], 'settled')`: 20 rows, `madeExecutable` rows
  `posixOnly: true` (`core.fileMode` is false on Windows).
- `FORGED_ROWS` = `rowsOn(LEAVING, ['forgedDefault', 'forgedMinimal'], 'settled')`: 8 rows,
  `forgedDefault` rows `posixOnly: true` (ctime semantics). They assert the removal by equality
  with git, which removes `other/o2` and writes `S` (D-4: R-1464 copies git's removal of a file
  whose bytes differ). Off POSIX: 70 − 4 − 4 = 62 matrix rows.
- `HELD_ROWS` (13): seeds `marker:<state>` with `baseline: 'drifted'` (the designer's cells ran
  on unrefreshed copies; `DRIFT_DATE` on every work file makes the drift explicit on every
  platform, where a copy's new inode alone would not drift on Windows git). Command `setCone`
  for none, st, am, cp, rv, mg, rb, seq, rba, mas, mgr and cpr; `setOther` for sts. The marker seeds are
  C5i.1's `marker:<MarkerState>` seeds (r1455/seed3.sh ported).
  git 2.56.1 (r1463/hO): exit 0, `other/o2` kept `H` and warned (`dir/d` for sts), plus the
  unmerged warning naming `c` wherever `c` stays conflicted. The row asserts `retained` and
  `unmerged` from those warnings through `gitReport`, so it needs commit 1c. The 9 marker
  states run only after commit 5d, and st, sts and am keep their stages only after 1b.

### TDD steps

1. RED (verify-uptodate.test.ts, the 6 judge rows): fail with `TypeError: createUptodateJudge
   is not a function`, because the module exports no such name. Run red.
2. GREEN: `judgementOf` + `createUptodateJudge` in verify-uptodate.ts. The 6 rows pass, and the
   `notUptodatePaths` rows stay green.
3. RED (apply-sparse-checkout.test.ts A, B, C): A fails `retained` `[]` ≠ `['docs/b']` (removed
   by the equal content); B fails `removed` 0 ≠ 1 (retained: the content differs); C rejects
   with `read docs/b` (the partition reads the file). RED (interop): `DRIFTED_LEAVING_ROWS` (20)
   fail on `files` (tsgit removed `other/o2`) and `index` (`S` where git has `H`), and on
   `retained` (`[]` where git warns `other/o2`). `FORGED_ROWS` (8) fail on `files` and `index`
   (tsgit keeps `other/o2` `H` and lists it in `retained`; git removed it `S`). `HELD_ROWS`
   (13) fail on `files` and `index` (tsgit removes the drifted `other/o2`, or `dir/d` for sts,
   where git keeps it). Run all red. A row that passes here, or fails for another reason (a
   marker refusal means 5d has not landed; a missing `unmerged` means 1c has not), is a
   blocker: stop and report it.
4. GREEN: `isDirtyEntry` or `partition` or `applySparseCheckout` as in Target. All rows of step 3 pass;
   the 42 + 8 GUARD rows of C5i.1 stay green.
5. REFACTOR: `notUptodatePaths` builds its judgement through `judgementOf`; the docs page lines
   60-61 become "The narrowing pre-scan judges a file leaving the patterns as git's up-to-date
   check does: by its cached stat data, reading and converting its content (`core.autocrlf`, …,
   clean filter) only when the entry is racy. A file whose stat data drifted is left in place and
   listed in `retained`; one whose stat data match is removed, even when its bytes differ."
6. Re-run (design "Commits 5i and 5j follow 5h"): `npx vitest run test/unit -t sparse`, and the
   `sparse-checkout*`, `mv*`, `checkout*` and `reset*` suites, unit and interop. A red there is
   a blocker, not a reorder.

### Gate

```
npx vitest run test/unit/application/primitives/internal/verify-uptodate.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/verify-uptodate.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/primitives/internal/verify-uptodate.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/verify-uptodate.ts src/application/commands/internal/apply-sparse-checkout.ts test/integration/sparse-checkout-uptodate-interop.test.ts docs/use/commands/sparse-checkout.md
npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/checkout.test.ts test/unit/application/commands/reset.test.ts test/integration/sparse-checkout-absent-included-interop.test.ts test/integration/skip-worktree-uptodate-interop.test.ts
```

### Commit

`fix(sparse-checkout): leave a stat-drifted file outside the patterns, as git's up-to-date check does`

## Part C5j — keep a leftover AUTO_MERGE across a dropped todo line

### Context

Lands commit 5j. It follows 5i, and 5f before it. The all-drop rows over mgr, cpr, rvr and
seqr need 5d's `rebase` row. The drop-then-pick and skip rows compare the markers 5f clears.
Public surface: **none**.

Files (3):

- `src/application/commands/rebase.ts` — two lines swapped.
- `test/unit/application/commands/rebase.test.ts` — unit rows.
- `test/integration/pending-marker-policy-interop.test.ts` — 33 rows.

**git's rule** (git 2.56.1; design "The folded kept `AUTO_MERGE`"): each todo line that runs
removes `AUTO_MERGE`. That covers pick, reword, edit, squash and fixup, plus `exec`, `break`,
`label` and `reset`, which tsgit cannot express. A `drop` or a `noop` removes nothing, so a todo
of drops only keeps it. An empty interactive todo refuses and keeps it. An up-to-date rebase
removes it (`finishUpToDate`, already matching).

**The source today** — `replayInstruction` (rebase.ts line 2394; after 5f the line numbers are
unchanged, because 5f edits lines above and below, not this function):

```ts
const inst = ic.todo[index]!;
await removeAutoMerge(ctx);                              // line 2401
if (inst.action === 'drop') return { next: replay };     // line 2402
```

**Target:**

```ts
const inst = ic.todo[index]!;
if (inst.action === 'drop') return { next: replay };
await removeAutoMerge(ctx);
```

Leave every other `removeAutoMerge` call alone, and do not edit its body
(src/application/primitives/internal/auto-merge-ref.ts line 34). The other callers are the flat
loop at rebase.ts line 1025 (a flat todo holds no `drop`), `finishUpToDate` (line 1182),
`dropMeldMember` (line 2478), the empty-pick drops (lines 920 and 2634), `concludeStopCommit`
(line 2871), internal/replay-sequence.ts line 579, internal/branch-state.ts lines 48 and 76,
and internal/rebase-merges-steps.ts line 559. The 9 aml remover rows below are their guards.

**Unit suite** — rebase.test.ts, `describe('rebase AUTO_MERGE lifecycle')` at line 5119
(extend it). Use `seedLinear()` (line 1985), `readCommit`, `mainTipOid`, and plant the stale
value raw: `ctx.fs.writeUtf8(`${ctx.layout.gitDir}/AUTO_MERGE`, `${stale}\n`)` with `stale =
base`, as the up-to-date row at line ~5160 does.

**Interop rows** — test/integration/pending-marker-policy-interop.test.ts, beside 5f's rows,
same runner. Add the **aml** state to the seed: `merge --no-edit x` (conflicts),
`checkout HEAD -- c`, then delete the three files MERGE_HEAD, MERGE_MODE and MERGE_MSG from the
git directory. That leaves only `AUTO_MERGE`. The **sqr** arm comes from 5f. The other states come from 5d.

Interactive commands (the git twin passes `-c sequence.editor=<script>`; use the portable
`sed -i.bak`, which BSD and GNU sed both accept):

| key | git steps | tsgit act (`RebaseRunInput` rebase.ts line 208) |
|---|---|---|
| rbid (all drop) | `-c "sequence.editor=sed -i.bak -e 's/^pick/drop/'" rebase -i u3` | `rebase.run({ upstream: 'u3', interactive: [{ action: 'drop', oid: 'HEAD~1' }, { action: 'drop', oid: 'HEAD' }] })` |
| rbd1 (drop then pick) | `-c "sequence.editor=sed -i.bak -e '1s/^pick/drop/'" rebase -i u3` | `interactive: [{ action: 'drop', oid: 'HEAD~1' }, { action: 'pick', oid: 'HEAD' }]` |
| rbiempty (empty todo) | `-c "sequence.editor=sed -i.bak -e d" rebase -i u3` → rc 1 "nothing to do" | `interactive: []` → `INVALID_OPTION { option: 'interactive', reason: 'nothing to do' }` (try/catch on `.data`) |
| rbskip (stop, then skip) | `rebase x`, `rebase --skip` | `rebase.run({ upstream: 'x' })` (returns a conflict), then `repo.rebase.skip()` |

The 24 rows: `{rbid, rbd1, rbiempty, rbskip}` × `{mgr, cpr, rvr, seqr, sqr, aml}`
(`flatMap`), array `KEPT_AUTO_MERGE_ROWS`. Map the verdicts the way the file maps them: git rc
0 ↔ a returned result; rc 1 with "nothing to do" ↔ `INVALID_OPTION`. If 5d's mapping has no
`INVALID_OPTION` entry, add it with this row's exact data.

The 9 other removers over aml (array `AUTO_MERGE_REMOVER_ROWS`; each `AUTO_MERGE` either kept or
removed identically in both tools):

| key | git steps | tsgit act |
|---|---|---|
| mgutd | `merge base` (up to date) | `merge.run({ rev: 'base' })` (`MergeRunInput` merge.ts line 167) |
| cp | `cherry-pick u3` | `cherryPick.run({ commits: ['u3'] })` |
| rv | `revert --no-edit HEAD` | `revert.run({ commits: ['HEAD'] })` |
| spush | `stash push` (nothing to save) | `stash.push({})` (`StashPushInput` stash.ts line 164) |
| rhard | `reset -q --hard` | `reset({ mode: 'hard', rev: 'HEAD' })` (`ResetOptions` reset.ts line 46) |
| rmixed | `reset -q` | `reset({ mode: 'mixed', rev: 'HEAD' })` |
| rsoft | `reset -q --soft HEAD` | `reset({ mode: 'soft', rev: 'HEAD' })` |
| cosw | `checkout -q ff` | `checkout({ rev: 'ff' })` (`CheckoutSwitchOptions` checkout.ts line 96) |
| cmt | `commit -m given` (nothing staged: rc 1) | `commit({ message: 'given' })` → `NOTHING_TO_COMMIT` |

**Red at the start of this part:** the 6 `rbid` rows. tsgit removes `AUTO_MERGE` at the first
drop, and git keeps it. The other 27 are GUARDs: a pick runs and removes it in both tools
(`rbd1`), the empty todo refuses before any line runs (`rbiempty`), the stop's pick removes it
and the stop writes its own (`rbskip`), or the remover already matches (the 9).

### TDD steps

One RED per function (`replayInstruction`). Run red before the GREEN. If a RED passes, or fails
for another reason, or a GUARD fails, stop and report a blocker.

1. RED (unit): "Given a leftover AUTO_MERGE" > "When an interactive todo of drops only runs"
   (`seedLinear`, `{ upstream: base, interactive: [drop c1, drop c2, drop c3] }`) > "Then
   AUTO_MERGE still names the leftover tree". It fails today: `AUTO_MERGE` is gone.
2. GUARD (unit): "When a drop precedes a pick" (`[drop c1, pick c2, pick c3]`) > "Then the pick
   replaces it with its own result tree" (the `AUTO_MERGE` content equals the new tip's tree, as
   the row at line ~5140 asserts). It passes today (the drop removes it, then the pick writes its
   own) and after the fix (the pick removes it, then writes its own).
3. RED (interop): add the aml seed arm, `KEPT_AUTO_MERGE_ROWS` and `AUTO_MERGE_REMOVER_ROWS`.
   Run: exactly the 6 `rbid` rows fail, on `AUTO_MERGE`. The 27 others pass.
4. GREEN: swap the two lines. Rerun steps 1–3: all green.
5. REFACTOR: none.
6. GUARD (wider): every rebase and pull suite, unit and interop (as in commit 5f's step 9), and
   the existing `rebase AUTO_MERGE lifecycle` rows. If one is red, report a blocker, not a
   reorder.

### Gate

```bash
npx vitest run test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/pending-marker-policy-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/rebase-reset-interop.test.ts test/integration/rebase-start-interop.test.ts test/integration/pull-rebase-interop.test.ts test/integration/merge-conflict-over-ignored-directory-rebases-interop.test.ts
```

### Commit

`fix(rebase): keep a leftover AUTO_MERGE across a dropped todo line, as git does`

## Part C5k.1 — the flag-out interop file, its observables and its green rows

Lands a test-infra commit (no `src/` delta) ahead of commit 5k. Commit 5k would edit 7 files
(two sources, two unit suites, two interop files, the fixture module). Here the fixture module
learns the flag-out seeds and the raw index observables, and the new file lands with its 3
green rows. Every row here is a GUARD.

### Context

Files this part creates or edits:

- `test/integration/sparse-checkout-twin-fixtures.ts` (edit): deep seeds, the `writers` seed, the
  flag-out states and commands, `flagOutState`.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` (create).

**Seeds added** (the designer's seed scripts in the r1467 probe folder; tracked `keep`, dir/d,
other/o2, deep/sub/f=`f\n`):

| SeedName | Build |
|---|---|
| `deepFull` | init; the four files; `add .`; `commit -qm base` |
| `deepWide` | `deepFull` + `sparse-checkout set dir other deep` |
| `deepNonConeWide` | `deepFull` + `sparse-checkout set --no-cone /dir/ /other/ /deep/` |
| `deepNarrow` | `deepFull` + `sparse-checkout set dir` (unused by 5k; 5l, 5m use it) |
| `deepNarrowAssumeUnchanged` | `deepFull` + `update-index --assume-unchanged other/o2` + `sparse-checkout set dir` |
| `deepNonConeNarrowAssumeUnchanged` | `deepFull` + `update-index --assume-unchanged other/o2` + `sparse-checkout set --no-cone /dir/` |
| `writers` | `keep`=`k\n`, dir/d, other/o2; commit `base`; `branch cf`; `keep`=`m\n` commit `m`; `checkout -qb ff` + dir/d=`d2\n` commit `ff`; `checkout -q main`; `checkout -q cf` + `keep`=`c\n` commit `c`; `checkout -q main`; `config core.sparseCheckout true`; `config core.sparseCheckoutCone true` (the designer set the cone key in the cell; setting it in the seed is the same state) |

Add `deepNarrow` only if the dead-code check or biome stays quiet about an unused seed. Otherwise leave it to
commit 5l.

**States added** (the r1467 cell script): `assumeUnchangedFresh` (`--assume-unchanged other/o2`),
`intentToAdd` (other/n=`n\n`; `add -N other/n`), `intentToAddDeleted` (the same, then `rm
other/n`), `assumeUnchangedStaying` (`--assume-unchanged dir/d`), `assumeUnchangedStayingModified`
(the same, then dir/d=`mod\n`), `intentToAddStaying` (dir/n=`n\n`; `add -N dir/n`),
`assumeUnchangedForged` (`--assume-unchanged other/o2`; `utimes DRIFT_DATE`; `update-index -q
--refresh`; write `O2\n`; `utimes DRIFT_DATE`. The refresh skips an assume-unchanged entry, so
its stat stays stale: no ctime check needed), `keepEdited` (`keep`=`e\n`, for the reset guard).

**Commands added:** `addNonCone` (git `sparse-checkout add /other/`, tsgit `add({ patterns:
['/other/'] })`), `setWideNonCone` (`set --no-cone /dir/ /other/`, `set({ patterns: ['/dir/',
'/other/'], cone: false })`), `reapplyWideNonCone` (patternFile `'/dir/\n/other/\n'`),
`resetMixed` (`reset -q --mixed HEAD`, `reset({ mode: 'mixed', rev: 'HEAD' })`, `ResetOptions`
reset.ts:46, patternFile `CONE_NARROWED`). Exported pairs: `LEAVING_DEEP = [[setCone, 'deepFull'], [setNonCone,
'deepFull'], [reapplyCone, 'deepWide'], [reapplyNonCone, 'deepNonConeWide']]`.

**Observables** (read through real git on each tool's result; formats checked on git 2.56.1:
`git ls-files --debug -s -v` prints, per entry, its `ls-files -s -v` line, then
`  ctime: <s>:<ns>`, `  mtime: <s>:<ns>`, `  dev: <n>\tino: <n>`, `  uid: <n>\tgid: <n>`,
`  size: <n>\tflags: <hex>`):

```ts
export interface EntryObservables {
  readonly path: string;
  readonly zero: { ctime: boolean; mtime: boolean; dev: boolean; ino: boolean; size: boolean };
  readonly flags: string;                 // the raw ce_flags hex, e.g. '4000c000' for skip-worktree + assume-unchanged
}
export interface FlagOutState extends SparseState {
  readonly entries: ReadonlyArray<EntryObservables>;   // the designer's stat-zero columns and raw flags
  readonly diffFiles: ReadonlyArray<string>;           // git diff-files --name-only
  readonly refreshed: { readonly output: string; readonly diffFiles: ReadonlyArray<string> };
}
export const flagOutState: (repo: string) => Promise<FlagOutState>;
```

`refreshed`: copy the twin to `<repo>-refreshed` (`cp`, recursive), run `update-index -q
--refresh` there (stdout + stderr, exit ≤ 1), then `diff-files --name-only`, then remove the copy.
Values, not zero-ness, cannot be compared across twins: each twin's files have their own
inodes and times. The zero columns are what the design pins: git keeps the stat, tsgit zeroes
it today.

**The interop file** (`describe.skipIf(!GIT_AVAILABLE)('sparse-checkout flag-out interop', {
timeout: 60_000 }, …)`, its own `createSeedCache('tsgit-sparse-flag-out-')`). Header:

```
/**
 * Cross-tool interop — the index entry a sparse-checkout verb flags out and the directories it
 * leaves. git sets the skip-worktree bit on the entry it holds, so every other bit and the stat
 * data stay; the rows read the raw flags and the stat columns through git on both results.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a sparse-checkout verb keeps the other bits and the stat data of an entry it flags out, as git does
 *   interopSurface: sparseCheckout
 */
```

Rows of this part (all `settled`):

- `ENTERING_DISABLE_ROWS`: `untrackedSameBytes` × `[disable, 'deepNarrowAssumeUnchanged']` and
  `[disable, 'deepNonConeNarrowAssumeUnchanged']`: 2 rows.
- `WRITER_GUARD_ROWS`: `['assumeUnchangedFresh', 'keepEdited']` × `[resetMixed, 'writers']`: 1 row
  (`reset --mixed` already spreads the entry's flags, reset-skip-worktree.ts:47).

Each asserts exit 0, `resolved`, `sparseReport` = `gitReport` (for the sparse verbs) and
`flagOutState(tsgit)` = `flagOutState(git)`.

### TDD steps

1. Extend the fixture module (seeds, states, commands, `flagOutState`).
2. GUARD: `ENTERING_DISABLE_ROWS` (2): pass, since `disable` flags nothing out (design "The folded
   flag-out bits", last table row, "2 match").
3. GUARD: `WRITER_GUARD_ROWS` (1): passes, already-matches by probe (design "Lesson 038", the
   `reset --mixed` row; r1467/l1.base.cmp `MATCH l_au__mixed`).
4. A GUARD that fails is a blocker: stop and report the row and field (D-11).

### Gate

```
npx vitest run test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-flag-out-interop.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npm run check:test-pyramid
```

### Commit

`test(sparse-checkout): add the flag-out interop file with its index observables and guard rows`

## Part C5k.2 — flag the entry a sparse verb holds, keeping its other bits and stat data

Lands commit 5k. Follows C5k.1 (and commit 5j, which another planner writes and which shares
no code with this part).

### Context

Files this part edits:

- `src/domain/git-index/index-entry.ts`: add `withSkipWorktree`.
- `src/application/commands/internal/apply-sparse-checkout.ts`: `assembleEntries` flags with it.
- `test/unit/domain/git-index/index-entry.test.ts`: its rows.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts`: the partition rows.
- `test/integration/sparse-checkout-flag-out-interop.test.ts`: 42 red rows.
- `test/integration/sparse-checkout-uptodate-interop.test.ts`: the 4 held `assumeUnchangedFresh`
  rows.

**Current code.** `assembleEntries` (apply-sparse-checkout.ts:242; after 1b it may feed
`rewriteStageZero`, so find it by name):

```ts
for (const { entry } of part.removable) out.push(skipWorktreeEntry(entry));   // :252
```

`skipWorktreeEntry` (src/domain/git-index/index-entry.ts:144) rebuilds the entry from path, id
and mode with every stat field zero and `{ ...STAGE0_FLAGS, skipWorktree: true }`, so
`assumeValid` and `intentToAdd` go with the stat data. It stays: materialize-tree.ts:1130,
build-index-from-tree.ts and worktree.ts still use it, and commit 13 edits three of them.

**Target:**

```ts
// index-entry.ts, after skipWorktreeEntry
/** The entry with the skip-worktree bit set; every other bit and the stat data stay, as git's apply_sparse_checkout keeps them. */
export const withSkipWorktree = (entry: IndexEntry): IndexEntry =>
  entry.flags.skipWorktree ? entry : { ...entry, flags: { ...entry.flags, skipWorktree: true } };
```

- apply-sparse-checkout.ts: `out.push(withSkipWorktree(entry))`, beside `clearSkipWorktree`
  (:232), its mirror. Import it straight from `../../../domain/git-index/index-entry.js` (as
  verify-uptodate.ts:3 imports `cheatsUptodate`); the named barrel
  src/domain/git-index/index.ts (line 14 lists `skipWorktreeEntry`) is not edited. Drop the
  now-unused `skipWorktreeEntry` from the import at :12.
- A lossy entry rides through the spread: its `pathBytes` stay.
- Public surface: none. `withSkipWorktree` is a domain helper outside every package barrel; no
  error code, no type, no api report. Commit 13 (another planner) builds `flaggedOutEntry` on
  it in the same file.
- A planning spike confirmed that this one-line change turns no existing unit row red in
  apply-sparse-checkout, sparse-checkout, stash, status, sparse-presence-walks, checkout or
  repository (on top of the 5i change; the same 14 fixture rows only, which C5i.1 migrates).

**Unit rows:**

- index-entry.test.ts, new `describe('withSkipWorktree')` after `describe('skipWorktreeEntry')`
  (:218). RED 1: "Given an entry with assume-unchanged, intent-to-add and stat data, When
  withSkipWorktree runs, Then only the skip-worktree bit changes". `expect(sut(entry)).toEqual({
  ...entry, flags: { ...entry.flags, skipWorktree: true } })`. RED 2: "Given an entry already
  flagged, Then the same entry is returned" (`toBe`).
- apply-sparse-checkout.test.ts. RED 3: "Given a clean assume-unchanged file leaving the
  patterns, When applySparseCheckout narrows, Then it is removed and its entry keeps
  assumeValid and its recorded stat with skipWorktree set". Entry = `{ ...await cleanEntry(ctx,
  'docs/b', docId), flags: { ...STAGE0_FLAGS, assumeValid: true } }`. Assert on
  `readBackIndex(ctx).get('docs/b')` the ctime, mtime, ino and size equal the recorded ones,
  `assumeValid: true`, `skipWorktree: true`. RED 4: "Given an absent intent-to-add entry leaving
  the patterns, Then its entry keeps intentToAdd". Index entry `docs/n` with `intentToAdd: true`
  and no work file.

**Interop rows** (flag-out file, all `settled`; `LEAVING_DEEP` is C5k.1's export):

- `LEAVING_FLAG_ROWS` = `rowsOn(LEAVING_DEEP, ['assumeUnchangedFresh',
  'assumeUnchangedTouched', 'assumeUnchangedModified', 'assumeUnchangedForged', 'intentToAdd',
  'intentToAddDeleted', 'assumeUnchangedStaying', 'assumeUnchangedStayingModified',
  'intentToAddStaying'], 'settled')`: 36 rows.
- `ENTERING_FLAG_ROWS` = `untrackedSameBytes` × `[addCone, setWide, reapplyWide]` on
  `deepNarrowAssumeUnchanged` and `[addNonCone, setWideNonCone, reapplyWideNonCone]` on
  `deepNonConeNarrowAssumeUnchanged`: 6 rows. The two `disable` rows are C5k.1's. The 8
  entering-absent cells (edge S) are held for commit 5n and the 7 writer cells (edge T) for
  commit 13.

Up-to-date file: `HELD_ASSUME_UNCHANGED_ROWS` = `rowsOn(LEAVING, ['assumeUnchangedFresh'],
'settled')`: 4 rows, compared by `sparseState` like the rest of that file.

### TDD steps

1. RED 1, 2: fail with `TypeError: withSkipWorktree is not a function` (not exported). Run red.
2. GREEN: `withSkipWorktree` in index-entry.ts. RED 1, 2 pass.
3. RED 3, 4: RED 3 fails `assumeValid` false ≠ true and the stat fields 0; RED 4 fails
   `intentToAdd` false ≠ true (today `skipWorktreeEntry` rebuilds the flags from `STAGE0_FLAGS`).
   RED (interop): the 36 `LEAVING_FLAG_ROWS` fail on `entries` (tsgit's flagged-out entries are
   zero in every stat column where git's are not; `deep/sub/f` is flagged out in every one of
   them, `keep` too under `setNonCone`; the 4 `assumeUnchangedFresh` rows also on `flags`
   `40004000` ≠ `4000c000` and on `index` `S` ≠ `s`). The 6 `ENTERING_FLAG_ROWS` fail on
   `entries` (`deep/sub/f` is re-flagged with zero stat). The 4 `HELD_ASSUME_UNCHANGED_ROWS`
   fail on `index`: `S other/o2` where git has `s other/o2`. Run all red. A row that passes, or
   fails on another field, is a blocker (the design counts 42 red and 3 green in this file at
   5k).
4. GREEN: `assembleEntries` uses `withSkipWorktree`. RED 3, 4 and the 46 interop rows pass; the
   C5k.1 GUARDs and the C5i rows stay green.
5. REFACTOR: none expected; the `clearSkipWorktree` or `withSkipWorktree` pair reads as mirrors.

### Gate

```
npx vitest run test/unit/domain/git-index/index-entry.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/git-index/index-entry.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/domain/git-index/index-entry.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/domain/git-index/index-entry.ts src/application/commands/internal/apply-sparse-checkout.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts
```

### Commit

`fix(sparse-checkout): keep the assume-unchanged bit and stat data of a flagged-out entry as git does`

## Part C5l — prune the directory an absent file leaves when a verb flags it

### Context

Lands commit 5l. Files (4):

- `src/application/commands/internal/apply-sparse-checkout.ts` — the fix (design "The folded directory cleanup", rule (a)).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — unit rows.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — add 12 rows (created by commit 5k).
- `test/integration/sparse-checkout-uptodate-interop.test.ts` — add the 4 held `deleted` rows (created by commit 5i).

**git's rule (pinned, git 2.56.1).** An entry that gains the skip-worktree bit is handed to git's
`unlink_entry` even when its file is already absent; `schedule_dir_for_removal` then removes the
directory it sat in and each parent while they are empty. An entry that already had the bit is
not handed over (non-cone `skipabs` keeps the empty "other/"). Both modes, every verb.

**The source as commits 1b, 1c, 5i and 5k leave it** (base line numbers drift; find symbols by
name). In src/application/commands/internal/apply-sparse-checkout.ts:

- `interface ExcludedEntry { entry: IndexEntry; present: boolean }` (base :57).
- `interface Partitioned { included; removable: ReadonlyArray<ExcludedEntry>; retained }` (base :64).
- `partition(ctx, workdir, entries, opts, indexMtime)` (base :102; 5i added `indexMtime` and the
  stat judge): a lossy excluded entry is pushed `{ entry, present: false }` before any probe; an
  absent one `{ entry, present: false }`; a present clean one `{ entry, present: true }`.
- `buildChangeset` (base :209): `present ? deleteEntry(entry) : noopEntry(entry)` (base :216).
  This is the gap: an absent entry is a `noop`, and the delete wave prunes only from the paths it
  removed (`applyDeleteWave`, src/application/primitives/apply-changeset.ts near :650).
- `assembleEntries` (base :242): 5k pushes `withSkipWorktree(entry)` per removable entry.
- `applySparseCheckout(ctx, opts)` (base :262): reads the index, `partition`, `buildChangeset`,
  `applyChangesetWithAttributes(...)` → `applied` (`applied.writtenEntries`, `applied.written`,
  `applied.deleted`), then `lock.commit(rewriteStageZero(index.entries, () => assembleEntries(part,
  applied.writtenEntries)), 'update')` (1b), then returns `{ materialized, removed, retained,
  ...unmerged }` (1c).

**Helpers to reuse** (src/application/primitives/internal/prune-emptied-directories.ts):
`pruneEmptiedDirectories(ctx, workdir, removedPaths: Iterable<string>, surviving: SurvivingDirectories): Promise<void>`
(:84) — starts at each path's parent, removes a directory iff empty, climbs while removals
succeed, never removes a symlink or a file, never the root; `survivingDirectoriesOf(trackedPaths)` (:23);
`type SurvivingDirectories = ReadonlySet<string>` (:20). `isLossy(entry)` from
src/domain/git-index/index-path-key.ts (already imported).

**The fix** (between `applyChangesetWithAttributes` and `lock.commit`, so the prune runs before the
index is written, as the delete wave does):

```ts
/** git hands every entry that gains the bit to its unlink, so an absent one still has its directory pruned; a lossy entry's decoded name is another file. */
const absentNewlyFlagged = (part: Partitioned): ReadonlyArray<string> =>
  part.removable
    .filter(({ entry, present }) => !present && !entry.flags.skipWorktree && !isLossy(entry))
    .map(({ entry }) => entry.path);

// applySparseCheckout, after the changeset is applied
await pruneEmptiedDirectories(ctx, workdir, absentNewlyFlagged(part), NOTHING_SURVIVES);
```

`NOTHING_SURVIVES: SurvivingDirectories = new Set()` — decision candidate G6-1 (the design wrote
`survivingDirectoriesOf(writtenPaths)`; a directory holding a written file is never empty, so that
argument changes nothing observable and leaves an equivalent mutant). A second pass after the
delete wave ends in git's single-pass state: a directory is removed iff it is empty once every
unlink is done. No new type, field or export; no verdict change.

**Unit suite** — apply-sparse-checkout.test.ts. Helpers at the top of the file: `writeBlob` (:27),
`makeEntry(path, id)` (:31), `skipWorktreeOf(entry)` (:48), `seedIndex` (:54), `seedWorkFile`
(:70), `readBackIndex` (:75), `srcOnly` matcher (:83). Empty directories: `ctx.fs.mkdir(ctx.layout.workDir + '/docs/sub')`;
presence: `ctx.fs.exists(...)`. New describe blocks go after "Given an excluded entry whose file
is already absent" (base :538), which stays as it is (its "docs/" never existed). Bind
`const sut = applySparseCheckout;`.

**Interop rows — the flag-out file** (assumed shape from commit 5k; reconcile names with the 5k
part, see Notes G6). Each row copies a seed for both tools, waits one second, refreshes both with
real git (`update-index -q --refresh`), prepares the named states in both, runs one verb, and
compares every work-tree path with empty directories (`D` lines), `ls-files -s -v`, the stat
observables, the raw `ce_flags`, refs, state files, the sparse files and the verdict. Add three
state preparers (each runs in both copies, `git()` from test/integration/interop-helpers.ts :352):

| state | preparation |
|---|---|
| `deleted` | `rm other/o2` |
| `deepdel` | `rm deep/sub/f` |
| `audel` | `git update-index --assume-unchanged other/o2`, then `rm other/o2` |

Rows: the file's four-verb helper over each state (seed `full` × `set dir` (typed
`repo.sparseCheckout.set({ patterns: ['dir'] })`, `SparseCheckoutSetInput`
src/application/commands/sparse-checkout.ts :56) and × `set --no-cone /dir/` (`({ patterns:
['/dir/'], cone: false })`); seed `wide` × the pattern file `/*\n!/*/\n/dir/\n` then `reapply`
(`repo.sparseCheckout.reapply({})`, `SparseCheckoutReapplyInput` :67); seed `nwide` × "/dir/\n"
then `reapply`). 3 states × 4 = **12 rows, all red** before the fix: tsgit keeps the emptied
"other/" (`deleted`, `audel`) or "deep/sub" and `deep` (`deepdel`) where git removes them.

**Interop rows — the up-to-date file** (assumed shape from commit 5i: the file's matrix rows,
seed × `ocell`-style state × verb). Add the held `deleted` state (`rm other/o2`) × seed `full`
`set dir`, seed `full` `set --no-cone /dir/`, seed `wide` cone `reapply`, seed `nwide` non-cone
`reapply`: **4 rows, red** (tsgit keeps the empty "other/"). This needs the file's tree snapshot to
list directories; if it lists files only, these 4 rows pass before the fix: stop and report it.

### TDD steps

One RED per function (`absentNewlyFlagged` through `applySparseCheckout`); run red before the GREEN.

1. RED (unit) "Given an excluded file with no bit already absent from `docs/sub`" > "When
   applySparseCheckout narrows" > "Then `docs/sub` and `docs` are removed and the entry is flagged":
   seed `docs/sub/b` (no file, `ctx.fs.mkdir` of `docs/sub`) and `src/a` (present), `srcOnly`.
   Fails because `buildChangeset` makes the absent entry a `noop` and nothing prunes: both
   directories still exist.
2. GUARD (unit, written with step 1):
   - "Given an excluded entry that already carries the bit, its file absent, `docs/` empty" >
     "Then `docs/` stays" — passes today (no prune at all) and pins the `skipWorktree` condition.
   - "Given a lossy excluded entry `d/\uFFFD.txt` (`pathBytes` 0x64 0x2f 0xff 0x2e 0x74 0x78 0x74), `d/` empty" >
     "Then `d/` stays" — passes today; pins the `isLossy` condition.
   - "Given an excluded absent file beside an untracked `docs/u`" > "Then `docs/` and `docs/u`
     stay" — passes today; the climb stops at a non-empty directory.
3. RED (interop): add the 3 flag-out states and 12 rows, and the up-to-date `deleted` rows (4);
   run both files: exactly those 16 rows fail, on the `D other` (or `D deep`, `D deep/sub`) line
   tsgit has and git does not. Every other row of both files passes. Any other outcome: stop.
4. GREEN: `absentNewlyFlagged`, `NOTHING_SURVIVES`, the prune call. Rerun steps 1 to 3: green.
5. GUARD: the whole apply-sparse-checkout.test.ts, test/unit/application/commands/sparse-checkout.test.ts
   and the other sparse interop files (test/integration/sparse-checkout-*-interop.test.ts,
   test/integration/sparse-*.test.ts) pass unchanged. A newly red row is a blocker: report it.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts
npx vitest run test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-file-interop.test.ts test/integration/sparse-checkout-absent-included-interop.test.ts
```

### Commit

`fix(sparse-checkout): remove the directory an absent file leaves empty when a verb flags it`

## Part C5m.1 — let the apply engine clean the directories outside a given cone

### Context

Lands the first of the two source commits of design commit 5m (split: see Notes G6, "5m split").
Files (5):

- `src/domain/sparse/cone.ts` — new `coneDirectoryMatcher` (R-1472).
- `test/unit/domain/sparse/cone.test.ts` — unit rows.
- `test/unit/domain/sparse/cone.properties.test.ts` — the one property the design rules.
- `src/application/commands/internal/apply-sparse-checkout.ts` — the cleanup and the internal report.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — unit rows pinning every guard.

**Public surface: none in this part.** `coneDirectoryMatcher` is internal: export it from
src/domain/sparse/cone.ts only; do NOT add it to src/domain/sparse/index.ts (that barrel is
re-exported by src/domain/index.ts and lands in "reports/api.json"). `ApplySparseCheckoutOpts.inConeDirectory`
and `ApplySparseCheckoutResult.untrackedDirectories` are internal (commands/internal). No command
passes `inConeDirectory` yet, so no public call changes behaviour in this commit.

**git's rule (pinned, git 2.56.1; R-1468).** After the index is written, cone mode only, and only
when the index holds no unmerged entry: take every tracked directory wholly outside the cone whose
entries all carry the bit and that stands on disk as a directory. Walk it with the standard
excludes: an untracked file, symlink, or directory holding a `.git`, that is not ignored, keeps it
(git warns "directory 'other/' contains untracked files, but is not in the sparse-checkout cone");
otherwise git removes it recursively: ignored files, ignored directories, ignored nested
repositories with their `.git`, empty subdirectories (D-4: copied, git says nothing). Probe while
planning: an exclude "other/nr/*" over a nested repository "other/nr" keeps "other/" and warns
(the `.git` test fires before the walk descends). A directory the cone holds is never a candidate;
an untracked directory no entry names is never one.

**`src/domain/sparse/cone.ts` today:** `type ConeSpec = Extract<SparseSpec, { mode: 'cone' }>`
(:6, not exported); `inCone(parents, recursive, dir): boolean` (:80, private: `''` and a parent
are in; else walks up looking for a recursive ancestor); `foldAll(dirs)` (:96); `coneMatcher(spec,
options = {})` (:109) folds the sets once under `options.ignoreCase` and lowercases with
`asciiLower` per call. Add, below `coneMatcher`:

```ts
/** Whether the cone holds a directory: the rule `coneMatcher` applies to a file's parent directory. */
export const coneDirectoryMatcher = (spec: ConeSpec, options: SparseMatchOptions = {}): ((directory: string) => boolean) => {
  if (options.ignoreCase !== true) return (directory) => inCone(spec.parents, spec.recursive, directory);
  const parents = foldAll(spec.parents);
  const recursive = foldAll(spec.recursive);
  return (directory) => inCone(parents, recursive, asciiLower(directory));
};
```

**The engine today** (src/application/commands/internal/apply-sparse-checkout.ts, after commits 1b,
1c, 5i, 5k, 5l): `ApplySparseCheckoutOpts { matcher; force? }` (base :40), `ApplySparseCheckoutResult
{ materialized; removed; retained; unmerged? }` (base :47 plus 1c), `applySparseCheckout` commits
`rewriteStageZero(index.entries, ...)` under `lock` and returns. Imports already there:
`lstatIfReachable` (src/application/primitives/internal/fs-probes.ts), `joinPath`, `FilePath`.

**The fix in the engine:**

- `ApplySparseCheckoutOpts` gains `/** Cone mode only: whether the cone holds a directory. */ readonly inConeDirectory?: (directory: string) => boolean;`
- `ApplySparseCheckoutResult` gains `/** Directories outside the cone kept for the untracked content they hold, in path order. */ readonly untrackedDirectories?: ReadonlyArray<FilePath>;`
- In `applySparseCheckout`, bind the committed list: `const committed = rewriteStageZero(...)`;
  `await lock.commit(committed, 'update')`; then
  `const untrackedDirectories = await cleanSparseDirectories(ctx, workdir, committed, opts.inConeDirectory);`
  and spread `...(untrackedDirectories.length === 0 ? {} : { untrackedDirectories })` into the
  result beside 1c's `unmerged`. It runs after the commit, inside the `try`, as git runs it after
  `write_locked_index`.
- New private helpers, each under 20 lines:
  - `highestOutsideCone(path, inCone): string | undefined` — walks `path`'s leading directories
    root-first ("indexOf('/')"), returns the first one `inCone` rejects; `undefined` for a root file
    or a path whose directories are all in the cone.
  - `candidateDirectories(entries, inCone): ReadonlyArray<string>` — a `Map<string, boolean>` of
    each entry's highest outside directory to "every entry under it carries the bit", returned
    sorted (path order, `<` comparison) and filtered to the all-flagged ones.
  - `holdsUntracked(ctx, workdir, directory, isIgnored): Promise<boolean>` — depth-first over
    `ctx.fs.readdir(joinPath(workdir, directory))` (`DirEntry { name; isFile; isDirectory;
    isSymbolicLink }`, src/ports/file-system.ts :21, :182): child path is the directory joined with `child.name` by a slash;
    skip it when `isIgnored(path, child.isDirectory)`; a non-directory (file or symlink) → `true`;
    a directory with a `.git` entry inside it (`lstatIfReachable(ctx.fs, joinPath(workdir, childPath + '/.git')) !== undefined`)
    → `true`; else recurse. No tracked-path skip here: at this commit no tracked file can stand in
    a candidate directory (a present excluded file is deleted or retained with the bit cleared);
    commit 5o adds the skip with the row that reaches it.
  - `cleanSparseDirectories(ctx, workdir, entries, inCone)`: `[]` when `inCone === undefined`;
    `[]` when any entry has `flags.stage !== 0`; else for each candidate in path order whose
    `lstatIfReachable(...)?.isDirectory === true`: `holdsUntracked` → push it to the kept list
    (as `FilePath`), else `ctx.fs.rmRecursive(joinPath(workdir, directory))` (symlink-safe,
    src/ports/file-system.ts :303). The ignore predicate: `const session = await createIgnoreSession(ctx)`
    (src/application/primitives/internal/ignore-evaluator.ts :120, `IgnoreSession.match(path:
    FilePath, isDirectory): Promise<VerboseMatch>` :63), ignored when `.verdict === 'ignored'`;
    build the session only when a candidate stands on disk (no read otherwise). Commit 14 later
    passes the index to the session; nothing to do here.
- Cost (design: R-1416's counter-case only under 1 ms per 100,000 entries). Measured while
  planning: the leading-directory pass costs about 21 ms per 100,000 entries, so the bench pair of
  part C5m.3 is owed. Add no cache (a cache is an equivalent mutant; the bench pair gates the cost).

**Unit suite — cone.test.ts** (imports from src/domain/sparse/cone.js; `buildConeSpec` builds the
spec). New top-level describe `coneDirectoryMatcher` after the `coneMatcher` blocks.

**Property — cone.properties.test.ts** (arbitraries already at the top: `arbSegment`, `arbDir`,
`arbSpec`, `arbMask`, `NUM_RUNS = 100`). New describe: for every spec and directory `d` from
`arbDir`, `coneDirectoryMatcher(spec)(d) === coneMatcher(spec)(FilePath.from(d + '/f'))`, and the
same with `{ ignoreCase: true }` on both sides.

**Unit suite — apply-sparse-checkout.test.ts.** A cone fixture helper in the file:
`const coneOf = (dirs: ReadonlyArray<string>) => { const spec = buildConeSpec(dirs); return { matcher: coneMatcher(spec), inConeDirectory: coneDirectoryMatcher(spec) }; };`
(import `buildConeSpec`, `coneMatcher` from src/domain/sparse/index.js and `coneDirectoryMatcher`
from src/domain/sparse/cone.js). Ignore rules: `ctx.fs.writeUtf8(ctx.layout.gitDir + '/info/exclude', '*.log\nig/\nnr/\n')`. A nested repository: `ctx.fs.mkdir` of "docs/nr/.git" and a file
"docs/nr/.git/HEAD". A symlink: `ctx.fs.symlink('nowhere', ctx.layout.workDir + '/docs/l')`
(src/ports/file-system.ts :278). Base seed for every row: "src/a" (present) and "docs/b" (present,
clean) with `coneOf(['src'])`, so "docs/b" is removed and flagged and `docs` is the candidate.

### TDD steps

1. RED (cone.test.ts) "Given the cone of `a/b`" > "When coneDirectoryMatcher asks about `a/b`,
   `a`, `a/b/c` and `z`" > "Then in, in, in, out"; "Given ignoreCase" > "When it asks about `A/B`"
   > "Then in"; "Given no ignoreCase" > "When it asks about `A/B`" > "Then out". Fails: the module
   has no export `coneDirectoryMatcher` (TypeError: not a function).
2. RED (property, written with step 1): the consistency property above. Fails for the same reason.
3. GREEN: `coneDirectoryMatcher`. Rerun 1 and 2: green.
4. RED (engine; each fails because nothing removes a directory no changeset entry names, or the
   result carries no `untrackedDirectories`):
   - "Given cone patterns and `docs/x.log` ignored" > "When applySparseCheckout narrows with
     inConeDirectory" > "Then `docs` is removed with `x.log` and the result has no
     untrackedDirectories".
   - "Given an ignored directory `docs/ig/y`" > "Then `docs` is removed".
   - "Given an empty subdirectory `docs/e`" > "Then `docs` is removed" (today the prune of
     `docs/b`'s directory stops at `docs/e`).
   - "Given an ignored nested repository `docs/nr` with its `.git`" > "Then `docs` is removed with it".
   - "Given `docs/b` already flagged and absent, `docs/` empty" > "Then `docs` is removed" (the
     cone `skipabs` case; 5l's prune skips an entry flagged before).
   - "Given an untracked `docs/u`" > "Then `docs` and `docs/u` stay and untrackedDirectories is
     `['docs']`".
   - "Given a symlink `docs/l`" > "Then it stays and untrackedDirectories is `['docs']`".
   - "Given a nested repository `docs/nr` (`docs/nr/.git/HEAD`, `docs/nr/z`) and the exclude
     `docs/nr/*`" > "Then it stays and untrackedDirectories is `['docs']`" (pins the `.git` test:
     without it the walk would find only ignored paths).
   - "Given untracked files in `zeta/u` and `alpha/u`, both outside the cone with flagged
     entries" > "Then untrackedDirectories is `['alpha', 'zeta']`".
5. GUARD (engine, written with step 4; each passes today because nothing cleans, and pins one
   guard so a mutant that widens the deletion dies):
   - "Given `docs/x.log` ignored and no inConeDirectory (non-cone or `disable`)" > "Then `docs/x.log` stays".
   - "Given an unmerged entry `src/c` at stage 2 beside the cone patterns and `docs/x.log` ignored"
     > "Then `docs/x.log` stays and the stages stay" (the index keeps the stages since 1b).
   - "Given `coneOf(['docs/keep'])` (so `docs` is a parent directory of the cone; own seed:
     `docs/b` present and included, `docs/other/c` flagged and absent) and `docs/x.log` ignored" >
     "Then `docs/x.log` stays" (the highest directory outside the cone is `docs/other`, not `docs`).
   - "Given `docs/b` modified (retained, its bit cleared) and `docs/x.log` ignored" > "Then both
     stay" (a directory whose entries are not all flagged is no candidate).
   - "Given `docs/b` flagged, absent, and a file `docs` standing in its directory's place" > "Then
     the file `docs` stays" (a candidate that is not a directory is left).
   - "Given `src/x.log` ignored inside the cone" > "Then it stays".
6. GREEN: the options and result fields, `highestOutsideCone`, `candidateDirectories`,
   `holdsUntracked`, `cleanSparseDirectories`, the call after `lock.commit`. Rerun 4 and 5: green.
7. REFACTOR: each helper under 20 lines, nesting at most 2 (early `continue`/`return`).
8. GUARD: the whole apply-sparse-checkout.test.ts, cone.test.ts, cone.properties.test.ts,
   test/unit/application/commands/sparse-checkout.test.ts and the sparse interop files pass
   unchanged (no command passes `inConeDirectory` yet).

### Gate

```bash
npx vitest run test/unit/domain/sparse/cone.test.ts test/unit/domain/sparse/cone.properties.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/sparse/cone.ts test/unit/domain/sparse/cone.test.ts test/unit/domain/sparse/cone.properties.test.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/domain/sparse/cone.ts test/unit/domain/sparse/cone.test.ts test/unit/domain/sparse/cone.properties.test.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts
npx vitest run test/unit/application/commands/sparse-checkout.test.ts test/unit/domain/sparse/
npm run check:dead-code
```

### Commit

`refactor(sparse-checkout): let the apply engine clean the directories outside a given cone`

## Part C5m.2 — remove the tracked directories outside the cone and report the kept ones

### Context

Lands design commit 5m (its message shortened to fit 100 characters). Files (5):

- `src/application/commands/sparse-checkout.ts` — pass `inConeDirectory` in cone mode; carry `untrackedDirectories`.
- `test/unit/application/commands/sparse-checkout.test.ts` — the hand-off rows.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — add 102 rows.
- `test/integration/sparse-checkout-uptodate-interop.test.ts` — add the 2 held cone `skipabs` rows.
- `reports/api.json` — regenerated (`npm run docs:json`).

**Public surface (decided: public, additive).** `SparseCheckoutAppliedResult` (src/application/commands/sparse-checkout.ts
:49) gains `/** Directories outside the cone a cone verb kept because they hold untracked content, in path order; present only when non-empty. */ readonly untrackedDirectories?: ReadonlyArray<FilePath>;`
Gates (.claude/workflow/surface-gates.md): no error code, no barrel change, no new command, no
facade change; `reports/api.json` changes (a prepush gate, `check:doc-typedoc`): regenerate it
with `npm run docs:json` in this part and commit it. The page docs/use/commands/sparse-checkout.md
(interface block at :12, "Dirty out-of-cone files are retained" at :60) is the documentation
phase's (Notes G6). `feat`, no `!` (D-6).

**The source today** (src/application/commands/sparse-checkout.ts; 1c already added `unmerged`):

- `applyAndPersist(ctx, spec, text, options)` (:155) builds the matcher with
  `buildSparseMatcher(spec, await readSparseMatchOptions(ctx))` and calls
  `applySparseCheckout(ctx, applyOpts(matcher, options.force))`. Serves `set` and `add`.
- `sparseCheckoutReapply(ctx, input?)` (:204): `loadSparseMatcher(ctx)`, `readSparseConfig(ctx)`,
  `applySparseCheckout(ctx, applyOpts(matcher, input?.force))`, `toApplied(sparse.cone, applied)`.
- `sparseCheckoutDisable` (:218): matcher `undefined` — passes nothing, untouched.
- `applyOpts(matcher, force)` (:125); `toApplied(cone, applied)` (:268).

**The fix:**

- A private `coneOpts(spec: SparseSpec, options: SparseMatchOptions): Pick<ApplySparseCheckoutOpts, 'inConeDirectory'>`
  → `spec.mode === 'cone' ? { inConeDirectory: coneDirectoryMatcher(spec, options) } : {}`.
  Import `coneDirectoryMatcher` from "../../domain/sparse/cone.js" (not the barrel), `type
  SparseMatchOptions` from the barrel.
- `applyAndPersist`: read `const matchOptions = await readSparseMatchOptions(ctx)` once; pass
  `{ ...applyOpts(buildSparseMatcher(spec, matchOptions), options.force), ...coneOpts(spec, matchOptions) }`.
- `sparseCheckoutReapply`: also parse the pattern file as `list` does:
  `const { spec } = parseSparseCheckout((await readSparsePatternText(ctx)) ?? '', sparse.cone);`
  (a degraded cone file parses to `mode: 'no-cone'` and passes nothing; non-cone config parses
  non-cone). Pass `coneOpts(spec, await readSparseMatchOptions(ctx))` beside `applyOpts`.
- `toApplied`: add `...(applied.untrackedDirectories === undefined ? {} : { untrackedDirectories: applied.untrackedDirectories })`
  beside 1c's `unmerged`.

**Unit suite** — sparse-checkout.test.ts (helpers: `seedRepoWithTree()` (:117) seeds
"src/app/main.ts", "src/util.ts", "docs/guide.md" present; `seedWorkFile`, `fileExists`,
`enableSparse(ctx, cone)` (:84), `CONE_SRC_FILE = '/*\n!/*/\n/src/\n'` (:106), `readSparseFile`).
An ignored file: `ctx.fs.writeUtf8(ctx.layout.gitDir + '/info/exclude', '*.log\n')` then
`seedWorkFile(ctx, 'docs/x.log', 'x')`. New describe `'directories outside the cone'` after
`'dirty-file retention'` (:931).

**Interop rows — the flag-out file** (assumed shape from commit 5k; Notes G6). The seeds are the
file's `full`, `wide`, `nwide`, `narrow`. The nested repository is built ONCE: if the file has no
template yet, add one in `beforeAll` (`git init -q`, `z` = "z\n", `git add z`, `git commit -qm n`
with `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` pinned to `@1700000000 +0000`, through `runGit` with
`runGitEnv()`, test/integration/interop-helpers.ts :177, :245) and copy it with
`cpSync(template, target, { recursive: true })` into both copies; never run `git init` per copy
(each copy would get its own `.git` bytes, the probe artefact the design records). Add these
state preparers (both copies; `+` composes states left to right, as the file already does):

| state | preparation |
|---|---|
| `skipabs` | `git update-index --skip-worktree other/o2`; `rm other/o2` |
| `fresh` | nothing (exists since 5k if the file names it so) |
| `untracked` | "other/u" = "u\n" |
| `ignored` | ".git/info/exclude" = "*.log\nig/\n"; "other/x.log" = "x\n" |
| `ignoreddir` | exclude "*.log\nig/\n"; "other/ig/y" = "y\n" |
| `emptysub` | `mkdir other/e` |
| `nested` | the template copied to "other/nr" |
| `ignnested` | exclude "*.log\nig/\nnr/\n"; the template copied to "other/nr" |
| `deepskip` | `git update-index --skip-worktree deep/sub/f`; `rm deep/sub/f` |
| `deepign` | exclude "*.log\n"; `mkdir -p deep`; "deep/x.log" = "x\n" |
| `rootempty` | `mkdir zz` |
| `unm` | `git update-index --index-info` with `0 <id of :keep> 0\tkeep`, then `100644 <id> 1\tkeep` and `100644 <id> 2\tkeep` (id from `git rev-parse :keep`) |
| `deepempty` | `mkdir -p deep` |
| `deepunt` | `mkdir -p deep`; "deep/u" = "u\n" |
| `deepignnest` | exclude "nr/\n"; the template copied to "deep/nr" |
| `deepigndir` | exclude "ig/\n"; "deep/ig/y" = "y\n" |
| `trackedign` | "other/.gitignore" = "*.tmp\n"; `git add other/.gitignore`; `git commit -qm gi` (dates pinned as above); "other/z.tmp" = "t\n" |
| `untlink` | `symlink('nowhere', other/l)` — POSIX only (filtered off POSIX as the file filters link rows) |

Verbs (all exist since 5k): `setc` = `set dir` / `set({ patterns: ['dir'] })`; `setn` =
`set --no-cone /dir/` / `set({ patterns: ['/dir/'], cone: false })`; `reapc` = pattern file
"/*\n!/*/\n/dir/\n" then `reapply` / `reapply({})`; `reapn` = "/dir/\n" then `reapply`; `addc` =
`add other` / `add({ patterns: ['other'] })` (`SparseCheckoutAddInput` :62); `setw` = `set dir other`
/ `set({ patterns: ['dir', 'other'] })`. The four-verb helper = `full` × `setc`, `full` × `setn`,
`wide` × `reapc`, `nwide` × `reapn`.

Rows (102):

| group | rows | red |
|---|---|---|
| four-verb helper × `skipabs`, `fresh+untracked`, `fresh+ignored`, `fresh+ignoreddir`, `fresh+emptysub`, `fresh+nested`, `fresh+ignnested`, `deleted+ignored`, `skipabs+ignored`, `skipabs+ignoreddir`, `skipabs+untracked`, `skipabs+emptysub`, `skipabs+nested`, `skipabs+ignnested`, `deepskip`, `fresh+deepign`, `deepskip+deepign`, `rootempty`, `skipabs+ignored+unm` | 76 | the 2 cone verbs of the 13 cleanup states (`skipabs`, `fresh+ignored`, `fresh+ignoreddir`, `fresh+emptysub`, `fresh+ignnested`, `deleted+ignored`, `skipabs+ignored`, `skipabs+ignoreddir`, `skipabs+emptysub`, `skipabs+ignnested`, `deepskip`, `fresh+deepign`, `deepskip+deepign`): 26, the directory kept where git removes it; the 2 cone verbs of `fresh+untracked`, `fresh+nested`, `skipabs+untracked`, `skipabs+nested`: 8, no `untrackedDirectories` where git warns |
| `narrow` × `addc`, `setc`, `reapc`, `setw` × `deepempty`, `deepign`, `deepigndir`, `deepignnest`, `deepunt` | 20 | 16 cleanup (the first four states; "deep/" kept where git removes it) + 4 report (`deepunt`) |
| `full` × `setn`, `nwide` × `reapn` × `trackedign` | 2 | 0 (non-cone, already matches) |
| four-verb helper × `fresh+untlink` | 4 | 2 report (cone) |

56 red (42 cleanup, 14 report), 46 GUARD (every non-cone row, `rootempty` and
`skipabs+ignored+unm` in cone: the untracked "zz/" is no candidate, and an unmerged `keep` stops
the cleanup, its stages kept since 1b). The 2 cone `trackedign` rows (commit 14) and the 4
`expmod` rows (commit 5o) are not written here. The verdict: git's rc 0 in every row; tsgit's
`untrackedDirectories ?? []` equals the directories named by git's
`warning: directory '<d>/' contains untracked files, but is not in the sparse-checkout cone`
lines (trailing "/" dropped), rebuilt from stderr, never compared as text (R-249).

**Interop rows — the up-to-date file** (assumed shape from 5i): the held `skipabs` state
(`git update-index --skip-worktree other/o2`; `rm other/o2`) × seed `full` `set dir` and seed
`wide` cone `reapply`: **2 rows, red** (tsgit keeps the empty "other/").

### TDD steps

1. RED (unit; each fails because the command passes no `inConeDirectory`, so `docs/` and its
   ignored `x.log` stay):
   - "Given a full repo, `docs/x.log` ignored" > "When set runs in cone mode on `src`" > "Then
     `docs` is removed".
   - "Given a cone repo on `src/app`, `docs/x.log` ignored" > "When add runs with `src`" >
     "Then `docs` is removed".
   - "Given a cone repo on `src` and `docs/x.log` ignored" > "When reapply runs" > "Then `docs`
     is removed".
   - "Given a cone set on `src` and an untracked `docs/u`" > "When set runs" > "Then the result
     equals `{ cone: true, materialized: 0, removed: 1, retained: [], untrackedDirectories: ['docs'] }`".
2. GUARD (unit, written with step 1; each passes today and pins one hand-off condition):
   - "Given `docs/x.log` ignored" > "When set runs with `cone: false` on `/src/`" > "Then
     `docs/x.log` stays".
   - "Given cone config and a pattern file that is not cone-shaped (`/src/\n!/src/b\n`, written by
     hand with `enableSparse(ctx, true)`)" > "When reapply runs" > "Then `docs/x.log` stays".
   - "Given a cone repo and `docs/x.log` ignored" > "When disable runs" > "Then `docs/x.log` stays".
   - "Given a cone set with nothing kept" > "Then the result has no `untrackedDirectories` key"
     (`expect(Object.keys(result)).not.toContain('untrackedDirectories')`).
3. RED (interop): add the preparers and the 102 flag-out rows and the 2 up-to-date rows; run both
   files: exactly the 56 + 2 rows above fail (a `D`/`F` line under `other/` or `deep/` tsgit keeps,
   or the missing report); every other row passes. Any other outcome: stop and report.
4. GREEN: `coneOpts`, the two call sites, `toApplied`. Rerun steps 1 to 3: green.
5. `npm run docs:json`; check `git diff --no-ext-diff --stat reports/api.json` shows the new
   member (the typedoc-id churn is normal).
6. GUARD: the existing sparse-checkout.test.ts rows (their `toEqual` results carry no new key when
   nothing is kept), apply-sparse-checkout.test.ts, and every sparse interop file pass. A row that
   turns red because tsgit now removes a directory: compare with real git on the same seed; if git
   removes it too, report it (an existing row known to no design); if git keeps it, stop: blocker.

### Gate

```bash
npx vitest run test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/sparse-checkout.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/sparse-checkout.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts
npm run check:test-pyramid
npm run check:doc-typedoc
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-file-interop.test.ts test/integration/sparse-checkout-absent-included-interop.test.ts test/integration/sparse-checkout-ignorecase-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts
```

### Commit

`feat(sparse-checkout): remove tracked directories out of the cone, report those untracked files keep`

## Part C5m.2b — a path behind a symlink to a file is not absent to a sparse verb

### Context

A fold found by C5m.2's probes (R-1486). Files (4):

- `src/application/commands/internal/apply-sparse-checkout.ts` — the presence probe of a leaving
  entry (`lstatIfReachable`, which folds ENOTDIR into absent; read on disk).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts`
- `test/integration/sparse-checkout-flag-out-interop.test.ts`
- `test/integration/sparse-checkout-twin-fixtures.ts` — a `linkedFile` state.

**Proof on disk (C5m.2's probe).** Seed `full`, tracked `other/o2`; replace the directory `other`
with a symlink to a regular file; run a cone set that leaves `other`. git 2.56.1 lists `other/o2`
as not up to date, exit 0, and keeps the entry without the bit; tsgit reports `retained: []` and
flags it as if the file were absent. Probe the whole dump first (the index bits of `other/o2`, the
link left in place, the warning) and let the row follow git.

### TDD steps

1. RED interop row: `setCone` over `full` with the `linkedFile` state, whole state and report
   against git's. GUARD rows: a dangling link and a link to a directory keep their current rows.
2. RED unit row: a leaving entry whose leading component is a link to a file is retained, not
   flagged as absent.
3. GREEN: tell a leading component that is not a directory apart from an absent path in the
   presence probe of a leaving entry, the way git's up-to-date check does.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-twin-fixtures.ts \
  && npm run check:spelling && npm run check:test-pyramid && npm run check:dead-code
```

### Commit

`fix(sparse-checkout): keep a path behind a symlink to a file as not up to date, as git does`

## Part C5m.3 — bench the cone cleanup against a floor twin

### Context

Test infrastructure only (no "src/" delta), after the code it measures (design commit 5m, "Cost
(D-7)": a bench pair is owed when the pass costs 1 ms or more per 100,000 entries; measured while
planning at about 21 ms). Files (1):

- `test/bench/sparse-checkout.bench.ts` — new (file name words checked with cspell: 0 issues).

Pattern to copy: test/bench/status-sparse.bench.ts (whole file, 60 lines): `benchScenario(given,
whenThen, factory)` and `prepared(build)` from test/bench/support/bench-dsl.ts, `removeSync` from
test/bench/support/fixture-scratch.ts, `setupSparseStatusFixture('absent-directories')` from
test/bench/fixtures.ts (:753; 200 directories × 100 files, cone config, pattern file
"/*\n!/*/\n", every entry skip-worktree, the directories absent). The doc-comment shape of the
three-row pair: test/bench/merge.bench.ts lines 55-70 and 150-160 ("new work", "floor twin",
"defect twin"; "The gate sits between the measured new/floor ratio and the defect/floor ratio; it
is recorded in the design doc, not asserted here").

Rows, one fixture each, built in `setup` (open the repository, sleep `SETTLE_DELAY_MS`, one warm
`reapply({})` so samples start from the settled state):

- new work: `repo.sparseCheckout.reapply({})` (cone: the leading-directory pass, one `lstat` per
  candidate directory, none on disk).
- floor twin: `applySparseCheckout(repo.ctx, { matcher: await loadSparseMatcher(repo.ctx) })`
  (src/application/commands/internal/apply-sparse-checkout.ts, src/application/primitives/read-sparse-checkout.ts;
  the engine with no `inConeDirectory`), then one `lstat` per top-level directory of the fixture
  (`repo.ctx.fs.lstatIfReachable` or the fs-probes helper; the work no implementation can avoid).
- defect twin: the floor, then one `lstat` per index entry (`readIndex(repo.ctx)`), as if the
  cleanup probed each entry instead of each directory.

Titles: `Given a cone sparse checkout of 20000 skip-worktree files whose directories are removed` >
`When reapply() runs, Then measure tsgit alone` / `… (floor twin)` / `… (defect twin)`.

### TDD steps

1. GUARD: `npx vitest bench --run test/bench/sparse-checkout.bench.ts` on a quiet machine (check
   `uptime` and no foreign Stryker first); the three rows run and report. Record the new/floor and
   defect/floor ratios in the file's doc comment and in the part report; the session copies them
   to the design's Gates. No gate is asserted in the file.
2. GUARD: `npm run check:types` and biome pass on the new file.

### Gate

```bash
npx vitest bench --run test/bench/sparse-checkout.bench.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check test/bench/sparse-checkout.bench.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/bench/sparse-checkout.bench.ts
```

### Commit

`test(bench): measure the cone cleanup of a sparse-checkout verb against a floor twin`

## Part C5n — keep the flags of a file a sparse verb brings back

### Context

Lands commit 5n. Needs 5k (the stat comparison) and 5m (the directory comparison of the cone
rows). Files (3):

- `src/application/commands/internal/apply-sparse-checkout.ts` — the fix (design "The folded entering bits", R-1473 edge S).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — unit rows.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — add 24 rows.

**git's rule (pinned).** An entering entry is the cache entry git holds with the bit cleared. A
file git writes gives that entry its stat data; every other bit stays (`h` for an assume-unchanged
file). A file already present is not written ("already present" warning) and keeps its bits; a
path a leading file blocks is not written and keeps its bits.

**The source** (`assembleEntries`, base :242; the included loop at base :249-251):
`out.push(writtenByPath.get(indexPathKey(entry)) ?? clearSkipWorktree(entry));` — the writer's
record comes from `indexEntryFromStat` with `STAGE0_FLAGS`
(src/application/primitives/internal/index-entry-from-stat.ts :57), so the held entry's
`assumeValid` and `intentToAdd` are lost. `clearSkipWorktree(entry)` (base :232) is the not-written arm.

**The fix:**

```ts
/** git's entering entry: the cache entry it holds, the bit cleared, the stat of the file it wrote. */
const enteringEntry = (held: IndexEntry, written: IndexEntry): IndexEntry => ({
  ...written,
  flags: { ...held.flags, skipWorktree: false },
});
// assembleEntries, included loop
const written = writtenByPath.get(indexPathKey(entry));
out.push(written === undefined ? clearSkipWorktree(entry) : enteringEntry(entry, written));
```

The written record's `pathBytes` and stat data stay; both records are stage 0. No type change.

**Unit suite** — apply-sparse-checkout.test.ts, after "Given a widened entry" (base :608). Seed an
entry "docs/b" with `flags: { ...STAGE0_FLAGS, skipWorktree: true, assumeValid: true }`, its file
absent, matcher including "docs/" (e.g. `(path) => true` or `undefined` for disable).

**Interop rows** (flag-out file; seeds `narrowau` (cone `dir`, "other/o2" assume-unchanged then
narrowed by git) and `nnarrowau` (the same, non-cone "/dir/"), both since 5k). Add preparers:

| state | preparation |
|---|---|
| `absent` | nothing (the seed's "other/o2" is absent and flagged with both bits) |
| `umod` | `mkdir -p other`; "other/o2" = "zz\n" |
| `block` | a file `other` = "b\n" at the root |

Verbs (since 5k): `narrowau` × `addc` (`add({ patterns: ['other'] })`), `dis` (`disable({})`,
`SparseCheckoutDisableInput` :71), `setw` (`set({ patterns: ['dir', 'other'] })`), `reapw`
(pattern file "/*\n!/*/\n/dir/\n/other/\n", then `reapply({})`); `nnarrowau` × `addn`
(`add({ patterns: ['/other/'] })`), `dis`, `setwn` (`set({ patterns: ['/dir/', '/other/'], cone: false })`),
`reapwn` ("/dir/\n/other/\n", then `reapply({})`). 3 states × 8 = **24 rows: 8 red** (`absent`:
tsgit writes `H other/o2`, git `h`), **16 GUARD** (`umod`, `block`: not written, flags kept today).
For `block` and `umod` the verdict includes the "already present" list git warns with
(`retained` is not involved; compare the work tree and `ls-files -v`).

### TDD steps

1. RED (unit) "Given an absent flagged file marked assume-unchanged" > "When applySparseCheckout
   brings it back and writes it" > "Then its entry keeps assumeValid, loses skipWorktree and takes
   the written file's size and mtime": fails because the written record carries `STAGE0_FLAGS`
   (`assumeValid: false`).
2. GUARD (unit, with step 1): "Given a flagged assume-unchanged entry whose file is already present"
   > "When it enters the patterns" > "Then it keeps assumeValid and is not written" — passes today
   through `clearSkipWorktree`.
3. RED (interop): add the 3 preparers and 24 rows; run: exactly the 8 `absent` rows fail (on the
   `ls-files -v` tag and the raw flags); the 16 others pass. Any other outcome: stop.
4. GREEN: `enteringEntry`. Rerun 1 to 3: green.
5. GUARD: the whole apply-sparse-checkout.test.ts and the sparse interop files pass.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npx vitest run test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts
```

### Commit

`fix(sparse-checkout): keep the flags of a file a sparse verb brings back, as git does`

## Part C5o — leave an already flagged entry under sparse.expectFilesOutsideOfPatterns

### Context

Lands commit 5o (its message shortened to fit 100 characters). Needs 5k and 5m. Files (3):

- `src/application/commands/internal/apply-sparse-checkout.ts` — the fix (design "The folded expected files outside the patterns", R-1474, answer A).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — unit rows.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — add 32 rows.

**git's rule (pinned; R-1474: copy git, D-4).** Under `sparse.expectFilesOutsideOfPatterns` git's
index read keeps the bit of a present file, and `apply_sparse_checkout` verifies only an entry
that gains the bit. An entry that already has it and stays outside the patterns is left: file,
bits, stat data. In cone mode the cleanup of 5m then takes its directory (every entry carries the
bit; the walk skips the tracked file and finds nothing untracked), so git removes "other/" with a
present, MODIFIED "other/o2" — the bytes `mod` end in no object, git prints nothing, rc 0. With an
untracked "other/u" beside it, git keeps the directory and warns. Non-cone keeps the file, `S`.

**The source** (`partition`, base :102; after 5i it takes `indexMtime`): every excluded entry is
judged as leaving (lossy → `removable` with `present: false`; else `lstatIfReachable`, the
up-to-date judge, then `retained` or `removable`). `Partitioned` (base :64). `buildChangeset`
(base :209) loops `part.removable`. `assembleEntries` (base :242) pushes `withSkipWorktree(entry)`
per removable entry (5k). `absentNewlyFlagged` (5l) filters `!present && !entry.flags.skipWorktree && !isLossy(entry)`.
`holdsUntracked` (5m) has no tracked-path skip.

**The fix:**

- `Partitioned` gains `/** Out-of-pattern entries that already carry the bit — git's, never verified. */ readonly alreadyFlagged: ReadonlyArray<IndexEntry>;`
- `partition`: right after the `isIncluded` test (before the lossy test):
  `if (entry.flags.skipWorktree) { alreadyFlagged.push(entry); continue; }`; return it.
- `assembleEntries`: `out.push(...part.alreadyFlagged)` unchanged. `buildChangeset` gives them no
  changeset entry (it never reads the bucket). Without the config they are the absent flagged
  entries that rode as `removable` no-ops: same index result.
- REFACTOR: `absentNewlyFlagged` drops its `!entry.flags.skipWorktree` test (no flagged entry
  reaches `removable` any more; the test would be dead and an equivalent mutant).
- `holdsUntracked` gains the tracked-path skip: `cleanSparseDirectories` builds
  `const tracked = new Set(entries.map((entry) => entry.path as string))` once (only when a
  candidate stands on disk) and the walk `continue`s on `tracked.has(path)` before the ignore test.
  Reached now: a present flagged file stays in a candidate directory.
- Answer A of candidate 63 (R-1474): nothing keeps a directory for a modified flagged file.

**Unit suite** — apply-sparse-checkout.test.ts. Config for the rows:
`ctx.fs.writeUtf8(ctx.layout.gitDir + '/config', '[core]\n\tsparseCheckout = true\n[sparse]\n\texpectFilesOutsideOfPatterns = true\n')`
then `invalidateConfigCache(ctx)` (src/application/primitives/config-read.ts), so `readIndex`
keeps the bit of a present file (`clearSkipWorktreeFromPresentFiles`,
src/application/primitives/internal/clear-skip-worktree-from-present-files.ts :134, returns early).

**Interop rows** (flag-out file; seeds `full`, `wide`, `nwide`, `narrow` since 5k; add the seed
`nnarrow`: a fresh seed narrowed by `git sparse-checkout set --no-cone /dir/`, built like the others).
Preparers (every one first runs `git config sparse.expectFilesOutsideOfPatterns true`):

| state | preparation after the config |
|---|---|
| `expclean` | `git update-index --skip-worktree other/o2` |
| `expdrift` | the bit; `touch -t 202001010000 other/o2` (`utimesSync` to 2020-01-01T00:00 local) |
| `expmod` | the bit; "other/o2" = "mod\n" |
| `expunt` | the bit; "other/u" = "u\n" |
| `nexpclean` | `mkdir -p other`; "other/o2" = "o2\n" (the seed's entry is flagged) |
| `nexpmod` | `mkdir -p other`; "other/o2" = "mod\n" |

Rows (32): the four-verb helper × `expclean`, `expdrift`, `expmod`, `expunt` (16); `narrow` ×
`addc`, `dis`, `setw`, `reapc` and `nnarrow` × `addn`, `dis`, `setwn`, `reapn` × `nexpclean`,
`nexpmod` (16).

| group | red |
|---|---|
| `expclean`, `expdrift`, `expmod` × `setn`, `reapn` (6) | red: tsgit removes the clean file or retains the others with `H`; git keeps `S` |
| `expdrift`, `expmod` × `setc`, `reapc` (4) | red: tsgit `H`, `retained`, "other/" kept; git removes "other/" |
| `expunt` × 4 | red: tsgit removes `o2`; git keeps `o2` `S` (cone: "other/" kept, warned) |
| `nexpclean`, `nexpmod` × `reapc`, `reapn` (4) | red: tsgit `H`, `retained`; git removes "other/" (cone) or keeps `S` (non-cone) |
| `expclean` × `setc`, `reapc` (2) | GUARD: both end with "other/" removed |
| `nexp*` × `addc`, `dis`, `setw`, `addn`, `dis`, `setwn` (12) | GUARD: bit cleared, not written, "already present" warned, in both |

18 red, 14 GUARD. The 3 data-loss rows (`full` × `expmod` × `setc`, `wide` × `expmod` × `reapc`,
`narrow` × `nexpmod` × `reapc`) also assert git's removal and that no object holds the bytes:
`git hash-object --stdin` of "mod\n" (no `-w`) gives the id; `git cat-file -e <id>` exits non-zero
in both copies (`tryRunGitWithExit`, test/integration/interop-helpers.ts :430). The `expunt` cone
rows assert `untrackedDirectories` equals `['other']` (git's warning).

### TDD steps

1. RED (unit; each fails because `partition` judges the flagged entry as leaving):
   - "Given the config and a flagged clean file `docs/b` present outside the patterns" > "When
     applySparseCheckout narrows" > "Then the file stays, `removed` is 0, `retained` is empty and
     its entry equals the seeded one" (today: deleted).
   - "Given the config and a flagged modified file present" > "Then it stays, `retained` is empty
     and the entry keeps the bit" (today: `retained: ['docs/b']`, bit cleared).
   - "Given the config, cone patterns on `src` with inConeDirectory, a flagged modified `docs/b`
     present and nothing else in `docs`" > "Then `docs` is removed with the file and the result
     has no untrackedDirectories" (today: retained, `docs` kept).
   - "Given the same with an untracked `docs/u`" > "Then `docs`, `docs/b` and `docs/u` stay and
     untrackedDirectories is `['docs']`" (today: `docs/b` retained, `docs` not a candidate, no field).
2. GUARD (unit, with step 1): "Given a flagged entry whose file is absent" > "Then its entry is
   unchanged and nothing is pruned" — passes today (a removable no-op).
3. RED (interop): add the `nnarrow` seed, the 6 preparers and the 32 rows; run: exactly the 18
   rows above fail; the 14 GUARDs pass. Any other outcome: stop.
4. GREEN: the `alreadyFlagged` bucket, `assembleEntries`, the tracked-path skip. Rerun 1 to 3: green.
5. REFACTOR: drop the dead `skipWorktree` test from `absentNewlyFlagged`; rerun the 5l unit rows
   (the "already carries the bit" GUARD now passes through `alreadyFlagged`).
6. GUARD: the whole apply-sparse-checkout.test.ts, sparse-checkout.test.ts, and every sparse
   interop file (the expect-files config file test/integration/sparse-expect-files-config-interop.test.ts
   included) pass.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npx vitest run test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts test/integration/sparse-expect-files-config-interop.test.ts
```

### Commit

`fix(sparse-checkout): leave a flagged entry under sparse.expectFilesOutsideOfPatterns, as git does`

## Part C6.1 — the octopus label check and the octopus writer pinned on the bytes it is given

### Context

Lands its own commit (test infra, no source delta): the label check commit 6 and commit 8 share,
and one octopus writer row that would otherwise break twice (commit 6 changes its labels, commit 6a
its bytes). It exists only because commit 6 would edit 7 files (the plan-lint ceiling is 6).

Files (2):

- `test/integration/merge-file-labels.ts` — new shared fixture module (no test of its own: its
  checks run inside every row that calls it, from commit 6 on). The name was spelled with cspell
  (merge file labels: 0 issues).
- `test/unit/application/commands/internal/octopus-worktree.test.ts` — one assertion rewritten.

**The module.** git's `git-merge-one-file` labels an octopus or resolve conflict with the names of
three `mkstemp` files, `.merge_file_` plus 6 characters of `[A-Za-z0-9]`. Only those 6 characters
may be normalised. The work-tree files reach the check as the record twinState builds
(test/integration/merge-twin-fixtures.ts, `twinState` line 152, its `files` field: name to the
onDisk line, `'plain <bytes>'`, `'exec <bytes>'`, `'link <target>'`, or `undefined`). Exports:

```ts
export type WorkFiles = Readonly<Record<string, string | undefined>>;
export interface NamedLabels {
  readonly files: WorkFiles;
  /** Per file that holds a labelled marker, its labels in file order. */
  readonly labels: Readonly<Record<string, ReadonlyArray<string>>>;
}
export const NORMALISED_SUFFIX = 'XXXXXX';
/** git's one-file merge labels are mkstemp names: only their six random characters are normalised. */
export const withMergeFileLabelsNamed = (files: WorkFiles): NamedLabels => …;
/** Every `.merge_file_` label any file holds, for a row where git writes none. */
export const mergeFileLabelsOf = (files: WorkFiles): ReadonlyArray<string> => …;
```

Rules the implementation keeps (each a small function, under 20 lines, no nesting over 2):

- A marker line is `/^(?:<{7}|\|{7}|>{7})(?: .*)?$/gm` (seven `<`, `|` or `>`, then a space and a
  label, or nothing). The `=======` separator is not a marker line.
- Every marker line must match `/^(<{7}|\|{7}|>{7}) \.merge_file_([A-Za-z0-9]{6})$/` whole. One
  that does not (`HEAD`, a head name, an abbreviated id, 5 or 7 characters, a bare marker) throws
  an Error whose message names the file and quotes the line (for example
  "c: marker line \"<<<<<<< HEAD\" is not a .merge_file_ label") before any
  comparison. This is what keeps the normalisation from hiding a wrong shape.
- The 6 characters become `XXXXXX`; everything else in the file stays byte for byte, so a swapped
  pair (ours below the separator) still fails the comparison of `files`.
- `labels[name]` holds the full labels (`.merge_file_DVyN0r`) in file order; a row asserts their
  count and that they are pairwise distinct (`new Set(l).size === l.length`), in each tool.
- `mergeFileLabelsOf` returns every `.merge_file_` label found, with no shape check: the two-head
  guard asserts it is empty in both tools and compares the files raw.
- No phase or ruling reference in comments; the doc comments say why.

**The writer row today** (octopus-worktree.test.ts lines 280-306, "Given an octopus whose last
head conflicts on a path" > "When the conflict is written" > "Then writeStop receives the recorded
paths and the work file holds the markers"). It runs octopusMerge on the `diverged` seed (lines
67-83: `x` added by `main` as "ours\n" and by `r2` as "theirs\n", no base, no empty blob in the
store), then writeOctopusConflict, and line 302 asserts the literal
`'<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> r2\n'`. Commit 6 turns those labels into drawn
names and commit 6a turns the bytes into "ours\n" (no markers). The row's subject is the writer:
that it writes the conflict content the merge handed it. Rewrite line 302 to:

```ts
const conflict = result.conflicts.find((c) => c.path === 'x');
expect(conflict?.conflictContent).toBeDefined();
expect(await readWork(ctx, 'x')).toBe(new TextDecoder().decode(conflict?.conflictContent));
```

The marker bytes stay pinned by octopus-merge.test.ts (commits 6 and 6a rewrite those rows there).

### TDD steps

1. GUARD: rewrite the assertion at line 302 as above. It passes today: writeOctopusConflict writes
   `conflictContent` of each marked conflict (octopus-worktree.ts lines 87-97). Run
   octopus-worktree.test.ts: all green. If it fails, stop and report a blocker.
2. Write `merge-file-labels.ts`. No source code, no RED: nothing imports it until commit 6.
   Self-check it with a throwaway `node --experimental-strip-types` call in a `mktemp -d`
   directory outside the worktree (a labelled file, a `HEAD` label that must throw, a 7-character
   label that must throw), then delete the throwaway. Do not commit a test for it.
3. REFACTOR: none.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/octopus-worktree.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check test/integration/merge-file-labels.ts test/unit/application/commands/internal/octopus-worktree.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/merge-file-labels.ts test/unit/application/commands/internal/octopus-worktree.test.ts
```

### Commit

`test(merge): add the octopus label check and pin the octopus writer on the bytes it is given`

## Part C6.2 — label a conflict git-merge-one-file leaves with git's temporary-file names

### Context

Lands the design's commit 6 (R-1435 second gap, R-1440, R-1446; D-12). Needs commit C6.1 (the label
check). Needs no stat commit: its rows compare files, index lines and state files, not stat data.

Files (6):

- `src/application/primitives/internal/stage-temp-file.ts` — export `randomSuffix`, nothing else.
- `src/application/commands/internal/octopus-merge.ts` — the fix.
- `test/unit/application/commands/internal/octopus-merge.test.ts` — unit rows.
- `test/unit/application/commands/merge.test.ts` — one octopus row rewritten, one resolve row.
- `test/integration/merge-octopus-interop.test.ts` — 12 rows (6 red).
- `test/integration/rebase-merges-interop.test.ts` — 1 row (red).

Public surface: none. `randomSuffix` stays internal (primitives/internal, not in a barrel or in
reports/api.json); `unpackedFileLabels`, `drawDistinct` and `MERGE_FILE_STEM` are module-private.
`mergeLabels` (src/domain/merge/merge-labels.ts line 49) is public (it is in reports/api.json and the
domain barrel) and keeps its other reader-less export as is: do not remove it. No error code, no
type change, no doc page.

**The source today.**

- stage-temp-file.ts line 13: `const randomSuffix = (): string => { … }` (private; draws 6
  characters of `SUFFIX_ALPHABET` = `A–Z a–z 0–9` with `Math.floor(Math.random() * 62)`). Change
  `const` to `export const`. Its suite (test/unit/application/primitives/internal/stage-temp-file.test.ts)
  stays as is.
- octopus-merge.ts:
  - imports `mergeLabels` from '../../../domain/merge/index.js' (line 14);
  - `mergeOneFile(ctx, path, sides: { base, head, remote }, remoteName: string): Promise<PathOutcome>`
    (lines 97-125): reads the three blobs and the style, then line 114
    `const labels = mergeLabels(remoteName, base?.id);` and hands them to `mergeContent` (line 115);
  - `interface StepInput { bases; current; remote; remoteName: string }` (lines 167-172);
    `mergePath` passes `input.remoteName` to `mergeOneFile` (line 183); `advance` builds
    `{ bases, current: running.entries, remote: remoteEntries, remoteName: remote.name }` (line 234).

**The target.**

```ts
import { type MergeLabels, MAX_CONFLICT_OUTPUT_BYTES, type MergeConflict, mergeContent } from '../../../domain/merge/index.js';
import { randomSuffix } from '../../primitives/internal/stage-temp-file.js';

const MERGE_FILE_STEM = '.merge_file_';

/** One more mkstemp name for the file, drawn again while it equals a name already drawn. */
const drawDistinct = (taken: ReadonlyArray<string>): string => {
  const label = `${MERGE_FILE_STEM}${randomSuffix()}`;
  return taken.includes(label) ? drawDistinct(taken) : label;
};

/** git-merge-one-file's labels: the names of the three mkstemp files git unpack-file makes, which never coincide. */
const unpackedFileLabels = (): MergeLabels => {
  const ours = drawDistinct([]);
  const theirs = drawDistinct([ours]);
  return { ours, theirs, base: drawDistinct([ours, theirs]) };
};
```

- In `mergeOneFile`, `const labels = unpackedFileLabels();` replaces line 114. The draw order is
  git's: ours (`src1`), theirs (`src2`), then the base (`orig`), three draws whatever the style.
- `mergeOneFile`'s `remoteName` parameter then has no reader: drop it, drop `remoteName` from
  `StepInput`, from the `mergePath` call and from the input `advance` builds (`advance` keeps
  `remote.name` for its two log lines). No dead code.
- The three callers all get the labels, as git's `git-merge-one-file` runs for each: the octopus
  strategy and `merge -s resolve` (`octopusAttempt`, src/application/commands/merge.ts line 1451),
  and the octopus step of `rebase -r` (`attemptOctopus`, src/application/commands/internal/rebase-merges-steps.ts
  line ~317). The `ort` two-head paths keep `mergeLabelsWithBase`; nothing there changes.
- A clean step drops the labels with the markers; no file is written for a label.

**Unit rows, octopus-merge.test.ts.** The file imports only `describe, expect, it`; add `afterEach`
and `vi`, and `afterEach(() => { vi.restoreAllMocks(); })` scoped to the new describe. Seed helpers
exist: `blob(ctx, content)` (line 25), `commitOf` (line 34), `setup(ours, theirs, base = { a: ['a\n'] })`
(lines 48-67: `head` = base + ours; remotes `r1` (adds `r1`) then `r2` = base + theirs; the
content merge runs on `r2`, the last head). Scripted draws, as sign-payload.test.ts line 284 does:

```ts
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Math.random values that draw each character of `names`, in order. */
const drawsOf = (...names: ReadonlyArray<string>): number[] =>
  names.flatMap((name) => [...name].map((ch) => (ALPHABET.indexOf(ch) + 0.5) / ALPHABET.length));
const scriptDraws = (...names: ReadonlyArray<string>): void => {
  const draws = drawsOf(...names);
  vi.spyOn(Math, 'random').mockImplementation(() => draws.shift() ?? 0);
};
```

Style `diff3`: append `[merge]\n\tconflictStyle = diff3\n` to `${ctx.layout.gitDir}/config`
through `ctx.fs` and call `invalidateConfigCache(ctx)` (src/application/primitives/config-read.js,
as octopus-worktree.test.ts imports it). Seed for the content rows: base `{ f: ['1\n2\n3\n'] }`,
ours `{ f: ['1\nours\n3\n'] }`, theirs `{ f: ['1\ntheirs\n3\n'] }`. Expected bytes (merge style):
`'1\n<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n3\n'`;
diff3: `'1\n<<<<<<< .merge_file_AAAAAA\nours\n||||||| .merge_file_CCCCCC\n2\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n3\n'`.
Read the bytes with `new TextDecoder().decode(conflict?.conflictContent)`.

**merge.test.ts.** The octopus block's `seedConflicting` (line ~5928: `seedOctopus`, then `c1`
rewrites `m` to "c1\n" and `main` to "m2\n") and the row at line ~6070-6081 ("Then the working
tree holds the merged files and m with conflict markers") asserting
`'<<<<<<< HEAD\nm2\n=======\nc1\n>>>>>>> c1\n'` after `mergeRun(ctx, { rev: ['b1', 'b2', 'c1'], author: t, committer: t })`.
Copy `drawsOf` and `scriptDraws` into that describe (with a scoped `afterEach(() => { vi.restoreAllMocks(); })`;
`vi` and `afterEach` are already imported at line 1). `MergeRunInput` (src/application/commands/merge.ts
line 167): `rev: string | ReadonlyArray<string>`, `strategy?: string | ReadonlyArray<string>` (line 225).

**Interop, merge-octopus-interop.test.ts.** The file's own `beforeEach` builds another history in
every test, so the new rows go in a NEW top-level
`describe.skipIf(!GIT_AVAILABLE)('merge interop — git-merge-one-file labels', { timeout: 60_000 }, …)`
with its own lifecycle: `makePeerPair('merge-file-labels')` per row (test/integration/interop-helpers.ts
line 333), the seed built with real git in `pair.peer` through the file's `git` helper (line 47,
`COMMIT_ENV`, scrubbed and dated), then `cp(pair.peer, pair.ours, { recursive: true })` as the file
does (line 75), pairs disposed in `afterEach`. Rows are one array built with `flatMap` and `filter`
and run by `describe.each`. Seed (the designer's probe, kept here whole), every file written with
`writeFileSync`, then `git add -A` and `git commit -q -m <name>`:

```
base   : c = "c1\nc2\nc3\n", m = "1\n2\n3\n", keep = "keep\n", bin = "b\0x\n"   (branch base)
u2     : off base, adds o2 = "o2\n"
u      : off base; by shape
           content, resolve : c = "c1\ntheirs\nc3\n"
           two-files        : c = "c1\ntheirs\nc3\n", m = "T\n2\n3\n"
           binary           : bin = "b\0theirs\n"
           rename           : git mv c c2; c2 = "c1\nc2\nc3\ntheirs-added\n"
           moddel           : git rm -q c
u3     : off base, c = "c1\nc2\nc3-u3\n"
main   : by shape
           two-files        : c = "c1\nours\nc3\n", m = "O\n2\n3\n"
           binary           : bin = "b\0ours\n"
           every other      : c = "c1\nours\nc3\n"
style  : git config merge.conflictStyle diff3 | zdiff3 in the peer before the copy (none for merge)
```

| # | row | git (in the peer) | tsgit `repo.merge.run` | git rc | tsgit verdict | red now |
|---|---|---|---|---|---|---|
| 1 | content, merge | `merge --no-edit u2 u` | `{ rev: ['u2', 'u'] }` | 1 | conflict, `[{ path: 'c', type: 'content' }]` | yes |
| 2 | content, diff3 | same | same | 1 | same | yes |
| 3 | content, zdiff3 | same | same | 1 | same | yes |
| 4 | two-files, merge | same | same | 1 | conflict on `c` and `m`, both `content` | yes |
| 5 | resolve, merge | `merge --no-edit -s resolve u` | `{ rev: 'u', strategy: 'resolve' }` | 1 | conflict on `c` | yes |
| 6 | resolve, diff3 | same | same | 1 | same | yes |
| 7 | binary | `merge --no-edit u2 u` | `{ rev: ['u2', 'u'] }` | 1 | conflict on `bin` | GUARD |
| 8 | rename against a change | same | same | 1 | conflict on `c` | GUARD |
| 9 | modify/delete | same | same | 1 | conflict on `c` | GUARD |
| 10 | conflict before the last head | `merge --no-edit u2 u3 u` | `{ rev: ['u2', 'u3', 'u'] }` | 2 | `{ code: 'OCTOPUS_MERGE_FAILED', head: 'u3', reason: 'conflict-before-last-head' }` | GUARD |
| 11 | `-s octopus`, one head | `merge --no-edit -s octopus u` | `{ rev: 'u', strategy: 'octopus' }` | 2 | `{ code: 'MERGE_STRATEGY_FAILED', strategy: 'octopus' }` | GUARD |
| 12 | two-head merge | `merge --no-edit u` | `{ rev: 'u' }` | 1 | conflict on `c` | GUARD |

Every `repo.merge.run` passes `author: IDENTITY, committer: IDENTITY` (the file's identity, line
30). Run git through `tryRunGitWithExit(['-C', pair.peer, …], { env: COMMIT_ENV })` and assert its
exit code. tsgit's result is caught as the file's `mergeBoth` does (lines 95-107): a result is
asserted with `toMatchObject({ kind: 'conflict', conflicts: [...] })`, a refusal on `.data` with
`toEqual`. For rows 7 to 9 the conflict `type` tsgit returns today is written literally on the
first run (they are GUARDs: their bytes already match git).

Each row then compares, in both directories:

```ts
const observed = (dir: string) => {
  const { files, ...rest } = stopState(dir); // test/integration/rename-twin-fixtures.ts line 314
  const named = withMergeFileLabelsNamed(files); // throws on a marker line of the wrong shape
  return { ...rest, files: named.files, labels: named.labels, flagged: git(dir, 'ls-files', '-s', '-v') };
};
```

`stopState` holds HEAD, `ls-files --stage`, every work-tree file (kind and bytes), MERGE_MSG,
AUTO_MERGE, the stash list and the state files (MERGE_HEAD, MERGE_MODE, …). Assert
`observed(ours)` equals `observed(peer)` minus the `labels` values, then on `labels` in each tool:
rows 1 and 4 to 5: 2 labels per conflicted file; rows 2, 3 and 6: 3; rows 7 to 11: none
(`labels` is `{}`); each list pairwise distinct. Row 12 uses `mergeFileLabelsOf(stopState(dir).files)`
and asserts it is empty in both tools (`HEAD` and `u` are not normalised), then compares
`stopState` raw. Every row runs on every platform (no symlink, no filter); none is filtered.

Header: the file's `@proves` header stays as it is (one file, one header).

**Interop, rebase-merges-interop.test.ts.** Add one row next to the existing octopus rows (the
describe at line ~987, "Given an octopus merge whose last head conflicts when recreated"): a new
`describe('Given an octopus merge whose last head conflicts on f when recreated')` >
`describe('When both tools rebase it with merges')` > `it("Then f carries git's temporary-file labels and every file matches")`.
Seed: `setUp('octopus-labels', octopusLastHeadConflict)` (line 315; the shape at line 451: `s2`
and `p` both set `f` over `f = "base\n"`). Call:
`rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true })` (line 374; `RebaseRunInput`,
src/application/commands/rebase.ts line 208, `rebaseMerges?` line 221). Assert the result kind is
`conflict`, `state(dirs.ours)` equals `state(dirs.theirs)` (line 348), `ls-files -s -v` equal, and
`withMergeFileLabelsNamed(twinState(dir).files)` (import `twinState` from ./merge-twin-fixtures.js)
equal on `files`, with 2 pairwise-distinct labels for `f` in each tool. Red now: tsgit labels `f`
`HEAD` and the head's id, which the label check refuses.

### TDD steps

One RED per function (`mergeOneFile` through octopusMerge, `unpackedFileLabels`, `drawDistinct`);
run each RED before the GREEN.

1. RED (unit, octopus-merge.test.ts, new `describe('octopusMerge marker labels')`), each failing
   because tsgit labels the markers `HEAD` and `r2` (and the diff3 base with the abbreviated base id):
   - "Given a content conflict on the last head" > "When merged" > "Then the markers carry the
     first two draws, ours then theirs" — `scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC')`, merge-style bytes above.
   - "Given the same conflict under diff3" > "Then the base line carries the third draw" — diff3 bytes above.
   - "Given two conflicted files" (f and g, both content conflicts over a base) > "Then each file
     carries its own draws" — `scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD', 'EEEEEE', 'FFFFFF')`;
     f (first in path order) gets AAAAAA/BBBBBB, g gets DDDDDD/EEEEEE.
   - "Given a second draw that repeats the first" > "Then theirs carries the third draw and the
     labels differ" — `scriptDraws('AAAAAA', 'AAAAAA', 'BBBBBB', 'CCCCCC')`, merge style: ours
     AAAAAA, theirs BBBBBB.
   - "Given a base draw that repeats ours" (diff3) — `scriptDraws('AAAAAA', 'BBBBBB', 'AAAAAA', 'CCCCCC')`:
     the base line carries CCCCCC.
   - "Given a base draw that repeats theirs" (diff3) — `scriptDraws('AAAAAA', 'BBBBBB', 'BBBBBB', 'CCCCCC')`:
     the base line carries CCCCCC. (One row per condition of the base's taken list.)
   - Rewrite the existing row at lines 70-89 ("Given the last head adds a file the head added
     differently"): `scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC')` and expect
     `'<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n'`
     (red: `HEAD` / `r2`). Commit 6a rewrites it again.
2. GUARD (unit): the row at lines 113-134 ("Given both heads edit distinct lines of one file") —
   a clean step, no label reaches the merged blob; it passes today and after. Rows at lines 91-111,
   136-152, 154-173 and 326-405 assert no label: GUARDs.
3. RED (unit, merge.test.ts): rewrite the octopus row at line ~6070-6081 with
   `scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC')` and expect
   `'<<<<<<< .merge_file_AAAAAA\nm2\n=======\nc1\n>>>>>>> .merge_file_BBBBBB\n'` (red: `HEAD` / `c1`).
   Add beside it "Given c1 conflicting with main" > "When merge runs with the resolve strategy" >
   "Then m carries the scripted temporary-file labels": `mergeRun(ctx, { rev: 'c1', strategy: 'resolve', author: t, committer: t })`,
   same expected bytes (red: `HEAD` / `c1`). The `ort` two-head rows of merge.test.ts stay unchanged (GUARDs on `HEAD` / `<rev>`).
4. RED (interop): write the 12 octopus rows and the rebase-merges row. Run: rows 1 to 6 and the
   rebase row fail inside `withMergeFileLabelsNamed` (a `HEAD` marker line); rows 7 to 12 pass.
5. GREEN: export `randomSuffix`; add `drawDistinct`, `unpackedFileLabels`; replace line 114; drop
   `remoteName` from `mergeOneFile`, `StepInput`, `mergePath`, `advance`. Rerun steps 1 to 4: all green.
6. GUARD (re-run, unchanged): test/unit/application/commands/internal/octopus-worktree.test.ts,
   test/unit/application/commands/internal/rebase-merges-steps.test.ts, every
   test/unit/application/commands/merge*.test.ts and rebase*.test.ts, and
   test/integration/conflict-style-interop.test.ts (its octopus row strips every label; it stays
   green), merge-octopus-interop.test.ts's existing rows, rebase-merges-interop.test.ts whole,
   merge-strategy*-interop and merge-virtual-base-interop.test.ts. A red there is a blocker: stop
   and report `{ unit, reason, options }`. If any RED of steps 1, 3, 4 passes before step 5, or
   fails for another reason, stop and report a blocker.
7. REFACTOR: none expected (functions are already under 20 lines).

### Gate

```bash
npx vitest run test/unit/application/commands/internal/octopus-merge.test.ts test/unit/application/commands/merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/stage-temp-file.ts src/application/commands/internal/octopus-merge.ts test/unit/application/commands/internal/octopus-merge.test.ts test/unit/application/commands/merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/stage-temp-file.ts src/application/commands/internal/octopus-merge.ts test/unit/application/commands/internal/octopus-merge.test.ts test/unit/application/commands/merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/conflict-style-interop.test.ts test/integration/merge-virtual-base-interop.test.ts
```

### Commit

`fix(merge): label a conflict git-merge-one-file leaves with git's temporary-file names`

## Part C6a — leave our side of an add/add conflict git-merge-one-file cannot merge

### Context

Lands the design's commit 6a (R-1441 fold E, R-1445, R-1446; D-4: git's defect copied). Needs
commit 6 (its guards with the empty blob compare drawn labels). Needs neither commit 7 nor 8.

Files (4):

- `src/application/commands/internal/octopus-merge.ts` — the add/add arm.
- `test/unit/application/commands/internal/octopus-merge.test.ts` — unit rows.
- `test/integration/merge-octopus-interop.test.ts` — 12 rows (5 red).
- `test/integration/rebase-merges-interop.test.ts` — 1 row (red).

Public surface: none. `storeHoldsEmptyBlob` is module-private; no refusal, error code or type
change; `merge.run` returns today's `conflict` arm (`conflicts: [{ path: 'aa', type: 'add-add' }]`).

**git's rule.** `git-merge-one-file` of v2.56.1, "Added in both, but differently":
`orig=$(git unpack-file $(git hash-object /dev/null))`. `hash-object` without `-w` stores nothing,
so with no empty blob in the store `unpack-file` dies, `merge-file` fails, and the path keeps our
bytes in our mode, no markers, stages 2 and 3, rc 1. With the empty blob in the store,
`merge-file` merges over an empty base and writes markers labelled with the three temporary names.

**The source after commit 6.** `mergeOneFile(ctx, path, sides)` reads
`[baseBytes, ours, theirs, style]`, then draws `unpackedFileLabels()`. Target, right after the
`Promise.all` and before the labels:

```ts
if (base === undefined && !(await storeHoldsEmptyBlob(ctx))) {
  return { kind: 'conflict', conflict: contentConflict(path, sides, ours) };
}

/** git-merge-one-file reads the empty blob it hashed without writing it: an add/add merges only when the store holds it. */
const storeHoldsEmptyBlob = (ctx: Context): Promise<boolean> =>
  hasObject(ctx, emptyBlobOid(ctx.hashConfig));
```

- `hasObject(ctx, id, options = QUICK)` — src/application/primitives/has-object.ts line 47; the
  default quick mode is a local probe, never a promisor fetch (R-1445 rules the probe).
- `emptyBlobOid(config: HashConfig): ObjectId` — src/domain/objects/object-id.ts line 116; it
  follows the repository's hash (SHA-1 `e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`, SHA-256
  `473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813`).
- `contentConflict` (lines 127-140) types a baseless conflict `add-add` and sets
  `mergedMode: sides.head.mode` (git checks out stage 2). No label is drawn on this arm.
- `mergeOneFile` must stay under 20 lines: if the arm pushes it over, extract the blob read
  (`readSides`) or the arm (`unmergeableAddAdd`) as a small function.
- One object probe per add/add path the content merge reaches: no bench row (design Gates).

**Unit rows, octopus-merge.test.ts.** Today the store has no empty blob unless a row writes one
(`blob(ctx, '')`). The precondition is asserted in Arrange:
`expect(await hasObject(ctx, emptyBlobOid(ctx.hashConfig))).toBe(false)` (`hasObject` is already
imported at line 6; import `emptyBlobOid` from src/domain/objects/object-id.js). SHA-256: split
`setup` so a row can pass its own context — `setupIn(ctx, ours, theirs, base)` doing today's body
after `init`, and `setup(...)` = `createMemoryContext()` + `init(ctx)` + `setupIn` — then a SHA-256
row uses `createMemoryContext({ algorithm: 'sha256' })` and `init(ctx, { objectFormat: 'sha256' })`
(as test/unit/application/primitives/read-head-tree.test.ts line 517 and init.test.ts line 62 do).

**Interop rows**, in the commit 6 describe block of merge-octopus-interop.test.ts (same lifecycle,
same `observed` comparison and label check). Seed (the designer's probe):

```
base   : c = "c1\nc2\nc3\n", keep = "keep\n"; emptyobj shapes also add e = "" (empty file)
u2     : off base, adds o2 = "o2\n"; two and headu2 shapes also add aa = "u2\n"
u      : off base; bin: aa = "b\0theirs\n"; headu2 and rsc: c = "c1\ntheirs\nc3\n"; else aa = "x\ntheirs\n"
main   : two: m = "m\n" (main lacks aa); emptyside: aa = "" ; bin: aa = "b\0ours\n";
         headu2: aa = "ours\n"; else aa = "x\nours\n"
style  : diff3 shapes set merge.conflictStyle diff3 before the copy
```

Each row with no empty blob first asserts, in both copies, that
`tryRunGitWithExit(['-C', dir, 'cat-file', '-e', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'])`
exits non-zero (so a seed that gains an empty file fails the row, not the comparison).

| # | row | git | tsgit | rc | tsgit verdict | red now |
|---|---|---|---|---|---|---|
| 1 | add/add, no empty blob, merge | `merge --no-edit u2 u` | `{ rev: ['u2', 'u'] }` | 1 | conflict `[{ path: 'aa', type: 'add-add' }]`; `aa` = "x\nours\n", no label | yes |
| 2 | the same, diff3 | same | same | 1 | same | yes |
| 3 | added by two of three heads (two) | same | same | 1 | conflict on `aa`; `aa` = "u2\n" | yes |
| 4 | `commit` after the stop | the stop, then `commit -q -m x` (rc 128) | the stop, then `repo.commit({ message: 'x', author: IDENTITY, committer: IDENTITY })` | 128 | `{ code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['aa'] }`; `aa` ours | yes |
| 5 | `-s resolve` add/add | `merge --no-edit -s resolve u` | `{ rev: 'u', strategy: 'resolve' }` | 1 | conflict on `aa`; ours | yes |
| 6 | empty blob in the store (emptyobj), merge | `merge --no-edit u2 u` | `{ rev: ['u2', 'u'] }` | 1 | conflict; markers, 2 labels | GUARD (green since commit 6) |
| 7 | the same, diff3 | same | same | 1 | markers, 3 labels | GUARD |
| 8 | `-s resolve` add/add with the empty blob | `merge --no-edit -s resolve u` | `{ rev: 'u', strategy: 'resolve' }` | 1 | markers, 2 labels | GUARD |
| 9 | our side an empty file (emptyside) | `merge --no-edit u2 u` | `{ rev: ['u2', 'u'] }` | 1 | conflict; what git writes over an empty base | GUARD |
| 10 | binary on both sides | same | same | 1 | conflict; ours kept | GUARD |
| 11 | the first head conflicting (headu2) | `merge --no-edit u2 u` | same | 2 | `{ code: 'OCTOPUS_MERGE_FAILED', head: 'u2', reason: 'conflict-before-last-head' }` | GUARD |
| 12 | `merge --abort` after the stop | the stop, then `merge --abort` | the stop, then `repo.merge.abort()` | 0 | HEAD restored | GUARD |

Rows 4 and 12 compare after the second command too. The `index` comparison (`ls-files -s -v`)
holds stages 2 and 3 of `aa` and no stage 1, in both tools (git's state; D-4). Row 9's expected
bytes are whatever git writes (compared, not written literally).

**rebase-merges-interop.test.ts row.** New shape beside `octopusLastHeadConflict` (line 451):

```ts
/** s2 and p both add aa differently; the octopus stops on aa and is resolved by hand. */
const octopusLastHeadAddAdd: Shape = (dir) => {
  octopusSides(dir, { s1: ['s1', 's1\n'], s2: ['aa', 'x\ntheirs\n'] });
  commitFile(dir, 'aa', 'x\nours\n');
  tryRunGitWithExit(['-C', dir, 'merge', '-q', 's1', 's2', '-m', OCTOPUS_MESSAGE], { env: DATED_ENV });
  writeFileSync(path.join(dir, 'aa'), 'R\n');
  dated(dir, 'add', 'aa');
  dated(dir, 'commit', '-q', '--no-edit');
  commitFile(dir, 'q');
  advanceMain(dir);
};
```

Row: `describe('Given an octopus merge whose last head adds aa as the recreated p does')` >
`describe('When both tools rebase it with merges')` > `it('Then aa keeps our side with no markers, as git leaves it')`.
Before the rebase assert `cat-file -e e69de29…` fails in both directories (no file of this seed is
empty). Then `rebaseBoth(dirs, ['-r'], { upstream: 'main', rebaseMerges: true })`, result kind
`conflict`, `state()` equal, `ls-files -s -v` equal, files equal through `withMergeFileLabelsNamed`,
`aa` = "x\nours\n" in both and no label. Red now: tsgit writes markers.

### TDD steps

1. RED (unit, octopus-merge.test.ts):
   - Rewrite the row at lines 70-89 (labelled by commit 6) into "Given the last head adds a file
     the head added differently and no empty blob in the store" > "When merged" > "Then the path
     conflicts as add-add with our bytes in our mode and no markers": `type` `add-add`,
     `baseId` undefined, `mergedMode` `FILE_MODE.REGULAR`, bytes `'ours\n'` (red: marked bytes).
   - "Given the same under a SHA-256 repository with no empty blob" > "Then our bytes" (red: marked bytes).
2. GUARD (unit, write with step 1):
   - "Given the same with the empty blob written to the store" > "Then the marked bytes carry the
     scripted labels" (`await blob(ctx, '')` in Arrange; `scriptDraws('AAAAAA', 'BBBBBB', 'CCCCCC')`;
     `'<<<<<<< .merge_file_AAAAAA\nours\n=======\ntheirs\n>>>>>>> .merge_file_BBBBBB\n'`): passes since
     commit 6, and must still pass after the arm (it kills a guard that ignores the store).
   - The SHA-256 twin with its empty blob written: same reason.
   - Existing rows at lines 136-152 (our side empty: the store holds the empty blob, bytes
     `'theirs\n'`), 154-173 and 364-405 (paths only): pass before and after.
3. RED (interop): rows 1 to 5 of the octopus table and the rebase-merges row fail on `aa`'s bytes
   (tsgit writes markers labelled `.merge_file_…`, git leaves ours). Rows 6 to 12 pass.
4. GREEN: the arm and `storeHoldsEmptyBlob`. Rerun steps 1 to 3: all green.
5. GUARD (re-run unchanged): octopus-worktree.test.ts (its row compares the given bytes since
   C6.1), rebase-merges-steps.test.ts, every merge*.test.ts and rebase*.test.ts unit suite,
   merge-octopus-interop.test.ts and rebase-merges-interop.test.ts whole. A red there, a RED
   that passes early, or a GUARD that fails is a blocker: stop and report it.
6. REFACTOR: keep `mergeOneFile` under 20 lines (see Context).

### Gate

```bash
npx vitest run test/unit/application/commands/internal/octopus-merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/octopus-merge.ts test/unit/application/commands/internal/octopus-merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/octopus-merge.ts test/unit/application/commands/internal/octopus-merge.test.ts test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/
```

### Commit

`fix(merge): leave our side of an add/add conflict git-merge-one-file cannot merge, as git does`

## Part C7 — share the per-entry conflict-stop stat rule

### Context

Lands the design's commit 7 (R-1432): a behaviour-preserving extraction.

Files (2):

- `src/application/primitives/internal/stat-conflict-index.ts` — the extraction.
- `test/unit/application/primitives/internal/stat-conflict-index.test.ts` — direct rows for the
  extracted function; the existing rows stay untouched (GUARDs).

Public surface: none. `conflictStopStatOf` is internal (primitives/internal, no barrel, not in
reports/api.json). `withConflictStopStats` keeps its signature.

**The source today** (lines 21-39):

```ts
export const withConflictStopStats = async (ctx, entries, currentIndex, written): Promise<ReadonlyArray<IndexEntry>> => {
  const prior = priorStageZeroByPath(currentIndex);
  const workDir = requireWorkTree(ctx, 'merge');
  const statOf = async (entry: IndexEntry): Promise<IndexEntry> => {
    if (!isStageZero(entry) || isLossy(entry)) return entry;
    const path = escapedPathOf(entry);
    if (written.has(path)) return withStatData(entry, await ctx.fs.lstat(joinPath(workDir, path)));
    const before = prior.get(path);
    return before !== undefined && sameContent(before, entry) ? before : entry;
  };
  return Promise.all(entries.map(statOf));
};
```

**The target.**

```ts
/** git's conflict-stop stat for one entry: the written file's stat, else the prior entry when it holds the same content. */
export const conflictStopStatOf = (
  ctx: Context,
  currentIndex: GitIndex,
  written: ReadonlySet<FilePath>,
): ((entry: IndexEntry) => Promise<IndexEntry>) => {
  const prior = priorStageZeroByPath(currentIndex);
  const workDir = requireWorkTree(ctx, 'merge');
  return async (entry) => { …the same body… };
};

export const withConflictStopStats = async (ctx, entries, currentIndex, written) =>
  Promise.all(entries.map(conflictStopStatOf(ctx, currentIndex, written)));
```

- The prior map and `requireWorkTree` are computed once when the factory is called, as today
  (the "no work tree" row, line 158, still refuses `WORK_TREE_REQUIRED` from `withConflictStopStats`).
- Keep the existing doc comment on `withConflictStopStats`; each function under 20 lines.
- Callers of `withConflictStopStats` (unchanged): `materialiseConflict` in
  src/application/primitives/apply-merge-to-worktree.ts (the replay writer).

**Unit rows.** The suite's helpers: `ID`, `OTHER_ID`, `PRIOR_STAT` (lines 11-19), `indexOf`
(line 21), `seed(files)` (line 28, memory context with work-tree files "x"), `stage0Entry` import.

### TDD steps

1. RED (unit, new `describe('conflictStopStatOf')`), failing because the module exports no
   `conflictStopStatOf` (the call throws `TypeError: conflictStopStatOf is not a function`):
   - "Given a stage-0 entry for a path the stop wrote" > "When its stop stat is taken" > "Then
     it carries the file's lstat" (mtimeSeconds, ino, fileSize, id kept).
   - "Given an untouched path whose prior entry has the same id and mode" > "Then the prior entry
     comes back, stat and flags included".
   - "Given an untouched path whose prior entry has another id" > "Then the built entry comes back
     unchanged".
   - "Given an unmerged stage entry for a written path" > "Then it comes back as built (zero stat)".
2. GREEN: the extraction above.
3. GUARD: the existing rows of stat-conflict-index.test.ts (lines 35-177), unchanged; the replay
   suites test/unit/application/primitives/apply-merge-to-worktree*.test.ts,
   test/unit/application/commands/cherry-pick*.test.ts, revert*.test.ts, stash*.test.ts and
   rebase.test.ts: all green, unchanged. A failure is a blocker (the extraction changed behaviour).
4. REFACTOR: none.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/stat-conflict-index.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/stat-conflict-index.ts test/unit/application/primitives/internal/stat-conflict-index.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/stat-conflict-index.ts test/unit/application/primitives/internal/stat-conflict-index.test.ts
npx vitest run test/unit/application/primitives/ test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/rebase.test.ts
```

### Commit

`refactor(merge): share the per-entry conflict-stop stat rule`

## Part C8.1 — keep the index stat data a merge conflict stop keeps

### Context

Lands the design's commit 8 (R-1429, R-1432, R-1433; D-6: no `!`). Needs commit 5 (both tools
refresh the index at the merge start, so the rows run on drifted copies with no refresh), commit 6
(the octopus stat row compares every file, labels included) and commit 7 (`conflictStopStatOf`).
The bench pair of R-1434 is commit C8.2 (this part is at the 6-file ceiling; the pair measures
the helper this part adds).

Files (6):

- `src/application/commands/internal/merge-worktree-write.ts` — the written set and the helper.
- `src/application/commands/merge.ts` — merge's stop hands the set and the prior index over.
- `src/application/commands/internal/octopus-worktree.ts` — the octopus stop does the same.
- `test/unit/application/commands/merge.test.ts` — unit rows (merge, octopus, direct).
- `test/integration/merge-conflict-stop-stat-interop.test.ts` — new, 13 rows (8 red).
- `test/integration/start-refresh-interop.test.ts` — 4 rows added (red), file created by commit 5.

Public surface: none. `withConflictStopStatData` and the changed return of
`writeConflictingWorkingTree` are internal (commands/internal, not in reports/api.json). No error
code, no refusal, no exported type change.

**The source today** (line numbers of the base; commits 1a and 5 edit merge.ts above them, so find
each by its name):

- merge-worktree-write.ts `writeConflictingWorkingTree(ctx, outcomes, conflicts, changed, matcher, leftAlone = NOTHING_LEFT_ALONE): Promise<void>`
  (lines 265-320). `touched` = outcomes not `conflict` whose path is in `changed`; writes run in
  `runLinkFirstWave` over `touched.filter(isWrite)` (each `outcomeWave`, `needsDirectories:
  isWritablePath(path) && isMaterialised(outcome, matcher)`) and the conflict groups.
  `isWritablePath` line 323 (no escaped bytes), `isWrite` line 372, `isMaterialised` from
  src/application/primitives/apply-merge-to-worktree.ts.
- `buildConflictIndexEntries(outcomes, conflicts, matcher, merged)` (lines 459-507): pure,
  synchronous; `unchanged` and `resolved-known` outcomes get `zeroStat(mode)` with `STAGE0_FLAGS` (or
  `skipWorktreeEntry` when excluded); `merged` (line-merged blobs) pass as built (zero stat);
  conflict stages `zeroStat`. It stays as is: its zero stat is now the placeholder the stat pass
  replaces where git has data, and its direct rows (merge.test.ts line 3538) keep their shape.
- merge.ts `writeConflictState(ctx, stop)` (line ~1782): under `acquireIndexLock`,
  `attemptConflictWorkTree(ctx, stop, autoMerge)` (line ~1806) returns
  `{ kind: 'written', leftDirty } | WorktreeRefusal`; then
  `const entries = buildConflictIndexEntries(outcomes, conflicts, kept, merged);`
  `await lock.commit(await withHandSetFlags(ctx, entries, kept), 'replace');`.
  `writeConflictWorkTree(ctx, stop): Promise<SparseRetirement['leftDirty']>` (line ~1825) calls
  `writeConflictingWorkingTree(…, leftAlone)` then returns `retireOnConflictStop(…).leftDirty`.
- octopus-worktree.ts `writeOctopusConflict` (lines 82-105): inside `underIndexLock`,
  `await writeConflictingWorkingTree(ctx, outcomes, marked, changed, matcher);` then
  `buildConflictIndexEntries(merged, result.conflicts, kept, [])` then
  `withHandSetFlags(ctx, entries, kept, result.restaged)`.

**The target** (design "The folded conflict-stop stat data"):

```ts
// merge-worktree-write.ts
/** The paths of the stage-0 entries the wave wrote: a write the patterns keep and the writer can name. */
export const writeConflictingWorkingTree = async (…same parameters…): Promise<ReadonlySet<FilePath>> => {
  … unchanged body …
  return new Set(
    touched.filter(isWrite)
      .filter((outcome) => isWritablePath(outcome.path) && isMaterialised(outcome, matcher))
      .map((outcome) => outcome.path),
  );
};

/** git's merge conflict stop: the stat of each file it wrote, the prior entry's elsewhere; the stop's own flags stay. */
export const withConflictStopStatData = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  currentIndex: GitIndex,
  written: ReadonlySet<FilePath>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const statOf = conflictStopStatOf(ctx, currentIndex, written);
  return Promise.all(entries.map(async (built) => ({ ...(await statOf(built)), flags: built.flags })));
};

// merge.ts writeConflictWorkTree returns { leftDirty, written }; attemptConflictWorkTree's
// written arm carries it as { kind: 'written', leftDirty, paths }.
// writeConflictState, under the lock (the index on disk is still the pre-stop one):
const built = buildConflictIndexEntries(outcomes, conflicts, kept, merged);
const entries = await withConflictStopStatData(ctx, built, await readIndex(ctx), written.paths);
await lock.commit(await withHandSetFlags(ctx, entries, kept), 'replace');

// octopus-worktree.ts, inside underIndexLock:
const written = await writeConflictingWorkingTree(ctx, outcomes, marked, changed, matcher);
…
const built = buildConflictIndexEntries(merged, result.conflicts, kept, []);
const entries = await withConflictStopStatData(ctx, built, await readIndex(ctx), written);
return withHandSetFlags(ctx, entries, kept, result.restaged);
```

- `conflictStopStatOf` comes from '../../primitives/internal/stat-conflict-index.js' (commit 7).
- A deletion, a path the patterns exclude and a path holding escaped bytes are not in the set, so
  `lstat` only meets files the wave has just written. Conflict stages and lossy entries pass
  through as built (zero). An entry with no prior counterpart, or a different id or mode, stays as
  built.
- Flags come from the built entry (so the cone rows keep `S` on a path whose bit was cleared by
  hand); `withHandSetFlags` still migrates the hand-set bits afterwards. Taking the prior entry
  whole (the replay's rule) turns the second cone row red: that is the trap.
- `lstat` failing is a concurrent deletion: it propagates as an I/O error, no new refusal.
- `writeConflictingWorkingTree` has exactly these two callers (merge.ts and octopus-worktree.ts).
  `readIndex` is already imported in both files (merge.ts line 77; octopus-worktree.ts line 14).
- Keep every function under 20 lines; `writeConflictingWorkingTree` is already long: put the set in
  a small private `writtenPaths(touched, matcher)`.

**Unit rows (merge.test.ts).** Memory adapter. Stat drift as
test/unit/application/commands/internal/refresh-index.test.ts does:
`vi.useFakeTimers({ toFake: ['Date'] })`, `vi.setSystemTime(T0)` before the seed,
`vi.setSystemTime(T0 + 10_000)` before the merge, `afterEach(() => { vi.useRealTimers(); })`
scoped to a new `describe('merge conflict stop stat data')` at the end of the file. Read the index
with `readIndex(ctx)` (imported) after `invalidateIndexCache(ctx)` if the suite already uses it
(grep the file); the prior entry is read the same way right before the merge. Use the file's own
seed helpers (`commitFile`, `branchFromMain` near line 5684-5700, `seedOctopus` and `seedConflicting`
near line 5928) or local equivalents with `add` and `commit` and `checkout` and `branchCreate` (imported at
the top). `sparseCheckoutSet(ctx, { patterns: ['d'], cone: true })` (src/application/commands/sparse-checkout.ts
line 172, `SparseCheckoutSetInput` line 56). The octopus row goes here (through `mergeRun` with
`rev: ['b1', 'b2', 'c1']` on `seedConflicting`), not in octopus-worktree.test.ts, to keep the part
at 6 files: `a` untouched keeps its prior stat, `b1` and `b2` (added by the heads) carry their
files' stat.

**Interop file `merge-conflict-stop-stat-interop.test.ts`** (new; name spelled with cspell: merge
conflict stop stat interop, 0 issues). Header:

```
/**
 * Cross-tool interop — the index stat data a merge leaves when it stops on a conflict: an entry
 * the stop wrote carries its file's stat, an entry it left keeps its prior stat, conflict stages
 * stay zero, for every merge path that stops through the conflict writer.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge conflict stop keeps the index stat data git keeps for written and untouched entries
 *   interopSurface: merge
 */
```

Seed (built with real git, scrubbed `GIT_*`, `merge.conflictStyle=merge`, in a third temp
directory, then `cp -R` to the peer and to tsgit's directory; NO refresh after the copy: both tools
refresh at the start since commit 5):

```
base : keep="k\n" a="a\n" s="s\n" sa="sa\n" gone="g\n" m="1\n2\n3\n4\n5\n" c="c\n" t="t\n"
u    : c="theirs\n" m="1\n2\n3\n4\n5u\n" t="t2\n" n="n\n"
u2   : off base, o2="o2\n"          u3: off base, t="t3\n"
main : c="ours\n" m="1o\n2\n3\n4\n5\n"
then : update-index --assume-unchanged a; update-index --skip-worktree s sa; rm sa; rm gone
       (the rebase row keeps gone: its clean-tree check would refuse it)
vbase: before u, B adds zb, main adds za then merges B, B merges A (A = main before), u off B
stash apply row: on main, c="stash\n" m="1\n2\n3\n4\n5u\n" t="t2\n" n="n\n", add, stash; then c="later\n", commit
revert row: main also commits c="later\n"
cone : keep c s/x d/y on base; u: c theirs, n; main: c ours; sparse-checkout set --cone d;
       bit-cleared row: update-index --no-skip-worktree s/x
pull : bare clone of the seed under .git as the remote, branch.main.merge refs/heads/u; tsgit
       through backendTransport (test/integration/http-backend-transport.ts), the PULL shape of
       test/integration/rename-twin-fixtures.ts lines 230-262 copied locally
```

Every row compares every file, `ls-files -s -v`, the state files and the stash list (`stopState`
of rename-twin-fixtures.ts line 314, plus `git ls-files -s -v`), then the stat observables of the
shared helper commit 5 moved to a fixture module (ASSUMED name and shape, see Notes):
`statObservables(dir)` returning `{ zeroes, dirty, refreshed }` — `zeroes` from
`ls-files --debug -s` reduced per entry to zero or non-zero for ctime, mtime, dev, ino and size;
`dirty` = `diff-files --name-only`; `refreshed` = on a copy, `update-index -q --refresh` output and
`diff-files` after it. Locate it with a grep for `statObservables` under test/integration; if commit
5 named it otherwise, use its name and shape unchanged. The octopus row passes `files` through
`withMergeFileLabelsNamed` (test/integration/merge-file-labels.ts, commit C6.1).

| row | tsgit call against git | rc | red now |
|---|---|---|---|
| merge | `repo.merge.run({ rev: 'u' })` / `merge --no-edit u` | 1 | yes |
| merge over a virtual base | same on the vbase seed | 1 | yes |
| pull merging | `repo.pull({ rebase: false })` / `pull --no-rebase --no-edit` | 1 | yes (predicted) |
| `merge --squash` | `{ rev: 'u', squash: true }` / `merge --squash u` | 1 | yes (predicted) |
| cone, s/x flagged | merge `u` on the cone seed | 1 | yes |
| cone, s/x bit cleared by hand | same | 1 | yes; also guards `S s/x` |
| racy | merge, then in both tools `keep` = "K\n" and `t` = "T2\n" (same sizes) within the index's second | 1 | yes |
| octopus stopping on `c` | `{ rev: ['u2', 'u'] }` / `merge --no-edit u2 u` | 1 | yes |
| clean merge (control) | `{ rev: 'u3' }` / `merge --no-edit u3` | 0 | GUARD (green since commit 5) |
| cherry-pick | `repo.cherryPick.run({ commits: ['u'] })` (CherryPickRunInput, cherry-pick.ts line 76) | 1 | GUARD |
| revert | `repo.revert.run({ commits: ['HEAD~1'] })` (RevertRunInput, revert.ts line 80) | 1 | GUARD |
| rebase pick | `repo.rebase.run({ upstream: 'u' })` / `rebase u` | 1 | GUARD |
| stash apply | `repo.stash.apply({})` / `stash apply` | 1 | GUARD |

Pass `author` and `committer` where the options type declares them (MergeRunInput, merge.ts line 167).
Racy row: assert `Math.floor(statSync(index).mtimeMs / 1000)` equals the second of the rewritten
files' mtime in each tool, else rerun the row once; then `dirty` lists `keep t` in both; also
compare `porcelainOf(dir)` (tsgit status rebuilt, test/integration/skip-worktree-present-files-fixtures.ts
line 138) with `gitPorcelain(dir)` (line 147) — `keep` and `t` unstaged modified, `m`, `n`, `t`
staged — run after the stat observables (status writes the index). 13 rows; no POSIX-only row.

**start-refresh-interop.test.ts, 4 rows** (commit 5 created the file with its seed: `keep`, `c`,
`m`, `t`, `d` on base; `main` = base + ours + later; `u` changes `c`, `m`, adds `n`; `u2` adds
`o2`; each row copies, refreshes both with real git, `touch -t 202001010000 keep`). Add, in the
file's own row shape and comparison, red before the source change:

| row | tsgit call against git |
|---|---|
| merge stopping on `c` | `repo.merge.run({ rev: 'u' })` / `merge --no-edit u` (rc 1) |
| over a virtual base | same, on the seed with the criss-cross before `u` (B adds zb; main adds za, merges B; B merges A; u off B) |
| octopus stopping on `c` | `{ rev: ['u2', 'u'] }` / `merge --no-edit u2 u` (rc 1), files through `withMergeFileLabelsNamed` |
| `--squash` stopping on `c` | `{ rev: 'u', squash: true }` / `merge --squash u` (rc 1) |

Red today: the stop zeroes `keep`, `m`, `n` where git keeps or records their stat (`zeroes` and
`dirty` differ).

### TDD steps

One RED per function (`writeConflictingWorkingTree`'s set, `withConflictStopStatData`, the two
callers); run each red before its GREEN.

1. RED (unit, merge.test.ts `describe('merge conflict stop stat data')`), red because the stop
   zeroes every stage-0 entry:
   - "Given an untouched keep with a refreshed entry and a conflict on c" > "When merge.run stops" >
     "Then keep keeps its prior stat fields".
   - "Given theirs adds n and changes t" > "Then each entry carries the lstat of the file written"
     (size and mtime included).
   - "Given a clean content merge of m" > "Then m carries the stat of the merged file".
   - "Given s flagged and present, sparse off" > "Then s keeps its prior stat and skipWorktree".
   - "Given gone deleted from the work tree and untouched" > "Then its prior stat stays".
   - "Given cone sparse, s/x outside with its bit cleared by hand" > "Then s/x has skipWorktree and
     its prior stat" (kills a fix that takes the prior entry whole).
   - "Given an octopus stop over an untouched a and paths the heads add" > "Then a keeps its prior
     stat and b1, b2 carry their files'".
   - "Given a conflicted merge with autostash over a staged, flagged p the autostash's reset wrote
     back" > "When commit runs" > "Then the autostash is applied and no stash entry is left" (red:
     `STASH_APPLY_WOULD_OVERWRITE` logged, the stash stored). If this row is still red after step 4
     for a cause owed to commits 9 to 12 (the side copy, the bit folds), stop and report a blocker:
     do not narrow it.
2. GUARD (unit): "Given the conflicted c" > "Then its stages keep zero stat" — true before and after.
3. RED (unit, direct): "`withConflictStopStatData`: Given a built entry flagged differently from
   its prior entry" > "Then the result keeps the built flags and the prior stat" (red: not
   exported); "`writeConflictingWorkingTree`: Given a write, a deletion, a path the matcher
   excludes and a path holding escaped bytes" > "Then the returned set holds the write only" (red:
   returns undefined). Import both next to `buildConflictIndexEntries` (merge.test.ts lines 11-15).
4. RED (interop): write the stat file whole and the 4 start-refresh rows. Run: the 8 red rows of
   the stat table and the 4 start-refresh rows fail on `zeroes` and `dirty`; the 5 GUARDs pass. If a
   GUARD fails, or a red row fails on something other than the stat observables (files, labels,
   index lines), stop and report a blocker.
5. GREEN: the set (`writtenPaths`), `withConflictStopStatData`, merge.ts's two functions,
   octopus-worktree.ts. Rerun steps 1 to 4: all green.
6. GUARD (re-run unchanged): every test/unit/application/commands/merge*.test.ts,
   octopus-worktree.test.ts, rebase-merges-steps.test.ts, pull*.test.ts; the interop files
   merge-octopus-interop, rebase-merges-interop, merge-virtual-base-interop,
   merge-conflict-over-ignored-directory-interop, start-refresh-interop whole. A red is a blocker.
7. REFACTOR: functions under 20 lines; no duplicated helper between the stat file and the
   start-refresh file (both import the shared fixture).

### Gate

```bash
npx vitest run test/unit/application/commands/merge.test.ts test/integration/merge-conflict-stop-stat-interop.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/merge-worktree-write.ts src/application/commands/merge.ts src/application/commands/internal/octopus-worktree.ts test/unit/application/commands/merge.test.ts test/integration/merge-conflict-stop-stat-interop.test.ts test/integration/start-refresh-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/merge-worktree-write.ts src/application/commands/merge.ts src/application/commands/internal/octopus-worktree.ts test/unit/application/commands/merge.test.ts test/integration/merge-conflict-stop-stat-interop.test.ts test/integration/start-refresh-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/merge-octopus-interop.test.ts test/integration/rebase-merges-interop.test.ts test/integration/merge-virtual-base-interop.test.ts
```

### Commit

`fix(merge): keep the index stat data a merge conflict stop keeps, as git does`

## Part C8.2 — the bench pair of the conflict-stop stat pass

### Context

Completes the design's commit 8 (R-1434; D-7) as its own commit (test infra, no source delta):
it measures `withConflictStopStatData`, which commit C8.1 adds, so it cannot land first.

Files (2):

- `test/bench/merge.bench.ts` — the triple, at component level, like the file's gated pair.
- `docs/design/merge-conflict-over-ignored-directory.md` — the measured ratios and the gate, in the
  "**Performance.**" paragraph of the section "The folded conflict-stop stat data". The file's
  existing gated pair records its gate in the design doc, not in the bench (merge.bench.ts lines
  149-160).

**How the file's pairs are written.** `benchScenario(given, whenThen, () => { … })` and
`prepared<T>(build)` from test/bench/support/bench-dsl.ts (lines 172, 205); scratch builders in
test/bench/support/write-scratch.ts (`newScratch` private, `ScratchRepo` line 32, `SCRATCH_AUTHOR`
line 25). The gated component pair (lines 149-206): a fixture built once in `setup`, each sample
runs only the component work, `teardown` disposes it. Commit 5 also adds a fast-forward pair to
this file; leave it as it is.

**The triple** (D-7: the floor is the work no implementation can avoid; the new work is the
helper; the defect twin pays the pass twice):

- Fixture, built once: a scratch whose merge stops on one conflict and writes `WRITTEN_COUNT = 2000`
  files (`side` changes 2,000 files `f0`…`f1999` and `c`; `main` changes `c`), built with the repo
  API inside merge.bench.ts as rebase-pick-hooks.bench.ts builds its own (test/bench/rebase-pick-hooks.bench.ts
  lines 41-59), then `repo.merge.run({ rev: 'side', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR })`
  once, so the files are on disk. From it: `index = await readIndex(ctx)` (the stopped index),
  `entries = index.entries`, `written = new Set(<the 2,000 paths>)`.
- floor: `for (const path of written) await ctx.fs.lstat(join(workDir, path))` — the bare `lstat`
  per written path.
- new work: `await withConflictStopStatData(ctx, entries, index, written)`.
- defect twin: the new work twice.

Name the rows "(component floor)", "(component new work)", "(component defect twin)" as the file
does. Measure the three rows on the fixture (`npm run test:bench -- merge` or the file's runner;
a quiet machine: check `uptime` and that no Stryker or other bench runs) before writing the gate:
the gate sits between the measured new/floor ratio and the defect/floor ratio. Record both ratios
and the gate in the design doc paragraph. No gate is asserted in the bench file. Never gate
against main.

### TDD steps

1. Write the triple. No RED: a bench row is not a test, and the code it measures is already in
   (commit C8.1).
2. Run the three rows; record new/floor and defect/floor. If new/floor is not below defect/floor
   (the pair cannot separate a defect), stop and report a blocker with the numbers.
3. Write the ratios and the gate into the design doc paragraph.
4. REFACTOR: none.

### Gate

```bash
npm run check:types \
  && ./node_modules/.bin/biome check test/bench/merge.bench.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/bench/merge.bench.ts docs/design/merge-conflict-over-ignored-directory.md
```

### Commit

`test(bench): measure the stat pass of a merge conflict stop against its floor twin`

## Part C9.1 — move the file at a skipped path aside before its checkout

### Context

Lands the first half of design commit 9 (see Notes G8, decision candidate G8-1: commit 9 is split
into a `fix` and a `feat` part because the whole of it touches 7 files). This part makes the
side copy and its interop rows; it reports nothing yet. Commit message:
`fix(stash): move the file at a skipped path aside to <path>.stash.XXXXXX, as git does`.

Files (4):

- `src/application/commands/internal/check-out-skipped-changes.ts` — the side copy.
- `src/application/commands/stash.ts` — `settleCleanIndex` reads `.entries` of the new result.
- `test/unit/application/commands/internal/check-out-skipped-changes.test.ts` — the side-copy unit rows.
- `test/integration/check-out-skipped-changes-interop.test.ts` — NEW: the whole harness of the file
  (row types, seeds, the side-copy normalisation, the state comparison) and the 61 rows of commit 9.
  Commits 10, 11 and 12 add rows to it by adding entries to its arrays; build every helper here.

Runs after commits 1 to 8. Commit 8 (the stat fold) is what lets the `commit`,
`merge --abort` and `merge --continue` autostash rows reach the step (without it their autostash
apply refuses `STASH_APPLY_WOULD_OVERWRITE` on `p`'s zeroed stat). Commit 5 refreshes the index
when a merge, cherry-pick or revert starts; commit 5d replaced the shared "operation in progress"
check by a per-command marker policy (none of these rows carries a leftover marker). Line numbers
below were read at the design base (`d73a6e49`); commits 1 to 8 move them: find symbols by name.

**The source today** (check-out-skipped-changes.ts, 74 lines; commits 1 to 8 do not edit it):

- `createWriter(ctx, merged): WorkingTreeWriter` (lines 21-28, private) builds
  `createWorkingTreeWriter(ctx, { provider: lazily(() => buildAttributeProvider(ctx, { kind: 'index-first', index: attributeBlobLookup(merged) })), settings: lazily(() => readEolSettings(ctx)), limiter: limiterFor(ctx, 'cpuBound') })`.
- `checkOutSkippedChanges(ctx, merged, before): Promise<ReadonlyArray<IndexEntry>>` (line 51,
  exported, internal; one caller). For each entry of `merged`: not a changed skipped entry
  (`isChangedSkipped`, line 41) → pushed as is; was present without the bit before (`wasPresent`,
  line 38) → pushed `withoutBit`, nothing written (keep that comment, the design confirmed it);
  otherwise `writer.writeBlob(escapedPathOf(entry), entry.id, entry.mode)` and the entry pushed
  `withoutBit`, with `withStatData(present, stat)` when a stat came back (a symlink write returns none).
- Its only caller: `settleCleanIndex` in src/application/commands/stash.ts (line 1501, call at
  line 1512): `const checkedOut = await checkOutSkippedChanges(ctx, newIndexEntries, currentIndex.entries);`
  then `unstageChangesUnlessNew(checkedOut, currentIndex.entries)`. Reached by `stash apply`,
  `stash pop` and every autostash apply (`applyAutostash`, stash.ts line 1367).

**Helpers to reuse (read-only):**

- `stageTempFile(ctx, stem, data, leaf = ''): Promise<string>` in
  src/application/primitives/internal/stage-temp-file.ts line 65: git's `mks_tempfile`; draws 6
  characters of `[A-Za-z0-9]` with `Math.random`, creates exclusively (`fs.writeExclusive`), redraws
  on `FILE_EXISTS` up to 8 times, then throws `FILE_EXISTS` naming the template. Returns the full path.
- `lstatIfPresent(fs, path): Promise<FileStat | undefined>` in
  src/application/primitives/internal/fs-probes.ts line 20: `undefined` on `FILE_NOT_FOUND`, every
  other refusal rejects. Use it (no try/catch, nothing swallowed).
- `requireWorkTree(ctx, operation): string` (src/application/primitives/internal/repo-state.ts
  line 625) and `joinPath(workDir, path)` (src/application/primitives/internal/join-working-tree-path.ts line 7).
- `readSparseConfig(ctx): Promise<SparseConfig>` (src/application/primitives/read-sparse-config.ts
  line 101): `.enabled` is `core.sparseCheckout`. Config only, no pattern file, no warning.
- `ctx.fs.rename(src, dst)` (src/ports/file-system.ts line 241): a file or a symlink renamed over
  the empty reserved file replaces it on node and memory, as git's `rename(2)` does.

**The fix** (design "The folded side copy", R-1423 to R-1426). Target shape:

```ts
/** A file a stash apply moved out of the way of a skipped change it checked out. */
export interface MovedAside {
  readonly path: FilePath;
  /** The path, then `.stash.` and 6 random characters, relative to the work tree. */
  readonly to: FilePath;
}

export interface CheckedOutSkipped {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly movedAside: ReadonlyArray<MovedAside>;
}

const writerWith = (ctx: Context, direction: AttributeDirection): WorkingTreeWriter => ...; // today's createWriter body, direction passed in
const checkoutWriter = (ctx: Context, merged: ReadonlyArray<IndexEntry>) =>
  writerWith(ctx, { kind: 'index-first', index: attributeBlobLookup(merged) }); // commit 10 turns this one to 'worktree-first'
const mergeWriter = (ctx: Context, merged: ReadonlyArray<IndexEntry>) =>
  writerWith(ctx, { kind: 'index-first', index: attributeBlobLookup(merged) });

/** git's merge wrote a skipped path only when sparse checkout is off (the bit migrated); under sparse checkout the patterns hid it. */
const mergeWroteSkipped = async (ctx: Context): Promise<boolean> => !(await readSparseConfig(ctx)).enabled;

/** git's unstage step moves the file standing at a path about to be checked out to `<path>.stash.XXXXXX`. */
const setAside = async (ctx: Context, writer: WorkingTreeWriter, entry: IndexEntry): Promise<MovedAside | undefined> => {
  const path = escapedPathOf(entry);
  await writer.writeBlob(path, entry.id, entry.mode);            // git's merge write, index-first over merged
  const full = joinPath(requireWorkTree(ctx, 'stash apply'), path);
  if ((await lstatIfPresent(ctx.fs, full)) === undefined) return undefined; // nothing written (path bytes not UTF-8)
  const aside = await stageTempFile(ctx, full + SIDE_COPY_INFIX, EMPTY);
  await ctx.fs.rename(full, aside);
  return { path: entry.path, to: (entry.path + aside.slice(full.length)) as FilePath };
};
```

- `SIDE_COPY_INFIX = '.stash.'` and `EMPTY = new Uint8Array(0)`: named constants at module top.
- `checkOutSkippedChanges(ctx, merged, before): Promise<CheckedOutSkipped>` keeps its parameters.
  It builds `checkoutWriter` and `mergeWriter` once each (each keeps its own lazy provider), reads
  `mergeWroteSkipped` lazily (`lazily(() => mergeWroteSkipped(ctx))`, lazily.js is already imported)
  only when a changed skipped entry is written, and for each written entry calls `setAside` (when
  the merge wrote skipped paths) BEFORE `checkoutWriter.writeBlob`, collecting each non-undefined
  pair into `movedAside` in `merged` order. The hidden-present branch and the unchanged branch
  write nothing and set nothing aside. Keep functions under 20 lines: extract the per-entry step
  (e.g. `checkOutOne`) returning `{ entry, moved }`.
- The `to` field is relative: `entry.path` plus the 13-character suffix `stageTempFile` returned
  (`.stash.` + 6). Use `entry.path` (the `FilePath`) for `path`, as `StashConflict` does.
- `AttributeDirection` is exported from src/application/primitives/internal/read-gitattributes.ts
  (line 146); import it as a type.
- No exported signature outside this module changes; the module stays internal. Public surface: none in this part.
- `stash.ts` `settleCleanIndex`: `const { entries: checkedOut } = await checkOutSkippedChanges(...)`; the rest unchanged.
  `movedAside` is dropped here until commit 9's second part reports it.

**Unit suite** (check-out-skipped-changes.test.ts, 215 lines, memory adapter through
`buildSeededContext()` from test/unit/application/primitives/fixtures.js; its helpers `writeBlob`
line 11, `entryOf(path, id, { mode?, skipWorktree? })` line 18, `workPath` line 41, `readWork`
line 42; `const sut = checkOutSkippedChanges;` line 46). Every existing row reads `result` as the
array: change each to `result.entries` (mechanical). Stub names as stage-temp-file.test.ts does:
`const FIRST = 0; const LAST = 0.999;` and `vi.spyOn(Math, 'random').mockReturnValue(LAST)`, so
every drawn name is `<path>.stash.999999`; `afterEach(() => vi.restoreAllMocks())`. Rows assert
files through `readWork` and `ctx.fs.lstat`, and the returned `movedAside`, never call counts.
New describes (Given/When/Then split, AAA, `sut`):

1. Given a changed skipped entry absent from the work tree → `a/f` and `a/f.stash.999999` both hold
   the blob; `movedAside` is `[{ path: 'a/f', to: 'a/f.stash.999999' }]`.
2. Given a present clean file holding the old blob at a changed skipped path (previous entry
   flagged, file written with the old bytes) → the side copy holds the NEW blob (git's merge
   overwrote it first), `a/f` the new blob.
3. Given an executable entry (`mode: FILE_MODE.EXECUTABLE`) → `ctx.fs.lstat` of the side copy
   reports an executable mode. Given the existing symlink describe (line 173) → add an assertion:
   the side copy is a symlink to the target (`ctx.fs.lstat(...).isSymbolicLink` per the port's
   `FileStat` shape; read the port for the field name).
4. Given the first drawn name already taken (`mockReturnValueOnce(FIRST)` six times, then
   `mockReturnValue(LAST)`; plant `a/f.stash.AAAAAA` = "planted\n") → the planted file is
   untouched and the side copy is `a/f.stash.999999`.
5. Given `core.sparseCheckout = true` in the seeded config (write `[core]\n\tsparseCheckout = true\n`
   to the config, then `invalidateConfigCache(ctx)` from
   src/application/primitives/config-read.js) → no `*.stash.*` file, `movedAside` `[]`.
6. Given two changed skipped entries `a/f` and `b/g` → two pairs, in index order.
7. Given a skipped entry whose path bytes are not UTF-8 (the writer writes nothing: build the
   entry's `path` as an escaped non-UTF-8 name as other suites do; grep `hasEscapedBytes` users in
   test/unit for the fixture) → no side copy, no pair (the `undefined` arm of `lstatIfPresent`).
8. Given `ctx.fs.tryLstat` (and `ctx.fs.lstat`) spied to reject with
   `new TsgitError({ code: 'PERMISSION_DENIED', path })` only when the original call finds the path
   present (call through, reject on a stat) → the error propagates with its data (try/catch on
   `.data`). The writer's own occupant probe (before the write) finds nothing and passes; the
   side-copy probe (after the write) rejects. Pattern: verify-uptodate.test.ts line 508.
9. The existing rows "a present entry the merge hid" (line 73), "identical to the previous index"
   (line 115) and "a changed entry that is not skip-worktree" (line 154) gain one assertion each:
   no `*.stash.*` file (list the parent with `ctx.fs.readdir`), `movedAside` `[]`.

**Interop file** (new; R-1418, R-1421, R-1427, R-1431). Model for the outer shell and the array
style: test/integration/merge-file-directory-rename-interop.test.ts lines 927-1078
(`describe.skipIf(!GIT_AVAILABLE)(title, { timeout: 60_000 }, () => { … describe.each(ROWS)(…) })`,
pairs collected in an array, disposed in `afterEach`). Rows are built with `flatMap` and
`filter`; POSIX-only rows (symlinks, the `tr` filter) are removed from the arrays with `POSIX`
from test/integration/merge-twin-fixtures.ts; never `describe.skipIf(...).each`.

Header:

```
/**
 * Cross-tool interop — a stash apply or an autostash that checks out a changed skip-worktree path:
 * the file standing there is moved aside as <path>.stash.XXXXXX, the path is written with each
 * directory's .gitattributes from the work tree first, and a conflicted or indexed apply leaves
 * the skip-worktree bit git leaves.
 *
 * @proves
 *   surface:        stash, merge, rebase, pull, commit, cherry-pick, revert
 *   bucket:         cross-tool-interop
 *   unique:         a stash apply that checks out a changed skip-worktree path leaves git's side copy, bytes and bit
 *   interopSurface: stash
 */
```

Imports (all read-only): `git`, `makePeerPair`, `GIT_AVAILABLE`, `tryRunGitWithExit`, `type PeerPair`
from test/integration/interop-helpers.ts (`tryRunGitWithExit(args, { env })` returns
`{ stdout, stderr, exitCode }`, line 430); `stopState`, `pullState` from
test/integration/rename-twin-fixtures.ts (line 314 / 321: `twinState` + `stash: git stash list` +
`state` of the stop files; `twinState.files` lists every work-tree file and empty directory, with
`onDisk`'s `plain <bytes>` / `exec <bytes>` / `link <target>` / `empty directory` value);
`IDENTITY_CONFIG`, `POSIX` from test/integration/merge-twin-fixtures.ts; `MERGE_ENV`, `EPOCH` from
test/integration/virtual-base-fixtures.ts; `settleNonRacy` from
test/integration/skip-worktree-uptodate-fixtures.ts (line 163: backdates every work file, refreshes
the index, stamps the index now — the copy's stat drift settled with no racy entry);
`backendTransport` from test/integration/http-backend-transport.ts; `openRepository`,
`type OpenNodeRepositoryOptions` from src/index.node.js; `type Repository` from src/repository.js;
`TsgitError` from src/domain/error.js; `cp`, `writeFile`, `mkdir`, `rm` from node:fs/promises.

Types:

```ts
type Files = Readonly<Record<string, string | undefined>>;
/** What tsgit returned: its kind (and, for a stash apply, its report), or a refusal's data. */
type Outcome = { readonly kind: string; readonly movedAside?: ReadonlyArray<{ readonly path: string; readonly to: string }> };
interface SkippedConsumer {
  readonly command: string;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository, dir: string) => Promise<Outcome>;
  readonly open?: (dir: string) => OpenNodeRepositoryOptions;
  readonly pulled?: boolean;           // selects pullState, opens through backendTransport
  readonly reportsMovedAside?: boolean; // stash apply / stash pop only (used from commit 9's second part)
}
interface Seed {
  readonly label: string;
  /** Builds the repository in the peer with git, before the copy. */
  readonly build: (dir: string) => void;
  /** Run in each copy after settleNonRacy (a bit set after the copy's refresh). */
  readonly afterCopy?: (dir: string) => void;
  /** A work-tree change the row must see disagree with the index (drops, adds, deleted). */
  readonly disagrees?: boolean;
  readonly posixOnly?: boolean;
}
interface Row {
  readonly seed: Seed;
  readonly consumer: SkippedConsumer;
  readonly expected: readonly [exitCode: number, outcome: string | Readonly<Record<string, unknown>>];
  /** The paths each tool must have moved aside, sorted. */
  readonly setAside: ReadonlyArray<string>;
  /** onDisk value expected at each named path in ours, side copies named `<path>.stash.XXXXXX`. */
  readonly holds?: (peer: string) => Readonly<Record<string, string | undefined>>;
  /** ls-files -v tag expected for each named path (S, H, s, h, M). */
  readonly tags?: Readonly<Record<string, string>>;
}
```

Side-copy normalisation (design "Every file, with only the random characters normalised"), with
the count and the shape asserted before any key is rewritten:

```ts
const SIDE_COPY = /^(.+)\.stash\.[A-Za-z0-9]{6}$/;
const NAMED = '$1.stash.XXXXXX';
/** Every name new since the command started that carries `.stash`, split by whether it has git's shape. */
const withSideCopiesNamed = (files: Files, planted: ReadonlySet<string>) => {
  const fresh = Object.keys(files).filter((name) => !planted.has(name) && name.includes('.stash'));
  const sides = fresh.filter((name) => SIDE_COPY.test(name));
  const strays = fresh.filter((name) => !SIDE_COPY.test(name));
  const setAside = sides.map((name) => name.replace(SIDE_COPY, '$1')).sort();
  const named = Object.fromEntries(
    Object.entries(files).map(([name, held]) => [sides.includes(name) ? name.replace(SIDE_COPY, NAMED) : name, held]),
  );
  return { setAside, strays, files: named };
};
```

Per row, for EACH tool: `expect(strays).toEqual([])` and `expect(setAside).toEqual(row.setAside)`
FIRST (a second side copy of one path lists it twice and fails there, even when two names would
collapse onto one key; a 5- or 7-character or `.stash-` name is a stray), then the normalised
states compared. `planted` = `new Set(Object.keys(stopState(dir).files))` taken in each copy right
before the command (the collision row's three planted names among them, never normalised).

Row runner (`runRow(pair, row)`), in this order:

1. `row.seed.build(pair.peer)`: `git init -q -b main`, `IDENTITY_CONFIG` entries with
   `git config`, `git config filter.x.smudge 'tr a-z A-Z'` (every seed: both tools read it from
   the repository config; no clean filter), then the seed's commands (tables below). A seed that
   prepares a stop runs it in the peer with `tryRunGitWithExit(['-C', peer, ...], { env: MERGE_ENV })`
   and asserts its rc (1 for a conflict stop), so the stop's state files and autostash are copied.
2. `await cp(pair.peer, pair.ours, { recursive: true, verbatimSymlinks: true })`.
3. `await settleNonRacy(dir)` in both, then `row.seed.afterCopy?.(dir)` in both.
4. When `row.seed.disagrees`: in both dirs assert the work-tree `.gitattributes`
   (`readFileSync`, or absent) differs from `git(dir, 'show', ':.gitattributes')`.
5. `planted` in both; git in the peer:
   `tryRunGitWithExit(['-C', peer, ...row.consumer.git], { env: MERGE_ENV })`.
6. tsgit in ours: a local `runOurs(dir, consumer)` shaped as `runTsgit` in
   rename-twin-fixtures.ts lines 341-356 (fake `Date` at `EPOCH * 1000`,
   `openRepository({ ...consumer.open?.(dir), cwd: dir })`, the result's `Outcome`, or the refusal's
   `.data` when it throws a `TsgitError`, any other error rethrown; `repo.dispose()` and
   `vi.useRealTimers()` in `finally`).
7. Assert: `[exitCode, kind or data]` equals `row.expected` (`toMatchObject` for refusal data);
   both states as `{ ...(consumer.pulled ? pullState : stopState)(dir), tags: git(dir, 'ls-files', '-s', '-v') }`
   normalised and equal; `row.holds?.(peer)` checked on ours' normalised `files`; each
   `row.tags` entry equal to the tag of that path's stage-0 line of `ls-files -v` in ours (so a row
   cannot pass by both tools agreeing on a third state).

Consumers (tsgit options types: `StashApplyInput` stash.ts line 1123 `{ index?, restoreIndex? }`;
`MergeRunInput` merge.ts line 167 `{ rev, message?, fastForward?, autostash?, … }`; `RebaseRunInput`
rebase.ts line 208 `{ upstream, onto?, interactive?: ReadonlyArray<RebaseInstruction>, rebaseMerges?, autostash? }`
with `RebaseInstruction` line 193 `{ action, oid, message? }`; `PullOptions` pull.ts line 60
`{ remote?, ref?, fastForward?, rebase?, autostash? }`, `PullResult` line 128 `integration` +
`merge` / `rebase`; `CherryPickRunInput` cherry-pick.ts line 76 `{ commits, … }`; `RevertRunInput`
revert.ts line 80 `{ commits, noCommit? }`; `repo.commit(CommitOptions)` → `CommitResult` (no kind);
`repo.merge.continue()` → `CommitResult`; `repo.merge.abort()`, `repo.rebase.abort()` → no kind):

- `STASH = [apply, pop]`: git `['stash', 'apply']` / `['stash', 'pop']`; tsgit
  `repo.stash.apply()` / `repo.stash.pop()`, both kind `applied` on success, `conflict` on a stop;
  `reportsMovedAside: true`.
- `AUTOSTASH` (15, order of the design's three blocks; Part 6's mapping kept):

| consumer | git args | tsgit | expected (eol drops) | history |
|---|---|---|---|---|
| `merge --autostash` | `merge --autostash u` | `repo.merge.run({ rev: 'u', autostash: true })` | `[0, 'fast-forward']` | ahead |
| `rebase --autostash` | `rebase --autostash u` | `repo.rebase.run({ upstream: 'u', autostash: true })` | `[0, 'rebased']` | ahead |
| pull merging | `-c url..git/pulled.git.insteadOf=https://example.com/pulled.git pull --autostash --no-rebase --no-edit` | `repo.pull({ rebase: false, autostash: true })` → `.merge.kind` | `[0, 'fast-forward']` | ahead + remote |
| pull rebasing | same prefix, `pull --rebase --autostash` | `repo.pull({ rebase: true, autostash: true })` → `.rebase.kind` | `[0, 'rebased']` | ahead + remote |
| `commit` after a conflicted `merge --autostash` | `commit -q -m merged` | `repo.commit({ message: 'merged' })` → `'committed'` | `[0, 'committed']` | conflicted, merge stop, resolved |
| `merge --abort` after it | `merge --abort` | `repo.merge.abort()` → `'aborted'` | `[0, 'aborted']` | conflicted, merge stop |
| `merge --continue` | `-c core.editor=true merge --continue` | `repo.merge.continue()` → `'committed'` | `[0, 'committed']` | conflicted, merge stop, resolved |
| `rebase --continue` | `-c core.editor=true rebase --continue` | `repo.rebase.continue()` | `[0, 'rebased']` | conflicted, rebase stop, resolved |
| `rebase --skip` | `rebase --skip` | `repo.rebase.skip()` | `[0, 'rebased']` | conflicted, rebase stop |
| `rebase --abort` | `rebase --abort` | `repo.rebase.abort()` → `'aborted'` | `[0, 'aborted']` | conflicted, rebase stop |
| `rebase -i --autostash` | `-c sequence.editor=true rebase -i --autostash u` | `repo.rebase.run({ upstream: 'u', autostash: true, interactive: [{ action: 'pick', oid: git(dir, 'rev-parse', 'main').trim() }] })` | `[0, 'rebased']` | picked |
| the up-to-date rebase | `rebase --autostash u` | as `rebase --autostash` | `[0, 'up-to-date']` | up-to-date |
| a rebase refused after it stashed | `rebase --autostash u` | as `rebase --autostash` | `[1, { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['n'] }]` | ahead, occupied |
| `rebase -i` refused after it stashed | as `rebase -i --autostash` | as `rebase -i --autostash` | same refusal | picked, occupied |
| a merge refused after it stashed | `merge --autostash u` | as `merge --autostash` | same refusal | ahead, occupied |

  Every git call names `-c core.editor=true -c sequence.editor=true` where an editor could open
  (`MERGE_ENV` keeps a caller's `EDITOR`; `GIT_*` is never set by hand). `rebase --quit` is not a
  consumer (git applies nothing; tsgit has none): no row. The remote (the twin harness's `PULL` is
  private; copy its shape): config `remote.origin.url https://example.com/pulled.git`,
  `remote.origin.fetch +refs/heads/*:refs/remotes/origin/*`, `branch.main.remote origin`,
  `branch.main.merge refs/heads/u`; after `u` exists, `git clone -q --bare . .git/pulled.git` in the
  peer; tsgit opens with `{ transport: backendTransport(path.join(dir, '.git')), config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] } }`.
  A `head` mismatch alone (commit message or date) is a fixture fault fixed in the row, not a
  divergence: compare the two commit messages first.

**Seeds of this part.** Common start: `.gitattributes` = C, `keep` = "keep\n", `p` = "x $Id$\n"
committed as `base` (R-1417 seeds); the side-copy seeds use C = "# none\n" and `p` = "x\n".

The stash matrix (R-1417): after `base`, write `p` = "y $Id$\n" (and the stash's `.gitattributes`
when the mode says so), `git stash push -q`, `git update-index --skip-worktree p`, remove `p`, then
the mode's work-tree change. Conversions (rule = the `.gitattributes` line): eol
"* text eol=crlf\n"; ident "* ident\n"; named filter "p filter=x\n" (POSIX only); every-path filter
"* filter=x\n" (POSIX only). Modes:

| mode | C | the stash also writes `.gitattributes` | work-tree change after the stash | disagrees |
|---|---|---|---|---|
| drops | rule | no | `.gitattributes` = "# none\n" | yes |
| adds | "# none\n" | no | `.gitattributes` = rule | yes |
| deleted | rule | no | remove `.gitattributes` | yes |
| control | rule | no | none | no |
| stash adds | "# none\n" | rule | none | no |
| stash drops | rule | "# none\n" | none | no |

Bytes (raw "y $Id$\n"; crlf "y $Id$\r\n"; Id "y $Id: <oid> $\n", oid = `git(peer, 'rev-parse', ':p')`
after the run; S "Y $ID$\n"). `p` (git 2.56.1, the same for apply and pop) / its side copy
(the `index-first` bytes, the base tsgit's `p`):

| conv | drops | adds | deleted | control | stash adds | stash drops |
|---|---|---|---|---|---|---|
| eol | raw / crlf | crlf / raw | crlf / crlf | crlf / crlf | crlf / crlf | raw / raw |
| ident | raw / Id | Id / raw | Id / Id | Id / Id | Id / Id | raw / raw |
| named filter | raw / S | S / raw | S / S | S / S | S / S | raw / raw |
| every-path filter | raw / S | S / raw | S / S | S / S | raw / S | refuse |

Each matrix row: `setAside: ['p']`, `holds`: `p` = `plain <p bytes>`, `p.stash.XXXXXX` =
`plain <side copy bytes>`, expected `[0, 'applied']`. The refusal (stash drops × every-path filter):
`[128, { code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['.gitattributes'], localChanges: ['.gitattributes'], untracked: [] }]`,
`setAside: []`, no `holds` (the step is never reached), state still compared. If git's rc differs
from 128, pin the observed one and say so in the report.

The autostash histories (R-1419, R-1420): `base` with C and `keep`, `p`; `ahead`: branch `u` =
base + `n` = "n\n" (main stays at base); `conflicted`: base also holds `c` = "c\n", `u` = base +
`theirs` (`c` = "theirs\n", `n` = "n\n"), `main` = base + `ours` (`c` = "ours\n"); `picked` = ahead
plus a commit `o` = "o\n" on main; `up-to-date`: `u` at base. Then on main: `p` = "y $Id$\n",
`git add p`, `git update-index --skip-worktree p`, remove `p`, then the mode. Mode eol drops (this
part): C = "* text eol=crlf\n", work-tree `.gitattributes` = "# none\n" unstaged (the autostash
takes it; no disagreement check). `occupied` writes an untracked `n` = "untracked\n" after the mode.
A merge stop: `merge --autostash u` in the peer, rc 1; a rebase stop: `rebase --autostash u`, rc 1;
`resolved` then writes `c` = "resolved\n" and runs `git add c` in the peer. Expected for every
eol-drops row: `p` = `plain y $Id$\n`, side copy `plain y $Id$\n`, `.gitattributes` = `plain # none\n`,
`setAside: ['p']`, `tags: { p: 'H' }`, empty stash list (compared through the state).

The side-copy rows (R-1421, R-1427), each × `STASH` (16), C = "# none\n", `p` = "x\n":

| seed | commands after `base` | afterCopy | setAside | holds |
|---|---|---|---|---|
| absent executable | `git update-index --chmod=+x p`, commit `exec`; `p` = "y\n"; stash push; skip-worktree `p`; remove `p` | — | `['p']` | `p` = `exec y\n`, side copy `exec y\n` |
| absent symlink (POSIX) | base holds `p` as a link to `x`; replace it by a link to `y`; stash push; skip-worktree `p`; remove `p` | — | `['p']` | `p` = `link y`, side copy `link y` |
| present clean, flagged after the copy's refresh | `p` = "y\n"; stash push | `git update-index --skip-worktree p` | `['p']` | `p` and side copy `plain y\n` |
| planted names | `p` = "y\n"; stash push; skip-worktree `p`; remove `p`; write `p.stash.AAAAAA` = "old\n", make the empty directory `p.stash.BBBBBB`, write `p.stash` = "z\n" | — | `['p']` | the three planted names unchanged; `p` and side copy `plain y\n` |
| `p` and `q` | also commit `q` = "x\n"; `p` and `q` = "y\n"; stash push; skip-worktree `p q`; remove both | — | `['p', 'q']` | both paths and both side copies `plain y\n` |
| "d/e/p", parents removed | also commit "d/e/p" = "x\n"; it = "y\n"; stash push; skip-worktree it; remove it, then `d/e` and `d` | — | `['d/e/p']` | "d/e/p" and its side copy `plain y\n` |
| cone, "s/p" outside (sparse) | base holds "s/p" = "x\n"; it = "y\n"; stash push; `git sparse-checkout set --cone other` | — | `[]` | "s/p" = `plain y\n` |
| patterns by hand, "s/p" present without the bit (sparse) | same base and stash; `git config core.sparseCheckout true`, `core.sparseCheckoutCone true`, write ".git/info/sparse-checkout" = "/*\n!/*/\n" | — | `[]` | "s/p" absent |

Expected `[0, 'applied']` everywhere; `tags` `{ p: 'H' }` (or `q`, "d/e/p", "s/p" as listed in the
design: the bit cleared in all 16). The 4 sparse rows and the 2 matrix refusals are GUARDs.

**Rows of this part (61):** the stash matrix's deleted and control × 4 conversions, stash adds × eol,
ident, named filter, stash drops × 4 (15 cells × 2 = 30); `AUTOSTASH` × eol drops (15); the
side-copy rows (16). Red before the source change: 55 (every row with a non-empty `setAside`:
tsgit writes no side copy, so `setAside` is `[]` where the row lists `['p']`). GUARDs: the 4 sparse
rows and the 2 refusals. Off POSIX: the named and every-path filter rows (14) and the 2 symlink rows drop out.

### TDD steps

One RED per function; run each red before its GREEN. A RED row that passes, or fails for another
reason than the one named, or a GUARD that fails, is a blocker: stop and report
`{ unit: 'C9.1', reason, options }`. Never narrow a row or shape a seed around a divergence.

1. RED (unit, the side copy and the result shape): rows 1, 2, 3, 4, 6 fail because tsgit makes no
   side copy (`a/f.stash.999999` absent) and returns an array (`result.movedAside` undefined).
   Rows 5 and 7 make no side copy today either and fail only on `movedAside` undefined: RED on the
   shape. Row 8 is RED: nothing probes the path after the write today, so no error is thrown.
2. GUARD (unit, row 9): the three existing rows' new assertions pass today (no write on those branches).
3. RED (interop): write the whole file with its 61 rows BEFORE any source change; run it. The 55
   rows fail on `setAside` (`[]` where git has `['p']`, `['p', 'q']` or `['d/e/p']`). The 6 GUARDs
   pass. A failure on setup rc, `head` or a state key other than `files` is a fixture fault to fix
   now; a mismatch on `p`'s bytes is a blocker (the design pins that commit 9's rows already have
   git's `p`).
4. GREEN: `writerWith`, `checkoutWriter`, `mergeWriter`, `mergeWroteSkipped`, `setAside`, the new
   return shape; `settleCleanIndex` reads `.entries`. Rerun the unit suite (existing rows on
   `result.entries`) and the interop file: all green, 61 rows.
5. GUARD: test/unit/application/commands/stash*.test.ts, merge-autostash.test.ts,
   rebase-autostash.test.ts, test/integration/stash-interop.test.ts and
   test/integration/skip-worktree-uptodate-interop.test.ts pass unchanged. A stash unit row that
   now meets an extra `*.stash.*` file in a hand-flagged, sparse-off setup is the new behaviour:
   update its expectation and name it in the report; any other red is a blocker.
6. REFACTOR: functions under 20 lines, no nesting over 2.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/check-out-skipped-changes.ts src/application/commands/stash.ts test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/check-out-skipped-changes.ts src/application/commands/stash.ts test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/commands/ test/integration/stash-interop.test.ts test/integration/skip-worktree-uptodate-interop.test.ts
```

### Commit

`fix(stash): move the file at a skipped path aside to <path>.stash.XXXXXX, as git does`

## Part C9.2 — report the files a stash apply moves aside

### Context

Lands the second half of design commit 9 (decision candidate G8-1). Commit message:
`feat(stash): report the files stash apply and stash pop move aside`. Public surface: YES (R-1422).

Files (6):

- `src/application/commands/stash.ts` — the public type, the field, the hand-off.
- `src/application/commands/internal/check-out-skipped-changes.ts` — drops its local pair type for the public one.
- `src/application/commands/index.ts` — barrel entry.
- `reports/api.json` — regenerated (`npm run docs:json`).
- `test/unit/application/commands/stash.test.ts` — the report rows.
- `test/integration/check-out-skipped-changes-interop.test.ts` — the stash rows assert git's warning block.

**Public-surface decision:** `StashMovedAside` is PUBLIC (an exported type reachable from the
package entry through the barrel; src/index.ts line 3 does `export * from './application/commands/index.js'`).
The optional `movedAside` field on the `applied` arms of `StashApplyResult` and `StashPopResult` is
public. Surface gates (.claude/workflow/surface-gates.md), pre-paid here:

- Barrel: src/application/commands/index.ts, the stash.js export block (lines 348-364 at the
  base): add `type StashMovedAside,` in alphabetical order (after `type StashListResult,`,
  before `type StashPopResult,`).
- `reports/api.json`: regenerate with `npm run docs:json` and commit it (a large typedoc-id diff is
  normal). It is a prepush gate (`check:doc-typedoc`), not a validate gate.
- No error code, no exhaustiveness switch, no Tier-1 command, no facade change
  (src/application/commands/internal/stash-namespace.ts lines 27-28 type `apply`/`pop` by
  `StashApplyResult`/`StashPopResult`, which carry the field), no doc-coverage file. The user doc
  (docs/use/commands/stash.md lines 36-56, the result shapes) is the documentation phase's.
- `check:dead-code` (knip, `ignoreExportsUsedInFile: true`): `StashMovedAside` is used in stash.ts
  and re-exported by the barrel: no finding.

**Target code** (stash.ts; at the base `StashConflict` is line 1128, `StashApplyResult` 1140,
`SettledApply` 1458, `settleIndex` 1483, `settleCleanIndex` 1501, `reportApply` 1518,
`StashPopResult` 1567, `stashPop` 1572):

```ts
/** A file a stash apply moved out of the way of a skip-worktree path it checked out, as git's warning names it. */
export interface StashMovedAside {
  readonly path: FilePath;
  /** The path, then `.stash.` and 6 random characters, relative to the work tree. */
  readonly to: FilePath;
}

export type StashApplyResult =
  | {
      readonly kind: 'applied';
      readonly stash: ObjectId;
      /** Files git's warning reports as renamed to make room; absent when none. */
      readonly movedAside?: ReadonlyArray<StashMovedAside>;
    }
  | StashApplyConflict;

type SettledApply =
  | { readonly kind: 'clean'; readonly movedAside: ReadonlyArray<StashMovedAside> }
  | …;
```

- `settleCleanIndex` returns `ReadonlyArray<StashMovedAside>`: `[]` on the `--index` branch
  (`reinstateIndex` untouched: git makes no side copy there), the `movedAside` of
  `checkOutSkippedChanges` otherwise. `settleIndex`'s clean arm returns `{ kind: 'clean', movedAside }`.
  `unchangedMerge` reaches `checkOutSkippedChanges` with nothing changed, so `[]`.
- `reportApply`'s clean arm: `{ kind: 'applied', stash, ...movedAsideOf(settled.movedAside) }` with
  `const movedAsideOf = (moved: ReadonlyArray<StashMovedAside>) => (moved.length > 0 ? { movedAside: moved } : {});`
  beside `reportOf` (line 1430), same style.
- `StashPopResult`'s `applied` arm gains the same optional field; `stashPop` returns
  `{ kind: 'applied', stash: applied.stash, dropped: dropped.dropped, ...movedAsideOf(applied.movedAside ?? []) }`
  (or a spread guarded on `applied.movedAside !== undefined`; keep one helper).
- `applyAutostash` (line 1367) ignores the field: git prints nothing there. No change.
- check-out-skipped-changes.ts: delete the local `MovedAside` and use
  `import type { StashMovedAside } from '../stash.js';` (a type-only import; type-only cycles are
  allowed by the `no-circular` rule in .dependency-cruiser.cjs; precedent:
  src/application/commands/internal/pull-into-void.ts line 18). `CheckedOutSkipped.movedAside`
  becomes `ReadonlyArray<StashMovedAside>`. (Design text says the internal `MovedAside` "is that
  type"; one interface, declared beside `StashConflict` and imported by the internal module, is that.)

**Unit rows** (stash.test.ts, 6,169 lines, memory adapter; helpers at the top: `author` line 62,
`write` 69, `read` 72, `commitFile` 75, `setupRepo` 96 (commits `a.txt`), `skipWorktree(ctx, path)`
152, `refusalDataOf` 143; stash functions imported from src/application/commands/stash.js). Add a
top-level describe after `stash apply under a cone that excludes a/` (line 5341), e.g.
`stash apply over a hand-flagged skip-worktree path`, `Math.random` stubbed to `0.999` (names
`<path>.stash.999999`), `afterEach(() => vi.restoreAllMocks())`:

1. Given `p` committed "x\n", a stash changing it to "y\n", `skipWorktree(ctx, 'p')` and `p`
   removed, When `stashApply(ctx, {})` runs, Then the result `toEqual`
   `{ kind: 'applied', stash, movedAside: [{ path: 'p', to: 'p.stash.999999' }] }` (RED: no field).
2. Given a stash that changes no skipped path, Then the result has no `movedAside` key
   (`expect(Object.keys(result)).toEqual(['kind', 'stash'])`) (GUARD: today's shape; it pins the empty arm).
3. Given the row-1 setup, When `stashPop(ctx, {})` runs, Then `movedAside` is passed through beside
   `dropped` (RED).
4. Given a stash with a staged change to `p`, `p` hand-flagged and removed, When
   `stashApply(ctx, { restoreIndex: true })` runs, Then the result has no `movedAside` key (GUARD:
   the `--index` branch returns `[]`; git makes no side copy there).
5. Given the row-1 setup pushed as an autostash (`applyAutostash(ctx, w)` with `w` from
   `readStashStack`), with `ctx.logger = { info: vi.fn(), warn: vi.fn() }` as merge-autostash.test.ts
   line 85 does, Then it resolves `undefined`, `logger.info` received `'Applied autostash.'` and
   `logger.warn` received nothing (`not.toHaveBeenCalled()`), and the side copy is on disk (GUARD:
   the side copy landed in commit 9's first part; the autostash reports nothing).

**Interop change** (same file as commit 9's first part): for every row whose consumer has
`reportsMovedAside`, assert git's warning block against one rebuilt from tsgit's `movedAside`:

```ts
const WARNING = /WARNING: Untracked file in way of tracked file! {2}Renaming\n {12}(.+) -> (.+)\n {9}to make room\.\n/g;
/** git's warnings, in its order, with both names' random characters normalised. */
const warningsOf = (stdout: string) =>
  [...stdout.matchAll(WARNING)].map(([, path, to]) => ({ path, to: to.replace(SIDE_COPY, NAMED) }));
const reportedOf = (outcome: Outcome) =>
  (outcome.movedAside ?? []).map(({ path, to }) => ({ path, to: to.replace(SIDE_COPY, NAMED) }));
```

Assert `reportedOf(ours)` equals `warningsOf(git.stdout)`, and `'movedAside' in outcome` is false
when `row.setAside` is empty. `runOurs` keeps the stash result's `movedAside` in the `Outcome`
(`repo.stash.apply().then(({ kind, ...rest }) => ({ kind, ...('movedAside' in rest ? { movedAside: rest.movedAside } : {}) }))`
or equivalent typed code). Probe while planning (git 2.56.1, two skipped paths): two blocks,
`p` then `q`, each `WARNING: Untracked file in way of tracked file!  Renaming\n            p -> p.stash.IiCsn7\n         to make room.\n`,
followed by the status listing; the design pins them on stdout. Rows touched: the 30 matrix rows
and the 16 side-copy rows of commit 9 (46 stash rows; 40 with a non-empty `setAside` are RED on the
report, the 4 sparse rows and the 2 refusals GUARD the absence). No row is added.

### TDD steps

1. RED (unit rows 1 and 3): no `movedAside` on the result. GUARD rows 2, 4, 5 pass today.
2. RED (interop): add the warning assertion; run: 40 stash rows fail (`[]` reported where git warns);
   the 6 GUARDs and the 15 autostash rows pass (they do not assert it).
3. GREEN: `StashMovedAside`, the field on both arms, `SettledApply` clean arm, `settleCleanIndex`,
   `settleIndex`, `reportApply`, `stashPop`, the internal module's import; the barrel entry.
   Rerun unit and interop: green.
4. Regenerate `reports/api.json` (`npm run docs:json`); confirm the diff names `StashMovedAside`
   and `movedAside`.
5. GUARD: the suites of commit 9's first part, step 5, again, plus `npm run check:dead-code`.

### Gate

```bash
npx vitest run test/unit/application/commands/stash.test.ts test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/stash.ts src/application/commands/internal/check-out-skipped-changes.ts src/application/commands/index.ts test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/stash.ts src/application/commands/internal/check-out-skipped-changes.ts src/application/commands/index.ts test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts
npm run check:dead-code && npm run check:doc-typedoc
npx vitest run test/unit/application/commands/
```

### Commit

`feat(stash): report the files stash apply and stash pop move aside`

## Part C10 — check out a skipped change with the work-tree .gitattributes first

### Context

Design commit 10 (R-1417 to R-1420). Files (3):

- `src/application/commands/internal/check-out-skipped-changes.ts` — one literal.
- `test/unit/application/commands/internal/check-out-skipped-changes.test.ts` — 2 rows.
- `test/integration/check-out-skipped-changes-interop.test.ts` — 33 rows added.

**The fix:** in `checkoutWriter` (added by commit 9's first part), `kind: 'index-first'` →
`kind: 'worktree-first'`. `mergeWriter` stays `index-first` (the side copy holds git's merge write).
`AttributeDirection` (src/application/primitives/internal/read-gitattributes.ts lines 146-150)
already has `worktree-first`, which `dirReaderFor` (line 170) maps to
`firstOf(workTreeDirReader, indexDirReader(index))`: each directory's work-tree file, the merged
index blob only where the work tree holds none. No why-comment (the kind's name says it), no type,
signature, refusal or error-code change, `reports/api.json` untouched, no bench row (D-7 counter-case:
the provider is built lazily once per call). Public surface: none.

**Unit rows** (beside the describe `Given merged entries carrying a gitattributes blob that sets
eol=crlf`, line 195 at the base; write the work-tree copy with
`await ctx.fs.write(workPath(ctx, '.gitattributes'), new TextEncoder().encode(<bytes>))`; names stubbed
`<path>.stash.999999` as in commit 9's rows):

1. Given merged `[entryOf('.gitattributes', crlfRule), entryOf('a/f', content, { skipWorktree: true })]`,
   before `[entryOf('.gitattributes', crlfRule)]`, work tree `.gitattributes` = "# none\n",
   content "a\nb\n" → `a/f` reads "a\nb\n" and `a/f.stash.999999` reads "a\r\nb\r\n".
2. Merged `.gitattributes` blob "# none\n", work tree "* text eol=crlf\n" → `a/f` reads
   "a\r\nb\r\n", the side copy "a\nb\n".
3. The existing line-195 row (no work-tree copy, merged blob `eol=crlf` → CRLF) stays: it guards
   the index fallback.

Both new rows go green only with `worktree-first`; a mutant that hands both writes one order fails
on the side copy.

**Interop rows** (entries added to the arrays of commit 9's harness; nothing else changes):

- The stash matrix's drops and adds × 4 conversions × `STASH` (16) and stash adds × every-path
  filter × `STASH` (2): bytes from commit 9's table (`p` / side copy), `setAside: ['p']`,
  `[0, 'applied']`, `disagrees` on drops and adds.
- `AUTOSTASH` × staged filter (15, POSIX only): the same histories; mode staged filter: C =
  "# none\n", then `.gitattributes` = "* filter=x\n" and `git add .gitattributes` (with `p` staged
  as in eol drops). Expected: `p` = `plain y $Id$\n`, side copy `plain Y $ID$\n`,
  `.gitattributes` = `plain * FILTER=X\n`, `setAside: ['p']`, `tags: { p: 'H' }`, the outcome of the
  consumer's eol-drops row.

All 33 are red before the literal (on `p`: tsgit converts with the merged index copy; their side
copy is already right). Off POSIX: the filter rows drop out (named and every-path: 8 of the 18
matrix rows, and the 15 staged-filter rows).

### TDD steps

1. RED (unit rows 1 and 2): `a/f` holds the index-first bytes (`a\r\nb\r\n` in row 1, `a\nb\n` in
   row 2) where git's order gives the other.
2. GUARD (unit row 3): the fallback row passes before and after.
3. RED (interop): add the 33 entries; run: all 33 fail on `p`'s bytes (and `files`), nothing else.
   A row failing on its side copy, its `setAside` or a key other than `files` is a blocker.
4. GREEN: the literal. Rerun unit and interop: every row of the file green (commit 9's 61 too).
5. GUARD: test/unit/application/commands/stash*.test.ts, test/integration/stash-interop.test.ts.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/internal/check-out-skipped-changes.ts test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/check-out-skipped-changes.ts test/unit/application/commands/internal/check-out-skipped-changes.test.ts test/integration/check-out-skipped-changes-interop.test.ts
npm run check:test-pyramid
```

### Commit

`fix(stash): check out a skipped change with the work-tree .gitattributes first, as git does`

## Part C11 — clear the skip-worktree bit of a staged path an indexed apply restores

### Context

Design commit 11 (R-1428 second case). Closes the ledger entry 32.85 (the documentation phase
removes it from docs/known-divergences.md). Must land before commit 12: with the conflict-stop fix
alone, the `--index` work-tree-conflict row turns red (`S p` where git has `H p`). Files (3):

- `src/application/commands/stash.ts` — three spots.
- `test/unit/application/commands/stash.test.ts` — 5 rows.
- `test/integration/check-out-skipped-changes-interop.test.ts` — 36 rows added.

**Trace** (stash.ts at the base; commit 9 moved lines a little): `applyUnderLock` (line 1434) reads
`currentIndex`, `cTree`, then `stagedTree = await judgeIndexSide(ctx, app, cTree)` (line 1443;
refuses `STASH_INDEX_CONFLICT` before any write), then `unstageOffHead(ctx, lock, { cTree, currentIndex, stagedTree })`
(line 1445) `??` `mergeAndSettle(ctx, lock, { bTree, cTree, wTree, currentIndex, stagedTree })`.
`mergeAndSettle` (1468) splits off `settle: SettleInputs` and calls `mergeStash` then `settleIndex`.
`settleIndex` (1483): `would-overwrite` → `return merged` (writes nothing); `conflict` →
`lock.commit(merged.indexEntries, 'replace')`; `clean` → `settleCleanIndex`. With `stagedTree`,
`settleCleanIndex` calls `reinstateIndex` (1338) which commits `keepingUnchanged(projected, writtenIndex)`;
`keepingUnchanged` (1322): `return donor?.id === entry.id && donor.mode === entry.mode ? donor : entry;`.
`SettleInputs` (1463) = `{ currentIndex: GitIndex; stagedTree: ObjectId | undefined }`.
`StashApplication` (1416) holds `parsed.indexParent`, `bTree`. `commitTreeOf(ctx, commitId)` line 188;
`pathsDifferingBetween(ctx, left, right): Promise<ReadonlyArray<IndexPath>>` line 1041;
`escapedPathOf`, `indexPathKey` already imported.

**The fix** (design "The folded `--index` bit"):

```ts
/** git's `apply --cached` rebuilds each entry the staged change touches: the skip-worktree bit does not survive it. */
const withoutSkipOnStaged = async (ctx: Context, app: StashApplication, index: GitIndex): Promise<GitIndex> => {
  const iTree = await commitTreeOf(ctx, app.parsed.indexParent);
  const touched = new Set((await pathsDifferingBetween(ctx, app.bTree, iTree)).map(escapedPathOf));
  const cleared = index.entries.map((entry) =>
    entry.flags.skipWorktree && touched.has(escapedPathOf(entry))
      ? { ...entry, flags: { ...entry.flags, skipWorktree: false } } : entry);
  return cleared.some((entry, i) => entry !== index.entries[i]) ? { ...index, entries: cleared } : index;
};
```

(Shape only; keep it under 20 lines and return `index` itself when no flagged entry is touched.
Every other field, stat included, is kept: `stashApply` refreshed and wrote the index at its start.)

- `SettleInputs` gains `readonly unflagged: boolean;` with the doc comment "The merge saw an index
  whose flags differ from the one on disk: a refusal writes it, as git's reset did."
- `applyUnderLock`, after `judgeIndexSide`: `const mergeIndex = stagedTree === undefined ? currentIndex : await withoutSkipOnStaged(ctx, app, currentIndex);`;
  `mergeAndSettle` receives `currentIndex: mergeIndex` and `unflagged: mergeIndex !== currentIndex`.
  `unstageOffHead` still receives the untouched `currentIndex`.
- `settleIndex`'s `would-overwrite` arm: `if (app.unflagged) await lock.commit(app.currentIndex.entries, 'replace'); return merged;`.
- `keepingUnchanged`: a changed entry keeps the donor's bit —
  `if (donor === undefined) return entry; if (donor.id === entry.id && donor.mode === entry.mode) return donor; return { ...entry, flags: { ...entry.flags, skipWorktree: donor.flags.skipWorktree } };`
  and its doc comment gains "a changed entry keeps the merged entry's skip-worktree bit, as git's
  `merged_entry` migrates it". A path with no donor keeps `buildIndexFromTree`'s entry, as today.
- All private. No exported signature, type, refusal or error code changes; the refusal throws the
  same `STASH_APPLY_WOULD_OVERWRITE` with the same data and now leaves git's index. Public surface: none.

**Unit rows** (stash.test.ts, beside the `restoreIndex` rows of `describe('stash apply')` (line
2185; rows around 2200-2320 build a staged change and call `sut(ctx, { restoreIndex: true })`);
memory adapter; flag with `skipWorktree(ctx, path)` (line 152); read flags with
`(await readIndex(ctx)).entries.find(...)`):

1. Given a staged `p` flagged and absent, When `stashApply(ctx, { restoreIndex: true })` runs, Then
   `p` has no `skipWorktree` and the file holds the staged bytes (RED: bit kept).
2. Given `p` changed only in the stash's work tree and flagged, another path staged, Then `p` keeps
   `skipWorktree` and holds the work-tree bytes (RED: the donor's bit dropped).
3. Given a staged `p` flagged and present with other content, Then it throws
   `STASH_APPLY_WOULD_OVERWRITE` with `paths: ['p']` (try/catch on `.data`) and the index on disk
   gives `p` without `skipWorktree` (RED: the refusal writes nothing).
4. Given a staged `p` and a flagged `q` the stash leaves alone, Then `q` keeps `skipWorktree` (GUARD).
5. Given no flagged entry, When the same refusal happens, Then the index file bytes are unchanged
   (read `${ctx.layout.gitDir}/index` before and after; `unflagged` false) (GUARD).

**Interop rows (36)**: `INDEXED = [apply --index, pop --index]`: git `['stash', 'apply', '--index']`
/ `['stash', 'pop', '--index']`; tsgit `repo.stash.apply({ restoreIndex: true })` /
`repo.stash.pop({ restoreIndex: true })`; `reportsMovedAside: true` (all `setAside: []`, so the
report must be absent). Seed: `keep` = "k\n", `p` = "x\n" committed (no `.gitattributes`, the
filter config harmless), then the cell; "REFLAG" = `afterCopy` running
`git update-index --skip-worktree <path>`. Each cell × `INDEXED`; expected and tags pinned against
git 2.56.1 while planning (scrubbed `GIT_*`, `mktemp -d`):

| cell | commands after the base | expected | tags (ours) | red |
|---|---|---|---|---|
| staged, absent | `p` = "y\n", add; stash push; skip-worktree `p`; remove | `[0, 'applied']`, `p` = `plain y\n` | p H | yes |
| staged, present clean | `p` = "y\n", add; stash push; REFLAG `p` | `[0, 'applied']` | p H | yes |
| staged, present edited | `p` = "y\n", add; stash push; skip-worktree `p`; `p` = "local\n" | `[128, { code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'], localChanges: ['p'], untracked: [] }]` | p H | yes |
| staged, present with the staged bytes | same, `p` = "y\n" | same refusal | p H | yes |
| changed only in the work tree, `keep` staged | `keep` = "k2\n", add; `p` = "y\n"; stash push; skip-worktree `p`; remove | `[0, 'applied']`, `p` = `plain y\n` | p S | yes |
| the ledger shape, the stash's work tree at the base | dirs `a`, `b`: "a/f" = "f0\n", "b/x" = "b\n" committed; `sparse-checkout set --cone b`; `update-index --no-skip-worktree a/f`; recreate "a/f" = "f0\n"; stage blob "f2\n" at "a/f" with `update-index --cacheinfo 100644,<id>,a/f` (id from `hash-object -w` of a temp file outside the repo); stash push | `[0, 'applied']`, "a/f" absent | a/f H | yes |
| staged then edited | `p` = "y\n", add; `p` = "z\n"; stash push; skip-worktree `p`; remove | `[0, 'applied']`, `p` = `plain z\n` | p H | no |
| `q` skipped, unchanged | commit `q` = "x\n"; `p` = "y\n", add; stash push; skip-worktree `q`; remove `q` | `[0, 'applied']` | q S | no |
| cone, "s/p" outside, staged | base `keep`, "s/p" = "x\n"; "s/p" = "y\n", add; stash push; `sparse-checkout set --cone other` | `[0, 'applied']`, "s/p" absent | s/p S | no |
| non-cone, the same | same; `sparse-checkout set --no-cone /keep` | same | s/p S | no |
| cone, hand-set bit inside | commit `other/o` = "o\n"; `p` = "y\n", add; stash push; `sparse-checkout set --cone other`; skip-worktree `p`; remove | `[0, 'applied']`, `p` written | p H | no |
| cone, "s/p" changed only in the work tree, `keep` staged | base `keep`, "s/p"; `keep` = "k2\n", add; "s/p" = "y\n"; stash push; `sparse-checkout set --cone other` | `[0, 'applied']` | s/p S | no |
| staged addition removed | `n` = "n\n", add; remove `n`; stash push | `[0, 'applied']`, `n` written | n H | no |
| staged addition outside a cone | base `keep`, "s/p"; "s/n" = "n\n", add; remove it; stash push; `sparse-checkout set --cone other` | `[0, 'applied']`, "s/n" absent | s/n S | no |
| the staged change does not apply | `keep` = "k1\n", `p` = "y\n", add both; stash push; `keep` = "k2\n", commit; skip-worktree `p`; remove | `[128, { code: 'STASH_INDEX_CONFLICT', paths: ['keep'] }]` | p S | no |
| the work-tree merge conflicts | `keep` = "k1\n" unstaged, `p` = "y\n" added; stash push; `keep` = "k2\n", commit; skip-worktree `p`; remove | `[1, 'conflict']`, `p` written | p H | no |
| the ledger shape, the stash's work tree holding "f1" | as the ledger row with "a/f" = "f1\n" in the work tree | `[0, 'applied']`, "a/f" absent | a/f S | no |
| the ledger shape, non-cone | as "f1" with `sparse-checkout set --no-cone /b/` | same | a/f S | no |

Red: 6 cells × 2 = 12; GUARDs 24. The refused rows also assert the index on disk after the throw
(through the compared `tags` state). `stash pop --index` keeps the stash on a refusal or a
conflict in both tools (compared through the stash list).

### TDD steps

1. RED (unit rows 1 to 3), GUARD (rows 4, 5): run.
2. RED (interop): add the 36 entries; run: the 12 rows fail on `p`'s (or "a/f"'s) tag only; the 24
   GUARDs pass. Anything else is a blocker.
3. GREEN: `withoutSkipOnStaged`, `SettleInputs.unflagged`, the `applyUnderLock` hand-off, the
   `would-overwrite` write, `keepingUnchanged`'s migration. Rerun: green, the whole file included.
4. GUARD: test/unit/application/commands/stash*.test.ts, stash-unmerged-index.test.ts,
   test/integration/stash-interop.test.ts.
5. REFACTOR: functions under 20 lines.

### Gate

```bash
npx vitest run test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/stash.ts test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/stash.ts test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts
npx vitest run test/unit/application/commands/ test/integration/stash-interop.test.ts
```

### Commit

`fix(stash): clear the skip-worktree bit of a staged path an indexed apply restores, as git does`

## Part C12 — keep the skip-worktree bit at a replayed conflict stop

### Context

Design commit 12 (R-1428 first case, R-1430, R-1431). Files (3):

- `src/application/primitives/apply-merge-to-worktree.ts` — the private helper and its call.
- `test/unit/application/primitives/apply-merge-to-worktree.test.ts` — 5 rows.
- `test/integration/check-out-skipped-changes-interop.test.ts` — 44 rows added.

Needs commit 8 (the merge conflict stop's stat: the two `commit` / `merge --continue` rows) and
commit 11 (the `--index` work-tree-conflict row stays green). Commit 13, after it, edits
`buildUnmergedIndex` in the same file; this part does not touch `buildUnmergedIndex`.

**Trace** (apply-merge-to-worktree.ts at the base): `materialiseConflict(ctx, stop: ConflictStop)`
line 392; `ConflictStop` line 382 has `currentIndex: GitIndex` and `rawSparse: SparseMatcher | undefined`
(`loadSparseMatcher`'s result: `undefined` exactly when sparse checkout is off). Its last lines:

```ts
  const unmerged = buildUnmergedIndex(outcomes, conflicts, mergedBlobs, sparse);
  const stated = await withConflictStopStats(ctx, unmerged, currentIndex, materialised);
  return { kind: 'conflict', conflicts, indexEntries: withRetiredSkipped(stated, retirement) };
```

`withConflictStopStats` (src/application/primitives/internal/stat-conflict-index.ts; commit 7 moved
its per-entry rule into `conflictStopStatOf`): a written path → the new entry with the file's stat,
no bit; an unwritten path holding the same content → the prior entry, flags included. Callers of the
conflict arm: `mergeStash` (stash.ts; `stash apply`, `stash pop`, every autostash apply),
src/application/commands/internal/replay-sequence.ts (cherry-pick, revert, every rebase pick, pull
`--rebase`), src/application/commands/internal/rebase-merges-steps.ts (the `rebase -r` merge step).
merge, a merge over a virtual base, pull and octopus stop through `writeConflictingWorkingTree` and
already migrate the bit (`withHandSetFlags`): guards here.

**The fix** (R-1430: a private pure helper of the primitive, applied when sparse checkout is off):

```ts
/** git's merged_entry keeps the skip-worktree bit of the entry a write replaces; sparse patterns decide it otherwise. */
const keepingSkipWorktree = (entries: ReadonlyArray<IndexEntry>, currentIndex: GitIndex): ReadonlyArray<IndexEntry> => {
  const flagged = new Set(currentIndex.entries.filter((e) => e.flags.stage === 0 && e.flags.skipWorktree).map(indexPathKey));
  if (flagged.size === 0) return entries;
  return entries.map((entry) =>
    entry.flags.stage === 0 && flagged.has(indexPathKey(entry)) ? { ...entry, flags: { ...entry.flags, skipWorktree: true } } : entry);
};

// materialiseConflict
  const stated = await withConflictStopStats(ctx, unmerged, currentIndex, materialised);
  const flagged = stop.rawSparse === undefined ? keepingSkipWorktree(stated, currentIndex) : stated;
  return { kind: 'conflict', conflicts, indexEntries: withRetiredSkipped(flagged, retirement) };
```

- Sets the flag only and keeps the stat. It must NOT use `skipWorktreeEntry` (imported in this file
  for `buildUnmergedIndex`), which zeroes the stat: the design's first spike did, and the zeroed
  stat of an unwritten `p` made the autostash apply after `rebase --continue`, `--skip` and
  `--abort` refuse.
- Only the skip-worktree bit is set: git's merged entry carries no assume-unchanged bit (probe: a
  `p` flagged assume-unchanged and skip-worktree reads `S`, not `s`, after the conflicted apply).
- Conflict stages stay unflagged. `indexPathKey` is exported by
  src/domain/git-index/index-path-key.ts (this file imports `escapedPathOf` and `viewOfEscaped` from
  it today: add `indexPathKey` there). The stage test: `entry.flags.stage === 0` (read
  `IndexEntry['flags']` for the field; `STAGE0_FLAGS` is in src/domain/git-index/index.ts).
- `applyMergeToWorktree`, `ApplyMergeResult` and every exported signature keep their shape. Public
  surface: none. No bench row (once per stop, only with sparse off and a flagged entry).

**Unit rows** (apply-merge-to-worktree.test.ts, 4,595 lines, memory adapter; module helpers
`writeBlob` line 46, `treeWith` 53, `indexEntry(path, id, mode?)` 56, `index(entries)` 76, `readWork`
83; inside `describe('Given sparse checkout selects b only')` (line 3811) sit `CONE_CONFIG`,
`A_AND_B`, `configure(ctx, config, patterns)`, `treeOf(ctx, files)` (two-level paths only: `dir/name`)
and `skipped(path, id)`. Hoist `treeOf` and `skipped` to module scope (a pure move, no edit) and add
a new top-level describe right before it, e.g. `Given a skip-worktree entry at a conflict stop`,
paths under `a/` (`a/keep`, `a/p`, `a/q`) so `treeOf` serves; base `{ 'a/keep': 'k\n', 'a/p': 'x\n' }`,
ours changes `a/keep`, theirs changes `a/keep` and `a/p`):

1. Given a flagged `a/p` the incoming side changes and a conflict on `a/keep`, sparse checkout off,
   When `applyMergeToWorktree` stops, Then the stage-0 `a/p` in `indexEntries` has `skipWorktree`
   true and a non-zero `fileSize` (the stat of the file it wrote) (RED: no bit).
2. Given a flagged `a/q` the merge leaves alone, Then `a/q` is the prior entry, stat and flag
   included (GUARD: `withConflictStopStats` keeps it).
3. Given the conflicted path `a/keep` itself flagged, Then its stages 1 to 3 carry no `skipWorktree`
   (GUARD; kills a mutant that drops the stage test).
4. Given sparse checkout on (`configure(ctx, CONE_CONFIG, A_AND_B)`) and a hand-set bit on `a/p`
   inside the patterns, Then `a/p` has no `skipWorktree` (GUARD; kills the `rawSparse` mutant).
5. Given no flagged entry, Then `indexEntries` equals the same stop's entries computed with the
   bit-free index (GUARD: the empty-set early return).

Each asserts flags and stat fields, never call counts.

**Interop rows (44)**, entries added to the harness; seed `keep` = "k\n", `p` = "x\n" committed
(design "The two bit folds' rows"), `merge.conflictStyle` left at git's default (`merge`). Every
row: `setAside: []`, `p` (where written) = `plain y\n` unless listed, `tags` as listed.

Stash conflict stop (`STASH`, expected `[1, 'conflict']`; `stash pop` keeps the stash in both),
`conflict_stash` = `keep` = "k stash\n", `p` = "y\n", stash push, `keep` = "k main\n", commit:

| cell | commands | afterCopy | tags | red |
|---|---|---|---|---|
| `p` absent | `conflict_stash`; skip-worktree `p`; remove | — | p S | yes |
| `p` present clean | `conflict_stash` | skip-worktree `p` | p S | yes |
| `p` and an unchanged skipped `q` | commit `q` = "x\n" first; `conflict_stash`; skip-worktree `p q`; remove both | — | p S, q S (q absent) | yes |
| `q` alone | commit `q`; `keep` = "k stash\n", stash push; `keep` = "k main\n", commit; skip-worktree `q`; remove | — | q S | no |
| `keep` skipped, absent | `conflict_stash`; skip-worktree `keep`; remove | — | keep M | no |
| `keep` skipped, present | `conflict_stash` | skip-worktree `keep` | keep M | no |
| cone, "s/p" outside | base `keep`, "s/p" = "x\n"; `keep` = "k stash\n", "s/p" = "y\n", stash push; `keep` = "k main\n", commit; `sparse-checkout set --cone other` | — | s/p S | no |
| non-cone, outside | same; `sparse-checkout set --no-cone /keep` | — | s/p S | no |
| cone, hand-set bit inside | commit `other/o`; `conflict_stash`; `sparse-checkout set --cone other`; skip-worktree `p`; remove | — | p H | no |
| non-cone, hand-set bit inside | `conflict_stash`; `sparse-checkout set --no-cone /keep /p`; skip-worktree `p`; remove | — | p H | no |
| `p` present with an edit | `conflict_stash`; skip-worktree `p`; `p` = "local\n" | — | p S | no (expected `[128, { code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'], localChanges: ['p'], untracked: [] }]`) |
| `p` absent, also assume-unchanged | `conflict_stash`; `update-index --assume-unchanged p`, then `--skip-worktree p`; remove | — | p S | yes |
| `p` present clean, also assume-unchanged | `conflict_stash` | `update-index --assume-unchanged p`, then `--skip-worktree p` | p S | yes |

(26 rows, 10 red.)

Replay consumers (9; expected `[1, 'conflict']`; pull rows use `pullState` and the remote shape of
commit 9's first part on the checked-out branch b: `branch.<b>.remote origin` and `branch.<b>.merge`
as named below, the bare clone made after every branch exists):

| consumer | seed after the base | git | tsgit | p | red |
|---|---|---|---|---|---|
| cherry-pick | `side` = keep "k side", `p` = "y\n"; main = keep "k main"; skip-worktree `p`, remove | `cherry-pick side` | `repo.cherryPick.run({ commits: ['side'] })` | y | yes |
| revert | commit `c` (keep "k2", `p` = "y\n"); commit `d` (keep "k3"); skip-worktree `p`, remove | `revert --no-edit HEAD~1` | `repo.revert.run({ commits: ['HEAD~1'] })` | x | yes |
| rebase, the pick changes `p` | `topic` = keep "k t", `p` = "y\n"; main = keep "k main"; on topic; skip-worktree `p`, remove | `rebase main` | `repo.rebase.run({ upstream: 'main' })` | y | yes |
| `rebase -r` at a pick | same seed | `rebase -r main` | `repo.rebase.run({ upstream: 'main', rebaseMerges: true })` | y | yes |
| `rebase -r` at a merge | `side` = keep "k side", `p` = "y\n"; `topic` from main: commit `q` = "q\n", `merge --no-ff --no-edit side`; main = keep "k main"; on topic; skip-worktree `p`, remove | `rebase -r main` | same as above | y | yes |
| pull `--rebase` | the `rebase` seed; remote with `branch.topic.merge refs/heads/main` | prefix + `pull --rebase` | `repo.pull({ rebase: true })` → `.rebase.kind` | y | yes |
| merge (guard) | the cherry-pick seed | `merge --no-edit side` | `repo.merge.run({ rev: 'side' })` | y | no |
| merge over a virtual base (guard) | `side`: commit `s` = "s1\n"; main: commit `m` = "m1\n"; on side `merge --no-edit main`; on main `merge --no-edit side^1`; side: keep "k side", `p` = "y\n"; main: keep "k main"; skip-worktree `p`, remove | `merge --no-edit side` | `repo.merge.run({ rev: 'side' })` | y | no |
| pull merging (guard) | the cherry-pick seed; remote with `branch.main.merge refs/heads/side` | prefix + `pull --no-rebase --no-edit` | `repo.pull({ rebase: false })` → `.merge.kind` | y | no |

Every replay row's tags: p S, keep stages 1 to 3 (`M`). Probed while planning (git 2.56.1): the four
predicted cells (`rebase -r` at a pick, pull `--rebase`, the virtual base, pull merging) all leave
`S p` with `p` = "y" written; the virtual-base seed has 2 merge bases.

Autostash conflict stop (7; expected `[0, <kind>]`; stash list `stash@{0}: autostash`; `keep`
stages 1 to 3; tags p S). Seed: base also holds `c` = "c\n"; variant plain: `u` = keep "k u",
main = commit `o` = "o\n"; variant conflict: `u` = keep "k u" and `c` = "theirs\n", main = `c` =
"ours\n"; then on main `p` = "y\n", add, skip-worktree `p`, remove `p`, `keep` = "k local\n" unstaged:

| consumer | variant | stop in the peer | git | tsgit kind |
|---|---|---|---|---|
| `merge --autostash` | plain | — | `merge --no-edit --autostash u` | `merge` |
| `rebase --autostash` | plain | — | `rebase --autostash u` | `rebased` |
| `rebase -i --autostash` | plain | — | `-c sequence.editor=true rebase -i --autostash u` (tsgit picks `o`) | `rebased` |
| pull merging | plain + remote (`branch.main.merge refs/heads/u`) | — | prefix + `pull --autostash --no-rebase --no-edit` | `merge` |
| pull rebasing | plain + remote | — | prefix + `pull --rebase --autostash` | `rebased` |
| `rebase --continue` | conflict | `rebase --autostash u` rc 1; `c` = "resolved\n", add | `-c core.editor=true rebase --continue` | `rebased` |
| `rebase --skip` | conflict | `rebase --autostash u` rc 1 | `rebase --skip` | `rebased` |

After the stat fold (2; conflict variant; stop: `merge --no-edit --autostash u` rc 1, `c` =
"resolved\n", add): `commit -q -m merged` / `repo.commit({ message: 'merged' })` and
`-c core.editor=true merge --continue` / `repo.merge.continue()`, both `[0, 'committed']`, stash
list `stash@{0}: autostash`, tags p S. Red today only through this commit (commit 8 already made the
apply reach the conflict).

All 7 + 2 are red (tsgit `H p`). Probed while planning: `rebase -i --autostash` and both pulls
leave `S p`, `p` = "y", `stash@{0}: autostash`, rc 0. Total red: 10 + 6 + 9 = 25; GUARDs 19.

### TDD steps

1. RED (unit row 1): `skipWorktree` false on the written stage-0 entry. GUARD rows 2 to 5.
2. RED (interop): add the 44 entries; run: the 25 rows fail on the tag of `p` (`H` where git has
   `S`), nothing else; the 19 GUARDs pass. The commits 9 to 12 rows were not spiked on a source that
   holds commit 5 (the start refresh): a red for another reason is a blocker, not a reorder.
3. GREEN: `keepingSkipWorktree` and its call. Rerun: every row of the file green (the 36 `--index`
   rows included).
4. GUARD: the replay and stash suites — test/unit/application/commands/stash*.test.ts,
   cherry-pick.test.ts, revert.test.ts, rebase*.test.ts, test/unit/application/commands/internal/replay-sequence.test.ts,
   test/unit/application/primitives/internal/stat-conflict-index.test.ts, and the interop files
   test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts and
   test/integration/merge-conflict-stop-stat-interop.test.ts.
5. REFACTOR: none expected.

### Gate

```bash
npx vitest run test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/apply-merge-to-worktree.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/check-out-skipped-changes-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/apply-merge-to-worktree.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/integration/check-out-skipped-changes-interop.test.ts
npx vitest run test/unit/application/commands/ test/unit/application/primitives/ test/integration/merge-conflict-over-ignored-directory-replays-interop.test.ts test/integration/merge-conflict-stop-stat-interop.test.ts
```

### Commit

`fix(merge): keep the skip-worktree bit at a replayed conflict stop, as git does`

## Part C13.1 — keep the held entry of an unchanged path a checkout-family writer flags out

### Context

First of the two parts of design commit 13 (R-1473 edge T, R-1478). This part adds the shared
rule and wires the writer that checkout, `reset --hard`, a fast-forward or clean merge, pull,
`stash push`, `apply` and `pop`, rebase, a clean cherry-pick and revert all reach. Commit C13.2
wires the cherry-pick conflict stop. Split because the commit edits 11 files; this part holds
the rule and 10 of the 11 red rows, so it lands the design's message (shortened to fit 100
characters).

Files (6):

- `src/domain/git-index/index-entry.ts` — `SkipWorktreeTarget`, `flaggedOutEntry`.
- `test/unit/domain/git-index/index-entry.test.ts` — unit rows.
- `src/application/primitives/internal/flag-out.ts` — new, `flagOutAgainst`.
- `test/unit/application/primitives/internal/flag-out.test.ts` — new, unit row.
- `src/application/primitives/materialize-tree.ts` — the writer.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — 13 rows added (file created
  by commit 5k, extended by 5l, 5m, 5n, 5o).

**git's rule** (design "The folded writer flag-out"): `unpack_trees` keeps the cache entry of a
path whose target id and mode equal the index entry's, and `apply_sparse_checkout` sets the
skip-worktree bit on it. Its other bits (assume-unchanged, intent-to-add) and its stat data stay.
A path the command changes gets a fresh entry from the tree: the bit set, every stat field zero.

**What earlier commits leave (assumed, not visible to this planner):**

- Commit 5k added to src/domain/git-index/index-entry.ts:
  `export const withSkipWorktree = (entry: IndexEntry): IndexEntry => entry.flags.skipWorktree ? entry : { ...entry, flags: { ...entry.flags, skipWorktree: true } };`
  (design "The folded flag-out bits"). If it is absent or named otherwise, stop: blocker.
  materialize-tree.ts still has its own PRIVATE `withSkipWorktree` (line 257 at the base,
  used by `pickEntry`): this part does not import the domain one there, so no name clash.
- Commit 5k created the flag-out interop file with: its `@proves` header; seed builders as
  qseed.sh builds them; a cell runner (copy a seed for both tools, wait one second, refresh
  both with real git `update-index -q --refresh`, run a `prepare(dir)` in both, run git in
  the peer and tsgit in ours, return exit code and outcome); a state reader (every work-tree
  path with `D` lines for empty directories, `git ls-files -s -v`, the stat observables, the
  raw `ce_flags`, refs, state files, the sparse files). This plan calls them `seedRepo`,
  `runCell` and `flagOutState`: use the names 5k gave them (read the file's first 150 lines).
  If the runner cannot run tsgit under a fixed clock (5k's verbs write no commit), add an
  optional clock argument as `runTsgit` in test/integration/rename-twin-fixtures.ts does
  (`vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(EPOCH * 1000)`, `EPOCH` from
  test/integration/virtual-base-fixtures.ts) and run git with `MERGE_ENV` (same module), so
  the commits and stashes both tools write carry one date.
- Commit 8 keeps the stat data at a merge conflict stop (`withConflictStopStatData`); commit 12
  added the private `keepingSkipWorktree` in apply-merge-to-worktree.ts (sparse checkout off
  only). This part edits neither.

**The domain change** (index-entry.ts, `skipWorktreeEntry` at line 144 at the base):

```ts
/** A tree path a writer flags out: where it lives, its blob and its mode. */
export type SkipWorktreeTarget = IndexPath & { readonly id: ObjectId; readonly mode: FileMode };

export const skipWorktreeEntry = (entry: SkipWorktreeTarget): IndexEntry => ({ …unchanged… });

/** git keeps the cache entry of a path the operation leaves unchanged and sets its bit; a changed path gets a fresh one. */
export const flaggedOutEntry = (held: IndexEntry | undefined, target: SkipWorktreeTarget): IndexEntry =>
  held !== undefined && held.id === target.id && held.mode === target.mode
    ? withSkipWorktree(held)
    : skipWorktreeEntry(target);
```

Public surface: internal. `flaggedOutEntry` and `SkipWorktreeTarget` are NOT added to the
domain barrel src/domain/git-index/index.ts and not to the package exports; importers take them
from domain/git-index/index-entry.js directly (as read-gitattributes.ts imports `IndexEntry`).
No reports/api.json, errors page or facade change.

**The helper** (new flag-out.ts, beside the other primitives internals):

```ts
import { flaggedOutEntry, type GitIndex, type IndexEntry, type SkipWorktreeTarget } from '../../../domain/git-index/index-entry.js';
import { type IndexPathKey, indexPathKey } from '../../../domain/git-index/index-path-key.js';

const stageZeroByPath = (index: GitIndex): ReadonlyMap<IndexPathKey, IndexEntry> =>
  new Map(index.entries.filter((entry) => entry.flags.stage === 0).map((entry) => [indexPathKey(entry), entry]));

/** The flag-out rule against the index a writer started from; its stage-0 entries are keyed on the first flag-out. */
export const flagOutAgainst = (current: GitIndex): ((target: SkipWorktreeTarget) => IndexEntry) => {
  let held: ReadonlyMap<IndexPathKey, IndexEntry> | undefined;
  return (target) => {
    held ??= stageZeroByPath(current);
    return flaggedOutEntry(held.get(indexPathKey(target)), target);
  };
};
```

The map is built once per writer call and only when one entry is flagged out (the design's cost
note). `GitIndex` type lives in index-entry.ts too (line 81).

**The writer** — `assembleIndexEntries(result, opts, plan, carried)` (materialize-tree.ts line 1116
at the base). Today line 1130:
`return sortIndexEntries([...inScope, ...carried, ...plan.excluded.map(skipWorktreeEntry)]);`
Target: `...plan.excluded.map(flagOutAgainst(opts.currentIndex))`. Drop `skipWorktreeEntry` from
the line-30 import (`import { type GitIndex, type IndexEntry, skipWorktreeEntry } from
'../../domain/git-index/index.js'`): it has no other use in the file. Import `flagOutAgainst`
from ./internal/flag-out.js. The existing `// Stryker disable next-line` comment above the
early return (line 1128) stays as it is. `opts` here is the carry's options: its
`currentIndex` lacks only the carried and dropped entries, and a flagged-out mover is neither
(it fails `isKept`), so its held entry is found. For `reset --hard` (no `headTree`) the index is
whole. The comment above (lines 1126-1127, "append one synthesised skip-worktree entry per
excluded target path") becomes: an unchanged excluded path keeps the entry the index held, a
changed one gets a fresh skip-worktree entry.

**Unit suites:**

- test/unit/domain/git-index/index-entry.test.ts: add `describe('flaggedOutEntry')` after
  `describe('skipWorktreeEntry')` (line 218). Imports at lines 4-10 from
  ../../../../src/domain/git-index/index-entry.js; build entries by hand (`FILE_MODE` and
  `FilePath` at line 12). A held entry: stat fields non-zero (`ctimeSeconds: 11`, …,
  `fileSize: 3`), `flags: { ...STAGE0_FLAGS, assumeValid: true }`, `id` A, `mode` REGULAR.
- flag-out.test.ts: memory-free, pure (no context needed): `index = { version: 2, entries,
  extensions: [], trailerSha: new Uint8Array(0) }`.

**Interop rows** (13 here, 1 in C13.2). The `l` seed, built once with real git as `lseed.sh`
builds it, identity from `IDENTITY_CONFIG` (test/integration/merge-twin-fixtures.ts) in place of
the probe's `a`:

```
git init -q . ; keep="k\n"; dir/d="d\n"; other/o2="o2\n"; git add . ; git commit -qm base
git branch cf ; keep="m\n"; git commit -qam m                       # main
git checkout -qb ff ; dir/d="d2\n"; git commit -qam ff ; git checkout -q main
git checkout -q cf ; keep="c\n"; git commit -qam c ; git checkout -q main
git checkout -qb ffo ; other/o2="o3\n"; git commit -qam ffo ; git checkout -q main
git config core.sparseCheckout true
```

`prepare` (both copies, after the runner's refresh): `git update-index --assume-unchanged
other/o2`; write `.git/info/sparse-checkout` = `/*\n!/*/\n/dir/\n`; `git config
core.sparseCheckoutCone true`; for the three stash rows also `keep` = `e\n`. git runs with `-c
merge.conflictStyle=merge` and `MERGE_ENV`. Rows (typed calls; options types at the base):

| Row | git | tsgit | Verdict (git rc, tsgit) | Red before this part |
|---|---|---|---|---|
| checkout | `checkout -q ff` | `repo.checkout({ rev: 'ff' })` (`CheckoutSwitchOptions`, checkout.ts:96) | 0, `branch: 'refs/heads/ff'` | yes |
| reset --hard | `reset -q --hard HEAD` | `repo.reset({ mode: 'hard', rev: 'HEAD' })` (`ResetOptions`, reset.ts:46) | 0, `mode: 'hard'` | yes |
| fast-forward merge | `merge -q ff` | `repo.merge.run({ rev: 'ff' })` (`MergeRunInput`, merge.ts:167) | 0, `kind: 'fast-forward'` | yes |
| stash push | `stash push -q` | `repo.stash.push({})` (`StashPushInput`, stash.ts:164) | 0, `kind: 'saved'` | yes |
| stash apply | `stash push -q` then `stash apply` | `push({})` then `repo.stash.apply({})` (`StashApplyInput`, stash.ts:1123) | 0, `kind: 'applied'` | yes |
| stash pop | `stash push -q` then `stash pop` | `push({})` then `repo.stash.pop({})` | 0, `kind: 'applied'` | yes |
| rebase | `rebase -q ff` | `repo.rebase.run({ upstream: 'ff' })` (`RebaseRunInput`, rebase.ts:208) | 0, `kind: 'rebased'` | yes |
| clean cherry-pick | `cherry-pick ff` | `repo.cherryPick.run({ commits: ['ff'] })` (`CherryPickRunInput`, cherry-pick.ts:76) | 0, `kind: 'picked'` | yes |
| revert | `revert --no-edit HEAD` | `repo.revert.run({ commits: ['HEAD'] })` (`RevertRunInput`, revert.ts:80) | 0, `kind: 'reverted'` | yes |
| merge conflict stop | `merge cf` | `repo.merge.run({ rev: 'cf' })` | 1, `kind: 'conflict'` | no: GUARD, green since commit 8 (merge's writer is not edited) |
| checkout, changed path | `checkout -q ffo` | `repo.checkout({ rev: 'ffo' })` | 0, `branch: 'refs/heads/ffo'` | no: GUARD, the changed path gets a fresh zeroed `S` entry in both |
| reset --hard, changed path | `reset -q --hard ffo` | `repo.reset({ mode: 'hard', rev: 'ffo' })` | 0, `mode: 'hard'` | no: GUARD, same reason |

12 rows on the `l` seed. Each compares the whole `flagOutState` of both copies and asserts by
name that `git ls-files -v other/o2` reads `s other/o2` in the peer (`S` for the two changed-path
rows), so no row passes with both tools agreeing on a third state. Red reason before this part:
tsgit writes `S other/o2` with every stat field zero where git keeps `s` and the stat data
(probe `l2.base.cmp`: `idx S` / `cZ mZ dZ iZ sZ` against `idx s` / `cn mn dn in sn`).

The 13th row, **pull** (red by trace: tsgit has no local-path transport, so the `l` seed's
`pull self ff` cannot run). It goes through the twin harness's
`runBoth(pair, PULLS[0], row, prepare)` from test/integration/rename-twin-fixtures.ts (`PULLS[0]` = pull merging,
git's pull --no-rebase --no-edit under the harness's insteadOf URL, tsgit
`repo.pull({ rebase: false })` through `backendTransport`; `PullOptions`, pull.ts:60). The
row is a `RenameRow` built by hand: `{ title: 'a pull that flags out an unchanged file', base:
{ 'dir/d': 'd\n', 'other/o2': 'o2\n' }, ours: { keep: 'm\n', 'dir/d': 'd\n', 'other/o2': 'o2\n' },
theirs: { 'dir/d': 'd2\n', 'other/o2': 'o2\n' }, who: 'we rename', exitCode: 0, stages: {} }`
(the build adds `keep` = `keep\n` and z/keep to every commit; `main` changes `keep`, `side`
changes dir/d: a clean true merge, which reaches `attemptNonConflictTree` →
`materializeTreeJudging` → `assembleIndexEntries`, the same call site as the `l` seed's
fast-forward pull). `prepare(dir)`: `git update-index -q --refresh`; `git update-index
--assume-unchanged other/o2`; `git config core.sparseCheckout true`; `git config
core.sparseCheckoutCone true`; `.git/info/sparse-checkout` = `/*\n!/*/\n/dir/\n`. Expected:
`[result.exitCode, result.outcome]` = `[0, 'merge']`; `pullState(ours)` equals
`pullState(peer)`; `flagOutState(ours)` equals `flagOutState(peer)`; `git ls-files -v` reads
`s other/o2` and `S z/keep` in the peer. Red before this part on the stat data and the
assume-unchanged bit of other/o2 and the stat data of z/keep (both zeroed by
`skipWorktreeEntry`). Its title says it is the pull row.

Row arrays: `flatMap` and `filter`, no `describe.skipIf(...).each`; nothing POSIX-only here.
Titles: `describe('Given the l seed with other/o2 clean, assume-unchanged and outside the
patterns, When <row> runs')` > `it("Then the files, the index flags, the stat data and the verdict match git's")`,
`const sut = runCell;` (the 2-level shortcut, one expectation per When).

### TDD steps

One RED per function; run each red before writing its code.

1. RED (`flaggedOutEntry`, index-entry.test.ts), all failing because index-entry.js exports no
   `flaggedOutEntry` (TypeError: not a function):
   - Given a held entry with assume-unchanged and stat data and a target with the same id and
     mode, When it is flagged out, Then the result equals the held entry with only
     `skipWorktree: true` (`toEqual({ ...held, flags: { ...held.flags, skipWorktree: true } })`).
   - Given the same held entry and a target with another id, Then the result equals
     `skipWorktreeEntry(target)` (every stat field 0, `assumeValid: false`).
   - Given another mode (EXECUTABLE), Then the same zeroed entry.
   - Given no held entry (`undefined`), Then the same zeroed entry.
2. GREEN: `SkipWorktreeTarget`, `skipWorktreeEntry`'s parameter typed by it, `flaggedOutEntry`.
3. RED (`flagOutAgainst`, flag-out.test.ts), failing because the module does not exist:
   - Given an index with a stage-0 entry at `a` (assume-unchanged, stat data) and a stage-2
     entry at `b` (same id and mode as its target), When `flagOutAgainst(index)` flags the
     targets `a` and `b`, Then `a` keeps its stat data and assume-unchanged bit with the
     skip-worktree bit, and `b` is the zeroed `skipWorktreeEntry` (only stage 0 donates).
4. GREEN: `flag-out.ts`.
5. RED (interop): add the 13 rows and run the file filtered to them
   (`-t 'flags out'` or the titles you gave). The 10 red rows fail on `flagOutState`
   (`S`/zero stat against `s`/kept stat); the 3 GUARD rows pass. If a GUARD fails, or a red
   row fails for another reason (a verdict, a file), stop: blocker.
6. GREEN: `assembleIndexEntries` maps `plan.excluded` through `flagOutAgainst(opts.currentIndex)`.
   Rerun: all 13 green; rerun the whole flag-out file and
   test/unit/application/primitives/materialize-tree.test.ts (its row "Given a sparse matcher
   excluding one target path", line 1396, stays green: `EMPTY_INDEX` holds no donor).
7. GUARD: the commit-12 rows of test/integration/check-out-skipped-changes-interop.test.ts and
   the 5k-5o rows of the flag-out file stay green (`keepingSkipWorktree` runs only with sparse
   checkout off; this rule only touches paths the patterns exclude: the two never meet one
   entry). A red there is a blocker, not a fix.
8. REFACTOR: the comment above the excluded-entries line; functions under 20 lines.

### Gate

```bash
npx vitest run test/unit/domain/git-index/index-entry.test.ts test/unit/application/primitives/internal/flag-out.test.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/git-index/index-entry.ts src/application/primitives/internal/flag-out.ts src/application/primitives/materialize-tree.ts test/unit/domain/git-index/index-entry.test.ts test/unit/application/primitives/internal/flag-out.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/domain/git-index/index-entry.ts src/application/primitives/internal/flag-out.ts src/application/primitives/materialize-tree.ts test/unit/domain/git-index/index-entry.test.ts test/unit/application/primitives/internal/flag-out.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/primitives/ test/unit/application/commands/checkout.test.ts test/unit/application/commands/reset.test.ts test/integration/check-out-skipped-changes-interop.test.ts
```

### Commit

`fix(checkout): keep the flags and stat data of an unchanged entry a writer flags out, as git does`

## Part C13.2 — keep the held entry of an unchanged path a cherry-pick conflict stop flags out

### Context

Second part of design commit 13. The replay conflict stop (cherry-pick, revert, the rebase picks,
`stash apply`) flags out an excluded path twice: `buildUnmergedIndex` and `withRetiredSkipped`.
Both take the rule commit C13.1 added. Lands its own commit (the commit's eleventh red row).

Files (6):

- `src/application/primitives/apply-merge-to-worktree.ts` — `buildUnmergedIndex`, its call.
- `test/unit/application/primitives/apply-merge-to-worktree.test.ts` — unit rows.
- `src/application/primitives/internal/sparse-movers.ts` — `withRetiredSkipped`.
- `test/unit/application/primitives/internal/sparse-movers.test.ts` — unit row.
- `test/unit/application/primitives/materialize-tree.test.ts` — the writer row the design lists
  for `materializeTree` (GUARD: C13.1 already made it true; it sits here because C13.1 was at
  the 6-file ceiling).
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — 1 row added (the stopped
  cherry-pick), same seed, `prepare` and runner as C13.1.

**The source today:**

- `buildUnmergedIndex(outcomes, conflicts, merged, sparse)` (apply-merge-to-worktree.ts line 296,
  private): `stage0 = [...blobBackedEntries(outcomes), ...merged].map((entry) =>
  isExcluded(sparse, escapedPathOf(entry)) ? skipWorktreeEntry(entry) : entry)`. Called at line
  408 in `materialiseConflict`, beside `currentIndex` (destructured from `stop` at line 393).
- Then `withConflictStopStats(ctx, unmerged, currentIndex, materialised)`
  (internal/stat-conflict-index.ts; after commit 7 it delegates to `conflictStopStatOf`) puts
  back the prior stage-0 entry of an unchanged, unwritten path, flags and all, EXCEPT for a lossy
  path (`isLossy(entry)` returns the entry as built). So for a plain path the zeroed entry of
  `buildUnmergedIndex` is replaced by the prior entry, and the defect shows only through
  `withRetiredSkipped`; for a lossy path it shows through `buildUnmergedIndex` (a lossy entry is
  never a retirement candidate: `moverCandidates` skips `isLossy`).
- `withRetiredSkipped(entries, retirement)` (sparse-movers.ts line 141, exported, internal):
  `entries.map((entry) => entry.flags.stage === 0 && retirement.retired.has(indexPathKey(entry)) ? skipWorktreeEntry(entry) : entry)`.
  One caller: apply-merge-to-worktree.ts line 410. (merge-worktree-write.ts imports from
  sparse-movers.js too: check with `grep -rn withRetiredSkipped src` and pass its
  `currentIndex` the same way if it calls it.)
- Commit 12's `keepingSkipWorktree` also sits in `materialiseConflict`; it runs only when
  sparse checkout is off. Leave it alone.

**The change:**

- `buildUnmergedIndex(outcomes, conflicts, merged, sparse, currentIndex: GitIndex)`:
  `const flagOut = flagOutAgainst(currentIndex);` then `isExcluded(…) ? flagOut(entry) : entry`.
  The call at line 408 passes `currentIndex`.
- `withRetiredSkipped(entries, retirement, currentIndex: GitIndex)`: same, through
  `flagOutAgainst(currentIndex)`; the call at line 410 passes `currentIndex`.
- Drop `skipWorktreeEntry` from both files' imports when unused (apply-merge-to-worktree.ts
  line 23; sparse-movers.ts lines 2-6). Internal signatures only: not in reports/api.json.

**Unit suites:**

- apply-merge-to-worktree.test.ts, `describe('Given sparse checkout selects b only')` (line 3811:
  helpers `configure`, `treeOf`, `skipped`, `exists`, `entryOf`; `CONE_CONFIG`, `B_ONLY`) for the
  plain row; the non-cone describe near line 4515 (`NON_CONE_CONFIG`, patterns `*\n!sub/\n`) for
  the lossy row, with a raw name built as line 3783 does (`treeEntry(reg, Uint8Array.of(0xff),
  id)` under a `sub` tree; the index entry `{ ...indexEntry('sub/\uFFFD', id), pathBytes:
  Uint8Array.of(...encode('sub/'), 0xff) }` as line 2539 builds one).
- sparse-movers.test.ts, `describe('withRetiredSkipped')` (line 493; `sut = withRetiredSkipped`,
  `entryOf(path, id, extra)` line 42, `indexOf(entries)` line 59). Its existing row passes a
  third argument from now on: `indexOf([retired, kept, staged])`.
- materialize-tree.test.ts: beside the row at line 1396 ("Given a sparse matcher excluding one
  target path"), with `writeNestedTree`, `writeBlob`, `makeIndexEntry` (line 38).

**The interop row:** `cherry-pick` stopping on `keep`: git `cherry-pick cf`, tsgit
`repo.cherryPick.run({ commits: ['cf'] })`; verdict `[1, 'conflict']`; `flagOutState` equal and
`s other/o2` asserted by name. Red before this part: `S other/o2`, stat zero (probe
`l2.base.cmp`, `l_au__cpick`).

### TDD steps

1. RED (`withRetiredSkipped`, sparse-movers.test.ts): "Given a retired path whose held entry
   carries assume-unchanged and stat data, When the entries are marked against the index that
   holds it" > "Then that entry keeps its stat data and assume-unchanged bit and gains the
   skip-worktree bit" — fails today: the entry comes back with every stat field 0 and
   `assumeValid: false` (`skipWorktreeEntry`). Pass `indexOf([...])` as a third argument (a type
   error under `check:types` until GREEN; the vitest run fails on the values).
2. RED (through `applyMergeToWorktree`, plain path): "Given cone b only, a clean a/f outside the
   cone whose index entry carries assume-unchanged and stat data, and a conflict on b/f" >
   "When the merge is applied" > "Then a/f's entry keeps its stat data and assume-unchanged bit
   and is skip-worktree" — fails the same way (via `withRetiredSkipped`).
3. GREEN 1: `withRetiredSkipped` takes `currentIndex`; the call passes it. Steps 1-2 pass.
4. RED (through `applyMergeToWorktree`, lossy path): "Given non-cone patterns excluding sub/, an
   unchanged lossy-named sub/<0xff> whose entry carries assume-unchanged and stat data, and a
   conflict on a path in the patterns" > "Then that entry keeps its stat data and
   assume-unchanged bit and is skip-worktree" — fails after GREEN 1: `buildUnmergedIndex` still
   builds a zeroed entry and `withConflictStopStats` leaves lossy entries as built.
5. GREEN 2: `buildUnmergedIndex` takes `currentIndex`. Step 4 passes.
6. RED (interop): add the cherry-pick stop row; it was red before GREEN 1 — write it with step 1
   and run it red then; it turns green at GREEN 1.
7. GUARD (materialize-tree.test.ts): "Given a sparse matcher excluding docs/b.txt and an index
   entry for it with the same blob, assume-unchanged and stat data, When materializeTree runs"
   > "Then that entry keeps both and is skip-worktree" — passes since C13.1. Write it with step
   1; if it fails, stop: blocker.
8. GUARD: the commit-12 conflict-stop rows of check-out-skipped-changes-interop.test.ts and every
   `apply-merge-to-worktree*.test.ts` and `sparse-movers.test.ts` row stay green.

### Gate

```bash
npx vitest run test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/internal/sparse-movers.test.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/apply-merge-to-worktree.ts src/application/primitives/internal/sparse-movers.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/internal/sparse-movers.test.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/apply-merge-to-worktree.ts src/application/primitives/internal/sparse-movers.ts test/unit/application/primitives/apply-merge-to-worktree.test.ts test/unit/application/primitives/internal/sparse-movers.test.ts test/unit/application/primitives/materialize-tree.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npx vitest run test/unit/application/primitives/ test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/stash.test.ts test/integration/check-out-skipped-changes-interop.test.ts
```

### Commit

`fix(cherry-pick): keep the flags and stat data of an entry a conflict stop flags out, as git does`

## Part C14.1 — read a skip-worktree .gitignore absent from the work tree from the index

### Context

First part of design commit 14 (R-1473 edge U, R-1475, R-1476, R-1477). git reads a
.gitignore from disk; only when the file cannot be opened does it look the path up in the
index, and only a stage-0 entry carrying the skip-worktree bit gives the rules of its blob. An
absent file without the bit gives no rules. This part changes the reader for every command
(the index read lazily); commit C14.2 makes the callers that already hold the index pass it.
Split because the commit edits 10 files; every red row lands here.

Files (6):

- `src/application/primitives/internal/read-gitignore.ts` — `skippedGitignoreIds`,
  `readSkippedGitignoreIds`, `readGitignoreBlob`.
- `src/application/primitives/internal/ignore-evaluator.ts` — the fallback and the optional
  `index` on `buildIgnoreEvaluator`, `createIgnoreSession`, `buildRepoIgnorePredicate`.
- `test/unit/application/commands/internal/read-gitignore.test.ts` — unit rows (the existing
  eponymous suite of the reader; it imports the deprecated shim, so import the new symbols from
  src/application/primitives/internal/read-gitignore.js).
- `test/unit/application/commands/internal/build-ignore-evaluator.test.ts` — unit rows (the
  existing evaluator suite; it already imports `createIgnoreSession` from the primitives module).
- `test/integration/skip-worktree-gitignore-interop.test.ts` — new, 40 rows (8 red).
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — the 2 held cone `trackedign`
  rows (red).

**The source today:**

- read-gitignore.ts: `readGitignore(ctx, dir: FilePath | '', options: IgnoreParseOptions = {})`
  (line 19) → `loadAndParse` → `loadCappedUtf8(ctx, path, MAX_GITIGNORE_BYTES,
  gitignoreFileTooLarge)` (read-capped-file.ts line 42: `undefined` when absent, not a file, or a
  symlink; throws above the cap). `type IgnoreParseOptions = { readonly caseFold?: boolean }`
  (line 12, private: export it).
- ignore-evaluator.ts: `buildIgnoreEvaluator(ctx, standard?)` (line 49) reads the root eagerly
  (line 55) and `loadDirRules = (dir) => readGitignore(ctx, dir, { caseFold })` (line 57);
  `createIgnoreSession(ctx, standard?)` (line 120); `buildRepoIgnorePredicate(ctx)` (line 146).
- Callers, all unchanged in this part (they get the lazy read): status.ts:550, stash.ts:705,
  add.ts:255 and :1838 (`buildRepoIgnorePredicate(ctx)`), is-ignored.ts:144
  (`createIgnoreSession(ctx, standard)`), occupant-clash.ts:70 (`createIgnoredProbe`, lazy
  `buildRepoIgnorePredicate`, used by checkout's and merge's clash checks and R-1403's writer
  judge), and commit 5m's `cleanSparseDirectories` (apply-sparse-checkout.ts; assumed to call
  `createIgnoreSession(ctx)` after `lock.commit(…)`, with the committed entries in hand — the
  design's "The folded directory cleanup"). The deprecated shims
  src/application/commands/internal/read-gitignore.ts and build-ignore-evaluator.ts are not
  touched.
- Patterns to copy: read-gitattributes.ts `readIndexAttributeBlobs` (line 334: `readRawIndex`,
  tolerate `FILE_NOT_FOUND`, `INVALID_INDEX_HEADER`, `INVALID_INDEX_ENTRY`; the same three-code
  set is already copied in rm.ts, mv.ts, add.ts and fsck, so a local copy follows the house
  pattern), `buildCheckinAttributeProvider` (line 358: `lazily` from ./lazily.js, the index from
  the caller or read on first use), `assertDeclaredSizeWithinCap` (line 67:
  `readDeclaredObjectHeader` from ../read-object.js before `readBlob` from ../read-blob.js),
  `undefinedWhenBlobAbsent` (./absent-blob.js: `OBJECT_NOT_FOUND`, `UNEXPECTED_OBJECT_TYPE` → no
  rules).

**The change:**

```ts
// read-gitignore.ts
const GITIGNORE_FILE = '.gitignore';
const isGitignorePath = (path: string): boolean => path === GITIGNORE_FILE || path.endsWith(`/${GITIGNORE_FILE}`);

/** The ids of the stage-0 .gitignore entries that carry the skip-worktree bit, by path. */
export const skippedGitignoreIds = (entries: ReadonlyArray<IndexEntry>): ReadonlyMap<string, ObjectId> =>
  new Map(entries
    .filter((e) => e.flags.stage === 0 && e.flags.skipWorktree && e.mode !== FILE_MODE.GITLINK && isGitignorePath(e.path))
    .map((e) => [e.path, e.id]));

/** The same, from the index on disk; no index yet gives none. */
export const readSkippedGitignoreIds = async (ctx: Context): Promise<ReadonlyMap<string, ObjectId>> => …;

/** A .gitignore blob read from the object store, capped as the file is, parsed as the file is. */
export const readGitignoreBlob = (ctx: Context, id: ObjectId, options: IgnoreParseOptions): Promise<IgnoreRuleset | undefined> =>
  undefinedWhenBlobAbsent(async () => {
    const { declaredSize } = await readDeclaredObjectHeader(ctx, id);
    if (declaredSize > MAX_GITIGNORE_BYTES) throw gitignoreFileTooLarge(GITIGNORE_FILE as FilePath, declaredSize, MAX_GITIGNORE_BYTES);
    return parseGitignore(decode((await readBlob(ctx, id)).content), options);
  });

// ignore-evaluator.ts
type IndexEntries = { readonly entries: ReadonlyArray<IndexEntry> };
export const buildIgnoreEvaluator = async (ctx, standard?: StandardExcludes, index?: IndexEntries) => {
  const { caseFold, levels } = standard ?? (await readStandardExcludes(ctx));
  const skipped = lazily(() => index === undefined ? readSkippedGitignoreIds(ctx) : Promise.resolve(skippedGitignoreIds(index.entries)));
  const loadDirRules = async (dir: FilePath | '') =>
    (await readGitignore(ctx, dir, { caseFold })) ?? (await fromIndex(ctx, skipped, dir, caseFold));
  const root = await loadDirRules('');
  …
};
```

`fromIndex` looks up `dir === '' ? '.gitignore' : `${dir}/.gitignore`` in the skipped map and
reads the blob with `readGitignoreBlob`, else `undefined`. Keep each function under 20 lines.
`createIgnoreSession(ctx, standard?, index?)` and `buildRepoIgnorePredicate(ctx, index?)` pass
it on. The disk is read first, once per directory as today; the index is read only when a
.gitignore is absent, once per session. No matcher, parser or rule order change; no property
sibling (the change picks a source of bytes, it parses nothing new). Public surface: internal
(none of these is in reports/api.json or a barrel); no error code, no type in the package.

**Interop file** (new). Header:

```
/**
 * Cross-tool interop — a .gitignore flagged skip-worktree and absent from the work tree gives
 * its rules from the index, for every command that reads ignore rules: the reporting commands
 * and the judges that overwrite or remove ignored files alike.
 *
 * @proves
 *   surface:        status, isIgnored, add, stash, checkout, merge
 *   bucket:         cross-tool-interop
 *   unique:         a skip-worktree .gitignore absent from the work tree is read from the index by every command, as git does
 *   interopSurface: status
 */
```

Seed `u`, built once with real git (identity `IDENTITY_CONFIG`, dates `MERGE_ENV`) in a
`mkdtempSync` directory in `beforeAll`, removed in `afterAll`:

```
git init -q . ; keep="k\n"; other/.gitignore="*.tmp\n"; other/o2="o2\n"; git add . ; git commit -qm base
git checkout -qb occc ; keep="c\n"; other/zd="zd\n"; git add . ; git commit -qm occc ; git checkout -q main
keep="m\n"; git commit -qam m
git checkout -qb occ ; other/z.tmp="T\n"; other/zd="zd\n"; git add -f . ; git commit -qm occ ; git checkout -q main
```

Each row: `makePeerPair(slug)`, `cpSync(seed, dir, { recursive: true })` for the peer and ours,
wait 1.1 s once, `git update-index -q --refresh` in both, then the state in both, then the
untracked files in both: other/z.tmp = `u\n`, other/zd/a.tmp = `a\n`.

| State | Prepare (both copies) |
|---|---|
| `gabs` | `git update-index --skip-worktree other/.gitignore`; remove other/.gitignore |
| `gdel` | remove other/.gitignore |
| `gdiff` | `git update-index --skip-worktree other/.gitignore`; other/.gitignore = `*.log\n` |
| `gsame` | `git update-index --skip-worktree other/.gitignore` |
| `gplain` | nothing |

Commands (git with `-c merge.conflictStyle=merge`, `MERGE_ENV`; tsgit under the fake clock at
`EPOCH * 1000`; options types at the base):

| Command | git | tsgit |
|---|---|---|
| status | `status --porcelain=v1 -uall` | `(await repo.status({})).untracked` (`StatusOptions`, status.ts:150) |
| check-ignore | `check-ignore other/z.tmp other/zd/a.tmp` | `repo.primitives.isIgnored([{ path: 'other/z.tmp' }, { path: 'other/zd/a.tmp' }])` (`IsIgnoredQuery`, is-ignored.ts:37), mapped to `.ignored` |
| add dir | `add other` | `repo.add(['other'], {})` (`AddOptions`, add.ts:149) |
| add path | `add other/z.tmp` | `repo.add(['other/z.tmp'], {})` |
| stash -u | `stash push -q -u` | `repo.stash.push({ includeUntracked: true })` (`StashPushInput`, stash.ts:164) |
| checkout | `checkout -q occ` | `repo.checkout({ rev: 'occ' })` (`CheckoutSwitchOptions`, checkout.ts:96) |
| ff merge | `merge -q occ` | `repo.merge.run({ rev: 'occ' })` (`MergeRunInput`, merge.ts:167) |
| conflicting merge | `merge occc` | `repo.merge.run({ rev: 'occc' })` |

Expected verdicts. "Rules" = `gabs` (after the fix), `gsame`, `gplain`; "no rules on `*.tmp`" =
`gdel`, `gdiff`:

| Command | rules: git rc, tsgit | no rules: git rc, tsgit |
|---|---|---|
| status | 0, `[]` | 0, `['other/z.tmp', 'other/zd/a.tmp']` |
| check-ignore | 0, `[true, true]` | 1, `[false, false]` |
| add dir | 0, `added: []`, `ignored: []` | 0, `added: ['other/z.tmp', 'other/zd/a.tmp']`; `removed: ['other/.gitignore']` for `gdel`, `[]` for `gdiff` |
| add path | 1, `added: []`, `ignored: ['other/z.tmp']` | 0, `added: ['other/z.tmp']` |
| stash -u | 0, `kind: 'no-local-changes'` | 0, `kind: 'saved'` |
| checkout | 0, `branch: 'refs/heads/occ'` | 1, `CHECKOUT_OVERWRITE_DIRTY { localChanges: [], untracked: ['other/z.tmp', 'other/zd'] }` |
| ff merge | 0, `kind: 'fast-forward'` | 1, `WORKING_TREE_DIRTY { localChanges: [], untracked: ['other/z.tmp', 'other/zd'] }` |
| conflicting merge | 1, `kind: 'conflict'`, `conflicts: [{ path: 'keep', type: 'content' }]` | 2, `WORKING_TREE_DIRTY { localChanges: [], untracked: ['other/zd'] }` |

Refusals asserted on `.data` through try/catch. Every row then compares, between the two
copies: `stopState` (test/integration/rename-twin-fixtures.ts: HEAD, stages, every work-tree
file ignored ones included, message, `AUTO_MERGE`, stash list, state files), `git ls-files -s -v`,
`git for-each-ref`, and the stat observables of R-1433's helper (moved to a shared fixture
module by commit 5; find it with `grep -ln 'diff-files' test/integration/*fixtures*.ts`; this
plan calls it `statObservables`). R-249: the returned lists are asserted against git's own
listing rebuilt from its output, never against display text: status → the `?? ` lines of the
porcelain; check-ignore → the stdout lines; add → `git diff --cached --name-only
--diff-filter=A` in the peer for `added`, and the paths git's stderr lists under "The following
paths are ignored" for `ignored`.

The bytes git destroys, asserted exactly so no row passes by both tools keeping them (D-4, the
user ruled to copy git): `gabs` × checkout and × ff merge — other/z.tmp reads `T\n` and
other/zd is a file reading `zd\n` (the `u\n` and `a\n` bytes are gone); `gabs` × conflicting
merge — other/zd is a file reading `zd\n`, other/z.tmp still `u\n`; `gabs` × stash -u — no
stash entry and both untracked files still on disk.

Rows: 5 states × 8 commands = 40, built with `flatMap`, nothing POSIX-only. Titles:
`describe.each(ROWS)('Given other/.gitignore %s, When %s runs', …)` >
`it("Then the verdict, the files, the index and the stat data match git's")`, `const sut = run;`.
Red before this part: the 8 `gabs` rows (tsgit lists, adds, stashes and refuses as if no rule
existed: the probe's `u1.base.out`). Green (GUARD): the 32 others (`gsame` and `gplain` ×
conflicting merge were stat-only differences, fixed by commit 8; the writer rule of commit 1
removes `other/zd/` there).

**The 2 cone rows** in the flag-out file (held by commit 5m): seeds `full` and `wide` (5k's),
state `trackedign` (5m defines it for its 2 non-cone rows: other/.gitignore = `*.tmp\n`, `git
add other/.gitignore`, `git commit -qm gi` with the dated env, then other/z.tmp = `t\n`).
Verbs: `full` × `git sparse-checkout set dir` / `repo.sparseCheckout.set({ patterns: ['dir'] })`
(`SparseCheckoutSetInput`, sparse-checkout.ts:56); `wide` × `.git/info/sparse-checkout` =
`/*\n!/*/\n/dir/\n` then `git sparse-checkout reapply` / `repo.sparseCheckout.reapply({})`
(`SparseCheckoutReapplyInput`, :67). git: rc 0, `other/` removed with `z.tmp` (bytes `t\n` gone),
nothing reported. Assert `existsSync(path.join(ours, 'other'))` is false and the result has no
`untrackedDirectories` field. Red before this part: tsgit keeps other/z.tmp and reports
`untrackedDirectories: ['other']`.

### TDD steps

One RED per function; run each red before its code.

1. RED (`skippedGitignoreIds`, read-gitignore.test.ts), failing because the module exports no
   such function. One row per condition (a `describe.each`): a flagged stage-0
   `other/.gitignore` → included; the flagged root `.gitignore` → included; a flagged nested
   `a/b/.gitignore` → included; an unflagged one → excluded; a flagged stage-2 one → excluded; a
   flagged gitlink at `g/.gitignore` → excluded; a flagged `x/foo.gitignore` → excluded (kills a
   suffix test without the slash); a flagged `other/o2` → excluded.
2. GREEN: `skippedGitignoreIds`.
3. RED (`readGitignoreBlob`): a blob above `MAX_GITIGNORE_BYTES` → try/catch, `.data` equals
   `{ code: 'GITIGNORE_FILE_TOO_LARGE', path: '.gitignore', size, limit: MAX_GITIGNORE_BYTES }`;
   an id not in the store → `undefined`; a blob `*.tmp\n` → one rule, pattern `*.tmp`. Fails: no
   export.
4. GREEN: `readGitignoreBlob` (and `readSkippedGitignoreIds`, reached by step 5's rows).
5. RED (`buildIgnoreEvaluator`, build-ignore-evaluator.test.ts; the index written to disk with
   `serializeIndexFixtureAsync` from test/unit/application/primitives/fixtures.js, as
   read-index.test.ts line 41 does, the blob with `writeObject`): one row per condition —
   - a flagged `sub/.gitignore` absent from disk → `loadDirRules('sub')` yields the blob's
     `*.tmp` (fails today: `undefined`);
   - the same entry with `sub/.gitignore` present as `*.log\n` → the disk's `*.log` (GUARD:
     the disk wins today too);
   - an unflagged entry, file absent → `undefined` (GUARD);
   - a flagged root `.gitignore` absent → `base` ends with a `gitignore` level holding the
     blob's rule (fails today);
   - an index passed in whose flagged entry the disk index lacks → the passed index's rules
     (fails today: no third parameter; proves the passed index is used and the file is not
     the source);
   - no index file → `undefined`, no throw (GUARD);
   - a corrupt index file (bytes `XXXX`) → `undefined`, no throw (GUARD: today the index is
     not read; after GREEN it is read and the three index-missing codes are tolerated).
   Also through `createIgnoreSession(ctx)`: `match('sub/z.tmp', false)` → `verdict: 'ignored'`
   with the flagged absent entry (fails today).
6. GREEN: the fallback in `buildIgnoreEvaluator`, the optional `index` on the three builders.
7. RED (interop): write the new file whole and the 2 cone rows; run. The 8 `gabs` rows and the
   2 cone rows fail on their verdicts (the list, the refusal, `untrackedDirectories`) and
   files; the 32 others pass. Write them with step 1 and run them red then; they turn green at
   GREEN 6. A GUARD that fails, or a red row failing for another reason, is a blocker.
8. GUARD: test/integration/gitignore-end-to-end.test.ts,
   test/integration/posix-only/ignored-leading-directory-unreadable-gitignore-interop.test.ts,
   the status, add, stash, checkout, merge and is-ignored unit suites, and every flag-out and
   up-to-date interop row stay green.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/read-gitignore.test.ts test/unit/application/commands/internal/build-ignore-evaluator.test.ts test/integration/skip-worktree-gitignore-interop.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/read-gitignore.ts src/application/primitives/internal/ignore-evaluator.ts test/unit/application/commands/internal/read-gitignore.test.ts test/unit/application/commands/internal/build-ignore-evaluator.test.ts test/integration/skip-worktree-gitignore-interop.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/read-gitignore.ts src/application/primitives/internal/ignore-evaluator.ts test/unit/application/commands/internal/read-gitignore.test.ts test/unit/application/commands/internal/build-ignore-evaluator.test.ts test/integration/skip-worktree-gitignore-interop.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npm run check:test-pyramid
npx vitest run test/unit/application/ test/integration/gitignore-end-to-end.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts
```

### Commit

`fix(ignore): read a skip-worktree .gitignore absent from the work tree from the index, as git does`

## Part C14.2 — hand the index a caller already holds to the ignore reader

### Context

Second part of design commit 14 (R-1477: the reader takes the index from a caller that holds
one, and reads it lazily otherwise). No behaviour change: each of these callers already holds
the index the lazy read would load (for a `.gitignore` present on disk both sources agree, and
an absent one keeps its bit in both). It saves one index read per session. Lands its own
`perf(ignore):` commit.

Files (5):

- `src/application/commands/status.ts` — `scanUntracked` (line 545 at the base):
  `buildRepoIgnorePredicate(ctx)` → `buildRepoIgnorePredicate(ctx, index)`.
- `src/application/commands/stash.ts` — `listUntracked` (line 702): the same, with its `index`.
- `src/application/commands/add.ts` — `repoIgnoreOf(ctx, opts)` (line 251) is built before
  `add` reads its index: leave it lazy unless the index is already in scope at its call
  (read `addInScope`, line 260); `addAll` (line 1833) builds the predicate before
  `readExistingEntries` (line 1842): move the predicate build after that read and pass
  `state.entries` (keep `ignoreOverride` first), only if that keeps the lock order and every
  `add*.test.ts` row green; otherwise leave it lazy and say so in the report.
- `src/application/commands/internal/apply-sparse-checkout.ts` — commit 5m's
  `cleanSparseDirectories`: `createIgnoreSession(ctx)` → `createIgnoreSession(ctx, undefined,
  { entries: committedEntries })` (the entries the verb just committed, which carry the bit
  the verb set: git's cleanup reads the index it holds).
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — one row.

Public surface: none (internal parameters).

### TDD steps

1. GUARD (apply-sparse-checkout.test.ts): "Given cone patterns, a tracked other/.gitignore
   `*.tmp` the verb flags out, and an untracked other/z.tmp, When set runs" > "Then other/ is
   removed and no untracked directory is reported" — passes since C14.1 (the lazy read sees the
   committed index; the cache is invalidated on commit). Write it before the edit; if it fails,
   stop: blocker.
2. Edit the call sites. No RED: the change is the source of bytes the evaluator already proved
   (C14.1's "an index passed in" row) and is equal in output.
3. GUARD: every row of skip-worktree-gitignore-interop.test.ts, the flag-out file, and the
   `status*`, `stash*`, `add*`, `sparse-checkout*` unit suites stay green.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/status.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/add.test.ts test/integration/skip-worktree-gitignore-interop.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/status.ts src/application/commands/stash.ts src/application/commands/add.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts \
  && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/status.ts src/application/commands/stash.ts src/application/commands/add.ts src/application/commands/internal/apply-sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts
npx vitest run test/unit/application/commands/
```

### Commit

`perf(ignore): hand the index a caller already holds to the ignore reader`

## Part C15.1 — the hand-flagged states, the raw index bits and their guard rows

Lands a test-infra commit (no `src/` delta) ahead of design commit 15. Commit 15 would edit 8
files (three sources, three unit suites, the fixture module, the flag-out interop file), over the
6-file ceiling. Here the fixture module learns the six hand-flagged states, the `rawBits`
observable and the lost-bytes probe, and the flag-out file gets its 8 GUARD rows. Every row here
is a GUARD, green at commit 14 and still green after commit 15 (design "R-1479 rows").

### Context

Files this part edits (both exist since commits 5i and 5k; every earlier part has landed):

- `test/integration/sparse-checkout-twin-fixtures.ts` — 6 new `STATES` keys, `rawBits`, and the
  lost-bytes probe if commit 5o did not already add one.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — one new `describe.each` block and
  its 8 GUARD rows.

**Read first, by name, not by line** (the plan's rule: the names the earlier part actually
committed win). In the fixture module: `STATES` (an `as const satisfies` record of
`(repo: string) => Promise<void>` steps, C5i.1), `COMMANDS` (`setCone`, `setNonCone` exist since
C5i.1), `rowsOn(pairs, states, baseline)` (one `TwinRow` per state × pair, label
`${seed}, ${states joined by ' + '}, ${command.label}`), `DRIFT_DATE`
(`new Date('2020-01-01T00:00:00Z')`), `flagOutState`, `sparseReport`, `gitReport`,
`onThisPlatform`, `createSeedCache`. Seeds used: `full` (sparse off; tracked keep, dir/d,
other/o2), `wide` (`full` + `sparse-checkout set dir other`), `nonConeWide` (`full` +
`sparse-checkout set --no-cone /dir/ /other/`). The plan's C5o text calls the last one `nwide`;
the fixture's name is `nonConeWide` (C5i.1). In the flag-out file: the outer
`describe.skipIf(!GIT_AVAILABLE)('sparse-checkout flag-out interop', { timeout: 60_000 }, …)`, its
seed cache, and the row comparison every block uses (exit code, `resolved`, `sparseReport(tsgit)`
= `gitReport(git stderr)`, `flagOutState(tsgit)` = `flagOutState(git)`, plus the
`untrackedDirectories` from commit 5m). Find out how commit 5o asserted "no object holds the bytes"
for its 3 data-loss rows (grep the flag-out file and the fixture module for `cat-file`). Reuse that
helper. Add one only if none exists.

Read-only references: test/integration/skip-worktree-uptodate-fixtures.ts `gitIn(repo, args):
string` (:62, scrubbed env) and `tryGitIn` (:65); test/integration/interop-helpers.ts
`tryRunGitWithExit(args, { input?, env? })` (:430, `SAFE_ENV` by default, returns `{ stdout,
stderr, exitCode }`). Do NOT use `hashBlob` (:521): it passes `-w` and would write the object
the row says is absent.

**States added** ("O2" is `${repo}/other/o2`; every state but the last sets the bit by hand on a
present file, with sparse checkout as the seed left it). Names are dictionary words.

| State | Steps (in each twin) |
|---|---|
| `handFlagged` | `gitIn(repo, ['update-index', '--skip-worktree', 'other/o2'])` |
| `handFlaggedTouched` | the bit; `utimes(O2, DRIFT_DATE, DRIFT_DATE)` |
| `handFlaggedRewritten` | the bit; `writeFile(O2, 'o2\n')` (same bytes; no sleep, see below) |
| `handFlaggedModified` | the bit; `writeFile(O2, 'modified\n')` |
| `handFlaggedForged` | `gitIn(repo, ['config', 'core.checkStat', 'minimal'])`; the bit; `const { atime, mtime } = await lstat(O2)`; `writeFile(O2, 'O2\n')`; `utimes(O2, atime, mtime)` |
| `handFlaggedInside` | `gitIn(repo, ['update-index', '--skip-worktree', 'dir/d'])`; `writeFile(${repo}/dir/d, 'modified\n')` |

- Why no sleep for `handFlaggedRewritten`: the `settled` baseline dates every work file to a whole
  second 10 s back before its refresh, so a write now lands in another second (the same trick as
  C5i.1's `rewritten` state). The designer slept 1.1 s. The state is the same.
- `handFlaggedForged`: under `core.checkStat minimal` git and tsgit compare only the whole-second
  mtime and the size. "O2\n" has the size of "o2\n" and gets the recorded mtime back, so the
  forge looks up to date to both tools. No timing dependence. Not POSIX-only (C5i.2's
  `forgedMinimal` rows run everywhere too).
- Exact seeds: the designer's cell script (`hclean`, `hdrift`, `hsame`, `hmod`, `hforgedmin`,
  `hinmod` in <scratchpad>/r1479/wcell.sh). The table above is the twin-harness port.

**`rawBits`** (new export in the fixture module):

```ts
/** `ls-files -v` with git's read clear turned off by the config, so a present file shows the bit as stored. */
export const rawBits = (repo: string): ReadonlyArray<string> =>
  gitIn(repo, ['-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-v'])
    .split('\n')
    .filter((line) => line !== '');
```

Pinned on git 2.56.1 (design "git's rule, pinned", <scratchpad>/r1479/wobs.sh): with sparse checkout
on, plain `ls-files -v` prints `H other/o2` for a present hand-flagged file. The command above
prints `S other/o2`, as the index bytes say. `flagOutState` reads flags through the plain read, so
it cannot see the stored bit. Only the rows of this block assert `rawBits`. No earlier row changes.

**Lost-bytes probe** (only if commit 5o left none; name it `storesBlob`):

```ts
/** Whether the object store of `repo` holds a blob of `bytes`; hashes without writing. */
export const storesBlob = (repo: string, bytes: string): boolean => {
  const id = tryRunGitWithExit(['-C', repo, 'hash-object', '--stdin'], { input: bytes }).stdout.trim();
  return tryRunGitWithExit(['-C', repo, 'cat-file', '-e', id]).exitCode === 0;
};
```

**The new block in the flag-out file.** Make it the last child of the outer describe
'sparse-checkout flag-out interop'. Locate it by that title and by the title of the block that
holds commit 14's two `trackedign` rows, never by a closing-brace line. Shape:

```ts
interface HandFlaggedRow {
  readonly row: TwinRow;
  /** Bytes the verb deletes with no object holding them, in both tools. */
  readonly lostBytes?: string;
}
const handFlagged = (rows: ReadonlyArray<TwinRow>, lostBytes?: string): ReadonlyArray<HandFlaggedRow> =>
  rows.map((row) => (lostBytes === undefined ? { row } : { row, lostBytes }));
```

Rows of this part (all `'settled'`, pairs written as `[command, seed]` the way `rowsOn` takes them):

| Array | Rows | Why GUARD (design "R-1479 rows"; designer's run on the R-1473 spike = commit 14: <scratchpad>/r1479/w1s.spk.cmp `MATCH`) |
|---|---|---|
| `HAND_FLAGGED_CONE_REMOVED_ROWS` | `rowsOn([[COMMANDS.setCone, 'full']], ['handFlagged'], 'settled')` (1) + `rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedForged'], 'settled')` with `lostBytes: 'O2\n'` (1) | "other/" removed in both tools: the up-to-date check removes the clean and the forged file, then the cone cleanup of 5m removes the empty directory. After commit 15 the entry keeps its bit and the cleanup removes "other/" with the file, the same end state |
| `HAND_FLAGGED_INSIDE_ROWS` | `rowsOn([[COMMANDS.setCone, 'full'], [COMMANDS.setNonCone, 'full']], ['handFlaggedInside'], 'settled')` (2) | the bit is cleared and "dir/d" is not written, in both (git warns "already present"; the block reuses the file's comparison as commit 5n left it for that warning) |
| `HAND_FLAGGED_SPARSE_ON_ROWS` | `rowsOn([[COMMANDS.setCone, 'wide'], [COMMANDS.setNonCone, 'nonConeWide']], ['handFlagged', 'handFlaggedModified'], 'settled')` (4) | sparse already on: the read clears the bit, then R-1464's up-to-date check removes the clean file and keeps the modified one with git's "not up to date" warning, in both |

`const HAND_FLAGGED_ROWS: ReadonlyArray<HandFlaggedRow> = [...]` gathers the three. It is filtered
with `onThisPlatform` (no row is POSIX-only today) and run by:

```ts
describe.each(HAND_FLAGGED_ROWS.filter(({ row }) => onThisPlatform(row)))('Given $row.label', ({ row, lostBytes }) => {
  describe('When both tools run the verb over the hand-set bit', () => {
    it('Then the work tree, the index, the stored bits and the report match git', async () => {
      // Arrange / Act — run the row in both twins (the file's runner)
      // Assert — the file's comparison, then:
      expect(rawBits(run.tsgitRepo)).toEqual(rawBits(run.gitRepo));
    });
    // one more `it` for rows with lostBytes: 'Then no object holds the deleted bytes in either tool'
    // expect(storesBlob(run.gitRepo, lostBytes)).toBe(false); expect(storesBlob(run.tsgitRepo, lostBytes)).toBe(false)
  });
});
```

Write the lost-bytes expectation so every row reaches it and the arrays stay data. For example,
the assertion runs only for rows that carry `lostBytes`, through a `flatMap` that builds a second
`describe.each` over the rows with `lostBytes`. Never use `describe.skipIf(...).each`, and never
a branch inside an `it` that leaves an assertion unreached. If the file runs each row once in a
`beforeAll` and shares the result between `it`s, follow that shape.

### TDD steps

1. Add the 6 states, `rawBits`, and `storesBlob` (only if 5o left no such helper) to the fixture
   module.
2. GUARD (interop): the 8 rows above. They pass at commit 14 (designer's run on the R-1473 spike:
   `full_hclean__setc`, `full_hforgedmin__setc`, `full_hinmod__setc`, `full_hinmod__setn`,
   `wide_hclean__setc`, `wide_hmod__setc`, `nwide_hclean__setn`, `nwide_hmod__setn` all `MATCH`,
   raw bits included). Run them with `--reporter=verbose` and check that the 8 titles nest under
   'sparse-checkout flag-out interop'.
3. If a GUARD fails, stop and report the row and the field as a blocker (D-11: never narrow the
   row or shape the fixture around it).
4. Run the whole flag-out file and the up-to-date file: every earlier row stays green (only the new
   block reads `rawBits`).

### Gate

```bash
npx vitest run test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-flag-out-interop.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npm run check:test-pyramid
```

### Commit

`test(sparse-checkout): add the hand-flagged states, the raw index bits and their guard rows`

## Part C15.2 — clear the present-file bit under a sparse config the caller holds

Lands a behaviour-preserving source commit ahead of commit 15's fix. The read clear gets a second
entry point that takes the sparse config instead of reading it. Splitting it out keeps commit 15's
fix at 5 files. No caller uses the new entry point yet, so no command changes behaviour.

### Context

Files (2):

- `src/application/primitives/internal/clear-skip-worktree-from-present-files.ts`
- `test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts`

**Public surface: none.** `clearSkipWorktreeFromPresentFilesUnder` is internal: it lives in
`primitives/internal`, which no barrel re-exports (its only importers today are
src/application/primitives/read-index.ts:6 and
src/adapters/snapshot-resolvers/clearing-index-resolver.ts:1). No error code, no type, no
api report, no doc page. knip is quiet: `ignoreExportsUsedInFile` is on (knip.json) and the
old entry point calls the new one in the same file.

**The source today** (no earlier part of this plan edits this file):

```ts
// :134
export const clearSkipWorktreeFromPresentFiles = async (
  ctx: Context,
  index: GitIndex,
): Promise<GitIndex> => {
  const { workDir } = ctx.layout;
  if (workDir === undefined) return index;
  const candidates = skipWorktreeCandidatePaths(index);
  if (candidates.length === 0) return index;
  const { enabled, expectFilesOutsideOfPatterns } = await readSparseConfig(ctx);   // :142
  if (!enabled || expectFilesOutsideOfPatterns) return index;
  const present = await presentBySyncProbe(ctx, workDir, candidates);
  if (present.size === 0) return index;
  const entries = index.entries.map((entry) =>
    isCandidate(entry) && present.has(entry.path) ? withBitCleared(entry) : entry,
  );
  return { ...index, entries };
};
```

Private helpers it uses: `skipWorktreeCandidatePaths` (:24, the per-index WeakMap cache of the
candidate scan), `isCandidate` (:22), `presentBySyncProbe` (:112), `withBitCleared` (:129). Import
at :15: `import { readSparseConfig } from '../read-sparse-config.js';`. `SparseConfig`
(src/application/primitives/read-sparse-config.ts:12) = `{ enabled; cone;
expectFilesOutsideOfPatterns }`, all `readonly boolean`.

**Target** (the design's signature; the early returns stay before the config read, so the cached
parse and the "no work tree, no candidate" paths read no config, as today):

```ts
import { readSparseConfig, type SparseConfig } from '../read-sparse-config.js';

/** The two keys the clear depends on. */
type ClearConfig = Pick<SparseConfig, 'enabled' | 'expectFilesOutsideOfPatterns'>;

interface ClearScope {
  readonly workDir: string;
  readonly candidates: ReadonlyArray<string>;
}

/** What a clear would probe; `undefined` when there is nothing to clear (no work tree, no flagged entry). */
const clearScopeOf = (ctx: Context, index: GitIndex): ClearScope | undefined => {
  const { workDir } = ctx.layout;
  if (workDir === undefined) return undefined;
  const candidates = skipWorktreeCandidatePaths(index);
  return candidates.length === 0 ? undefined : { workDir, candidates };
};

const clearWithin = async (ctx: Context, index: GitIndex, scope: ClearScope, sparse: ClearConfig): Promise<GitIndex> => {
  if (!sparse.enabled || sparse.expectFilesOutsideOfPatterns) return index;
  const present = await presentBySyncProbe(ctx, scope.workDir, scope.candidates);
  if (present.size === 0) return index;
  const entries = index.entries.map((entry) =>
    isCandidate(entry) && present.has(entry.path) ? withBitCleared(entry) : entry,
  );
  return { ...index, entries };
};

export const clearSkipWorktreeFromPresentFiles = async (ctx: Context, index: GitIndex): Promise<GitIndex> => {
  const scope = clearScopeOf(ctx, index);
  if (scope === undefined) return index;
  return clearWithin(ctx, index, scope, await readSparseConfig(ctx));
};

/** The read clear under a sparse config the caller already holds, such as the one a verb read before it wrote the mode. */
export const clearSkipWorktreeFromPresentFilesUnder = async (
  ctx: Context,
  index: GitIndex,
  sparse: ClearConfig,
): Promise<GitIndex> => {
  const scope = clearScopeOf(ctx, index);
  if (scope === undefined) return index;
  return clearWithin(ctx, index, scope, sparse);
};
```

Every function stays under 20 lines. The module doc comment (:1-5) gains one clause: the caller
may hand in the sparse config.

**Unit suite** (existing helpers at the top of the file: `SPARSE_ON` (:19), `EXPECT_FILES` (:20),
`withConfig(text)` (:23, writes `<commonGitDir>/config`), `rowOf(path, skipWorktree = true)` (:29),
`indexOf(...entries)` (:34), `place(ctx, path)` (:42), `flagsOf(index)` (:51); the `beforeEach`
resetting the config caches sits inside the existing top-level describe). Add a new top-level
`describe('clearSkipWorktreeFromPresentFilesUnder', …)` after the whole existing
`describe('clearSkipWorktreeFromPresentFiles', …)` block, whose last child is 'Given the same index
object read twice'. Give it its own `beforeEach` with the same two cache resets and
`const sut = clearSkipWorktreeFromPresentFilesUnder`. The config on disk always says the opposite
of the config handed in, so each row proves the clear reads the argument, not the file:

| Given (config on disk) | When `sut(ctx, index, sparse)` with | Then |
|---|---|---|
| `withConfig(SPARSE_ON)`, `place(ctx, 'a')`, `indexOf(rowOf('a'))` | `{ enabled: false, expectFilesOutsideOfPatterns: false }` | `toBe(index)` (the bit stays) |
| `withConfig('')` (sparse off), the same file and index | `{ enabled: true, expectFilesOutsideOfPatterns: false }` | `flagsOf(result)` is `[false]` (cleared) |
| `withConfig(SPARSE_ON)`, the same file and index | `{ enabled: true, expectFilesOutsideOfPatterns: true }` | `toBe(index)` |
| `withConfig(SPARSE_ON)`, `place(ctx, 'a')`, `indexOf(rowOf('a', false))` (no flagged entry) | `{ enabled: true, expectFilesOutsideOfPatterns: false }` | `toBe(index)` (reaches the scope guard of the new export: a mutant dropping it dereferences an undefined scope) |

Titles: 'Given a present flagged file and sparse checkout on in the config' > 'When the clear runs
under a disabled sparse config' > 'Then the same index object is returned', and so on.

### TDD steps

1. RED (unit): the 4 rows. Each fails with `TypeError: sut is not a function` (the export does
   not exist; vitest strips types, so the missing named import is `undefined`). Run them red.
2. GREEN: the target above. The 4 rows pass.
3. GUARD: the whole existing suite stays green, unchanged (every row of
   `clearSkipWorktreeFromPresentFiles`, the cached-parse row 'Given the same index object read
   twice' included), and so do test/unit/application/primitives/read-index.test.ts and the snapshot
   resolver suite (grep `clearing-index-resolver` under test/unit). If a row turns red, stop: the
   refactor changed behaviour.
4. REFACTOR: none beyond the target.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts test/unit/application/primitives/read-index.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/clear-skip-worktree-from-present-files.ts test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/primitives/internal/clear-skip-worktree-from-present-files.ts test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts
npm run check:dead-code
```

### Commit

`refactor(index): clear the skip-worktree bit of present files under a given sparse config`

## Part C15.3 — read the index under the sparse config the verb started with

Lands design commit 15 (R-1479, R-1480; requirement 35; candidate 69 answer A). Needs C15.1 (the
states, `rawBits`, the block), C15.2 (`clearSkipWorktreeFromPresentFilesUnder`), 5k
(`withSkipWorktree`, the kept stat data), 5m (the cone cleanup), and 5o (the `alreadyFlagged` arm
of `partition` and the tracked-path skip of `holdsUntracked`). No `!`: no call starts or stops
throwing (D-3, D-6).

### Context

Files (5):

- `src/application/commands/internal/apply-sparse-checkout.ts` — `startConfig`, `readIndexUnder`.
- `src/application/commands/sparse-checkout.ts` — hand the start config down.
- `test/unit/application/commands/internal/apply-sparse-checkout.test.ts` — 1 RED row, 1 GUARD row.
- `test/unit/application/commands/sparse-checkout.test.ts` — 2 RED rows, 1 GUARD row.
- `test/integration/sparse-checkout-flag-out-interop.test.ts` — the 8 red rows of the C15.1 block.

**Public surface: none.** `ApplySparseCheckoutOpts.startConfig` is in commands/internal (not
barrelled; `ApplySparseCheckoutOpts` is consumed only by sparse-checkout.ts). `PersistOptions` and
`readIndexUnder` are private. `SparseCheckoutSetInput` / `SparseCheckoutAddInput` and
`SparseCheckoutAppliedResult` do not change. So no barrel, no reports/api.json, no error page.

**The defect** (design "Trace"). From sparse off, `sparseCheckoutSet` reads `sparse` (:180 on main)
and then records the mode in `applyAndPersist` (`recordSparseMode`, :162 on main).
`applySparseCheckout` then reads the index with `const index = await readIndex(ctx)` (:269 on
main; C1b.2 keeps that line and wraps the commit in `rewriteStageZero`). `readIndex`
(src/application/primitives/read-index.ts:184) is
`clearSkipWorktreeFromPresentFiles(ctx, await readRawIndex(ctx))`. The clear reads the config
just written, finds sparse on, and clears the hand-set bit of the present "other/o2". The entry
then misses 5o's `alreadyFlagged` arm and is judged as a plain entry leaving the patterns: removed
when clean or forged, retained otherwise. git reads the index once, under the config it started
with, so the entry keeps its bit and the arm leaves it whole (file, bit, stat data, not in
`retained`). In cone mode, 5m's cleanup then removes a directory whose entries all carry the bit,
the present file with it.

**Note for the implementer.** Between commit 5i and this commit, the branch removes a forged-stat
file that git keeps (the `core.checkStat=minimal` cell, `handFlaggedForged` × `setNonCone`). main
keeps it as `retained`; commit 5i's up-to-date judge finds the forge clean and removes it, and git
never deletes it because it never judges the entry. This commit ends that deletion before the PR
merges. That is why the forged non-cone row is RED here and not a GUARD.

**apply-sparse-checkout.ts as the earlier parts leave it** (find by name):
`ApplySparseCheckoutOpts` (:40 on main: `matcher`, `force?`; C5m.1 adds `inConeDirectory?`);
`applySparseCheckout(ctx, opts)` (:262 on main) reads `const index = await readIndex(ctx);` first
inside the `try` under `acquireIndexLock`. Import of `readIndex` at :37:
`import { readIndex } from '../../primitives/read-index.js';`. `GitIndex` is exported by
src/domain/git-index/index.js (the file imports `IndexEntry` from there at :12).

**Target, apply-sparse-checkout.ts:**

```ts
import { clearSkipWorktreeFromPresentFilesUnder } from '../../primitives/internal/clear-skip-worktree-from-present-files.js';
import { readIndex, readRawIndex } from '../../primitives/read-index.js';
import type { SparseConfig } from '../../primitives/read-sparse-config.js';

export interface ApplySparseCheckoutOpts {
  // … matcher, force?, inConeDirectory? unchanged
  /** The sparse config in force when the verb started: git reads the index before `set` records the mode. Absent: the config now. */
  readonly startConfig?: SparseConfig;
}

/** The index as the verb's start config reads it; without one, as every other reader does. */
const readIndexUnder = async (ctx: Context, startConfig: SparseConfig | undefined): Promise<GitIndex> =>
  startConfig === undefined
    ? readIndex(ctx)
    : clearSkipWorktreeFromPresentFilesUnder(ctx, await readRawIndex(ctx), startConfig);

// in applySparseCheckout, in place of `const index = await readIndex(ctx);`
const index = await readIndexUnder(ctx, opts.startConfig);
```

Let `biome check --write` order the imports. Nothing else changes in `partition`,
`assembleEntries`, the prune of 5l or the cleanup of 5m (design "The fix", last bullet).
`opts.startConfig` rides into `partition` through its `{ ...opts, matcher: judging }` spread,
which `partition` ignores.

**sparse-checkout.ts as the earlier parts leave it** (find by name): `PersistOptions` (:130 on
main: `force: boolean | undefined; recordMode: boolean`); `applyAndPersist(ctx, spec, text,
options)` (:155 on main). After C5m.2 it reads `const matchOptions = await
readSparseMatchOptions(ctx)` once and calls `applySparseCheckout(ctx, { ...applyOpts(matcher,
options.force), ...coneOpts(spec, matchOptions) })`. `sparseCheckoutSet` (:172) reads `const
sparse = await readSparseConfig(ctx)` and passes `{ force: input.force, recordMode }`.
`sparseCheckoutAdd` (:187) reads `sparse` and passes `{ force: input.force, recordMode: false }`.
`sparseCheckoutReapply` (:204) and `sparseCheckoutDisable` (:218) call `applySparseCheckout`
directly. C5d.4 edits `assertSparseReady` only. Import at :30:
`import { readSparseConfig } from '../primitives/read-sparse-config.js';`.

**Target, sparse-checkout.ts:**

- Import: `import { readSparseConfig, type SparseConfig } from '../primitives/read-sparse-config.js';`.
- `PersistOptions` gains `/** The sparse config read before the mode was recorded: the apply reads the index under it, as git does. */ readonly startConfig: SparseConfig;` (required: both callers have it, and a missing hand-off is a compile error, so Stryker's object-literal mutant is a compile error, not a survivor).
- `applyAndPersist` adds `startConfig: options.startConfig` to the opts object it hands to
  `applySparseCheckout`, beside `...applyOpts(…)` and `...coneOpts(…)`.
- `sparseCheckoutSet`: `{ force: input.force, recordMode, startConfig: sparse }`.
- `sparseCheckoutAdd`: `{ force: input.force, recordMode: false, startConfig: sparse }`. `add`
  refuses unless sparse is on, so its start config is the config now. It passes it to keep one
  shape (design "The fix").
- `reapply` and `disable` pass none: they write no config before the read.
- The `applyAndPersist` doc comment (:150-154 on main) gains: the apply reads the index under
  the config read before the mode was recorded.

**Unit rows — apply-sparse-checkout.test.ts.** Helpers: `writeBlob` (:27), `skipWorktreeOf` (:48),
`seedIndex` (:54), `seedWorkFile` (:70), `srcOnly` (:83), and C5i.1's `cleanEntry(ctx, path, id)`
(an entry carrying the file's recorded stat). `readBackIndex` (:75) goes through `readIndex`, which
clears the bit of a present file when sparse is on, so these rows read the stored entry with
`readRawIndex` (import it from src/application/primitives/read-index.js). Config on disk:
`ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tsparseCheckout = true\n')`, written
after every `writeBlob` (writeObject primes the config cache), then `invalidateConfigCache(ctx)`
(src/application/primitives/config-read.ts:686), the way commit 5o's rows do. Entry: write
"docs/b" = "bbb" first, then `const entry = skipWorktreeOf(await cleanEntry(ctx, 'docs/b', await
writeBlob(ctx, 'bbb')))`, then `seedIndex(ctx, [entry])`. New describe after the existing ones,
titled 'Given sparse checkout on in the config and a present flagged clean file outside the
patterns':

- RED A1: 'When applySparseCheckout runs with a disabled start config' > 'Then the file stays,
  nothing is removed or retained and its stored entry is unchanged'. Act: `sut(ctx, { matcher:
  srcOnly, startConfig: { enabled: false, cone: false, expectFilesOutsideOfPatterns: false } })`.
  Assert: `result.removed` 0, `result.retained` `[]`, `ctx.fs.exists(<workDir>/docs/b)` true,
  `(await readRawIndex(ctx)).entries` equals `[entry]`.
- GUARD A2: 'When applySparseCheckout runs with no start config' > 'Then the bit is cleared on read
  and the clean file is removed'. Assert `result.removed` 1, the file absent, and the stored entry
  `skipWorktree: true` (5k's `withSkipWorktree` flags it out again). It passes today: this is
  today's path, which reapply and disable keep.

**Unit rows — sparse-checkout.test.ts.** Helpers: `seedRepoWithTree()` (:118 on main; after C5i.1
it writes the three files first and builds their entries with `cleanEntry`, so they are clean,
sparse checkout off, cone on by default), `seedIndex` (:49), `seedWorkFile` (:65), `fileExists`
(:69), `enableSparse(ctx, cone)` (:84). Add a local helper beside them:

```ts
/** Set the skip-worktree bit on `path` by hand, as `git update-index --skip-worktree` does. */
const flagByHand = async (ctx: Context, path: string): Promise<IndexEntry> => {
  const { entries } = await readRawIndex(ctx);
  const flagged = entries.map((entry) =>
    entry.path === path ? { ...entry, flags: { ...entry.flags, skipWorktree: true } } : entry,
  );
  await seedIndex(ctx, flagged);
  return flagged.find((entry) => entry.path === path) as IndexEntry;
};
```

If biome refuses the `as`, return the array and pick the entry in the row. New describe
`'the index read under the start config'` after C5m.2's `'directories outside the cone'`
(itself after `'dirty-file retention'`); anchor on those titles:

- RED S1: 'Given sparse checkout off and a present clean file flagged by hand outside the new
  patterns' > 'When set runs non-cone' (`sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false
  })`, `SparseCheckoutSetInput` src/application/commands/sparse-checkout.ts:56) > 'Then the file
  stays, nothing is retained and the stored entry keeps the bit'. Assert `result.retained` `[]`,
  `fileExists(ctx, 'docs/guide.md')` true, and the "docs/guide.md" entry of
  `readRawIndex(ctx)` equals the one `flagByHand` returned.
- GUARD S2: 'Given sparse checkout already on, non-cone, and the same flagged clean file' (call
  `enableSparse(ctx, false)` before `flagByHand`) > 'When set runs non-cone' > 'Then the read clears
  the bit and the clean file is removed'. Assert the file is absent and `retained` is `[]`. It
  passes today and after the fix: the start config is on, so the read clears as before.
- RED S3: 'Given sparse checkout off and a modified file flagged by hand, alone in its directory'
  (`flagByHand(ctx, 'docs/guide.md')`, then `seedWorkFile(ctx, 'docs/guide.md', 'edited')`) > 'When
  set runs in cone mode' (`sparseCheckoutSet(ctx, { patterns: ['src'] })`) > 'Then the directory is
  removed with the file, as git does'. Assert `result.retained` `[]`,
  `result.untrackedDirectories` undefined, `fileExists(ctx, 'docs/guide.md')` false, and
  `ctx.fs.exists(<workDir>/docs)` false (answer A of candidate 68).

**Interop rows** (the C15.1 block; add the arrays to `HAND_FLAGGED_ROWS`):

| Array | Rows | Red at commit 14 because (designer's <scratchpad>/r1479/w1s.spk.cmp `DIFF` lines) |
|---|---|---|
| `HAND_FLAGGED_NON_CONE_ROWS` | `rowsOn([[COMMANDS.setNonCone, 'full']], ['handFlagged', 'handFlaggedTouched', 'handFlaggedRewritten', 'handFlaggedModified', 'handFlaggedForged'], 'settled')` (5) | `handFlagged`, `handFlaggedForged`: tsgit removes "other/o2" and "other/", git keeps them (`files`; `index` `S` where git shows `H`; `refreshed`). `handFlaggedTouched`, `handFlaggedRewritten`, `handFlaggedModified`: tsgit retains "other/o2" (`sparseReport` `retained: ['other/o2']`, git `[]`), and its stored entry lost the bit (`rawBits` `H other/o2`, git `S other/o2`) |
| `HAND_FLAGGED_CONE_ROWS` | `rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedTouched', 'handFlaggedRewritten'], 'settled')` (2) + `rowsOn([[COMMANDS.setCone, 'full']], ['handFlaggedModified'], 'settled')` with `lostBytes: 'modified\n'` (1) | tsgit keeps "other/" and "other/o2", `retained: ['other/o2']`, stored bit cleared; git removes "other/" (no warning, exit 0) |

`full × handFlaggedModified × setCone` is the data-loss row (candidate 68, answer A). It also
asserts that no object holds "modified\n" in either copy (git removes the edit and stores no
object). That assertion already holds at commit 14, because neither tool writes an object. The
row is red on its work tree. In a twin harness run of these 8 rows, any outcome other than "fails
on the field named above" is a blocker.

### TDD steps

1. RED (unit) A1: fails on `ctx.fs.exists(.../docs/b)` false and `removed` 1. Today the unknown
   `startConfig` is ignored at run time (vitest strips types), so `readIndex` clears the bit under
   the config on disk and the judge removes the clean file. GUARD A2 passes. Run both.
2. RED (unit) S1: fails on `fileExists(ctx, 'docs/guide.md')` false. S3 fails on `retained`
   `['docs/guide.md']` ≠ `[]`, with the file and "docs" still present. GUARD S2 passes. Run them.
3. RED (interop): the 8 rows above. Run them: each fails on the field the table names. Rerun a row
   that times out under foreign load alone before calling it red.
4. GREEN: `startConfig` and `readIndexUnder` in apply-sparse-checkout.ts. Then the hand-off in
   sparse-checkout.ts (`PersistOptions.startConfig`, `applyAndPersist`, `set`, `add`). Rerun
   steps 1 to 3: all green. The 8 C15.1 GUARDs stay green.
5. GUARD: the whole apply-sparse-checkout.test.ts and sparse-checkout.test.ts, every sparse interop
   file (flag-out, up-to-date, test/integration/sparse-expect-files-config-interop.test.ts), and
   test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts pass.
   Expected: no planned row changes (design "Commit 15 … no planned commit or row changes"; the
   spike ran the 80-cell edge O matrix and the R-1467 matrices with the fix: all as before). A red
   there is a blocker, not a re-baseline.
6. REFACTOR: none expected.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/apply-sparse-checkout.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts && npm run check:spelling
npx tsc --noEmit -p tsconfig.json
npx cspell --no-progress src/application/commands/internal/apply-sparse-checkout.ts src/application/commands/sparse-checkout.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts
npx vitest run test/integration/sparse-checkout-uptodate-interop.test.ts test/integration/sparse-expect-files-config-interop.test.ts test/unit/application/primitives/internal/clear-skip-worktree-from-present-files.test.ts
```

### Commit

`fix(sparse-checkout): read the index under the sparse config the verb started with, as git does`

## Part C16 — write SQUASH_MSG when an interactive squash step stops on a conflict

Lands R-1487 (review fold 37). An interactive rebase whose `squash` step stops on a conflict leaves
no `.git/SQUASH_MSG`; git 2.56.1 writes it. No `!`: no call starts or stops throwing, no result
shape changes.

### Context

Files (3):

- `src/application/commands/rebase.ts` — the meld stop: `meldGroupFiles`, `meldStopFields` (find by
  name), and the code that persists a `StopFields` (follow `mergeMsg` from `meldStopFields` to the
  writer).
- `test/integration/rebase-stop-messages-interop.test.ts` — the RED interop rows.
- `test/unit/application/commands/rebase.test.ts` — the RED unit row.

**Public surface: none.** No barrel, no reports/api.json, no error page.

**The defect, measured (git 2.56.1, env scrubbed).** Base `main`; branch `side` adds three commits
`one`, `two`, `three`, where `two` conflicts with `main`. Todo `pick one / squash two / pick
three`. git stops on `two` and writes, among the rebase-merge files, `.git/SQUASH_MSG` and
`.git/MERGE_MSG`, both holding the combined draft that `rebase-merge/message-squash` holds:

```text
# This is a combination of 2 commits.
# This is the 1st commit message:

one

# This is the commit message #2:

two
```

tsgit writes `MERGE_MSG`, `message-squash`, `message`, `current-fixups`, `done` and
`git-rebase-todo` as git does, and no `SQUASH_MSG`. The same todo with `fixup` in place of
`squash` already matches git (no `SQUASH_MSG` in either). Probe script, to rerun before the RED:
`bash <scratchpad>/probes/s5.sh squash` and `… s5.sh fixup` (the done-line `# ` and the `amend`
oid differences there are probe artefacts: the probe hand-writes git's todo without `#`, and tsgit
does not read `GIT_*_DATE`).

**Probe before planning the GREEN** (git 2.56.1, scrubbed env, a fresh `mktemp -d` outside the
worktree): what happens to `SQUASH_MSG` after the squash stop when the user resolves and runs
`rebase --continue`, runs `rebase --skip`, and runs `rebase --abort`; and its content when the
group already holds two members before the conflicted one (`pick / squash / squash`). Pin each
answer as an interop row; tsgit's state-file cleanup lists `SQUASH_MSG` in
src/application/commands/internal/branch-state.ts (`COMMITTED_STATE`), so the abort and continue
paths may already remove it.

### TDD steps

1. RED (interop): rows in rebase-stop-messages-interop.test.ts for the squash stop (SQUASH_MSG
   bytes equal git's) and for each probed follow-up (continue, skip, abort: present or absent, as
   git). Run them; the stop row fails on a missing SQUASH_MSG.
2. RED (unit): one row in rebase.test.ts: the squash conflict stop writes SQUASH_MSG with the
   combined draft; one GUARD row: a fixup conflict stop writes none.
3. GREEN: write SQUASH_MSG from the meld stop's `messageSquash` when the stopping member is a
   `squash` (git's error_failed_squash path). Rerun 1 and 2.
4. GUARD: the whole rebase-stop-messages-interop.test.ts, rebase-interop.test.ts, rebase.test.ts and
   test/unit/application/commands/internal/rebase-state.test.ts pass.
5. REFACTOR: none expected.

### Gate

```bash
npx vitest run test/unit/application/commands/rebase.test.ts test/integration/rebase-stop-messages-interop.test.ts test/integration/rebase-interop.test.ts test/unit/application/commands/internal/rebase-state.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-stop-messages-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): write SQUASH_MSG when a squash step stops on a conflict, as git does`

## Part C16b — the squash draft at every stop of a group's last member only

Lands R-1488 (review cycle 2 of fold 37). Part C16 writes `SQUASH_MSG` at any conflicted meld of a
group holding a `squash`; git 2.56.1 writes it only for the group's last line (sequencer
`do_pick_commit`, its `final_fixup` branch), and at that member's hook-refused and empty stops too.
No `!`: no call starts or stops throwing, no result shape changes.

### Context

Files (3):

- `src/application/commands/rebase.ts` — `replayMeld` (computes `isLast = !meldContinues(ic.todo,
  index)`), `persistMeldConflictStop`, `stopOnEmptyMeld`, the `hook-refused` arm of `replayMeld`,
  `meldStopFields` (C16 gave it a defaulted `files` parameter), `clearSquashMsg` (C16, local).
- `src/application/commands/internal/merge-state.ts` — `readSquashMsg`, `writeSquashMsg` (build the
  `SQUASH_MSG` path each); `clearMergeMsg` is the pattern for a clear.
- `test/integration/rebase-stop-messages-interop.test.ts` — C16's SQUASH_MSG stop rows; its twin
  helper takes an `order` parameter that puts the conflicting commit on any line.
- `test/unit/application/commands/rebase.test.ts` — C16's unit rows.

**Public surface: none.**

**Measured (git 2.56.1, scrubbed env; review probes in `<scratchpad>/c2rev.AcdQ/all.out`,
`hk.out`):**

| Todo (conflicting or refused member marked) | git SQUASH_MSG | tsgit at C16 |
|---|---|---|
| conflict: pick; squash two(conflict); squash three | none | written (regression) |
| conflict: pick; squash; fixup(conflict); fixup | none | written (regression) |
| conflict on the last line (C16's rows) | written | written |
| prepare-commit-msg refuses: pick one; squash three(last) | written | none |
| refuses: pick; squash five; fixup three(last) | written | none |
| refuses: pick; fixup five; squash three(last) | written | none |
| refuses a non-last squash | none | none |
| empty meld: pick one(adds h); squash four(removes h, last) | written (`# This is a combination of 2 commits.` … `four`) | none, kind `empty` |
| empty meld, non-last squash | none | none |

Resume paths need no change: with git's SQUASH_MSG in place, tsgit's continue and skip leave it
absent as git does (review probes `w.sh`, `z.sh`).

**Target shape.** One helper persists every meld stop: `persistInteractiveStop(…,
meldStopFields(line, replay, files))`, then writes `SQUASH_MSG` from `files.messageSquash` when
the member is the group's last line and `files.currentFixups` holds a `squash`. The conflict arm,
the `hook-refused` arm (then throw `meld.error`) and `stopOnEmptyMeld` all call it.
`meldStopFields`'s `files` becomes required once nothing relies on the default. Move
`clearSquashMsg` to merge-state.ts beside `readSquashMsg`/`writeSquashMsg`, with one shared
`SQUASH_MSG` path helper, using the existing remove-if-present primitive
(src/application/primitives/internal/fs-probes) if it fits.

### TDD steps

1. RED (interop): rows for each table line above, in rebase-stop-messages-interop.test.ts (use the
   `order` parameter for the non-last conflict rows; a prepare-commit-msg hook that exits 1 when the
   message holds the last member's subject; an empty meld). Run them: the two non-last conflict
   rows fail on an extra SQUASH_MSG, the three hook rows and the empty row fail on a missing one.
   GUARD rows (non-last refusal, non-last empty) pass.
2. RED (unit): rebase.test.ts rows for a non-last conflict (no SQUASH_MSG), a hook-refused last
   member and an empty last member (SQUASH_MSG holds the draft).
3. GREEN: the shared helper with the last-member condition; route the three stops through it.
4. GUARD: the whole rebase-stop-messages-interop.test.ts, rebase-interop.test.ts, rebase.test.ts,
   rebase-empty-pick.test.ts and test/unit/application/commands/internal/merge-state.test.ts (if it
   exists) pass.
5. REFACTOR: `clearSquashMsg` to merge-state.ts; `files` required.

### Gate

```bash
npx vitest run test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-empty-pick.test.ts test/integration/rebase-stop-messages-interop.test.ts test/integration/rebase-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rebase.ts src/application/commands/internal/merge-state.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-stop-messages-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): draft SQUASH_MSG only for a group's last member, at each of its stops, as git does`

## Part C17 — the bench pair for the abbreviated sequencer todo

Lands R-1461's bench pair: the review measured one object-store scan per todo line in
`writeSequencerTodo` (999 lines: 17-22 ms packed, 13-21 ms loose, against 0.2-0.4 ms for the
unabbreviated write), the condition R-1461 names. Bench only; no source change. A cache of the
object-source scan stays refused (R-1461).

### Context

Files (2):

- `test/bench/cherry-pick.bench.ts` — the new trio, beside the existing start-refresh trio
  (follow its header, `benchScenario`, `prepared`, `FIXED_ITERATIONS` shape).
- `test/bench/support/write-scratch.ts` — a builder for a repository whose sequence stop leaves
  about 1,000 remaining commits, if none fits (look at `buildMergeScratch` and
  `MERGE_HISTORY_DEPTH` first).

**The code measured.** src/application/commands/internal/sequencer-state.ts `writeSequencerTodo`
maps each entry through `abbreviateObjectId` (src/application/primitives/abbreviate-object-id.ts):
per line a config read, a packed-object count, one loose fanout `readdir` and one pack prefix
search.

**The trio** (same Given):

- new work: `writeSequencerTodo(ctx, entries)` with ~1,000 entries on a packed repository.
- floor twin: the same entries written with full ids: `ctx.fs.writeUtf8(<todo path>,
  serializeTodo(entries))` (find `serializeTodo` and the todo path helper in sequencer-state.ts or
  its domain module), the write as it ran before the abbreviation.
- defect twin: the new work, then a second abbreviation pass over the same entries.

The header states the trio and leaves the gate as "owed: nine quiet runs" (the session runs them
with the other owed trios; D-7). Do not run the nine runs; run the bench once to see it executes.

### TDD steps

1. Write the builder (if needed) and the trio. No RED: a bench has no assertion.
2. Run `npx vitest bench test/bench/cherry-pick.bench.ts --run` once; all three rows report.
3. `npm run check:types` and biome on both files.

### Gate

```bash
npx vitest bench test/bench/cherry-pick.bench.ts --run && npm run check:types && ./node_modules/.bin/biome check test/bench/cherry-pick.bench.ts test/bench/support/write-scratch.ts && npm run check:spelling
```

### Commit

`test(bench): the abbreviated sequencer todo against a full-id write`

## Notes for the session (not parts)

### Notes for commits 1 to 4

**Mutation bucket** (one narrowed bucket, concurrency 1, design Gates): mutate
src/application/primitives/internal/write-working-tree-file.ts,
src/application/commands/internal/clean-work-tree.ts,
src/application/commands/internal/refresh-index.ts, src/application/commands/status.ts (the
call site only), src/application/primitives/materialize-tree.ts limited to
`checkoutDirection` and its call in `materializeTreeJudging`, and
src/application/commands/internal/check-out-skipped-changes.ts (part 6); each against its
eponymous suites (`materialize-tree*.test.ts` for materialize-tree.ts;
`status-refresh.test.ts` for status; check-out-skipped-changes.test.ts for the last, whose
two new rows kill the `kind` literal mutants: `index-first` turns both red, and an empty
string reaches no case of `dirReaderFor`).
A survivor on `removeHiddenDirectories` (internal/left-alone.ts) follows R-1407.

**Public doc pages the behaviour may touch** (documentation phase owns them):
- docs/use/commands/merge.md line 209 ("Attributes come from the result index, falling back
  to the worktree") — now true for carried paths too; check the wording of the two-way case.
- docs/use/commands/checkout.md around line 162 (filter attributes on checkout).
- docs/use/commands/rebase.md around line 101 (the clean-tree refusal): it may state the
  index stat write-back before the refusal.
- docs/use/commands/stash.md line 109 (sparse checkout: the checkout of a changed
  skip-worktree path) and line 233 ("reading attributes from the result index"): the
  skipped-change checkout now reads the work-tree `.gitattributes` first, the merged index
  only as fallback; the autostash of `merge`, `rebase` and `pull` inherits it.
- docs/use/errors.md (lists `DIRECTORY_NOT_EMPTY`): no longer thrown by a conflict stop over
  an ignored-only directory; the code stays.

**Known deviations from the design's text, resolved in the parts:** the lv shape's columns
(the renaming side edits `a` and adds `n/x`; the other side renames `a` to `n`), pinned
against git while planning; the refusal row of `rebase -r, at a merge` edits `resolved`
(its topic tracks no `a`); the held-lock row compares `diff-files` between the tools
(`z/keep` is touched too); part 6's `stash pop` outcome is `applied` (the design's
"popped" is not a tsgit result kind; `StashPopResult` is `applied` with `dropped`).

### Notes G1

**Mutated source files (Stryker bucket):** src/application/commands/merge.ts (the guard line in
`computeMerge`), src/application/commands/pull.ts (`planPull`),
src/domain/git-index/stage-zero-rewrite.ts (whole),
src/application/commands/internal/apply-sparse-checkout.ts (`applySparseCheckout`),
src/domain/commands/error.ts (`mvSourceConflicted`), src/domain/error.ts (its message case),
src/application/commands/mv.ts (`readIndexForMove`, `classifySource`, the conflicted test in
`validateMove`, `destinationFree`, the commit line of `executePlan`),
src/application/commands/submodule.ts (`stageSubmodule`),
src/application/commands/sparse-checkout.ts (the `unmerged` hand-off in `toApplied`).

**Public doc pages (documentation phase):** docs/use/commands/merge.md and
docs/use/commands/pull.md (refusal over unmerged files), docs/use/commands/mv.md (`'conflicted'`,
`MV_SOURCE_CONFLICTED`), docs/use/errors.md (the new code), docs/use/commands/sparse-checkout.md
(`unmerged`), docs/known-divergences.md (the stage half of the 32.61 entry once 1b lands, as the
design's Out of scope says). reports/api.json: regenerated by the session before the push
(1b, 1c).

**Deviations from the design's text:**

1. Commit 1b is four commits (C1b.1 helper, C1b.2 sparse writer, C1b.3 error code, C1b.4 mv and
   submodule), each with its own accurate message; the design's single message would misdescribe
   C1b.4 once the sparse writer has landed. Rule followed: the 6-file ceiling (1b touches 14
   files) and "a helper with no caller is its own part only if green and covered" (C1b.1). The
   `!` sits on C1b.4, the part where `mv` starts throwing.
2. The writers file holds **31** rows, not 30: the design's own list is 18 red (17 plus
   `submodule add`) and 13 controls; the ledger's 30 reads as 17 + 13. No row is dropped.
3. The new fixtures module `test/integration/unmerged-state-fixtures.ts` (not named by the
   design) holds the three files' shared seed; C1a creates it, C1b.2 extends it. Commit 5d's policy
   rows can reuse its flat layout and states.
4. C1b.4 adds the unmerged paths to `destinationFree` and `removeAbandonedSources`: not in the
   design's text, but required so that `byPath` narrowed to stage 0 keeps today's
   `MV_DESTINATION_EXISTS` over an unmerged destination (GUARD row).
5. A directory source's refusal names the member (`source=other/o2, destination=other2/o2`), as
   git does (probe), where the design shows only the file case.

**Decision candidate G1-1 — typing the rewrite callback** (D-12 by construction). The design
types the callback `(merged: ReadonlyArray<StageZeroEntry>) => ReadonlyArray<StageZeroEntry>`.
Planning scratch type-check: each of the three writers then fails `tsc` once (their builders
return `IndexEntry`: `assembleEntries`/`clearSkipWorktree`/`skipWorktreeEntry`/
`applied.writtenEntries`; `withPath`/`compareAndRefresh` in mv; `indexEntryFromStat` in
submodule).

| Option | Effect |
|---|---|
| A (recommended) | Keep the design's signature; make the builders flag-preserving: `skipWorktreeEntry` and `indexEntryFromStat` return `StageZeroEntry` (with `STAGE0_FLAGS` typed `IndexEntryFlags & { readonly stage: 0 }`), `withPath`, `withStatData` and `clearSkipWorktree` generic over `E extends IndexEntry`. True by construction. Reaches files beyond the parts' lists (index-entry.ts, index-entry-from-stat.ts, apply-changeset.ts): each writer part may grow past 6 files. |
| B | The callback returns `ReadonlyArray<IndexEntry>`; `rewriteStageZero` still feeds only merged entries and keeps every unmerged entry no stage-0 output resolves. One file per writer, but a writer that outputs a stage 1-3 entry compiles (weaker than D-12). |
| C | B plus a domain `stageZeroEntry(entry)` constructor the writers map their output through (forces stage 0). Compiles, but turns a stray unmerged entry into a resolution instead of a type error. |

The parts are written to A; when a part's `tsc` needs a file outside its list, the implementer
stops with `{ unit: <part>, reason: the tsc lines, options: A widened / B }` rather than
choosing.

**Probes run while planning** (git 2.56.1, scrubbed, throwaway directories; designer scripts
r1448/seed.sh, r1448/cell.sh, r1455/seed3.sh, r1455/cell3.sh): st × `merge ff` → rc 128
"Merging is not possible because you have unmerged files", `1/2/3 c` kept; st × `mv c c2`
(refreshed) → rc 128 `fatal: conflicted, source=c, destination=c2`; st × `sparse-checkout set
dir` and `disable` → rc 0, warning names `c`, stages kept; am × `mv keep keep2` → rc 0, stages
kept; stx × `mv other other2` → rc 128 `source=other/o2, destination=other2/o2`; stx × `mv -k
other other2` → rc 0, `other2/o2` on disk, `1/2/3 other/o2` in the index. Scratch copy of the
source with the 1a guard: only merge.test.ts:1694 red across 835 unit and 1,729 interop tests.
Scratch copy with the three writers through the helper: only apply-sparse-checkout.test.ts:559
red across 352 unit and 341 interop tests.

### Notes G2

**Files Stryker mutates in these commits** (the narrowed bucket):

- `src/application/commands/internal/refresh-index.ts` (`refreshIndexIfChanged`,
  `commitIfRefreshed`), against refresh-index.test.ts.
- `src/application/commands/internal/replay-sequence.ts` (`openReplayRun`,
  `assertNoSequenceInProgress`, `holdsUnmergedEntry`), against replay-sequence.test.ts,
  cherry-pick.test.ts and revert.test.ts.
- `src/application/commands/stash.ts` (`classifyEntry`, `snapshotLocalChanges`, `refreshedOf`,
  `verifiedOf`), against merge.test.ts.
- `src/application/commands/internal/merge-worktree-write.ts` (`attemptNonConflictTree`),
  against merge.test.ts.
- `src/application/commands/merge.ts` (the `basis` hand-off in `fastForward`,
  `fastForwardOrSquash` and `attemptMaterialiseAndApply`), against merge.test.ts.
- `src/application/commands/reset.ts` (`rebuildIndexFromCommit`, `commitRefreshed`), against
  reset.test.ts.

**Public doc pages:** none changes. Index stat data is not documented. The refusal kind change of
5a (`OPERATION_IN_PROGRESS` becomes `WORKING_TREE_DIRTY` over unmerged files under a marker)
reaches the errors page and the cherry-pick and revert docs only if they name
`OPERATION_IN_PROGRESS` for a stopped run. The documentation phase greps docs/ for
`OPERATION_IN_PROGRESS` beside cherry-pick or revert.

**Where the design's `lstat` counts are pinned.** As asserted numbers, nowhere:

| Count | Pinned? |
|---|---|
| fast-forward 5 → 3,019 | No asserted number. The merge.bench.ts floor twin is the command plus one `lstat` per entry, so it encodes "one `lstat` per entry" as the floor of a ratio. |
| cherry-pick 12 → 3,012 | No asserted number. The cherry-pick.bench.ts floor twin, the same way. |
| mixed reset 5 → 3,007 | No asserted number. The reset.bench.ts floor twin, the same way. |
| true merge unchanged at 3,020 | Not pinned by a bench (R-1437 refused a separate pass, and the design rules no bench for it). Guarded structurally: the snapshot writes what `classifyEntry` already found, with no new scan. A second scan would add no observable a test could catch without counting calls. |

- Counting syscalls by wrapping the node adapter is a call-count spy, which lesson 011 and the
  test rules ban, so no unit row asserts a count.
- The implementer of each bench step may re-measure the counts once with a throwaway harness
  outside the worktree (the shape of the r1435 count script) and record them in the bench
  header beside the ratios, never as an assertion.

**Deviations from the design's text:**

1. **Commit 5 becomes three parts and three commits.** C5.1 `test(merge): …` is test infra.
   C5.2 `fix(cherry-pick): …` covers the replay half. C5.3 `fix(merge): refresh the index stat
   data when a merge starts, as git does` covers the merge half; it is the design's message
   with "a cherry-pick or a revert" moved to C5.2. Reason: commit 5 touches 12 files against a
   ceiling of 6. The split follows the brief's rule (test infra with no `src/` delta first, then
   one fix commit per locus). Each part is red first and green at its end. The two fix halves
   share no rows.
2. **`snapshotLocalChanges` writes on both branches**, not "after `createStashCommits`" as the
   design's sketch says. A merge whose only drift is stat data has no local changes, and the
   sketch would write nothing there. The designer's own spike (the r1435 fold patch) writes on
   both branches. The unit row "Given only f drifted" in C5.3 pins it.
3. **Commit 5a writes 13 rows, not 17** (Decision candidate G2-2, recommendation A). Four
   sequence rows leave a `sequencer/todo` whose ids git abbreviates and tsgit writes in full
   (`serializeTodo`, src/domain/sequencer/todo.ts line 22). The designer's spike compared only
   the presence of `sequencer/` (its dump script lists state names, not contents), so it
   reported them green. A full comparison (D-11) is red until commit 5h. They move to 5h: cp,
   rv, mg × `cherry-pick u3 u2`, and st × `cherry-pick u3 u2`. The 5h planner adds them, red
   first, beside its 9 held rows. Ledger count unchanged: 5a writes 13 and 5h writes 4 more in
   this file. Proof (probe run while planning, `mktemp -d`, scrubbed env): over a cherry-pick stopped
   on `c`, `git cherry-pick u3 u2` exits 128 and leaves .git/sequencer/todo =
   `pick f494f64 u3` / `pick ae91824 u2`; tsgit's `stopThenRethrow` writes through
   `writeSequencerTodo`, whose `serializeTodo` writes the full id.
4. **Commit 5a's message is shortened** to fit 100 characters: "after the start refresh" becomes
   "after the refresh" (95 characters).

**Decision candidates:**

| # | Choice | Options | Recommendation |
|---|---|---|---|
| G2-1 | The floor twin of the three D-7 pairs. R-1438 says "today's command plus a bare `lstat` per entry", but after the fix "today's command" no longer exists in-process, and no option turns the refresh off. | **A.** Command level on a pool of settled copies. The floor runs the fixed command on a copy whose every entry is assume-unchanged, so the refresh skips each with no `lstat` (today's cost), then one bare `lstat` per entry. New = the command on a drifted copy. Defect = new plus a second refresh pass. **B.** A component trio (lesson 084): floor = index read plus a bare `lstat` per entry; new = the refresh helper alone; defect = it twice. The three files would then time nearly the same component. **C.** A test-only switch in `src/` to skip the refresh. | **A.** It keeps R-1438's command-level floor with no `src/` seam, and each file times its own command. Its one risk (a command dropping the flag, notably the mixed reset's rebuild) is checked before measuring, and a stop is reported if it hits. C adds surface for tests (refused: no dead options). |
| G2-2 | The four 5a sequence rows that compare `sequencer/todo` (full ids against git's abbreviated ones; red until 5h). | **A.** Hold them for 5h, written there red first. **B.** Compare only the file list of `sequencer/` in 5a (a narrowed row, against D-11). **C.** Move 5h before 5a. | **A.** It is how the design already holds the 9 no-commit rows for the same ledger entry. B narrows a row. C reorders R-1455's chain (5h needs 5e, which needs 5d and 5c, which follow 5a). |

**For the other planners:**

- The shared stat fixture is `test/integration/stat-observables.ts` (`statObservables`,
  `StatObservables`). Commit 8 imports it.
- The bench pool is `buildSettledPool` and `buildStartRefreshScratch` in
  test/bench/support/write-scratch.ts. The start-refresh row runner is local to
  start-refresh-interop.test.ts. Commits 5c, 5e and 8 add rows through it.
- 5c rewrites C5a's `except` and `unmerged` gate.

### Notes G3

**Mutated source files (Stryker bucket):**

| Commit | File | Scope | Suites |
|---|---|---|---|
| 5c | src/application/commands/internal/replay-sequence.ts | `openReplayRun`, `clearPickStopState` | cherry-pick.test.ts, revert.test.ts, replay-sequence.test.ts |
| 5c | cherry-pick.ts, revert.ts | the committed arm, the `multiPick` clear | their eponymous suites |
| 5d | src/application/primitives/internal/repo-state.ts | `MARKER_PRESENT`, `REFUSING_MARKERS`, `assertNoRefusingMarker` | test/unit/application/primitives/internal/repo-state.test.ts |
| 5d | merge.ts, pull.ts, rebase.ts, add.ts, mv.ts, sparse-checkout.ts, replay-sequence.ts | the one call line each | their eponymous suites |
| 5e | replay-sequence.ts | `applyNoCommit`, `runNoCommitReplay`, `resumeNoCommitReplay` | as for 5c |
| 5e | cherry-pick.ts | `noCommitDraft`, `writeNoCommitMarkers`, the no-commit call | cherry-pick.test.ts |
| 5e | revert.ts | the no-commit call | revert.test.ts |

**Public doc pages these commits may touch** (documentation phase):
- docs/use/commands/ pages of cherry-pick, revert, merge, pull, rebase, mv and sparse-checkout: their
  refusal sections for "operation in progress".
- docs/known-divergences.md: remove the two no-commit entries (lines 622 and 631) and, if present, the
  marker-policy and 32.61 entries.
- The errors page: no new code.

**Deviations from the design text:**

1. **5c, seqr × sequence is RED, not green** (design F table: 14 red, 4 green; here 15 red, 3
   green). The design's count comes from a probe that did not touch `keep`. The start-refresh rows
   touch `keep` and compare stat. The 5a code refuses CHERRY_PICK_HEAD over a clean index BEFORE
   `refreshIndexIfChanged`. git refreshes first: the design's 5a row "seq × cherry-pick u3 u2 …
   after the refresh" shows it. So the row fails on `keep`'s stat until 5c moves the check after the
   refresh. Proof by trace: 5a's `openReplayRun` as quoted in design "The folded unmerged-files
   refusal".
2. **5c, F states are undone with `git read-tree --reset -u HEAD`**, not `checkout HEAD -- c`. On the
   start-refresh seed, a stop on `u` also stages m and n, so `checkout HEAD -- c` leaves the index
   dirty. Probe (git 2.56.1, throwaway): after `cherry-pick u` stops, `read-tree --reset -u HEAD` keeps
   CHERRY_PICK_HEAD and MERGE_MSG, removes n, and leaves a clean status.
3. **The stop-state helper's unit row lives in cherry-pick.test.ts, not replay-sequence.test.ts.**
   It is a GUARD over a clean start. The 5c part is at the 6-file ceiling. The same applies to 5e's
   two replay-sequence rows: they run through `cherryPickRun` in cherry-pick.test.ts.
4. **5d is four commits, 5e is four commits.** knip forbids the table without a caller, and plan-lint
   blocks more than 6 files per part. The design's 5d message lands on C5d.4, and 5e's `!` lands on
   C5e.3, the part that makes the call throw. The design's 5e message is 103 characters; the
   per-part messages stay within 100.
5. **pending-rebase-marker.test.ts** (not named by the design) holds `mergeRun`, `pull`, `mv` and
   `sparseCheckoutSet` refusing under a rebase directory. C5d.2 and C5d.4 move them to a "proceeds"
   block. `pull` leaves the sweep: under a rebase directory it now goes on to a fetch with no remote.
   The policy rows pin it.
6. **The -x resume row's sequence** was settled by a probe (git 2.56.1): the unmerged index is
   restored with `checkout HEAD -- c`. With `add c` instead, git refuses the continue with "your local
   changes would be overwritten", rc 128, and leaves no footer.

**Decision candidate G3-1: the 10 policy cells that fold D's rows "already hold".** These are cp1 and
rv1 × st, cp, rv, mg, seq.
- The design's test strategy (R-1454 rows) says the planner drops any cell fold D's 17 rows already
  hold.
- The commit plan and the interop ledger count those cells among the 150 controls (5d writes 209).

Options:
- **A, keep them (209 rows, as written):** fold D's rows run on the start-refresh seed with `keep`
  touched. These run on the policy seed, untouched, with another marker set. They are not
  duplicates of the same fixture, and the ledger stays exact.
- **B, drop them (199 rows):** C5d.1 writes 70 rows, and the ledger line for the policy file becomes
  282.

**Recommendation: A.** The parts are written to A.

### Notes G4

**Mutated source files (Stryker bucket):**

- src/application/commands/internal/merge-state.ts: `clearLeftoverPickState` only, against
  rebase.test.ts (commit 5f).
- src/application/commands/rebase.ts: the two `clearLeftoverPickState` call lines in
  `replayOne` and `produceOnto` (5f), and the first lines of `replayInstruction` (5j). Both
  against rebase.test.ts.
- src/application/commands/commit.ts: the draft lines (`readDrafts`, `resolveCommitMessage`,
  the `draftSource` line), against commit.test.ts (5g).
- src/application/commands/internal/sequencer-state.ts: `writeSequencerTodo` and
  `abbreviatedEntry`, against sequencer-state.test.ts (5h).

**Public doc pages these behaviours may touch (documentation phase):**

- docs/known-divergences.md line 227: the "(sequencer) `sequencer/todo` names each commit by its
  full id" entry closes with 5h. Remove it in the documentation phase, as the design does for
  5e's entries.
- The commit command page under docs/use/commands/ (the empty-message draft: `MERGE_MSG` is now
  used without a marker) and the rebase page (leftover markers at a pick, and `AUTO_MERGE` kept
  by drops), if they describe those behaviours.

**Deviations from the design's text:**

1. **5g writes 7 rows, 5h writes 13** (the design says 8 and 12). Of the 4 edge L cells,
   `cpNX-commit` (`cherry-pick -n u3 x u4`, `add c`, `commit`) also compares `sequencer/todo`:
   git keeps the stopped no-commit `sequencer/` after the commit, with abbreviated ids. Proof:
   the R-1455 spike's git copy `r1455/prev/f1/f1/cpNX-commit/git-x/.git/sequencer/todo` holds
   `pick 14bc925 x\npick 6c4b83d u4\n`. The row is red at 5g after 5g's fix, so it moves to 5h
   (D-11: never narrowed, written where it goes green). Totals are unchanged: the ledger's
   cherry-pick + revert count stays 48.
2. **The squash rows of 5g use a conflicted `merge --squash x` resolved with `add`**, not a clean
   squash. A clean `git merge --squash` writes `SQUASH_MSG` alone. Probe, git 2.56.1, scrubbed,
   in a `mktemp -d`: on the seed, `merge --squash u3` leaves `SQUASH_MSG` and no `MERGE_MSG`;
   `merge --squash x` (conflict) leaves both, with `MERGE_MSG` = "\n# Conflicts:\n#\tc\n". The
   editor-form commit then takes the `SQUASH_MSG` text in both tools today, so both squash rows
   are GUARDs. The non-empty prepend is pinned by 5g's unit row 2.
3. **5h's interop count: 12 red, 1 GUARD.** Under `core.abbrev=no` git writes full ids, as tsgit
   does today, so that row passes before the fix. The design's "12 rows" are all written. One is
   a GUARD, and the step classifies it from its run.
4. **5f leaves `meldGroupMember` (squash and fixup lines) without the clearing call**, as the
   design's call sites say (`produceOnto` and the flat pick). git's per-line block also covers
   squash and fixup, but such a line always follows a pick that has just cleared, so no
   reachable state differs. If the session wants the git-shaped placement, the alternative is
   one call in `replayInstruction` after the `drop` test, in place of the one in
   `produceOnto`.
5. **5f's 5 edge N rows and 39 rows use 5d's seed.** The designer's spike built them on the
   R-1455 seed, which adds `dir/d` and `other/o2`. The rows compare the two tools on one state,
   never a literal id, so the extra paths change no verdict. The `sqr` state (5f) and the `aml`
   state (5j) are not in 5d's state list. Each part adds its arm to the seed.

**Decision candidate:**

| # | Choice | Options | Recommendation |
|---|---|---|---|
| G4-1 | How to read 5h's measurement rule when the counts show one `readdir` of the line's own fan-out directory per object source per line (what `scanLooseIn` does: abbreviate-object-id.ts → resolve-oid-prefix.ts line 101, no listing cache) and a constant number of `.idx` reads (the registry memoises `pack.index()`, pack-registry.ts line 463). The design's Cost paragraph calls that git's own cost ("one loose-directory read per object source, as git does for each line"). Its Test strategy sentence lists "a loose-directory listing … per line" as a trigger. | A: no bench pair. The trigger is R-1461's "a scan of the object store per line": more than one fan-out directory listed per line, or an `.idx` read per line. B: a bench pair whenever any fan-out listing happens per line (the literal Test strategy sentence). The part then has 7 files, the bench file having no `src/` delta. | **A.** R-1461 is the binding text and says "a scan of the object store". One directory of 256 is not a scan. The cache that would remove the per-line listing is refused by R-1461 itself. Part C5h is written to A, and its step 9 adds the pair if the counts exceed A's bound. |

**Dependencies on parts other planners write** (read them before running these parts):

- Commit 5d's `test/integration/pending-marker-policy-interop.test.ts`: its seed builder, cell
  runner, verdict mapping and pull-rebasing act. 5f and 5j extend them as stated. If 5d's
  runner cannot take multi-step cells, 5f adds an optional `steps` member to its row type.
- Commit 5e's no-commit block in `cherry-pick-interop.test.ts` and `revert-interop.test.ts`
  (its `none` builder, its cell table and its twin step runner). 5g and 5h add cells.
- Commit 5's `test/bench/cherry-pick.bench.ts`. It is touched only if G4-1 resolves to B or the
  measurement exceeds A's bound.

### Notes GX

Written by the session while assembling the plan: the four rows part C5a held for commit 5h,
which the planner of commit 5h could not see. No mutated source file. No public doc page.

**Names the creating parts define** (they win over any name a later part assumes):

- test/integration/unmerged-state-fixtures.ts — the unmerged seeds (parts C1a, C1b.2).
- test/integration/stat-observables.ts — `statObservables` (part C5.1); the bench helpers
  `buildStartRefreshScratch` and `buildSettledPool` in test/bench/support/write-scratch.ts.
- test/integration/sparse-checkout-twin-fixtures.ts — `TwinRow`, `TwinCommand`,
  `createSeedCache(prefix)` with `run(row)` and `dispose()`, `rowsOn`, `onThisPlatform`,
  `sparseState`, `flagOutState`, `STATES`, `COMMANDS`, `LEAVING`, `ENTERING`, `LEAVING_DEEP`
  (parts C5i.1, C5k.1). Parts C5l to C5o, C13.1 and C14.1 assumed other names for the same
  things (a row of seed, states and verb; `seedRepo`, `runCell`): they use these.
- test/integration/merge-file-labels.ts — the octopus label check (part C6.1).

**Decision candidates the planners raised, taken as recommended** (mechanics; none changes
behaviour): the stage-zero types on the entry builders; the bench floor twins built on
assume-unchanged copies or at component level; the commits split in several commits to stay
within six files (1b, 5, 5d, 5e, 5i, 5k, 5m, 6, 8, 9, 13, 14); the forged-stat rows that check
and retry within one second; no bench pair for the todo abbreviation unless the measurement
shows a scan per line; the ten marker-policy cells kept beside the rows that already cover
them.

**Rows that moved between commits, with the reason:** 4 start-refresh rows from 5a to this
part; 1 cherry-pick row (`cpNX-commit`) from 5g to 5h; the octopus stat row to 8; the
`rebase -r, at a merge` × rdc row to commit 4 (part 5).

### Notes G5

**Mutated source files (Stryker bucket):**
src/application/primitives/internal/verify-uptodate.ts limited to `createUptodateJudge` and
`judgementOf`, against verify-uptodate.test.ts.
src/application/commands/internal/apply-sparse-checkout.ts limited to `isDirtyEntry`,
`partition` and `assembleEntries`, against its eponymous suite.
src/domain/git-index/index-entry.ts limited to `withSkipWorktree`, against index-entry.test.ts.

**Public doc pages:** docs/use/commands/sparse-checkout.md lines 60-61 (edited in C5i.2). The
documentation phase may add one line for 5k: an entry a verb flags out keeps its
assume-unchanged and intent-to-add bits and its stat data. No api report, barrel or error page
moves.

**For the planner of commits 5l to 5o (and 13, 14), the fixture contract.** Reuse
test/integration/sparse-checkout-twin-fixtures.ts. Add rows as entries; never fork the runner.

- Types: `SeedName`, `StateName`, `TwinCommand { label; git; tsgit; patternFile? }`, `Baseline =
  'settled' | 'drifted'`, `TwinRow { label; seed; baseline; states; command; posixOnly }`,
  `TsgitOutcome` (`resolved` / `refused` with `data`), `TwinRun { gitRepo; tsgitRepo; git: {
  exitCode; stderr }; tsgit }`, `SparseState`, `FlagOutState extends SparseState { entries;
  diffFiles; refreshed }`, `EntryObservables { path; zero: { ctime; mtime; dev; ino; size };
  flags }`.
- Functions: `createSeedCache(prefix): Promise<{ run(row): Promise<TwinRun>; dispose() }>`;
  `rowsOn(pairs: ReadonlyArray<readonly [TwinCommand, SeedName]>, states:
  ReadonlyArray<StateName>, baseline: Baseline): ReadonlyArray<TwinRow>` (one row per state ×
  pair, one state each; a composite cell, for example `skipWorktreeAbsent` + `ignored`, is a
  row literal with `states: [...]`); `onThisPlatform(row)`; `sparseState(repo)`;
  `flagOutState(repo)`; `warnedPaths(stderr, header)`; `gitReport(stderr)`;
  `sparseReport(outcome)`; constants `NOT_UP_TO_DATE_WARNING`, `UNMERGED_WARNING`,
  `DRIFT_DATE`, `CONE_NARROWED`, `NON_CONE_NARROWED`, `CONE_WIDENED`.
- Records: `STATES` (add `deleted`, `deepDeleted`, `assumeUnchangedDeleted`, the untracked,
  ignored, nested-repository and expect-files states as new keys), `COMMANDS` (all named in
  the parts above), seeds `full`, `wide`, `nonConeWide`, `narrow`, `wideBranch`, `marker:<13
  states>`, `deepFull`, `deepWide`, `deepNonConeWide`, `deepNarrow` (if C5k.1 kept it),
  `deepNarrowAssumeUnchanged`, `deepNonConeNarrowAssumeUnchanged`, `writers`.
- Exported pairs: `LEAVING`, `ENTERING` (C5i.1) and `LEAVING_DEEP` (C5k.1). The flag-out
  file's comparison is `flagOutState`, which lists empty directories through `diskOf` (5l's and
  5m's directory rows). The up-to-date file compares `sparseState` and exports nothing.
- 5l adds its 4 held `deleted` rows to the up-to-date file through `rowsOn(LEAVING, ['deleted'],
  'settled')`. 5m adds the 2 cone `skipWorktreeAbsent` rows as `[setCone, 'full']` and
  `[reapplyCone, 'wide']`.
- 5m's warning header for kept directories is new: add a constant beside the two above and
  extend `gitReport` or `sparseReport` with the optional `untrackedDirectories`.

**Deviations from the design text:**

1. Commits 5i and 5k are each split into a test-infra part and a fix part (four commits for
   two). The rule: at most 6 files per part. Infra with no `src/` delta lands first, all GUARD.
   Row totals are unchanged: up-to-date file 50 (C5i.1) + 41 (C5i.2) + 4 (C5k.2) = 95 of the
   ledger's 101 (5l and 5m add 6); flag-out file 3 (C5k.1) + 42 (C5k.2) = 45. The red counts
   match the design: 41 at 5i and 42 + 4 at 5k.
2. C5i.1 migrates 14 existing unit tests (6 in apply-sparse-checkout.test.ts, 8 in
   sparse-checkout.test.ts) from zero-stat entries to recorded-stat entries. Proof: in a
   throwaway copy of the worktree with the designer's judge (r1463/spike-src) and no other
   change, `vitest run --project unit` over the 13 sparse-touching suites gave `Tests 14 failed
   | 1133 passed`, exactly those 14 "clean file is removed" rows. The design's commit plan does
   not mention them.
3. The rows replace "wait one second, then refresh" with `settleFresh` (explicit whole-second
   file times 10 s old, refresh, index dated now) and the designer's `touch -t 202001010000`
   with `utimes` to `DRIFT_DATE`. The held 13 rows set `DRIFT_DATE` on every work file in place
   of relying on a copy's new inode (git for Windows reports no inode). Same states, no
   wall-clock dependence.
4. `racy` dates the index to the file's own mtime (by construction) rather than relying on the
   refresh landing in the file's second.
5. The forged default-config cell checks its precondition (the rewrite's ctime second equals the
   ctime git recorded) and retries up to 5 times, starting early in a second. It throws by name
   if the precondition cannot be met. This answers the design's note on 3 forged cells red under
   parallel load. `forgedDefault` and `madeExecutable` rows are POSIX-only.
6. `ls-files -s -v` and `ls-files --debug` are plain reads, as the designer's dump and flag
   scripts read them, not the `-c sparse.expectFilesOutsideOfPatterns=true` as-stored read
   of skip-worktree-uptodate-fixtures.ts. The design's verdict tables were pinned that way.
7. The marker seeds drop seed3.sh's `u4`, `u5`, `ff` branches and the `origin` remote: no
   sparse row reads them, and both twins come from one seed.

**Decision candidates:**

| # | Choice | Options | Recommendation |
|---|---|---|---|
| G5-1 | How the forged default-config rows keep the recorded ctime second | A: verified forge with bounded retry, starting early in a second (as written). B: patch the index entry's ctime after the forge by rewriting `.git/index` in the test, which stops being a git-written state. C: drop the 4 default-config forged rows and keep the `core.checkStat=minimal` ones, a narrowing that needs a ruling against D-11. | **A.** git writes the state, the precondition is asserted, the verdict never rests on timing. |

### Notes G6

**Mutated source files (Stryker bucket):** src/application/commands/internal/apply-sparse-checkout.ts
(`absentNewlyFlagged`, the prune call, `highestOutsideCone`, `candidateDirectories`,
`holdsUntracked`, `cleanSparseDirectories`, `enteringEntry`, `assembleEntries`, `partition`),
against apply-sparse-checkout.test.ts; src/domain/sparse/cone.ts limited to
`coneDirectoryMatcher`, against cone.test.ts and cone.properties.test.ts;
src/application/commands/sparse-checkout.ts limited to `coneOpts`, `applyAndPersist`,
`sparseCheckoutReapply` and `toApplied`, against sparse-checkout.test.ts.

**Public doc pages (documentation phase):** docs/use/commands/sparse-checkout.md — the
`SparseCheckoutAppliedResult` block (:12) gains `untrackedDirectories?`; the behaviour list (:60)
gains: a cone verb removes tracked directories outside the cone with their ignored files, ignored
directories and ignored nested repositories (data loss copied from git), keeps and reports one
holding untracked content; an entry brought back keeps its assume-unchanged bit; under
`sparse.expectFilesOutsideOfPatterns` a flagged entry is left (and in cone mode its directory may
be removed with a modified file). `reports/api.json` is regenerated in part C5m.2.

**Assumed shapes of files other planners create (reconcile before the parts run):**

- test/integration/sparse-checkout-flag-out-interop.test.ts (commit 5k): a row is (seed, states
  joined by `+`, verb); a state table maps a name to a preparer run in both copies; a verb table
  maps a name to the git argv, the optional pattern file written first, and the typed tsgit call;
  a four-verb helper builds `full`×`setc`, `full`×`setn`, `wide`×`reapc`, `nwide`×`reapn`; seeds
  `full`, `wide`, `nwide`, `narrow`, `narrowau`, `nnarrowau` built once in `beforeAll` with pinned
  dates; the snapshot lists every work-tree path with empty directories, `ls-files -s -v`, the stat
  observables, the raw flags, refs, state files, sparse files and the verdict; the verdict compares
  `retained` (and from 5m on `untrackedDirectories`) with the paths git's warnings name; link rows
  are filtered off POSIX in the row array (`flatMap`/`filter`). Verbs `addc`, `addn`, `dis`,
  `setw`, `setwn`, `reapw`, `reapwn` exist for 5k's 8 entering rows. If 5k uses other names, the
  parts here use 5k's names; the rows are data. Parts C5l, C5m.2, C5n, C5o add states; C5o adds
  the `nnarrow` seed; C5m.2 adds the nested-repository template if 5k has none.
- test/integration/sparse-checkout-uptodate-interop.test.ts (commit 5i): seed × state × verb rows
  as `ocell.sh` builds them; its snapshot must list directories (else the 6 held rows of C5l and
  C5m.2 pass before their fixes, which the parts treat as a blocker).
- The shared judge `createUptodateJudge` (5i) and `withSkipWorktree` (5k) are used as the design
  names them.

**Deviations from the design text:**

1. Commit 5m is split in three parts: C5m.1 (the domain matcher and the engine, no public change,
   `refactor(sparse-checkout):`), C5m.2 (the design's commit, the wiring, the public field, the
   interop rows, `reports/api.json`), C5m.3 (the bench pair, test infra). Reason: the single commit
   would edit 10 files; the split keeps every commit red-first (the engine rows in C5m.1, the
   interop rows in C5m.2, red until the commands pass `inConeDirectory`) and each part at 5 files or
   fewer. Rule followed: the 6-file ceiling; the engine half has no public surface.
2. Commit messages shortened to 100 characters or fewer: 5l (111 → 91), 5m (144 → 100), 5o (128 → 98).
3. `coneDirectoryMatcher` is imported from src/domain/sparse/cone.ts, not added to the sparse
   barrel: the barrel is re-exported by src/domain/index.ts, which lands in `reports/api.json`; the
   design's surface row says the matcher stays internal.
4. The tracked-path skip of the 5m walk moves to 5o: no tracked file can stand in a candidate
   directory before 5o (an uncovered branch at 5m); 5o's `expmod` rows reach it.
5. The 5l `skipWorktree` filter is dropped in 5o's REFACTOR (dead once `alreadyFlagged` exists).
6. The bench pair (part C5m.3): the design makes it conditional on the planner's measurement. A
   probe of the leading-directory pass (`buildConeSpec(['src/app', 'docs'])`, 100,000 paths,
   15 runs, median) measured 21.35 ms per 100,000 entries, above the 1 ms threshold, so D-7's pair
   is owed (probe: <scratchpad>/g6probe/cost.test.ts, run with the worktree's vitest).

**Probes run while planning (git 2.56.1, scrubbed `GIT_*`, mktemp throwaways):**

- A tracked directory holding a populated gitlink (`other/sm`) under cone `set dir`: git and tsgit
  both leave the gitlink `H` (unflagged), so the directory is no candidate; no row needed
  (<scratchpad>/g6probe/gitlink.sh, seed.sh, p.test.ts).
- An exclude `other/nr/*` over a nested repository `other/nr`: git keeps `other/` and warns — the
  `.git` test fires before the walk descends; pinned by a C5m.1 unit row (<scratchpad>/g6probe/rules.sh).

**Decision candidates:**

| # | Choice | Options | Recommendation |
|---|---|---|---|
| G6-1 | The surviving set of the 5l prune | A: `new Set()` (no survivor): a directory holding a written file is never empty, so the result is the same and no equivalent mutant exists. B: `survivingDirectoriesOf(written paths)` as the design writes it: saves an `rmdir` attempt per such directory, but its mutant is equivalent. | **A.** Same end state, no equivalent mutant; the saved `rmdir` is on a rare path (an absent excluded entry sharing a directory with a written entering file). |
| G6-2 | The cost gate of the cone cleanup | A: the bench pair of part C5m.3 (the design's rule for a pass at or above 1 ms per 100,000 entries; measured 21 ms). B: no bench row, the measurement stated in the PR (D-7's counter-case, which the measurement does not meet). | **A.** |

**Out-of-perimeter finding:** see the final report (IMPACT line); not planned.

### Notes G7

**Mutated source files (Stryker bucket):**

- src/application/commands/internal/octopus-merge.ts, limited to `mergeOneFile`,
  `unpackedFileLabels`, `drawDistinct`, the add/add arm and `storeHoldsEmptyBlob`, against
  octopus-merge.test.ts (and merge.test.ts for the resolve row).
- src/application/primitives/internal/stage-temp-file.ts: an `export` only; its suite as is.
- src/application/primitives/internal/stat-conflict-index.ts whole, against stat-conflict-index.test.ts.
- src/application/commands/internal/merge-worktree-write.ts, limited to the returned set
  (`writtenPaths`) and `withConflictStopStatData`, against merge.test.ts.
- src/application/commands/merge.ts and src/application/commands/internal/octopus-worktree.ts,
  limited to the lines that hand the written set and the index to the helper, against
  merge.test.ts (octopus-worktree.test.ts too).

**Public doc pages:** none changes. The ledger entries the labels and the add/add close
(docs/known-divergences.md: 32.83 near line 344; "(merge -s resolve)" near lines 221 and 537, the
add/add shape only) are removed by the documentation phase, as the design says (its line ~5510);
no part edits the ledger.

**Assumption on commit 5 (another planner):** the shared stat helper is a fixture module exporting
`statObservables(dir)` with the design's shape (`{ zeroes, dirty, refreshed }`, design Test
strategy "The stat fold rows" and "The start-refresh rows", R-1439), and the start-refresh file has
row arrays its C8.1 rows can join. C8.1 tells the implementer to locate the helper by grep and use
its actual name and shape unchanged.

**Deviations from the design text:**

1. Commit 6 is split into C6.1 (test infra: the label check module and one octopus writer row
   rewritten on the given bytes) and C6.2 (the fix), because commit 6 touches 7 files and the
   plan-lint ceiling is 6. The design puts the label helper inline ("through one helper"); it is a
   shared module because commit 8's stat file uses it too.
2. Commit 8 is split into C8.1 (the fix, its unit and interop rows) and C8.2 (the bench pair plus
   the gate record), same ceiling. The octopus unit row of commit 8 goes in merge.test.ts through
   `mergeRun` (design: octopus-worktree.test.ts), for the same reason.
3. Commit 7: the design says it adds no row; the task asks for unit rows for the extracted
   function. C7 adds 4 direct rows for `conflictStopStatOf` (red on the missing export), the
   existing rows staying as GUARDs.
4. The task text says `buildConflictIndexEntries` "stops zeroing" unchanged and line-merged
   entries; the design keeps it pure and replaces its zero stat in a later pass
   (`withConflictStopStatData`). C8.1 follows the design: same observable result.
5. `StepInput.remoteName` is dropped with `mergeOneFile`'s `remoteName` (the design names only the
   parameter): it has no other reader (no dead code).
6. The racy row compares status through the existing porcelain v1 helpers (`porcelainOf`,
   `gitPorcelain`) where the design says porcelain v2: the XY fields compared are the same data.
7. The designer's probe octo.sh tests `*diff3*` before `*zdiff3*`, so its zdiff3 cells ran under
   diff3 (proof: octo.sh line 13). C6.2's zdiff3 row sets zdiff3 for real; if it is not green after
   GREEN, that is a blocker, not a narrowing.

**Decision candidates (the parts are written to the recommendation):**

| # | Choice | Options | Recommendation |
|---|---|---|---|
| G7-1 | How commit 6 fits the 6-file ceiling | A: C6.1 test infra (label module + the octopus writer row asserts the given bytes) then C6.2 fix. B: one 7-file part with a note (plan-lint blocks it). C: move the export of `randomSuffix` into its own `refactor` commit (adds a source commit the design does not have). | **A** |
| G7-2 | Level of the R-1434 bench pair | A: component triple over `withConflictStopStatData` on a stopped 2,000-file fixture (floor = bare `lstat` per written path), as the file's gated virtual-base pair. B: end-to-end `merge.run` stops: today's stop no longer exists after the fix, so the floor twin cannot be built without a test-only switch in `src/`. | **A** |
| G7-3 | Where the bench lands | A: its own test-infra commit after the fix (C8.2), the ceiling forcing the split. B: inside C8.1 by moving the 4 start-refresh rows out (they would land green, not red first). | **A** |

### Notes G8

**Mutated source files (Stryker bucket):** src/application/commands/internal/check-out-skipped-changes.ts
whole, against check-out-skipped-changes.test.ts; src/application/commands/stash.ts limited to
`settleCleanIndex`, the clean and `would-overwrite` arms of `settleIndex`, the `applied` arm of
`reportApply` and `movedAsideOf`, the return of `stashPop`, `applyUnderLock`, `withoutSkipOnStaged`
and `keepingUnchanged`, against stash*.test.ts; src/application/primitives/apply-merge-to-worktree.ts
limited to `materialiseConflict` and `keepingSkipWorktree`, against apply-merge-to-worktree*.test.ts.

**Public doc pages** (documentation phase): docs/use/commands/stash.md lines 36-56 (the
`apply`/`pop` result shapes gain `movedAside?`), line 109 (the checkout of a changed skip-worktree
path: now the side copy and the work-tree `.gitattributes` first), line 233 ("reading attributes
from the result index"), the `--index` behaviour on a skipped path; docs/use/commands/merge.md,
rebase.md, pull.md where they describe the autostash (a side copy can appear, nothing reported);
cherry-pick.md, revert.md, rebase.md on a conflict stop over a skip-worktree path; and
docs/known-divergences.md: remove the 32.85 entry and the present-file side-copy entry (R-1426).

**Deviations from the design's text:**

1. Commit 9 is two parts and two commits (`fix(stash)` then `feat(stash)`), decision candidate G8-1.
   Reason: the whole commit edits 7 files (two sources, the barrel, `reports/api.json`, two unit
   suites, the interop file), over the 6-file ceiling that plan-lint enforces. Commit 9's first
   part's 61 rows compare everything but the warning block; commit 9's second part adds that
   assertion red first. Commit 9's rows' red count is kept (55, plus 40 red on the report in the second part).
2. The internal pair type is the public `StashMovedAside`, imported type-only by
   check-out-skipped-changes.ts, rather than a separate internal `MovedAside` that "is" it (one interface).
3. The R-1417 matrix's tsgit `stash pop` kind is `applied` (not "popped"); refusal rc 128 is
   pinned from the design. The ledger and `--index` cells' flags were re-probed while planning
   (git 2.56.1): the "f1" and non-cone ledger cells leave `S a/f`, the base-bytes cell `H a/f`.
4. The design names "18 cells" for `--index` without listing them: the 18 are the cells the
   design's spike ran (its last comparison), listed in commit 11's table: 6 red, 12 guards.
5. `settleNonRacy` replaces Part 6's plain `update-index -q --refresh` after the copy: the probes
   that set a bit after the refresh slept a second to avoid racy entries; `settleNonRacy` does it
   without a sleep.

**Decision candidate G8-1** — how commit 9 lands (7 files):

| Option | What | Cost |
|---|---|---|
| A (recommended) | Two parts: `fix(stash): move the file at a skipped path aside …` (side copy, 61 rows) then `feat(stash): report the files stash apply and stash pop move aside` (public type, barrel, api.json, report rows, warning assertion) | One extra commit; the first commit's stash rows assert the warning block only from the second commit on (red first there) |
| B | One commit with an inline anonymous `movedAside` element type: no `StashMovedAside`, no barrel edit (6 files) | Drops the design's named public type |
| C | One 7-file commit | plan-lint refuses it |

**Probes run while planning** (git 2.56.1, scrubbed `GIT_*`, `mktemp -d`, script files under the
scratchpad's `g8/` directory): `rebase -r` at a pick, pull `--rebase`, pull merging and a merge over
a 2-base virtual base over a skipped absent `p` → `S p`, `p` = "y"; the autostash conflict
`rebase -i --autostash`, pull merging and pull rebasing → rc 0, `S p`, `stash@{0}: autostash`; the
`--index` cells listed in deviation 3; the two-path warning block order (`p` then `q`).

### Notes G9

**Mutated source files (Stryker bucket):** src/domain/git-index/index-entry.ts (limited to
`flaggedOutEntry`, against index-entry.test.ts); src/application/primitives/internal/flag-out.ts
(whole, against flag-out.test.ts); src/application/primitives/materialize-tree.ts (limited to
`assembleIndexEntries`, against materialize-tree*.test.ts);
src/application/primitives/apply-merge-to-worktree.ts (limited to `buildUnmergedIndex` and its
call, against apply-merge-to-worktree*.test.ts); src/application/primitives/internal/sparse-movers.ts
(limited to `withRetiredSkipped`, against sparse-movers.test.ts);
src/application/primitives/internal/read-gitignore.ts (limited to `skippedGitignoreIds`,
`readSkippedGitignoreIds`, `readGitignoreBlob`, against
test/unit/application/commands/internal/read-gitignore.test.ts);
src/application/primitives/internal/ignore-evaluator.ts (limited to `buildIgnoreEvaluator` and
the pass-through of `index`, against
test/unit/application/commands/internal/build-ignore-evaluator.test.ts). C14.2's call sites
change no output: a dropped argument is not a Stryker mutation; nothing to triage there.

**Public doc pages:** none of these commits adds a code, a type or a field. Behaviour pages that
describe ignore rules or sparse checkout may mention that a skip-worktree `.gitignore` absent
from the work tree still applies, and that `checkout` and `merge` then overwrite or remove files it
ignores (D-4): the documentation phase decides.

**Assumptions about other commits** (stop with a blocker if one is false): 5k added the domain
`withSkipWorktree` in index-entry.ts and created the flag-out interop file with a seed builder,
a cell runner and a state reader (named here `seedRepo`, `runCell`, `flagOutState`); commit 5
moved R-1433's stat helper to a shared fixture module (named here `statObservables`); 5m
defined the `trackedign` state in the flag-out file and calls `createIgnoreSession(ctx)` in
`cleanSparseDirectories` after `lock.commit`, with the committed entries in scope; commit 7
moved the per-entry conflict-stop stat rule into `conflictStopStatOf`, keeping the lossy
pass-through of `withConflictStopStats`; commit 8 makes the merge conflict-stop row green; commit
12's `keepingSkipWorktree` runs only with sparse checkout off.

**Deviations from the design's text:**

1. Commit 13 is two parts and two commits (C13.1 with the design's message shortened by "the" to
   fit 100 characters: 101 → 97; C13.2 `fix(cherry-pick):`). The commit edits 11 files; split by
   writer: the shared rule with the checkout-family writer (10 of 11 red rows), then the replay
   conflict stop. The `materialize-tree.test.ts` writer row sits in C13.2 as a GUARD because
   C13.1 is at the 6-file ceiling and the interop rows, which are red there, prove the writer.
2. Commit 14 is two parts and two commits: C14.1 (the design's message) carries every red row;
   C14.2 (`perf(ignore):`) is R-1477's pass-through for the callers that hold the index, with no
   red row because it changes no output. Proof that the 2 cone rows go green in C14.1 already:
   the design places 5m's cleanup after `lock.commit` (design "The folded directory cleanup",
   "runs after the index is committed"), and `invalidateIndexCache` runs on commit
   (read-index.ts doc of `readIndex`), so the lazy `readRawIndex` sees the new bit.
3. The pull row uses the twin harness's forked pull build, so it is a clean true merge, not the
   `l` seed's fast-forward pull; both reach `assembleIndexEntries` through
   `materializeTreeJudging` (pull.ts `fastForwardWorkTree` line 435 → `materializeTree`;
   merge-worktree-write.ts line 94 → `materializeTreeJudging`). Its expected index adds `S
   z/keep` (the harness puts `z/keep` in every commit, outside the cone).
4. The `l` seed uses `IDENTITY_CONFIG` and `MERGE_ENV` in place of the probe's `a` identity, so
   the commits and stashes both tools write match; the probe's `remote add self` is dropped (no
   row uses it).
5. `buildUnmergedIndex`'s change is observable only for a lossy path: for any other path
   `withConflictStopStats` puts the prior entry back before `withRetiredSkipped` flags it. The
   unit row for it uses a lossy name (C13.2 step 4), so that branch is pinned, not equivalent.
6. The reader's unit rows extend the existing suites under test/unit/application/commands/internal/
   (read-gitignore.test.ts, build-ignore-evaluator.test.ts) rather than new eponymous files
   under primitives/internal: those two suites are the reader's and the evaluator's only unit
   suites today.

**Decision candidates:** none open; the parts follow the design's settled candidates 64 to 67.
The C14.2 split is a sizing choice, not a design choice: options were (A) the pass-through in
its own `perf(ignore):` part (written), (B) one 10-file part with a sizing note, (C) the
cleanup pass-through only. A is recommended: it keeps every red row in C14.1 and R-1477 whole.

### Notes G10

**Mutated source files (Stryker bucket, design Gates):**
src/application/primitives/internal/clear-skip-worktree-from-present-files.ts limited to
`clearSkipWorktreeFromPresentFiles`, `clearSkipWorktreeFromPresentFilesUnder` and the two private
helpers they now share (`clearScopeOf`, `clearWithin`), against
clear-skip-worktree-from-present-files.test.ts; src/application/commands/internal/apply-sparse-checkout.ts
limited further to `readIndexUnder` and its call line, against its eponymous suite;
src/application/commands/sparse-checkout.ts limited further to the `startConfig` hand-offs in
`applyAndPersist`, `sparseCheckoutSet` and `sparseCheckoutAdd`, against sparse-checkout.test.ts.
Expected mutants: the `readIndexUnder` conditional is killed both ways (always `readIndex`: A1, S1;
always the clear-under with no config: A2 dereferences `undefined`). The three object literals
carrying `startConfig` are required-shaped, so their `{}` mutants are compile errors under the
typescript checker. `add`'s hand-off is therefore not an equivalent survivor, though its value
equals the config now.

**Public doc pages (documentation phase):** docs/use/commands/sparse-checkout.md, behaviour list.
A `set` started with sparse checkout off leaves a present file whose bit was set by hand outside
the patterns as it is (file, bit, stat data, not retained). In cone mode it removes that file's
directory when every entry there carries the bit, edits included (D-4, candidate 68). No api
report, barrel, error code or ledger entry moves.

**Commit split (sizing rule, not a design change):** design commit 15 edits 8 files. C15.1 is test
infra with no `src/` delta (fixture module and the 8 GUARD rows). C15.2 is the behaviour-preserving
second entry point of the read clear with its own unit rows (red on the missing export). C15.3 is
the design's commit and message, with every red row. Row totals are unchanged: 16 rows in the
flag-out file (8 GUARD in C15.1, 8 red in C15.3), so the ledger reads 231 → 247.

**Deviations from the design's text:**

1. Three commits for one (above). C15.2's message is `refactor(index): clear the skip-worktree bit
   of present files under a given sparse config` (89 characters). C15.1's is `test(sparse-checkout):
   add the hand-flagged states, the raw index bits and their guard rows` (90). C15.3 keeps the
   design's message (95).
2. `handFlaggedRewritten` does not sleep past the second. The `settled` baseline already dates
   every work file 10 s back, so a write now is in another second. `handFlaggedTouched` uses
   `DRIFT_DATE` (UTC) for the designer's local `touch -t 202001010000`. `handFlaggedForged` uses
   `lstat` + `utimes` for `cp -p` + `touch -r`. Same states, as in C5i.1's ports (proof: the design's
   "R-1479 rows" state table; <scratchpad>/r1479/wcell.sh `hsame`, `hdrift`, `hforgedmin`).
3. The design's unit row for apply-sparse-checkout.test.ts lists "no start config" as a second
   Then. It is a GUARD (A2): it passes at commit 14, since it is today's path. The sparse-checkout.test.ts
   "sparse already on" row is a GUARD (S2) for the same reason. The 4 clear-skip rows are RED in
   C15.2, on the missing export.
4. The clear refactor shares a private `clearScopeOf` / `clearWithin` pair instead of the spike's
   duplicated guards (<scratchpad>/r1479/ed_w.py repeats the work-tree and candidate checks in the
   new export). Behaviour is the same, and no duplicated guard becomes an equivalent mutant.

**Candidate 68 is settled** (R-1481, answer A, written): the cone row over the modified hand-flagged
file and unit row S3 assert git's removal.

**Decision candidates:** none open. Candidate 69 is settled (R-1480, answer A, written). The split is
a sizing choice: (A) the three parts written; (B) two parts, with C15.2 folded into C15.3 at 7
files, which plan-lint refuses; (C) the clear-skip refactor folded into C15.1, which mixes a `src/`
change into a test-infra commit. **A** is recommended.

**Probes:** none run while planning. The red/GUARD split of the 16 rows comes from the designer's
runs (<scratchpad>/r1479/w1s.spk.cmp on the R-1473 spike = commit 14: 8 `DIFF`, 8 `MATCH`;
w2s.w.cmp with the fix: all 156 `MATCH`). The fields each red row fails on are taken from the
`DIFF` bodies (for example, `full_hdrift__setn` differs only on the raw bits and the report, which
is why `rawBits` is needed).
