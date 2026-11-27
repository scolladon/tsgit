<!-- cspell:ignore userdiff textconv cachetextconv trustexitcode funcname xfuncname wordregex renamelimit indentheuristic configset wserrorhighlight suppressblankempty dirstat colormoved noprefix nonbool porcelain gitlink gitlinks diffcore -->
# Design — diff-driver-config-lazy-read

> Brief: backlog 32.1 row D16, plus a gap the user folded into this run.
>
> - **Half A (D16).** tsgit refuses *every* verb when a `[diff "<driver>"]` key is malformed.
>   git reads those keys only from the diff config callbacks, so only the verbs that load diff
>   config die. tsgit never validates `diff.renames` outside the merge machinery. git dies on it
>   in every verb that loads `git_diff_ui_config`.
> - **Half B (folded).** `status` never pairs renames. git pairs them in the staged column by
>   default (`R  c -> d`). It also pairs them in the worktree column for intent-to-add entries
>   (` R c -> d`). `diff.renames` and `status.renames` steer the pairing.
>
> Status: draft (decisions pending).

## Context

### Pinning setup

All rows were pinned against git 2.56.1 (macOS APFS, arm64). Every probe ran in a `mktemp -d`
throwaway with `GIT_*` scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1` and `LANG=C`, with
signing off and fixed author and committer dates. tsgit rows ran on main a9c5bcd5 through the
transpile hook (`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`).

The fixture, unless a row says otherwise: `main` holds `a` (`1\n2\n3\n`) and then `c`. `side`
branches from the first commit and adds `b`. `v1` is an annotated tag. `origin` is a bare clone
and `main` tracks it. The bad config is appended to `.git/config` **after** the setup, so
setup commands never see it.

Config fragments used in the tables:

| Tag | Fragment |
|---|---|
| `DRV` | `[diff "foo"]\n\tbinary = maybe` (rows marked †: also `cachetextconv`/`trustexitcode = maybe`, valueless `textconv`/`command`/`funcname`; the session's pins, re-checked on `binary`) |
| `REN` | `[diff]\n\trenames = maybe` |
| `IC` | `[core]\n\tignorecase = maybe` |
| `REN,T` | `REN` then `[diff]\n\trenames = true` (`T,REN`: the reverse) |

Messages: `fatal: bad boolean config value 'maybe' for 'diff.foo.binary'`;
`error: missing value for 'diff.foo.textconv'` then `fatal: bad config variable 'diff.foo.textconv' in file '.git/config' at line N`;
`fatal: bad boolean config value 'maybe' for 'diff.renames'`;
`fatal: bad numeric config value 'abc' for 'diff.renamelimit' in file .git/config: invalid unit`.

### git's rule (v2.56.1 source)

| Step | Source | Rule |
|---|---|---|
| G1 | `userdiff.c` `userdiff_config` | Applies to `diff.<name>.<type>` (a subsection is required). `funcname`, `xfuncname`, `command`, `textconv`, `wordregex` and `algorithm` go through `git_config_string`, which dies on a missing value. `trustexitcode` and `cachetextconv` go through `git_config_bool`. `binary` is a tristate: `auto` (case-insensitive) or the boolean grammar. A missing value is true. Any other type is ignored. |
| G2 | `diff.c` `git_diff_basic_config` | Parses `diff.renamelimit` (`git_config_int`) first, then G1, then the color slots, `wserrorhighlight`, `suppressblankempty`, `dirstat` and `git_diff_heuristic_config` (`diff.indentheuristic`, bool). It chains to `git_default_config` last. |
| G3 | `diff.c` `git_diff_ui_config` | Parses its own keys (`diff.color`, `colormoved`, `context`, `renames` (G5), `algorithm`, `noprefix`, `relative`, …) and then chains to G2. |
| G4 | `builtin/commit.c` `git_status_config` | Used by `status` and `commit` (through `git_commit_config`). It intercepts `status.renames` and `status.renamelimit` on every entry. It parses `diff.renames` and `diff.renamelimit` **only while the value is still unset**, so the first such entry, or an earlier `status.*` entry, settles the value and later entries are never parsed. Then it chains to G3. |
| G5 | `diff.c` `git_config_rename` | A missing value means rename detection. `copies` or `copy` (case-insensitive) means copy detection. Anything else goes through `git_config_bool` (`""` is false, an integer is a boolean). |
| G6 | `merge-ort.c` `merge_recursive_config` | Reads `diff.renamelimit`, `merge.renamelimit`, `diff.renames` and `merge.renames` from the configset, **last value only**. It runs only when a merge actually runs. tsgit already has this as `readMergeRenameConfig`. |
| G7 | one pass per callback | Each callback is one `repo_config` pass in file order, ending in `git_default_config`. So a diff key and an eager `core.*` key are refused by line: the lowest line dies first (O1–O14). |
| G8 | `git.c` `NEED_WORK_TREE` | `status`, `commit`, `stash`, `merge`, `cherry-pick`, `revert` and `rebase` run `setup_work_tree` **before** their builtin, so before any config pass. The work-tree refusal comes first even when an eager `core.*` key is bad (W1–W4). `log`, `grep` and `reflog` do not need a work tree, and they die on the config. |

Who loads which callback:

| Callback | Builtins (2.56.1) |
|---|---|
| G1 only | `grep` (`grep_config`), `cat-file` (all modes), `blame` (adds `diff.indentheuristic`, and reads `diff.algorithm` itself), `archive --format=zip` |
| G2 | `stash` (every subcommand, through `git_stash_config`), the sequencer (`sequencer_init_config` → `git_sequencer_config`: `cherry-pick` and `revert` with every action, `rebase` when the sequencer runs), `submodule status`/`summary` (once per populated submodule), `add -p`/`-e`, `diff-files`/`diff-index`/`diff-tree` |
| G3 | `log`, `show`, `whatchanged`, `format-patch` (`git_log_config`), `diff`, `merge` (every action, `git_merge_config`), `range-diff`, `stash show`, and anything that runs `git log`/`git show` as a subprocess (`reflog` list, `notes show`, `stash list` when a stash exists) |
| G4 | `status`, `commit` (every form: `--allow-empty`, `--no-status`, nothing to commit) |

### Pinned matrix V — the die sets (exit codes)

The `none` class: exit 0 on `DRV` and on `REN`:
`add`, `reset` (mixed, hard), `checkout -- a`, `checkout <branch>`, `checkout -b`, `switch`,
`restore`, `rm`, `mv`, `branch`/`-d`/`-m`, `tag`/`-d`, `rev-parse`, `describe` (`--dirty`,
clean or dirty), `fsck`, `gc`, `ls-files`, `notes add`/`list`/`remove`, `merge-base`, `cherry`,
`name-rev`, `rev-list`, `reflog expire --all`, `reflog delete`, `pack-refs`,
`maintenance run --task=pack-refs`, `bundle create`/`verify`/`list-heads`,
`sparse-checkout set`/`list`/`disable`, `submodule add`/`init`/`sync`/`update`/`deinit` (with a
clean superproject config), `submodule status` with no submodule, `remote -v`, `fetch`, `push`,
`clone`, `worktree add`/`list`, `config --get`, `shortlog`, `archive` (tar), `rebase` (up to date),
`rebase --abort` (V14).

| # | git verb | `DRV` | `REN` | Class |
|---|---|---|---|---|
| V1 | `status`, `commit` (`--allow-empty`, `--no-status`, nothing to commit) † | 128 | 128 | G4 |
| V2 | `log`, `show`, `whatchanged`, `diff`, `range-diff`, `format-patch`, `apply --check` † | 128 | 128 | G3 |
| V3 | `merge side`, `merge --abort`, `merge --continue` (an error with no merge in progress, but the config dies first) | 128 | 128 | G3 |
| V4 | `pull --no-rebase` (merge subprocess) | 128 | 128 | G3 |
| V5 | `notes show` (execs `git show`) | 128 | 128 | G3 |
| V6 | `reflog` (list, i.e. `log -g`) | 128 | 128 | G3 |
| V7 | `stash push`, `stash apply`, `stash pop`, `stash drop` | 128 | 0 | G2 |
| V8 | `stash list`, no stash | 128 | 0 | G2 |
| V9 | `stash list` with one stash, `stash show` | 128 | 128 | G2, then G3 (`log -g` / `diff`) |
| V10 | `cherry-pick side`, `rebase side` (not up to date), `pull --rebase` | 128 | 128 | G2, plus G6 when the pick merges |
| V11 | `cherry-pick --abort`/`--skip`/`--continue` (in progress), `revert --abort` | 128 | 0 | G2 |
| V12 | `rebase -i side` stopping at a leading `break` | 128 | 0 | G2 (no pick ran, so G6 did not run) |
| V13 | `rebase --continue` after that `break` | 128 | 128 | G2, plus G6 |
| V14 | `rebase --abort` after that `break` | 0 | 0 | none |
| V15 | `grep 1`, `blame a`, `cat-file -p HEAD`, `cat-file blob HEAD:a`, `archive --format=zip` | 128 | 0 | G1 |
| V16 | `submodule status`/`summary` with one populated submodule | 128 | 0 | G2, per submodule |
| V17 | `worktree remove ../wt2` (runs `status --porcelain` in the worktree) | 128¹ | 128¹ | the child's G4 |
| V18 | the submodule's own config bad (`DRV` in `.git/modules/sm/config`): superproject `status`, `rm sm`, `submodule deinit sm`, `describe --dirty` | 128 | — | the child's G4 |

¹ The child prints the config fatal, then the parent prints `fatal: failed to run 'git status' on '../wt2', code 128`. The worktree is kept.

**tsgit on main.** Every verb probed refuses on `DRV` with `CONFIG_BAD_BOOLEAN_VALUE { key: 'diff.foo.binary' }`:
`add`, `reset`, `checkout`, `status`, `commit`, `log`, `show`, `diff`, `merge.run`, `cherryPick.run`, `rebase.run`, `stash.list`,
`revParse`, `grep`, `blame`, `reflog`, `catFile`, `notes.read`, `rangeDiff`, `whatchanged`, `submodule.list`, `describe`,
`branch.create`, `tag`. On `REN`, only `merge.run`, `cherryPick.run` and `rebase.run` refuse (through
`readMergeRenameConfig`). Every other verb succeeds, `status`, `commit`, `log`, `show`, `diff` and `stash.list` included.

### Pinned matrix K — key inventory

Each key was set alone. Columns: `status` (G4), `stash push` (G2), `grep` (G1), `add` (none), `blame`.
tsgit on main checks `status` and `add`.

| # | Key | status | stash | grep | add | blame | tsgit status / add |
|---|---|---|---|---|---|---|---|
| K1 | `diff.foo.algorithm` valueless | 128 | 128 | 128 | 0 | 128 | 0 / 0 (not in `DIFF_STRING_KEYS`) |
| K2 | `diff.foo.wordregex` / `xfuncname` valueless | 128 | 128 | 128 | 0 | 128 | refuses on every verb |
| K3 | `diff.foo.binary` valueless, `= AUTO`; `diff.foo.cachetextconv` valueless; `diff.foo.bogus` valueless | 0 | 0 | 0 | 0 | 0 | 0 |
| K4 | `diff.renamelimit = abc`, `diff.renamelimit` valueless | 128 | 128 | 0 | 0 | 0 | 0 (tsgit refuses only in merge, cherry-pick and rebase) |
| K5 | `diff.renames` valueless, `=` (empty), `= COPY`, `= 2` | 0 | 0 | 0 | 0 | 0 | 0 |
| K6 | `diff.indentheuristic = maybe` | 128 | 128 | 0 | 0 | 128 | 0 |
| K7 | `diff.suppressblankempty = maybe`, `diff.wserrorhighlight = bogus`, `diff.dirstat` valueless, `color.diff.meta = bogus` | 128 | 128 | 0 | 0 | 0 | not probed (tsgit has no reader) |
| K8 | `diff.algorithm = bogus` | 128 | 0 | 0 | 0 | 128 | not probed |
| K9 | `diff.context = -1`, `interhunkcontext = -1`, `noprefix`/`relative`/`autorefreshindex`/`trustexitcode = maybe`, `colormoved`/`colormovedws = bogus`, `statnamewidth = abc`, `orderfile`/`external`/`wordregex`/`submodule`/`ignoresubmodules`/`srcprefix` valueless, `color.diff = bogus` | 128 | 0 | 0 | 0 | 0 | not probed |
| K10 | `color.ui = bogus` | 128 | 0 | 128 | 128 | 0 | outside this change (`git_color_default_config`, not a diff callback) |

### Pinned matrix O — ordering (lesson 065: one row per pair of steps)

| # | Config (top to bottom) | Verb | git names |
|---|---|---|---|
| O1/O2 | `IC`,`DRV` / `DRV`,`IC` | `status` | `core.ignorecase` / `diff.foo.binary` |
| O3/O4 | same | `log` | lowest line (same as O1/O2) |
| O5/O6 | same | `grep` | lowest line |
| O7/O8 | same | `stash list` (one stash) | lowest line |
| O9/O10 | same | `cherry-pick side` | lowest line |
| O11/O12 | same | `blame a` | lowest line |
| O13/O14 | same | `cat-file -p` | lowest line |
| O15/O16 | `REN`,`DRV` / `DRV`,`REN` | `status` | `diff.renames` / `diff.foo.binary` |
| O17/O18 | `IC`,`REN` / `REN`,`IC` | `status` | `core.ignorecase` / `diff.renames` |
| O19/O20 | `status.renames=false`,`REN` / `REN`,`status.renames=true` | `status` | 0 (`status.renames` set the value, so G4 skips `diff.renames`) / `diff.renames` (still unset when it is read; S23) |
| O21 | `status.renames=false`,`REN` | `commit --allow-empty` | 0 |
| O22 | `status.renames=false`,`REN` | `log` | `diff.renames` (G3 parses every entry) |
| O23/O24/O25 | `status.renames = maybe` | `status` / `commit` / `log` | `status.renames` / `status.renames` / 0 |
| O26 | `status.renamelimit = abc` | `status` | `status.renamelimit` |
| O27/O28 | `status.renamelimit=5`,`diff.renamelimit=abc` / reversed | `status` | 0 / `diff.renamelimit` |
| O29 | `T,REN` | `status`, `commit` | 0 (the first value settles it) |
| O30 | `[diff] renames = false`,`REN` | `status` | 0 |
| O31 | `T,REN` | `log`, `stash list` (one stash) | `diff.renames` |
| O32 | `diff.renamelimit=5`,`diff.renamelimit=abc` | `status` / `log` | 0 / `diff.renamelimit` |
| O33 | `status.renames=maybe`,`status.renames=true` | `status` | `status.renames` (every `status.*` entry is parsed) |
| O34 | `REN,T` | `merge side` | `diff.renames` (G3 parses every entry) |
| O35 | `REN,T` | `cherry-pick side`, `rebase side` | 0 (G6 reads the last value) |
| O36 | `T,REN` | `cherry-pick side`, `rebase side` | `diff.renames` |
| O37 | `DRV` | `log nosuchrev`, `show nosuchrev`, `diff nosuchrev`, `merge nosuchrev`, `cherry-pick nosuchrev` | the config (it is read before the revision) |
| O38 | `DRV` | `log` / `status` on an unborn branch; `commit` with nothing to commit; `stash` with no local changes | the config |
| O39 | `DRV` + a planted `MERGE_HEAD` | `merge side`, `cherry-pick side` | the config (before the in-progress refusal) |
| O40 | `DRV`,`IC` | `rebase side` | `core.ignorecase`: `rebase_config` (`git_default_config`) is a full pass **before** the sequencer's G2 pass |
| O41 | `DRV`,`IC` | `pull --no-rebase` | `core.ignorecase` (`git_pull_config` pass, then the merge subprocess) |
| O42 | `DRV`,`IC` | `notes show` | `core.ignorecase` (`notes` pass, then `git show`) |
| O43 | `DRV`,`IC` | `submodule status` (one populated) | `core.ignorecase` (the helper's own pass, then G2 per submodule) |
| O44 | `REN`,`DRV` | `stash list` (one stash) | `diff.foo.binary`: the G2 pass at `cmd_stash` entry finishes before `log -g`'s G3 pass |
| O45 | `DRV`,`IC` | `reflog`, `merge --abort` | `diff.foo.binary` (one G3 pass: lowest line) |
| O46 | `[diff] renamelimit` valueless | `status` | `bad numeric config value '' for 'diff.renamelimit' … invalid unit` (`git_config_int` on no value, so a numeric refusal with `value: ''`, not a missing-value refusal) |

tsgit on main matches O1–O18 for the verbs that refuse at all (the eager gate races by line), and
gets O19–O33 wrong: it never reads `status.*` and never validates `REN` outside merge.
`merge.run` on `REN,T` succeeds (O34 diverges, because `readMergeRenameConfig` reads the last
value). `cherryPick.run` matches O35/O36.

### Pinned matrix W — bare repository (G8)

| # | Config in the bare repo | Verb | git | tsgit main |
|---|---|---|---|---|
| W1 | `IC` | `status`, `stash list`, `commit`, `merge main` | `this operation must be run in a work tree` | `status`, `stash.list`, `commit`: `CONFIG_BAD_BOOLEAN_VALUE core.ignorecase` |
| W2 | `DRV` | `status`, `merge`, `commit`, `cherry-pick` | work-tree refusal | eager config refusal |
| W3 | `REN` | `status` | work-tree refusal | work-tree refusal (on `REN` alone) |
| W4 | `DRV` / `REN` | `log -1`, `grep 1 main`, `reflog` | the config | `DRV`: the config |

### Pinned matrix S — status rename pairing (`git status --porcelain` and `--porcelain=v2`)

Fixture: `c` and `f` are two different 10-line files, and `g` is `x\n`. The rows show v1 and
then the v2 tracked lines.

| # | Scenario | git v1 | git v2 (abridged: `XY sub mH mI mW hH hI score path\torig`) |
|---|---|---|---|
| S1 | `git mv c d` | `R  c -> d` | `2 R. N... 100644 100644 100644 e225… e225… R100 d\tc` |
| S2 | `diff.renames=false`, `git mv c d` | `D  c` / `A  d` | two `1` lines |
| S3 | `diff.renames=true`, `status.renames=false` | `D  c` / `A  d` | — |
| S4 | `diff.renames=false`, `status.renames=true` | `R  c -> d` | as S1 |
| S5 | `diff.renames=copies`, `cp c e; add e` (`c` unchanged) | `A  e` | no copy, because the source is unmodified (no `--find-copies-harder`) |
| S6 | `diff.renames=copies`, `cp c e; echo >> c; add c e` | `M  c` / `C  c -> e` | `2 C. … C100 e\tc` |
| S7 | `status.renames=copies`, as S6 | as S6 | as S6 |
| S8 | `diff.renames=copies`, `git mv c d; cp d e; add e` | `C  c -> d` / `R  c -> e` | `C100 d\tc`, `R100 e\tc` |
| S9 | `git mv c d`, 4 of 10 lines changed, staged | `R  c -> d` | `R59`, `hI` = the new blob |
| S10 | `git mv c d`, 6 of 10 lines changed, staged | `D  c` / `A  d` | below the 50% threshold |
| S11 | `git mv c d; echo wt >> d` | `RM c -> d` | `2 RM N... 100644 100644 100644 e225… e225… R100 d\tc` |
| S12 | `git mv c d; rm d` | `RD c -> d` | `2 RD N... 100644 100644 000000 … R100 d\tc` |
| S13 | `git mv c d; chmod +x d; add d` | `R  c -> d` | `2 R. N... 100644 100755 100755 … R100 d\tc` |
| S14 | `mv c d; git add -N d` (intent-to-add) | ` R c -> d` | `2 .R N... 100644 100644 100644 e225… e225… R100 d\tc` (index side = the **source's** index blob; head copied from index, as for every row with no X) |
| S15 | `rm c; cp f d; git add -N d` (dissimilar) | ` D c` / ` A d` | `1 .D …`, `1 .A N... 000000 000000 100644 0… 0… d` |
| S16 | `mv c d; git add -N d; git rm --cached c` | `D  c` / ` A d` | no pairing across columns |
| S17 | `git rm --cached c; git add -N c` | `DA c` | — |
| S18 | `status.renamelimit=1`, two inexact renames | `D  c`/`A  d`/`D  f`/`A  h` | the limit skips the inexact pass; **nothing on stderr** |
| S19 | `status.renamelimit=1`, two exact renames | `R  c -> d` / `R  f -> h` | the exact pass is never limited |
| S20 | `cp c d; cp c e; add d e; rm c` | `R  c -> d` / `A  e` | one source, one rename |
| S21 | `git mv sm sm2` (a gitlink) | `M  .gitmodules` / `R  sm -> sm2` | `2 R. S... 160000 160000 160000 … R100 sm2\tsm` |
| S22 | `rm f`; a gitlink `g2` added with `f`'s blob oid | `D  f` / `AD g2` | a file never pairs with a gitlink |
| S23 | `REN` + `status.renames=true` (later line) | dies on `diff.renames` | G4: `diff.renames` was still unset when it was read |

**tsgit on main**: S1 → `deleted c` + `added d`. S6 → `modified c` + `added e`. S11 → `deleted c` + `added/modified d`.
S14 and S15 → `./deleted c` + **`added/modified d`**. The intent-to-add entry shows in the staged
column, where git's status hides it (`ita_invisible_in_index`) and reports ` A`. That is a second,
independent gap (G-f).

### Internal consumers of `status` (they must not change behaviour or cost)

| Consumer | What git runs | Gate after this change | Pairing |
|---|---|---|---|
| `describe` `computeDirty` (`status(ctx)`) | in-process `diff-index`, no diff config (V-none) | **no** diff gate for the superproject. Its gitlinks' children keep theirs (V18) | off |
| `rm` → `statusForDirtyCheck(child, …)` | `status --porcelain` in the submodule (V18) | the child's G4 gate | off |
| `submodule.deinit` → `status(child)` | `status --porcelain` in the submodule (V18) | the child's G4 gate | off |
| `worktree.remove` → `status(child)` | `status --porcelain` in the worktree (V17) | the child's G4 gate | off |
| `status` → `submoduleStatesOf` → `statusForDirtyCheck(child)` | `status --porcelain=2` per submodule (V18) | the child's G4 gate | off |

Pairing does not change `clean`, `changes.length > 0` or the `submodule` flags, so none of these
results change. "Off" saves the pairing cost on the dirty-check path.

### Gaps (verdicts under doctrine)

| Gap | Rows | Verdict |
|---|---|---|
| G-a: driver keys refused by every verb | V-none, V15, K2 | The subject of D16. |
| G-b: `diff.renames` not validated by G3/G4 verbs | V1–V6, V9, O15–O18, O22, O31, O34 | The subject of D16. |
| G-c: `status.renames`, `status.renamelimit` and `diff.renamelimit` not validated; G4's first-value rule | O19–O33, K4 | Folded: the same parse sequence (lesson 065). Half B reads these keys. |
| G-d: `diff.foo.algorithm` valueless accepted | K1 | Folded: the same G1 list the gate already carries, missing one type. |
| G-e: the rest of G2/G3 (K6–K9) | K6–K9 | Scope is **DC-1**. |
| G-f: an intent-to-add entry shows as a staged `A` | S14, S15, tsgit row | Needed by S14 (worktree rename pairing). Scope is **DC-4**. |
| G-g: work-tree refusal after the eager config in bare repos (G8) | W1, W2 | The gate variants this change introduces for G2/G4 verbs put `requireWorkTree` first, as `assertOperationalRepositoryWithCommandKeys` already does. Folded by D-5 (same seam). **DC-3** covers the verbs whose gate this change does not otherwise touch. |
| G-h: `merge.run` on `REN,T` | O34 | Folded: `merge` joins G3, which parses every entry. |
| G-i: staged rename/copy pairing absent from `status` | S1–S13, S18–S22 | Half B. |
| G-j: `diff` reads `diff.renames` only through `ctx.config` (ADR-242 territory) | — | Out of scope. This change validates the key for `diff`; it does not change `diff`'s detection default. |

### Code map (names, not line numbers)

- `src/application/primitives/internal/repo-state.ts`
  - `DIFF_BOOLEAN_KEYS`, `DIFF_STRING_KEYS`, `diffDriverCandidates(ctx)`: these leave the eager race (`selectEagerCandidate`).
  - `EagerCandidate`, `throwEagerCandidate`, `pickLowerLine`, `selectEagerCandidate`, `computeGateVerdict`, `memoizeGateVerdict` (memo), `assertOperationalRepository`, `assertOperationalRepositorySettingsFirst`, `assertOperationalRepositoryWithCommandKeys(ctx, CommandBooleanKeys)`, `refuseCommandKey`, `earlierOf`, `requireWorkTree`. The pattern to generalise is `assertOperationalRepositoryWithCommandKeys`: setup, `requireWorkTree`, then the command-key scan; only a hit re-derives the eager winner.
- `src/application/primitives/config-read.ts`: `findFirstValuelessInSection(ctx, section, keys, { requireSubsection })`, `findFirstInvalidBooleanInSection`, `findFirstInvalidDiffBinary`, `findFirstRejectedBoolean(ctx, BooleanWalkTarget)` (private; has `accepts` and `fixedKey`), `findFirstInvalidBoolean`, `findLastEntry`, `findEntries`, `parseGitBoolean`.
- `src/application/primitives/internal/merge-rename-config.ts`: `COPY_WORDS`, `parseRenames` (G5 grammar, last value), `parseLimit` (`git_config_int`). The G5 parser moves to the domain (§A2) and both use it.
- `src/application/primitives/internal/repo-settings-gate.ts` (`assertRepoSettingsValid`): the settings-first order for `status`/`commit`.
- Commands, one gate call each (the full list is in §A4): `status.ts` (`statusInScope`), `commit.ts`, `log.ts`, `show.ts`, `whatchanged.ts`, `diff.ts`, `range-diff.ts`, `merge.ts` (`mergeRun`), `continue-merge.ts`, `abort-merge.ts`, `cherry-pick.ts` (×4), `revert.ts` (×4), `rebase.ts` (×4), `stash.ts` (`gateStash`), `grep.ts`, `blame.ts`, `cat-file.ts`, `reflog.ts` (gate before the `action` dispatch), `notes.ts` (`notesRead`), `submodule.ts` (`submoduleList`), `pull.ts`, `describe.ts` (`computeDirty`).
- `src/application/commands/status.ts`: `ChangedPath`, `ChangeKind`, `StatusResult`, `DirtyCheckStatusOptions`, `statusForDirtyCheck`, `statusInScope`, `reportStatus`, `collectStagedKinds` (consumes `diffIndexAgainstTreeKeyed(index, headTree)`), `buildChanges`, `buildChangedPath`, `toStagedKind` (exported), `toUnstagedKind`.
- `src/domain/diff/index-diff.ts`: `diffIndexAgainstTreeKeyed(index, tree): TreeDiff`.
- `src/application/primitives/detect-similarity-renames.ts`: `detectSimilarityRenames(ctx, diff, RenameDetectOptions?, preimage?)`, `DEFAULT_LIMIT = 1000`. `src/domain/diff/rename-detect.ts`: `RenameDetectOptions { limit, threshold, copies, breakRewrites }`. `src/domain/diff/diff-change.ts`: `RenameChange`/`CopyChange` (`similarity: { score, maxScore }`).
- `src/domain/commands/error.ts`: `configBadBooleanValue(key, source, value)`, `configMissingValue(key, source, line)`, `configBadNumericValue(key, source, value, reason)`. No new codes.
- Tests: `test/unit/application/primitives/internal/repo-state*.test.ts`, `test/unit/application/primitives/config-read*.test.ts`, `test/unit/application/commands/status*.test.ts`; interop `test/integration/status-interop.test.ts` (`reconstruct`, `reconstructV2`, `gitPorcelain` / `gitPorcelainV2`, which pass `--no-renames` today), `test/integration/interop-helpers.ts` (`GIT_AVAILABLE`, `git`, `runGit`, `tryRunGitWithExit`); bench `test/bench/status.bench.ts`, `status-dirty.bench.ts`.

### Constraining ADRs, doctrine, lessons

ADR-226 (the prime directive) and ADR-249 (structured fields only: a score, not `R100`).
ADR-269 / `status-diff-correlation.md` (one `ChangedPath` per path). ADR-242 (`show` detects
renames by default). ADR-1170 (the filing bar and the way back). ADR-1257 / D-6 (verdict-only
fixes are not breaking). ADR-1287 (an additive optional member is `feat` without `!`). D-5 (fold
divergences in an edited seam), D-7 (perf gates). Lesson 065: the whole of G4's parse
sequence is folded (G-c), and pairs are pinned (O-matrix).

## Requirements

- **R1** A verb in the `none` class (§A4) never refuses because of a `diff.*` or `status.*` key (V-none, V14).
- **R2** A G1 verb refuses on the first malformed driver key (K1–K3 grammar, `algorithm` included) with `CONFIG_MISSING_VALUE { key, source, line }` or `CONFIG_BAD_BOOLEAN_VALUE { key, source, value }`.
- **R3** A G2 verb refuses on G1 plus every malformed `diff.renamelimit` entry with `CONFIG_BAD_NUMERIC_VALUE { key, source, value, reason }`. A valueless entry is `value: ''`, `reason: 'invalid unit'` (O46). Plus the DC-1 extension.
- **R4** A G3 verb refuses on G2 plus every malformed `diff.renames` entry (G5 grammar: K5 passes), plus the DC-1 extension.
- **R5** `status` and `commit` follow G4: every `status.renames`/`status.renamelimit` entry is parsed, and `diff.renames`/`diff.renamelimit` are parsed only until a value is set (O19–O33).
- **R6** Ordering: when the builtin's first config pass is the diff callback, a diff-class refusal and an eager-class refusal race by line, and the lowest line wins (O1–O18, O45). When the builtin runs a `git_default_config` pass first (`rebase`, `pull`, `notes show`, `submodule status`), the eager class refuses first whatever the lines (O40–O43). Two diff passes in sequence refuse in pass order (O44). The pass runs after setup, after the settings tier for `status`/`commit`, and after `requireWorkTree` for G8 verbs (W1–W3). It runs before every refusal of the command itself (O37–O39).
- **R7** The memoised eager verdict still serves every verb. A diff class pays one scan of the cached token stream on the hit path.
- **R8** `status` pairs renames in the staged column under G4's effective mode: off, renames, or copies. The default is renames. Both sources and destinations are considered under copies (no harder search). The 50% threshold applies, and the limit is `status.renamelimit` → `diff.renamelimit` → 1000 (exact pairs are never limited, and the skip prints no warning). S1–S13, S18–S22.
- **R9** The pairing reports structured data: the destination record carries the source path, the kind (rename or copy) and an integer score (`floor(score·100/maxScore)`). A renamed source has no record of its own. Shape: DC-2.
- **R10** Worktree-column pairing for intent-to-add entries (S14–S17), if DC-4 folds it.
- **R11** Dirty-check consumers (the internal-consumers table) keep their results. Pairing is off there. `describe --dirty` runs no diff gate on its own repository.
- **R12** No rendered text. The interop test rebuilds v1 (`R  c -> d`) and v2 (`2 R. … R100 d\tc`) from the fields.

## Design — Half A

### A1. Diff config classes

```ts
// src/application/primitives/internal/diff-config-gate.ts (new)
export type DiffConfigClass = 'userdiff' | 'basic' | 'ui' | 'status';
```

Each class names the finders it adds to the race. Each finder returns `EagerCandidate | undefined`
from the cached tokens:

| Class | Finders |
|---|---|
| `userdiff` | the three moved driver finders, with `'algorithm'` added to `DIFF_STRING_KEYS` |
| `basic` | `userdiff` + `findFirstInvalidRenameLimit(ctx)` (every `diff.renamelimit` entry, `git_config_int` grammar) + DC-1 |
| `ui` | `basic` + `findFirstInvalidRenames(ctx)` (every `diff.renames` entry, G5 grammar, `fixedKey: 'diff.renames'`) + DC-1 |
| `status` | `ui` minus its two plain finders (G4 intercepts `diff.renames` and `diff.renamelimit` before chaining to G3), plus `findFirstStatusRenameRefusal(ctx)`: one walk in file order that refuses every bad `status.renames`/`status.renamelimit`, and a `diff.renames`/`diff.renamelimit` entry only while its slot is unset (G4) |

`blame` reads `diff.indentheuristic`, and `diff.algorithm` itself, as `userdiff` plus extras
(K6, K8). These extras are part of DC-1 and absent under DC-1 option A.

### A2. `diff.renames` grammar in the domain

`src/domain/config/rename-detection.ts` (new): `parseRenameDetection(value: string | null): RenameDetection | undefined`,
where `RenameDetection = 'off' | 'renames' | 'copies'`. `null` means `renames`. `copies`/`copy`
match case-insensitively. Otherwise the input goes through `parseGitBoolean`, and `undefined`
means refuse. `merge-rename-config.ts`'s `parseRenames` delegates to it (merge maps `copies` to
`true`, unchanged). Property sibling `rename-detection.properties.test.ts`, applying the lenses
of `.claude/workflow/property-testing.md`: every case-fold of `copies`/`copy` maps to `copies`;
any value accepted by `parseGitBoolean` maps to `off`/`renames` with the same truth value;
anything else maps to `undefined`.

### A3. Gate variant

```ts
export interface DiffConfigGate {
  readonly diff: DiffConfigClass;
  readonly workTree?: string;      // the operation name, for G8 verbs: requireWorkTree runs first
  readonly settingsFirst?: true;   // status, commit (prepare_repo_settings)
  readonly order: 'race' | 'after-eager'; // 'after-eager': a git_default_config pass precedes the diff pass (O40–O43)
}
export const assertOperationalRepositoryWithDiffConfig: (ctx: Context, gate: DiffConfigGate) => Promise<FilePath>;
```

The steps run in this order:

1. `assertUsableHeadAndOpenEpoch`
2. `assertTrustedAndFormat(assertDiscoveryAndRoot)`
3. `assertRepoSettingsValid` if `settingsFirst`
4. `requireWorkTree` if `workTree`
5. run the class finders → `pickLowerLine`
6. on a hit, `throwEagerCandidate(earlierOf(hit, await selectEagerCandidate(ctx)))`
7. `memoizeGateVerdict(ctx, computeGateVerdict)`
8. `assertWorktreeCoreBooleansValid`

With `order: 'after-eager'`, step 7 runs before step 5 and step 6 throws the diff hit without a
race. The memo already refused any eager key.

This is `assertOperationalRepositoryWithCommandKeys` with a list of finders in place of one
boolean key set. `CommandBooleanKeys` (checkout) becomes one more finder list on the same
skeleton, so the two variants share it. Its `refuseCommandKey`/`earlierOf` stay as they are.

The diff candidates race with the eager candidates only after a hit, so the memo still holds the
eager-only verdict and `none` verbs are unaffected. Cost on the hit path: one scan of the cached
tokens per command (the DC-6 precedent of checkout-remote-branch-dwim).

### A4. Command mapping (every Tier-1 command)

| Class | tsgit commands (git evidence) |
|---|---|
| none | `add`, `addAll` (V-none), `archive` (tsgit serialises nothing, so tar only), `branch.*`, `bundle.*`, `checkout`, `clone`, `config.*`, `describe` (superproject), `fetch`, `fetchMissing`, `fsck`, `init`, `maintenance`, `mv`, `nameRev`, `notes.add`/`list`/`remove`, `packObjects`, `packRefs`, `push`, `rebase.abort` (V14), `rebase.run` when up to date, `reflog` `exists`/`expire`/`delete`, `remote.*`, `reset`, `revList`, `revParse`, `rm`, `shortlog`, `sparseCheckout.*`, `submodule.add`/`init`/`update`/`sync`/`deinit`, `tag.*`, `worktree.*`, `readFileAt` (DC-5) |
| userdiff | `grep`, `catFile`, `blame` (V15) |
| basic | `stash.push`/`apply`/`pop`/`drop` (V7), `stash.list` (V8, and `ui` when `refs/stash` exists, V9), `cherryPick.*`, `revert.*` (V10, V11), `rebase.run` past the up-to-date check, `rebase.continue`/`skip` (V12, V13), `submodule.list` when at least one gitlink is populated (V16) |
| ui | `log`, `show`, `whatchanged`, `diff`, `rangeDiff`, `merge.run`/`continue`/`abort` (V2, V3), `notes.read` (V5), `reflog` list (V6), `pull` with the merge integration (V4; the rebase integration takes `rebase.run`'s class, V10) |
| status | `status`, `commit` (V1) |

G8 (`workTree` set): `status`, `commit`, `stash.*`, `merge.*`, `cherryPick.*`, `revert.*`, `rebase.*`.

Three classes depend on a condition: `stash.list`, `submodule.list` and `rebase.run`. Each command
checks its condition (a `refs/stash` read, a populated gitlink, the up-to-date verdict) before it
calls the class check. They do this through a second entry point,
`assertDiffConfigValid(ctx, cls)` (steps 5–6 alone, never racing), called where git's pass runs.
`stash.list` with a stash runs the `basic` race in its gate and then `assertDiffConfigValid(ctx, 'ui')`
(O44). `order` per command: `'after-eager'` for `rebase.*`, `pull`, `notes.read` and
`submodule.list` (O40–O43), and `'race'` for every other diffed command (O1–O18, O45).

The G6 reads (`readMergeRenameConfig`) stay as they are. They still give O35/O36, because
`basic` does not parse `diff.renames`.

### A5. Ordering rules, restated against the matrices

- O1–O18: the single pass is the line race of steps 5–6.
- O19–O33: `findFirstStatusRenameRefusal` uses the "first entry settles the slot" logic. It is one function over the tokens, so its order within the pass is the walk's.
- W1–W3: step 4 comes before steps 5–7 for G8 verbs. The eager core class moves behind the work-tree check **for those verbs only**. That fixes G-g for them (DC-3).
- O37–O39: every listed command already calls its gate first. Each part adds a red test per row to keep it that way.
- O40–O45: the `order` field, as set per command in §A4.
- Derived from source and not pinned yet. Part PA5 pins each one first, and a row that disagrees reopens §A4:
  `rebase --skip` (in `run_sequencer_rebase` with `--continue`, so G2); `revert --continue`/`--skip`
  (`cmd_revert` calls `sequencer_init_config`, as `cmd_cherry_pick` does); `submodule status` on a
  registered but unpopulated submodule (expected: no G2 pass); `merge side` with `DRV`,`IC` (one
  `git_merge_config` pass, so `race`).

## Design — Half B

### B1. Effective rename mode for `status`

`readStatusRenameConfig(ctx): { mode: RenameDetection; limit: number | undefined }` follows G4
over `findEntries`. `status.*` values parse every entry, and the last one wins. `diff.*` values
are used only when no `status.*` entry exists, and then the **first** `diff.*` entry wins. That is
the value G4 keeps, since later `diff.*` entries are never parsed. The gate (A1 `status`) has
already refused any malformed entry that G4 would parse, so this reader cannot fail. It runs
only after the gate.

### B2. Staged pairing in `reportStatus`

```
staged = diffIndexAgainstTreeKeyed(index, headTree)
if mode === 'off' or not (hasDelete(staged) && hasAdd(staged)) → today's path, untouched
   (copies: the gate is "has an add, and has a delete or modify")
else staged' = await detectSimilarityRenames(ctx, staged, { copies: mode === 'copies' ? 'on' : 'off', limit })
collectStagedKinds(staged') → Map<FilePath, StagedChange>   // keyed by the destination path
```

The pre-check is one pass over `staged.changes`, already in memory. Without a delete+add pair,
the detector is never entered, so the cost is zero (R8, perf). Conflicted paths are still
dropped before pairing: git's index diff reports them as unmerged, never as pair candidates.
A renamed source's `deleted` record disappears. A copy source keeps its own record (S6, S8).

`detectSimilarityRenames` receives no `preimage`, because copies are not searched harder. Its
gitlink rule (exact pass only) is pinned by S21/S22 in the interop test. Exact pairs are never
limited (S19), and no warning is emitted (S18).

### B3. Worktree pairing for intent-to-add (only if DC-4 folds it)

git's worktree diff sees an intent-to-add entry as an add (`ita_invisible_in_index`). It pairs
it with a worktree deletion (`absent`) of a tracked path whose index blob matches. The
`.A`/`.R` reporting needs the staged pass to skip intent-to-add entries (G-f) first. The pairing
then runs over the synthetic worktree diff (deleted entries vs intent-to-add entries, the worktree
blob hashed only for intent-to-add candidates). It runs only when both sets are non-empty. The
record's `index` side is the source's index blob (S14).

### B4. Record shape (DC-2 option A)

```ts
export type ChangeKind = 'modified' | 'added' | 'deleted' | 'type-changed' | 'mode-changed' | 'renamed' | 'copied';
export interface ChangedPath {
  // …existing members…
  /** The source of a rename or copy on either column: git's `<origPath>` and `<X|Y><score>`. */
  readonly origin?: { readonly path: FilePath; readonly score: number };
}
```

`staged: 'renamed'` maps to X = `R`, and `unstaged: 'renamed'` to Y = `R` (S14). `score` is git's
integer percentage. For S11 (`RM`) the record holds `staged: 'renamed'`, `unstaged: 'modified'`,
`head` = the source's HEAD blob, `index` = the destination's, and `worktree.mode`. `toStagedKind`
gains the `rename`/`copy` arms (the "never emits renames" comment goes).

### B5. Performance

- The hit path for the gate is one cached-token scan per command, as for checkout.
- Pairing runs only on a staged delete+add (or add plus a copy source). Dirty checks pass `pairRenames: false` through `DirtyCheckStatusOptions`, which is not public.
- Bench plan: add a `status.bench.ts` row "medium tier + 1 staged exact rename", plus a twin with no rename, through `npm run bench:ab` against main. The clean-tree rows must not move beyond noise. `status-dirty.bench.ts` must not move (pairing off). This is a D-7 gate only if `bench:ab` shows a delta on the clean rows (DC-6).

## Parts outline

Half A comes first. Each part is TDD and gets atomic commits.

| Part | Scope | Files / symbols | Tests |
|---|---|---|---|
| PA1 | G5 parser in the domain | new `src/domain/config/rename-detection.ts` (`parseRenameDetection`, `RenameDetection`); `merge-rename-config.ts` `parseRenames` delegates | `test/unit/domain/config/rename-detection.test.ts` + `.properties.test.ts`; `merge-rename-config` suite stays green |
| PA2 | Class finders | `config-read.ts`: `findFirstInvalidRenames`, `findFirstInvalidRenameLimit`, `findFirstStatusRenameRefusal` (on `findFirstRejectedBoolean`/a new `findFirstRejectedInt` walk); `repo-state.ts`: move `diffDriverCandidates` out of `selectEagerCandidate`, add `'algorithm'` to `DIFF_STRING_KEYS` | unit rows K1–K5, O19–O33 (one test per row, per guard) |
| PA3 | Gate variant | new `internal/diff-config-gate.ts` (`DiffConfigClass`, `assertOperationalRepositoryWithDiffConfig`, `assertDiffConfigValid`); `repo-state.ts` shares the skeleton with `assertOperationalRepositoryWithCommandKeys` | O1–O18 line race, W1–W3 order, hit path leaves the memo untouched |
| PA4 | Wire every command (§A4) | the command files in the code map; conditional classes in `stash.ts` (`stashList`), `submodule.ts` (`submoduleList`), `rebase.ts` (`rebaseRun`); `describe.ts` `computeDirty` moves from `status(ctx)` to `statusForDirtyCheck(ctx, { diffConfigGate: false, pairRenames: false })` (no diff pass in its own repository; V-none) | per-command red test: `DRV` refuses or passes per §A4, `REN` likewise; O37–O39 per command |
| PA5 | Interop | new `test/integration/diff-config-lazy-read-interop.test.ts`: matrix V (one row per tsgit command, `DRV` and `REN`, exit-0 vs refusal and key), O1–O36, W1–W3 | cross-tool, scrubbed env |
| PB1 | Status rename config | `status.ts`: `readStatusRenameConfig` (or `internal/status-rename-config.ts`) | O19–O33 value side, S2–S4, S7, S18 |
| PB2 | Staged pairing + record | `status.ts`: `ChangeKind`, `ChangedPath.origin`, `collectStagedKinds`, `buildChangedPath`, `toStagedKind`, `DirtyCheckStatusOptions.pairRenames` and `.diffConfigGate` (both internal, default on for `status`, `pairRenames` off for every dirty check); `describe.ts`, `rm.ts`, `submodule.ts`, `worktree.ts` callers | unit S1, S5–S13, S19–S22; dirty-check results unchanged |
| PB3 | Intent-to-add column (DC-4) | `status.ts` staged pass skips intent-to-add; worktree pairing | S14–S17 |
| PB4 | Interop + bench | `test/integration/status-renames-interop.test.ts`: `reconstruct`/`reconstructV2` extended with `2` lines, compared against **default** `git status --porcelain[=v2]` (existing suites keep `--no-renames`); `test/bench/status.bench.ts` rename row | S1–S22 v1+v2; `bench:ab` |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | How much of G2/G3 to validate | A: driver keys (with `algorithm`), `diff.renames`, `diff.renamelimit`, `status.renames`, `status.renamelimit` (the keys tsgit reads or that Half B needs); a ledger row for K6–K9 · B: the whole G2/G3 key set (about 25 keys: colors, `wserrorhighlight`, `dirstat`, `context`, prefixes, …) · C: driver keys + `diff.renames` only (the brief's minimum) | A | Lesson 065 asks for the whole parse sequence. A folds every step whose value tsgit consumes and G4's ordering whole. The K6–K9 keys steer rendered text that ADR-249 keeps out of the library, so tsgit has no reader for them, and B adds about 25 grammars (color parsing, ws-highlight, dirstat) that nothing uses. C leaves O19–O33 red even though Half B reads those keys. Cost of A: K6–K9 stay a recorded divergence (accept where git refuses) |
| DC-2 | Rename shape on `ChangedPath` | A: `ChangeKind` gains `'renamed' \| 'copied'` + optional `origin: { path, score }` · B: kinds unchanged (`added` at the destination) + `origin` · C: a separate `renames: ReadonlyArray<{ from, to, score, kind }>` beside `changes`, with `changes` keeping D+A | A | A is git's XY model 1:1, with one record per path (ADR-269). B lies in the kind. C keeps two records for one git line and breaks the ADR-269 correlation. Cost: widening an exported union breaks exhaustive switches, so A is `feat!` (DC-7) |
| DC-3 | G-g (work tree before config) for G8 verbs | A: fold for every G8 verb through the new variant (status, commit, stash, merge, cherry-pick, revert, rebase) · B: keep today's order (eager first) and refuse the diff class after `requireWorkTree` · C: fold only status/commit | A | W1–W3 are pinned, and every G8 verb's gate call is rewritten by A4 anyway (D-5). B splits one git pass into two positions, which is wrong when both classes are bad in a bare repo. C leaves five rewritten gates wrong |
| DC-4 | Intent-to-add column (G-f) and worktree pairing (S14) | A: fold both (§B3, part PB3) · B: fold `.A` visibility only, ledger the ` R` pairing · C: ledger both and ship staged pairing only | A | S14 cannot be faithful without G-f, and both live in the records this change rewrites (D-5). Cost: a second pairing site and the staged-pass change; B3 is its own part, so it can be dropped without touching B1/B2 |
| DC-5 | Class of `readFileAt` (no git builtin) | A: none (`cat-file`-free object read) · B: userdiff (as `cat-file blob`) · C: ui (as `show rev:path`) | A | It is a library read with no textconv and no git counterpart; giving it a diff class invents a refusal git has no builtin for |
| DC-6 | Perf gate | A: `bench:ab` on `status.bench.ts` + the new rename row, D-7 gate only on a measured delta · B: a D-7 bench pair (rename vs no-rename twin, gated) | A | The zero-cost claim is structural (a pre-check over an in-memory list), and the gate scan follows the checkout precedent |
| DC-7 | Commit classification | A: Half A `fix(config):` (verdict-only, D-6); Half B `feat(status)!:` (the union widens) · B: Half B `feat(status):` per ADR-1287 · C: everything in `fix` | A | ADR-1287 covers additive *optional members*. A widened `ChangeKind` is an output union, and a consumer's exhaustive `switch` stops compiling. If DC-2 picks B, Half B becomes plain `feat` |

### Settled by doctrine, not candidates

| Point | Settled by |
|---|---|
| Fold G-c (status/renamelimit keys and G4's first-value rule) and G-d (`algorithm`) | Lesson 065, D-5 (same pass, same gate) |
| Fold G-h (`merge` on `REN,T`) | ADR-226; `merge` joins G3 by A4 |
| Reuse `configBadBooleanValue`/`configMissingValue`/`configBadNumericValue` | the brief; git's shapes match the existing codes |
| Children's status keeps its diff gate (V17, V18); describe's own does not | V-none/V18 pins |
| No warning on the rename-limit skip in status | S18 |
| `diff`'s rename default (G-j) | Out of scope (ADR-242 territory) |

## Test strategy

- **Unit (red first)**: one test per finder guard (each grammar arm of G5, valueless vs malformed, `requireSubsection`), one per O-row in `repo-state`/`diff-config-gate` suites, and one per §A4 class per command (a `DRV` and a `REN` row each). Error assertions check `code`, `key`, `source`, `value`/`line` (try/catch, CLAUDE.md mutation patterns).
- **Property**: `rename-detection.properties.test.ts` (A1). The status-rename config walk is a fold over entries, so example rows pin it. The generator lens fails there: the input space is ordered key multisets, and O19–O33 enumerate the distinct shapes.
- **Interop**: PA5 and PB4 suites as named in the parts. v1 and v2 are rebuilt from the structured fields; the existing `status-interop.test.ts` keeps `--no-renames`.
- **Mutation**: scoped narrowed Stryker buckets per `.claude/workflow/mutation.md` for `diff-config-gate.ts`, `rename-detection.ts`, the `config-read.ts` finders and `status.ts`.
- **Perf**: §B5.

## Out of scope

K6–K9 validation (DC-1 A → ledger row); K10 (`color.ui`, not a diff callback); `diff`'s rename
default (G-j); `add -p`/`-e`, `format-patch`, `apply` (no tsgit command); `switch`/`restore`
(no tsgit command).
