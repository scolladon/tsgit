<!-- cspell:ignore oconf evillast evilmid twoconf lastconf midconf noff byhand octo oidn -->
# Design — rebase-sequencer-state-octopus

> Brief: backlog 32.17, pinned against git 2.55 when it was filed: (a) skipping a squash-conflict
> or interactive conflict stop drops the skipped commit from `post-rewrite` stdin; (b)
> `rebase-merge/current-fixups` ends with `\n`; (c) the first line of `rewritten-pending` holds
> the group base's rebased oid; (d) `rebaseMerges` over an octopus merge refuses
> `UNSUPPORTED_OPERATION` where git recreates it with `merge -C <sha> s1 s2`.
>
> Status: revised after ADRs 1313–1318 and doctrine D-9 (2026-12-02). DC-1..DC-5 are decided
> (§ Decisions). The hook pins (matrices H and K) raise DC-6..DC-9, open.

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
stdin to a log; the other client hooks logged their name and arguments, and `prepare-commit-msg` /
`commit-msg` also logged the byte count and content of the file they were handed. Hook-failure
and hook-rewrite rows used flag files the hook script tested (exit 1, or overwrite `$1` with
`rewritten by <hook>`); a flag set only at the resume isolates the resumed step. Oids below are shown by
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
| O3 | O-last | `error: content conflict in f` / `fatal: merge program failed`, exit 1. Stop state: `MERGE_HEAD` = `<s1'>\n<s2'>\n` (82 bytes, LF-terminated), `MERGE_MODE` = `no-ff` (5 bytes), `MERGE_MSG` (77 bytes) = original message + `\n# Conflicts:\n#\tf\n` + `\n\n# Conflicts:\n#\tf\n` (re-pinned in H11: git appends `\n\n# Conflicts:\n#\tf\n` to the original message; this fixture's original already carried one block), no `AUTO_MERGE`, `ORIG_HEAD` = `p'`. `rewritten-list` ends `<octopus> <p'>`; `done` ends at the `merge -C` line. Index: `f` stages 1/2/3, `s1`, `s2` staged | throws as O1 |
| O4 | O-last, resolve, `--continue` | `rebase (continue): Merge branches 's1' and 's2' into topic`, a three-parent commit `p' s1' s2'` | — |
| O5 | O-last, `--skip` | the merge is dropped, `q` lands on `p'` | — |
| O6 | O-mid | `Merge with strategy octopus failed.` / `Could not apply 911a80d... s1 s2 # octo`, exit 1. Work tree and index **clean** (no unmerged entry), no `MERGE_HEAD`, `MERGE_MSG` = `octo\n` (the original message only), `rewritten-list` ends `<octopus> <p'>` | throws as O1 |
| O7 | O-mid, `--continue` with nothing staged | the merge is dropped (as O5) | — |

tsgit's octopus engine (`octopusMerge` in
`src/application/commands/internal/octopus-merge.ts`) already implements `git-merge-octopus`:
the in-memory merge, a conflict on the last head returned, `OCTOPUS_MERGE_FAILED` thrown before
it. `merge.ts` drives it (`octopusAttempt`, `workTreeTakes`, `persistOctopusConflict`), and
those helpers are private to `merge.ts`.

### Pinned matrix H — hooks around the octopus recreation (ADR-1317, D-9)

Fixture O unless named. Pick-path hooks git fires on the same run (`prepare-commit-msg
.git/COMMIT_EDITMSG message` + `post-commit` per pick) are left out of the rows: they are
out of scope (§ Out of scope). git passes `.git/<file>` relative; tsgit passes the absolute path
(ADR-067), so interop compares the arguments by basename.

| # | Row | git 2.56.1 |
|---|---|---|
| H1 | clean recreation (O1) | in order: `pre-merge-commit` (no argument); `prepare-commit-msg .git/MERGE_MSG merge`; `commit-msg .git/MERGE_MSG`; the commit; `post-merge 0`. Both message hooks are handed MERGE_MSG = the original message, **40 bytes** (no added LF). No `pre-commit`, no `post-commit` |
| H2 | `prepare-commit-msg` overwrites the file | the octopus commit carries the hook's text (`rewritten by prepare-commit-msg`); the reflog stays `merge <s1'> <s2'>: Merge made by the 'octopus' strategy.` |
| H3 | `commit-msg` overwrites the file | as H2, with the `commit-msg` text |
| H4 | `pre-merge-commit` exits 1 | stderr: the hook's, then `Not committing merge; use 'git commit' to complete the merge.` and `Could not apply 6903175... s1 s2 # Merge branches 's1' and 's2' into topic`; **exit 1, the rebase stops**. HEAD = `p'` (no merge commit, no merge reflog entry). Index and work tree hold the merged result at stage 0 (`s1`, `s2` staged, nothing unmerged). `MERGE_HEAD` = `<s1'>\n<s2'>\n` (82 bytes), `MERGE_MODE` = `no-ff`, `MERGE_MSG` = original message + `\n` (**41 bytes**), `ORIG_HEAD` = `p'`, `REBASE_HEAD` = the octopus, `rebase-merge/stopped-sha` = the octopus, `rewritten-list` ends `<octopus> <p'>`, `done` ends at the `merge -C` line, the todo opens with `pick q`. No `AUTO_MERGE`. No other hook fires |
| H5 | `prepare-commit-msg` exits 1 for source `merge` only | after `pre-merge-commit` and `prepare-commit-msg`: as H4, byte for byte |
| H6 | `commit-msg` exits 1 (with or without a `prepare-commit-msg` rewrite before it) | after all three: as H4. `MERGE_MSG` is the **original** message + `\n` (41 bytes) even when `prepare-commit-msg` rewrote it; `continue` then commits the original message |
| H7 | `continue` after H4/H5/H6, nothing changed | a three-parent commit `p' s1' s2'`, original author and message, reflog `rebase (continue): Merge branches 's1' and 's2' into topic`, `MERGE_*` gone. Hooks: `prepare-commit-msg .git/COMMIT_EDITMSG message`, `post-commit` (no `pre-merge-commit`, `commit-msg` or `post-merge`). `post-rewrite rebase` lists both `<octopus> <p'>` (from the stop) and `<octopus> <merge'>` |
| H8 | `skip` after H4 | the merge is dropped, `q` lands on `p'`; no merge hook; `post-rewrite rebase` lists `<octopus> <p'>` twice |
| H9 | `pre-merge-commit` stages a new file `z` and exits 0 | the octopus is committed with the **pre-hook** tree (`z` absent; same oid as H1); `z` stays staged; the next `pick q` refuses (`hint: commit your changes or stash them to proceed.`, the pick rescheduled), exit 1 |
| H10 | `post-merge` exits 1 | ignored: the rebase completes, exit 0 |
| H11 | O3 (last-head conflict) | no hook fires at the stop. Re-pin of `MERGE_MSG` with an original message that carries no conflicts block: original + `\n\n# Conflicts:\n#\tf\n` = **59 bytes**. The 77 bytes of the first pin fit the same rule over an original message that already ended in a conflicts block (58 + 19) |
| H12 | O4: resolve O3, `continue` | hooks `prepare-commit-msg .git/COMMIT_EDITMSG message` (file = the original message) and `post-commit`; never `pre-commit`, `commit-msg` or `pre-merge-commit`. A `prepare-commit-msg` rewrite lands in the commit and the reflog (`rebase (continue): rewritten by prepare-commit-msg`). `prepare-commit-msg` exit 1 → `error: could not commit staged changes.`, exit 1, HEAD stays `p'`, the rebase stays stopped with the resolved index |
| H13 | O6 stop, O7 `continue` (nothing staged); O2 fast-forward | no hook fires for the merge line |

### Pinned matrix K — hooks on the group re-commit (ADR-1313) and the reword amend (ADR-1314)

Fixture T4. K9–K10 are reference rows for the continue commits (DC-7) and the pick path.

| # | Row | git 2.56.1 |
|---|---|---|
| K1 | G1 `pick t1, squash t2, squash t3`, skip at `t3` | after the skip's reset: `prepare-commit-msg .git/COMMIT_EDITMSG commit HEAD` (three arguments), the re-commit, `post-commit`, `post-rewrite amend g g'`. No `pre-commit`, no `commit-msg`. The file is HEAD's raw message + `\n` + git's editor template (621 bytes: `# Please enter the commit message …`, `# Author:`, `# Date:`, `# interactive rebase in progress; onto …`, `# Last commands done …`, `# Changes to be committed: …`): a `squash` left in the chain opens the editor |
| K2 | G5 `pick t1, fixup t2, fixup t3, pick t4`, skip at `t3` | the same three hooks and arguments; the file is HEAD's raw message only (124 bytes): no editor |
| K3 | K1 with `prepare-commit-msg` overwriting the file | the re-commit carries the hook's text; reflog `rebase (continue): rewritten by prepare-commit-msg` |
| K4 | K1 with `prepare-commit-msg` exit 1 | `skip` exits 1: `error: could not commit staged changes.` HEAD stays `g`; the work tree is clean (the skip's reset ran); `current-fixups` = `squash <t2>` (the skipped line already gone); `amend` = `g`; `rewritten-pending` = `<t1>\n<t2>\n`; `REBASE_HEAD` kept; no `MERGE_MSG`, no `CHERRY_PICK_HEAD`. Then `continue` **or** `skip` ends the rebase at `g` with its raw template message, no `amend` call, and `post-rewrite rebase` maps `t1`, `t2`, `t3` to `g` |
| K5 | W2: `pick t1, reword t2`, the editor writes `new subject` | after the pick `X`: `pre-commit`; `prepare-commit-msg .git/COMMIT_EDITMSG commit HEAD` (file = `t2\n` + `\n` + the editor template); the editor; `commit-msg .git/COMMIT_EDITMSG` (file = the editor's output); the amend `Y`; `post-commit`; `post-rewrite amend X Y`. An unchanged message fires the same hooks (`amend X X` under fixed dates) |
| K6 | K5 with `commit-msg` overwriting the file | `Y` carries the hook's text; reflog `rebase (reword): rewritten by commit-msg` |
| K7 | K5 with `pre-commit` staging a new file `z` | `Y`'s tree includes `z` (the index is re-read after the hook) |
| K8 | K5 with `pre-commit`, `prepare-commit-msg` (source `commit`) or `commit-msg` exit 1 | exit 1, `Could not apply 24c0e1f... t2`. HEAD = `X` (reflog only `rebase (reword): t2`), no `rebase-merge/amend`, `REBASE_HEAD` and `stopped-sha` present, the later hooks do not run. `continue` ends at `X` with no hook but `post-rewrite rebase` (`<t2> X`), no `amend` call |
| K9 | `continue` after a conflict stop that commits: a pick (T4 `pick t1..t4`, conflict at `t3`) or a meld (`pick t1, squash t3`) | `prepare-commit-msg .git/COMMIT_EDITMSG message`, `post-commit` (a meld then `post-rewrite amend`). No `pre-commit`, no `commit-msg` |
| K10 | every sequencer pick, and a two-parent `merge -C` | `prepare-commit-msg .git/COMMIT_EDITMSG message`, `post-commit`. tsgit fires neither: out of scope |

### Gaps (verdicts under doctrine)

| Gap | Proof | Locus | Verdict |
|---|---|---|---|
| Rows (a), (b), (c) | A1–A16, S1–S5: identical on main | fixed by #331 | **Regression rows only.** Close the entry's three sub-rows with interop pins |
| G-1 A skipped meld member that is not the first leaves the group unfinished: raw template message, no `amend` call, no reflog entry (G1–G6) | matrix G | `rebase.ts` `rebaseSkipInteractive` → `resumedSeed` | **Fold.** It is the brief's row (a) arm (skip of a squash-conflict stop, `post-rewrite` stdin), and the commit it leaves differs from git's (ADR-1170 rule 3) |
| G-2 The same skip, when the group continues, keeps the skipped line in `current-fixups` and nests the template in `message-squash` (G7–G9) | matrix G | `resumedSeed` (`fixups: state.currentFixups`, `meldGroupFrom(ctx, head)`) | **Fold** with G-1. D-5: the same function, the same skip arm |
| G-3 `reword` fires no `post-rewrite amend` (W1, W2) | matrix W | `rebase.ts` `amendMessage` (no `fireAmendRewrite`) | **Fold** (ADR-1314) |
| G-4 An octopus under `rebaseMerges` is refused, and refused after HEAD moved, which strands the repository (O1, O2) | matrix O | `rebase-merges-steps.ts` `recreateMerge` | **Fold** (ADR-1315, ADR-1316, ADR-1318) |
| G-5 The octopus recreation fires `pre-merge-commit`, `prepare-commit-msg MERGE_MSG merge`, `commit-msg MERGE_MSG`, `post-merge 0`, the first three blocking (H1–H10; H5 shows `prepare-commit-msg` blocks too, beside the two ADR-1317 names) | matrix H | the new octopus arm | **Fold, all four** (ADR-1317, D-9). tsgit's standalone `merge` keeps its own gap (32.9) |
| G-6 The group re-commit fires `prepare-commit-msg COMMIT_EDITMSG commit HEAD` and `post-commit` (K1–K4) | matrix K | the new `recommitGroup` | **Fold** (D-9: a new path that recreates a commit). DC-6 and DC-8 shape it |
| G-7 The reword amend fires `pre-commit`, `prepare-commit-msg COMMIT_EDITMSG commit HEAD`, `commit-msg COMMIT_EDITMSG`, `post-commit` (K5–K8) | matrix K | `amendMessage`, edited by ADR-1314 | **Fold** (D-9: an edited path that recreates a commit). DC-6 and DC-8 shape it |
| G-8 A `continue` that commits a conflict resolution fires `prepare-commit-msg COMMIT_EDITMSG message` and `post-commit` (H12, K9); tsgit fires neither | matrices H, K | `commitStoppedResolution` (edited: `mergeParents`), `commitFixupResolution` (edited: body shared with `recommitGroup`) | **DC-7** |
| G-9 A `pre-merge-commit` hook that stages a change makes the next `pick` refuse (H9); tsgit's dirty-index gate runs only before the todo's first line | H9 | `refuseDirtyIndexBeforeFirstPick` | **DC-9**. Reachable only once G-5 lands |

**Filing bar (ADR-1170).** The run closes 32.17. Net-zero cap: at most one new backlog entry.
Under ADRs 1313–1318 and the recommended DC-6..DC-9 the run files nothing. Under DC-8 A one
`docs/known-divergences.md` row is added (no backlog entry). The cap stays free for the
out-of-perimeter finding the caller gets as IMPACT (sequencer picks fire no
`prepare-commit-msg`/`post-commit`, K10).

### Code map (names, not line numbers)

| Where | Symbol (current) | Role today → after |
|---|---|---|
| `src/application/commands/rebase.ts` | `rebaseSkipInteractive(ctx, state)` | unchanged entry. A meld stop (`state.currentFixups` set) goes through a new `skipMeldMember` (§1) |
| same | `resumedSeed(ctx, ic, state, head)` | used by `continue` only, or by skip after §1 has adjusted the group |
| same | `reopenedMeldGroup(ctx)`, `meldGroupFrom(ctx, base)`, `MeldGroup`, `firstCommitMessage` (`domain/rebase/squash-message.ts`) | reused to rebuild the group without the skipped member (G-2) |
| same | `commitFixupResolution`, `commitAndAdvance`, `fireAmendRewrite`, `rebaseContinueReflog`, `amendedExtraHeaders`, `stripComments`, `sanitizeMessage` | reused for the group re-commit (G-1) |
| same | `amendMessage(ctx, produced, message)` | fires `fireAmendRewrite(ctx, produced, created)` (G-3, ADR-1314) and the commit hooks (G-7, § 2) |
| same | `replayLine` (`recreateMerge` call), `stopOnConflict` (merge rows record `[oid, cur]`), `continueStop` → `commitResolution` → `commitStoppedResolution` (`mergeParent?: ObjectId`), `readMergeHead` (`internal/merge-state.ts`) | ADR-1315: the merge parents become a list read from a multi-line `MERGE_HEAD` |
| `src/application/commands/internal/rebase-merges-steps.ts` | `recreateMerge(ctx, step)` (the `octopus.length > 0` throw), `keepsOriginalParents`, `persistMergeStop`, `commitMerge` (`parents: [step.head, theirs]`), `advanceHeadToMerge` | ADR-1315: an octopus arm with its hooks (ADR-1317). `keepsOriginalParents` already takes a list |
| `src/application/commands/internal/octopus-merge.ts` | `octopusMerge(ctx, headId, remotes, admit?)`, `OctopusResult` | reused unchanged |
| `src/application/commands/merge.ts` | `octopusAttempt`, `workTreeTakes`, `persistOctopusConflict`, `outcomesBetween` (private) | the work-tree half moves to `internal/octopus-worktree.ts` (ADR-1316) |
| `src/application/commands/internal/rebase-state.ts` | `writeStopMarkers`, `readCurrentFixups`, `readRewrittenPending` | unchanged (rows b, c hold) |
| `src/domain/rebase/merges-script.ts` | the `merge -C <oid> <label>…` line builder | unchanged: it already writes `s1 s2` |
| `src/domain/hooks/hook-name.ts` | `HookName` union | gains `'pre-merge-commit'` (ADR-300: a union widening, additive) |
| `src/application/primitives/run-hook.ts` | `runBlockingHook(ctx, name, input): Promise<'ran' \| 'skipped'>` (throws `HOOK_FAILED` on a non-zero exit), `runHook`, `runInformationalHook` | reused unchanged: the only hook runner |
| `src/application/commands/internal/commit-hooks.ts` | `runPreCommitHook(ctx, noVerify): Promise<boolean>`, `applyCommitMessageHooks(ctx, message, { noVerify, allowEmptyMessage, source })`, `PrepareCommitMsgSource = 'message' \| 'merge' \| 'squash'` | extended (§6): a message file (`COMMIT_EDITMSG` / `MERGE_MSG`), source `commit` with its `HEAD` argument, an optional editor text; gains `indexTreeAfterHook` moved from `commit.ts` |
| `src/application/commands/commit.ts` | `treeAfterHook(ctx)` (private) | moves to `internal/commit-hooks.ts` as `indexTreeAfterHook`; `commit` imports it (behaviour unchanged) |
| `src/application/commands/merge.ts` | `runInformationalHook(ctx, 'post-merge', { args: [squashFlag(result)] })` in `mergeRun` | unchanged; the octopus arm makes the same call with `'0'` |
| `src/application/commands/rebase.ts` | `stopForDroppedEdit` (a stop with no `amend`), `persistInteractiveStop`, `refuseDirtyIndexBeforeFirstPick`, `refuseResetStep` (persist, then throw) | the pattern for K8 (persist the reword stop, then surface the refusal per DC-6) and for DC-9 |

Tests to extend: `test/unit/application/commands/rebase.test.ts` (the meld-skip blocks near "When
the group base was rebased and the meld is skipped" and "When the meld is skipped"; the reword
block); `test/unit/application/commands/internal/rebase-merges-steps.test.ts`;
`test/unit/application/commands/internal/octopus-merge.test.ts` (no change expected).
Interop: `test/integration/rebase-interop.test.ts` (the `post-rewrite` describe blocks reuse
`gitRebaseStep`, `tsgitStep`, `rewriteGroups`), `test/integration/rebase-merges-interop.test.ts`
(`DATED_ENV`, `rebaseRun`/`rebaseSkip`/`rebaseContinue`, `stopped-state-fixtures.ts`).

### Constraining ADRs, doctrine, lessons

- ADR-226 (state files, commits, hook stdin byte for byte). ADR-249: no rendered output is
  involved; the `RebaseResult` shape is unchanged (ADR-1318).
- ADR-1170: verdicts above; net-zero cap = 1.
- ADRs 1313–1318 (§ Decisions). ADR-067: message hooks get the absolute file path. ADR-300: a new
  hook ships by widening `HookName` and inserting a call. ADR-301: informational hooks ignore
  the exit code (H10).
- D-9: the octopus recreation, the group re-commit and the reword amend fire every hook git fires
  there, in git's order and with git's arguments, failing blocking hooks pinned (H4–H6, K4, K8).
- D-2 (the octopus work-tree half lives in `merge.ts`; a recreation that leaves it out stays red),
  D-3 (triggered by the hook pins: a refusing blocking hook makes `rebase`, `continue` and
  `skip` throw where they returned, § 4), D-5 (G-2, G-3 and G-8 sit in seams this change edits),
  D-6 (the `HookName` widening is additive), D-9 (G-5, G-6, G-7).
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
- **R6** (ADR-1314) A `reword` fires `post-rewrite amend <picked> <reworded>` (W1, W2), the
  unchanged-message case included.
- **R7** (ADR-1315, ADR-1318) `merge -C <oid> l1 … ln` with n ≥ 2 recreates the octopus as O1–O7 describe:
  fast-forward when every parent is kept; else `octopusMerge` over HEAD and the labels; a clean
  result commits n+1 parents with the original author and message, reflog
  `merge <oid1> … <oidn>: Merge made by the 'octopus' strategy.`, `ORIG_HEAD` = the pre-merge
  HEAD; a last-head conflict stops with the O3 files; a failure before the last head stops
  with a clean tree and `MERGE_MSG` = the original message (O6); `continue` commits every
  `MERGE_HEAD` parent; `skip` drops the merge.
- **R8** No octopus line leaves HEAD detached without `rebase-merge/` (lesson 070): the refusal
  is gone (ADR-1315), and every octopus stop, a hook refusal included, writes the stop first.
- **R9** (ADR-1317, H1–H10) After the octopus work-tree write, with `MERGE_HEAD`, `MERGE_MODE`
  `no-ff`, `MERGE_MSG` (the original message, 40 bytes) and `ORIG_HEAD` written, the
  recreation runs `pre-merge-commit`, then `prepare-commit-msg <gitDir>/MERGE_MSG merge`, then
  `commit-msg <gitDir>/MERGE_MSG`, all three blocking; commits the octopus's merged tree (not
  an index a hook changed, H9) with the hook-edited message; writes the reflog; removes the
  merge state; then fires `post-merge 0`, whose exit code is ignored (H10). A refusal by any of
  the three leaves H4's state: no commit, HEAD unchanged, `MERGE_MSG` rewritten to the
  original message + `\n`, the stop recorded with `[octopus, HEAD]`, surfaced per DC-6.
  `continue` (H7) and `skip` (H8) resume it like O4 and O5.
- **R10** (D-9, K1–K4) The group re-commit (R3) runs `prepare-commit-msg
  <gitDir>/COMMIT_EDITMSG commit HEAD` over HEAD's raw message (DC-8), takes the file back as the
  message before cleaning it, commits, then fires `post-commit`, then `post-rewrite amend`. No
  `pre-commit`, no `commit-msg`. The shortened `current-fixups` is persisted before the hook, so
  a refusal leaves K4's state, surfaced per DC-6.
- **R11** (D-9, K5–K8) The reword amend runs `pre-commit` (an index it changed becomes the amend's
  tree, K7), then `prepare-commit-msg <gitDir>/COMMIT_EDITMSG commit HEAD` over the picked
  message (DC-8), then writes the supplied message over the file when one was given (git's
  editor step), then `commit-msg <gitDir>/COMMIT_EDITMSG`; amends with the file's text cleaned as
  `stepReword` cleans it today; then fires `post-commit` and `post-rewrite amend`. A refusal
  leaves K8's state (HEAD = the pick, a stop at the reword line with no `amend`), surfaced per
  DC-6.
- **R12** (DC-7 A) A `continue` that commits a conflict resolution (pick, two-parent merge,
  octopus, meld) runs `prepare-commit-msg <gitDir>/COMMIT_EDITMSG message`, commits, then fires
  `post-commit` (H12, K9). A refusal leaves the stop as it was, resolved index included.
- **R13** (DC-9 A) After an octopus whose `pre-merge-commit` ran, a change staged against the new
  HEAD makes a following `pick` refuse and reschedule, as H9.

## Design

### 1. The meld-member skip (G-1, G-2, G-6; ADR-1313, D-9)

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
- Otherwise → persist `current-fixups` = `remaining` first (K4 shows git has dropped the line
  before its hook runs), then `recommitGroup(ctx, state, head)`: `applyCommitMessageHooks` over
  HEAD's raw message (`{ source: 'commit', noVerify: true, cleanup: 'strip' }`, § 6),
  `commitAndAdvance` over HEAD's tree and parent with the returned message, author
  `headData.author`, carried `amendedExtraHeaders`, reflog `rebaseContinueReflog(subject)`;
  `post-commit`; `fireAmendRewrite(head, created)`; seed `rewritten = listed + held.map(→
  created)`; `dropFixupGroup` (R3, R10). This is `commitFixupResolution` with HEAD's message in
  place of the stop's `message` and a different hook source. Extract the shared body
  (`commitGroup(ctx, { tree, head, message, hookSource })`) instead of copying it.
- A refusal (`HOOK_FAILED` from `prepare-commit-msg`) propagates: the reset, the branch-state
  removal and the shortened `current-fixups` are already on disk, which is K4. A later
  `continue` reaches `resumeInteractiveStop` with one member and a clean tree (keeps HEAD); a
  later `skip` finds `remaining` empty (R5). Both end as K4 does.

`rebaseSkipInteractive` routes on `state.currentFixups !== undefined` before today's
`resumedSeed` call. An edit stop still goes through `rebaseContinueInteractive`.

### 2. `reword` amend: `post-rewrite amend` and the commit hooks (G-3, G-7; ADR-1314, D-9)

`amendMessage(ctx, produced, message)` becomes, in git's order (K5):

```ts
// rebase.ts — sketch; the message arrives as `supplied?: string` (undefined on a resumed reword)
const ranPreCommit = await runPreCommitHook(ctx, false);           // blocking
const tree = ranPreCommit ? await indexTreeAfterHook(ctx) : producedData.tree;   // K7
const message = await applyCommitMessageHooks(ctx, producedData.message, {
  source: 'commit', noVerify: false, allowEmptyMessage: false,
  ...(supplied !== undefined ? { edited: supplied } : {}),        // git's editor step
});
const created = await commitAndAdvance(ctx, { tree, …, message, reflog: rebaseRewordReflog(…) });
await runInformationalHook(ctx, 'post-commit');
await fireAmendRewrite(ctx, produced, created);                     // ADR-1314
```

- `stepReword` passes the cleaned supplied message as `edited`; the cleaning stays
  `sanitizeMessage` as today (R11).
- A refusal (`HOOK_FAILED` from `pre-commit`, `prepare-commit-msg` or `commit-msg`) happens before
  `commitAndAdvance`, so HEAD is still the pick `X`. `stepReword` returns a new `Step` arm
  `{ kind: 'hook-refused', created: X, error }`; the line handler records `X` as HEAD, persists
  the stop like `stopForDroppedEdit` (no `amend`, `stopped-sha` = the reword's source), then
  surfaces it per DC-6 (K8). `continue` then meets a clean tree and no `amend`, keeps `X`, and
  maps the reword to it (K8's `<t2> X`).
- The catch is one helper, `hookRefusal(run): Promise<TsgitError | undefined>`, that returns a
  `HOOK_FAILED` error and rethrows anything else: nothing is swallowed.

### 3. Octopus recreation (row d; ADR-1315, ADR-1316, ADR-1317, ADR-1318)

- `recreateMerge`: with `labels.length > 1`, look up every label (`lookupLabel`), then
  `keepsOriginalParents(step, ids)` → `fastForwardHead` (O2, no hook: H13). Otherwise
  `octopusMerge(ctx, step.head, remotes, admit)`. `remotes` are named by their full oids, as
  git's subprocess sees them.
- clean → in git's order (H1): the work-tree write from the shared module (ADR-1316);
  `MERGE_HEAD` (one LF-terminated line per remote), `MERGE_MODE` `no-ff`, `MERGE_MSG` = the
  original message (40 bytes), `writeOrigHead(step.head)`; `runBlockingHook(ctx,
  'pre-merge-commit')`; `applyCommitMessageHooks(ctx, original.message, { file: 'MERGE_MSG',
  source: 'merge', noVerify: false, allowEmptyMessage: false })`; `commitMerge` with `parents:
  [step.head, ...ids]`, the octopus's merged tree (H9: never the index a hook left) and the
  returned message; reflog `merge ${ids.join(' ')}: Merge made by the 'octopus' strategy.` (a
  new `domain/reflog/reflog-messages.ts` builder); remove `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG`;
  `runInformationalHook(ctx, 'post-merge', { args: ['0'] })` (H10: exit code ignored).
- hook refusal (any of the three blocking hooks) → `MergeStepOutcome` gains `{ kind:
  'hook-refused', error }`. `recreateMerge` rewrites `MERGE_MSG` to the original message + `\n`
  (41 bytes, H4/H6, whatever a hook wrote) and returns it. `replayLine`'s caller records the stop
  through `stopOnConflict` with `conflicts: []` (it already records `[oid, cur]` for a merge),
  then surfaces it per DC-6. Work tree, index, `MERGE_HEAD`, `MERGE_MODE`, `ORIG_HEAD` stay as
  written, which is H4. H5 and H6 are the same outcome reached after one or two more hooks.
- `conflict` → the work-tree write from the shared module (ADR-1316), then `MERGE_HEAD` as one
  LF-terminated line per remote, `MERGE_MODE` `no-ff`, `MERGE_MSG` = the original message +
  `\n\n# Conflicts:\n` + `#\t<path>\n` per conflicted path (H11: 59 bytes for a plain original
  message), `writeOrigHead(step.head)`, no `AUTO_MERGE`, no hook. The rebase then stops through
  `stopOnConflict`.
- `OCTOPUS_MERGE_FAILED` (a head before the last conflicts) → no work-tree change, `MERGE_MSG` =
  the original message, no hook, the stop returned as `{ kind: 'conflict', conflicts: [] }`
  (ADR-1318).
- `continueStop` / `commitStoppedResolution`: `mergeParent?: ObjectId` becomes
  `mergeParents: ReadonlyArray<ObjectId>`, read from every line of `MERGE_HEAD`. The two-parent
  file has no LF and must keep reading as today. The continue commit fires no merge hook (H7,
  H12); its own hooks are DC-7.
- DC-9 A: `replayLine` remembers that the octopus step's `pre-merge-commit` ran (`runBlockingHook`
  returns `'ran'`); before the next `pick` it runs the staged-change test
  `refuseDirtyIndexBeforeFirstPick` already runs, and refuses the same way (reschedule, then
  `WORKING_TREE_DIRTY`). No test runs otherwise, so picks keep their cost.
- R8 holds by construction: the refusal is gone, and every stop is written before it surfaces.

### 4. Public API and breaking classification

- `HookName` gains `'pre-merge-commit'`: a union widening that flows into `HookRequest.name` and
  `HOOK_FAILED.hook`, additive per ADR-300 (D-6). `reports/api.json` regenerates.
- `RebaseResult` keeps its shape (ADR-1318).
- **D-3 is triggered.** With a blocking hook installed that refuses, calls that returned on main
  now throw `HOOK_FAILED` (DC-6 A) after writing git's stop state:
  - `rebase(...)`, `rebase.continue()` and `rebase.skip()` whenever the todo they replay reaches a
    `reword` (K8);
  - `rebase.skip()` at a meld member whose group is re-committed (K4);
  - `rebase.continue()` committing any conflict resolution (DC-7 A; H12).

  The octopus call threw `UNSUPPORTED_OPERATION` on main, so it does not count. Under DC-6 B the
  first bullet would return instead, but the skip and continue rows have no stop to return
  (git fails the command and keeps the prior stop), so they throw under every option.
  The implementing commit is therefore `fix(rebase)!: …`, with a `BREAKING CHANGE` note naming
  the three calls and `HOOK_FAILED`.

### 5. Size and perf

- G-1/G-2/G-3: one function, one helper extracted from `commitFixupResolution`, one hook call.
  Under 0.2 kB gzipped.
- Octopus (ADRs 1315, 1316, 1318): the octopus arm, a reflog builder, the multi-parent
  `MERGE_HEAD`, the move of the octopus work-tree helpers out of `merge.ts` (mostly moved bytes).
  +0.6–1.0 kB gzipped.
- Hooks (G-5..G-8, DC-7, DC-9): one `HookName` literal, the `commit-hooks.ts` options (file,
  `commit` source, `edited`, `cleanup`), `indexTreeAfterHook` moved, the hook calls at four sites,
  the `hook-refused` arms and `hookRefusal`, the gated dirty-index test. +0.3–0.5 kB gzipped.
- Total estimate +1.1–1.7 kB gzipped. The caps sit within ~100 B: raise them once after review,
  on a clean build (`rm -rf dist .wireit`), in a `chore(size)` commit.
- Perf: no hot path. Each hook call costs a config read and, with a runner wired, a process
  spawn, on a reword, a re-commit, an octopus or a `continue` only; no pick gains a hook or a
  staged-change test (K10 stays out, DC-9 gated). No D-7 bench.

### 6. Shared hook helpers (`internal/commit-hooks.ts`)

No new hook machinery: every call goes through `runBlockingHook` / `runHook` /
`runInformationalHook` (`primitives/run-hook.ts`) and `applyCommitMessageHooks`.

```ts
export type PrepareCommitMsgSource = 'message' | 'merge' | 'squash' | 'commit';
type MessageFile = 'COMMIT_EDITMSG' | 'MERGE_MSG';
type MessageCleanup = 'whitespace' | 'strip';

interface CommitMessageHookOptions {
  readonly noVerify: boolean;              // existing: skips commit-msg
  readonly allowEmptyMessage: boolean;     // existing
  readonly source: PrepareCommitMsgSource;
  readonly file?: MessageFile;             // default 'COMMIT_EDITMSG'
  readonly edited?: string;                // the editor's output: written after prepare-commit-msg
  readonly cleanup?: MessageCleanup;       // default 'whitespace' (today's sanitizeMessage)
}
```

- Source `commit` passes `[path, 'commit', 'HEAD']` (K1, K5); the other sources keep
  `[path, source]`.
- `edited` is written over the file between `prepare-commit-msg` and `commit-msg`; absent, the
  file goes to `commit-msg` as the first hook left it (K3: a no-op editor keeps a rewrite).
- `cleanup: 'strip'` returns `sanitizeMessage(stripComments(text))`, the group re-commit's
  cleaning (R3).
- `indexTreeAfterHook(ctx)` is `commit.ts`'s private `treeAfterHook`, moved so `rebase.ts` does
  not import a command (the layering ADR-1316 keeps).
- Callers: `commit.ts` (unchanged behaviour), the reword amend (§ 2), the group re-commit (§ 1),
  the octopus (§ 3), the continue commits (DC-7 A: `{ source: 'message', noVerify: true }`, then
  `post-commit`).

## Decisions

| # | Choice | Outcome | Record |
|---|---|---|---|
| DC-1 | Row (d): fold the octopus recreation, or split it | **A, fold** (ratified by the user) | ADR-1315 |
| DC-2 | Hooks the octopus recreation fires | **A, all four**: `pre-merge-commit`, `prepare-commit-msg MERGE_MSG merge`, `commit-msg MERGE_MSG`, `post-merge 0`, in git's order, the blocking ones blocking (ratified by the user, **against** this design's recommendation B). H5 pins `prepare-commit-msg` as blocking too; § 3 treats all three alike. Generalised as doctrine D-9 | ADR-1317, D-9 |
| DC-3 | `reword` fires `post-rewrite amend` | **A, fold** (adopted, no trade-off) | ADR-1314 |
| DC-4 | Where the octopus work-tree write lives | **A, `internal/octopus-worktree.ts`** (adopted, no trade-off) | ADR-1316 |
| DC-5 | Result of a pre-last-head octopus failure | **A, `{ kind: 'conflict', conflicts: [] }`** (adopted, D-6) | ADR-1318 |
| — | G-1/G-2 skip arm | fold (adopted, D-5) | ADR-1313 |

## Decision candidates

New choices the hook pins raise. Not decided here.

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-6 | How a blocking hook's refusal surfaces from `rebase` / `continue` / `skip` (H4–H6, K4, K8, H12) | **A** write git's stop state first, then throw `HOOK_FAILED` (`hook`, `exitCode`, `stderr`), as `refuseResetStep` and `refuseDirtyIndexBeforeFirstPick` already do (write state, then throw) and as `commit` does on a refusing hook · **B** return a stop where git stops at a line: `{ kind: 'conflict', conflicts: [] }` for the octopus (as ADR-1318), `{ kind: 'stopped' }` for the reword; throw for the skip and continue rows, which have no new stop · **C** a new result kind `{ kind: 'hook-refused', hook, exitCode, … }` | A | Every hook refusal tsgit already surfaces is a `HOOK_FAILED` throw (`commit`, `pre-rebase`, `pre-push`). B drops the hook's exit code and stderr, shows a hook refusal as a conflict-free conflict (the same shape as O6), and still throws on two of the four paths. C adds a member to a public union (breaking under D-6) for a rare path. git exits 1 in all four cases, and its state lets `continue`/`skip`/`abort` resume, which A keeps. `!` is required under A and B alike (§ 4) |
| DC-7 | Hooks on a `continue` that commits a conflict resolution (H12, K9: `prepare-commit-msg COMMIT_EDITMSG message`, `post-commit`) | **A** fire them in `commitStoppedResolution` and `commitFixupResolution`, for every stop kind those serve (pick, two-parent merge, octopus, meld) · **B** fire them only when the stop is an octopus · **C** fire none; the continue commits join the deferred pick-path impact (K10) | A | D-5: both functions are edited here (`mergeParents`; the body shared with `recommitGroup`), and H12/K9 prove the divergence in them. git does not tell stop kinds apart, so B makes one function diverge by kind. C keeps the octopus continue (O4, H7) unfaithful on a path ADR-1315 creates. Cost: one more `continue` throw case (§ 4), already `!` |
| DC-8 | What `COMMIT_EDITMSG` holds when `prepare-commit-msg` runs on the editor paths (K1: a `squash` left in the chain; K5: `reword`). git writes the message + `\n` + its editor template (help lines, author, date, rebase progress, the staged-change list) | **A** the message only (HEAD's raw message for K1, the picked message for K5), plus one `docs/known-divergences.md` row for the missing template · **B** git's template byte for byte · **C** no `prepare-commit-msg` on these paths | A | The template is git's status display text (ADR-249): B needs a status renderer inside the sequencer, which is well past this change. Comment lines never reach the commit (strip cleanup), so commits, reflogs and every other hook argument stay byte-equal; only a hook that parses the comment block sees a difference. K2 (no editor) is already message-only, so A matches git there exactly. C breaks D-9 |
| DC-9 | A `pre-merge-commit` that stages a change (H9): git commits the octopus without it, and the next `pick` refuses over the staged change | **A** after an octopus whose `pre-merge-commit` ran, run the existing staged-change refusal before the next `pick` (§ 3) · **B** a `docs/known-divergences.md` row; tsgit replays the pick over the staged change · **C** a staged-change test before every pick | A | The hook is new here (ADR-1317), so this path becomes reachable only because of this change. `refuseDirtyIndexBeforeFirstPick` is the same refusal, written for the same broken assumption ("every pick leaves the index equal to HEAD"). Gating on `'ran'` keeps picks free; C taxes every pick for a hook-only case. Next-line kinds other than `pick` (`label`, `reset`, `merge`) are unpinned: planning pins them (lesson 069) |

### Settled by doctrine or earlier ADRs, not candidates

| Point | Settled by |
|---|---|
| G-1 and G-2 folded | ADR-1313 (D-5) |
| The group re-commit and the reword amend fire git's hooks (G-6, G-7) | D-9: these two paths are new or edited by this change. The pick path and the two-parent `merge -C` (K10) are neither, so they stay out |
| Hook file arguments are absolute (`<gitDir>/MERGE_MSG`, `<gitDir>/COMMIT_EDITMSG`) | ADR-067 |
| `pre-merge-commit` joins `HookName`; no new hook machinery | ADR-300 |
| `post-merge` and `post-commit` exit codes are ignored (H10) | ADR-301 |
| `!` on the implementing commit | D-3 (§ 4) |
| Rows (a)–(c) ship as regression interop rows, not code | lesson 033 |
| No bench row | D-7 not triggered: no hot path gains work |
| A13 (`exec`, `break`) | tsgit has neither verb (ADR-1170 feature gap, already known); pinned here only |

### ADRs

| # | Subject | Status |
|---|---|---|
| 1313 | A skipped meld member leaves the group; a group ending there is re-committed | written, accepted |
| 1314 | `reword` fires `post-rewrite amend <picked> <reworded>` | written, accepted |
| 1315 | `--rebase-merges` recreates an octopus merge | written, accepted (ratified) |
| 1316 | The octopus work-tree write moves to a shared internal module | written, accepted |
| 1317 | The octopus recreation fires git's merge hooks: **option A**, all four | written, accepted (ratified against the design) |
| 1318 | A pre-last-head octopus failure returns a conflict stop with no conflicts | written, accepted |
| 1319 | The group re-commit and the reword amend fire git's commit hooks (G-6, G-7) | candidate, adopted by D-9 |
| 1320 | How a blocking hook's refusal surfaces | candidate, DC-6 |
| 1321 | Hooks on a `continue` that commits a resolution | candidate, DC-7 |
| 1322 | The message file `prepare-commit-msg` sees on the editor paths | candidate, DC-8 |
| 1323 | A change staged by `pre-merge-commit` refuses the next pick | candidate, DC-9 |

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
- `rebase.test.ts`, reword (ADR-1314): `post-rewrite amend` is called `[picked, reworded]`, with
  and without a message change.
- `commit-hooks.test.ts` (§ 6; its existing fake `HookRunner` reads the file at each call):
  source `commit` passes `[path, 'commit', 'HEAD']`; `file: 'MERGE_MSG'` writes and re-reads
  `<gitDir>/MERGE_MSG`; `edited` is in the file `commit-msg` sees and not in the one
  `prepare-commit-msg` sees; without `edited` a `prepare-commit-msg` rewrite survives;
  `cleanup: 'strip'` drops `#` lines; defaults unchanged for `commit.ts`.
- Hook rows below use `MemoryHookRunner` (its `calls` log: names, args, order) or a fake runner
  that reads the message file, never a call-count spy (lesson 011). Each blocking hook's refusal is
  its own row (CLAUDE.md: guard clauses need isolated tests), and every refusal row asserts the
  `HOOK_FAILED` data (`hook`, `exitCode`) through try/catch, plus the files left on disk.
- `rebase-merges-steps.test.ts`, octopus hooks (R9): H1 order and arguments
  (`pre-merge-commit`, `prepare-commit-msg <gitDir>/MERGE_MSG merge`, `commit-msg
  <gitDir>/MERGE_MSG`, `post-merge 0`) with `MERGE_MSG` = 40 bytes as the hooks see it; H2/H3 the
  commit carries the rewritten message; H4, H5, H6 one row each: no commit, HEAD unchanged,
  `MERGE_HEAD`/`MERGE_MODE`/`ORIG_HEAD` written, `MERGE_MSG` = message + `\n` even after a
  rewrite, outcome `hook-refused`; H9 the commit's tree is the merged tree when the hook staged a
  file; H10 a `post-merge` exit 1 still commits; O2 and O6 fire no hook.
- `rebase.test.ts`, group re-commit hooks (R10): K1 `prepare-commit-msg <gitDir>/COMMIT_EDITMSG
  commit HEAD` sees HEAD's raw message, then `post-commit`, then `post-rewrite amend`; no
  `pre-commit`/`commit-msg`; K3 a rewrite lands, `strip` cleaned; K4 refusal: throws, HEAD = g,
  `current-fixups` already shortened, then `continue` keeps g and `skip` keeps g.
- `rebase.test.ts`, reword hooks (R11): K5 order (`pre-commit`, `prepare-commit-msg … commit HEAD`
  over the picked message, `commit-msg` over the supplied message, `post-commit`, `post-rewrite
  amend`); a resumed reword with no message keeps a `prepare-commit-msg` rewrite; K6 rewrite by
  `commit-msg`; K7 `pre-commit` staging lands in the amend tree; K8 one refusal row per hook
  (HEAD = X, stop persisted without `amend`, later hooks not called), then `continue` keeps X with
  `<t2> X` and no `amend` call.
- `rebase.test.ts`, continue hooks (DC-7 A, R12): after a pick, a two-parent merge, an octopus
  (H7, H12) and a meld stop: `prepare-commit-msg <gitDir>/COMMIT_EDITMSG message` then
  `post-commit`; refusal → throws, stop files and resolved index intact, HEAD unchanged.
- `rebase.test.ts`, DC-9 A (R13): a `pre-merge-commit` that stages a file → the next pick refuses
  and is rescheduled; a `pre-merge-commit` that ran without staging → the pick replays.
- `rebase-merges-steps.test.ts` (ADR-1315): two labels — fast-forward when the parents are kept;
  clean → three parents, reflog text, `ORIG_HEAD`; last-head conflict → `MERGE_HEAD` bytes
  (`a\nb\n`), `MERGE_MODE` `no-ff`, `MERGE_MSG` bytes (H11 rule); pre-last failure → no work-tree change,
  `MERGE_MSG` = message, outcome per ADR-1318; a label resolved through `refs/rewritten/` and one
  through a commit-ish.
- `rebase.test.ts` (ADR-1315): `continue` after an octopus stop commits every `MERGE_HEAD` parent;
  a two-parent `MERGE_HEAD` without an LF still reads.

### Interop

Peer pairs per row; git's todo comes from a `GIT_SEQUENCE_EDITOR` script file, tsgit's from the
same instructions; `FIXED_DATE` on both tools; `post-rewrite` logs compared with
`rewriteGroups`. Hook rows install one logging script per hook in both repositories (name,
arguments by basename, the message file's bytes) plus flag files for exit 1 or a rewrite, set
just before the step under test. git's log also holds the pick-path pair (K10) that tsgit does
not fire: each hook row truncates both logs right before the step under test, and its fixture
puts that step where no pick follows it before the assertion (or the assertion stops at the
step's last hook).

| Row | Pins | Suite | Assert (both tools) |
|---|---|---|---|
| I1 | A1, A2 | `rebase-interop.test.ts` | `post-rewrite` log groups equal |
| I2 | A4–A8, A10–A12 (one `it.each` over the next-line kind) | same | log groups equal (A7/A12 need ADR-1314) |
| I3 | S1, S2 | same | `current-fixups` and `rewritten-pending` bytes equal (47 / 95 / 41 / 82) |
| I4 | S3 | same | `rewritten-pending` names `<t1>` |
| I5 | G1–G6 (`it.each`) | same | HEAD~n message bytes, tree, reflog subjects, `post-rewrite` logs |
| I6 | G7–G9 | same | `current-fixups` and `message-squash` bytes at the second stop, then the final message after `continue` (G10) |
| I7 | S5 | same | no extra `amend`; history equal |
| I8 | W1, W2 | same | `post-rewrite amend` lines equal |
| I9 | A16 | `rebase-merges-interop.test.ts` | history shape and `post-rewrite` log |
| I10–I15 | O1–O7 | same | parents, author, message, reflog, `ORIG_HEAD`, `post-rewrite`; at the stops `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` bytes, the index, `rewritten-list`, `done`; after `continue`/`skip` the history |
| I16 | H1–H3, H10 | `rebase-merges-interop.test.ts` | hook log (names, basename args, message-file bytes), the commit message, exit/result |
| I17 | H4–H6 (`it.each` over the refusing hook) | same | git exits 1 / tsgit throws `HOOK_FAILED`; HEAD, index, `MERGE_HEAD`/`MERGE_MODE`/`MERGE_MSG` (41 bytes)/`ORIG_HEAD`/`REBASE_HEAD` bytes, `rewritten-list`, `done`, todo head, no `AUTO_MERGE`; hook log up to the refusal |
| I18 | H7, H8 | same | after `continue`: parents, message, reflog, the continue hook pair (DC-7 A), `post-rewrite` (both octopus lines); after `skip`: history and `post-rewrite` |
| I19 | H9 (DC-9 A) | same | the octopus oid and tree, `z` staged, the pick rescheduled, exit 1 / `WORKING_TREE_DIRTY` |
| I20 | H11, H12 | same | `MERGE_MSG` bytes (59) at the stop; no hook at the stop; at `continue` the hook pair, a rewrite landing, and a refusing `prepare-commit-msg` leaving the stop |
| I21 | K1–K3 | `rebase-interop.test.ts` | hook log, the re-commit's message bytes and reflog. K1 compares the message part of the file only (DC-8 A); K2 compares the whole file |
| I22 | K4, then `continue` / `skip` | same | the failed skip's state (`current-fixups`, `amend`, `rewritten-pending`, `REBASE_HEAD`, clean tree), then the final HEAD and `post-rewrite` |
| I23 | K5–K7 | same | hook order and arguments, `commit-msg` file bytes, the amend's message and tree, `post-rewrite amend` |
| I24 | K8 (`it.each` over `pre-commit`, `prepare-commit-msg`, `commit-msg`), then `continue` | same | HEAD = X, reflog, stop files (no `amend`), hooks not called after the refusal; after `continue` the history and `post-rewrite` |
| I25 | K9 (DC-7 A) | same | the continue hook pair after a pick stop and after a meld stop |
| X1 | G1 cross-tool: git stops, tsgit skips; tsgit stops, git skips | `rebase-interop.test.ts` | same final commit and log (lesson 028) |
| X2 | O3 cross-tool: git stops on the octopus, tsgit continues, and the reverse | `rebase-merges-interop.test.ts` | same three-parent result |
| X3 | H4 cross-tool: git's hook-refused stop continued by tsgit, and the reverse | same | same three-parent result and hook pair |
| X4 | K8 cross-tool: git's refused reword continued by tsgit, and the reverse | `rebase-interop.test.ts` | HEAD = X, same `post-rewrite` |

Each code row is first shown red on main, then the temporary revert is dropped. I1–I4, I7 and
I9 are green on main (regression pins).

### Mutation

Scoped Stryker (`.claude/workflow/mutation.md`) on `rebase.ts` (the changed helpers),
`rebase-merges-steps.ts`, the new octopus work-tree module and `merge-state.ts`, each with its
eponymous suites, plus `internal/commit-hooks.ts` with `commit-hooks.test.ts` and `commit.test.ts`.
Kill targets: the three guards of `skipMeldMember`, the `slice(0, -1)`, the `labels.length > 1`
arm, `MERGE_HEAD` line splitting, the `MERGE_MODE` literal, every hook name and argument literal
(`'commit'`, `'HEAD'`, `'merge'`, `'0'`, `'pre-merge-commit'`), the `MERGE_MSG` + `\n` rewrite,
the `edited` write position, the `'ran'` gate of DC-9, and the `hookRefusal` code test.

## Out of scope

- `exec`, `break` (A13): tsgit has no such verbs.
- Sequencer picks and the two-parent `merge -C` firing `prepare-commit-msg COMMIT_EDITMSG message`
  / `post-commit` (K10): `replayOne` and the two-parent `recreateMerge` arm are neither new nor
  edited by this change, so D-9 does not reach them, while the group re-commit (new) and the
  reword amend (edited by ADR-1314) are in. Deferred impact for triage, reported to the caller.
  Under DC-7 C the continue commits join it.
- The `edit`-stop amend at `continue` (`amendEditStop`): not edited, not pinned for hooks.
- tsgit's standalone `merge` not firing `pre-merge-commit` / `commit-msg`: backlog 32.9 (ADR-1317).
- git's editor template in `COMMIT_EDITMSG` (K1, K5): one ledger row under DC-8 A.
- The conflict-marker labels inside an octopus-conflicted file: tsgit writes `HEAD` / `<name>`
  where git writes `.merge_file_XXXXXX` temp names (ledger row 32.83). I10–I15 compare the index
  and the stop files, not the marked file bytes.
- `rebase -s <strategy>`: tsgit's `rebase` has no strategy option. git uses `octopus` for an
  octopus whatever `pull.octopus` says. Hunch only: git's `do_merge` ignores
  `pull.octopus`; to prove, set `pull.octopus=resolve` in O and compare the reflog text.
- A `merge -C` with an octopus whose one head is already merged into HEAD (git merge's
  "Already up to date with …" per head): not pinned; a row for planning.
