<!-- cspell:ignore uptodate lstat ENOENT ENOTDIR EACCES ctime trustctime checkstat filemode oneway twoway ignorecase expectfilesoutsideofpatterns sparsecheckout inode APFS -->
# Design — reset-hard-skip-worktree-refusal

> Brief: backlog 32.108. `reset --hard` overwrites or deletes an edited skip-worktree file that git
> refuses to touch. Expected: git's refusal, before any write. Pin `checkout -f` over the same
> states first.
> Status: draft, self-reviewed ×3. Decision candidates DC1–DC8 open.

## Context

git runs every index-and-worktree move through `unpack_trees`. When a merge function replaces or
removes an index entry, it first calls `verify_uptodate(old)`. That function ends in
`verify_uptodate_1`. An entry marked up to date is trusted, unless it carries `CE_VALID`
(assume-unchanged) or `CE_SKIP_WORKTREE`. git's comment there says those two bits "cheat", so a
flagged entry is checked again against `lstat` with `ie_match_stat(…,
CE_MATCH_IGNORE_VALID|CE_MATCH_IGNORE_SKIP_WORKTREE)`. That check reads the stat fields only. It
reads content only for a racy entry. An entry passes when `lstat` says `ENOENT`. It fails when the
stat data differs, and on every other `lstat` failure. Under sparse checkout, `verify_uptodate`
skips an entry whose new state is skip-worktree (`CE_NEW_SKIP_WORKTREE`). When git replaces a
skip-worktree entry (`merged_entry`), it moves the old `CE_SKIP_WORKTREE` onto the new entry ("Migrate
old flags over"). With sparse checkout off, the written file therefore keeps its `S` bit. This
reading of git's code guides the design. The authority is the pinned matrix below: every claim in
this document comes from a row of it.

tsgit's forced one-way materialise
(`src/application/primitives/materialize-tree.ts` `materializeTreeJudging`, `force: true`,
`forceRewriteAll: true`) runs no up-to-date check on a skip-worktree or assume-unchanged entry that the
target changes or deletes. The apply's pre-flight (`preflightOf` in
`src/application/primitives/apply-changeset.ts:396`) is `undefined` when forced, or untracked-only
when `untrackedOccupants: 'protect'`. The index assembly (`mergeNewIndexEntries` →
`pickEntry`, `materialize-tree.ts:242–270`) builds each written entry from a fresh stat. It keeps
`assumeValid` on a same-blob rewrite (`keepsAssumeValid`), but never keeps `skipWorktree`.

The non-forced paths already refuse an *edited* skip-worktree file. Unlike git, they hash the file
when its stat differs. A skip-worktree file rewritten with the same bytes therefore passes in tsgit,
where git refuses on stat alone. For assume-unchanged entries the same rule is already in place,
`isStaleAssumedEntry` in `src/application/primitives/compare-working-tree-entry.ts:385`. It is
called from `apply-changeset.ts:291` `staleAssumedEntry` and from `compareAndRefresh`.

Constraints: R-226 (faithfulness), R-249 (structured output), R-1236 (the bit of a present file is
cleared on read under sparse checkout), R-1245 (`reset --mixed` carries the bit), R-1362 and
R-1366–R-1368 (the skip-worktree conflict writers, not reopened here). DOCTRINE: D-2 (fold a shared
primitive's other consumers), D-3 (a refusal that starts throwing ships with `!`), D-5 (fold a
divergence in an edited seam), D-6, D-7.

## Requirements

1. A one-way reset materialise (`reset --hard`, `checkout -f`, `stash push`'s reset, the merge
   rewind, `rebase --abort` / `--skip`, the `--rebase-merges` `reset` step) refuses before any write
   when a stage-0 entry carries `skipWorktree` or `assumeValid`, the target changes or deletes it,
   and its work-tree path is not up to date in git's sense (requirement 3). HEAD, the index, refs and every
   work file stay unchanged. Exception: `stash push` has already written `refs/stash` when the
   refusal happens (F3).
2. Under sparse checkout, an entry the patterns exclude is not verified, because git's
   `CE_NEW_SKIP_WORKTREE` exempts it (E2, E3). An entry inside the patterns that kept its bit
   (`sparse.expectFilesOutsideOfPatterns=true`) is verified (E4).
3. "Up to date" means git's `verify_uptodate_1`. An absent path (`ENOENT`) is up to date. `ENOTDIR`
   is a refusal. A present path is a refusal when its kind or mode differs (executable bit only when
   `core.fileMode` trusts it), or when the whole-second mtime, ctime (`core.trustctime`), inode, uid,
   gid (`core.checkStat`) or size differs. A racy entry whose stat matches is decided by content. A
   gitlink is never refused.
4. The refusal names the first offending path in index order where git's error is single-path
   (`reset --hard`, `checkout -f`, `stash push`, the merge rewind). It names every offending path,
   with the untracked occupants in the same refusal, where git uses the porcelain message
   (`rebase --abort`, `--skip`, the `reset` step).
5. With sparse checkout off, a skip-worktree entry the target changes and that passes the check is
   written, and its `S` bit is kept. This holds for every writer that shares the index assembly:
   `reset --hard`, `checkout -f`, `checkout`, `merge`, fast-forward (C/F rows). With sparse
   checkout on, the bit follows the patterns, as today (E1, E5).
6. On the non-forced paths, a skip-worktree entry whose stat drifted counts as changed without a
   content read, as an assume-unchanged entry already does (F10).
7. Every row that already matches git still matches it (A10, D3, E1–E3, E5, F5, F6, F11).

## Design

### Pinned matrix

The pins were run against git 2.56.1 and tsgit at 2ca27f9a. tsgit was driven by `jiti` over
`src/application/commands/*`. Each pin ran in a `mktemp -d` repository with every `GIT_*`
variable scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off and
`merge.conflictStyle=merge`. The probes live in `<scratch>/probe-*.sh` and are not committed.
"Refuse" means git exited 128 with `error: Entry '<p>' not uptodate. Cannot merge.`, followed for
`reset` by `fatal: Could not reset index file to revision '<rev>'.`. `checkout -f` prints the
`error:` line only. In a refusal, HEAD, the index (`ls-files -t`), every other path and every
other skip-worktree path the target changes are all left unchanged. Commit ids that differ only by
tsgit's unpinned commit timestamp (F7) are not findings.

Base fixture: `B: f=base, g, s/a=x`. `T1` changes `f` (and `s/a`), `T2` deletes `f`, `T3`
changes `g` only. `update-index --skip-worktree f s/a` is run a second after checkout (not racy),
then the state below is created. Sparse checkout is off unless the row says otherwise.

**A — forced one-way, sparse off** (`reset --hard` and `checkout -f` give the same verdict in every
row)

| Row | State of `f` | Target | git | tsgit today |
|---|---|---|---|---|
| A1 | content edited | T1, T2 | refuse | overwrites (T1) or deletes (T2) `f`; bit cleared |
| A2 | `touch` only | T1, T2 | refuse | overwrites or deletes |
| A3 | same bytes rewritten (new inode, mtime) | T1, T2 | refuse | overwrites or deletes |
| A4 | a directory | T1, T2 | refuse | T1 replaces the directory; T2 leaves it and drops the entry |
| A5 | a symlink | T1, T2 | refuse | overwrites or deletes |
| A6 | absent | T1 / T2 | writes `t`, **keeps `S`** / drops the entry | writes `t`, `H` / agrees |
| A7 | clean (stat matches) | T1 / T2 | writes `t`, **keeps `S`**, `s/a` too / removes | writes, `H` / agrees |
| A8 | `f` clean, `s/a` edited | T1 | refuse naming `s/a`; `f` untouched | overwrites both |
| A9 | `s` replaced by a file (`s/a` gives `ENOTDIR`) | T1 | refuse naming `s/a` | replaces `s` with a directory |
| A10 | content edited | T3 (keeps `f`) | ok, `f=LOCAL`, `S` | agrees |

**B — stat fields** (target T1, `reset --hard`; `checkout -f` identical where run)

| Row | State | git | tsgit |
|---|---|---|---|
| B1 | racy entry (index written in the file's second), same-size edit | refuse | overwrites |
| B2 | racy entry, untouched | ok, `S` kept | ok, `H` |
| B3 | ctime only (`chmod 600; chmod 644`), `core.trustctime` default | refuse | overwrites |
| B4 | same, `core.trustctime=false` | ok, `S` kept | ok, `H` |
| B5 | inode only (`cp -p` + `mv`), `core.checkStat` default | refuse | overwrites |
| B6 | same, `core.checkStat=minimal` | ok, `S` kept | ok, `H` |
| B7 | `chmod 755` | refuse | overwrites |
| B8 | `chmod 755`, `core.fileMode=false` (the ctime still moved) | refuse | overwrites |
| B9 | `chmod 755`, `core.fileMode=false`, `core.trustctime=false` | ok, `S` kept | ok, `H` |

`chmod 644` on a file that is already 644 leaves the ctime unchanged on APFS, so that first probe
proved nothing and was replaced by B3.

**C — several offenders**

| Row | State | Command | git |
|---|---|---|---|
| C1 | `f`, `s/a`, `z` all skip-worktree and edited | `reset --hard T1`, `checkout -f T1` | refuses naming `f` only (index order); nothing written |
| C2 | `f`, `k` skip-worktree and edited, rebase stopped | `rebase --abort` | `Your local changes to the following files would be overwritten by reset:` `f`, `k`; `fatal: could not move back to <orig>` |
| C3 | `f` skip-worktree and edited, untracked `g` where ORIG_HEAD adds `g` | `rebase --abort` | both groups: local `f`, untracked `g`. tsgit today: untracked `g` only |
| C3' | same state | `reset --hard ORIG_HEAD` | refuses naming `f`. tsgit overwrites |

**D — assume-unchanged (`CE_VALID`)**

| Row | State | Command | git | tsgit |
|---|---|---|---|---|
| D1 | `--assume-unchanged f`, edited | `reset --hard T1`, `checkout -f T1` | refuse | overwrites, flag cleared |
| D2 | same bytes rewritten | `reset --hard up` | refuse | overwrites |
| D3 | edited or same bytes | `checkout up`, `merge up` | refuse (rc 1 / 2) | agrees (`CHECKOUT_OVERWRITE_DIRTY` / `WORKING_TREE_DIRTY`) |

**E — sparse checkout on**

| Row | Patterns | Command | git | tsgit |
|---|---|---|---|---|
| E1 | `f` inside | `reset --hard`, `checkout -f` (T1, T2) | bit cleared on read, overwrite / delete | agrees |
| E2 | `f` outside | same | `f` removed (the edit is lost), `S` | agrees |
| E3 | `f` outside, `expectFilesOutsideOfPatterns=true` | T1 | `f=LOCAL` kept, `S` | agrees |
| E4 | `f` inside, `expectFilesOutsideOfPatterns=true`, edited | T1 | **refuse** | overwrites |
| E5 | as E4, clean | `reset --hard up` | writes, `H` | agrees |

**F — other consumers**

| Row | Consumer | State | git | tsgit today |
|---|---|---|---|---|
| F1 | `rebase --abort` | rebase stopped on a conflict, then `f` skip-worktree and edited (or the same bytes rewritten), ORIG_HEAD changes `f` | rc 128, porcelain refusal (C2's text), nothing written | rc 0, overwrites `f`, `H` |
| F2 | `--rebase-merges` `reset onto` on `--continue` | stop on `X1`, resolve, `f` skip-worktree and edited | rc 1, the commit is made, `reset onto` rescheduled, `f=LOCAL S` | completes; `f=x`, `H` |
| F3 | `stash push` | `f` staged (index ≠ HEAD), skip-worktree, edited, `g` edited | `Saved working directory…`, then refuse; rc 128; `refs/stash` written; work tree and index untouched | saves, then overwrites `f`, `H` |
| F4 | `reset --hard HEAD` | F3's state | refuse | overwrites |
| F5 | `merge --abort` | merge stopped, `f` skip-worktree and edited | refuse (`Entry 'f' not uptodate`, `fatal: … 'HEAD'`) | agrees: `WORKING_TREE_DIRTY {localChanges:[f]}` |
| F6 | `merge up` (true merge) | `f`, `k` skip-worktree and edited | rc 2, `would be overwritten by merge: f k` | agrees |
| F7 | `merge up` (true merge) | `f`, `k` skip-worktree and clean | writes, **keeps `S`** | writes, `H` |
| F8 | `merge up` (fast-forward) | clean | writes, **keeps `S`** | writes, `H` |
| F9 | `checkout up` | clean | writes, **keeps `S`** | writes, `H` |
| F10 | `checkout up` / `merge up` / ff `merge up` | `f` skip-worktree, same bytes rewritten | rc 1 / 2 / 1, `would be overwritten` | switches / merges / fast-forwards, `H` |
| F10' | `checkout up` | `f` **not** skip-worktree, same bytes rewritten | switches | agrees |
| F11 | `checkout T1` | edited | rc 1 | agrees (`CHECKOUT_OVERWRITE_DIRTY`) |

### Consumers of the one-way reset (lesson 038)

`forceRewriteAll: true` with no `paths` identifies git's `oneway_merge` with `reset`. The
path-restore calls (`checkout.ts:753`, `:778`) pass `paths`. git's `checkout -- <paths>` is not
`unpack_trees`, and those calls already leave skip-worktree entries out of the pathspec universe.
They are therefore out.

| Consumer | Call | git row | Change |
|---|---|---|---|
| `reset --hard` | `src/application/commands/reset.ts:135` `hardResetFromCommit` | A, B, C1, D1, D2, E4, F4 | refuse, first path |
| `checkout -f` | `src/application/commands/checkout.ts:422` `materializeSwitch` with `FORCED_RESET` (:363) | A, B, C1, D1, E4 | refuse, first path |
| `stash push` (and `createAutostash`, which shares `stashAndReset`) | `src/application/commands/stash.ts:1088` `resetAfterPush` | F3 | refuse after `record(w)`, first path |
| merge strategy rewind | `src/application/commands/merge.ts:885` `rewind` → `hardResetWorktreeToCommit` | none: it resets to HEAD, and the strategy attempt has already refused any skip-worktree path whose index entry differs from HEAD (F6), so no candidate exists | first path, for parity |
| `rebase --abort`, `--skip`, `skipNotStarted` | `src/application/commands/internal/reset-worktree.ts:80` `attemptProtectedResetWorktreeToCommit` | F1, C2, C3 | every path, both groups |
| `--rebase-merges` `reset` step | `src/application/commands/internal/rebase-merges-steps.ts:113` `moveHead` | F2 | reaches the existing refusal → reschedule |

Not one-way reset consumers:

- `apply-merge-to-worktree.ts:465` is forced, but it is a two-way merge with `headTree`, and
  `findWouldOverwrite` judges it first.
- `merge-worktree-write.ts`, `pull.ts:438` `fastForwardWorkTree`, `pull-into-void.ts` and
  `reset-worktree.ts` `mergeResetWorktreeToCommit` / `attemptCheckoutWorktreeToCommit` are not
  forced. They change only through requirements 5 and 6.
- `worktree.ts:212` and `materialize-worktree-from-head.ts` start from an empty index, where no bit
  can be set.

These consumers are not pinned: `stash apply` (two-way merge), `rebase --autostash` /
`merge --autostash` (`createAutostash`), `pull`'s fast-forward. Each shares a pinned seam. Before
the implementation writes an interop row for one of them, it pins git first and does not assume
the outcome.

### Shape

```
materializeTreeJudging(opts)
  carryHeadAgreement → planMaterialize → classifyChangeset
  if opts.forceRewriteAll && opts.paths === undefined:          ← new
      notUptodate = await notUptodatePaths(ctx, workdir,
                       uptodateCandidates(opts.currentIndex, allTarget, opts.sparse),
                       opts.currentIndex.indexMtime)
  applyChangesetWithAttributes(…, { …, notUptodate })           ← pre-flight merges them
  assembleIndexEntries(…, keepSkipWorktree = opts.sparse === undefined)   ← new
```

**`uptodateCandidates`** is a pure function in a new module,
`src/application/primitives/internal/verify-uptodate.ts`. It selects the stage-0 entries that
satisfy all of these:

- the entry carries `skipWorktree || assumeValid`;
- no other stage exists at its path (git skips `CE_CONFLICTED`);
- it is neither a gitlink nor lossy;
- the target lacks it, or the target differs in id or mode (git's `same()`);
- when `sparse` is defined, `sparse(path)` is true (the entry is not `CE_NEW_SKIP_WORKTREE`).

The flag test comes first, so the target lookup and the matcher run only for flagged entries. The
candidates come from the current index, not from the changeset. Under sparse checkout,
`planMaterialize` drops skip-worktree entries from `indexForDiff`, so an in-pattern entry that kept
its bit (E4) classifies as `add`.

**`notUptodatePaths`** applies `verify_uptodate_1` per candidate, with bounded `ioBound`
concurrency. It returns the offenders sorted by `comparePaths`:

- `lstatBeyondLink`: `undefined` → up to date; `UNREACHABLE` → offender (A9). Any other failure is
  rethrown (DC6).
- otherwise, `matchesCachedStat({entry, indexMtime, executableBit, statCheck}, absPath, stat,
  racyContentMatcher(ctx))`, where `false` → offender. `matchesCachedStat`
  (`is-entry-stat-clean.ts:131`) already does git's mode test through `indexModeFromStat`
  (A4, A5, B7–B9), `matchesStatData` under `StatCheck` (B3–B6), and the racy content fallback
  (B1, B2). It never consults `assumeValid`, which matches `CE_MATCH_IGNORE_VALID`.
- the stat policies are read lazily with `readExecutableBitTrust`, `readStatCheck`, exactly as
  `sparse-left-dirty.ts` `Judgement` does.

**Where it refuses.** The offenders go to `applyChangesetInScope` as a new optional
`VerifiedApplyOpts.notUptodate`. When they are non-empty, `assertNoDirtyOverwrite` runs even under
`force`. It uses the evaluator `preflightOf` picked: the untracked-only one when protected, none
otherwise. It folds the offenders into `localChanges`, so C3's single refusal carries both groups.
It still throws before the delete and write waves.

**Single-path callers.** `firstBlockingPathOnly` moves out of `reset-worktree.ts:135` into a shared
internal module, exported. `reset --hard`, `checkout -f`, `resetAfterPush` and
`hardResetWorktreeToCommit` narrow the refusal to its first path (C1). In those calls the
untracked group is always empty, because untracked occupants are overwritten there.

**Keeping the bit.** `pickEntry` (`materialize-tree.ts:242`) gains git's flag migration. When
`keepSkipWorktree` is set and the old stage-0 entry has `skipWorktree`, the written entry gets
`skipWorktree: true`. This mirrors `withAssumeValid`. `assembleIndexEntries` passes
`opts.sparse === undefined` through `mergeNewIndexEntries`. Under sparse checkout, R-1236 and the
matcher already decide the bit (E1, E5).

**Non-forced stat rule.** git's refresh skips `CE_SKIP_WORKTREE` and `CE_VALID` entries, so their
stale stat reaches `verify_uptodate`. A new domain predicate `cheatsUptodate(entry)` returns
`assumeValid || skipWorktree` (`src/domain/git-index/index-entry.ts`). Its stale-stat twin,
`isStaleCheatingEntry`, sits beside `isStaleAssumedEntry` in `compare-working-tree-entry.ts` and
replaces it in two places:

- `apply-changeset.ts:291` `staleAssumedEntry` (checkout, fast-forward, pull);
- `find-would-overwrite.ts:217` `isLocalChange`, before `compareAndRefresh` (true merge).

`compareAndRefresh` itself is not changed, because `status` and `diff` use it.

### Error shape

`materializeTreeJudging` keeps throwing `CHECKOUT_OVERWRITE_DIRTY`, which every caller already
maps (`refusalOrRethrow`, `attemptNonConflictTree`, `asMergeDirtyError`). What each surface raises
is DC3. git prints `Entry '<p>' not uptodate. Cannot merge.` for the same condition that
`checkout` and `merge` print as `would be overwritten by …`. That is a display difference, and
R-249 says no field is needed to tell them apart.

### Performance

The new work is a flag test per stage-0 entry, then a target lookup, a matcher call and an `lstat`
per candidate. git does the same `lstat`. With no flagged entry (the common index), the cost is
one `some()` over the entries before anything else runs. The target map is built only when a flag
is set. Under sparse checkout with many excluded entries, the matcher runs only for flagged entries
the target changes. git marks every entry. DC7 asks whether this calls for a D-7 gate.

### Existing tests that flip

`test/unit/application/primitives/materialize-tree.test.ts:255` and `:286` are forced runs with an
assume-unchanged entry whose id or mode differs from the target. The entry's fabricated stat does
not match the file, so git refuses there (D1). Each becomes two rows: a stat-matching entry, which
is rewritten with fresh flags, and the current fixture, which refuses. `:224` (id matches the
target) is not a candidate and stays as it is.

## Rulings applied

R-226, R-249, R-1236, R-1245 bind as stated in *Context*. R-1362 and R-1366–R-1368 are untouched,
because the change does not modify the conflict writers. Rulings to propose (next free R-1385) are
listed with their DCs.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC1 | `checkout -f` in this run (R-1385) | (a) join; (b) its own backlog row | **(a)** | It has the same rows (A, B, C1, D1, E4) and goes through the same `materializeTreeJudging` call. D-2. |
| DC2 | `S`-bit retention on write, sparse off (A6, A7, B2/B4/B6/B9, F7–F9) (R-1386) | (a) fold in `pickEntry` for every writer; (b) fold for the one-way reset only; (c) ledger | **(a)** | It is one seam (`mergeNewIndexEntries`), and the rows are pinned for five writers. Under (b), `checkout`/`merge` would still clear a bit that `reset --hard` keeps. D-5. |
| DC3 | Refusal code per surface (R-1387) | (a) each surface keeps the code it already uses for a would-overwrite: `checkout -f` → `CHECKOUT_OVERWRITE_DIRTY`; `reset --hard`, `stash push`, rebase → `WORKING_TREE_DIRTY` (as `merge --abort` already raises for git's identical `Entry … not uptodate`, F5); (b) a new union member `ENTRY_NOT_UPTODATE {path}`; (c) `CHECKOUT_OVERWRITE_DIRTY` everywhere | **(a)** | No union change. Under R-249 the git wording is display. (b) adds a member, which breaks consumers that switch exhaustively on `code`. |
| DC4 | Breaking marker | (a) `fix(reset)!:` because `reset({mode:'hard'})`, `checkout({force:true})` and `stashPush` now throw on inputs where they returned; (b) `fix(reset):` under D-6, because these methods already throw on other inputs | **(a)** | D-3 and recent precedent (32.16, 32.10): a refusal newly raised by a public method ships `!`. Under DC3(a) no type changes. |
| DC5 | `stashPush` refusing after `refs/stash` is written (F3) | (a) faithful: keep the ref and reflog, then throw; (b) refuse before saving | **(a)** | git keeps the stash and exits 128 (F3). The saved stash is the user's copy of the staged change. R-226. |
| DC6 | `lstat` failure other than `ENOENT`/`ENOTDIR` (unpinned) | (a) rethrow, as `lstatBeyondLink` does today; (b) count it an offender, as git's `verify_uptodate_1` does | **(a)**, with the row noted in `docs/known-divergences.md` | It needs a permission fault inside the work tree (`EACCES`), which is below R-1170's filing bar. Proof would be a `chmod 000 s` row in a throwaway. |
| DC7 | Perf gate (D-7) | (a) no gate: the per-entry addition is one flag test; (b) a D-7 bench pair on a 10k-entry sparse `reset --hard` | **(a)** | The new work runs only for flagged entries the target changes. A bench row is warranted only if review measures a regression. |
| DC8 | Fold the assume-unchanged arm (D1, D2) and the non-forced skip-worktree stat rule (F10) (R-1388) | (a) fold both; (b) fold D1/D2 only; (c) fold neither, file rows | **(a)** | Both come from the same git function as the brief (`verify_uptodate_1`: "CE_VALID and CE_SKIP_WORKTREE cheat"). D1/D2 go through the same new check. F10 is the non-forced twin of A3, and its seam (`staleAssumedEntry`) already holds the assume-unchanged half. D-2, D-5. |

Settled without a decision: no change to the conflict writers (R-1362, R-1366–R-1368); sparse
in-pattern bit clearing stays R-1236's.

## Decisions

The user took every recommendation (2026-12-14): DC1(a) → R-1385, DC2(a) → R-1386, DC3(a) → R-1387,
DC4(a) (breaking, `fix(reset)!:`), DC5(a) → R-1389, DC6(a) (rethrow; `docs/known-divergences.md` row),
DC7(a) (no perf gate), DC8(a) → R-1388.

## Test strategy

Red first, per row. Titles Given/When/Then, AAA, `sut`. No call-count spy (lesson 011).

### Unit

| Suite | Rows |
|---|---|
| new `test/unit/application/primitives/internal/verify-uptodate.test.ts` | `uptodateCandidates`: each of the flags `skipWorktree` and `assumeValid` × {target changes id, mode, deletes, keeps} plus a conflicted stage, a gitlink and a lossy path; with a matcher (inside/outside). `notUptodatePaths` on a memory context: absent, `ENOTDIR`, mode, size, mtime, ctime with `trustctime` on/off, inode with `checkStat` default/minimal, a racy entry decided by content (same / different), output sorted |
| `test/unit/application/primitives/materialize-tree.test.ts` | forced: an edited skip-worktree entry refuses with `CHECKOUT_OVERWRITE_DIRTY` and the work file and index stay unchanged; a clean one is written with `skipWorktree: true`; sparse defined → the bit follows the matcher; `:255`/`:286` reworked (see *Existing tests that flip*); protected + untracked + offender → one refusal with both groups |
| `test/unit/application/primitives/apply-changeset.test.ts` | non-forced: a skip-worktree entry with drifted stat and the same bytes → `localChanges` |
| `test/unit/application/primitives/find-would-overwrite.test.ts` | same, for the merge guard |
| `test/unit/application/commands/reset.test.ts`, `checkout-forced-switch.test.ts`, `stash.test.ts`, `internal/reset-worktree.test.ts` | first-path narrowing, the code from DC3, and `refs/stash` present after the `stashPush` refusal |

`uptodateCandidates` is a filter and not a parser, so no property sibling (none of the R-134 lenses
fits).

### Interop

The new file is `test/integration/skip-worktree-uptodate-interop.test.ts`. It uses the helpers from
`interop-helpers.ts` (`runGit`, `runGitEnv`, `makePeerPair`) and the twin style of
`skip-worktree-present-files-fixtures.ts`, with `sleep`-free stat control: `utimes` with the
mtime of the index plus or minus one second. Each row compares exit and code, `ls-files -t`, the
work files, HEAD and `refs/stash`. Display text is rebuilt from the structured fields.

| Rows | Cells |
|---|---|
| A1–A10 | `reset --hard` and `checkout -f`, T1 and T2 where listed |
| B1–B9 | `reset --hard` (B1 sets the index mtime to the file's second) |
| C1, C3' | first path only |
| D1, D2 | assume-unchanged |
| E1–E5 | sparse on |
| F1–F11 | consumers as in the matrix; F2 via `rebaseContinue` on a git-made `rebase-merge/` state, as `rebase-merges-interop.test.ts` does |
| C2, C3 | `rebaseAbort`: every path, both groups |

The two existing files `rebase-reset-interop.test.ts` and `stash-push-reset-interop.test.ts` are
left as they are. Their rows carry no flagged entries.

### Parts

1. **verify-uptodate module.** Context: `src/application/primitives/internal/is-entry-stat-clean.ts`
   (`matchesCachedStat`, `lstatBeyondLink`, `UNREACHABLE`, `IndexMtime`),
   `compare-working-tree-entry.ts:488` `racyContentMatcher`, `read-stat-check.ts`,
   `read-executable-bit-trust.ts`, `internal/concurrency.ts` `boundedMapFor`,
   `domain/git-index/index-path-key.ts` (`indexPathKey`, `escapedPathOf`, `isLossy`). Model:
   `sparse-left-dirty.ts` `Judgement`. Note that `deferRacyToContent` is not used here; the real
   content check is.
2. **Forced refusal in `materializeTreeJudging`** (`materialize-tree.ts:1099`), with
   `VerifiedApplyOpts.notUptodate` threaded into `applyChangesetInScope` (`apply-changeset.ts:976`)
   and `assertNoDirtyOverwrite` (:942). Adds the unit rows for A, B, C, D, E4 and the C3 merge.
3. **`S`-bit migration.** `pickEntry` / `mergeNewIndexEntries` / `assembleIndexEntries`
   (`materialize-tree.ts:242–270`, `:1081`). Adds the A6, A7, F7–F9 rows.
4. **Surfaces.** `firstBlockingPathOnly` is extracted from `reset-worktree.ts:135`, then wired
   into `reset.ts:135`, `checkout.ts:422`, `stash.ts:1088` and `reset-worktree.ts:63`. The codes
   follow DC3.
5. **Non-forced stat rule.** `cheatsUptodate` in `domain/git-index/index-entry.ts`,
   `isStaleCheatingEntry` in `compare-working-tree-entry.ts:385`, wired into `apply-changeset.ts:291`
   and `find-would-overwrite.ts:217`. Adds the F10 rows.
6. **Interop file**, all rows; then the `api.json` regen if a public type moved (none expected under
   DC3(a)).

## Out of scope

- `reset --keep` / `--merge`: tsgit's `reset` has no such mode. git refuses there as in A1 (pinned).
- The conflict writers for skip-worktree paths (R-1362, R-1366–R-1368).
- An `lstat` failure other than `ENOENT`/`ENOTDIR` (DC6).
- A symlinked leading directory above a flagged entry is not pinned. Proof would be a throwaway
  with `s` → symlink to a directory holding `a`, `s/a` skip-worktree, then `reset --hard T1`.
