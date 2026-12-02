<!-- cspell:ignore oconf evillast evilmid twoconf lastconf midconf noff byhand octo oidn -->
# Design — rebase-sequencer-state-octopus

> Brief: backlog 32.17, pinned against git 2.55 when it was filed: (a) skipping a squash-conflict
> or interactive conflict stop drops the skipped commit from `post-rewrite` stdin; (b)
> `rebase-merge/current-fixups` ends with `\n`; (c) the first line of `rewritten-pending` holds
> the group base's rebased oid; (d) `rebaseMerges` over an octopus merge refuses
> `UNSUPPORTED_OPERATION` where git recreates it with `merge -C <sha> s1 s2`.
>
> Status: draft, decision candidates open.

## Context

### Pinning setup

Every row was re-pinned on git 2.56.1 (the `git` on `PATH`, the version CI pins; macOS APFS,
arm64) and on tsgit main 978a838e (this branch has no code change). Each probe ran in a
`mktemp -d` throwaway under `env -i` (every `GIT_*` scrubbed), with an isolated `HOME`,
`GIT_CONFIG_NOSYSTEM=1`, `LANG=C`, `commit.gpgsign=false`, `merge.conflictStyle=merge`, fixed
author and committer dates (`1700000000 +0000`) and `GIT_EDITOR=true`. A `GIT_SEQUENCE_EDITOR`
script copied a prepared todo over git's. tsgit ran through the transpile hook,
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`,
importing `<worktree>/src/index.node.ts`, with the same instructions as `interactive` entries
(a `reword` carries its subject as `message`). A `post-rewrite` hook appended `== $1` and its
stdin to a log; the other client hooks logged their name and arguments. Oids below are shown by
fixture name (`<t1>`); new commits by role (`t1'` = the rebased `t1`, `g` / `g'` = the group commit before / after a re-commit, `tip` = the final HEAD). tsgit
reads no `GIT_COMMITTER_DATE`, so created oids differ between the tools by the committer
timestamp only; trees, parents, authors and messages were compared directly.

Fixtures:

| Name | History (oldest first) | Notes |
|---|---|---|
| **T3** | `main`: `base` (`f`=`L`), `m1` (`f`=`MAIN`). `topic` off `base`: `t1` (adds `a`), `t2` (`f`=`TOPIC`), `t3` (adds `c`) | `t2` conflicts. The brief's fixture |
| **T4** | as T3 with `t2` (adds `b`), `t3` (`f`=`TOPIC`), `t4` (adds `c`) | `t3` conflicts. `T4+`: `t4` also sets `f`=`T4`, so it conflicts after `t3` is skipped |
| **O** | `base`; `s1` (adds `s1`), `s2` (adds `s2`) off `base`; `topic` off `base`: `p`, `git merge s1 s2` (octopus), `q`; `main` gains `m1` (adds `m`) | clean recreation |
| **O-ff** | O with no `m1`: `rebase --rebase-merges main` changes nothing | fast-forward arm |
| **O-last** | O where `s2` and `p` both set `f` (`S2`/`P`); the octopus was resolved by hand (`f`=`R`) | recreation conflicts on the last head |
| **O-mid** | O where `s1` and `p` both set `f`; the three-parent original built with `commit-tree` | recreation fails before the last head |
| **O-two** | O with only `s1` merged (two parents); `s1` and `m1` both set `f` | a `--rebase-merges` pick conflict followed by `label`/`reset`/`merge` |

### Lesson 033 re-pin: rows (a)–(c) no longer reproduce

The three state rows were fixed on main by #331 (fb6bc5b0, 2026-10-26), after the entry was
filed at #313: `heldSources`, `resumedSeed` and `heldGroupRewrites` in
`src/application/commands/rebase.ts`, and the `current-fixups` writer
(`writeStopMarkers`, `.join('\n')`) in `src/application/commands/internal/rebase-state.ts`.
Unit rows exist (`rebase.test.ts` "When the group base was rebased and the meld is skipped",
"rewritten-pending names the base by its original oid"). No interop row pins the bytes: the only
cross-tool check of these files (`rebase-interop.test.ts`, `MARKERS`) compares which files exist.
Rows (a)–(c) become regression rows. Probing every next-line kind after the skip (lesson 069)
found a new gap in the same skip arm (matrix G).

### Pinned matrix A — `post-rewrite rebase` stdin after a skipped conflict stop (row a)

Fixture T3. Stop at `t2`, `--skip` / `rebase.skip()`, then `continue` through any later stop.

| # | Todo (the skipped line is the 2nd) | git 2.56.1 stdin | tsgit main |
|---|---|---|---|
| A1 | `pick t1, squash t2, pick t3` (the brief's first case) | `<t1> t1'` / `<t2> t1'` / `<t3> tip` | identical |
| A2 | `pick t1, pick t2, drop t3` (the brief's second case) | `<t1> tip` / `<t2> tip` | identical |
| A3 | `pick t1, pick t2` (end of todo) | `<t1> tip` / `<t2> tip` | identical |
| A4 | `pick t1, pick t2, pick t3` | `<t1> t1'` / `<t2> t1'` / `<t3> tip` | identical |
| A5 | `pick t1, pick t2, squash t3` | `amend: t1' tip`, then `<t1> t1'` / `<t2> tip` / `<t3> tip` (the skipped `t2` is held as the group base) | identical |
| A6 | `pick t1, pick t2, fixup t3` | as A5 | identical |
| A7 | `pick t1, pick t2, reword t3` | `amend: tip tip`, then as A4 | **no `amend` call** (matrix W) |
| A8 | `pick t1, pick t2, edit t3` (+ continue) | as A4 | identical |
| A9 | `pick t1, {squash,fixup} t2, {-, drop}` | `<t1> tip` / `<t2> tip` | identical |
| A10 | `pick t1, {squash,fixup} t2, {squash,fixup} t3` | `amend: t1' tip`, then `<t1> tip` / `<t2> tip` / `<t3> tip` | identical |
| A11 | `pick t1, {squash,fixup} t2, edit t3` | as A4 | identical |
| A12 | `pick t1, {squash,fixup} t2, reword t3` | `amend: tip tip`, then as A4 | no `amend` call (W) |
| A13 | `pick t1, {pick,squash} t2, {exec true, break}` (git only: tsgit has neither verb) | `<t1> tip` / `<t2> tip` | — |
| A14 | flat `rebase main` (T4), skip `t3` | `<t1> t1'` / `<t2> t2'` / `<t3> t2'` / `<t4> tip` | identical |
| A15 | `--rebase-merges main` (T4), skip `t3` | as A14 | identical |
| A16 | O-two `--rebase-merges`, skip `s1`; next lines `label s1`, `reset onto`, `pick p`, `merge -C … s1` | `<s1> m1` / `<p> p'` / `<merge> p'` / `<q> tip` (the label falls on `onto`, so no merge is made); both tools build `q ← p' ← m1` | identical |

### Pinned matrix S — group state bytes (rows b, c)

| # | Stop | git 2.56.1 | tsgit main |
|---|---|---|---|
| S1 | T3 `pick t1, squash t2` conflict | `current-fixups` = `squash <t2>`, **47 bytes, no final LF**; `rewritten-pending` = `<t1>\n` (41 bytes, the original oid) | identical |
| S2 | T4 `pick t1, squash t2, squash t3` conflict | `current-fixups` = `squash <t2>\nsquash <t3>`, 95 bytes, no final LF; `rewritten-pending` = `<t1>\n<t2>\n`, 82 bytes | identical |
| S3 | T4 `reword t1, squash t3` conflict (rebased base) | `rewritten-pending` = `<t1>\n` | identical |
| S4 | T4 `edit t1, squash t3`: edit stop, continue, conflict stop | `rewritten-pending` = `<t1>\n` | identical |
| S5 | S2 committed by hand at the stop (`reset --soft HEAD~1`, `commit`), then skip | no `amend` re-commit; `<t1..t3> byhand-commit` | identical |

### Pinned matrix G — skipping a meld member that is not the group's first (found under lesson 069)

Fixture T4 (T4+ for G7–G9). The skipped line is the conflicting `t3`; `t1` is the group base and
`t2` already melded, so the group commit at HEAD carries the running template message.

| # | Todo | git 2.56.1 after `--skip` | tsgit main |
|---|---|---|---|
| G1 | `pick t1, squash t2, squash t3` (end) | re-commits the group: `t1\n\nt2\n` (comments stripped from HEAD's message), reflog `rebase (continue): t1`, `post-rewrite amend g g'`; `rebase`: `<t1..t3> g'` | **keeps HEAD**: message is the raw template `# This is a combination of 2 commits.\n# This is the 1st commit message:\n\nt1\n\n# This is the commit message #2:\n\nt2\n`; no `amend` call; no reflog entry |
| G2 | `pick t1, squash t2, squash t3, drop t4` | as G1 | as G1 |
| G3 | `pick t1, squash t2, squash t3, pick t4` | as G1, then `pick t4` on `g'` | as G1, `t4` on the raw-template commit |
| G4 | `… squash t3, edit t4` / `reword t4` | as G3 (`reword`: one more `amend`) | as G3 |
| G5 | `pick t1, fixup t2, fixup t3, pick t4` | re-commit with `--cleanup=strip`: `t1\n` | raw template kept |
| G6 | `pick t1, squash t2, fixup t3, pick t4` / `pick t1, fixup t2, squash t3, pick t4` | `t1\n\nt2\n` / `t1\n` | raw template kept |
| G7 | T4+ `pick t1, squash t2, squash t3, squash t4` (next line continues the group; `t4` then conflicts) | `current-fixups` = `squash <t2>\nsquash <t4>` (95 bytes: **the skipped `t3` line is dropped**); `message-squash` (152 bytes) = `# This is a combination of 3 commits.` / 1st `t1` / `#2` `t2` / `#3` `t4`; `rewritten-pending` = `<t1>\n<t2>\n<t3>\n` | `current-fixups` keeps `squash <t3>` (143 bytes); `message-squash` (225 bytes) nests a second `# This is a combination of 2 commits.` header and numbers `t4` as `#2`; `rewritten-pending` identical |
| G8 | T4+ `pick t1, fixup t2, squash t3, fixup t4` | `current-fixups` = `fixup <t2>\nfixup <t4>` (93 bytes); `message-squash` 172 bytes, `combination of 3`, `#2`/`#3` skipped | keeps `squash <t3>` (141 bytes); 245-byte nested template |
| G9 | T4+ `pick t1, squash t3, fixup t4` (the skipped member is the only one) | `current-fixups` = `fixup <t4>` (46 bytes); `message-squash` 124 bytes | keeps `squash <t3>` (94 bytes); `message-squash` identical |
| G10 | G7, G8 continued to the end (unprobed beyond the stop) | — | the final message follows from the template; pin in interop |

git's rule (from the rows): when the skipped stop is a meld member, git drops its line from
`current-fixups`. Then, if HEAD is still the `amend` commit and members remain:
- the next line is not `squash`/`fixup` → git re-commits HEAD with its own message cleaned
  (`--cleanup=strip`; with a `squash` left in the chain git opens the editor, a no-op here),
  same parent, author and tree, reflog `rebase (continue): <subject>`, then
  `post-rewrite amend HEAD new`; every held original maps to the new commit (G1–G6);
- the next line continues the group → `message-squash` restarts from HEAD's message and the
  next member is numbered after it (G7–G9).

When HEAD moved off `amend` (S5) the group files go and nothing is re-committed. G9 (no member
left) re-commits nothing either, which matches A1 and A9.

### Pinned matrix W — `reword` never fires `post-rewrite amend` (found under lesson 069)

| # | Row | git 2.56.1 | tsgit main |
|---|---|---|---|
| W1 | T4 `pick t1, reword t2, pick t4`, no conflict, message unchanged | `post-rewrite amend`: `X X` (the pick and the amend are byte-identical under fixed dates), then `rebase` | no `amend` call; the `rebase` call is identical |
| W2 | a two-commit topic, `reword t2` with the editor writing `new subject` | reflog `rebase (reword): t2` (X, the pick with the original message), then `rebase (reword): new subject` (Y); `post-rewrite amend X Y`; `rebase`: `<t2> Y` | tsgit already makes the same two commits and reflog entries (`stepReword` → `amendMessage`), but fires no `amend` call |

### Pinned matrix O — `--rebase-merges` over an octopus (row d)

| # | Fixture | git 2.56.1 | tsgit main |
|---|---|---|---|
| O1 | O | todo line `merge -C 59a4c56 s1 s2 # Merge branches 's1' and 's2' into topic`. Result: a **three-parent** commit `p' s1' s2'`, original author and message, current committer. Reflog `merge <s1'> <s2'>: Merge made by the 'octopus' strategy.` (full oids, no `rebase` prefix). `ORIG_HEAD` = `p'` (the pre-merge HEAD) after the rebase ends. Hooks during the merge: `pre-merge-commit`, `prepare-commit-msg .git/MERGE_MSG merge`, `commit-msg .git/MERGE_MSG`, `post-merge 0`. `post-rewrite rebase` lists `<octopus> <octopus'>` | throws `UNSUPPORTED_OPERATION` (`rebase --rebase-merges: an octopus merge is not recreated`) **after** `s1`, `s2`, `p` are replayed: HEAD left detached at `p'`, `refs/rewritten/{onto,s1,s2}` left behind, `ORIG_HEAD` written, **no `rebase-merge/`** — neither `abort` nor `continue` can recover |
| O2 | O-ff | every line fast-forwards, the octopus included: reflog `rebase: fast-forward`; stdin maps every commit to itself | throws as O1, HEAD detached at `p` |
| O3 | O-last | `error: content conflict in f` / `fatal: merge program failed`, exit 1. Stop state: `MERGE_HEAD` = `<s1'>\n<s2'>\n` (82 bytes, LF-terminated), `MERGE_MODE` = `no-ff` (5 bytes), `MERGE_MSG` (77 bytes) = original message + `\n# Conflicts:\n#\tf\n` + `\n\n# Conflicts:\n#\tf\n`, no `AUTO_MERGE`, `ORIG_HEAD` = `p'`. `rewritten-list` ends `<octopus> <p'>`; `done` ends at the `merge -C` line. Index: `f` stages 1/2/3, `s1`, `s2` staged | throws as O1 |
| O4 | O-last, resolve, `--continue` | `rebase (continue): Merge branches 's1' and 's2' into topic`, a three-parent commit `p' s1' s2'` | — |
| O5 | O-last, `--skip` | the merge is dropped, `q` lands on `p'` | — |
| O6 | O-mid | `Merge with strategy octopus failed.` / `Could not apply 911a80d... s1 s2 # octo`, exit 1. Work tree and index **clean** (no unmerged entry), no `MERGE_HEAD`, `MERGE_MSG` = `octo\n` (the original message only), `rewritten-list` ends `<octopus> <p'>` | throws as O1 |
| O7 | O-mid, `--continue` with nothing staged | the merge is dropped (as O5) | — |

tsgit's octopus engine (`octopusMerge` in
`src/application/commands/internal/octopus-merge.ts`) already implements `git-merge-octopus`:
the in-memory merge, a conflict on the last head returned, `OCTOPUS_MERGE_FAILED` thrown before
it. `merge.ts` drives it (`octopusAttempt`, `workTreeTakes`, `persistOctopusConflict`), and
those helpers are private to `merge.ts`.

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| Rows (a), (b), (c) | A1–A16, S1–S5: identical on main | fixed by #331 | **Regression rows only.** Close the entry's three sub-rows with interop pins |
| G-1 A skipped meld member that is not the first leaves the group unfinished: raw template message, no `amend` call, no reflog entry (G1–G6) | matrix G | `rebase.ts` `rebaseSkipInteractive` → `resumedSeed` | **Fold.** It is the brief's row (a) arm (skip of a squash-conflict stop, `post-rewrite` stdin), and the commit it leaves differs from git's (ADR-1170 rule 3) |
| G-2 The same skip, when the group continues, keeps the skipped line in `current-fixups` and nests the template in `message-squash` (G7–G9) | matrix G | `resumedSeed` (`fixups: state.currentFixups`, `meldGroupFrom(ctx, head)`) | **Fold** with G-1. D-5: the same function, the same skip arm |
| G-3 `reword` fires no `post-rewrite amend` (W1, W2) | matrix W | `rebase.ts` `amendMessage` (no `fireAmendRewrite`) | At the bar (rule 4: a hook a caller installs gets the wrong calls on a well-formed repository). Outside the skip arm, but in the same file and the same `post-rewrite` behaviour, and a one-call fix. **DC-3** |
| G-4 An octopus under `rebaseMerges` is refused, and refused after HEAD moved, which strands the repository (O1, O2) | matrix O | `rebase-merges-steps.ts` `recreateMerge` | Row (d), already scheduled. The stranded state is data integrity (rule 3, lesson 070). **DC-1** |
| G-5 Hooks the octopus `git merge` fires: `pre-merge-commit`, `commit-msg` | O1 | — | tsgit's `merge` fires neither (backlog 32.9). **DC-2** |

**Filing bar (ADR-1170).** The run closes 32.17. Net-zero cap: at most one new backlog entry.
Under the recommended candidates (DC-1 A, DC-3 A) the run files nothing. The cap stays free for
the out-of-perimeter finding the caller gets as IMPACT (sequencer picks fire no
`prepare-commit-msg`/`post-commit`). Under DC-1 B the split octopus item takes the slot.

### Code map (names, not line numbers)

| Where | Symbol (current) | Role today → after |
|---|---|---|
| `src/application/commands/rebase.ts` | `rebaseSkipInteractive(ctx, state)` | unchanged entry. A meld stop (`state.currentFixups` set) goes through a new `skipMeldMember` (§1) |
| same | `resumedSeed(ctx, ic, state, head)` | used by `continue` only, or by skip after §1 has adjusted the group |
| same | `reopenedMeldGroup(ctx)`, `meldGroupFrom(ctx, base)`, `MeldGroup`, `firstCommitMessage` (`domain/rebase/squash-message.ts`) | reused to rebuild the group without the skipped member (G-2) |
| same | `commitFixupResolution`, `commitAndAdvance`, `fireAmendRewrite`, `rebaseContinueReflog`, `amendedExtraHeaders`, `stripComments`, `sanitizeMessage` | reused for the group re-commit (G-1) |
| same | `amendMessage(ctx, produced, message)` | fires `fireAmendRewrite(ctx, produced, created)` (G-3, DC-3) |
| same | `replayLine` (`recreateMerge` call), `stopOnConflict` (merge rows record `[oid, cur]`), `continueStop` → `commitResolution` → `commitStoppedResolution` (`mergeParent?: ObjectId`), `readMergeHead` (`internal/merge-state.ts`) | DC-1 A: the merge parents become a list read from a multi-line `MERGE_HEAD` |
| `src/application/commands/internal/rebase-merges-steps.ts` | `recreateMerge(ctx, step)` (the `octopus.length > 0` throw), `keepsOriginalParents`, `persistMergeStop`, `commitMerge` (`parents: [step.head, theirs]`), `advanceHeadToMerge` | DC-1 A: an octopus arm. `keepsOriginalParents` already takes a list |
| `src/application/commands/internal/octopus-merge.ts` | `octopusMerge(ctx, headId, remotes, admit?)`, `OctopusResult` | reused unchanged |
| `src/application/commands/merge.ts` | `octopusAttempt`, `workTreeTakes`, `persistOctopusConflict`, `outcomesBetween` (private) | DC-1 A: the work-tree half moves to a shared internal module (DC-4) |
| `src/application/commands/internal/rebase-state.ts` | `writeStopMarkers`, `readCurrentFixups`, `readRewrittenPending` | unchanged (rows b, c hold) |
| `src/domain/rebase/merges-script.ts` | the `merge -C <oid> <label>…` line builder | unchanged: it already writes `s1 s2` |

Tests to extend: `test/unit/application/commands/rebase.test.ts` (the meld-skip blocks near "When
the group base was rebased and the meld is skipped" and "When the meld is skipped"; the reword
block); `test/unit/application/commands/internal/rebase-merges-steps.test.ts`;
`test/unit/application/commands/internal/octopus-merge.test.ts` (no change expected).
Interop: `test/integration/rebase-interop.test.ts` (the `post-rewrite` describe blocks reuse
`gitRebaseStep`, `tsgitStep`, `rewriteGroups`), `test/integration/rebase-merges-interop.test.ts`
(`DATED_ENV`, `rebaseRun`/`rebaseSkip`/`rebaseContinue`, `stopped-state-fixtures.ts`).

### Constraining ADRs, doctrine, lessons

- ADR-226 (state files, commits, hook stdin byte for byte). ADR-249: no rendered output is
  involved; the `RebaseResult` shape is unchanged (DC-5 covers the one open shape question).
- ADR-1170: verdicts above; net-zero cap = 1.
- D-2 (the octopus work-tree half lives in `merge.ts`; a recreation that leaves it out stays red),
  D-3 (not triggered: no returning method starts throwing; under DC-1 A a throwing call starts
  returning), D-5 (G-2 and G-3 sit in seams this change edits), D-6 (no type a caller sees
  changes, so no `!`).
- Lessons 033 (rows a–c re-pinned and gone), 069 (every next-line kind: A, G, A13, A16), 070
  (O1: the refusal runs after the first write), 028 (resume paths: cross-tool rows X below), 011
  (no call-count spies; assert hook logs and files).

## Requirements

- **R1** Rows (a)–(c) stay as pinned in A1–A16 and S1–S5, with cross-tool interop pins.
- **R2** Skipping a meld-member stop drops that member's line from `current-fixups`.
- **R3** If HEAD is still the `amend` commit, at least one member remains, and the next todo line
  is not `squash`/`fixup`, skip re-commits HEAD: same tree, parent, author and extra headers;
  its message cleaned (`stripComments`, `sanitizeMessage`); the current committer; reflog
  `rebase (continue): <subject>`. It then fires `post-rewrite amend <HEAD> <new>`, and every
  held original (the skipped member included) maps to the new commit in `rewritten-list` and
  the final `post-rewrite rebase` call (G1–G6).
- **R4** If the next line continues the group, the reopened group is the base plus the remaining
  members, so `message-squash` numbers the next member after them (G7–G9).
- **R5** If HEAD moved off `amend`, or no member remains, skip re-commits nothing (S5, A1, G9).
- **R6** (DC-3 A) A `reword` fires `post-rewrite amend <picked> <reworded>` (W1, W2), the
  unchanged-message case included.
- **R7** (DC-1 A) `merge -C <oid> l1 … ln` with n ≥ 2 recreates the octopus as O1–O7 describe:
  fast-forward when every parent is kept; else `octopusMerge` over HEAD and the labels; a clean
  result commits n+1 parents with the original author and message, reflog
  `merge <oid1> … <oidn>: Merge made by the 'octopus' strategy.`, `ORIG_HEAD` = the pre-merge
  HEAD; a last-head conflict stops with the O3 files; a failure before the last head stops
  with a clean tree and `MERGE_MSG` = the original message (O6); `continue` commits every
  `MERGE_HEAD` parent; `skip` drops the merge.
- **R8** Whatever DC-1 decides, no octopus refusal leaves HEAD detached without `rebase-merge/`
  (lesson 070).

## Design

### 1. The meld-member skip (G-1, G-2)

```ts
// rebase.ts
/** git's commit_staged_changes on a skipped meld member: the member leaves the group; a group
 *  that ends here is re-committed with HEAD's cleaned message. */
const skipMeldMember = async (
  ctx: Context, ic: InteractiveContext, state: RebaseState & { currentFixups: … }, head: ObjectId,
): Promise<ReplaySeed>
```

- `remaining = state.currentFixups.slice(0, -1)` (R2).
- `state.amend !== head`, or `remaining.length === 0` → today's `resumedSeed` with
  `currentFixups` replaced by `remaining`. The group files go when the group does not continue
  (R5).
- Next line `squash`/`fixup` → seed `group` = `{ baseMessage: firstCommitMessage(message-squash),
  members: messages of remaining, fixups: remaining, pending: held }`. This is the
  `reopenedMeldGroup` build with the last member removed (R4). Expected bytes: G7–G9.
- Otherwise → `recommitGroup(ctx, state, head)`: `commitAndAdvance` over HEAD's tree and parent,
  message `sanitizeMessage(stripComments(headData.message))`, author
  `headData.author`, carried `amendedExtraHeaders`, reflog `rebaseContinueReflog(subject)`;
  `fireAmendRewrite(head, created)`; seed `rewritten = listed + held.map(→ created)`;
  `dropFixupGroup` (R3). This is `commitFixupResolution` with HEAD's message in place of the
  stop's `message`. Extract the shared body instead of copying it.

`rebaseSkipInteractive` routes on `state.currentFixups !== undefined` before today's
`resumedSeed` call. An edit stop still goes through `rebaseContinueInteractive`.

### 2. `reword` amend hook (G-3, DC-3 A)

`amendMessage` awaits `fireAmendRewrite(ctx, produced, created)` after `commitAndAdvance`, as
`amendEditStop` and `commitFixupResolution` already do. git fires the hook after the reflog
entry, so the order is the same.

### 3. Octopus recreation (row d, DC-1 A)

- `recreateMerge`: with `labels.length > 1`, look up every label (`lookupLabel`), then
  `keepsOriginalParents(step, ids)` → `fastForwardHead` (O2). Otherwise
  `octopusMerge(ctx, step.head, remotes, admit)`. `remotes` are named by their full oids, as
  git's subprocess sees them.
- clean → `commitMerge` with `parents: [step.head, ...ids]`; reflog
  `merge ${ids.join(' ')}: Merge made by the 'octopus' strategy.` (a new
  `domain/reflog/reflog-messages.ts` builder); `writeOrigHead(step.head)`; the hooks DC-2 picks.
- `conflict` → the work-tree write from `persistOctopusConflict` (DC-4), then `MERGE_HEAD` as one
  LF-terminated line per remote, `MERGE_MODE` `no-ff`, `MERGE_MSG` = the original message +
  the doubled conflicts block (O3, 77 bytes in the pin), `writeOrigHead(step.head)`, no
  `AUTO_MERGE`. The rebase then stops through `stopOnConflict` (which already records
  `[oid, cur]`).
- `OCTOPUS_MERGE_FAILED` (a head before the last conflicts) → no work-tree change, `MERGE_MSG` =
  the original message, the stop recorded like O6. The result shape is DC-5.
- `continueStop` / `commitStoppedResolution`: `mergeParent?: ObjectId` becomes
  `mergeParents: ReadonlyArray<ObjectId>`, read from every line of `MERGE_HEAD`. The two-parent
  file has no LF and must keep reading as today.
- R8 holds by construction under A: the refusal is gone. Under DC-1 B, a plan-time scan of the
  merges script refuses before `rebase (start)` moves HEAD (lesson 070's rule).

### 4. Public API and breaking classification

No exported type changes. `RebaseResult` keeps `{ kind: 'conflict', commit, conflicts,
remaining }`. A call that threw (`UNSUPPORTED_OPERATION`) now returns, which is not breaking
(D-3, D-6). Commits: `fix(rebase): …`. No `!`. Check `reports/api.json` regardless.

### 5. Size and perf

- G-1/G-2/G-3: one function, one helper extracted from `commitFixupResolution`, one hook call.
  Under 0.2 kB gzipped.
- DC-1 A: the octopus arm, a reflog builder, the multi-parent `MERGE_HEAD`, the move of the
  octopus work-tree helpers out of `merge.ts` (they leave `merge.ts`, so the size change is
  mostly re-export). Estimate +0.6–1.0 kB gzipped. The caps sit within ~100 B: raise them once
  after review, on a clean build (`rm -rf dist .wireit`), in a `chore(size)` commit.
- Perf: the skip and stop paths are not hot paths; no D-7 bench. The octopus arm runs only on
  octopus lines.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Row (d): fold the octopus recreation here, or split it | **A** fold: §3, the DC-4 extraction, about 8 unit rows (`rebase-merges-steps.test.ts`: ff, clean, last-head conflict, pre-last failure, label lookup per head; `rebase.test.ts`: continue with n parents, skip) and 6 interop rows (O1–O7). Code: `rebase-merges-steps.ts` (+~80 lines), `merge.ts` → shared module (~120 lines moved), `rebase.ts` (`mergeParents`), `merge-state.ts` (multi-line `MERGE_HEAD`). `merge-strategies.ts` is not touched: the sequencer always uses `octopus` for several heads and tsgit's `rebase` has no `-s`. · **B** split: file "`--rebase-merges` octopus recreation" (the net-zero slot), and fold here only R8: refuse at plan time before HEAD moves, one unit row and one interop row (O1: HEAD, refs and `ORIG_HEAD` untouched). · **C** split everything, R8 included | A | Rows (a)–(c) are gone, so the run has room. (d) is already scheduled in 32.17, so folding files nothing and the entry closes whole. Today's refusal strands the repository (O1), and B would only replace one divergence with a cleaner one. The engine exists; the new work is the sequencer wiring and the stop files, all pinned above. C leaves a data-integrity defect standing |
| DC-2 | Hooks the octopus recreation fires (O1: `pre-merge-commit`, `prepare-commit-msg MERGE_MSG merge`, `commit-msg MERGE_MSG`, `post-merge 0`) | **A** all four, with `pre-merge-commit`/`commit-msg` blocking as in git's merge · **B** only `post-merge 0`, the one hook tsgit's `merge` fires (`prepare-commit-msg`/`commit-msg` run only from `commit.ts` via `internal/commit-hooks.ts`); `pre-merge-commit` and `commit-msg` stay with 32.9, `prepare-commit-msg` on a merge gets one ledger row · **C** none | B | 32.9 already holds `merge` not running `pre-merge-commit` and `commit-msg`. Firing them only under rebase would make the two commands differ, and a blocking hook failing mid-sequencer needs its own pins (stop or abort?). B matches what tsgit's `merge` does today |
| DC-3 | G-3: `reword` fires no `post-rewrite amend` | **A** fold: one `fireAmendRewrite` call in `amendMessage`, unit row and interop row (W1, W2) · **B** file it (uses the cap; blocks DC-1 B) · **C** ledger row | A | The same file and the same hook behaviour the brief's row (a) is about. The fix is one line, and `amendEditStop` / `commitFixupResolution` already use that call. The user's fold-don't-file rule applies |
| DC-4 | Where the octopus work-tree write lives (DC-1 A only) | **A** move `workTreeTakes`, `outcomesBetween` and the work-tree half of `persistOctopusConflict` from `merge.ts` to a new `internal/octopus-worktree.ts`, used by both · **B** export them from `merge.ts` to `rebase-merges-steps.ts` · **C** a rebase-only copy | A | B makes a command import a command, which inverts the layering `internal/` exists for. C duplicates the sparse and overwrite logic that #331 and 32.60 hardened |
| DC-5 | Result of a pre-last-head octopus failure (O6: clean tree, no unmerged path, exit 1) (DC-1 A only) | **A** `{ kind: 'conflict', commit: <merge oid>, conflicts: [], remaining }` · **B** throw `OCTOPUS_MERGE_FAILED` after persisting the stop · **C** a new result kind | A | git stops the rebase with state written and `continue`/`skip` work (O7), so a returned stop fits. B makes a resumable stop look like a failure. C changes a public union (breaking, D-6) for one rare path |

### Settled by doctrine, not candidates

| Point | Settled by |
|---|---|
| G-1 and G-2 folded | brief row (a)'s own arm; D-5 (the same `resumedSeed`/skip seam) |
| No `!` on any commit | D-6 (no signature change; a throw becomes a return) |
| Rows (a)–(c) ship as regression interop rows, not code | lesson 033 |
| No bench row | D-7 not triggered: stop and skip paths only |
| A13 (`exec`, `break`) | tsgit has neither verb (ADR-1170 feature gap, already known); pinned here only |

### ADR candidates (numbers from 1313; the decisions phase writes them)

| # | Subject | Depends on |
|---|---|---|
| 1313 | A skipped meld member leaves `current-fixups`; a group that ends at the skip is re-committed with HEAD's cleaned message and fires `post-rewrite amend` (G-1, G-2, R2–R5) | — |
| 1314 | `reword` fires `post-rewrite amend <picked> <reworded>` | DC-3 A |
| 1315 | `--rebase-merges` recreates an octopus through the octopus engine, with git's stop files, reflog and `ORIG_HEAD` (R7) | DC-1 A |
| 1316 | The octopus work-tree write moves to a shared internal module | DC-1 A, DC-4 |
| 1317 | Hooks fired by the octopus recreation | DC-2 |
| 1318 | A pre-last-head octopus failure returns a conflict stop with no conflicts | DC-1 A, DC-5 |
| 1318 (alt.) | An octopus line is refused at plan time, before HEAD moves | DC-1 B |

Rows (a)–(c) need no ADR: they ship as regression pins of behaviour main already has.

## Test strategy

### Unit (red first)

- `rebase.test.ts`, meld skip:
  - G1: a three-member group (`pick, squash, squash`) skipped at the last member ends with HEAD's
    message cleaned (`t1\n\nt2\n`), the same parent and tree, a `rebase (continue): t1` reflog
    entry, and a `post-rewrite amend` call `[oldHead, newHead]`, asserted through the hook
    runner's recorded calls. The `rebase` call maps all three originals to the new commit.
  - G5: a fixup-only chain re-commits with message `t1\n`.
  - Next line kinds (lesson 069): `pick`, `drop`, `edit`, `reword`, end of todo (re-commit), and
    `squash`, `fixup` (no re-commit, group reopened). One row each.
  - G7: after the skip, `current-fixups` drops the member; `message-squash` at the next stop says
    `combination of 3` with `t4` as `#3`.
  - R5: HEAD moved off `amend` → nothing re-committed; one remaining member → nothing re-committed.
  Isolated rows for each guard (`amend === head`, `remaining.length > 0`, the next-line test).
- `rebase.test.ts`, reword (DC-3 A): `post-rewrite amend` is called `[picked, reworded]`, with and
  without a message change.
- `rebase-merges-steps.test.ts` (DC-1 A): two labels — fast-forward when the parents are kept;
  clean → three parents, reflog text, `ORIG_HEAD`; last-head conflict → `MERGE_HEAD` bytes
  (`a\nb\n`), `MERGE_MODE` `no-ff`, `MERGE_MSG` bytes; pre-last failure → no work-tree change,
  `MERGE_MSG` = message, outcome per DC-5; a label resolved through `refs/rewritten/` and one
  through a commit-ish.
- `rebase.test.ts` (DC-1 A): `continue` after an octopus stop commits every `MERGE_HEAD` parent;
  a two-parent `MERGE_HEAD` without an LF still reads.
- Under DC-1 B instead: a plan with an octopus line refuses with HEAD, refs, `ORIG_HEAD` and
  `rebase-merge/` untouched (lesson 070's shape).

### Interop

Peer pairs per row; git's todo comes from a `GIT_SEQUENCE_EDITOR` script file, tsgit's from the
same instructions; `FIXED_DATE` on both tools; `post-rewrite` logs compared with
`rewriteGroups`.

| Row | Pins | Suite | Assert (both tools) |
|---|---|---|---|
| I1 | A1, A2 | `rebase-interop.test.ts` | `post-rewrite` log groups equal |
| I2 | A4–A8, A10–A12 (one `it.each` over the next-line kind) | same | log groups equal (A7/A12 need DC-3 A) |
| I3 | S1, S2 | same | `current-fixups` and `rewritten-pending` bytes equal (47 / 95 / 41 / 82) |
| I4 | S3 | same | `rewritten-pending` names `<t1>` |
| I5 | G1–G6 (`it.each`) | same | HEAD~n message bytes, tree, reflog subjects, `post-rewrite` logs |
| I6 | G7–G9 | same | `current-fixups` and `message-squash` bytes at the second stop, then the final message after `continue` (G10) |
| I7 | S5 | same | no extra `amend`; history equal |
| I8 | W1, W2 | same | `post-rewrite amend` lines equal |
| I9 | A16 | `rebase-merges-interop.test.ts` | history shape and `post-rewrite` log |
| I10–I15 | O1–O7 (DC-1 A) | same | parents, author, message, reflog, `ORIG_HEAD`, `post-rewrite`; at the stops `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` bytes, the index, `rewritten-list`, `done`; after `continue`/`skip` the history |
| X1 | G1 cross-tool: git stops, tsgit skips; tsgit stops, git skips | `rebase-interop.test.ts` | same final commit and log (lesson 028) |
| X2 | O3 cross-tool (DC-1 A): git stops on the octopus, tsgit continues, and the reverse | `rebase-merges-interop.test.ts` | same three-parent result |

Each code row is first shown red on main, then the temporary revert is dropped. I1–I4, I7 and
I9 are green on main (regression pins).

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `rebase.ts` (the changed helpers),
`rebase-merges-steps.ts`, the new octopus work-tree module and `merge-state.ts`, each with its
eponymous suites. Kill targets: the three guards of `skipMeldMember`, the `slice(0, -1)`, the
`labels.length > 1` arm, `MERGE_HEAD` line splitting, and the `MERGE_MODE` literal.

## Out of scope

- `exec`, `break` (A13): tsgit has no such verbs.
- Sequencer picks firing `prepare-commit-msg` / `post-commit` (seen in every O-row hook log):
  outside this perimeter. Reported to the caller as IMPACT.
- The conflict-marker labels inside an octopus-conflicted file: tsgit writes `HEAD` / `<name>`
  where git writes `.merge_file_XXXXXX` temp names (ledger row 32.83). I10–I15 compare the index
  and the stop files, not the marked file bytes.
- `rebase -s <strategy>`: tsgit's `rebase` has no strategy option. git uses `octopus` for an
  octopus whatever `pull.octopus` says. Hunch only: git's `do_merge` ignores
  `pull.octopus`; to prove, set `pull.octopus=resolve` in O and compare the reflog text.
- A `merge -C` with an octopus whose one head is already merged into HEAD (git merge's
  "Already up to date with …" per head): not pinned; a row for planning if DC-1 A.
