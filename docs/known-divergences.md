# Known divergences

Behaviour where tsgit differs from canonical git, has been proven, and sits **below the
filing bar** of [R-1170](RULINGS.md).
Each row keeps the proof it was filed with. A row is a fact, not a promise: nothing here is
scheduled.

A row goes back to [the backlog](BACKLOG.md) only when:

- a user reports it, or
- a change already touches its code; it is then folded into that change, not filed.

Ids are the backlog ids the rows carried when they were moved (2026-11-10), so references in
rulings, design docs and PRs still resolve.

## Corrupt, forged or unreadable input

A damaged object, ref, index or state file, or a file the process cannot read.

- **32.3** Triage Tier 5 — edge (corrupt or forged objects, rare config): stale `SQUASH_MSG` on continue (A3) · rebase `--quit` (A4) · `info/grafts` in rebase linearity (A10) · blame with a missing parent via graph (A25, **verify on main**) · backfill second fetch (B3) · forged unsafe tag name (B9) · v2 option without `ok` (B15) · push/bundle sparse (B20) · forged tag type (C11) · `type bogus` tag (C17) · unparsable header in ambiguity (C18) · malformed commit behind a tag (C20) · malformed commit collision (C21) · huge `^-N` (C-S1) · malformed `core.bigFileThreshold` in archive (C-S2, **verify on main**) · `log ^<blob>` (C-S3) · session graph cache, acceleration only (D1) · ragged OIDL/CDAT (D4) · git `BUG` abort, needs an ADR rather than a copy (D13). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.14** Reftable footer magic is never checked — `readFooter` accepts a footer whose magic git rejects, so a corrupt table is read where git refuses it. Pre-existing; pin by planting a footer with a bad magic and comparing `git for-each-ref` with `refList`.

- **32.34** `revList` refuses a ref that names a size-lying loose blob where git lists it — git 2.55 `rev-list --objects --all` (walk and `--use-bitmap-index`) exits 0 with a ref pointing at a past-window overrun blob; tsgit `revList({ all, objects })` refuses `LOOSE_OBJECT_CORRUPT` on both tiers: `requireReference` → `parseTypedObject` reads the blob body, and `bitmap-binding.ts`'s fill re-reads every peeled want with `readObject`. git's `get_reference` → `parse_object` types a blob header-only (R-1032 did this for the closure's wants and `peel`'s hops). Pin both tiers against git, then type the blob from its header. Not folded: out of scope (the brief was gc; pre-existing, the code refused `INVALID_OBJECT_HEADER` before). Refusal-mismatch.

- **32.37** `fsck` labels a loose body that overruns its size claim past the header window `unterminatedHeader` — git reports `error: corrupt loose object '<oid>'` / `unable to unpack contents` / `object corrupt or missing`; tsgit's `looseHeaderFailure` maps the `LOOSE_OBJECT_CORRUPT` read fault to the `unterminatedHeader` msgId, naming a header that is in fact terminated. Exit codes already match (1 unreferenced, 3 referenced). Not folded: out of scope (message-only, listed in the design's out-of-scope). Message-only.

- **32.45** An unreadable submodule or worktree `commondir` gets an error code from which git's `failed to read` line cannot be rebuilt — with an absorbed module whose `.git/modules/sub/commondir` is zero bytes, a directory, or mode 000, git 2.56 `add -- .` exits 128 with `fatal: failed to read sub/../.git/modules/sub/commondir: <No such file or directory | Is a directory | Permission denied>`. tsgit `add` throws `GITFILE_NOT_A_REPOSITORY { path: 'sub/.git' }`, which rebuilds as `gitfile does not point to a valid repository: sub/.git` — git's line for a commondir naming a missing target, a different fault. `openRepository` on a zero-byte commondir throws a third code, `GITFILE_INVALID_FORMAT` (bare-repo-custom-gitdir-interop asserts only `toContain('failed to read')`). The refusal itself agrees (exit 128, index and objects untouched). Fix: one structured code (shape `{ code, path: <gitdir>/commondir, reason }`) raised by both the `add` gitlink probe and discovery; pin both rows to git's literal line rebuilt from the data; the `No such file or directory` git prints for an empty file is a stale errno — decide in the ADR whether `reason` models it. Message-only; needs an ADR (new public error code). _(found during the git 2.56 follow-up review; add-gitlink-interop.test.ts L1170)_
  Not folded: needs its own decision.
  ```
  # git 2.56.0, scrubbed env; module absorbed into .git/modules/sub, then:
  : > .git/modules/sub/commondir; touch untracked; git add -- .
  fatal: failed to read sub/../.git/modules/sub/commondir: No such file or directory   (exit 128)
  mkdir .git/modules/sub/commondir            -> fatal: failed to read sub/../.git/modules/sub/commondir: Is a directory (exit 128)
  printf '.\n' > …/commondir; chmod 000 …     -> fatal: failed to read sub/../.git/modules/sub/commondir: Permission denied (exit 128)
  printf 'nowhere\n' > …/commondir            -> fatal: gitfile does not point to a valid repository: sub/.git (exit 128)
  # tsgit at 64c0bcd6: the "commondir file of zero bytes" row of add-gitlink-interop passes with
  #   git 128 + the literal line above and tsgit { code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' }
  ```

- **32.47** Spike — `fsck` returns exit 3 (midx-unusable) for a Tier-A midx fault it reaches lazily, where git 2.56 dies 128 depending on which entry is poisoned — R-593 (ratified) says a Tier-A midx fault throws as git dies; two cases are instead recorded only as "contained by the child" in docs/design/midx-read-support.md (O12 numPacks understated, O28 LOFF out of range), with no ADR. midx-fsck-interop pins git 128 against tsgit 3 + one `midx-unusable` on HEAD's tree. Moving the LOFF fault to another entry gives: commit (HEAD) git 128, tree git 128, blob git **1** (verify child 128, parent survives); tsgit returns 3 on all three, so even the blob case differs in bit 2. Neither "always throw" nor "always contain" matches git. Question: which midx entries does git 2.56 fsck's parent walk re-read through the midx, by object kind, by reachability (HEAD, reflog-only, unreachable, tag) and by fault (per-entry LOFF vs midx-wide O12 numPacks)? Is that answer deterministic enough to replicate as "throw iff the walk re-reads the poisoned entry", or should an ADR amend R-593 to record the containment as a divergence? Refusal-surface (exit code). _(found during the git 2.56 follow-up review; src/application/commands/internal/fsck/pack-health.ts)_
  Not folded: needs its own decision.
  ```
  npx vitest run --project integration test/integration/midx-fsck-interop.test.ts -t "understated|out of range"
  Tests  2 passed | 58 skipped   (git fsck 128, verify 128; tsgit exit 3, one midx-unusable)
  # throwaway variant: craftLoffMidx({ entry: <midx position of id>, row: 5, count: 1 }) on a fresh BASE fixture, 3 runs identical
  HEAD        commit git=128 verify=128 tsgit=3  git stderr: fatal: multi-pack-index large offset out of bounds
  HEAD:<blob> blob   git=1   verify=128 tsgit=3  findings=bad-object,midx-unusable,missing,unreachable,dangling,root
  HEAD^{tree} tree   git=128 verify=128 tsgit=3
  ```

- **32.51** Spike — `readObject` of a loose object under an unreadable fanout directory refuses on the directory, where git names the object — pre-existing, pinned against git 2.56.0: with `.git/objects/96` at mode 000 and HEAD `962da735…`, git `cat-file -t <oid>` exits 128 with `error: unable to open loose object 962da735…: Permission denied` / `fatal: git cat-file: could not get object info`, and `log -1`, `show -s` and `rev-parse --verify HEAD^{commit}` log that error 2–3 times then die `fatal: loose object 962da735… (stored in .git/objects/96/2da735…) is corrupt`; tsgit `readObject(head)` and `revParse('HEAD^{commit}')` throw `PERMISSION_DENIED { path: .git/objects/96 }` with nothing logged (the listing in `listSuffixes`, `loose-oid-cache.ts:72`); `rev-parse HEAD` matches (exit 0). Not folded: out of scope. Question: does git still answer the read when the object also sits in a pack while its fanout dir is unreadable, and which fault (`LOOSE_OBJECT_CORRUPT { id }` plus a logged `unable to open loose object`, or a new code) should the per-prefix listing failure map to at the per-oid read?

- **32.52** `log` and `revList` of a bare tag name whose target id is malformed throw the raw object fault, where git dies `bad object <name>` — pre-existing, pinned against git 2.56.0: tag ref `x` (plus branch `x`) pointing at a tag object naming `zzzz…zzzz`: git `log -1 --format=%H x` and `rev-list x` print the ambiguity warning then `fatal: bad object x` (exit 128; also for a truncated `abc` target); tsgit `log(ctx, { rev: 'x', limit: 1 })` throws `OBJECT_NOT_FOUND { id: <the tag object's own oid> }` and `revList(ctx, { wants: ['x'] })` throws `INVALID_OBJECT_ID { value: 'zzzz…' }`; an absent `aaaa…` target already matches (`OBJECT_NOT_FOUND { id: aaaa… }` vs `bad object aaaa…`). Fix: route the bare-name resolution in `resolve-rev.ts` to `badObject(revision)` as the commit-ish ladder does. Not folded: out of scope.

- **32.1 row D9** — linked-worktree garbage HEAD in fsck/gc (D9). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row D22** — `walkTree` non-strict subtree skip (D22). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row D10 (mistyped-tag half)** — `grep` of a tag whose declared type lies about its target: git dies (`is a commit, not a tree` / `invalid object … given`), tsgit greps the peeled object anyway. Split from row D10 on 2026-11-11; the blob-target half stays in the backlog. Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.57** `grep` of a commit whose `tree` header names a header-only tag refuses `INVALID_TAG` where git greps — pre-existing, pinned against git 2.56.0. A tag object holding only `object <tree>\n` and a commit whose `tree` line names that tag, both forged with `hash-object --literally`: git `grep NEEDLE <commit>` prints `<commit>:f:NEEDLE` (exit 0); tsgit `grep(ctx, { patterns: [/NEEDLE/], target: { treeish: <commit> } })` throws `INVALID_TAG { reason: 'second line must be type' }`: the peel hop in `peel.ts` parses the whole tag, where git reads only the `object` line. Not folded: out of scope.
  ```
  $ git grep NEEDLE 92928f44e81c11aaa932f64a453a429754e639f5
  92928f44e81c11aaa932f64a453a429754e639f5:f:NEEDLE
  exit=0
  tsgit THROW {"code":"INVALID_TAG","reason":"second line must be type"}
  ```

- **32.58** `grep` of a tag whose target object is missing names the missing id where git names the rev — pre-existing, pinned against git 2.56.0. Tag ref `mt` points at a tag forged with `hash-object --literally` whose `object` line is `2222222222222222222222222222222222222222` (absent): git `grep -F NEEDLE mt` dies `fatal: invalid object 'mt' given.` (exit 128); tsgit `grep(ctx, { patterns: [{ fixed: 'NEEDLE' }], target: { treeish: 'mt' } })` throws `OBJECT_NOT_FOUND { id: '2222…2222' }`. Both refuse; git's line cannot be rebuilt from tsgit's data. Not folded: out of scope.
  ```
  $ git grep -F NEEDLE mt
  fatal: invalid object 'mt' given.
  exit=128
  tsgit THROW {"code":"OBJECT_NOT_FOUND","id":"2222222222222222222222222222222222222222"}
  ```

- **32.66** `openRepository` names `config.worktree`'s parse error before a bad local `core.bare` — pre-existing, pinned against git 2.56.0. `extensions.worktreeConfig = true`, `git config core.bare bogus`, `.git/config.worktree` = `[core`: git dies `fatal: bad boolean config value 'bogus' for 'core.bare'`; tsgit throws `CONFIG_PARSE_ERROR { line: 1, source: …/config.worktree }` because `readRepositoryFormat` scans the scoped file before `resolveBare` (`src/repository/read-repository-format.ts`). Both refuse. Second fault: an unterminated `[core` alone — git names `bad config line 2`, tsgit `line: 1`. Not folded: out of scope (layout-read order).
  ```
  fatal: bad boolean config value 'bogus' for 'core.bare'      git exit=128
  tsgit THROW {"code":"CONFIG_PARSE_ERROR","line":1,"source":"<tmp>/.git/config.worktree"}
  ```

- **32.81** `branch.create` writes a ref over a symlink to an empty directory where git refuses — pre-existing, pinned against git 2.56.0. With `.git/refs/heads/x` a symlink to an empty directory under `.git`, git `branch x` exits 128 (`cannot lock ref 'refs/heads/x': there is a non-empty directory '.git/refs/heads/x' blocking reference 'refs/heads/x'`) and leaves the symlink, with no ref and no reflog. tsgit `branch.create({ name: 'x' })` returns, replaces the symlink with a loose ref file and writes the reflog, with and without `unsafeRawAdapters` (`src/application/primitives/ref-store.ts`). The `.git/logs/refs/heads/x` twin already refuses as git does once the repository wrapper forwards `rmdir`. Not folded: out of scope.
  ```
  # mkdir .git/empty-target; ln -s "$PWD/.git/empty-target" .git/refs/heads/x; core.logAllRefUpdates=true
  git    exit=128  at=symlink  rev-parse refs/heads/x: none
  tsgit  exit=0    at=file     rev-parse refs/heads/x: ok   reflog: branch: Created from main
  ```

- **(status)** `status` throws `PERMISSION_DENIED` on a directory the process cannot read, where git warns and exits 0 — pre-existing, pinned against git 2.56.0 (POSIX, not root). Tracked skip-worktree `a/f` under `a` at mode 000: git `status --porcelain -uall` exits 0 with `warning: could not open directory 'a/': Permission denied`; tsgit's working-tree walk throws `{"code":"PERMISSION_DENIED","path":"<repo>/a"}`. Reproduces without sparse checkout; independent of the skip-worktree clear. Pinned in `test/integration/posix-only/skip-worktree-present-files-interop.test.ts`. Not folded: out of scope (the walk's refusal on an unreadable directory, shared with `add`; see 32.68 for the same warn-and-walk-on shape).
  ```
  chmod 000 a
  git status --porcelain -uall -> exit 0, warning: could not open directory 'a/': Permission denied
  tsgit status()               -> threw {"code":"PERMISSION_DENIED","path":"<repo>/a"}
  ```

- **(isIgnored)** An unreadable `.gitignore` in a directory no rule excludes makes every ignore consumer throw where git warns and carries on — pre-existing, pinned against git 2.56.1, both `core.ignorecase` values (POSIX, not root). `ab/.gitignore` is at mode 000 and no rule excludes `ab`. git prints `warning: unable to access 'ab/.gitignore': Permission denied`, reads no rule from the file and exits 1 (not ignored). tsgit `isIgnored(ctx, [{ path: 'ab/c' }])` throws `PERMISSION_DENIED` from the bounded reader (`src/application/primitives/internal/read-capped-file.ts`); `status`, `add` and the overwrite pre-flights read through the same loader. When a rule excludes the directory the file is never opened and nothing throws (R-1271). Not folded: out of scope (R-1277: reading no rule and reporting it needs a warning surface the ignore path does not have).
  ```
  mkdir ab; printf x >ab/c; printf '*.log\n' >ab/.gitignore; chmod 000 ab/.gitignore
  git check-ignore -v --no-index -- ab/c -> warning: unable to access 'ab/.gitignore': Permission denied; exit 1
  tsgit isIgnored(ab/c)                  -> threw {"code":"PERMISSION_DENIED","path":"<repo>/ab/.gitignore"}
  ```

- **32.97** `submodule.list({ recursive: true })` throws when a gitlink records a blob of the submodule's own store — git 2.56.1 `submodule status --recursive` exits 0 and prints the entry with `+`; tsgit's recursive walk reads the recorded oid as a tree and throws `UNEXPECTED_OBJECT_TYPE`. Pre-existing on main. Locus: `src/application/primitives/walk-submodules.ts`.
  Not folded: out of scope.
  ```
  blob=$(echo payload | git -C s2 hash-object -w --stdin); git update-index --cacheinfo 160000,$blob,s2; commit
  git:   +4c36602080782ca11d457829b3d17ab66ea0c626 s2 (heads/master)   exit 0
  tsgit: {"code":"UNEXPECTED_OBJECT_TYPE","expected":"tree","actual":"blob","id":"e18d4f97…"}   (main: same)
  ```

- **32.101** (rebase) An interactive rebase with an invalid `diff.algorithm` detaches HEAD and throws before it writes `rebase-merge/`, where git writes `rebase-merge/` and then dies at the first pick — pinned against git 2.56.1. git `rebase -i other` exits 128 (`fatal: unknown value for config 'diff.algorithm': bogus`), leaves HEAD detached at `other` and writes `rebase-merge/`; tsgit `rebase.run({ upstream: 'other', interactive: [...] })` throws `CONFIG_UNKNOWN_VALUE { key: 'diff.algorithm', value: 'bogus' }`, leaves HEAD detached at `other` and writes no `rebase-merge/` to abort. `rebaseRunInteractive` detaches before the first line reads the diff config. Pre-existing on main. Locus: `src/application/commands/rebase.ts`. A plain rebase differs too: git stops with the first pick recorded, tsgit with none. A malformed `core.bigFileThreshold` met mid-rebase, with every tracked file's stat data clean, leaves the same state gap: git has written `done`, `end`, `msgnum` and `author-script`, tsgit has not; index, HEAD and work tree match.
  ```
  diff.algorithm=bogus, rebase main, two commits to replay
  git    rc=128 "fatal: unknown value for config 'diff.algorithm': bogus"; rebase-merge/ holds done, msgnum, end and author-script
  tsgit  throws CONFIG_UNKNOWN_VALUE; rebase-merge/ holds none of the four, git-rebase-todo still lists both picks
  HEAD, the reflog and the work tree match
  ```
  Not folded: out of scope.
  ```
  git config diff.algorithm bogus
  git   rc=128  HEAD detached at other  rebase-merge: author-script done end git-rebase-todo … onto orig-head
  tsgit threw {"code":"CONFIG_UNKNOWN_VALUE","key":"diff.algorithm","value":"bogus"}  HEAD detached at other  rebase-merge absent
  ```

- **(rebase)** `rebase` throws on a missing blob while it computes patch ids, where git reaches the conflict and stops — pre-existing, pinned against git 2.56.1. The blob of upstream's `f` is deleted from the store. git exits 1 with `f` at stages 1–3; tsgit throws `OBJECT_NOT_FOUND` and leaves HEAD's index (`src/application/primitives/patch-id.ts`). Not folded: out of scope.
  ```
  git:   rc=1  f at stages 1 2 3, MERGE_MSG, AUTO_MERGE
  tsgit: OBJECT_NOT_FOUND a7bc997e…   f at stage 0, no AUTO_MERGE
  ```

- **(merge, cherry-pick)** A merge or pick commits a tree that names a missing blob neither side changed — pre-existing, pinned against git 2.56.1. The blob of `.gitattributes`, equal in base, ours and theirs, is deleted; theirs adds `n.txt`. git's `write-tree` refuses and leaves the result staged; tsgit commits (`src/application/commands/merge.ts`). Not folded: out of scope.
  ```
  git merge side:  rc=128  error: invalid object 100644 c61b241e… for '.gitattributes'   status: A  n.txt
  tsgit:           kind=merge (cherryPick: picked), clean status
  ```

- **(merge -s resolve)** A work-tree write that fails in a `resolve` conflict is not rewound — pre-existing, pinned against git 2.56.1 (POSIX, not root). `d` is at mode 555; theirs changes `a`, `c` (conflict) and `d/x`. Both stop on the write of `d/x`; git has put the clean file `a` back, tsgit leaves it deleted (main left it empty). Nothing is lost: `a` equals HEAD. The default strategy matches git (`src/application/commands/internal/octopus-worktree.ts`). Not folded: out of scope.
  ```
  git merge -s resolve side: rc=2  status: ?? n          a = HEAD's bytes
  tsgit:                     PERMISSION_DENIED d/x   status:  D a, ?? n
  ```

- **(merge --autostash)** A failure inside a merge run under autostash consumes `MERGE_AUTOSTASH`, which git keeps — pinned against git 2.56.1. `.git/MERGE_MSG` (or `MERGE_MODE`) is a directory, `k` has a local edit, the merge conflicts. Both die with the conflict stages in place. git keeps the edit in `MERGE_AUTOSTASH`; tsgit moves it to `stash@{0}`, so nothing is lost (`src/application/commands/merge.ts`). A merge that dies on a missing blob loses `MERGE_AUTOSTASH` too. Not folded: out of scope.
  ```
  git:   rc=128  k='k'  MERGE_AUTOSTASH present  stash list empty
  tsgit: PERMISSION_DENIED  k='k'  no MERGE_AUTOSTASH  stash@{0}: autostash (k='loc')
  ```

- **(stash push)** Beside a missing blob, `stash push` and autostash differ from git in two ways — pre-existing, pinned against git 2.56.1. (a) `d/s/h`'s blob is missing and `d` is deleted or replaced by a file: both tools fail, and git also leaves an empty `d/s/` (8 rows: `push`, `push --keep-index`, `merge --autostash`, `rebase --autostash`, each over both states). (b) `d/f` was staged and then staged back to HEAD's version, `q` is edited and the sibling `d/g`'s blob is missing: git's `write-tree` refuses, tsgit saves the stash (or merges). Mechanism not traced (`src/application/commands/stash.ts`). Not folded: out of scope.
  ```
  (a) git: rc=128, leaves d/s/        tsgit: OBJECT_NOT_FOUND, no d/s/
  (b) git stash push: rc=128, q='loc'  tsgit: saved, q='q'
  ```

- **(cherry-pick, revert)** When a blob is missing only at checkout, `--continue` keeps `sequencer/abort-safety`, so a later `abort` keeps the commit the user made since the stop; git moves the file, so its `--abort` discards that commit — pinned against git 2.56.1. A sequence stops on its first step, the user commits the resolution by hand, and a blob the second step writes out unmerged is deleted: git `--continue` exits 128, then `--abort` returns to the pre-sequence `HEAD`; tsgit `abort` returns `rewound: false`. Deliberate, on the safe side. Locus: `src/application/commands/internal/replay-sequence.ts` (`movesAbortSafety`).

- **(cherry-pick, revert)** A `sequencer/todo` or `sequencer/opts` edited by hand is read differently from git — pinned against git 2.56.1 with cherry-pick; revert shares the reader. tsgit refuses three forms git accepts, and goes on with three git refuses. Locus: `parseTodo` in `src/domain/sequencer/todo.ts`, `readSequencerOpts` in `src/application/commands/internal/sequencer-state.ts`. Not folded: out of scope.
  ```
  cherry-pick of three commits, stopped on the first; edit; --skip
                                     git      tsgit
  p <id> two                         rc=0     INVALID_SEQUENCER_TODO
  pick <id>  (no subject)            rc=0     INVALID_SEQUENCER_TODO
  pick <ID>  (upper case)            rc=0     INVALID_SEQUENCER_TODO
  comment or blank line inside       rc=128   picks two and three
  opts holds an unknown key          rc=128   picks two and three
  todo deleted                       rc=128   kind=picked, no commit
  ```

- **(cherry-pick, revert)** A `sequencer/opts` planted by hand at the stop of a single commit, with no `sequencer/todo`, does not stop `skip` — pinned against git 2.56.1. git's `--skip` refuses; tsgit skips and removes `sequencer/`. `--continue` commits the same thing in both, but git keeps the directory and tsgit removes it. Locus: `src/application/commands/internal/replay-sequence.ts`. Not folded: out of scope.
  ```
  git init -q -b main; echo base >f; git add f; git commit -qm base
  git checkout -qb side; echo side >f; git commit -qam side
  git checkout -q main; echo ours >f; git commit -qam ours
  git cherry-pick side; mkdir .git/sequencer
  printf '[options]\n\tallow-empty = true\n' >.git/sequencer/opts
                             git                                             tsgit
  --skip                     rc=128 "no cherry-pick or revert in progress"   kind=picked, sequencer/ gone
  resolve, add, --continue   rc=0, sequencer/ kept                           kind=picked, sequencer/ gone
  ```

- **(cherry-pick, revert)** A replay finishes without a blob it does not need, where git dies — pinned against git 2.56.1. (a) `cherry-pick -n` with a staged file whose blob is missing. (b) A revert that only deletes the file whose blob is missing. Locus: `replayOntoIndex` in `src/application/commands/internal/replay-sequence.ts` for (a), `src/application/primitives/apply-merge-to-worktree.ts` for (b). Not folded: out of scope.
  ```
  (a) git:   rc=128 "invalid object 100644 <oid> for 'staged'"; the pick is not applied
      tsgit: kind=no-commit; "A  staged", "A  z"
  (b) git:   rc=128 "fatal: unable to read <oid>"
      tsgit: kind=reverted
  ```

- **(signed tag, millions of empty lines)** Merging a forged signed tag whose signature marker is followed by 100 MiB of line feeds ends the process out of memory — pre-existing. The tag takes 458 KB on disk. `commentLines` (`src/domain/merge/merge-signatures.ts`) cuts the whole signature into an array of lines to comment each one. The abort cannot be caught. git 2.56.1 merges a tag of that size in under 6 s when the lines sit before the marker. Re-run smaller, with the heap capped:
  ```
  formatTagMessages([{ origin: 'v', body: 'b\n', signature: '\n'.repeat(n * 1048576) }])
  node --max-old-space-size=128
    n=1, n=2: ok, 2 and 4 MiB of output
    n=4, n=8: FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory (exit 134)
  ```
  Commenting the text without the array would close it. Not folded: out of scope.

- **(gc, a target the permissions hide)** `gc` refuses with `PERMISSION_DENIED` and keeps the commit when a symbolic ref names a target the process may not read — pinned against git 2.56.1. git reads that target as absent, exits 0 and deletes the commit. The refusal is deliberate: the commit is still named. Locus: `resolveListedRefForRetention` in `src/application/primitives/resolve-ref.ts`.
  ```
  refs/heads/s = "ref: refs/heads/locked/x"; chmod 000 .git/refs/heads/locked
  git gc --prune=now       -> exit 0, the commit of refs/heads/locked/x is gone
  tsgit maintenance gc     -> PERMISSION_DENIED, the commit is kept
  ```

- **(describe, name-rev)** One loose ref file with garbage in it stops `describe({ all: true })` and `nameRev`, where git passes over it and names the commit — pre-existing, pinned against git 2.56.1. Locus: `unparseableLooseContent` in `src/application/primitives/ref-store.ts`, thrown through `resolveListed` in `src/application/commands/describe.ts` and `src/application/commands/name-rev.ts`. Not folded: out of scope.
  ```
  echo garbage > .git/refs/heads/bad; HEAD is tagged v1
  git describe --all HEAD    -> tags/v1         tsgit describe -> INVALID_REF "refs/heads/bad is broken"
  git name-rev HEAD          -> HEAD tags/v1    tsgit nameRev  -> INVALID_REF "refs/heads/bad is broken"
  ```

- **(submodule contexts, object cache)** A submodule's context shares the object cache of its superproject, so an object missing from the submodule can be answered from memory — git refusals pinned against git 2.56.1. `submodule.update` refuses in every case run, as git does; only the object or ref it names depends on what the context read before. Locus: `deriveGitlinkContext` in `src/application/primitives/internal/submodule-context.ts`, which copies `deltaCache`; `deriveContext` renews the session only. Not folded: needs its own decision, as the cache holds the memory bound of the whole context.
  ```
  submodule.update, then the repository of p replaced by an empty one, then submodule.update again
                                   git         same context                           new context
  p/.git an empty repository       exit 128    REF_NOT_FOUND refs/heads/main          OBJECT_NOT_FOUND <pinned commit>
  .git/modules/m emptied, p empty  exit 128    OBJECT_NOT_FOUND <a blob of the pin>   OBJECT_NOT_FOUND <pinned commit>
  ```

- **(diff, bare `.gitmodules` key)** `diff` between two commits answers over a working `.gitmodules` with a key without a value, where git exits 128 — pre-existing, pinned against git 2.56.1. The changes it returns are right. Locus: `src/application/commands/diff.ts`, which does not read the file. Not folded: out of scope.
  ```
  [submodule "m"] with a bare "url"; p, a gitlink, added between the two commits
  git diff --raw HEAD~2 HEAD                    exit 128 "missing value for 'submodule.m.url'"
  tsgit diff({ from: 'HEAD~2', to: 'HEAD' })    adds .gitmodules and p
  ```

## Message only

Exit codes and data match git; only the wording or the named path differs.

- **32.2** Triage Tier 4 — message only: octopus info lines (A14) · blame warns once (A26) · `src refspec X does not match any` (B11) · `:path` diagnostics (C3) · stdin ambiguity warning (C9, **verify on main**) · `Promise.all` warnings past the first bad arg (C10) · ambiguity line before invalid type (C19, **verify on main**) · GDA2 misfit at parse (D3, **verify on main**) · `mark_tagged` logs (D7) · Bloom chunk warnings on read (D12) · midx error shape (D6). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **COMMIT_EDITMSG editor template** (rebase) On the sequencer's editor paths (the group re-commit with a `squash` left in the chain, the last `squash` meld, and a `reword` amend) `prepare-commit-msg` receives a `COMMIT_EDITMSG` holding the message only; git writes the message, a line feed, then its editor template (help comment block, author, date, rebase progress, staged-change list). `rebase --continue` after a conflict shows the same gap (git 2.56.1 hands the hook 414 bytes, tsgit the 30 of the message and `# Conflicts:` block). Commits, reflogs and hook arguments are byte-equal; only a hook that parses the comment block differs. Under `commit.cleanup` = `verbatim` or `whitespace` git's last-`squash` commit itself keeps that editor block, which tsgit does not write; under `scissors` git's commit holds none of it. Data-only. See [R-1322](RULINGS.md). Locus: `src/application/commands/rebase.ts`.
  Not folded: the template is status display text.
  ```
  # pick t1, reword t2 with a squash left in the chain; GIT_EDITOR=true; prepare-commit-msg copies $1
  git 2.56.1  squash-chain re-commit: copy of COMMIT_EDITMSG is 621 bytes (message + "# Please enter the commit message …" template)
  tsgit       the same copy holds the message bytes only
  ```

- **32.46** `branch -d/-D` names a different worktree than git when two worktrees hold the branch — `worktreeBisecting` and `heldBranches` (src/application/commands/internal/checked-out-branches.ts L80–L125) walk `listWorktrees`, which sorts linked worktrees by path on purpose (list-worktrees.ts L205, for a stable `worktree.list`); git's `get_worktrees` walks `.git/worktrees` in readdir order, the bisect check returns the first match and the checkout map keeps the last registration. Two worktrees forced onto `sidecar` (`worktree add --force`), registered `zz` then `aa` (readdir: zz, aa): bisecting in both, git 2.56 `branch -D sidecar` names `…/zz … for bisect` and tsgit names `…/aa` (hold: bisect); with no bisect, git names `…/aa` and tsgit names `…/zz` (hold: checkout). Both tools refuse in every case with the same code and exit; only the `path` field differs, and reaching the state needs `--force`. Fix: give the hold checks an unsorted walk in the adapter's readdir order; `worktree.list` keeps its sort; pin both holds in branch-delete-worktree-interop with the names registered in the reverse of byte order. Data-only (the refusal's `path`). _(found during the git 2.56 follow-up review; checked-out-branches.ts L80)_
  Not folded: needs its own decision.
  ```
  # git 2.56.0, scrubbed env
  git init -q -b main r && cd r && for m in a b c; do git commit -q --allow-empty -m $m; done
  git branch sidecar && git worktree add -q --force ../zz sidecar && git worktree add -q --force ../aa sidecar
  # bisect variant: in ../zz then ../aa: git bisect start; git bisect bad HEAD; git bisect good HEAD~2
  ls -f .git/worktrees   ->  . .. zz aa
  git branch -D sidecar
  bisect: error: cannot delete branch 'sidecar' used by worktree at '<tmp>/i2-bisect/zz' for bisect   (exit 1)
  hold:   error: cannot delete branch 'sidecar' used by worktree at '<tmp>/i2-hold/aa'                (exit 1)
  # tsgit branchDelete({ name: 'sidecar', force: true }) on the same repos, 64c0bcd6
  bisect {"code":"BRANCH_CHECKED_OUT","branch":"refs/heads/sidecar","path":"<tmp>/i2-bisect/aa","hold":"bisect"}
  hold   {"code":"BRANCH_CHECKED_OUT","branch":"refs/heads/sidecar","path":"<tmp>/i2-hold/zz","hold":"checkout"}
  # with --detach worktrees git deletes the branch (exit 0), as tsgit does — no divergence there
  ```

- **32.53** `REF_NOT_FOUND` carries the caller's name raw into its message, where git prints `?` for each control byte — pre-existing, pinned against git 2.56.0: on the name `x<ESC>]0;pwned<BEL>`, git `cherry-pick` prints `fatal: bad revision 'x?]0;pwned?'` and `describe` prints `fatal: Not a valid object name x?]0;pwned?`; tsgit `describe` and `cherryPickRun` throw `REF_NOT_FOUND: ref not found: x\u001b]0;pwned\u0007` with the raw ESC/BEL in both `message` and `data.name`. Fix: `sanitizeForDisplay` in `refNotFound` (`src/domain/refs/error.ts:69`), as `checkoutNonCommit` already does. Not folded: out of scope.

- **32.73** `rm` of a tracked entry the host cannot stat refuses with a code that hides the name-too-long fault — pinned against git 2.56.0. `S = 's'×300` planted index-only. git `rm -q S` exits 128 (`fatal: git rm: 'S': File name too long`), index unchanged; tsgit `repo.rm([S])` refuses with `CHECKOUT_OVERWRITE_DIRTY` from `removeFile`'s catch-all (`src/application/commands/internal/working-tree.ts`), index unchanged.
  ```
  git rm -q <s300> -> exit 128; ls-files unchanged
  tsgit rm([S])    -> threw {"code":"CHECKOUT_OVERWRITE_DIRTY","localChanges":["<s300>"],"untracked":[]}; ls-files unchanged
  ```

- **32.88** `rm` of a tracked file path where a directory now stands refuses `CHECKOUT_OVERWRITE_DIRTY` where git dies with an I/O error — pinned against git 2.56.0. Both refuse and leave the index untouched; only the code and wording differ. Locus: `src/application/commands/internal/working-tree.ts` (`removeFile`). Not folded: out of scope.
  ```
  # seed: commit base + m; rm m; mkdir m; echo inner>m/inner
  git rm m        -> fatal: git rm: 'm': Operation not permitted ; exit=128 ; index unchanged
  tsgit rm(['m']) -> THROW {"code":"CHECKOUT_OVERWRITE_DIRTY","localChanges":["m"],"untracked":[]} ; index unchanged
  ```

- **(followRemoteHEAD warning)** git warns on an unrecognized `remote.<n>.followRemoteHEAD` value during `checkout <guess>`; tsgit says nothing — pinned against git 2.56.1. A clone of `up` (`master`, `feat`) with `git config remote.origin.followRemoteHEAD bogus`: git `checkout feat` prints `warning: unrecognized followRemoteHEAD value 'bogus' ignored`, creates `feat` tracking `origin/feat` and exits 0; tsgit `checkout({ rev: 'feat' })` writes the same branch and upstream and emits no warning (`src/application/commands/internal/remote-branch-guess.ts`). Data and exit code match. Not folded: out of scope.
  ```
  git checkout feat                 -> warning: unrecognized followRemoteHEAD value 'bogus' ignored; exit 0
  tsgit checkout({ rev: 'feat' })   -> ok, createdBranch feat upstream origin / refs/heads/feat; no warning
  ```

- **(write under a file parent)** `NodeFileSystem.write` (`openForWrite`) and `writeUtf8` refuse a write whose immediate parent is a regular file with `FILE_EXISTS`, because the parent `mkdir -p` meets `EEXIST`. `MemoryFileSystem` refuses the same call with `NOT_A_DIRECTORY`. Under a deeper ancestor both adapters say `NOT_A_DIRECTORY`. Both refuse under the same condition, and the port documents the immediate-parent code as adapter-dependent (`src/ports/file-system.ts`). Every application branch on `FILE_EXISTS` follows `writeExclusive`, never `write`/`writeUtf8`/`writeStream`/`append`. The work-tree D/F case matches git 2.56.1. Locus: `src/adapters/node/node-file-system.ts` (`openForWrite`, `writeUtf8`). If it is ever fixed, map the parent `mkdir`'s `EEXIST` to `NOT_A_DIRECTORY` as `writeExclusive` does. Not folded: below the filing bar, message only.
  ```
  # file p, then write / writeUtf8 on p/leaf and write on p/a/leaf
  node   write FILE_EXISTS · writeUtf8 FILE_EXISTS · write deep NOT_A_DIRECTORY
  memory write NOT_A_DIRECTORY · writeUtf8 NOT_A_DIRECTORY · write deep NOT_A_DIRECTORY
  # main: p (file), b: p/leaf
  git checkout b -- p/leaf                              -> exit 0; status D p / A p/leaf
  tsgit checkout({ source: 'b', paths: ['p/leaf'] })    -> ok, changedPaths 1; status D p / A p/leaf
  ```

- **(diff textconv)** When a textconv driver converts both sides of a modify to the same bytes, `renderPatch` still emits the file's `diff --git` / `index` / `---` / `+++` header with no hunk, where git prints nothing for that file — pinned against git 2.56.1, `*.txt diff=x`, `diff.x.textconv=': x'`. The structured diff matches git's raw diff. Locus: `src/domain/diff/patch-serializer.ts`. Not folded: out of scope.

- **(rebase --continue, hook message)** After a conflict stop, `prepare-commit-msg` reads the text of `rebase-merge/message` with its blank runs and trailing spaces, where git strips them before the hook runs — pre-existing, pinned against git 2.56.1. The commits are the same: tsgit strips after the hook. Only a hook that reads the raw text sees a difference, and only when the message file was edited by hand or holds blank runs. git also adds its editor template (see the COMMIT_EDITMSG row above). Locus: `commitStoppedResolution` in `src/application/commands/rebase.ts`.
  ```
  rebase stops on a conflict; printf '\n\nhand  \n\n\nbody\n\n' >.git/rebase-merge/message
  resolve, add, rebase --continue; prepare-commit-msg copies $1
    git hook reads:   "hand\n\nbody\n\n# Please enter the commit message for your chang…"
    tsgit hook reads: "\n\nhand  \n\n\nbody\n\n"
    both commit:      "hand\n\nbody\n"
  ```
  Not folded: out of scope.

- **(error messages, backslash)** On a POSIX host the message of an error shows only the part of a file name after its last backslash. The `path` field of the error holds the whole path. Messages show the last part of a path on purpose; the cut at `\` is right on Windows only. Locus: `basename` in `src/domain/error.ts`. Not folded: out of scope.
  ```
  path x/a\b
  FILE_NOT_FOUND          "file not found: b"                               expected: a\b
  PATHSPEC_OUTSIDE_REPO   "pathspec resolves outside repository: b"         expected: a\b
  ```

## Rare configuration and edge input

A well-formed repository, but a configuration, layout or argument shape few callers produce.

- **32.4** `info/grafts` and `refs/replace/*` honoured by history commands — history walks do not apply them (R-542 deferred both); the commit-graph writer only refuses to write a graph while they apply, and decorations name replace refs. A subsystem: read grafts and replace refs in the object/commit-read seam, with its own design and ADR. Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **31.9** Bare-repository attribute sources beyond git's default — tsgit reads `info/attributes` and `core.attributesFile` in a bare repository, which is git's default without `attr.tree`. `attr.tree` / `--attr-source` (reading `.gitattributes` from a named tree, e.g. `HEAD`) is not implemented. Also open from the same work:
  - an invalid `core.bigFileThreshold` (and `core.packedGitLimit` / `core.deltaBaseCacheLimit`) is fatal in git but read as absent by tsgit;
  - a loose size claim at or above the 2 GiB inflate ceiling is refused, and that case has not been probed against git. _(surfaced by the diff-core parity hardening review; R-907 amendment.)_

- **32.23** A non-fast-forward merge refuses whenever any tracked path lies beyond a symlink — git 2.55 (`merge` exits 128 with `'a/x' is beyond a symbolic link` / `Cannot save the current worktree state`) refuses even when the merge never touches `a/x` (theirs changes only `b`); tsgit refuses only when a CHANGED path lies beyond the link (`findTrackedBeyondSymlink`). The full rule needs a leading-path check per tracked directory on every non-fast-forward merge — measure the cost first. Refusal-mismatch.

- **32.28** Work-tree entry names that are not UTF-8 — tsgit reads such a name as U+FFFD and never writes it to disk, where git on Linux uses its bytes; pinned against git 2.56.1 (Linux). The `FileSystem` port holds such a path now, for refs, worktrees, submodule names and alternates. The index and tree paths of the work tree do not use it. On macOS no such file can exist, and tsgit matches git there (R-973). It needs the byte paths of the index carried to every work-tree read and write. Edge (Linux, legacy-encoded names).
  ```
  f\xe9 on disk, untracked:       git add . stages f\xe9      tsgit add(['.']): FILE_NOT_FOUND on f<U+FFFD>, nothing staged
  f\xe9 beside f<U+FFFD>:         git add . stages both       tsgit add(['.']): stages f<U+FFFD> only
  f\xe9 tracked and unchanged:    git status is clean         tsgit status: f<U+FFFD> deleted, and untracked
  checkout of a tree that has it: git writes f\xe9            tsgit writes nothing; a file already there stays as it was
  ```
  An unforced removal keeps such a name, for tsgit does not pair it with its index entry, and asks no ignore rule about it. `worktree.remove`, `submodule.deinit`, `rm` of a submodule and a `checkout` that turns the directory into a file refuse, as for untracked content. A narrowing cone keeps the directory and lists it in `untrackedDirectories`. A sparse pattern that leaves out a raw file on disk leaves the file there, and its entry without the skip-worktree bit. git removes three of them: a tracked raw file that is unchanged, a raw file that an ignore pattern with the same bytes covers, and an empty raw directory. An untracked one inside an ignored directory goes with it, as in git; a tracked one there is kept, for tsgit does not compare it with its entry. Pinned by `test/integration/raw-name-before-removal-interop.test.ts` (Linux).

  `add` of the whole tree keeps the entry of a raw file or submodule that still stands on disk, as git does, but stages no edit of it. Pinned by `test/integration/raw-gitlink-walk-interop.test.ts` (Linux).

  `rm` of a tracked raw path refuses what git refuses, for staged or edited content. Where git removes the file too, tsgit drops the index entry and leaves the file. It compares bytes and mode as they are, so it also refuses an unchanged file that differs from its entry only by a clean filter, an end-of-line conversion or `core.fileMode = false`, where git accepts.

  Ignore files and the sparse pattern file are read by their bytes: a raw pattern covers the raw name git covers, never the U+FFFD one. `status` and `add` leave out a raw entry that a pattern covers. Pinned by `test/integration/raw-ignore-pattern-interop.test.ts` (Linux).

  `stash.push` cannot hold such a name, where git saves it. With `includeUntracked` it refuses with `UNSUPPORTED_OPERATION`, before any write, when an untracked raw name outside the ignored directories would have to be saved. One that an ignore pattern with the same bytes covers is refused too, where git leaves it alone. With or without that option it refuses when its reset would put a file over a directory that holds a tracked raw file.

  A stash that git made can hold such a name. `stash.apply` leaves it out without saying so, and keeps the entry: the untracked raw files, and the raw files the stash changed. `stash.pop` refuses with `UNSUPPORTED_OPERATION`, before any write, when dropping the entry would lose one: an untracked raw file, or a raw file that a part of the stash changed and that does not stand on disk with that content. With `restoreIndex`, one that the index part alone holds goes back to the index. An autostash that holds one is kept in the stash list, not applied. Pinned by `test/integration/stash-raw-name-interop.test.ts` (Linux).

- **32.33** Literal `add` under an unreadable directory reports `PERMISSION_DENIED` where git reports the missing pathspec — `add(['missing','p/f'])` with `p` at mode 600: git 2.55 dies "pathspec 'missing' did not match" (exit 128) in both orders; tsgit throws `PERMISSION_DENIED` (pinned before and after the pooled literal stats). Not folded: out of scope (pre-existing refusal order). Refusal-mismatch.

- **32.54** Spike — `rev-parse` of a reflog selector followed by a failing peel (`main@{0}^{blob}`) throws, where git prints the reflog entry's commit — pre-existing, pinned against git 2.56.0: one-commit repo, git `rev-parse 'main@{0}^{blob}'` logs `error: main@{0}^{blob}: expected blob type, but the object dereferences to tree type` then prints commit `dc3d4d86…` (exit 0), and `main@{0}~0^{blob}`, `main@{0}^{nope}` and the ambiguous `x@{0}^{blob}` (branch and tag `x`, both with reflogs) print the same commit; tsgit `revParse` throws `OBJECT_NOT_FOUND` (`^{blob}`) and `REVPARSE_UNRESOLVED` (`^{nope}`); `main@{0}^{tree}` matches. Not folded: out of scope. Question: is git's success its `get_oid_basic` reflog branch reading the whole `}`-terminated string as `@{0}^{blob}` (selector `0}^{blob`, parsed as a date), and which reflog entry does that selector pick when the reflog holds several entries with distinct timestamps?

- **32.1 row A21** — checkout of an unborn non-`heads` HEAD (A21). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row B13** — two srcs one dst refused client-side (B13). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row C22** — tag-of-tree cherry-pick type (C22). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row D15** — `a/../b` pathspecs (D15). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.1 row D19** — valueless `branch.x.merge` (D19, **verify on main**). Evidence: [faithfulness-triage-2026-10](spike/faithfulness-triage-2026-10.md).

- **32.16** (push) — `:.have` / `main:.have` (git `fatal: invalid refspec`, exit 128; tsgit accepts `main:.have`, rejected as `refs/heads/.have`, and answers `PUSH_REFSPEC_UNMATCHED` for `:.have`). Pinned against git 2.55.

- **32.104** (push) — a short source naming only a one-level ref (`refs/dup`, nothing else called `dup`) is sent where git refuses — pre-existing, pinned against git 2.56.1. `push origin dup`: git `fatal: dup cannot be resolved to branch`, exit 128; tsgit sends `refs/dup`, which the remote rejects (`funny refname`). `push origin dup:x`: git `The destination you provided is not a full refname`, exit 1, nothing sent; tsgit pushes `refs/heads/x`. The fallback that resolves a zero-candidate source (`src/application/commands/internal/push-explicit-match.ts`) keeps its pre-existing result. Not folded: out of scope.

- **32.62** `readConfig` ignores every key in `config.worktree` but the sparse, `core.fileMode`, `core.trustctime` and `core.checkstat` ones — pre-existing, pinned against git 2.56.0. With `extensions.worktreeConfig = true`, git reads `config.worktree` for every key; tsgit reads it for the sparse keys, `core.fileMode`, `core.trustctime` and `core.checkstat` only, `readConfig` stays local-only (`src/application/primitives/config-read.ts`). A bad `core.fileMode`, `core.trustctime` or `core.checkstat` in `config.worktree` is refused, as git does. Every other key in `config.worktree` is still ignored. Corrupt case: `core.ignorecase = bogus` in `config.worktree` — git `fatal: bad boolean config value 'bogus' for 'core.ignorecase'`, tsgit `status()` succeeds. Not folded: out of scope (every reader's config layer, outside the sparse keys).
  ```
  git config extensions.worktreeConfig true; git config --worktree core.ignorecase bogus
  git status: fatal: bad boolean config value 'bogus' for 'core.ignorecase'     tsgit status() succeeds
  ```

- **32.65** Checkout clears a skip-worktree bit git keeps once sparse is off — pre-existing, pinned against git 2.56.0. Local cone sparse on `b`, `read-tree -mu HEAD`, then `core.sparseCheckout = false` (no `sparse-checkout disable`), then checkout `other` (changes `a/f`): git writes `a/f` and keeps its bit (`S a/f S a/g H b/f H top`); tsgit gives `H a/f S a/g H b/f H top` (`src/application/commands/checkout.ts`). The disk matches; only the index bit differs. Not folded: out of scope.
  ```
  ls-files -t  git:   S a/f S a/g H b/f H top    disk: ./a/f ./b/f ./top
  ls-files -t  tsgit: H a/f S a/g H b/f H top    disk: ./a/f ./b/f ./top
  ```

- **32.68** `status` and `add .` throw on a directory beyond the host PATH_MAX where git warns and walks on — pinned against git 2.56.0 (macOS); at the filing bar but over the net-zero cap (R-1170) of the long-pathspec-refusals run. Tracked `D/x` with `D = <a200>/<b200>/<c200>/<d200>`, plus an untracked `D/<e200>/<f200>/<g200>/x` (absolute path 1486 bytes). git `status --porcelain` and `add .` exit 0 and warn `could not open directory 'D/<e200>/…': File name too long`; tsgit `repo.status()` and `repo.add(['.'])` throw from the working-tree walk (`src/application/primitives/walk-working-tree.ts`).
  ```
  git status --porcelain -> exit 0, warning: could not open directory '<a200>/<b200>/…': File name too long
  git add .              -> exit 0, same warning
  tsgit status() / add(['.']) -> threw {"code":"PATH_TOO_LONG","path":"<tmp>/<a200>/<b200>/<c200>/<d200>/<e200>"}
  ```

- **32.69** `add .` throws on a tracked entry the host cannot stat, where git reports it and stages the rest — pinned against git 2.56.0. `S = 's'×300` planted index-only with `update-index --add --cacheinfo`, `base` modified. git `add .` exits 0, prints `S: File name too long` and stages `base`; tsgit `repo.add(['.'])` throws and stages nothing (`src/application/commands/add.ts`).
  ```
  git add .        -> exit 0; ls-files -s base -> 5ea2ed41… (new content)
  tsgit add(['.']) -> threw {"code":"PATH_TOO_LONG","path":"<tmp>/<s300>"}; ls-files -s base -> 61780798… (old)
  ```

- **32.70** `checkout -- .` stops at the first file it cannot create, where git reports it and restores the others — pinned against git 2.56.0. Same setup as 32.69. git exits 255 with `error: unable to create file S…` and restores `base`; tsgit `repo.checkout({ paths: ['.'] })` throws and leaves `base` modified (`src/application/commands/checkout.ts`).
  ```
  git checkout -- .              -> exit 255; diff --name-only -> (empty)
  tsgit checkout({paths:['.']})  -> threw {"code":"PATH_TOO_LONG","path":"<tmp>/<s300>"}; diff --name-only -> base
  ```

- **32.71** `grep` of the index throws from the attributes lookup of a path beyond PATH_MAX, where git warns and reports the hit — pinned against git 2.56.0 (macOS). `P = '<q50>/'×98 + 'x'` (4999 bytes) planted index-only. git `grep --cached -c idx` exits 0, prints `P:1` and warns `unable to access '…/.gitattributes'`; tsgit `repo.grep({ patterns: [/idx/], target: 'index' })` throws (`src/application/commands/grep.ts`).
  ```
  git grep --cached -c idx -> exit 0, <q50>/…/x:1, warning: unable to access '<q50>/…/.gitattributes'
  tsgit grep               -> threw {"code":"PATH_TOO_LONG","path":"<tmp>/<q50>/…/.gitattributes"}
  ```

- **32.76** Under `core.ignoreCase`, a non-forced switch refuses a staged file that differs only in case from a directory the target adds, where git switches — pinned against git 2.56.0 (macOS APFS), unborn HEAD. Staged `DIR`, target `dir/x`. git exits 0 and leaves `AD DIR`, so the staged file's working copy is lost. tsgit refuses `CHECKOUT_OVERWRITE_DIRTY { untracked: ['dir'] }`, because the two-way carry compares file and directory collisions case-exactly (`src/application/primitives/materialize-tree.ts`). With `core.ignoreCase=false` both refuse. Not folded: adds feature behaviour.
  ```
  ic=true  git checkout side -> exit 0; ls-files: DIR, dir/x; status: AD DIR; disk: dir/
  ic=true  tsgit checkout({rev:'side'}) -> {"code":"CHECKOUT_OVERWRITE_DIRTY","localChanges":[],"untracked":["dir"]}; disk: DIR
  ic=false both refuse (git: untracked working tree files would be overwritten: dir)
  ```

- **32.78** `checkout` `createBranch` does not expand `@{-N}` — pinned against git 2.56.0. git expands `@{-1}` in a new branch name: `checkout -b '@{-1}'` recreates a deleted previous branch, and `-B '@{-1}'` resets it. tsgit passes the name to `newBranchRef` unexpanded (`src/application/commands/checkout.ts`, `assertBranchCreatable`) and refuses `INVALID_REF`. Not folded: out of scope.
  ```
  # previous branch feat, then deleted; on main
  git checkout -b '@{-1}'   -> exit 0; HEAD=refs/heads/feat
  tsgit checkout({ createBranch: { name: '@{-1}' } }) -> {"code":"INVALID_REF","reason":"ref name must not contain @{"}; no ref created
  # previous branch -x still present: git checkout -B '@{-1}' -> exit 0, -x reset to HEAD; tsgit: same INVALID_REF
  ```

- **32.79** Under sparse checkout, a switch refuses a symlinked leading directory that git replaces — pinned against git 2.56.0, both `core.ignorecase` values. Unborn HEAD, non-cone patterns `/g /l`, staged `l/dir`, `l` a symlink to an outside directory, target `l/dir/x`. git exits 0 (index `g`, `l/dir/x`; the outside directory is untouched). tsgit refuses `CHECKOUT_OVERWRITE_DIRTY { untracked: ['l'] }` (`src/application/primitives/apply-changeset.ts`). Not folded: needs its own decision.
  ```
  git checkout side -> warning: ...already present and thus not updated despite sparse patterns: l; exit 0
                       idx H g, H l/dir/x; disk ./l/dir/x; the outside directory unchanged
  tsgit checkout({rev:'side'}) -> {"code":"CHECKOUT_OVERWRITE_DIRTY","localChanges":[],"untracked":["l"]}
  ```

- **32.80** Under sparse checkout, git overwrites an untracked file in the way of an in-pattern directory; tsgit refuses — pinned against git 2.56.0, both `core.ignorecase` values. Unborn HEAD, non-cone patterns `/g /dir`, an untracked file `dir` not in the index, target `dir/x`. git exits 0 and the untracked `dir` is lost, despite its "not updated" warning. tsgit refuses `CHECKOUT_OVERWRITE_DIRTY { untracked: ['dir'] }` and keeps the file (`src/application/primitives/materialize-tree.ts`). Without sparse both refuse. Not folded: needs its own decision.
  ```
  sparse    git: exit 0; idx H dir/x H g; disk ./dir/x ./g (untracked dir gone)
  sparse    tsgit: {"code":"CHECKOUT_OVERWRITE_DIRTY","localChanges":[],"untracked":["dir"]}; disk ./dir : untracked
  no sparse git: exit 1 (would be overwritten: dir) | tsgit: same refusal
  ```

- **32.86** `mv` refuses to write through a link that leaves the work tree, where git writes outside. The first case is pinned against git 2.56.0, the submodule cases against git 2.56.1. First: tracked `file`, an outside directory holding `full/o`, and an untracked link `link -> ../out/full`. git `mv -f file link/o` exits 0, overwrites the outside `o` and stages `link/o`; tsgit `mv(['file'], 'link/o', { force: true })` throws `PERMISSION_DENIED { path: 'link/o' }` from the working-tree rename, index and work tree unchanged. Second: a populated submodule `nest` whose nested path `nest/inner` is a link to a directory outside. git `mv nest nest2` exits 0 and rewrites the `.git` file beyond the link, and its `status` then exits 128; tsgit throws `PERMISSION_DENIED` there, the outer submodule already moved and the index unwritten. Third: a submodule whose `.git` is a link to a pointer file outside, moved to a name of the same depth. git `mv sub sub2` exits 0, writes the pointer beyond the link and records `core.worktree` for `sub2`; tsgit throws `PERMISSION_DENIED` naming `sub2/.git`, the file outside unwritten, `sub2` renamed and `.gitmodules` edited, `core.worktree` and the index unchanged. Where the move changes the depth the link breaks, and both refuse. Fourth: a `commondir` in the git directory the `.git` file names, leading to a repository outside, and a link into that repository in place of a nested `.git` file, a nested path or the config of the moved submodule. git exits 0 and writes there; tsgit reads that repository and throws `PERMISSION_DENIED` at the write (R-1680). The memory adapter does not refuse the first case: it is confined to its own root, not to the work tree, so it follows the link and writes beside the work tree, as git does. The same file, read by its own name, is refused `PATHSPEC_OUTSIDE_REPO` by the repository facade (`resolve` and `walk` in `src/adapters/memory/memory-file-system.ts`). Locus: `src/application/commands/internal/working-tree.ts`, `src/application/commands/internal/submodule-absorb.ts` (`writeThroughDotGit`). The refusal is the write-side leading-path containment (R-625, R-1672), kept on purpose; the in-tree case (R-1227) renames through the link as git does. Lifting the guard would need an ADR and a security review. Not folded: needs its own decision.
  ```
  git   mv -f file link/o -> rc=0, outside o overwritten
  tsgit mv(['file'], 'link/o', {force:true}) -> PERMISSION_DENIED {"path":"link/o"}

  nest/inner -> ../../outside (the directory moved out, a link left)
  git   mv nest nest2      -> rc=0; outside/.git: gitdir: ../work/.git/modules/nest/modules/inner; status rc=128
  tsgit mv(['nest'],'nest2') -> PERMISSION_DENIED {"path":"<tmp>/nest2/inner/.git"}; outside/.git unchanged; index: nest

  sub/.git -> ../../outside/ptr
  git   mv sub sub2        -> rc=0; ptr rewritten (the same bytes at the same depth); core.worktree=../../../sub2; status "M  .gitmodules", "R  sub -> sub2"
  tsgit mv(['sub'],'sub2') -> PERMISSION_DENIED {"path":"<tmp>/sub2/.git"}; ptr unwritten; core.worktree=../../../sub; index: sub
  git   mv sub dir/sub     -> rc=128 could not open 'dir/sub/.git' for writing
  tsgit mv(['sub'],'dir/sub') -> PERMISSION_DENIED {"path":"<tmp>/dir/sub/.git"}

  memory adapter, work tree /repo/work, lk -> ../outside, /repo/outside/held = outside
  tsgit mv(['k'], 'lk/held', {force:true}) -> moved; outside/held reads from-k
  tsgit ctx.fs.readUtf8('/repo/outside/held') -> PATHSPEC_OUTSIDE_REPO
  ```

- **32.89** Spike — a true merge refuses `WORKING_TREE_DIRTY` on an assume-unchanged file edited to the same size within the index's second, where git's merge-ort merges — pre-existing, pinned against git 2.56.0. Both lose the local edit (git writes theirs, tsgit leaves the index blob). Locus: `src/application/primitives/apply-changeset.ts`. Question: does git's pre-merge index refresh move the index mtime past the entry so the whole-second stat match passes, and is that 32.87's mechanism? Not folded: needs a probe.
  Since the stat match moved to whole seconds, the nanosecond half of this mechanism is gone; the racy half still needs the merge path read, so the row stays.
  ```
  # base f=v1; other: f=theirs; main: keep=k2; update-index --assume-unchanged f; printf 'v2\n' > f
  git merge --no-edit other    -> Merge branch 'other' ; f=[theirs]
  tsgit merge.run({rev:'other'}) -> WORKING_TREE_DIRTY {"localChanges":["f"],"untracked":[]} ; f=[v1]
  ```

- **(status)** Under `core.ignorecase = true`, `status` lists an untracked file that is the case variant of a tracked one, where git folds it onto the tracked entry — pinned against git 2.56.0 on a case-insensitive file system (macOS), no sparse checkout needed. Tracked `a/f`, the directory `a` replaced on disk by `A` holding `A/f`: git `status --porcelain` prints ` M a/f` only; tsgit reports `a/f` modified and `A/f` untracked, because the working-tree walk does not fold case against the index (`src/application/primitives/walk-working-tree.ts`). Same row under sparse checkout with the entry skip-worktree: git ` M a/f`, tsgit ` M a/f` plus `?? A/f`. Pinned in `test/integration/skip-worktree-present-files-status-interop.test.ts` (`TSGIT_CASE_VARIANT`). Not folded: out of scope (untracked walk, not the skip-worktree clear).
  ```
  core.ignorecase=true; tracked a/f; rm -r a; mkdir A; echo hi > A/f
  git status --porcelain -> " M a/f"
  tsgit status()         -> changes [a/f modified], untracked ["A/f"]
  ```

- **(rm)** Under sparse checkout, `rm` removes an absent skip-worktree entry where git refuses it as outside the sparse-checkout definition — pre-existing, pinned against git 2.56.0. Non-cone patterns `/*`, `!/*/`, `/b/` applied with `read-tree -mu HEAD`, so `a/f` is skip-worktree and absent. git `rm a/f` exits 1 with `The following paths and/or pathspecs matched paths that exist outside of your sparse-checkout definition, so will not be updated in the index: a/f` and keeps `S a/f`. tsgit `rm(['a/f'])` returns `{ removed: ['a/f'] }` and drops the entry (`src/application/commands/rm.ts`). Above the filing bar (data integrity), recorded here over the net-zero cap (R-1170). Not folded: out of scope.
  ```
  printf '/*\n!/*/\n/b/\n' > .git/info/sparse-checkout; git read-tree -mu HEAD
  git rm a/f        -> exit 1, "…outside of your sparse-checkout definition…", index S a/f H b/g
  tsgit rm(['a/f']) -> {"removed":["a/f"]}, index H b/g
  ```

- **(rebase)** A `rebase` that stops on a conflict marks a present gitlink skip-worktree and removes its directory where git leaves it in the pattern — pre-existing, pinned against git 2.56.0. `main` and `other` both change `lib/f`, `other` also `top`; patterns `*\n!sub/` with an empty directory `sub`, applied after `*` or `/lib/`; `git rebase other` vs `rebaseRun({ upstream: 'other' })` (`src/application/commands/rebase.ts`). `cherry-pick` and `merge` of the same history agree with git, so the difference is in the rebase stop. The rows fail on main ac037122. Pinned in `test/integration/sparse-gitlink-writers-interop.test.ts` (`GAPS`). Not folded: out of scope.
  ```
  git   rebase other -> idx M lib/f x3, H sub, H top; disk lib lib/f sub top
  tsgit rebaseRun    -> idx M lib/f x3, S sub, H top; disk lib lib/f top
  ```

- **(cherry-pick)** A `cherry-pick` that stops on a conflict leaves an absent, re-included gitlink skip-worktree where git re-includes it and creates its directory — pre-existing, pinned against git 2.56.0. Same history as (rebase); `/lib/` applied (`sub` is `S`, no directory), patterns `*\n!sub/`; `git cherry-pick other` vs `cherryPickRun({ commits: ['other'] })` (`src/application/commands/cherry-pick.ts`). The row fails on main ac037122. Pinned in `test/integration/sparse-gitlink-writers-interop.test.ts` (`GAPS`). Not folded: out of scope.
  ```
  git   cherry-pick other -> idx M lib/f x3, H sub, H top; disk lib lib/f sub top
  tsgit cherryPickRun     -> idx M lib/f x3, S sub, H top; disk lib lib/f top
  ```

- **(merge)** A `merge` that stops on a conflict does not create the directory of a gitlink it re-includes — pre-existing, pinned against git 2.56.0. Same history as (rebase); `/lib/` applied (`sub` is `S`, no directory), patterns `sub/\n/lib/`; `git merge other` vs `mergeRun({ rev: 'other' })` (`src/application/commands/merge.ts`). The index agrees (`H sub`); only the disk differs. The row fails on main ac037122. Pinned in `test/integration/sparse-gitlink-writers-interop.test.ts` (`GAPS`). Not folded: out of scope.
  ```
  git   merge other -> idx M lib/f x3, H sub, S top; disk lib lib/f sub
  tsgit mergeRun    -> idx M lib/f x3, H sub, S top; disk lib lib/f
  ```

- **(isIgnored)** `isIgnored` answers for a raw path as git does, and a removal does not ask it — pinned against git 2.56.1, both `core.ignorecase` values, for `.gitignore`, `info/exclude`, `core.excludesFile` and a skip-worktree `.gitignore` of the index. An ignore pattern keeps its bytes: it covers the path that holds them, never the one with U+FFFD. What is left is the caller: an unforced removal and `stash.push` keep, or refuse on, a raw name that such a pattern covers, where git removes it or leaves it alone (32.28).
  ```
  .gitignore = f\xe9; f\xe9 untracked in d, a directory that `git worktree remove` takes away
  git   check-ignore f\xe9 -> exit 0; worktree remove -> removed
  tsgit isIgnored    f\xe9 -> true;   worktree.remove -> WORKTREE_DIRTY, f\xe9 kept
  ```
  Pinned by `test/integration/raw-ignore-pattern-interop.test.ts` and `test/integration/raw-name-before-removal-interop.test.ts` (Linux).

- **(checkout)** Under `core.ignorecase = true`, a switch to a tree that adds `F` beside the tracked `f` is refused, where git switches — pre-existing, pinned against git 2.56.1 on a case-insensitive file system (macOS). Base commit `f`=`one`; `other` carries both `f` and `F`=`cap`; the work tree is clean. git `checkout other` exits 0 and the disk holds one file, `F` with `cap`. tsgit `checkout(ctx, { rev: 'other' })` throws `CHECKOUT_OVERWRITE_DIRTY` with `untracked: ['F']`: the case-only occupant of the added path is read as an untracked file (`classifyAddedPath`, `src/application/primitives/internal/occupant-clash.ts`). With `core.ignorecase = false`, or once `f` is dirty, both refuse. Sibling of 32.76.
  ```
  git init -b main r; git -C r config core.ignorecase true; printf 'one\n' > r/f; add f; commit base
  other = main's tree + cacheinfo 100644,<blob of 'cap\n'>,F   (built with a scratch GIT_INDEX_FILE)
  git checkout other            -> rc=0 HEAD=other ls=F content=cap
  tsgit checkout {rev:'other'}  -> CHECKOUT_OVERWRITE_DIRTY {"localChanges":[],"untracked":["F"]} HEAD=main
  ignorecase=false, or chmod +x f: git rc=1 "untracked working tree files would be overwritten"; tsgit same code
  ```
  Not folded: adds feature behaviour.

- **(checkout)** A forced checkout restores an edited assume-unchanged file that git keeps once the index holds 1000 entries or more — pre-existing, pinned against git 2.56.1, default config. `update-index --assume-unchanged f`, wait past the index's second, edit `f`, then `checkout -f HEAD`. With 1100 entries git leaves `f` edited: its preload-index pass, which runs from 1000 entries, marks the assume-unchanged entry up to date. With 2 entries git restores `abc`. tsgit `checkout(ctx, { rev: 'HEAD', force: true })` restores `abc` at both sizes (`src/application/primitives/internal/stale-entries.ts`). Sibling of 32.89.
  ```
  printf 'abc\n' > f; 1099 more files; add .; commit; update-index --assume-unchanged f; sleep 1.1; printf 'edited\n' > f
  entries=2    git checkout -f HEAD -> f=abc      tsgit checkout {rev:'HEAD',force:true} -> f=abc
  entries=1100 git checkout -f HEAD -> f=edited   tsgit checkout {rev:'HEAD',force:true} -> f=abc
  ```
  Not folded: out of scope.

- **(mv)** `mv` moves a tracked source that lies outside the sparse-checkout cone, or a skip-worktree member of a moved directory that is absent from disk, where git refuses it without `--sparse` — pre-existing, pinned against git 2.56.1, both `core.ignorecase` values. `sparse-checkout set --cone in`, re-create `out/f`, then move it into the cone. git `mv out/f in/f` exits 1 with `The following paths and/or pathspecs matched paths that exist outside of your sparse-checkout definition, so will not be updated in the index` and moves nothing. tsgit `mv(ctx, ['out/f'], 'in/f')` renames the file and its index entry (`src/application/commands/internal/mv-plan.ts`, source planning). With `out/f` absent both refuse: git as above, tsgit with `MV_BAD_SOURCE`. For a member, take a submodule `d/s1` beside the file `d/f`, `rm -r d/s1`, `update-index --skip-worktree d/s1`, then move `d` to `e`. git exits 1 with the same words and moves nothing. tsgit moves `d/f` and both index entries, `e/s1` stays skip-worktree, and `.gitmodules` keeps `path = d/s1`.
  ```
  in/a and out/f committed; git sparse-checkout set --cone in; mkdir -p out; printf 'f\n' > out/f
  git mv out/f in/f            -> rc=1 "...outside of your sparse-checkout definition..."; ls-files: in/a out/f
  tsgit mv(['out/f'], 'in/f')  -> {"moved":[{"from":"out/f","to":"in/f"}],"skipped":[]}; ls-files: in/a in/f
  out/f absent: git rc=1, same advice; tsgit MV_BAD_SOURCE {"source":"out/f","destination":"in/f"}

  d/f, submodule d/s1; rm -r d/s1; git update-index --skip-worktree d/s1
  git mv d e          -> rc=1 "...outside of your sparse-checkout definition..."; ls-files: H d/f S d/s1
  tsgit mv(['d'], 'e') -> {"moved":[{"from":"d/f","to":"e/f"},{"from":"d/s1","to":"e/s1"}],"skipped":[]}; ls-files: H e/f S e/s1
  ```
  Not folded: adds feature behaviour.

- **(mv, submodule name with a backslash)** `mv` does not rewrite the `path` of a submodule whose name holds a backslash, where git rewrites and stages it — pinned against git 2.56.1. `.gitmodules` holds `[submodule "s\\ub"]` with `path = sub`, staged. git `mv sub new` exits 0, writes `path = new` and stages it. tsgit `mv(['sub'], 'new')` moves the gitlink, warns that no section names the path, and leaves `path = sub`. Locus: `isUnsafeSubmoduleName` in `src/domain/submodule/name.ts`, used by `src/application/primitives/parse-gitmodules.ts`. Not folded: the guard belongs to every submodule command and to `fsck`, and has a Windows side.
  ```
  [submodule "s\\ub"] path = sub, staged
  git mv sub new           -> rc=0; path = new; status "M  .gitmodules", "R  sub -> new"
  tsgit mv(['sub'], 'new') -> {"moved":[{"from":"sub","to":"new"}],"skipped":[]}; warning; path = sub; status "R  sub -> new"
  ```

- **(submodule, `.gitmodules` is an untracked directory)** An untracked directory at `.gitmodules` refuses every reader of the file, where git warns and goes on — pinned against git 2.56.1. With the file removed from the index and a directory in its place, git `mv sub new` exits 0 with `unable to access '.gitmodules': Is a directory` and `Could not find section in .gitmodules where path=sub`, and `status` exits 0 with the first warning. tsgit `status` throws `PERMISSION_DENIED`, and `mv` throws it after the rename, the index unwritten. With the file still tracked, both refuse with nothing done. Locus: `readWorkingGitmodules` in `src/application/commands/internal/submodule-state.ts`. Not folded: every reader of `.gitmodules`.
  ```
  untracked: git rm --cached .gitmodules; rm .gitmodules; mkdir .gitmodules
  git mv sub new           -> rc=0, two warnings; index: new
  git status --porcelain   -> rc=0, one warning
  tsgit status()           -> PERMISSION_DENIED {"path":"<tmp>/.gitmodules"}
  tsgit mv(['sub'], 'new') -> PERMISSION_DENIED; disk: new; index: sub
  ```

- **(isIgnored)** `isIgnored` refuses an absolute path that lies inside the work tree, where `git check-ignore` answers it — deliberate (R-1280), pinned against git 2.56.1, both `core.ignorecase` values. With a root `.gitignore` holding `/*`, git answers `<repo>/top.log` as `top.log` and reports `.gitignore:1:/*`. tsgit `isIgnored(ctx, [{ path: '<repo>/top.log' }])` throws `PATHSPEC_OUTSIDE_REPO` (`src/application/primitives/is-ignored.ts`, `judgedPathOf`): a `FilePath` is work-tree-relative and the library refuses a leading `/` wherever it validates one. An absolute path outside the work tree is refused by both. Before the refusal the path was matched as typed and answered "not ignored" here.
  ```
  git init -q repo; printf '/*\n' >repo/.gitignore
  git -C repo check-ignore -v --no-index -- "$PWD/repo/top.log" -> .gitignore:1:/*	<repo>/top.log; exit 0
  tsgit isIgnored(<repo>/top.log)                              -> threw {"code":"PATHSPEC_OUTSIDE_REPO","path":"<repo>/top.log"}
  ```
  Not folded: adds feature behaviour (answering needs the caller's spelling of the work tree resolved against the real one).

- **(core.excludesFile)** A repository-local `core.excludesFile` that names a file outside the repository makes every ignore consumer (`isIgnored`, `status`, `add`) throw `PERMISSION_DENIED` where git reads the file — pre-existing, pinned against git 2.56.1, both `core.ignorecase` values. The file holds `ab/`; it sits beside the repository, or under the home directory. git reports `ab/c` ignored by that file, line 1, and exits 0. tsgit `readGlobalExcludes` (`src/application/primitives/internal/read-gitignore.ts`) reads the path through the adapter, which is rooted at the layout roots only and refuses a path lexically outside them: R-625 makes that refusal deliberate. A global `core.excludesFile`, the common case, is not read at all today, because typed config reads the repository's own file only (32.7). Reading the file needs the out-of-root reader 32.7 is scoped to design.
  ```
  mkdir -p repo/ab; git -C repo init -q; printf 'ab/\n' >global-excludes
  git -C repo config core.excludesFile "$PWD/global-excludes"; printf x >repo/ab/c
  git check-ignore -v --no-index -- ab/c -> <d>/global-excludes:1:ab/	ab/c; exit 0
  tsgit isIgnored(ab/c)                  -> threw {"code":"PERMISSION_DENIED","path":"<d>/global-excludes"}
  ```
  Not folded: out of scope.

- **(checkout force)** A forced `checkout` of a switch argument that names an unmerged path refuses where git skips the path with a warning — deliberate (R-1285), pinned against git 2.56.1. `g.txt` is left unmerged by a conflicted merge. git `checkout -f g.txt` warns `path 'g.txt' is unmerged`, updates 0 paths, keeps the three stages and exits 0. tsgit `checkout({ rev: 'g.txt', force: true })` routes `force` to the plain path restore (`src/application/commands/checkout.ts`, `unresolvedSwitch`), which refuses `MERGE_HAS_CONFLICTS` and keeps the three stages, as git's unforced `checkout g.txt` refuses. tsgit has no forced path restore, `{ paths }` included.
  ```
  g.txt unmerged (master and side both change it, then git merge side)
  git checkout -f g.txt                      -> warning: path 'g.txt' is unmerged; Updated 0 paths from the index; exit 0; stages 1 2 3 kept
  tsgit checkout({rev:'g.txt',force:true})   -> threw {"code":"MERGE_HAS_CONFLICTS","count":1,"paths":["g.txt"]}; stages 1 2 3 kept
  ```
  Not folded: adds feature behaviour (git's ignore-unmerged arm of a forced path restore).

- **(branch tracking valueless)** `branch.create` and `checkout({ createBranch: { track } })` ignore a valueless `remote.<n>.*` string key where git refuses before writing — pre-existing, pinned against git 2.56.1. A clone of `up` (`master`, `feat`) with `[remote "zed"]` / `fetch` (no value) appended to `.git/config`: git `branch -t x origin/feat` and `checkout -q -b x --track origin/feat` print `error: missing value for 'remote.zed.fetch'` / `fatal: bad config variable 'remote.zed.fetch' in file '.git/config' at line 15`, exit 128 and leave no `x`; tsgit creates `x` with `branch.x.remote = origin`, `branch.x.merge = refs/heads/feat`. `git branch other` (local start point) writes `other`, then dies 128; tsgit returns success. The checkout remote-branch guess already refuses the key (`src/application/commands/internal/remote-branch-guess.ts`); the tracking reader (`src/application/commands/internal/branch-tracking.ts`) does not. Not folded: out of scope.
  ```
  printf '[remote "zed"]\n\tfetch\n' >> .git/config
  git branch -t x origin/feat                -> missing value for 'remote.zed.fetch'; exit 128; refs/heads: master
  git checkout -q -b x --track origin/feat   -> same; exit 128; HEAD master; refs/heads: master
  git branch other                           -> same; exit 128; refs/heads: master other
  tsgit branch.create({ name: 'x', startPoint: 'origin/feat', track: 'direct' })        -> ok, upstream origin / refs/heads/feat
  tsgit checkout({ rev: 'origin/feat', createBranch: { name: 'x', track: 'direct' } }) -> ok; refs/heads: master x
  tsgit branch.create({ name: 'other' })     -> ok
  ```

- **(remote tagopt/followRemoteHEAD valueless)** git 2.56.1 crashes on a valueless `remote.<n>.tagopt` or `remote.<n>.followRemoteHEAD` during `checkout <guess>`; tsgit ignores the entry and guesses — pinned against git 2.56.1. Same clone, with `[remote "zed"]` and the bare key appended: git `checkout feat` exits 139 (SIGSEGV) with no message; tsgit `checkout({ rev: 'feat' })` creates `feat` tracking `origin/feat` and attaches HEAD (`src/application/commands/internal/remote-branch-guess.ts`). The boolean keys `mirror`, `skipdefaultupdate`, `skipfetchall`, `prune` and `prunetags` exit 0 in git, as in tsgit. Copying a crash would need an ADR. Not folded: out of scope.
  ```
  remote.zed.tagopt (guess)             git exit 139
  remote.zed.followRemoteHEAD (guess)   git exit 139
  tsgit checkout({ rev: 'feat' })       -> ok, createdBranch feat upstream origin / refs/heads/feat
  ```

- **(checkout tracking report)** git's non-quiet `checkout` of an existing branch dies in its tracking report on a valueless `remote.<n>.*` key, after it has switched; tsgit returns the switch — pinned against git 2.56.1. Same clone with `[remote "zed"]` / `fetch`: git `checkout master` prints `Already on 'master'`, then `missing value for 'remote.zed.fetch'`, exit 128; `checkout other` writes `HEAD` = `refs/heads/other`, then exits 128; `checkout -q` exits 0 in both. tsgit `checkout({ rev: 'master' })` returns `{ branch: refs/heads/master, detached: false, changedPaths: 0 }`: the library renders no report, so it behaves as git's quiet mode. HEAD and the work tree match; only the exit code differs. Not folded: out of scope.
  ```
  git checkout master       -> Already on 'master' / error: missing value for 'remote.zed.fetch'; exit 128
  git checkout other        -> Switched to branch 'other' / same error; exit 128; HEAD ref: refs/heads/other
  git checkout -q master    -> exit 0
  tsgit checkout({ rev: 'master' }) -> ok, branch refs/heads/master
  ```

- **(diff config)** A malformed display-only diff key is accepted where git dies. Pinned against git 2.56.1 (design `diff-driver-config-lazy-read`, matrix K, K6–K9): each key set alone, malformed, makes git's `status` exit 128 (and `log`, `diff`, `show`, `commit`, `blame` or `stash` per the matrix); tsgit runs, because it has no reader for the key and R-1288 adds no validator without one. Keys: `diff.wsErrorHighlight`, `diff.dirstat`, `color.diff.<slot>`, `color.diff`, `diff.context`, `diff.interHunkContext`, `diff.noprefix`, `diff.relative`, `diff.autoRefreshIndex`, `diff.trustExitCode`, `diff.colorMoved`, `diff.colorMovedWS`, `diff.statNameWidth`, `diff.orderFile`, `diff.external`, `diff.wordRegex`, `diff.submodule`, `diff.srcPrefix`. Example: `[diff] context = -1` ⇒ git `status` exit 128; tsgit `status` returns its result. Edge: needs a hand-edited malformed key.

- **32.94** `status` blocks forever when a tracked or intent-to-add path is replaced by a FIFO — git 2.56.1 `status --porcelain=v2` answers at once, reporting the FIFO path as added or deleted without opening it; tsgit `status()` opens the FIFO and never returns until a writer opens it. Pre-existing on main. Locus: `src/application/commands/status.ts`.
  Not folded: out of scope.
  ```
  seq 1 200 > old; git add old; git commit -qm c; seq 1 200 > new; git add -N new
  mv old ../old.bak; mv new ../new.bak; mkfifo new
  git status --porcelain=v2
  1 .A N... 000000 000000 100644 0000000000000000000000000000000000000000 0000000000000000000000000000000000000000 new
  1 .D N... 100644 100644 000000 aa5e3f80… aa5e3f80… old
  tsgit status(): hangs (8 s watchdog), returns only once `echo > new` releases the open   (main: same)
  ```

- **32.96** `cherryPick({ allowEmpty: true })` commits a redundant pick where `git cherry-pick --allow-empty` stops — git's `--allow-empty` keeps only commits empty by origin; a pick made empty because the target already has the change stops (exit 1, "The previous cherry-pick is now empty"), and keeping it needs `--keep-redundant-commits`. tsgit reports `picked` and advances HEAD to a new empty commit. `continue({ allowEmpty: true })` does the same with a resolution that leaves nothing to commit, where `git cherry-pick --continue --allow-empty` stops again. At the filing bar (data integrity) but over the net-zero cap of the run that found it; ranks below 32.93. Pre-existing on main. Locus: `src/application/commands/cherry-pick.ts`.
  Not folded: out of scope.
  ```
  other has o; withO adds the same o as "o2"; on other:
  git cherry-pick --allow-empty withO -> rc=1 The previous cherry-pick is now empty, possibly due to conflict resolution.  HEAD=o
  tsgit cherryPick.run({ commits: ['withO'], allowEmpty: true }) -> {"kind":"picked",…}  HEAD=o2   (main: same)
  ```

- **32.99** `submodule.active` patterns ignore git's long-form pathspec magic — with `submodule.active = *` plus `:(exclude)m`, git 2.56.1 treats `m` as inactive (`submodule status` prints `-<sha> m`, exit 0, and never reads its diff config); tsgit reads `:(exclude)m` (and `:!m`, `:^m`) as a literal, keeps `m` active and reads its diff config. `src/domain/pathspec` has no magic parser. Locus: `src/application/commands/internal/submodule-active.ts`.
  Not folded: adds feature behaviour.
  ```
  submodule.active = * and :(exclude)m, valueless [diff "x"] textconv
  git:   -fe8d13cb… m   exit 0
  tsgit: {"code":"CONFIG_MISSING_VALUE","key":"diff.x.textconv",…}
  ```

- **32.100** `status` reports a tracked file replaced by a nested repository as deleted where git reports a type change to a gitlink — git 2.56.1 porcelain v2 prints `1 .T SC.. 100644 100644 160000 … N` for a tracked file and `1 .A S... 000000 000000 160000 … N` for an intent-to-add one; tsgit reports `unstaged: 'deleted'` (`compare-working-tree-entry.ts` `directoryInPlace` reads as absent). Pre-existing on main. Locus: `src/application/primitives/compare-working-tree-entry.ts`.
  Not folded: out of scope.
  ```
  tracked N replaced by a repository:
  git:   1 .T SC.. 100644 100644 160000 587be6b4… 587be6b4… N
  tsgit: [{"path":"N","unstaged":"deleted","head":{…"100644"},"index":{…"100644"}}]   (main: same)
  ```

- **(core.commentChar)** Only part of what git comments with `core.commentChar` / `core.commentString` follows the key in tsgit. The sequencer's `strip` cleanup and the trailer block (`-x`, `%(trailers)`) read it. These keep `#`: the todo help, the ` # empty` mark, the squash template and the `strip` that removes its lines, the `# Conflicts:` block, and the cleanup of `--continue`. Under `;`, a user line that opens with `#` is therefore lost by a squash group. An empty value makes every git command die at its start; tsgit reads it as unset. Pinned against git 2.56.1: with `core.commentChar=';'`, `git rebase -i` writes the empty-by-origin mark as ` ; empty` and the help block with `;` (`; Rebase …`, `; Commands:`) in `rebase-merge/git-rebase-todo.backup`; tsgit `rebase.run({ interactive })` writes ` # empty` and `# Rebase …`. Locus: `src/domain/rebase/todo-help.ts`, `src/domain/rebase/squash-message.ts`, `conflictsHint` in `src/application/commands/internal/cherry-pick-state.ts`, `commitResolvedReplay` in `src/application/commands/internal/replay-sequence.ts`, `editorCleanup` in `src/application/commands/internal/commit-hooks.ts`. Not folded: templates and other commands. Edge: needs a non-default `core.commentChar`.

- **(remote)** `remoteAdd` refuses the fetch refspec `:` that git accepts — pinned against git 2.56.1: with `remote.x.fetch = :`, `git fetch x` exits 0, writes the remote HEAD to `FETCH_HEAD` and creates no tracking ref; tsgit `remoteAdd(ctx, { name: 'x', url, fetch: ':' })` throws `REFSPEC_INVALID { raw: ':', reason: 'destination must not be empty' }` and writes nothing. `git remote add` has no raw fetch-refspec option, so the input exists only on tsgit's surface. Whether tsgit `fetch` honours a git-written `:` was not probed. Locus: `parseRefspec` called from `remoteAdd` (`src/application/commands/remote.ts`). Not folded: out of scope. Edge: a fetch refspec few callers write.
  ```
  git config remote.x.fetch : ; git fetch x       # exit 0; FETCH_HEAD = remote HEAD; no refs written
  tsgit remoteAdd({ fetch: ':' })                 # REFSPEC_INVALID { raw: ':', reason: 'destination must not be empty' }
  ```

- **(merge --abort)** `merge --abort` and `cherry-pick --abort` refuse when our conflicted gitlink's directory holds files — pre-existing, pinned against git 2.56.1. Ours holds gitlink `f`, theirs a file `f`, and `f/` is a populated submodule. A populated submodule that is not in conflict aborts as in git (`src/application/commands/internal/reset-worktree.ts`). Not folded: out of scope.
  ```
  git merge --abort: rc=0, f/ kept    tsgit: WORKING_TREE_DIRTY {"untracked":["f"]}, merge still in progress
  ```

- **(merge -s resolve)** The `resolve` strategy content-merges what git's `merge-one-file` leaves alone — pre-existing, pinned against git 2.56.1. Two shapes: two symlinks, where git keeps our version and tsgit writes conflict markers into the symlink's target, and a gitlink against a file, where tsgit looks the gitlink's commit up as a blob. `-s octopus` with one head and the default strategy match (`src/application/commands/internal/octopus-merge.ts`, `octopus-entry.ts`). Not folded: out of scope.
  ```
  links b and c:    git rc=1, f -> b               tsgit: conflict, f -> '<<<<<<< HEAD…'
  gitlink and file: git rc=1, f at stages 2 and 3  tsgit: OBJECT_NOT_FOUND 2222222…
  ```

- **(merge -s resolve, octopus)** Both strategies refuse an edited hidden file the other side deletes, where git merges and leaves it untracked — pre-existing, pinned against git 2.56.1. Cone sparse on `b`, `sparse.expectFilesOutsideOfPatterns = true`, `a/f` re-created with an edit; theirs deletes `a/f`. A clean copy matches, and so does `-s octopus` with a single head (`src/application/commands/internal/octopus-merge.ts`). Not folded: out of scope.
  ```
  git merge -s resolve side, git merge third side: rc=0, status ?? a/
  tsgit: MERGE_STRATEGY_FAILED (resolve / octopus)
  ```

- **(merge, cherry-pick)** A clean change at a hand-set skip-worktree path drops the bit — pre-existing, pinned against git 2.56.1. No sparse checkout, `update-index --skip-worktree f`, `f` unedited; theirs changes `f`. A clean merge or pick, a pick that conflicts elsewhere, and a `reset --hard` to a commit that changes `f` all do it. The work tree matches (`src/application/primitives/apply-merge-to-worktree.ts`, `src/application/commands/reset.ts`). Sibling of 32.65. Not folded: out of scope.
  ```
  ls-files -t  git: S f    tsgit: H f
  ```

- **(checkout, merge)** Under `sparse.expectFilesOutsideOfPatterns`, a skip-worktree file inside the patterns that the target deletes is left untracked — pre-existing, pinned against git 2.56.1. Patterns hold `/d/f`, and `d/f` carries the bit by hand. git clears the bit and treats the file as present; tsgit leaves it alone (`src/application/primitives/materialize-tree.ts`, `src/application/commands/merge.ts`). On the refused merge git resets the edit to HEAD's bytes; tsgit keeps it. Not folded: out of scope.
  ```
  clean d/f,  checkout / merge: git rc=0, d/f deleted              tsgit: done, ?? d/f
  edited d/f, checkout:         git rc=1, d/f kept, S              tsgit: switched, ?? d/f
  edited d/f, merge:            git rc=2, d/f back to HEAD's, H    tsgit: merged, ?? d/f ('loc')
  ```

- **(merge, cherry-pick)** At a kept skip-worktree path, a user's file that git replaces stays — pre-existing, pinned against git 2.56.1. Modify/delete with `a/f` marked. (a) `a` is now an untracked file, whether the bit is hand-set or comes from sparse patterns: git deletes `a` and writes `a/f` (inside the patterns under `sparse.expectFilesOutsideOfPatterns`, only when `a` is ignored). (b) Inside the patterns under that option, `a/f` is edited and ignored: git overwrites it. Index and stop agree; tsgit's side keeps the user's bytes (`src/application/primitives/internal/left-alone.ts`). Not folded: needs its own decision.
  ```
  (a) git: rc=1, a/f='ours'   tsgit: conflict, a='mine'
  (b) git: rc=1, a/f='ours'   tsgit: conflict, a/f='edit'
  ```

- **(merge, cherry-pick)** With sparse checkout on, an untracked occupant outside the patterns is refused where git stops on the conflict — pre-existing, pinned against git 2.56.1. Three layouts: (a) ours deleted `d/f`, theirs changed it, and a file, a directory or a repository stands at `d/f`; (b) `a/f` is hidden and a file stands at `a`; (c) cherry-pick only, an untracked symlink stands at `a` over a distinct-types conflict at `a/f`. git overwrites the occupant in (a) and (c), and in (b) deletes `a` when `a/f` conflicts and keeps it when theirs only changed or deleted `a/f`. tsgit loses nothing (`src/application/primitives/find-would-overwrite.ts`). Siblings of 32.79 and 32.80. Not folded: needs its own decision.
  ```
  (a) git: rc=1, d/f at stages 1 and 3, holding theirs         tsgit: WORKING_TREE_DIRTY {"untracked":["d/f"]}
  (b) git: rc=1, a/f with markers | a='mine', b/f in conflict  tsgit: WORKING_TREE_DIRTY {"localChanges":["a/f"]}
  (c) git: rc=1, a/ holds f~HEAD                               tsgit: WORKING_TREE_DIRTY {"untracked":["a"]}
  ```

- **(merge)** `merge` refuses a changed path beyond a symlinked parent where git goes on — pre-existing, pinned against git 2.56.1. Skip-worktree `d/f` with `d` a symlink to a directory that holds `f/`, theirs deletes `d/f`; or gitlink `d/p` beyond an ignored symlink `d`, theirs a symlink at `d/p`. The pick of both shapes matches git (`src/application/primitives/find-would-overwrite.ts`, `src/application/commands/internal/merge-worktree-write.ts`). The converse of 32.23. Not folded: out of scope.
  ```
  skip-worktree d/f: git rc=0                                   tsgit: WORKING_TREE_DIRTY {"localChanges":["d/f"]}
  gitlink d/p:       git rc=1, d/p~HEAD and d/p~side unmerged   tsgit: WORKING_TREE_DIRTY {"localChanges":["d/p"]}
  ```

- **(cherry-pick)** An empty pick removes a newly hidden file but does not write the index — pre-existing, pinned against git 2.56.1. Non-cone patterns now exclude `d/2`, not yet re-applied; the pick turns out empty. Locus: `src/application/commands/cherry-pick.ts`. Not folded: out of scope.
  ```
  git:   rc=1   S d/2, clean status     tsgit: kind=empty   H d/2, status  D d/2
  ```

- **(commit)** Committing a stopped merge ignores `commit.cleanup` — pre-existing, pinned against git 2.56.1. `commit.cleanup = whitespace` or `verbatim`, message `#c\nm`, then `commit` or `merge --continue`. With a comment-only or empty message git commits and tsgit refuses `EMPTY_COMMIT_MESSAGE` (`src/application/commands/commit.ts`). Not folded: out of scope.
  ```
  git:   "#c\nm\n\n# Conflicts:\n#\tz\n#\n# It looks like you may be committing a merge.…"
  tsgit: "m\n"
  ```

- **(merge)** `merge` does not read `commit.cleanup` — pre-existing, pinned against git 2.56.1. git refuses a key with no value, or a word it does not know, before it merges or fast-forwards; tsgit merges. Under `scissors`, git opens the conflict block of `MERGE_MSG` with its cut line and tsgit does not. `merge.continue()` still commits the same message, but `git commit` run over tsgit's stop records the `# Conflicts:` lines. `cherry-pick`, `revert` and `rebase` write the cut line. Only the repository's own config counts here, for tsgit reads no global one. Locus: `writeStopState` in `src/application/commands/merge.ts`. Not folded: out of scope (R-1609).
  ```
  git init -q -b main; echo base >f; git add f; git commit -qm base
  git checkout -qb side; echo side >f; git commit -qam side
  git checkout -q main; echo ours >f; git commit -qam ours
  set commit.cleanup in .git/config; git merge side, or merge.run({ rev: 'side' })
    cleanup              git                                                              tsgit
    no value             rc=128 "missing value for 'commit.cleanup'"                      kind=conflict
    bogus                rc=128 "Invalid cleanup mode bogus"                              kind=conflict
    scissors, MERGE_MSG  "Merge branch 'side'\n\n# --- >8 ---…\n#\n# Conflicts:\n#\tf\n"  "Merge branch 'side'\n\n# Conflicts:\n#\tf\n"
  scissors; resolve f; git add f; GIT_EDITOR=true git commit
    over git's stop      "Merge branch 'side'\n"
    over tsgit's stop    "Merge branch 'side'\n\n# Conflicts:\n#\tf\n"
  ```

- **(rebase --continue)** A resolved stop is always cleaned as `strip`, whatever `commit.cleanup` says — pre-existing, pinned against git 2.56.1. Under `scissors` git keeps the lines that open with `#` and tsgit drops them, so the commit differs. Under `whitespace` and `verbatim` git also commits its own `# Conflicts:` block and editor help. Unset, `strip` and an unknown word match, and so does `cherry-pick --continue` in every mode. Only the repository's own config counts here, for tsgit reads no global one. Locus: `commitStoppedResolution` in `src/application/commands/rebase.ts`. Not folded: out of scope.
  ```
  git init -q -b main; git config commit.cleanup scissors; echo base >f; git add f; git commit -qm base
  git checkout -qb topic; echo P >f; printf 't\n\n#12 fix\n' | git commit -qa --cleanup=verbatim -F -
  git checkout -q main; echo o >f; git commit -qam ours; git checkout -q topic
  rebase onto main, stops; echo R >f; git add f; rebase --continue (GIT_EDITOR=true), or rebase.continue()
    git:   "t\n\n#12 fix\n"
    tsgit: "t\n"
  ```

- **(rebase, squash template)** The template of a `squash` group differs from git's after a message that ends in several line feeds, or that is blank — pre-existing, pinned against git 2.56.1. git keeps every trailing line feed and adds nothing for a blank message; tsgit keeps one line feed, and adds an empty line for a blank `squash` or a `#` line for a blank `fixup`. With `commit.cleanup` unset or `strip`, only `rebase-merge/message-squash`, its copies and the group's commit at a stop differ. The finished commit differs under `verbatim`, and under `scissors` or `whitespace` for a blank `fixup`. Locus: `normalise` and `blockFor` in `src/domain/rebase/squash-message.ts`. Not folded: out of scope.
  ```
  topic holds the messages below, each committed with --cleanup=verbatim --allow-empty-message, one new file each
  GIT_EDITOR=true git rebase -i main, or rebase.run({ upstream: 'main', interactive }); git's editor help left out
  commit.cleanup=verbatim; pick "one\n\n\n", squash "two\n\n\n"
    git:   "…1st commit message:\n\none\n\n\n\n# This is the commit message #2:\n\ntwo\n\n\n"
    tsgit: "…1st commit message:\n\none\n\n# This is the commit message #2:\n\ntwo\n"
  commit.cleanup=scissors; pick "one\n", fixup "\n\n", squash "three\n"
    git:   "…#2 will be skipped:\n\n# This is the commit message #3:\n\nthree\n"
    tsgit: "…#2 will be skipped:\n\n#\n\n# This is the commit message #3:\n\nthree\n"
  ```

- **(rebase, commit.cleanup)** The last `squash` of a group skips a last `commit.cleanup` word the sequencer does not know, where git's `commit` acts on it — pinned against git 2.56.1. An unknown word stops git's rebase; tsgit finishes it, under the mode before it or as `strip`. `default` after a known mode makes git strip; tsgit keeps the earlier mode. `default` alone matches. Locus: the `commit.cleanup` reader in `src/application/primitives/config-read.ts`, which keeps one mode for the sequencer and for `commit`. Not folded: out of scope.
  ```
  topic holds "one\n\n# h\n" then "two\n", committed with --cleanup=verbatim, one new file each
  GIT_EDITOR=true git rebase -i main, or rebase.run({ upstream: 'main', interactive }): pick one, squash two
  cleanup entries in .git/config   git                                          tsgit
  whitespace, then bogus           rc=1 "Invalid cleanup mode bogus", stopped   rebased, the whole template
  bogus                            rc=1 "Invalid cleanup mode bogus", stopped   rebased, "one\n\ntwo\n"
  whitespace, then default         rc=0 "one\n\ntwo\n"                          rebased, the whole template
  ```

- **(commit, rebase)** A message made only of `Signed-off-by:` lines is committed, where git refuses it as empty — pre-existing, pinned against git 2.56.1. git does not count sign-off lines as a message in `commit`, nor in the last `squash` of a group. `merge -m` with such a message commits in both. Locus: `sanitizeMessage` in `src/application/commands/internal/commit-message.ts` and `nonEmptyMessage` in `src/application/commands/internal/commit-hooks.ts`, which refuse only an empty text. Not folded: out of scope.
  ```
  git commit --allow-empty -m 'Signed-off-by: A <a@x>'
    git:   rc=1 "Aborting commit due to empty commit message."
    tsgit: commit({ message: 'Signed-off-by: A <a@x>', allowEmpty: true }) commits it
  rebase -i: pick "#a\n", squash "squash! x\n\nSigned-off-by: A <a@x>\n", GIT_EDITOR=true
    git:   rc=1 "Aborting commit due to empty commit message.", stopped
    tsgit: kind=rebased, "Signed-off-by: A <a@x>\n"
  ```

- **(rebase)** A blank `reword` or `squash` text is refused before the rebase starts, in every cleanup mode — pre-existing, pinned against git 2.56.1. Under `commit.cleanup = verbatim` git commits those bytes. In the other modes git refuses too, but only once it reaches the instruction, and leaves the rebase stopped there. Locus: `assertReword` in `src/application/commands/rebase.ts`. Not folded: out of scope.
  ```
  topic holds "one\n" then "two\n", one new file each; printf ' \n\n' >/tmp/text; git config commit.cleanup verbatim
  git:   GIT_EDITOR='cp /tmp/text' git rebase -i main, "pick one, squash two" or "pick one, reword two"
         rc=0, message " \n\n"
  tsgit: rebase.run({ upstream: 'main', interactive: [{ action: 'pick', oid: one }, { action: 'squash', oid: two, message: ' \n\n' }] })
         INVALID_OPTION "squash message must not be empty", no rebase started; the same for reword
  ```

- **(merge)** A clean merge with an empty message leaves no merge state — pre-existing, pinned against git 2.56.1. `merge -m ''`: both refuse. git has already staged the result; tsgit leaves the repository as it was (`src/application/commands/merge.ts`). Not folded: out of scope.
  ```
  git:   rc=1   MERGE_HEAD MERGE_MODE MERGE_MSG, A  t     tsgit: EMPTY_COMMIT_MESSAGE, clean status
  ```

- **(merge driver, Windows)** On Windows a merge driver's command line runs under `cmd.exe`, where git for Windows runs it under `sh`. The single-quoted `%P` / `%S` / `%X` / `%Y` are not quoted for `cmd.exe`, so `&` in a merged path splits the command, and a driver written for `sh` behaves differently. Not reproduced: it needs a windows-latest runner. Locus: `src/adapters/node/node-command-runner.ts`, `src/domain/attributes/driver-command.ts`. Not folded: needs a probe.
  ```
  proof (not run): on windows-latest, merge a file named 'a&echo PWNED' with a merge=custom driver logging %P, under git and tsgit
  expected: git: one argument, echo not run;  tsgit: the command splits at '&'
  ```

- **(merge and textconv drivers)** A merge driver or a textconv driver always receives `GIT_DIR`; git exports it only when the git directory is not the work tree's own `.git` — pinned against git 2.56.1, a driver logging `GIT_DIR`, default config. Results match. Locus: `src/application/primitives/run-merge-driver.ts` and `src/application/primitives/apply-textconv.ts` pass `env: { GIT_DIR: ctx.layout.gitDir }` unconditionally. Only a driver that reads `GIT_DIR`, or changes directory and then runs git, can tell. Not folded: out of scope.
  ```
  main worktree:    git GIT_DIR unset                               tsgit GIT_DIR=<repo>/.git
  linked worktree:  git GIT_DIR=<common>/.git/worktrees/linked      tsgit same
  core.worktree:    git GIT_DIR=<repo>/.git                         tsgit same
  textconv, main worktree:  git GIT_DIR unset                       tsgit GIT_DIR=<repo>/.git
  ```

- **(merge driver)** A merge driver that replaces its `%A` file with a directory leaves that `.merge_file_XXXXXX/` directory in git's work tree (`warning: unable to unlink`), where tsgit removes it — pinned against git 2.56.1. Both fail the merge the same way (git rc 2, tsgit `MERGE_STRATEGY_FAILED`), index and HEAD untouched. Locus: `src/application/primitives/run-merge-driver.ts`. Not folded: out of scope.

- **(diff textconv)** A textconv driver's input is staged under the git directory, so a diff on a repository whose `.git` is not writable refuses `PERMISSION_DENIED`, where git stages it under `$TMPDIR` and completes — pinned against git 2.56.1. The `FileSystem` port has no temp-directory capability. Locus: `src/application/primitives/apply-textconv.ts`. Not folded: needs its own decision.
  ```
  chmod a-w .git; diff.x.textconv='tr a-z A-Z <'
  git diff HEAD~1 HEAD    -> rc 0, -HELLO +WORLD
  tsgit diff HEAD~1 HEAD  -> PERMISSION_DENIED on <repo>/.git/git-blob-XXXXXX/f.txt
  ```

- **(diff textconv)** A textconv command always runs through `sh -c '<command> "$@"'`, where git execs a command holding no shell metacharacter directly — pinned against git 2.56.1. Only a command `sh` resolves but a direct exec cannot (a shell builtin such as `:`) differs; a script with no `#!` line runs through `sh` in both. Locus: `src/application/primitives/apply-textconv.ts`. Not folded: needs its own decision.

- **(cherry-pick, revert)** `--skip` writes no `reset: moving to <oid>` HEAD reflog line where git writes one before replaying the rest — pinned against git 2.56.1. At the filing bar, over the virtual-merge-base run's net-zero cap. Locus: `src/application/commands/cherry-pick.ts`, `src/application/commands/revert.ts`. Not folded: out of scope.

- **(revert)** `revert --continue` that commits a resolved stop of a `--no-commit` sequence, then applies the rest without committing, returns `{ kind: 'no-commit', sources }` without the commit it created; HEAD, index, `MERGE_MSG` and `REVERT_HEAD` match git — pinned against git 2.56.1. Locus: `src/application/commands/revert.ts`. Not folded: needs a probe.

- **(reset --hard, checkout -f)** A flagged (skip-worktree or assume-unchanged) entry the target replaces, whose work file cannot be `lstat`ed for any reason but `ENOENT` or `ENOTDIR`, makes the forced reset throw the I/O error where git refuses `Entry '<path>' not uptodate` — git treats every `lstat` failure but `ENOENT` as not up to date, tsgit rethrows it so the error stays visible; pinned against git 2.56.1 (`s/a` skip-worktree and edited, `chmod 000 s`, `reset --hard` to a commit changing `s/a`).
  ```
  git:   rc=128  error: Entry 's/a' not uptodate. Cannot merge.
  tsgit: PERMISSION_DENIED  path: <repo>/s/a
  ```

- **(merge)** A symlink renamed on one side, turned into a gitlink on the other, which also adds a symlink at the new path, stops on a distinct-types conflict where git aborts — pinned against git 2.56.1. Deliberate (R-1392): git dies on an assertion in `handle_content_merge`, so there is no outcome to copy.
  ```
  base: a -> target    ours: n -> target    theirs: a = gitlink, n -> other target
  git merge side: killed by a signal, index and work tree as they were, no MERGE_HEAD
  tsgit:          conflict distinct-types at n; stages 2 n~HEAD, 3 n~side
  ```

- **(merge)** When one side splits a file into several equally good new paths, the other side's edit can merge into another one than git picks — pre-existing, pinned against git 2.56.1, default config. At the filing bar, over the rename-against-type-change run's net-zero cap. Ours deletes `b` and adds two copies, identical or equally similar; theirs edits `b`. Both tools exit clean with different trees; against a deletion or a rename they stop on different paths. A tie goes to the first destination. git's ort reads a new directory after the paths beside it, and several of them in hash-map order (`collect_merge_info_callback` and `handle_deferred_entries` in `merge-ort.c`, read from the source); tsgit sorts destinations by path. Two copies at the top level match. Locus: `sideRenames` in `src/application/primitives/detect-merge-renames.ts:137`. Not folded: out of scope.
  ```
  F = 8 lines; base: b=F; theirs: b=F with line 4 edited (first three rows)
  ours: m=F, e/n=F                          git: edit in m      tsgit: edit in e/n   (both clean)
  ours: d/b=F, e/a=F                        git: edit in e/a    tsgit: edit in d/b   (both clean)
  ours: m=F line 2 edited, e/n=F line 7     git: edit in m      tsgit: edit in e/n   (both clean)
  base m=F; ours d/b=F, e/a=F; theirs m -> symlink
                                            git: modify/delete at e/a    tsgit: at d/b
  base d=F; ours c=F; theirs a/x=F, d/n=F
                                            git: rename/rename c, d/n    tsgit: c, a/x
  ```

- **(merge)** A directory rename moves an addition onto a file in a directory no side changed, and git drops that file's committed content; tsgit leaves both in place — pre-existing, pinned against git 2.56.1. It takes a second addition in the renamed directory (`d/b` below): without it, or when a side also changes `e/n/`, both tools keep both files. Locus: `inTheWay` in `src/domain/merge/directory-renames.ts:265`. Not folded: needs its own decision.
  ```
  base:   d/1=U d/2=V e/n/x=A
  ours:   base plus d/n/x=new, d/b=bb
  theirs: e/1=U e/2=V e/n/x=A
  git merge side:                        rc=1  e/n/x=new at stage 2 only; A is gone
  git, merge.directoryRenames=true:      rc=0  e/n/x=new; A is gone
  tsgit, both settings:                  d/n/x=new and e/n/x=A, both at stage 0
  ```

- **(stash)** `stash apply` runs over an intent-to-add entry where git refuses — pre-existing, pinned against git 2.56.1. At the filing bar, over the rename-against-type-change run's net-zero cap. One `git add -N` entry is enough, even at a path the stash does not touch. tsgit applies the stash, or stops on a conflict and replaces the entry with unmerged stages when the stash puts a file over the entry's directory. Some shapes match, such as an entry at a path the stash adds. tsgit writes the entry into our side's tree as an empty blob: `synthesizeTreeFromIndex` (`src/application/primitives/synthesize-tree-from-index.ts:96`) does not skip it, called from `src/application/commands/stash.ts:1441`. Same file as 32.8. Not folded: out of scope.
  ```
  base: a=1    stash: a=2    then: echo mine > u; git add -N u
  git stash apply: rc=128 "Your local changes to the following files would be overwritten by merge", a=1
  tsgit:           kind=applied, a=2
  base: q/f=F    HEAD: no q/f    stash: q=x    then: q/f=mine, git add -N q/f
  git stash apply: rc=128, index unchanged
  tsgit:           kind=conflict; q/f at stages 1 and 2, q~Stashed changes at stage 3
  ```

- **(merge, octopus)** An octopus merge refuses over an untracked file at a path our side let go, where git destroys the file — pre-existing, pinned against git 2.56.1. Ours deleted or renamed the path, and one head replaces it with a directory, or its directory with a file. tsgit loses nothing. An ignored file matches. Locus: `workTreeTakes` in `src/application/commands/internal/octopus-worktree.ts:37`. Sibling of 32.80. Not folded: needs its own decision.
  ```
  base: m=F    ours: no m    s1: m=F n1=x    s2: m/x=x    untracked: m=mine
  git merge s1 s2:                 rc=0, m/x=x; "mine" is gone
  tsgit merge.run({rev:[s1,s2]}):  MERGE_STRATEGY_FAILED {"strategy":"octopus"}; m=mine, HEAD unmoved
  base: q/f=F  ours: no q/f  s1: q/f=F n1=x  s2: q=x      untracked: q/f=mine
  git: rc=0, q=x; "mine" is gone   tsgit: MERGE_STRATEGY_FAILED; q/f=mine
  ```

- **(raw ref names, commands that write no ref)** On the files backend of a host whose file names cannot hold the byte, `rebase --abort` back to a packed branch whose name holds a byte that is not UTF-8, and `worktree add` of such a branch, succeed — pinned against git 2.56.1 on macOS, which cannot lock the ref file. git's `worktree add` fails. Its `rebase --abort` reports the error, exits 0 and leaves `HEAD` detached. No ref is written, and the branch keeps its value. The writes tsgit refuses there are in [R-1526](RULINGS.md). Not folded: on Linux, where the file system takes the name, git does the same as tsgit.
  ```
  packed-refs holds refs/heads/f\xe9
  git worktree add ../w $'f\xe9'            -> cannot lock ref: Illegal byte sequence; no worktree
  tsgit worktree.add on 'f\uDCE9'          -> worktree on refs/heads/f\xe9
  ```

- **(raw ref names, hook arguments)** A hook that receives a ref name holding a byte that is not UTF-8 gets U+FFFD in its arguments (`pre-rebase` and its upstream) — read from the code, not run. Node's `spawn` takes strings, so the byte cannot be passed. What a hook reads on its standard input keeps the byte. Locus: `src/adapters/node/node-hook-runner.ts`.

- **(raw paths, child processes)** Under a directory whose path holds a byte that is not UTF-8, no hook and no command starts, where git runs it — pinned against git 2.56.1 (Linux) for a `pre-commit` hook and a clean filter; the merge driver, the textconv and the signing program are read from the code. The path is the work tree, the git directory, the program itself or one of its arguments, such as `gpg.ssh.allowedSignersFile`: an ssh signature then reads as bad. A textconv command is one of those arguments, so one that holds such a byte does not start either. Node's `spawn` takes strings: it would run the child in, or with, the path named U+FFFD when one exists. A hook answers exit code 126 and a command 127, as one that failed. A filter or a merge driver whose configured command holds the byte does not start either — pinned against git 2.56.1 (Linux), which runs it: an optional filter then leaves the content as it is, and a merge driver leaves a conflict. It is judged before the placeholders are filled, so a label or a path that holds the byte still reaches a driver that starts, with U+FFFD in its place. Loci: `src/adapters/node/node-hook-runner.ts`, `src/adapters/node/node-command-runner.ts`, `src/application/primitives/internal/driver-command.ts`.
  ```
  worktree at ../w\xe9, a pre-commit hook:
    git commit      -> the hook runs, the commit is made
    tsgit commit    -> HOOK_FAILED {"hook":"pre-commit","exitCode":126}; no commit
  worktree at ../w\xe9, x.u = hello, filter.u.clean = tr a-z A-Z, not required:
    git add x.u     -> the blob holds HELLO
    tsgit add x.u   -> the blob holds hello
  ```

- **(ref names)** A ref name holding a bidirectional override character (U+202A to U+202E, U+2066 to U+2069) is not valid in tsgit, where git accepts it — pinned against git 2.56.1 with U+202E; the other code points are read from the code. The check is deliberate: such a character can disguise a name when it is displayed. `merge` answers `REF_NOT_FOUND`; names with `é` or `中` resolve. Locus: `throwIfBadChars` in `src/domain/refs/ref-validation.ts`, reached through `src/application/primitives/resolve-ref.ts`. Not folded: out of scope.
  ```
  git branch 'b-<U+202E>' side
  git merge 'b-<U+202E>'                  -> merges the branch
  tsgit merge.run({rev:'b-<U+202E>'})     -> REF_NOT_FOUND {"name":"b-<U+202E>"}
  ```

- **(diff, diffTrees)** Two paths that differ only in bytes that are not UTF-8 come back as the same path — pre-existing, pinned against git 2.56.1. The public result holds the decoded view, with U+FFFD for each such byte and no byte field beside it, so a caller cannot tell the two changes apart. `repo.diff` does the same. Same input as 32.28. Locus: `diffTrees` in `src/application/primitives/diff-trees.ts`. Not folded: out of scope.
  ```
  t1 = blob at <e9>, t2 = same blob at <e8>
  git diff-tree -r --name-status t1 t2:   A "\350"   D "\351"
  tsgit diffTrees(t1, t2):                add newPath U+FFFD, delete oldPath U+FFFD
  ```

- **(reflog)** After leading blank lines, `rebase` and `stash push` write an empty subject, pinned against git 2.56.1. Locus: `subjectLine` at the callers. Not folded: out of scope.
  ```
  message "\n\nlead\n"        git: "rebase (pick): lead"   tsgit: "rebase (pick): "
  ```

- **(reflog)** A reftable log entry with a time past 2^53 − 1, which git takes, makes tsgit refuse the logs of its whole table with `INVALID_REFTABLE`, and so every ref update — pinned against git 2.56.1. The files backend skips that entry alone. Below the filing bar: the time is 285 million years away. Locus: `readVarint` in `src/domain/refs/reftable/reftable-format.ts`.
  ```
  GIT_COMMITTER_DATE='@9007199254740993 +0000' git update-ref -m big refs/heads/side main
  git reflog show main: its entries      tsgit reflog main: INVALID_REFTABLE, varint-overflow
  ```

- **(rebase)** A todo line names a commit by the first line of its message, where git joins the lines of the first paragraph — pinned against git 2.56.1. It takes a subject that spans several lines. `done`, `git-rebase-todo` and its backup differ; the replay does not. Locus: `subjectLine` in `src/application/commands/rebase.ts`; `foldSubject` already gives git's form. Not folded: out of scope.
  ```
  message "line1\nline2"      git: pick <oid> # line1 line2      tsgit: pick <oid> # line1
  ```

- **(rebase)** A pick and an uninterrupted `fixup` group keep the leading blank lines of a message, where git drops them — pre-existing, pinned against git 2.56.1. It takes a commit whose raw message starts with a blank line; git's own `commit` cleans that away by default. A `squash` group matches, and so does a group reopened after a stop. Locus: `commitPick` and `meldHookInput` in `src/application/commands/rebase.ts`; `skipLeadingBlankLines` already does what git does. Not folded: out of scope.
  ```
  message "\n\nsubj\n"                 git         tsgit
  rebase main                          "subj\n"    "\n\nsubj\n"
  rebase -i: pick A, fixup B           "subj\n"    "\n\nsubj\n"
  rebase -i: pick A, squash B          "subj\n\nB\n" in both
  ```

- **(commit)** Message cleanup drops a form feed or a vertical tab at the end of a line, where git keeps it as text — pre-existing, pinned against git 2.56.1. Every `whitespace` or `strip` cleanup does it, `cherry-pick` with `-x` included; a plain pick with `commit.cleanup` unset keeps the byte. Locus: `trimLineEnd` in `src/domain/objects/commit-message.ts`; `isGitSpace` in `src/domain/pretty/ascii.ts` has git's set. Not folded: out of scope.
  ```
  commit message      git          tsgit
  "a\f"               "a\f\n"      "a\n"
  "a\v\n"             "a\v\n"      "a\n"
  "a\f\n\nb"          "a\f\n\nb\n" "a\n\nb\n"
  ```

- **(cherry-pick)** `--continue` of a `--no-commit` sequence that meets a held `index.lock` keeps the refused merge in `sequencer/todo`, where git has moved past it — pinned against git 2.56.1. Once the lock is gone, git's next `--continue` exits 0 without applying the clean commit; tsgit applies it. Locus: `applyNoCommit` in `src/application/commands/internal/replay-sequence.ts`, which takes the lock before the first replay. Not folded: out of scope.
  ```
  cherry-pick -n M c (stops on the merge M); touch .git/index.lock; --continue
    git:   rc=128, todo "pick <c>"                    lock removed, --continue: rc=0, nothing staged
    tsgit: RESOURCE_LOCKED, todo "pick <M>, pick <c>" lock removed, continue: no-commit, "A  z"
  ```

- **(commit, cherry-pick)** Moving the checked-out branch does not check `.git/HEAD.lock`, where git locks HEAD with the branch and refuses — pre-existing, pinned against git 2.56.1. Switching HEAD to a new branch already refuses. Locus: `src/application/primitives/update-ref.ts`. Not folded: out of scope.
  ```
  touch .git/HEAD.lock
  git cherry-pick side:   rc=1   "cannot lock ref 'HEAD'"      tsgit: kind=picked
  git commit -m q:        rc=128 "cannot lock ref 'HEAD'"      tsgit: commits
  ```

- **(rebase)** `rebase --rebase-merges` fails when the replayed range holds a root commit, where git recreates it as a root — pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the rebase-patch-file run. A branch that merged an unrelated history is enough, as is an orphan branch. tsgit writes the right todo, then looks `[new root]` up as a label, so `rebase.run({ upstream: 'main', rebaseMerges: true })` throws with HEAD detached on `main` and `rebase-merge/` present; `abort()` restores the branch. A plain `rebase` of both histories matches. Locus: `resetToLabel` in `src/application/commands/internal/rebase-merges-steps.ts:132`, which has no arm for the `[new root]` line that `src/domain/rebase/merges-script.ts` emits. Not folded: out of scope.
  ```
  main: base, m2    side: base, s1, merge of the unrelated root "lib root"    rebase --rebase-merges main, on side
    git:   rc=0; "Merge branch 'lib2'" over s1 (on m2) and "lib root", still a root; tree f g lib s
    tsgit: REF_NOT_FOUND "[new root]"; HEAD detached at m2; todo "label onto / reset [new root] / pick <lib root> / label lib2 / …"
  side: an orphan branch with one commit c
    git:   rc=0; c alone, a root
    tsgit: REF_NOT_FOUND "[new root]"
  ```

- **(rebase)** `REBASE_HEAD` stays after a rebase whose last line is a `fixup` following a resolved `squash` — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the rebase-patch-file run. The tree and message match, and a later `merge` runs. With `squash C` last both tools leave the ref; with `pick C` last neither does. Locus: `closeSquashGroup` in `src/application/commands/rebase.ts`, which looks for any `squash` in the group, including one that `continue()` has already committed. Not folded: out of scope.
  ```
  todo: edit A / squash B (conflicts) / fixup C; continue, resolve, continue
                   git                    tsgit
  REBASE_HEAD      absent                 the id of C
  HEAD message     "A\n\nB\n"             "A\n\nB\n"
  rebase-merge/    absent                 absent
  ```

- **(rebase)** A skipped `squash` leaves no `rebase-merge/current-fixups` at the next stop, where git leaves an empty file — pre-existing, pinned against git 2.56.1. The other file names in `rebase-merge/` match. Nothing depends on it in the shapes tried: each tool finishes the other's stop with the same history and tree, and a `fixup` or `squash` line after the stop gives the same commit in both. Locus: `skipMeldMember` in `src/application/commands/rebase.ts`. Not folded: out of scope.
  ```
  todo: edit A / squash B (conflicts) / edit C; continue, then skip; at the stop on C
    git:   current-fixups present, 0 bytes
    tsgit: current-fixups absent
  continue, by the same tool or by the other one: C / A / base, same tree
  ```

- **(range-diff)** `rangeDiff` ignores the `diff` attribute and the `diff.<driver>.binary` settings, so it reports a pair as `changed` where git reports it equal — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the rebase-patch-file run. git reduces a path marked `-diff` or `binary` to one `Binary files … differ` line, so two versions of a commit that differ only there are equal. A lock file marked `-diff` is the common case. A file binary by its content (a NUL byte) matches. Locus: two places. `hydrate` in `src/application/commands/range-diff.ts:88` asks for no attribute verdict, and `src/domain/range-diff/patch-text.ts:123` decides by content alone. Passing the verdict from the first place only changes nothing (tried). `docs/use/commands/range-diff.md` does not list the difference. Not folded: out of scope.
  ```
  branches A and B each add n over x, same message: "n1\n" on A, "n1\nn2\n" on B
  range-diff --creation-factor=100 x..A x..B            git   tsgit
    .gitattributes "* -diff"                            =     changed
    .gitattributes "* binary"                           =     changed
    .gitattributes "* diff=foo", diff.foo.binary=true   =     changed
    no attribute, diff.default.binary=true              =     changed
    no attribute, no setting                            !     changed
    n holds a NUL byte                                  =     unchanged
  ```

- **(commit encoding)** A commit's `encoding` label converts through the platform's WHATWG decoders, whose tables differ from git's `iconv` for some character sets — pinned against git 2.56.1 (macOS; the label with spaces on Linux too), each byte 80 to FF, double-byte character sets by sample. Locus: `src/domain/objects/charset.ts`. See [R-1503](RULINGS.md).

  | Charset | Difference |
  |---|---|
  | `windows-1250`, `-1251`, `-1252`, `-1253`, `-1255`, `-1257`, `-1258`, `-874` | 1 to 31 bytes, unassigned for the most part: git keeps the commit raw, WHATWG maps them |
  | `iso-8859-9`, `latin5`, `iso-8859-11`, `tis-620` | bytes 80–9F (and FF for Thai): control characters in git, symbols in WHATWG |
  | `shift_jis`, `euc-jp`, `euc-kr`, `big5` | a few punctuation signs; `shift_jis` `5c` is U+00A5 with macOS iconv; under `euc-jp` and `euc-kr` a lone byte 80–9F other than 8E and 8F (`83 65`) is a control character here where git keeps the commit raw, and so is the byte 80 under `big5` |
  | `gb2312` and its aliases | read as GBK: a pair outside GB 2312 (`83 65`) converts where git keeps the commit raw |
  | `cp850`, `cp437`, `iso-8859-16` on Node 22, and other labels the platform lacks | the text stays raw: `82` is written `c2 82` where git writes `c3 a9` |
  | a label with spaces around it (`encoding  Shift_JIS `) | the text stays raw on every host, as git with macOS iconv keeps it: `83 65` is written `c2 83 65`. git on Linux converts under it and writes `e3 83 86` |
  | a name the platform knows and macOS iconv refuses, among them `iso88592` to `iso885915`, `x-cp1250` to `x-cp1258`, `x-mac-roman`, `x-mac-cyrillic`, `koi`, `koi8_r`, `dos-874`, `logical`, `visual`, `chinese`, `gb_2312`, `x-gbk`, `x-x-big5`, `ksc5601`, `windows-949` | tsgit converts where git keeps the commit raw: `caf e9` under `x-cp1251` is written `caf d0 b9`, git writes `caf c3 a9`. Which names iconv refuses depends on the host; only macOS was measured |

  Not folded: shipping charset tables was refused.

- **(commit text in a name)** A `rebase --rebase-merges` label and the `<path>~<label>` a file/directory conflict moves a file to are built from the commit's well-formed text: a byte that is not UTF-8 is U+FFFD in the ref name, in the todo's `label`, `reset` and `merge` lines and in the moved path — pinned against git 2.56.1 on macOS, which stops at the name (`Illegal byte sequence`); a file system that accepts such a name was not measured. The todo's subjects, the conflict markers and the state files keep the byte. Locus: `src/domain/rebase/merges-script.ts`, `src/domain/merge/three-way-tree.ts`. See [R-1512](RULINGS.md). Not folded: the moved path is a work-tree entry name, which tsgit does not write raw (32.28 above).

- **(commit encoding, UTF-16)** A UTF-16 label on an ASCII commit: tsgit keeps the commit raw and the replay succeeds — pinned against git 2.56.1. git refuses at an even byte count (182 bytes: `unable to parse commit author`, a stop with an empty message and no author script) and replays at an odd one (183 bytes). Locus: `src/domain/objects/charset.ts`. See [R-1509](RULINGS.md). Not folded: replicating the refusal and its stop state was refused.

- **(signed tag, signature outside the message)** A hand-built tag whose header block holds a line that opens a signature, or that has no blank line before its signature: git looks for the signature in the whole tag, so it runs the verifier over the header lines and, on a merge, records the report and a `mergetag` header — pinned against git 2.56.1. tsgit looks for the signature in the message only. The first shape reads as an unsigned tag with one more header: no verifier runs and the merge records no report. The second depends on the armor. One with no empty line of its own, as ssh writes it, is refused with `INVALID_TAG`. One with an empty line after its opening line, as gpg writes it, ends the header block there: the tag reads as unsigned, the rest of the armor is its message, and a merge writes those lines uncommented. tsgit never reports a good signature here that git refuses, and `git tag -s` writes neither shape. Locus: `src/domain/objects/tag.ts`. Not folded: the headers of every tag would have to end at the signature, a change to how each tag parses and serialises back.

- **(signed tag, a header before the tagger)** A hand-built tag with a header line between `tag` and `tagger`, `gpgsig-sha256 a` or any other name: git still finds the tagger, so a merge runs the verifier and records its report — pinned against git 2.56.1. tsgit reads the tagger on the line after `tag` only: the tag reads as naming no tagger, and the merge notes `gpg verification failed.` with no verifier run. tsgit never reports a good signature here, and no git command writes this order. Locus: `src/domain/objects/tag.ts`. Not folded: which line names the tagger decides how every tag parses and serialises back.

- **(i18n.commitEncoding)** `i18n.commitEncoding` is read nowhere, so a commit is always written as UTF-8 with no `encoding` header — pre-existing, pinned against git 2.56.1. git converts a replayed message to that charset and adds the header. A plain `git commit` adds the header and keeps the bytes it was given. The commit id differs from git's; the text tsgit writes is valid UTF-8 and is not lost. Locus: `src/application/primitives/create-commit.ts`.
  ```
  git config i18n.commitEncoding ISO-8859-1
  cherry-pick of a UTF-8 commit, message "café"
    git:   encoding ISO-8859-1; message 63 61 66 e9 0a
    tsgit: no encoding header;  message 63 61 66 c3 a9 0a
  commit with the UTF-8 message "café"
    git:   encoding ISO-8859-1; message 63 61 66 c3 a9 0a
    tsgit: no encoding header;  message 63 61 66 c3 a9 0a
  ```
  Not folded: out of scope.

- **(identity, carriage return)** A carriage return inside an identity name or mail is refused with `INVALID_IDENTITY`, where git keeps it — pre-existing, pinned against git 2.56.1. git `fsck` accepts the commit. So `cherry-pick` of a commit git wrote with one refuses, and `commit` with such an author refuses. Locus: `CONTROL_CHARS` in `src/domain/objects/author-identity.ts`.
  ```
  git -c "user.name=$(printf 'a\rb')" commit --allow-empty -m x   -> author a\rb <u@x> …
  topic: a commit whose author is "a\rb <a@x>"; git fsck exits 0
  cherry-pick topic
    git:   exit 0, author a\rb <a@x>
    tsgit: threw {"code":"INVALID_IDENTITY","reason":"name contains forbidden control character"}
  ```
  Not folded: needs its own decision.

- **(identity line spacing)** A commit whose identity line is not in canonical form parses, but does not serialise back to its own bytes, so `primitives.writeObject` of the object that was read refuses with `OBJECT_HASH_MISMATCH` — pre-existing. An exception to [R-1501](RULINGS.md). Two forms were tried: two spaces before the date, which git 2.56.1 `fsck` accepts, and no space before the mail, which it reports as `missingSpaceBeforeEmail`. Both are hand-built. Locus: `parseIdentity` in `src/domain/objects/author-identity.ts`, which drops the spacing.
  ```
  commit with "author A <a@b>  1 +0000", stored with git hash-object -t commit -w --stdin
  writeObject(await readObject(id))
    threw {"code":"OBJECT_HASH_MISMATCH","expected":"f48fafeb…","actual":"f6af8fdf…"}
  same commit with one space: the id is kept
  ```
  Not folded: needs its own decision.

- **(header after gpgsig)** A commit that holds another extra header after `gpgsig` parses, but serialises back with `gpgsig` last, so `primitives.writeObject` of the object that was read refuses with `OBJECT_HASH_MISMATCH` — pre-existing. An exception to [R-1501](RULINGS.md). git 2.56.1 `hash-object` accepts the commit without `--literally`. The parsed commit holds `gpgSignature` apart from `extraHeaders`, so their order is lost. Locus: `parseOptionalHeaders` and `commitHeaderLines` in `src/domain/objects/commit.ts`.
  ```
  commit with "gpgsig SIG\nx-note v\n" after the committer line, stored with git hash-object -t commit -w --stdin
  writeObject(await readObject(id))
    threw {"code":"OBJECT_HASH_MISMATCH","expected":"3de7817e…","actual":"189897db…"}
  the same headers as "x-note v\ngpgsig SIG\n": the id is kept
  ```
  Not folded: needs its own decision.

- **(ssh signature, verify time)** An ssh signature is checked at the current time, where git checks it at the date the signed object names — pre-existing, pinned against git 2.56.1. It shows with an `allowedSignersFile` that holds `valid-before` or `valid-after`. Seen on a merge of a signed tag, whose message records the report. A key that has expired since loses its signer. A key that was not yet valid at the tag's date is given one. The first case also writes the time of the merge into the message, so the commit id changes from run to run. git passes `-O verify-time=<date>` to `find-principals`, `check-novalidate` and `verify`; tsgit never does. Locus: `verifyWithSsh` in `src/application/primitives/internal/verify-commit-signature.ts`.
  ```
  tag dated 2023-11-14, signed with an ssh key; git merge v
  signers file: t@x valid-before="20240101" ssh-ed25519 …
    git:   # Good "git" signature for t@x with ED25519 key …
    tsgit: # Good "git" signature with ED25519 key …
           # …: key has expired: verify time 2026-12-25T02:19:01 > valid-before 2024-01-01T00:00:00
           # No principal matched.
  signers file: t@x valid-after="20240101" ssh-ed25519 …
    git:   # Good "git" signature with ED25519 key …
           # …: key is not yet valid: verify time 2023-11-14T23:13:20 < valid-after 2024-01-01T00:00:00
           # No principal matched.
    tsgit: # Good "git" signature for t@x with ED25519 key …
  ```
  Not folded: adds feature behaviour.

- **(home directory in config paths)** A leading `~/` in a repository-local config pathname is not expanded when a repository is opened with `openRepository` — pre-existing, pinned against git 2.56.1. The layout it builds holds no home directory. So `core.hooksPath = ~/hooks` runs no hook and reports nothing, `core.excludesFile = ~/ign` is ignored, `fsck.skipList = ~/skip` refuses, and `gpg.ssh.allowedSignersFile = ~/allowed` loses the signer of a valid signature. Locus: `resolveNodeLayout` in `src/index.node.ts`, which never sets `homeDir`; `verifyWithSsh` in `src/application/primitives/internal/verify-commit-signature.ts`, which passes both `gpg.ssh` paths on unexpanded. Reading the global config (32.7) needs the same home directory.
  ```
  repository-local config, each key set to a literal ~/ path that exists
                                        git                                tsgit
  core.hooksPath, post-commit hook      ran                                did not run, no error
  core.excludesFile holding "zz"        zz ignored                         zz untracked
  fsck.skipList                         exit 0                             FSCK_SKIP_LIST_UNREADABLE
  gpg.ssh.allowedSignersFile,           Good "git" signature for t@x       Good "git" signature with …
    merge of an ssh-signed tag                                             No principal matched.
  ```
  Not folded: needs its own decision; over the net-zero cap of [R-1170](RULINGS.md).

- **(gpg.ssh.revocationFile missing)** A `gpg.ssh.revocationFile` that names a missing file fails every ssh signature, where git leaves the option out — pre-existing, pinned against git 2.56.1. tsgit adds `-r <file>` whenever the key is set, and `ssh-keygen` refuses. No bad signature is reported as good. Locus: `sshVerifyArgs` in `src/application/primitives/internal/verify-commit-signature.ts`.
  ```
  gpg.ssh.allowedSignersFile lists the signer; gpg.ssh.revocationFile=<d>/missing; merge of an ssh-signed tag
    git:   # Good "git" signature for t@x with ED25519 key …
    tsgit: # Could not verify signature.
  ```
  Not folded: adds feature behaviour.

- **(merge of a tag with an empty message)** `MERGE_MSG` holds a blank line after the title, where git writes the title alone — pre-existing, pinned against git 2.56.1. `git tag -a -m ""` writes such a tag. It shows with `commit: false` and at a conflict stop. The commit message is the same in both tools. Locus: `formatTagMessages` in `src/domain/merge/merge-signatures.ts`, which adds its line feed before an empty body.
  ```
  git tag -a -m "" empty topic
  merge --no-commit empty, .git/MERGE_MSG     git: "Merge tag 'empty'\n"
                                              tsgit: "Merge tag 'empty'\n\n"
  merge empty, conflict in a, .git/MERGE_MSG  git: "Merge tag 'empty'\n\n# Conflicts:\n#\ta\n"
                                              tsgit: "Merge tag 'empty'\n\n\n# Conflicts:\n#\ta\n"
  merge empty, the commit message             both: "Merge tag 'empty'\n"
  ```
  Not folded: out of scope.

- **(tag with no blank line)** A tag that ends at its tagger line, with no blank line and no message, is refused with `INVALID_TAG` — pre-existing, pinned against git 2.56.1. git `mktag` writes it, `fsck` accepts it and `merge` merges it. `git tag` never writes this form. Locus: `parseTagContent` in `src/domain/objects/tag.ts`; the final line feed is read as one more, empty, header line. The commit parser already handles this (`withoutFinalNewline` in `src/domain/objects/commit.ts`).
  ```
  printf 'object <id>\ntype commit\ntag t\ntagger T <t@x> 1700000000 +0000\n' | git mktag   -> exit 0
  merge t
    git:   exit 0, message "Merge tag 't'\n"
    tsgit: threw {"code":"INVALID_TAG","reason":"unexpected continuation line without preceding header"}
  ```
  Not folded: needs its own decision (a tag must still serialise back to its own bytes).

- **(tag reflog)** The reflog entry of a created or forced tag reads `tag: <name>`, where git writes `tag: tagging <abbrev> (<what>)` — pre-existing, pinned against git 2.56.1. `<what>` is the subject and date of a commit, else the kind of object. An annotated tag names the object it tags, not the tag object. The id follows `core.abbrev`, and `GIT_REFLOG_ACTION` replaces `tag: tagging <abbrev>`. git logs a tag only with `core.logAllRefUpdates=always` or when the tag already has a log; tsgit has the same rule. Locus: `tagCreate` in `src/application/commands/tag.ts`.
  ```
  core.logAllRefUpdates=always; last field of .git/logs/refs/tags/<name>
                                git                                             tsgit
  tag of a commit               tag: tagging e832c48 (three, 2023-11-14)        tag: c1
  annotated, of a commit        tag: tagging e832c48 (three, 2023-11-14)        tag: an
  lightweight, of a tag         tag: tagging 0a72271 (other tag object)         tag: tt
  annotated, of a tag           tag: tagging 0a72271 (other tag object)         tag: ann2
  tag of a tree                 tag: tagging fd43cc8 (tree object)              tag: tr
  tag of a blob                 tag: tagging d00491f (blob object)              tag: bl
  forced onto a blob            tag: tagging d00491f (blob object)              tag: c1
  core.abbrev=12                tag: tagging e832c486d55d (three, 2023-11-14)   not run
  key unset or true             no log                                          no log
  key unset, log made by git tag --create-reflog, then forced onto a tag
                                tag: tagging 0a72271 (other tag object)         tag: cr
  ```
  Not folded: out of scope.

- **(reftable.blockSize)** `reftable.blockSize` is never read: tsgit always writes 4,096-byte blocks — pre-existing, pinned against git 2.56.1. A compaction by tsgit also rewrites a table git wrote at the configured size. git reads the result and its `fsck` is clean. git cuts a reflog message at half the block size, so a long message keeps more bytes than git's (see [R-1520](RULINGS.md)). `reftable.restartInterval`, `reftable.indexObjects`, `reftable.geometricFactor` and `reftable.lockTimeout` are not read either (from code, not run). Locus: `writeOptionsFor` in `src/application/primitives/reftable-transaction.ts`.
  ```
  reftable.blockSize=1024; bytes 5 to 7 of the table .git/reftable/tables.list names
    git commit                                  000400
    tsgit commit                                001000
    git commit, then a tsgit commit             000400, then 001000
  then a commit with a 3,000-byte subject; longest message of git log -g --format=%gs
    git: 512    tsgit: 2048
  ```
  Not folded: out of scope.

- **(fetch)** A fetch with `prune: true` logs the action without the flag, where git copies its command line — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the raw-ref-name-bytes run. git's text depends on how each flag was typed, which structured options do not hold. With `fetch.prune=true` both log `fetch origin`. Locus: `fetchArgvAction` in `src/application/commands/fetch.ts`. Not folded: needs its own decision.
  ```
  git reflog show refs/remotes/origin/main -1, after the remote moved
  git fetch --prune origin                          fetch --prune origin: fast-forward
  git fetch -q --prune origin                       fetch -q --prune origin: fast-forward
  tsgit fetch, remote "origin", prune true          fetch origin: fast-forward
  ```

- **(submodule, `core.worktree`)** `submodule.deinit` and `rm` go on over a submodule whose repository records another directory in `core.worktree`, where git 2.56.1 refuses with exit 128 and exit 1. Locus: `src/application/commands/internal/submodule-deinit.ts`, `src/application/commands/internal/submodule-absorb.ts`. Not folded: out of scope.
  ```
  submodule update --init; git config -f .git/modules/a/config core.worktree ../../../elsewhere (a directory that exists)
  git rm a                  exit 1              tsgit rm            removes a
  git submodule deinit a    exit 128            tsgit deinit        empties a
  ```

- **(submodule add, reflog)** `submodule.add` with `branch`, over a branch that is there already, does not write git's `branch: Reset to origin/<branch>` line — pinned against git 2.56.1. The branch of the remote's `HEAD` is one, for the clone makes it. Locus: `checkoutTrackingBranch` in `src/application/commands/internal/submodule-add.ts`. Not folded: out of scope.
  ```
  submodule add -b main <url> a; the module's reflogs
                          git                              tsgit
  logs/HEAD               clone, Reset, checkout           clone, checkout
  logs/refs/heads/main    clone                            clone, "branch: Created from origin/main"
  ```

- **(`core.sharedRepository`)** `core.sharedRepository` is read nowhere, so a new config file gets the mode of any new file, 644 under a umask of 022, where git gives 664 — pre-existing, pinned against git 2.56.1 (macOS). A config file that is rewritten keeps its mode. Locus: `modeToKeep` in `src/application/primitives/internal/config-lock.ts`. Not folded: it takes a mechanism for every file the library creates, not for the config alone.
  ```
  git config core.sharedRepository group; umask 022
  git sparse-checkout set --cone b          .git/config.worktree   664
  tsgit sparseCheckout.set                  .git/config.worktree   644
  ```

- **(config, global and system files)** With the Node adapter the global and system config files are past its roots: a write there throws `PERMISSION_DENIED` and a read answers empty, with or without a scope named, so `core.configLockTimeout` set there has no effect — pre-existing, pinned against git 2.56.1 (the global file; the system file from code, not run). At the filing bar, over the net-zero cap (R-1170) of the config-lock run. Locus: `resolveConfigScopePath` and `scopeFileMtimeKey` in `src/application/primitives/config-scoped-read.ts` and the root check of `src/adapters/node/node-file-system.ts`. 32.7 needs the same reader past the roots: weigh this row at its design. Not folded: it changes what the adapter may reach.
  ```
  the global file holds [a] b = 1
                                            git                          tsgit
  config.get a.b, global scope              1                            no value
  config.set a.c 2, global scope            written                      PERMISSION_DENIED

  the global file holds [user] name = N
  config.get user.name, no scope            N                            no value

  the global file holds [core] configLockTimeout = abc
  config a.b 1                              exit 128, bad numeric value  written
  ```

- **(config, old-style section headers)** A write to a key whose subsection has an upper-case letter does not go into an old-style `[a.b]` section, where git's does — pre-existing, pinned against git 2.56.1. git compares such a header without case when it looks for the place of a write, and with case when it reads. So it writes a value it cannot read back. tsgit adds a `[a "B"]` section, and the value reads back in both tools. Locus: `matchesTarget` in `src/application/primitives/update-config.ts`. Not folded: git's result loses the value.
  ```
  config holds "[A.B]"; set a.B.k v
                          git                                   tsgit
  config                  [A.B] / k = v                         [A.B] / [a "B"] / k = v
  get a.B.k               no value                              v
  ```

- **(config, a byte order mark alone)** Several writes in one call over a config that holds a byte order mark and nothing else write nothing, where git writes the first — pre-existing, pinned against git 2.56.1. The first entry goes in front of the mark, so the second write cannot parse the text. Both tools refuse on line 3. git leaves a file that no command can read; tsgit leaves it as it was. Locus: `foldOperations` in `src/application/primitives/update-config.ts`. Not folded: git's result breaks the repository.
  ```
  .git/config is EF BB BF; remote add origin /x
  git     exit 128, bad config line 3       [remote "origin"] / url = /x / EF BB BF
  tsgit   CONFIG_PARSE_ERROR, line 3        EF BB BF
  ```

- **(ref names too long for a path)** `clone`, `packRefs`, `push` and `fetch` throw `PATH_TOO_LONG` on a valid ref name the file system cannot hold, where git keeps it in `packed-refs` and pushes it — pre-existing, pinned against git 2.56.1 (macOS). It takes a component of about 255 bytes, on a reftable remote or already packed. `clone` leaves no repository; `packRefs` packs nothing. git's push fails to write the tracking ref, says so, and exits 0. Both tools refuse the fetch, but tsgit has already moved the tracking refs before the long one, where git moves none. Locus: `applyRefUpdates` and `packRefs` in `src/application/primitives/ref-store.ts`, where `importPacked` does what git's clone does for raw names; `src/application/commands/push.ts`. Not folded: out of scope.
  ```
  L = refs/heads/ followed by 300 x
  L on a reftable remote:       git clone --ref-format=files   exit 0, the tracking ref is packed
                                tsgit clone                    PATH_TOO_LONG, no repository
  L packed, one loose branch:   git pack-refs --all --prune    exit 0, the loose branch is packed
                                tsgit packRefs                 PATH_TOO_LONG, the loose branch stays
  L packed only:                git push o L:L                 exit 0, the remote holds L
                                tsgit push                     PATH_TOO_LONG, the remote holds nothing
  L and main moved on a remote: git fetch                      exit 255, origin/main unmoved
                                tsgit fetch                    PATH_TOO_LONG, origin/main moved
  ```

- **(describe, name-rev, symbolic refs)** `describe({ all: true })` and `nameRev` skip symbolic refs, where git names a commit by one — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the raw-ref-name-bytes run. A clone whose local branch is behind `origin/main` is enough. Locus: the checks for a direct ref in `src/application/commands/describe.ts` and `src/application/commands/name-rev.ts`. Not folded: out of scope.
  ```
  git clone; one more commit on the remote; git fetch; asked for origin/main
  git describe --all    remotes/origin/HEAD                tsgit describe    remotes/origin/main
  git name-rev          origin/main remotes/origin/HEAD    tsgit nameRev     refs/remotes/origin/main
  ```

- **(.gitattributes quoting)** A quoted pattern with an octal escape, a quoted pattern git finds malformed, and a line of more than 2,048 bytes are read otherwise than git — pre-existing, pinned against git 2.56.1. The octal form is how git prints a name that is not ASCII, so a pattern copied from its output matches nothing. For a malformed quote git takes the first word as it stands, quote included; tsgit takes what it could unquote. Locus: `parseQuoted` and `unescapeQuotedChar` in `src/domain/attributes/parse-gitattributes.ts`. Not folded: out of scope.
  ```
  .gitattributes line            git check-attr -a                 tsgit rule
  "\146" foo                     f: foo: set                       pattern 146, no match on f
  "caf\303\251" foo              the accented name: foo: set       pattern caf303251, no match on it
  "a\qb" foo                     aqb: nothing                      pattern aqb, matches aqb
  "f foo       (no close)        the file named "f: foo: set       pattern 'f foo', no attribute
  f foo aaa…   (2,060 bytes)     nothing, warns on the length      pattern f, foo and aaa… set
  ```

- **(ref transactions, held lock)** When the lock of a ref to delete is held, the refs to set are already written, where git writes none — pre-existing, pinned against git 2.56.1. A batch that mixes both is internal: no command sends one. `remote.rename` is the public form: it creates the new tracking refs, then deletes the old ones in a second transaction, so a held lock leaves both sets and loses nothing. At the filing bar, over the net-zero cap (R-1170) of the raw-ref-name-bytes run. Locus: `applyRefUpdates` in `src/application/primitives/ref-store.ts`; `renameTrackingRefs` in `src/application/commands/remote.ts`. Not folded: out of scope.
  ```
  refs/remotes/o/b.lock held; rename the remote o to n
  git remote rename       exit 128 "cannot lock ref 'refs/remotes/o/b'"    o/a, o/b
  tsgit remote.rename     REF_LOCKED refs/remotes/o/b                      n/a, n/b, o/a, o/b

  refs/heads/x/y.lock held; set refs/tags/z/a, delete refs/heads/x/y
  git update-ref --stdin  exit 128 "cannot lock ref 'refs/heads/x/y'"      refs/tags/z/a at its old id
  tsgit applyRefUpdates   REF_LOCKED refs/heads/x/y                        refs/tags/z/a at the new id
  ```

- **(init, clone, submodule update)** The config of a new repository that is not bare has no `core.logallrefupdates`, where git writes `true` — pre-existing, pinned against git 2.56.1. The default is the same, so it shows only when a wider config sets it to `false`: git's own repository still logs, one made by tsgit does not. Locus: `coreBlock` in `src/application/commands/internal/bootstrap.ts`, which 32.123 changes.
  ```
  submodule update --init; git config -f .git/modules/sp/config core.logallrefupdates
    git: exit 0, true        tsgit: exit 1, no value
  init; one commit; global config core.logAllRefUpdates=false; git branch nb
    made by git init:    .git/logs/refs/heads/nb exists
    made by tsgit init:  no such file
  ```
  Not folded: out of scope.

- **(raw remote paths, ssh)** A remote path that holds a byte that is not UTF-8 reaches ssh with U+FFFD in its place, where git passes the byte — pre-existing, pinned against git 2.56.1. The `ssh://` form also percent-encodes it (32.124). Node's `spawn` takes strings, so the byte cannot be passed as it is. Loci: `parseSshUrlForm` in `src/application/commands/internal/remote-url.ts`, `src/adapters/node/node-ssh-transport.ts`.
  ```
  core.sshCommand = a script that writes each argument to a file; fetch; last argument
  url                 git                              tsgit
  ssh://h/srv/f\xe9   git-upload-pack '/srv/f\xe9'     git-upload-pack '/srv/f%EF%BF%BD'
  h:/srv/f\xe9        git-upload-pack '/srv/f\xe9'     git-upload-pack '/srv/f\xef\xbf\xbd'
  ```
  Not folded: out of scope.

- **(sparse-checkout)** `sparseCheckout.set` and `add` refuse a pattern file that is a symbolic link, where git writes through it — pinned against git 2.56.1 (POSIX). tsgit throws `PERMISSION_DENIED` on the link and leaves the work tree, the index and the file as they are; `set` has already recorded its mode, as git has when it refuses. Before this change it threw the same once the ignored files outside the cone were gone. Reads go through the link in both tools. The file system port has no physical path resolution, and a target resolved as text can name another file of the git directory. Locus: `refuseLinked` in `src/application/primitives/write-sparse-checkout.ts`.
  ```
  cone on d, ignored e/keep.log, .git/info/sparse-checkout -> ../shared
  git sparse-checkout set d     exit 0, .git/shared written, the link stays, e/keep.log gone
  tsgit sparseCheckout.set      PERMISSION_DENIED .git/info/sparse-checkout, all kept

  .git/info -> deep/info, .git/info/sparse-checkout -> ../HEAD
  git sparse-checkout set d     exit 0, .git/deep/HEAD written; as text the link names .git/HEAD
  tsgit sparseCheckout.set      PERMISSION_DENIED .git/info/sparse-checkout, all kept

  .git/info/sparse-checkout -> ../absent/pat
  git sparse-checkout set d     exit 128 "Unable to create '…/sparse-checkout.lock'", all kept
  tsgit sparseCheckout.set      PERMISSION_DENIED .git/info/sparse-checkout, all kept
  ```
  Not folded: needs a physical path resolution in the file system port.

- **(sparse-checkout, non-cone arguments)** Non-cone `sparseCheckout.set` and `add` apply the text they are about to write, read back as a pattern file, where git applies the arguments it holds in memory — pre-existing, pinned against git 2.56.1. The two differ for an argument that starts with `#`, one that ends in a space, and, on `add`, a line of the file that ends in CR and spaces, or in two CRs. Both tools write the same file, and git's own next `reapply` gives tsgit's result. With `#h` as the only argument tsgit removes every tracked file. Written `\#h` it is the same pattern in both. Locus: `nonConePatterns` and `extendedPatterns` in `src/application/commands/sparse-checkout.ts`. Not folded: out of scope.
  ```
  tracked #h/f, é/f, t; set --no-cone '#h' 'é/ '
                          disk after set    disk after git sparse-checkout reapply
  git                     #h/f              é/f
  tsgit                   é/f               é/f

  tracked d/f, e/f, t; info/sparse-checkout '/*\n!/*/\n/d/\r \n'; add e
                          disk after add    disk after git sparse-checkout reapply
  git                     e/f t             d/f e/f t
  tsgit                   d/f e/f t         d/f e/f t

  the same with '/*\n!/*/\n/d/\r\r\n'
  ```

- **(sparse-checkout, large cone)** `sparseCheckout.set` can write a pattern file larger than the 1,048,576 bytes tsgit reads, and `reapply`, `list` and `checkout` then refuse it — pre-existing, pinned against git 2.56.1, which has no such limit. `status` still works, and git reads the file. A `set` with fewer directories gets out of it. Locus: `MAX_SPARSE_PATTERN_FILE_BYTES` in `src/application/primitives/read-sparse-checkout.ts`; `src/application/primitives/write-sparse-checkout.ts` has no such check. Not folded: out of scope.
  ```
  tracked d/f; set of d and 5,200 names of 204 characters, cone: a file of 1,076,412 bytes
  tsgit sparseCheckout.set         ok
  tsgit sparseCheckout.reapply     SPARSE_PATTERN_FILE_TOO_LARGE { size: 1076412, limit: 1048576 }
  tsgit checkout                   the same
  git sparse-checkout reapply      exit 0
  ```

- **(sparse-checkout, dirty file outside the cone)** A dirty file kept outside a narrowed cone stops the clean-up of the directories beside it, which hold only ignored files — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the sparse-checkout-argument-checks run. git removes those directories; tsgit keeps them, and does not name them in its result. Nothing is lost. With no dirty file the two agree. tsgit asks only about the highest directory outside the cone, and drops it when one entry under it is not skip-worktree; git goes down to each directory whose entries all are. Locus: `candidateDirectories` and `highestOutsideCone` in `src/application/commands/internal/apply-sparse-checkout.ts`. Not folded: out of scope.
  ```
  tracked .gitignore (*.log), d/f, a/b/f, a/bb/f; ignored a/bb/k.log; cone d a; a/b/f edited
  sparse-checkout set --cone d; the disk
    git    .gitignore a/b/f d/f
    tsgit  .gitignore a/b/f a/bb/k.log d/f     { cone: true, materialized: 0, removed: 1, retained: ["a/b/f"] }
  ```

- **(reset --hard, merge --abort, checkout -f)** A conflicted file outside the cone is marked skip-worktree and taken off the disk, where git writes it and leaves it in the index as a normal entry — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the sparse-checkout-argument-checks run. A merge that conflicts outside the cone is enough, by git or by tsgit. No content is lost, and `status` is clean in both; the next `sparse-checkout reapply` of git gives tsgit's state. Loci: `src/application/commands/reset.ts`, `src/application/commands/internal/reset-worktree.ts` and `src/application/commands/checkout.ts`, through `materializeTreeJudging` in `src/application/primitives/materialize-tree.ts`. Not folded: out of scope.
  ```
  tracked d/f, e/f, e/z; cone d; a merge that conflicts on e/f; git ls-files -t, and the disk
                               git                                tsgit
  before                       H d/f  M e/f x3  S e/z; d/f e/f    the same
  reset --hard                 H d/f  H e/f  S e/z; d/f e/f       H d/f  S e/f  S e/z; d/f
  merge --abort                H d/f  H e/f  S e/z; d/f e/f       H d/f  S e/f  S e/z; d/f
  checkout -f HEAD             H d/f  H e/f  S e/z; d/f e/f       H d/f  S e/f  S e/z; d/f
  ```

- **(stash apply, merge)** With an edited pattern file that was not applied, `stash apply --index` removes an untracked file outside the patterns that git leaves — pre-existing, pinned against git 2.56.1. A refused `merge` over staged removals runs the same step to put the tree back. The file must hold the bytes HEAD has at that path; an edited one is kept by both. git finds it not up to date, warns and leaves it; tsgit compares its content and removes it. git writes the edited patterns to the work tree in that refused merge as tsgit does; that part is not a divergence. In the second case below git also leaves `a/k` unwritten under an `H` entry; tsgit writes it. Locus: `applyStashCommit` in `src/application/commands/stash.ts`, through `src/application/primitives/apply-merge-to-worktree.ts`. Not folded: out of scope.
  ```
  tracked a/f, a/k, b/f, b/k, b/c/f, b/c/k, t; cone b; b/c/k and a/k removed from the index only
  the pattern file edited to '/*\n!/*/\n/a/\n', not applied; a merge refused for the two staged removals
    git    exit 2; disk: a/f b/c/k t; "not up to date and were left despite sparse patterns: b/c/k"
    tsgit  WORKING_TREE_DIRTY ["a/k","b/c/k"]; disk: a/f t
    index in both: H a/f  S b/c/f  S b/f  S b/k  H t
  controls, the same in both tools: b/c/k edited first; b/c/k alone removed; the pattern file not edited

  the entry a/f removed in place of a/k
    git    disk: b/c/k t; index H a/k, no file a/k
    tsgit  disk: a/k t;   index H a/k
  ```

- **(checkout, edited cone file)** After an edit of the cone file that was not applied, a `checkout` to a branch that adds a file writes a re-included file git leaves unwritten — pre-existing, pinned against git 2.56.1. git keeps the index entry without its file, so its own `status` shows a deletion it made itself; tsgit's tree is clean. It takes a cone file with a parent block, `/p/` and `!/p/*/`, over a directory two levels down. Locus: `src/application/commands/checkout.ts`. Not folded: out of scope.
  ```
  b, p/q and p/q/r/s hold f, g and k; the branch side changes each g and adds a file n in each
  '/*\n!/*/\n/b/\n' applied, then the file edited to '/*\n!/*/\n/p/\n!/p/*/\n/p/q/\n'; checkout side
    git    exit 0; git status --porcelain: " D p/q/r/s/f", " D p/q/r/s/k"
    tsgit  ok;     git status --porcelain: nothing; the index is the same
  controls, the same in both tools: side adds no file; no tracked file right under p/q
  ```

- **(sparse-checkout, a directory as the pattern file)** With a directory, or a link to one, at `info/sparse-checkout`, `sparseCheckout.reapply` and `list` throw `PERMISSION_DENIED`, where git reads it as an absent file — pre-existing, pinned against git 2.56.1. tsgit leaves the work tree and the index as they are. An absent file agrees in both tools. The adapter gives the same code for a file it may not read, so the two cannot be told apart. Locus: `src/application/primitives/read-sparse-checkout.ts`. Not folded: needs its own decision.
  ```
  tracked d/f, e/f, h/f; cone d e; info/sparse-checkout -> ../dd, a directory
  git sparse-checkout reapply      exit 0; index S d/f  S e/f  S h/f
  git sparse-checkout list         exit 0, "warning: this worktree is not sparse (sparse-checkout file may not exist)"
  tsgit reapply, and list          PERMISSION_DENIED info/sparse-checkout; index H d/f  H e/f  S h/f
  ```
- **(rm, bare repository)** `rm` with `cached` refuses a repository that has no work tree, where git removes the entry — pre-existing, pinned against git 2.56.1. It takes an index in a bare repository: `core.bare = true` set on a normal one, or `read-tree` run in a bare one. `clone --bare` makes no index, and there git refuses too. Without `cached` both tools refuse. In a linked worktree of a repository marked bare the two agree. tsgit throws before the lock, and the index stays as it was. Locus: the `requireWorkTree` call of `rm` in `src/application/commands/rm.ts`. Not folded: adds feature behaviour.
  ```
  tracked t, u; core.bare=true, or a bare clone after git read-tree HEAD
  git rm --cached t                exit 0; index: u
  git rm t                         exit 128 "fatal: this operation must be run in a work tree"
  tsgit rm(['t'], { cached })      WORK_TREE_REQUIRED { operation: 'rm' }; index: t u
  ```
- **(index, symbolic link)** An index write replaces a symbolic link at `.git/index`, where git writes through it — pre-existing, pinned against git 2.56.1 (POSIX). Every command that writes the index does it, `status` included when it refreshes. The index left in the link's place is right, so the repository loses nothing; the target keeps the old index, and another reader of that file sees the old entries. `init`, `clone`, `worktree add` and `submodule add` never make such a link. Before a dangling link `add` throws `FILE_NOT_FOUND` once the blob is written, and leaves the link and no lock; git creates the target when its directory exists. The file system port has no physical path resolution. Loci: `publishLock` in `src/application/primitives/internal/index-lock.ts`, `readPreviousIndex` in `src/application/primitives/internal/smudge-racily-clean.ts`. Not folded: out of scope.
  ```
  tracked t, an untracked n; .git/index -> real; add n
                   at .git/index       .git/real
  git              link, n t           n t
  tsgit            file, n t           t
  the same for a link to deep/real, and for an absolute one to a file outside .git

  .git/index -> real, .git/real absent; add n
  git              exit 0; link; .git/real: n
  tsgit            FILE_NOT_FOUND .git/index; link; .git/real absent; one unreferenced blob
  .git/index -> gone/real, no directory gone
  git              exit 128 "fatal: Unable to create '…/.git/index.lock': No such file or directory"
  tsgit            FILE_NOT_FOUND .git/index; link; one unreferenced blob
  ```

- **(add, sparse checkout, embedded repository)** Under sparse checkout, `add` asks the patterns about an untracked embedded repository without its final slash, so it stages one git refuses, or reports in `sparse` one git stages — pre-existing, pinned against git 2.56.1. At the filing bar (data integrity), over the net-zero cap (R-1170) of the ignore-files-crlf run. In cone mode it takes a repository at the root of the work tree. In non-cone mode it takes a pattern that ends in a slash or in `/*`. The index gains or misses one gitlink; no content is lost. `add` with `all` and `add` of the name agree with each other. An empty pattern (a line of spaces, or one CR before the line end) needs a second change: git matches it against the final slash. `submodule.add` asks with the final slash, and there the empty pattern alone differs: with the pattern file `/.gitmodules\n\r\n`, `git submodule add <url> s` exits 0 and tsgit refuses `UNSUPPORTED_OPERATION`. Locus: `placementOf` and `sparseExclusionOf` in `src/application/commands/add.ts`. A fix asks the patterns about `nest/` for a directory entry. Not folded: out of scope.
  ```
  tracked foo; nest is an untracked repository with one commit; add nest, then git ls-files -s
  pattern file             git                        tsgit
  /foo  /nest/             160000 nest                not staged, sparse: ["nest"]
  /foo  /nest/*            160000 nest                not staged, sparse: ["nest"]
  /*  !/nest/              exit 1, not staged         160000 nest
  /*  !/nest/*             exit 1, not staged         160000 nest
  /foo\r\n\r\n             160000 nest                not staged, sparse: ["nest"]
  cone d (tracked d/f)     exit 1, not staged         160000 nest
  controls, the same in both tools: /foo /nest; /* !/nest; /foo; cone d with d/nest, and with e/nest
  ```

- **(add, sparse checkout, pathspec)** Under sparse checkout, `add` of one directory or of a glob reports in `sparse` an untracked embedded repository the pathspec does not reach — pre-existing, pinned against git 2.56.1, in cone and non-cone mode. At the filing bar, over the net-zero cap (R-1170) of the ignore-files-crlf run. The index is right in every case. git exits 0 when the pathspec itself is inside the patterns; a caller that reads a non-empty `sparse` as a failure reports one. An untracked file outside the pathspec is not reported. The walk passes every directory so that it can enter it, and only the kept repositories are then tested against the pathspec. Locus: the caller of `splitWalkBySparse` for a pathspec in `src/application/commands/add.ts`. A fix filters `outside` by the pathspec, as `reachedWalk` does for the kept repositories; make it with the row above. Not folded: out of scope.
  ```
  tracked foo, dir/f; untracked dir/new, other, and nest, a repository
  pattern file       call           git                             tsgit sparse
  /foo               add dir/       exit 1, names dir/new           ["dir/new","nest"]
  /foo  /dir/        add dir/       exit 0, dir/new staged          ["nest"], dir/new staged
  cone d             add d/         exit 0, d/new staged            ["e/nest"], d/new staged   (repository at e/nest)
  control, core.sparseCheckout=false: sparse is empty
  ```

- **(submodule deinit)** `deinit` reads a submodule name and a leading `:` literally, where git reads them as patterns — pinned against git 2.56.1. git asks for the config section with `--get-regexp submodule.<name>\.`, so a name that does not match itself as a pattern leaves the section in `.git/config`, exit 0; tsgit removes it. git asks `rm -n <path>` with the path as a pathspec, so a path that opens with `:` is read as magic and refuses. tsgit reads `*`, `?` and `[…]` there as git does, but not the magic. Locus: `unregister` in `src/application/commands/internal/submodule-deinit.ts`, `entriesNamed` in `src/application/commands/internal/submodule-removal.ts`. Not folded: out of scope.
  ```
  deinit p, the name is c++, x[1], (z, a*, ^t or q?:  git keeps [submodule "<name>"]   tsgit removes it
  deinit of the path :x, :/x, :!x or :(top)x:         git exits 128, nothing emptied   tsgit empties and unregisters
  ```

- **(init over a config without `HEAD`)** `init` accepts two kinds of standing config that git refuses — pinned against git 2.56.1. In a git directory without `HEAD`, both tools refuse an unknown `core.repositoryformatversion`, with nothing written, and `core.repositoryformatversion`, `core.filemode` or `core.bare` held twice. git also exits 128 for an `--object-format` other than the recorded one, for `extensions.objectformat` held twice or unknown, and for a config that holds a value git cannot read, a `core` key or not; tsgit creates the repository, and replaces the value where the key is `core.bare` or `core.filemode`. Locus: `writeConfig` in `src/application/commands/internal/bootstrap.ts`. Not folded: a check of its own, for a git directory that is damaged already.
  ```
  .git/config alone, then init                                git init                                    tsgit init
  sha256 recorded, sha1 asked for                             exit 128 "different hash"                   sha256 kept, repository made
  [extensions] objectformat = sha256, twice                   exit 128 "multiple values"                  both kept, repository made
  [extensions] objectformat = sha9                            exit 128 "invalid value"                    value kept, repository made
  [core] bare = zz, or filemode = zz                          exit 128, config unchanged                  value replaced, repository made
  [core] symlinks = zz, compression = zz, or a bare           exit 128, config unchanged                  value kept, repository made
         excludesFile; [user] a bare name
  ```

- **(clone, a killed process)** A process killed in the middle of a clone leaves a submodule that `submodule.update` cannot finish — pinned against git 2.56.1. git writes the whole skeleton and the remote before it asks its peer anything, so the next `git submodule update` fetches into what stands there. tsgit writes `HEAD` first, the rest once the peer has answered, and the remote last, and its `update` fetches into no standing module: it refuses, and `.git/modules/<name>` has to be removed by hand. A clone that fails without being killed takes back what it made. Locus: `holdGitDir` in `src/application/commands/internal/git-dir-undo.ts`, `writeCloneConfig` in `src/application/commands/clone.ts`. Not folded: it needs a fetch inside `update`.
  ```
  .git/modules/a as a killed git clone leaves it:    git submodule update --init   exit 0, checked out
  .git/modules/a with HEAD alone:                    git submodule update --init   exit 128
  ```

- **(submodule, `shallow`, `fetchRecurseSubmodules`)** A `.gitmodules` that gives `shallow` or `fetchRecurseSubmodules` a value git cannot read is accepted — pinned against git 2.56.1. git parses the whole file once the index holds a gitlink, and exits 128 whichever submodule has the key; nothing is written. tsgit reads neither key, so `init`, `list` and `status` answer, and `add` clones and stages. Without a value both tools go on. Locus: `VALUED_KEYS` and `mergeKey` in `src/application/primitives/parse-gitmodules.ts`. Not folded: tsgit has no reader for the two keys.
  ```
  submodules a and b checked out, [submodule "b"] shallow = zz   (the same with fetchRecurseSubmodules = zz)
  git submodule init, git submodule status, git status --porcelain, git submodule add <url> z   exit 128 each, nothing written
  tsgit submodule.init, submodule.list, status                                                  answer
  tsgit submodule.add                                                                           z cloned, checked out and staged
  ```

- **(index paths, Windows)** On a Windows host the index path rule refuses a backslash and none of the other names git for Windows refuses — read from the source of git at `v2.56.1.windows.1`, not run. `is_valid_win32_path` refuses 0x01 to 0x1F, `"*:<>?|`, the reserved device names and a final space or dot, unless `core.protectNTFS` is false. What tsgit then does on a Windows disk was not run either. Locus: `verifyWindowsPath` in `src/domain/path/verify-path.ts`. Not folded: it needs the whole function and a run on Windows.
  ```
  verifyWindowsPath(name, '100644')
  a:b   aux   a?   x\x01   'x.'   'x '    undefined (accepted)
  a\b                                     backslash
  ```

- **(clean and smudge filters)** A filter command gets `%f` and `%%` as they are written, where git puts the quoted path of the file and one `%` — pre-existing, pinned against git 2.56.1. At the filing bar (data integrity), over the net-zero cap (R-1170) of the control-character-paths run. A filter that prints its argument makes `add` store a wrong blob, and `checkout` write a wrong file, with no error. `status` then reads a file git added as modified. An unknown placeholder, `%x`, is kept by both tools. A filter that reads only its standard input is not touched. Locus: `runFilterDriver` in `src/application/primitives/run-filter-driver.ts`, which takes no path. Not folded: out of scope.
  ```
  .gitattributes '*.t filter=x'
                                                  git                 tsgit
  clean 'echo %f', add -A: blobs of a.t, b c.t    a.t | b c.t         %f | %f
  clean 'echo %%'                                 %                   %%
  clean 'echo x %f %x %%f', file "it's.t"         x it's.t %x %f      x %f %x %%f
  smudge 'echo %f', checkout: a.t, b.t            a.t | b.t           %f | %f
  clean 'echo %f', a.t added by git, then edited  status clean        status: a.t modified
  ```

- **(submodule add, ignored path)** `submodule.add` adds a submodule at a path `.gitignore` names, where git refuses without `--force` — pre-existing, pinned against git 2.56.1. At the filing bar (refusal mismatch), over the net-zero cap (R-1170) of the control-character-paths run. tsgit has no `force` option there, so the refusal alone would leave a caller no way to add at such a path. Locus: `src/application/commands/internal/submodule-add.ts`. Not folded: adds feature behaviour.
  ```
  .gitignore 'p'; submodule add --name m <url> p
  git     exit 1 "The following paths are ignored by one of your .gitignore files: p"; nothing written
  tsgit   returns the submodule; p checked out, .gitmodules and p staged, [submodule "m"] in .git/config
  ```

- **(conflict markers, CRLF)** The conflict markers of a file whose stored lines end in CRLF end in LF, where git ends them in CRLF — pre-existing, pinned against git 2.56.1 for `merge` and `cherry-pick`. At the filing bar (wrong result), over the net-zero cap (R-1170) of the control-character-paths run. The conflicted file then mixes both endings. In the cases run, git follows the line before the conflict, not the lines inside it, and writes LF when only one side has CRLF. A file stored with LF and checked out with `eol=crlf` matches. The LF added to a last line without one is also a CRLF in git. Locus: `markerLine`, `conflictHunk` and `concatEnsuringTrailingLf` in `src/domain/merge/conflict-markers.ts`. Not folded: out of scope.
  ```
  plain: base, ours and theirs in CRLF; merge side
  git     a\r\n <<<<<<< HEAD\r\n main\r\n =======\r\n side\r\n >>>>>>> side\r\n z\r\n
  tsgit   a\r\n <<<<<<< HEAD\n   main\r\n =======\n   side\r\n >>>>>>> side\n   z\r\n

  other shapes                                git markers   tsgit markers
  CRLF before the hunk, LF inside             CRLF          LF
  LF before the hunk, CRLF inside             LF            LF
  only ours in CRLF                           LF            LF
  CRLF file, last line without a line end     CRLF, and CRLF added to the last line    LF, and LF added
  LF blobs, * text eol=crlf                   CRLF          CRLF
  ```

- **(worktree remove, move)** `worktree.remove` and `worktree.move` find a linked worktree by the exact text of its path, where git resolves symbolic links first — pre-existing, pinned against git 2.56.1 (macOS). At the filing bar (refusal mismatch), over the net-zero cap (R-1170) of the control-character-paths run. git records the real path when it adds a worktree and tsgit the path as given. So a worktree git added through a link cannot be removed with the same path, and one tsgit added through a link cannot be removed by its real path. On macOS `/tmp` is such a link. Nothing is written when it throws. Locus: `resolveLinked` in `src/application/commands/worktree.ts`. Not folded: out of scope.
  ```
  link -> real; the worktree is real/w; git accepts every row, for remove and for move
  added by   through   recorded   named as   tsgit
  git        real      real/w     link/w     NOT_A_WORKTREE
  git        link      real/w     link/w     NOT_A_WORKTREE
  git        link      real/w     real/w     ok
  tsgit      real      real/w     link/w     NOT_A_WORKTREE
  tsgit      link      link/w     real/w     NOT_A_WORKTREE
  tsgit      link      link/w     link/w     ok
  ```

- **(names that look like `..`)** On a POSIX host `checkout` and `rm` refuse a file whose name holds a `..` part under Windows rules, where git takes it — pre-existing, pinned against git 2.56.1 (macOS). The guard in front of the file system cuts a path at `\` as well as `/`, and reads dots followed by spaces as `..`, on every host. `add` with `all` stages such a file, so a caller can commit a tree it cannot check out. Nothing is written when it throws. Locus: `hasDotDotSegment` and `isDotDotSegment` in `src/repository/wrap-fs-validator.ts`. Not folded: out of scope, and the guard protects every write.
  ```
  a file of this name on side; checkout side from main
  name        git       tsgit
  ..\x        exit 0    PATHSPEC_OUTSIDE_REPO
  a\..\b      exit 0    PATHSPEC_OUTSIDE_REPO
  '... '      exit 0    PATHSPEC_OUTSIDE_REPO
  a\b, ..x    exit 0    ok
  rm '..\x'   exit 0    PATHSPEC_OUTSIDE_REPO, the file kept
  add -A      staged    staged
  ```

- **(fsck, escaped submodule name)** `fsck` reports `gitmodulesName` for a submodule name written with an escape, where git finds nothing — pre-existing, pinned against git 2.56.1. The check reads `.gitmodules` with a small parser of its own that keeps the backslash of the escape, and a backslash is refused in a name. The shared config parser drops it. A name that really holds a backslash (`a\\b`) is reported too; there the name rule differs, not the parser. Locus: `processGitmodulesLine` in `src/domain/fsck/validate-blob.ts`. Not folded: out of scope.
  ```
  section header          git fsck --strict    tsgit fsck({ strict: true })
  [submodule "t\tb"]      exit 0               exitCode 1, gitmodulesName
  [submodule "q\"t"]      exit 0               exitCode 1, gitmodulesName
  [submodule "a\\b"]      exit 0               exitCode 1, gitmodulesName
  [submodule "tb"]        exit 0               exitCode 0
  ```

- **(status, `.gitmodules` update mode)** `status` answers over a `.gitmodules` that gives `update` a value git does not take — pre-existing, pinned against git 2.56.1. git exits 128. Locus: `src/application/commands/status.ts`; the check is `validateRows` in `src/application/commands/internal/submodule-rows.ts`. Not folded: out of scope.
  ```
  [submodule "m"] update = !x   (the same with zz)
  git status --porcelain   exit 128 "invalid value for 'submodule.m.update'"
  tsgit status             answers, clean
  ```

- **(submodule, links of a `gitdir:` line)** A `gitdir:` line that climbs with `..` is read one link past the limit of the host, where git refuses it — pinned against git 2.56.1 (macOS, limit 32). The host counts the links of the whole line in one lookup. tsgit asks about the line stretch by stretch, cut after each run of `..`, and each stretch counts its links from zero. Here the first stretch holds as many links as the host follows, and the climb adds one. Before the move of a submodule was added, tsgit refused every line of this shape, the valid ones too. Locus: `isOpenedAsSpelled` in `src/application/primitives/internal/kernel-path.ts`. Not folded: needs its own decision.
  ```
  .git/links/h<n>: a chain of n links to .git/modules/sub, n the longest the host follows
  .git/modules/links -> ../links
  sub/.git: gitdir: ../.git/links/h<n>/../links/../modules/sub
  git status --porcelain     exit 128
  tsgit status()             answers
  tsgit status() on main     GITFILE_NOT_A_REPOSITORY
  ```

- **(submodule, a directory name that holds `..`)** Under a directory whose name holds two dots in a row, a `gitdir:` line longer than the host takes is read as a repository, where git refuses it — pre-existing, pinned against git 2.56.1 (macOS, PATH_MAX 1024). The node adapter looks for `..` anywhere in a read path, not for a whole `..` component. When it finds one it folds the path as text, the `./` segments go, and the host gets a short path. Under a name without the two dots, tsgit takes the checkout for broken, as git does. Locus: `resolveRead` in `src/adapters/node/node-file-system.ts`. Not folded: out of scope.
  ```
  s/.git: gitdir: ../<'./' x 2100>.git/modules/s/.git ; git add s
  work tree     git                                                        tsgit probe of s
  a.b           refused "gitfile does not point to a valid repository"     broken
  a..b          refused "gitfile does not point to a valid repository"     repository
  ```

- **(status, a `.git` link with a real path too long)** `status` does not see a moved HEAD in a submodule whose `.git` is a link to a repository with a real path longer than the host takes, where git reports it — pinned against git 2.56.1 (macOS, PATH_MAX 1024). The link is short to spell, for it goes through other links, so git opens it through the kernel; it reports the move when the superproject holds the module directory of the submodule. tsgit resolves the real path first, fails, and takes the submodule for one with no checkout. Nothing is written, and a clean submodule reads the same in both. Before the move of a submodule was added, `status` threw `ENAMETOOLONG` there. A `.git` link through more links than git's own walk follows takes the same arm. Locus: `linkedCheckout` and `placeOf` in `src/application/primitives/internal/gitlink-head.ts`. Not folded: adds feature behaviour.
  ```
  sub/.git -> a chain of short links to a repository whose real path is over 1024 bytes
  one commit made in sub
  git status --porcelain     " M sub"
  tsgit status()             clean: true
  tsgit status() on main     ENAMETOOLONG
  ```

- **(browser adapter, WebKit `UnknownError`)** In WebKit a `rename` whose source goes during the call, and a `writeStream` whose file is moved away while it is written, reject with a raw `UnknownError` — measured on WebKit 2336 over a real OPFS. Chromium and Firefox name a source that is gone, so the adapter answers `FILE_NOT_FOUND`; they refuse to move a file a stream still fills. WebKit gives one name to several faults, and the adapter passes on a name it does not classify ([R-1695](RULINGS.md)). It takes two calls at once on one path of the adapter. Two pages that ran `status`, `log`, `add`, `commit` and `checkout` at once saw none in 3 runs of 12 s. The `rename` half came with the move of 32.130; before it, the same races gave a raw `NotFoundError`. Locus: `moveRefusal` in `src/adapters/browser/move-file.ts`, `writeStream` in `src/adapters/browser/browser-file-system.ts`. Not folded: needs a probe.
  ```
  handle = getFileHandle('s'); removeEntry('s'); handle.move(dir, 'x')
    WebKit UnknownError, 3 of 3       Chromium, Firefox NotFoundError
  w = createWritable() of f; w.write(a); move f to g; w.write(b)
    WebKit: the move ok, the write UnknownError, 3 of 3
    Chromium, Firefox: the move NoModificationAllowedError, the stream ok
  6 loops of random calls on 4 paths, 2 pages, 12 s, WebKit, 3 runs, one page of each
    rename       UnknownError 148 of 1661, 116 of 1534, 145 of 1747
    writeStream  UnknownError 416 of 1672, 392 of 1447, 459 of 1773
  ```

- **(browser adapter, `rmdir` of a directory in use)** `rmdir` of the browser adapter answers `FILE_NOT_FOUND` for a directory that holds a file open for writing, while the directory stands — pre-existing at e3902c59, measured on Chromium, Firefox and WebKit over a real OPFS. The engine rejects with `NoModificationAllowedError`, and every rejection but `InvalidModificationError` takes that code. Only a direct caller of the adapter sees it: the library reads `FILE_NOT_FOUND` and `DIRECTORY_NOT_EMPTY` alike, in `src/application/primitives/internal/empty-directories.ts`, and keeps the directory. Locus: `removeDirectoryLeaf` in `src/adapters/browser/browser-file-system.ts`. Not folded: needs its own decision.
  ```
  write w/f; createWritable() of w/f, left open          Chromium   Firefox   WebKit
  removeEntry('w') of the engine                         NoModificationAllowedError, 9 of 9
  rmdir('w') of the adapter                              FILE_NOT_FOUND, 9 of 9
  rm('w/f') of the adapter                               PERMISSION_DENIED, 9 of 9
  repo.rm(['e/f']) beside an untracked e/u held open     removed: ['e/f'], e/u kept, as when it is not held (WebKit, 3 of 3)
  ```

## Performance off the hot path

Measured, on a command that is not on a common caller path.

- **32.15** `:/<regex>` message search without a literal prefilter — measured 6–25 µs per message against 0.1–3 µs for a native RegExp (`quick.*dog` 27–36× slower, `fix.{0,1000}bug` 2.2 s on the measured corpus) when a literal is present. A lazy DFA with a literal prefilter (~1–1.5 kB gz) closes it. **verify on main**: a linear-time automaton for back-reference-free patterns landed in the same PR; re-measure first.

- **32.36** gc stages every pack in memory before installing any — `buildRepack` holds the normal, promisor and cruft `BuildPackResult` bytes together (R-1027); peak memory grows from the largest pack to their sum, about one extra full pack on a gc after a history rewrite. `writePackArtifactsViaQuarantine` and `writeCruftPack` write-and-rename in one call, so git's stage-to-disk shape (`.tmp-*-pack` renamed at the end) needs both writers split into stage/install halves plus a cross-build tmp cleanup. The `gc-residency-…-with-…-unexpired-cruft` bench row cannot see pack bytes at its payload size (+6 MB heap is per-object bookkeeping); a large-blob cruft variant would. Not folded: a design of its own. Performance.

- **32.50** Spike — full `fsck` makes about five `lstatIfReachable` and five `openWithNoFollow` calls per loose ref — on a repository with 5031 loose refs, tsgit `fsck` issues 71,059 file-system calls on HEAD and 71,054 on main (`lstatIfReachable` 25163, `openWithNoFollow` 25169, about one each of `exists`, `stat`, `read`, `readUtf8` per ref); wall time 2.40 s including node start and transpile, against 0.31 s for git 2.56 `fsck`. The counts are the same at ref depth 3 and 4, so it is not one call per path component. Locus: `src/application/commands/fsck.ts` and its ref passes through `src/application/primitives/ref-store.ts`. Pre-existing (identical on main 071d8e48). Performance. Question: which fsck passes (ref-content check, root collection, reflog or worktree walks, connectivity) each lstat and open every loose ref, and can they share one lstat and one no-follow read per ref without losing the symlink and unreadable-ref findings? Proven 2026-10-31 at 25492826 and on main 071d8e48, two runs each:
  ```
  # 5031 loose refs, fs proxy counting calls during fsck(ctx)
  HEAD: total 71059 {"lstatIfReachable":25163,"openWithNoFollow":25169,"exists":5557,"stat":5041,"read":5040,"readUtf8":5033, …}
  main: total 71054 {"lstatIfReachable":25163,"openWithNoFollow":25169,"exists":5557,"stat":5041,"read":5040,"readUtf8":5033, …}
  git fsck wall: 0.307s · tsgit fsck wall (incl. node + transpile): 2.403s
  ```
  Not folded: out of scope — a perf pass over fsck's ref passes, outside the broken-ref-chain correctness change.

- **(compileGlob)** A very long ignore-family pattern against a long path costs tokens × path bytes, with no cap on either — measured at the wildmatch-bracket-class head: `?` followed by n `[ab]` sets, against a path of n + 1 `a`, takes 44 / 164 / 655 ms for n = 5 000 / 10 000 / 20 000 (three runs each, fourfold per doubling), and 30 ms per path at a 4096-byte path with a 4095-token pattern. git 2.56.1 `check-ignore --no-index` answers the 20 000 case in under a second. The cost is the bound R-077 accepts for the linear matcher (`src/domain/glob/wildmatch.ts`); it passes tens of milliseconds only with a pattern of tens of kB, which no common `.gitignore`, `.gitattributes` or sparse file holds. A cap on pattern length would bound it.
  ```
  compileGlob('?' + '[ab]'.repeat(n), { anchored: true }).test('a'.repeat(n + 1))
  n=5000  ms=44   n=10000 ms=165  n=20000 ms=651   (3 runs: 43-45 / 163-165 / 651-662)
  n=4095, path 4096 bytes -> ms=29.7, 29.7, 30.5
  git check-ignore --no-index, same pattern and path, n=5000/10000/20000 -> exit 0, under 1 s each
  ```
  Not folded: out of scope — the bound predates this run and the matcher keeps it by design.

- **(mv)** `mv` refreshes its moved entries one at a time, about 40 to 50 ms slower than a bounded pass on a 5000-file directory move under the I/O thread pool — measured at the whole-second-stat-match head. `refreshMoved` (`src/application/commands/mv.ts`) awaits one comparison per entry, as git's own loop does. A copy that fans the comparisons out through the I/O bound closes most of the gap under `io: 'threadpool'` and changes nothing in the default mode. Fixture: `mv d e`, settled index, three runs.
  ```
  N=5000, settled index, ms over three runs
  io threadpool   sequential 103, 98, 91   bounded 64, 52, 52   git mv 40, 40, 47
  default mode    sequential 62, 54, 55    bounded 63, 53, 53   git mv 49, 39, 38
  ```
  Not folded: needs its own decision — a concurrent pass has to keep a clean filter driver's request order, as the status scan does.

- **31.5 (d)** `grep` and `archive` read serially (code path; no bench number was recorded) — `grep.ts:75-88,126-137,196-201` `lstat`s every tracked file serially and applies the pathspec *after* enumerating — matcher first, pooled lstat, prefix-prune the tree walk; `archive.ts:106-118` one blob at a time, no read-ahead — bounded, byte-capped read-ahead preserving order. Moved from backlog 31.5 on 2026-12-06: neither command is on a common caller path.

- **31.6 (c)** gc re-reads what it just packed (code path; no bench number was recorded) — `gc-pipeline.ts:994-1001` re-reads and re-hashes the whole reachable set with `verifyHash:true` after writing — git's `prune-packed` only does an index lookup, which `packedAnywhere` already performs. If it is taken up, the decision is whether the pass stays as opt-in `{ verify: true }` or goes (a deliberate non-git safety net). Bench: `maintenance.bench` gc. Moved from backlog 31.6 on 2026-12-06.

- **31.6 (d)** fsck reads every object twice — `fsck.ts:66,85-89,102-105` derives `auditCtx` with `createNoDeltaCache()`, `buildObjectCache` reads + parses all N (full inflate incl. blob bodies to project `{type}`), `runContentValidationPass` reads all N again raw, both loops `for…of await` with no pool, in oid order not pack order — a delta chain is re-inflated from its base twice per object (the 110 µs/object); git's `verify_packfile` walks in pack order and consults `delta_base_cache`. One pass: raw bytes once per object, hash for the content pass, parse into the projection, drop the bytes; a private bounded delta-base cache (isolation is about the *opening* Context's cache, not about having none); fold findings in universe order. The nightly +160 ms for `.rev`+`.bitmap` (878 → 1037 ms) is within two independent estimates of ~1 ms and the nightly's ~12–18 % resolution — re-run interleaved before designing. Bench: `fsck-artefacts.bench`, interleaved re-run. Moved from backlog 31.6 on 2026-12-06.

- **(memory adapter, long packed ref names)** Resolving a packed ref whose name has many components costs about the cube of their number on the memory adapter — pre-existing, measured on this change and on main at c765312b, one run each. `isBlockedAt` (`src/application/primitives/ref-store.ts`) makes one `stat` per missing ancestor. Each `stat` walks the whole path again in `resolveSegments` (`src/adapters/memory/memory-file-system.ts`), which builds a longer string at every step. A walk that stops at the first absent ancestor would bound it.
  ```
  resolveDirect('refs/heads/q' + '/a'.repeat(n)), the name in packed-refs, memory adapter
  n          10      50      250      500       1000       2000
  change     0.3ms   1.2ms   24.1ms   154.6ms   1183.0ms   9028.9ms
  main       0.3ms   1.2ms   24.4ms   157.6ms   1169.7ms   9019.8ms
  name not in packed-refs, n=2000: 13.4ms, no stat call
  ```
  Not folded: out of scope.

## Feature gaps

git supports a form that tsgit does not offer, and no caller has asked for it.

- **32.105** (push) — a revision-expression source (`<rev>~N:<dst>`, git's `get_oid` fallback in `match_explicit_refs`) is refused — pre-existing, pinned against git 2.56.1. Branch `dup` only, `push origin dup~1:refs/heads/x`: git pushes the parent; tsgit throws `INVALID_REF` "ref name contains forbidden character" before connecting. With a branch and a tag both named `dup`, git warns `refname 'dup' is ambiguous.` and resolves `dup~0` to the tag. Not folded: adds feature behaviour.

- **32.55** Spike — `describe` of a blob never names it as git's `describe_blob` does — pre-existing, pinned against git 2.56.0: one commit with `f` = `x`, annotated tag `v1`: git `describe <blob of f>` prints `v1:f` (exit 0); tsgit `describe(ctx, <blob oid>)` throws `NO_REACHABLE_NAMES { oid: <blob> }` (with a lightweight tag git refuses too: `No annotated tags can describe '<commit>'`). Not folded: adds feature behaviour. Question: which structured result shape carries the blob's describe (the commit's describe fields plus a `path`, no rendered `<tag>:<path>`), and which commit does git's walk pick when the blob appears in several commits or only off HEAD (`--reverse --objects` order, HEAD only or `--all`)?

- **32.63** `worktree.add` copies neither the main `config.worktree` nor `info/sparse-checkout` — pre-existing, a documented non-goal (R-297), pinned against git 2.56.0. After `git sparse-checkout set --cone b`, git `worktree add <path> other` writes both into `.git/worktrees/<id>/`, so the new worktree is sparse (`S a/f S a/g H b/f H top`); tsgit `worktree.add({ path, commitish: 'other' })` writes neither (`src/application/commands/worktree.ts`), its index is all `H` and every file is written. Not folded: out of scope (git's own key filter on `worktree add`).
  ```
  git   .git/worktrees/wg/: … config.worktree … info/sparse-checkout
  tsgit .git/worktrees/wt/: commondir gitdir HEAD index logs ORIG_HEAD
  ```

- **32.75** No `reference-transaction` hook — pinned against git 2.56.0. git calls `.git/hooks/reference-transaction` with `preparing`, `prepared` and `committed` around every ref update. tsgit's `HookName` union (`src/domain/hooks/hook-name.ts`) has no such member, so `branchCreate` and every other ref writer update refs without calling it. The resulting ref matches git's. Not folded: out of scope.
  ```
  # .git/hooks/reference-transaction: echo "$1" >> log
  git branch x                         -> log: preparing prepared committed
  tsgit branchCreate({ name: 'x' })    -> ref written; log: (empty)
  grep -rn reference-transaction src   -> src/application/primitives/reftable-transaction.ts:4 (doc comment only)
  ```

- **(checkout --track)** `checkout` has no form that derives the new branch's name from a remote-tracking start point, as git's `checkout --track <remote>/<name>` does — pinned against git 2.56.1. git `checkout --track origin/feat` creates `feat`, tracks `origin`, writes the reflog `branch: Created from origin/feat` and attaches HEAD. tsgit needs the name spelled: `checkout({ rev: 'origin/feat', createBranch: { name: 'feat', track: 'direct' } })` writes the same HEAD, upstream config and reflog (`src/application/commands/checkout.ts`, `CheckoutCreateBranch.name` is required).
  ```
  git clone up peer; git clone up ours   (up: master, feat)
  git -C peer checkout --track origin/feat                               -> exit 0
  tsgit checkout({rev:'origin/feat',createBranch:{name:'feat',track:'direct'}}) -> createdBranch {"name":"refs/heads/feat","upstream":{"remote":"origin","merges":["refs/heads/feat"],"rebase":false}}
  both: HEAD ref: refs/heads/feat | branch.feat.remote origin, .merge refs/heads/feat | branch: Created from origin/feat
  ```
  Not folded: adds feature behaviour; the explicit `createBranch` form already expresses it.

- **(rebase resume)** `rebase.continue()` and `rebase.skip()` on a refused (not-started) todo that a caller repaired to hold `label`, `reset` or `merge` lines refuse with `INVALID_OPTION` where git replays them — pinned against git 2.56.1. Todo `label here`, `pick <t1>`, `reset here`: git `rebase --continue` replays all three (`Rebasing (3/3)`, exit 0); tsgit throws before any write, leaves `rebase-merge/` as it was and `abort()` still works. The resume has no label/reset/merge machinery for a not-started state (`src/application/commands/rebase.ts`, `commitLines`). Not folded: the replay is a feature addition; the refusal replaces a silent wrong result.
  ```
  todo: label here / pick <t1> / reset here    git rebase --continue -> exit 0, branch rebuilt
  tsgit rebase.continue()                      -> INVALID_OPTION interactive 'interactive instructions cannot carry merges'
  ```

- **(rebase resume)** `rebase.continue()` and `rebase.skip()` on a todo holding a `fixup -C` or `fixup -c` line refuse with `INVALID_OPTION` where git replays it with the named commit's message — pinned against git 2.56.1. Todo `pick <t1>`, `fixup -C <t2>`: git `rebase --continue` exits 0; tsgit throws before any write and `abort()` still works. The meld has no replace-message form (`src/application/commands/rebase.ts`, `assertNoFixupMessageFlag`). Not folded: the replay is a feature addition; the refusal replaces a silent wrong message.
  ```
  todo: pick <t1> / fixup -C <t2>              git rebase --continue -> exit 0
  tsgit rebase.continue()                      -> INVALID_OPTION interactive 'interactive instructions cannot carry fixup -C or fixup -c'
  ```

- **(rebase resume)** `rebase.continue()` and `rebase.skip()` on a refused (not-started) todo that a caller repaired to hold `exec`, `break` or `update-ref` lines (or their one-letter forms `x`, `b`, `u`) refuse with `INVALID_OPTION` (`interactive`, reason `interactive instructions cannot carry exec, break or update-ref`) where git runs them — pinned against git 2.56.1. Todo `pick <t1>`, `exec echo hi`, `break`, `update-ref refs/heads/foo`, `pick <t2>`: git `rebase --continue` runs the pick and the exec, stops at the `break` (`Stopped at <t1>`), and the next `--continue` finishes; tsgit throws before any write, leaves `rebase-merge/` as it was and `abort()` still works. The resume has no exec/break/update-ref machinery (`src/application/commands/rebase.ts`, `assertNoUnsupportedVerb`; `parseLine` reads the verbs as an `unsupported` line). Not folded: the replay is a feature addition; the refusal replaces a silent drop.
  ```
  todo: pick <t1> / exec echo hi / break / update-ref refs/heads/foo / pick <t2>
  git rebase --continue -> exit 0, "Executing: echo hi", "Stopped at <t1>"; git rebase --continue -> finished
  tsgit rebase.continue() -> INVALID_OPTION interactive 'interactive instructions cannot carry exec, break or update-ref'
  ```

- **(rebase resume)** `rebase.continue()` and `rebase.skip()` on a **started** git-made rebase whose remaining todo holds an `exec`, `break` or `update-ref` line (or `x`, `b`, `u`) refuse with `INVALID_SEQUENCER_TODO` (reason: the line, e.g. `exec echo hi`) where git runs the line — pinned against git 2.56.1. `GIT_SEQUENCE_EDITOR` writes `edit <t1>`, `exec echo hi`, `pick <t2>`; `git rebase -i main` stops at the `edit`: git `rebase --continue` prints `Executing: echo hi`, picks `<t2>` and finishes (exit 0); tsgit throws while reading the state and leaves `rebase-merge/` in place, with `git-rebase-todo` still holding the exec line. The resume has no exec/break/update-ref machinery (`src/application/commands/internal/rebase-state.ts`, `resolveEntry` throws on an `unsupported` line). This is the started-path twin of the not-started row above, which refuses `INVALID_OPTION` instead. Not folded: out of scope; the replay is a feature addition.
  ```
  todo after the edit stop: exec echo hi / pick <t2>
  git rebase --continue   -> exit 0, "Executing: echo hi", "Successfully rebased and updated refs/heads/topic."
  tsgit rebase.continue() -> INVALID_SEQUENCER_TODO 'exec echo hi'
  ```

- **32.9 (b)** Merge options with no machinery behind them — git accepts, tsgit refuses: `-e`/`--edit`, `--cleanup`, `--signoff`, `-F`/`--file`, `--into-name`, `--no-overwrite-ignore`, `--rerere-autoupdate`, `--verify-signatures`, `--abort`/`--quit`/`--continue` inside `branch.<b>.mergeoptions`, `-h`. Each option needs its backing capability first (editor session, rerere, signature verification on merge). Moved from backlog 32.9 on 2026-12-06.

- **(merge)** Two sides that move the same submodule are refused — pre-existing, pinned against git 2.56.1; a refusal mismatch at the filing bar but over the net-zero cap (R-1170) of the merge-mode-only-side run. git reads the checked-out submodule: when one commit descends from the other it takes the descendant and merges clean, otherwise it stops with stages 1–3. tsgit throws before it writes anything (`src/application/primitives/apply-merge-to-worktree.ts`). Not folded: adds feature behaviour.
  ```
  theirs descends from ours: git rc=0  "Fast-forwarding submodule s to e40959b5…"
  not checked out:           git rc=1  s at stages 1 2 3
  tsgit, both:               UNSUPPORTED_OPERATION "conflict type 'gitlink' not supported in v1"
  ```

- **(local transport)** `pull`, `fetch`, `clone` and `push` refuse a remote whose URL is an absolute local path, where git fetches from it — pre-existing, pinned against git 2.56.1. `parseRemoteUrl` accepts only `http(s)://`, `ssh://` and the scp-like form; a path with no `:` ends at `invalidUrl('unrecognised remote URL')` (`src/application/commands/internal/remote-url.ts:93`), reached from `openGitSession` (`src/application/commands/internal/git-service-session.ts:70`).
  ```
  git clone <scratch>/up down; commit in up; git -C down pull -q --no-rebase
    git:   rc=0, log: b a          (remote.origin.url = <scratch>/up)
    tsgit: INVALID_URL { reason: 'unrecognised remote URL' }
  ```
  Not folded: adds feature behaviour.

- **(url rewrite)** `fetch`, `pull`, `clone` and `push` never apply `url.<base>.insteadOf` or `url.<base>.pushInsteadOf` — pre-existing, pinned against git 2.56.1. git contacts the rewritten URL and names it in `FETCH_HEAD` and the merge message; tsgit parses the configured URL as written (`src/application/commands/internal/git-service-session.ts:70`). The only reader of the keys, `src/application/commands/internal/remote-branch-guess.ts`, checks only that they hold a value. The common form lives in the global config, which tsgit reads once 32.7 lands: re-judge it then.
  ```
  remote.origin.url=https://example.com/pulled; url.<scratch>/up.insteadOf=https://example.com/pulled
  git -C down pull -q --no-rebase --no-edit origin main
    git:   rc=0; "Merge branch 'main' of <scratch>/up"; FETCH_HEAD "branch 'main' of <scratch>/up"
    tsgit: contacts https://example.com/pulled and names it (from code; the start-refresh-interop twin recorded "Merge branch 'u3' of https://example.com/pulled")
  ```
  Not folded: needs a probe.

- **(gpg.x509.program, gpg.openpgp.program)** `gpg.x509.program` and `gpg.openpgp.program` are read nowhere, so the configured verifier is not the one that runs — pre-existing, pinned against git 2.56.1. Seen on a merge of a signed tag, whose message records the verifier's report. An X.509 signature always goes to `gpgsm`; an OpenPGP one goes to `gpg.program`, else `gpg`. git prefers `gpg.openpgp.program` over `gpg.program`. X.509 signing is refused by [R-443](RULINGS.md). Locus: `mergeGpgSsh` in `src/application/primitives/config-read.ts`, `dispatch` in `src/application/primitives/internal/verify-commit-signature.ts`.
  ```
  stub-x509, stub-openpgp, stub-gpg: stubs that print "<name> ran" on stderr and exit 1; merge of a signed tag
                                                    git runs       tsgit runs
  SIGNED MESSAGE, gpg.x509.program=stub-x509        stub-x509      gpgsm
  PGP SIGNATURE, gpg.openpgp.program=stub-openpgp   stub-openpgp   gpg
  PGP SIGNATURE, the same and gpg.program=stub-gpg  stub-openpgp   stub-gpg
  ```
  Not folded: adds feature behaviour.

- **(:(optional) config paths)** The `:(optional)` prefix of a config pathname is understood nowhere — pre-existing, pinned against git 2.56.1. Seen with `gpg.ssh.allowedSignersFile` on a merge of an ssh-signed tag. Before a missing file git reads the key as unset. Before a file that exists git reads that file. tsgit gives `ssh-keygen` the whole value as a file name. Locus: `src/application/commands/internal/merge-message.ts`, `src/application/primitives/internal/verify-commit-signature.ts`.
  ```
  gpg.ssh.allowedSignersFile   git                                 tsgit
  :(optional)<d>/missing       # gpg verification failed.          # Good "git" signature with …  # No principal matched.
  :(optional)<d>/allowed       # Good "git" signature for t@x …    # Good "git" signature with …  # No principal matched.
  ```
  Not folded: adds feature behaviour.

- **(clone, refs/remotes/origin/HEAD)** `clone` does not write `refs/remotes/origin/HEAD`, where git does — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the raw-ref-name-bytes run. Until the first `fetch`, which writes it, the name `origin` alone does not resolve. Locus: `writeFetchedRefs` in `src/application/commands/clone.ts`; `followRemoteHead` in `src/application/commands/internal/fetch-remote-head.ts` is what `fetch` uses. Not folded: adds feature behaviour.
  ```
  git for-each-ref refs/remotes; git rev-parse --verify origin
    git clone                   origin/HEAD -> origin/main, origin/main    the commit of main
    tsgit clone                 origin/main                                exit 128 "Needed a single revision"
    tsgit clone, tsgit fetch    the same as git
  ```

- **(index forms)** An index of version 4, one written with `index.skipHash`, a sparse index and a split index cannot be read — pre-existing, pinned against git 2.56.1. At the filing bar, over the net-zero cap (R-1170) of the sparse-checkout-argument-checks run. `feature.manyFiles` sets both of the first two for a new index, and the second for any index git writes again. Every command that reads the index refuses, and leaves it as it is. An index whose trailer hash is wrong is refused too, where git reads it and checks the hash only in `fsck`; git is erratic on a truncated index, where tsgit refuses at the read. `isIgnored` does not refuse: it answers from the files on disk alone, so it misses the rules of a skip-worktree `.gitignore`, and it answers on a damaged index where `git check-ignore` exits 128. Version 4 is a recorded non-goal of [sparse-checkout](design/sparse-checkout.md). Locus: `src/domain/git-index/index-parser.ts`. Not folded: adds feature behaviour.
  ```
  git status exits 0 on each; tsgit status()
  update-index --index-version 4                INVALID_INDEX_HEADER 'unsupported version: 4'
  index.skipHash=true, or feature.manyFiles     INVALID_INDEX_HEADER 'index trailer checksum mismatch'
  sparse-checkout set --cone --sparse-index d   INVALID_INDEX_ENTRY 'empty segment rejected'
  ```
