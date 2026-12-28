# Design — sparse-checkout argument checks

> Brief: in cone mode `sparseCheckout.set` and `add` accept a tracked file as a directory, and patterns git refuses; the cone is applied and ignored files outside it are deleted (backlog 32.122).
> Status: self-reviewed ×3, accepted. Rulings R-1553 to R-1562, one per row, in order

## Context

```
tracked  d/x  e/z  top        ignored  e/keep.log

git    set --cone d/x    exit 128, nothing on disk changes, the mode stays in config.worktree
tsgit  set({ patterns: ['d/x'], cone: true })    e/ is gone, e/keep.log with it
```

| Piece | Today |
|---|---|
| `sparseCheckoutSet`, `sparseCheckoutAdd` (`src/application/commands/sparse-checkout.ts`) | build the spec, record the mode (`set`), apply. The index is first read inside `applySparseCheckout`, under the lock |
| `buildSpecAndText`, `combineSpecAndText` (same file) | `add` on a file that does not parse as a cone keeps only the added directories |
| `normalizeConeDir`, `rejectBadSegment` (`src/domain/sparse/cone.ts`) | strip a leading `/`, turn `\` into `/`, refuse `.`, `..`, empty segments, `*`, `?`, control characters |
| `serializeCone`, `parseCone` (same file) | no escaping, no unescaping; the header must be the first two lines |
| `loadSparseMatcher` (`src/application/primitives/read-sparse-checkout.ts`) | an absent pattern file is read as an empty one |

Rulings that bind: R-1184, R-1188, R-1189, R-1190 (config layer, file text, state refusals), R-1455 and R-1460 (unmerged paths),
R-1480 (the apply reads the index under the config from before the mode was recorded), R-249 (data, not text), R-1531 and R-1533 (byte order,
escaped bytes). Doctrine: D-2, D-3, D-5, D-6, D-11, D-13, D-14, D-16.

**Pins.** git 2.56.1, macOS arm64, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, settled index, throwaways only.
Each row runs git and tsgit on two copies of one repository, and compares `config.worktree`, the pattern file, the work tree, the stored index
bits and the lock. **main** is 3b25be88. **proto** is a scratch copy of `src` with this design. It agrees with git on every row
below, except the ones listed under "Out of scope".

## Requirements

1. In cone mode, `set` and `add` refuse every argument git refuses, before the work tree, the index and the pattern file change.
2. The order of the refusals is git's, and so is what stays on disk: `set` leaves the mode recorded, `add` leaves nothing.
3. Every argument git accepts is accepted, and gives the same pattern file and the same work tree.
4. `add` never drops the existing cone: it reads a file git reads as a cone, and refuses one git refuses.
5. The state a refused `set` leaves (sparse on, no pattern file) removes nothing in the commands that follow.
6. A directory whose name holds `*`, `?`, `[`, `]`, `\` or starts with `!` can be selected, written and read back.
7. Non-cone mode keeps its pattern semantics. It changes in two places: an empty argument list is accepted, and `add` refuses an absent pattern file.

## Design

### Order of the steps

```
set   config -> index read -> record mode -> checks -> normalize -> [ apply ] -> rename the lock onto the pattern file
add   config -> on? -> index read -> checks -> normalize -> read pattern file -> [ apply ] -> rename the lock
                                    ^ skipped by skipChecks and in non-cone mode
[ ]   info/sparse-checkout.lock is held; the apply takes index.lock inside it
```

Pinned by what wins when two things are wrong:

| State | git | main |
|---|---|---|
| unreadable index, any argument | index error, **no config** | index error, config written |
| absent index, `d/x` | exit 0 | same |
| absent index, `/d` | slash refusal | accepted |
| `index.lock` held, `d/x`, `/d` or `..` | the argument refusal | `RESOURCE_LOCKED`, or the segment refusal without the config |
| `add ..`, pattern file absent or not a cone | the `..` refusal | the segment refusal |
| `add e/z` or `/e` (both wrong), pattern file absent or not a cone | the argument refusal | **cone applied, existing patterns lost** |
| `info/sparse-checkout.lock` held, alone or with `index.lock` | that lock, nothing touched, the mode recorded by `set` | **applied, the ignored files gone, the file written under the other's lock** |
| the same, and `d/x`, `..`, an unreadable index, or for `add` a pattern file absent or not a cone | the other fault | the other fault |
| `info/` not writable | the lock cannot be created, nothing touched | **`PERMISSION_DENIED` once the ignored files are gone** |

`withSparsePatternLock` holds the lock around the apply. A held one is `RESOURCE_LOCKED { resource: 'sparse-checkout' }`. The lock goes on every
failure, and the pattern file then keeps its text. `reapply` and `disable` write no pattern file and take no such lock. When the pattern file is a
link, git locks and replaces the file it leads to, after five links at most, and the link stays. tsgit refuses it with `PERMISSION_DENIED` on the
link, where the lock is taken and before it, so only the mode `set` records has changed: the file system port has no physical path resolution, and a target resolved
as text can be another file of the git directory (`info` linked to `deep/info`, the file linked to `../HEAD`). `info` may be a link, and every
read goes through a linked pattern file.

### The checks

git makes two passes. The first looks at the characters, one argument after the other: `/`, then `!`, then `*?[]`. The second looks for each
argument in the index. So a pattern beats a tracked file wherever it stands, and between two patterns the first argument wins.

| Arguments | git | main |
|---|---|---|
| `d/x`; `top`; a tracked symlink; a gitlink; an entry with the skip-worktree bit; an entry staged or added with `-N` | refused, a tracked path | **cone applied, ignored files deleted** |
| `/d`, `/d/x` | refused, leading slash | **applied as `d`, `d/x`** |
| `!d` | refused, leading `!` | **applied, every directory goes** |
| `d[`, `d]` | refused, glob character | **applied, every directory goes** |
| `d*`, `d?` | refused, glob character, config written | refused, config not written |
| `/` | refused, leading slash | refused, segment |
| `d`+`d/x`; `top`+`d/x` | tracked: `d/x`; `top` | **applied** |
| `/d`+`d/x`; `d/x`+`/d` | leading slash, both | **applied** |
| `d*`+`!d`; `!d`+`d*`; `d*`+`/d` | glob; `!`; glob | refused, always for the glob |
| `d/x`+`..` | tracked | refused, segment |
| an unmerged `d/x` (all stages, or stage 1, 2 or 3 alone) | exit 0 | same |
| `d/x/`, `sub/` (a gitlink), `./d/x`, `d//x`, `link/x`, a path untracked, missing or removed from the index | exit 0 | the same, or a segment refusal |
| `D/X` for `d/x`, `core.ignorecase` true or false | exit 0, the match is exact | same |
| `set` with `--cone`, or with neither option, from off, cone on; `--cone` from non-cone on | checks run | none |
| `--no-cone`, or neither option with non-cone on; `add` in non-cone | exit 0, advice on stderr for a tracked file | same, no advice |

After a refusal, git keeps an existing pattern file, the index and the work tree as they were. `set` leaves
`core.sparseCheckout = true` and `core.sparseCheckoutCone = true`.

The checks are one pure function in `cone.ts`: `assertConeArguments(dirs, isTracked)`. The lookup is a binary search of the raw index
entries by path bytes (`pathBytesOf` against `encodeEscaped`), true only at stage 0. An argument that holds an escaped byte
finds the entry with that byte (pinned: the raw name is refused, its U+FFFD twin is not).

**Index read.** `readRawIndex(ctx)`, before the mode is recorded. The config in force does not matter to it: only paths and stages are used, never
the skip-worktree bits. So R-1480 stands, and the apply still reads the index itself, under the lock and `startConfig`. The parsed index is cached
per session, so the apply pays one `stat`; above 32 MiB, where the cache is off, it is parsed twice. The search costs
O(arguments × log entries), so no bench pair (R-1410). A linear pass measured 1.26 ms per 100,000 entries, above the bound of D-7.

### What an accepted argument becomes

git trims space, tab, CR and LF at both ends, then the final `/`s, then resolves the path. Nothing left means the root.
The `/` a final `.` or `..` leaves comes after that cut, so it stays in the name.

| Argument | git | main |
|---|---|---|
| `./d`, `d//x`, `d/./deep`, `d/../e`, `./top` | `/d/`, `/d/x/`, `/d/deep/`, `/e/`, `/top/` | refused |
| `` (empty), `.`, `d/..`, two spaces | the root only | refused, but two spaces give `/  /` |
| `d/deep/..`, `d/.` | the name `d/`: `/d/` `!/d/*/` `/d//`, so only the direct files of `d` | refused |
| `d/deep/.` | the name `d/deep/`: the same, one level down | refused |
| `/d/..`, `/.` with the checks skipped, ` /d/..` | a `//` line, which git then reads as not a cone | refused |
| ` d `, `d` + LF | `/d/` | `/ d /`; refused |
| ` d/x` | accepted, for the check reads the raw text | `/ d/x/` |
| `..`, `../x`, `d/../../e` | refused, outside the repository, config written | refused, config not written |
| no argument, cone or non-cone | `set`: the root files only; `add`: nothing added | refused |
| `d\x`, `d\` | the directory `d\x`, written `/d\\x/` | **the directory `d/x`, `d`** |
| `w\s/f`, tracked | refused, a tracked path | applied as `w/s/f` |
| `#c`, `"d"` | as they are | same |
| `d` + LF + `e` | written over two lines, so later reads are not a cone | refused |

`normalizeConeDirs(dirs, { windowsPathSyntax })` replaces `normalizeConeDir` and `rejectBadSegment`. On Windows, where git's path code
takes `\` as a separator, `ctx.windowsPathSyntax` keeps today's conversion; the row is pinned by the Windows cell of CI. A NUL byte stays
refused: no git command line can hold one.

**From a subdirectory**, git prefixes the arguments: `x` from `d/` is checked as `d/x`. tsgit takes paths from the root of the work tree, as its
other commands do. So `x` always means `x`, and the caller adds the prefix. No code.

### The pattern file, written

| Arguments | git | main |
|---|---|---|
| `a`, `b/c` | parents first, then directories: `/b/` `!/b/*/` `/a/` `/b/c/` | one sorted list |
| `d`, `d/deep` | `/d/` | `/d/` `/d/deep/` |
| `d`, `D/deep` with `core.ignorecase` | `/d/` | three more lines |
| two names above U+D7FF | byte order | string order |
| `s*r`, `q?`, `b[1]`, `c]`, `w\s` (checks skipped where needed) | `/s\*r/`, `/q\?/`, `/b\[1]/`, `/c]/`, `/w\\s/` | refused, or not escaped |

`buildConeSpec(dirs, { ignoreCase })` drops a directory another one covers, and keeps the first spelling of a parent. `serializeCone`
writes the header, the parents, then the directories, each list by `compareRefNames`, with `\` before `*`, `?`, `[` and `\`.
`list` sorts the same way.

### The pattern file, read

The refusal of `add` depends on what git takes for a cone, so `parseCone` follows git's grammar. 51 file states were run in both modes with `reapply`, `add e`,
`add` and `set b`, an ignored file in every directory, and the 50 with a file with `list` in cone mode. On 29 of the 51, `add e` on main deletes ignored files git keeps.

| Line, after the trailing CR, a NUL and the trailing spaces are cut | Effect |
|---|---|
| empty, or starts with `#` | skipped |
| `/*` | everything is in, until `!/*/` |
| `!/*/` | only what the other lines add |
| `/<dir>/` | adds the directory; not a cone when it is already a parent |
| `!/<dir>/*/` | turns a directory already added into a parent; else not a cone |
| any other line; `**`; a `*`, `?` or `[` without `\`; a `\` before another character | not a cone |

| File | git | main |
|---|---|---|
| header, `/d/`, `*.c`; then `add e` | exit 128, not a cone | **`d/` dropped, the file rewritten** |
| the same with a `# comment`, no header, `/d/` before the header, or a space after `/d/` | `d` kept, `e` added | **`d/` dropped** |
| absent; then `add e`, both modes | exit 128 | **`d/` dropped** |
| absent; then `reapply` | the root files only, nothing cleaned; non-cone: no file | cone: **no file at all** |
| empty; then `reapply`, `checkout`, `reset --hard` | the root files only | **no file at all** |
| `/b\[1]/`, written by git; then `reapply`, `checkout`, `reset --hard`, `merge` | `b[1]/` kept | **`b[1]/` removed** |
| `/!bang/` | a cone | read as patterns |

**Which directories count.** `reapply`, `checkout`, `reset --hard`, `merge` and the others that rebuild the bits walk the index from the root. git
enters a directory at any depth when it is in the cone or right below a parent, and skips the others whole. The verbs write every parent, so
only a file written by hand tells the difference: `/a/b/c/` alone hides `a/b/c/f`. `coneMatcher` drops the names no walk reaches, once, when it is
built. `list` and `add` read them, and `add` writes the parents back. `git add`, `reset --mixed` over a path the index lost, and the cleaning of
directories look one path up without a walk: they use `coneLookup` and `coneDirectoryMatcher`, which keep every name.

A name is unescaped once. git also cuts a final `/*` after that, so `/a/\*/` reads as `a`; the quirk is copied. The spec gets one optional member,
`full?: true`, for a last `/*`: both matchers then answer true. It is tested when the matcher is built, so a path costs nothing more.

### An absent pattern file

```
set d/x refused      sparse on, no pattern file      (the state this change makes common)
checkout ff          git: a full work tree           main: every tracked file removed
```

git skips the sparse step when the file cannot be read. So `loadSparseMatcher` returns `undefined`, as it does with sparse off. The probe ran
`checkout`, `reset --hard`, `reset --mixed`, `merge` (fast-forward, three-way, octopus), `cherry-pick`, `revert`, `rebase`, `stash` and `add`: all agree with git in proto.
`reapply` stops using `loadSparseMatcher`. It parses `text ?? ''`, gives no cone directory test when the file is absent (git
cleans nothing then), and keeps the warning about a file that is not a cone.

### Errors

```ts
| { code: 'SPARSE_DIRECTORY_INVALID'; directory: string; reason: SparseDirectoryFault }
| { code: 'SPARSE_PATTERNS_UNUSABLE'; reason: 'absent' | 'not-cone' }

type SparseDirectoryFault = 'leading-slash' | 'leading-exclamation-mark' | 'glob-character'
  | 'tracked-path' | 'outside-repository' | 'nul-byte';
```

`directory` is the argument as given, and only the message is made safe for display. `INVALID_OPTION { option: 'action' }`, for a worktree that is not sparse, stays.
The `INVALID_OPTION { option: 'patterns' }` refusals of the two verbs go away in cone mode.

### `skipChecks`

`SparseCheckoutSetInput` and `SparseCheckoutAddInput` gain `skipChecks?: boolean`. It skips `assertConeArguments` and nothing else, as `--skip-checks`
does: `..` is still refused. Pinned with it: `/d` gives `/d/`, `!d` gives `/!d/`, `d/x` gives the cone of `d/x`, `d*` gives `/d\*/`, `/` gives the root.
In non-cone mode it changes nothing.

### Commit

`fix(sparse-checkout)!: refuse the cone arguments git refuses`. Calls that returned now throw (D-3).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Can a caller skip the checks | (a) `skipChecks?: boolean` on `set` and `add` · (b) no option · (c) an option on `set` only | (a) | Without it `b[1]` and `!bang`, which work on main and are common names (`app/[slug]`), can no longer be selected. The escaping is needed either way, for `d\x`. git has the flag on both verbs. Ruled by the owner: R-1553 |
| 2 | Arguments git accepts and tsgit refuses (`./d`, `d/../e`, empty, no argument) | (a) fold · (b) keep the refusals · (c) fold all but the empty list | (a) | Same function, about ten lines, and the guards go away. An empty list then narrows to the root files, as in git: the PR states it. Trade-off: git-accepted-argument -> fold. Basis: R-226, D-5, D-13. |
| 3 | `add` on an existing file | (a) git's grammar in `parseCone` · (b) refuse whatever today's parser calls not a cone · (c) keep the rebuild | (a) | (b) refuses a file with a comment, which git accepts. (c) loses data. Trade-off: cone-file-grammar -> as-git. Basis: R-226, D-5, D-11. |
| 4 | Escapes in the cone file | (a) write and read them here · (b) write only · (c) their own change | (a) | `d\x` needs no option and already needs both halves. (b) makes tsgit remove the directory it just wrote. No port member and no separate codec, so D-14 does not fire. Trade-off: cone-file-escapes -> fold-both-halves. Basis: D-1, D-2, PIN. |
| 5 | An absent pattern file | (a) `loadSparseMatcher` returns `undefined` · (b) leave it | (a) | A refused `set` now leaves this state, and the next `checkout` would empty the work tree. One line. Trade-off: absent-pattern-file -> no-sparse-step. Basis: D-2, D-5, PIN. |
| 6 | Order and coverage of the written lines | (a) as git · (b) leave them | (a) | `serializeCone` is edited anyway, and the file is on-disk state. Trade-off: cone-file-bytes -> as-git. Basis: R-226, R-1531, D-5. |
| 7 | Error shape | (a) two codes with a `reason` union · (b) `INVALID_OPTION` with a sentence · (c) one code per fault | (a) | (b) hides which argument failed in text. (c) costs seven codes. Trade-off: argument-fault-shape -> code-with-reason. Basis: owner principle (structured data), PATTERN(`octopusMergeFailed`). |
| 8 | Where the check gets the index | (a) a raw read before the mode is recorded · (b) inside the apply, under the lock | (a) | git's order: an unreadable index leaves no config, a held lock does not hide the refusal. R-1480 refused such a read for the apply, which keeps its own. Trade-off: check-index-read -> before-the-mode. Basis: PIN, R-1480. |
| 9 | git's advice for a tracked file in non-cone mode | (a) nothing · (b) `ctx.logger?.warn` · (c) a result field | (a) | It changes no state and says nothing the caller did not pass. Trade-off: non-cone-advice -> none. Basis: R-249, YAGNI. |
| 10 | Breaking mark | (a) `fix!` · (b) `fix` | (a) | Trade-off: returning-call-now-throws -> breaking. Basis: D-3, D-6. |

## Test strategy

**Interop, red first.** New file `test/integration/sparse-checkout-argument-checks-interop.test.ts`, on the twin helpers `diskOf`, `gitIn` and `tryGitIn`
(`skip-worktree-uptodate-fixtures.ts`), with its own small seed (ignored files in every directory). The comparison is never narrowed: config, pattern
bytes, disk, stored bits, lock. The tables above are its rows, for `set` and for `add`:

1. checks: each fault alone, the mixed pairs, each starting mode, each entry kind, stages 1 to 3, both `core.ignorecase` values;
2. order: the unreadable, absent and locked index; the absent and unusable pattern file;
3. accepted arguments, with and without `skipChecks`; names holding `* ? [ \` are POSIX only, `d\x` also runs on Windows;
4. file shapes, each with `list`, `reapply`, `add e`, `add` and `set b`;
5. consumers: an absent file and a file git wrote for `b[1]`, for `checkout`, `reset` in both modes, `merge` in its three forms, `cherry-pick`, `revert`,
   `rebase`, `stash`, `add` and the `pull` fast-forward (the one consumer the probe did not run).

`COMMANDS.setUnderLink` in `sparse-checkout-twin-fixtures.ts` passes `skipChecks: true`, as its label says.

**Unit.**

- `cone.test.ts`: each fault with `code`, `directory` and `reason`; one test per guard; each grammar line; escaping; coverage under `ignoreCase`; `full` in both matchers.
- `sparse-checkout.test.ts`: the mode is recorded before the refusal; no lock is taken; `skipChecks`; the empty lists.
- `read-sparse-checkout.test.ts`: an absent file gives `undefined`.
- `error.test.ts`, `commands/error.test.ts` and `exhaustiveness.ts`: the two codes.

These existing tests hold a behaviour the pins refute, and flip:

- in `cone.test.ts`: segments, metacharacters, the newline, the 128-character clamp, `\` to `/`, an ancestor in the list, the interleaved order, `/!d/`;
- in `sparse-checkout.test.ts`: both empty lists, the rebuild from the added directories, `add` with no file, the interleaved order;
- in `read-sparse-checkout.test.ts`: both rows with no pattern file.

Two integration tests pass the tracked file `kept.ts` as the cone (`sparse-checkout.test.ts`, the `S` flag; `sparse-reset-merge.test.ts`,
`reset --mixed`). They pass a directory instead. The other sparse suites, and the unit suites of `checkout`, `merge`, `stash`, `reset` and the
repository, pass on proto as they are.

**Properties** (`cone.properties.test.ts`; a codec, so the round-trip lens fits).

- `parseCone(serializeCone(spec))` equals `spec`, over segments with `* ? [ ] \ ! #`. The segment `*` below another directory is excluded: git reads it back as its parent.
- Normalizing twice gives the same result as once, when the last segment is a name and not `.` or `..`.
- The matcher of a cone written by hand agrees with a walk from the root, directory by directory.
- `serializeCone` does not depend on the order of the arguments when `ignoreCase` is off.

**Docs and gates.**

- `docs/use/commands/sparse-checkout.md`: signature, `skipChecks`, the refusals, paths from the root, what a refused `set` leaves.
- `docs/use/errors.md`: two codes.
- `reports/api.json` through `npm run docs:json`.
- Size: proto adds about 0.4 kB, minified and compressed, to the Node bundle. The caps rise in a `chore(size)` commit.

**Size of the row.** About 320 changed lines in `src`, above S. The parts are not split: the refusal of `add` needs the grammar, `d\x` needs
the escapes, and a refused `set` needs the absent-file rule.

## Out of scope

- **A sparse index** (`index.sparse = true`). tsgit refuses to read one in every command, so the arguments `e`, `e/` (accepted by git) and `e/z` (refused) cannot be compared.
- **A NUL in a non-cone pattern file.** git stops the line there, tsgit does not. The reader is the one the ignore files share.
- **A non-cone line that ends in CR and spaces.** `add` writes the trimmed line back, then reads its own text and cuts the CR; git applies the patterns it holds in memory. The locus is `parseNonCone`.
- **Backlog 32.115, 32.123, 32.124.** Fenced by the brief.
- **`--sparse-index` and `--stdin`.** No surface in tsgit.
