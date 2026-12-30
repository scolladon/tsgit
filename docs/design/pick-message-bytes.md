# Design — pick message bytes

> Brief: a clean `cherry-pick` rewrites the message of the commit it picks, and `-x` cuts the footer off from the trailers
> above it. git keeps the bytes and appends to the block (backlog 32.115).
> Status: self-reviewed ×3. No row waits for the owner.

<!-- cspell:words ifexists ifmissing -->

## Context

```
source "feat: add g (#12)"  (no final LF, the shape GitHub writes)
  git cherry-pick      "feat: add g (#12)"        the same bytes
  tsgit cherryPick     "feat: add g (#12)\n"      <- another commit id
```

| Piece | Today | Locus |
|---|---|---|
| Commit message | `sanitizeMessage(draft, { allowEmpty: false })`: always stripspace, refuses an empty text | `createPickCommit`, `src/application/commands/cherry-pick.ts` |
| Draft with `-x` | drops trailing whitespace, always adds a blank line | `appendCherryPickOrigin`, `messageDraft`, same file |
| `commit.cleanup` | read by `rebase` only | `sequencerCleanup`, `src/application/commands/internal/commit-hooks.ts:143`, called at `rebase.ts:519` |
| Trailer block detection | a port of git's, used by `%(trailers)` in `archive` | `locateBlock`, `src/domain/pretty/trailers.ts` |
| Sequencer options file | `no-commit`, `record-origin`, `allow-empty` | `src/application/commands/internal/sequencer-state.ts:117` |

Rulings that bind: R-226, R-249, R-1297 and R-1384 (`cherry-pick` and `revert` resume alike), R-1325 and R-1330
(`rebase` cleanup), R-1500 to R-1504 (escapes in commit text), R-1521 (the reflog subject stays as it is), R-1562 and R-1570
(a returning call that throws is breaking). Doctrine D-2, D-3, D-5, D-6, D-8, D-11, D-14. Prior designs: [cherry-pick](cherry-pick.md),
[sequencer-pick-commit-hooks](sequencer-pick-commit-hooks.md), [commit-text-encoding](commit-text-encoding.md).

Pins: git 2.56.1, macOS arm64, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, no signing, `gc.auto=0`, one
`mktemp -d` per run. tsgit at 01ee17b4 ran on a copy of each repository. "Proto" is a scratch copy of `src` with § 1 and
a reduced § 3. It is not kept.

## Requirements

1. A clean pick commits the source message from its first line that is not blank, byte for byte, when `commit.cleanup` asks for
   nothing.
2. `commit.cleanup` changes the message as git's sequencer does, on every path that commits a clean pick.
3. A pick whose message is empty, or becomes empty, commits.
4. `-x` adds its line to a trailer block and puts a blank line before it otherwise, in the commit and in `MERGE_MSG`.
5. `MERGE_MSG` and `sequencer/opts` hold git's bytes after a stop.
6. A config entry on which git dies before it touches anything refuses here too, with the same state left.
7. No option is added. The domain stays pure.

## Design

### Pin matrix

`<x>` is `(cherry picked from commit <40 hex>)`. "main" is tsgit today. A row with no tsgit column differs from main.

**A. Message bytes, `commit.cleanup` unset.**

| # | Source | git, commit | main |
|---|---|---|---|
| A1 | `feat: add g (#12)` | the same bytes | `…\n` added |
| A2 | `s\r\n\r\nb\r\n` | the same bytes | `s\n\nb\n` |
| A3 | `s  \n\nbody  \n\n` | the same bytes | `s\n\nbody\n` |
| A4 | `s\n\n\n\nb\n` | the same bytes | `s\n\nb\n` |
| A5 | `\n\n \t\ns\n` | `s\n` | as git |
| A6 | `s\f\n\nb\v\n` | the same bytes | `s\n\nb\n` |
| A7 | `""`, `\n\n`, two spaces | rc 0, empty message | `EMPTY_COMMIT_MESSAGE`, the change left staged |
| A8 | `caf\xe9`, no header | `caf\xc3\xa9` | `caf\xc3\xa9\n` |

**B. `commit.cleanup`.** Source `s  \n\n# c\nbody`. Values are case-sensitive.

| # | Value | git, no `-x` | git, `-x` |
|---|---|---|---|
| B1 | unset | the same bytes | `s\n\n# c\nbody\n\n<x>\n` |
| B2 | `default`, `bogus`, `STRIP`, `""` | the same bytes, a warning | as B1 |
| B3 | `verbatim` | the same bytes | `s  \n\n# c\nbody\n\n<x>\n` |
| B4 | `whitespace`, `scissors` | `s\n\n# c\nbody\n` | `s\n\n# c\nbody\n\n<x>\n` |
| B5 | `strip` | `s\n\nbody\n` | `s\n\nbody\n\n<x>\n` |
| B6 | `strip`, source `# a\n# b\n` | rc 0, empty message | `<x>\n` |
| B7 | `verbatim`, empty source | empty | `\n<x>\n` (`<x>\n` for every other value) |

B1 against B3 is the rule the backlog entry misses: **with `-x` and no usable value, git cleans as `whitespace`**; a valid value
wins. A cut line in the message is a comment line for `strip` and text for the rest: nothing is cut.

**C. Which path cleans.** Same source shape, five values, with and without `-x`.

| # | Path | git |
|---|---|---|
| C1 | single pick, each pick of a sequence, `--allow-empty` pick | rule B |
| C2 | the resolution `--continue` commits | always `strip`, whatever the config says; refuses an empty result with rc 1. main is as git |
| C3 | the picks after `--continue` or `--skip` | rule B, with the mode stored at the stop (D) |
| C4 | `MERGE_MSG` of a conflict, an empty stop, `--no-commit` | never cleaned: the raw draft |
| C5 | `revert`, six messages by four values | no value changes its message while the comment string is `#`. Under `strip`, a `core.commentString` that opens one of its lines drops that line: `R` the title, `T` the body. main keeps both |

**D. `sequencer/opts`.** Written once, when the sequence starts; a second stop does not change it.

| # | Run | git | main |
|---|---|---|---|
| D1 | `commit.cleanup` = `strip`, `whitespace`, `verbatim`, `scissors` | `\tdefault-msg-cleanup = <value>\n`, last line | absent |
| D2 | unset or unknown value | no line, and no file when nothing else is set | as git |
| D3 | `revert`, and `-n` of both, value `strip` | the same line after `no-commit = true` | absent |
| D4 | `--allow-empty -x` | `allow-empty` before `record-origin` | the other order |
| D5 | stored `strip`, config now unset, `whitespace` or `verbatim`; `--skip` | cleans as `strip`: the stored mode wins | not read |
| D6 | nothing stored, config now `strip`; `--skip` | cleans as `strip` | not read |
| D7 | edited by hand: `bogus`, `STRIP`, no value; `--skip`, `--continue` | rc 128 "Invalid cleanup mode"; `--continue` leaves everything, `--skip` has already reset; `--abort` does not read it | goes on |
| D8 | edited by hand: `default` | cleans as `strip` | not read |

**E. Valueless `commit.cleanup`.** git exits 128, "missing value for 'commit.cleanup'", and changes nothing.

| # | Run | main |
|---|---|---|
| E1 | `cherry-pick` run, `-n`, range; `--continue`, `--skip`, `--abort`, sequence or lone | goes on |
| E2 | the same with nothing in progress, a bad revision, a staged change, a detached HEAD | refuses, with its own error; git names the config |
| E3 | with a bad `diff.renameLimit` or `core.abbrev` | git names the lower line of the two |
| E4 | with a bad `merge.renames` on a later line | git names `commit.cleanup` |
| E5 | `revert` run, `--continue`, `--skip`, `--abort` | goes on |
| E6 | a valued entry after the valueless one; the entry in the global file | git still exits 128 |

**F. `-x` and the block.** "add" is `…\n<x>\n`, "blank" is `…\n\n<x>\n`. main always writes "blank".

| # | Last paragraph of the message | git |
|---|---|---|
| F1 | `Signed-off-by:`, `Co-authored-by:`, `Note: something`, an earlier `(cherry picked from …)`, the same `<x>` already there | add |
| F2 | the message is only a title, `fix: x`, `Signed-off-by: a` or a `(cherry picked from …)` line | blank |
| F3 | no final LF after the trailer | the LF is added, then add |
| F4 | trailer, then a line of spaces | add: `…\n  \n<x>\n` |
| F5 | trailer, then two empty lines | blank, the empty lines kept |
| F6 | trailer, then `# note`, with or without an empty line between; a comment inside the block | add |
| F7 | CRLF lines | add |
| F8 | a trailer git writes with 3 plain lines / with 4 | add / blank |
| F9 | `Co-authored-by: b` or `Acked: b` with one plain line | blank |
| F10 | continuation lines, after a trailer, after a plain line, first in the block | add |
| F11 | a `---` line in the body, or after the trailers | no divider: plain text |
| F12 | trailers above a cut line; above a `Conflicts:` list, commented or not | add |
| F13 | trailers below a cut line | blank |
| F14 | `Bug #42` / the same with `trailer.separators` = `#` | blank / add |
| F15 | `Note: something` with empty `trailer.separators` | blank |
| F16 | F9's `Acked: b` with `[trailer "q"] key = Acked` | add |
| F17 | the same with `[trailer "Acked"]` and only `where`, `ifexists`, `ifmissing`, `command` or `cmd` | add |
| F18 | the same with `[trailer "Acked"] foo = x` | blank |
| F19 | `https://x.y/z`; a URL line beside `Zed: 1` | blank |
| F20 | `Foo ://x` | add |
| F21 | a line `\f` before `Foo: a`; `Foo: a` then `\fbar` | the form feed is text, not a blank line |
| F22 | a raw non-UTF-8 byte in the value / in the token | add / blank |
| F23 | `s  \n`, `s\n\n\n`, `s\r\n`, `""` (the two ledger tables) | blank, the bytes above it kept |

**G. Valueless trailer keys, with `-x`.** git builds the message before it merges.

| # | Case | git |
|---|---|---|
| G1 | `trailer.separators`, `trailer.<t>.key`, `.command`, `.cmd` | rc 128, "missing value for …"; nothing merged, no `MERGE_MSG`, no marker |
| G2 | the same in a sequence, also with `-n` | the sequencer is written with the whole todo |
| G3 | after `--skip` or `--continue` | the reset or the resolution is done, the todo holds the rest, no marker |
| G4 | no `-x`; `--abort`; `where`, `ifexists`, `ifmissing` valueless | not a refusal |
| G5 | with a staged change, or on a merge commit | that refusal comes first |
| G6 | with an untracked file in the way | the config refusal comes first |
| G7 | both `separators` and a token key valueless | `separators` is named, whatever the lines |
| G8 | `archive` over a `$Format:%(trailers)$` / over a file with no `%(trailers)` or a malformed one | rc 128, the same message / not a refusal. main never refuses |

**H. Conflict block under `scissors`.** `cherry-pick`, `-x`, `-n`, `revert` and `rebase` (`rebase-merge/message` too) write

```
<draft>
# ------------------------ >8 ------------------------
# Do not modify or remove the line above.
# Everything below it will be ignored.
#
# Conflicts:
#	f
```

where main writes the last two lines only.

**I. The comment character.** `core.commentChar` and `core.commentString` are one setting: the last entry wins, and either holds
more than one character.

| # | Case | git |
|---|---|---|
| I1 | `;`, cleanup `strip`, message holding `# h` and `; semi` | drops `; semi`, keeps `# h`. main keeps both |
| I2 | `//` under either key; both keys set | drops the lines of the last one |
| I3 | `auto`, any case | `#` |
| I4 | `;`, `-x`, `Foo: a` then `; note`, or then a `;` cut line and text | add |
| I5 | `;`, `-x`, `Foo: a` then `# note`, or then a `#` cut line and text | blank |
| I6 | an empty value, or a line feed in it | every command dies at its start |

I1 and I5 are why the key is read here: with `#` fixed in the code, this change would drop a line main keeps and git keeps, and
would append where main and git put a blank line.

### What the pins say about the trailer port

A fuzz of 300 messages per seed compared `formatTrailers` with git's own choice. Four seeds gave 54 wrong of 1 200. Two causes,
both in `src/domain/pretty/trailers.ts`, both shared with `%(trailers)`:

- **URL.** In git a `:` followed by `//` is no separator, unless whitespace stands before it (F19, F20). The port takes
  `https` for a token.
- **Whitespace.** git's `isspace` is space, tab, LF and CR. The port uses C's, which adds `\v` and `\f` (F21).

With both corrected, eight seeds gave 0 wrong of 2 400, and `%(trailers)`, `only`, `unfold` and `valueonly` matched git on the
whole URL and form-feed matrix, under three separator sets.

### 1. Domain: one trailer grammar

`src/domain/pretty/ascii.ts` gains `isGitSpace(code)`: space, tab, LF, CR. `skipLeadingBlankLines`
(`src/domain/objects/commit-message.ts`) uses it in place of its private `GIT_WHITESPACE`, and `isSpaceAt` in `trailers.ts` uses
it in place of `isAsciiSpace`. The unfold pattern loses `\v\f`. Other users of `isAsciiSpace` are not touched.

```ts
// trailers.ts, findSeparator
if (separators.includes(char)) return isUrlColon(line, at, whitespaceFound) ? -1 : at;

/** Whether git would find a trailer block at the end of `message`: what `-x` appends to. */
export const hasTrailerBlock = (message: string, config: TrailerConfig = {}): boolean => {
  const { start, end } = locateBlock(message, grammarOf(config));
  return start < end;
};
```

`hasTrailerBlock` runs on the escape-carrying string. Every test the port makes is on ASCII, so no byte round trip is needed.
`grammarOf` is the two-line default `formatTrailers` already holds. No second detector is written.

`TrailerConfig` also gains `comment?: string`, `#` by default. `isCommentLine` and the cut line read it from the grammar (I4, I5).

### 2. Config: which tokens are known

`TrailerConfig.keys` and `ParsedConfig.trailer.keys` become `ReadonlyMap<string, string | undefined>`: every token that
`key`, `command`, `cmd`, `where`, `ifexists` or `ifmissing` names, in the order of the file, with its key when it has one. A
name met again in another case is the same token and the last key wins. `where`, `ifexists` and `ifmissing` count even without a
value. `canonicalToken` stops at the first token that matches and prints its key, or the token as written when it has none:

```
[trailer "acked-by"] where = end   then   [trailer "acked"] key = X      "acked: b" prints "acked: b"
the two sections the other way round                                    "acked: b" prints "X: b"
```

New `src/application/primitives/internal/trailer-config.ts`:

```ts
/** `trailer.*` as git's message builder reads it: a valueless key it needs refuses. */
export const readTrailerConfig = async (ctx: Context): Promise<TrailerConfig | undefined> => {
  await assertNoValuelessConfig(ctx, 'trailer', undefined, ['separators']);
  // then findFirstValuelessInSection(ctx, 'trailer', ['key', 'command', 'cmd'], { requireSubsection: true })
  return (await readConfig(ctx)).trailer;
};
```

Two passes, as git makes, give G7. Both refuse with `CONFIG_MISSING_VALUE`.

`ParsedConfig.core` gains `commentString?: string`, set by either key, last entry wins, absent for `auto`, an empty value and a
valueless key. `readTrailerConfig` passes it as `comment`. `resolveEnv` of `archive-subst.ts` calls `readTrailerConfig` in place of its
own read, and only when an occurrence holds a `%(trailers)` git parses (G8). The death of I6 belongs to every command's gate and stays in the ledger.

### 3. The pick's message

```
source message --skipLeadingBlankLines--> text --(-x) complete the line, hasTrailerBlock, footer--> draft
draft --> MERGE_MSG on a stop or -n, as it is (C4)
draft --> cleanup(stored mode ?? commit.cleanup ?? (-x ? whitespace : none)) --> commit
```

```ts
const appendCherryPickOrigin = (message: string, source: ObjectId, trailer?: TrailerConfig): string => {
  const text = completeLine(message);                       // "" stays ""
  const gap = hasTrailerBlock(text, trailer) ? '' : '\n';
  return `${text}${gap}(cherry picked from commit ${source})\n`;
};
```

`createPickCommit` takes the draft and the mode and calls `sequencerCleanup`, which never refuses an empty text (A7, B6).
`sequencerCleanup(mode, comment?)` and `stripComments(message, comment = '#')` take the character, and `rebase`'s two callers pass it
too, since the function is the one they share. The
`sanitizeMessage` import and the equivalent-mutant note on `/\s+$/` go.

**The draft is built once, before the merge.** `ReplayCommand` gains

```ts
/** The message git builds before it merges; it can refuse on the config. */
readonly draft: (ctx: Context, source: ObjectId, cData: CommitData, opts: SequencerOpts) => Promise<string>;
```

and `Replayed` gains `draft: string`. `readReplayed` (`-n`) fills it after its merge-commit check. `applyStep` fills it inside
the `catch` that writes the sequencer, so G2 and G3 hold with no new code, and `movesAbortSafety` already says no for this error.
`persistStop` and `writeNoCommitMarkers` read the draft they are given; `StopContext` carries it. `revert` gives
`revertMessage(cData, source)`. `messageDraft` and the second call of `revertMessage` go.

### 4. The stored cleanup mode

`src/application/commands/internal/sequencer-state.ts`:

```ts
export type SequencerCleanup = 'verbatim' | 'whitespace' | 'strip' | 'scissors';
export interface SequencerOpts { /* … */ readonly cleanup?: SequencerCleanup | undefined }
```

- `sequencerCleanupMode(raw)` in `src/domain/sequencer/cleanup-mode.ts` gives the mode for one of the four words, else
  `undefined`. The config reader uses it too: it keeps the last entry that names a mode and skips any other word, as git does.
- `serializeOpts` writes `no-commit`, `allow-empty`, `record-origin`, `default-msg-cleanup` (D1, D4). `writeSequencerOpts` writes
  the file when any of the four is set.
- `readSequencerOpts` takes the last `default-msg-cleanup`: `default` reads as `strip` (D8); no value refuses with
  `CONFIG_MISSING_VALUE` and any other word with `CONFIG_INVALID_ENUM_VALUE`, both naming the file (D7).
- A fresh run stores the config's mode. A resume keeps what it read and never adds the config's to it (D2, D6). The commit computes
  `opts.cleanup ?? commit.cleanup`.
- `revert` stores and keeps it too. The run adds the mode, the resume passes what it read, and `revertContinue` reads the file
  before it commits the resolution, as git does (D7). Both commands read the file at a lone stop too: a mode git does not know
  refuses there as well.

### 5. The valueless `commit.cleanup`

`DiffConfigClass` (`src/application/primitives/internal/diff-config-gate.ts`) gains `'sequencer'`: `BASIC` plus one finder over
`findFirstValuelessEntry(ctx, 'commit', undefined, ['cleanup'])`. The four `cherry-pick` entry points and the four of `revert` pass it
in place of `'basic'`. The gate's race by line gives E3, and its place, first, gives E2 and E4. `rebase` keeps its later check
(R-1330).

The finders read the repository's own config file, as every eager check does, so E6's global file stays with that known limit.

### 6. The conflict block under `scissors`

`conflictsHint(paths, cleanup?)` and `conflictMergeMsg(draft, paths, cleanup?)`
(`src/application/commands/internal/cherry-pick-state.ts`) put the four lines of H before `# Conflicts:` when the mode is
`scissors`. The cut line text is the one `trailers.ts` holds, exported. `cherry-pick` and `revert` pass the mode of § 4, and
the two pick stops of `rebase.ts` (`:935`, `:2815`) and the octopus stop of `rebase-merges-steps.ts` pass the config's. `merge.ts`
belongs to `git merge`, which reads the key by its own rules, and does not change.

### Parts

| # | Part | Files | Red first |
|---|---|---|---|
| 1 | Trailer grammar and `hasTrailerBlock` | `ascii.ts`, `trailers.ts`, `commit-message.ts` | F19–F21, I4, I5 in `trailers.test.ts` |
| 2 | Known tokens, comment string, `readTrailerConfig` | `config-read.ts` (`mergeTrailerKey` `:2472`, `MutableTrailer` `:1413`), `trailers.ts`, `trailer-config.ts`, `archive-subst.ts` `:252` | F17, G1, G7, I2, I3 |
| 3 | Stored mode, cleanup's comment string | `sequencer-state.ts`, `commit-hooks.ts`, `commit-message.ts` (`internal/`), `rebase.ts` `:519`, `rebase-merges-steps.ts` `:491` | D1, D4, D7, D8, I1 |
| 4 | Pick message, draft before the merge | `cherry-pick.ts`, `replay-sequence.ts` (`ReplayCommand` `:96`, `Replayed`, `applyStep`, `readReplayed`), `revert.ts` | A, B, F1, G |
| 5 | Gate, `revert` options | `diff-config-gate.ts`, `cherry-pick.ts`, `revert.ts` | E1, E5, D3 |
| 6 | `scissors` block | `cherry-pick-state.ts`, `cherry-pick.ts`, `revert.ts`, `rebase.ts` | H |
| 7 | Interop | see the test strategy | — |

Cost: one memoised config read per pick, and with `-x` one scan of the message. A plain pick loses its stripspace. No per-entry
work, so no bench pair (R-1410). The `cherry-pick` entry grew by 1.7 kB gzipped in the proto; the whole bundle already
holds `trailers.ts`.

### Documentation of this change

- Remove two rows of `docs/known-divergences.md`: `(cherry-pick -x)` over trailing blanks and `(cherry-pick)` over an empty message.
- Narrow its `(core.commentChar)` row: the sequencer's `strip` and the trailer block follow the key; the todo help, the squash template,
  the conflict block, the `--continue` cleanup and the death of I6 do not.
- Extend its `(commit)` form-feed row: every `whitespace` or `strip` cleanup, `-x` included.
- Tick 32.115. Update [cherry-pick](cherry-pick.md) §2.3 and its `sanitizeMessage` lines, and `docs/use/commands/cherry-pick.md`.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Cleanup of a clean pick | A git's rule: stored mode, else `commit.cleanup`, else `whitespace` with `-x`, else none · B `sequencerCleanup` as `rebase` calls it, no `-x` rule | A | B leaves B1, B2 and B7 wrong with `-x`. Level: story. Trade-off: pick-message-cleanup -> git-rule. Basis: REFERENCE(B1, B3), R-226. |
| 2 | Empty message | A commit it · B keep `EMPTY_COMMIT_MESSAGE` for a clean pick | A | git picks it, rc 0; `--continue` still refuses (C2). Level: story. Trade-off: pick-of-empty-message -> commit. Basis: REFERENCE(A7, B6, C2). |
| 3 | Footer detection | A reuse `trailers.ts` through `hasTrailerBlock` · B a small check in `cherry-pick.ts` | A | One grammar for one rule, no added code in the bundle; 0 wrong of 2 400 once corrected. Level: mechanics. Trade-off: trailer-block-detector -> reuse-port. Basis: PATTERN(src/domain/pretty/trailers.ts), PRINCIPLE(one home for one rule). |
| 4 | URL and form-feed faults of the port | A correct the port, so `%(trailers)` in `archive` changes too, with its interop rows · B correct them for `-x` only | A | The lines are shared; B needs two grammars. Level: story. Trade-off: fault-in-shared-grammar -> fold-both-halves. Basis: REFERENCE(F19–F21), DOCTRINE(D-2), DOCTRINE(D-11). |
| 5 | Shape of known trailer tokens in `ParsedConfig` | A widen `keys` to `ReadonlyMap<string, string \| undefined>` · B an extra optional list of tokens with no key | A | The first token in file order wins, keyed or not; B loses that order. The type widens for a compiled caller, under a mark row 11 already gives. Level: contract. Trade-off: keyless-trailer-token -> widen-keys. Basis: REFERENCE(F17, § 2 order rows), DOCTRINE(D-6). |
| 6 | Valueless trailer keys | A one reader that refuses with `CONFIG_MISSING_VALUE`: before the merge with `-x`, and in `archive` where a file prints trailers · B read them as absent | A | A pinned refusal on keys the change starts to read; `archive` reads them on a line the change edits. Level: contract. Trade-off: valueless-key-the-pass-reads -> refuse. Basis: REFERENCE(G1–G8), DOCTRINE(D-3), DOCTRINE(D-5), DOCTRINE(D-8). |
| 7 | Valueless `commit.cleanup` | A a gate class that `cherry-pick` and `revert` share, on every entry point · B `cherry-pick` only · C `rebase`'s late check | A | git dies before anything, `--abort` included; C leaves E2 wrong. B leaves E5, which one table line fixes. Level: contract. Trade-off: valueless-key-the-pass-reads -> refuse. Basis: REFERENCE(E1–E5), DOCTRINE(D-3), DOCTRINE(D-5), PRECEDENT(R-1297). |
| 8 | `default-msg-cleanup` in `sequencer/opts` | A write, read and check it, for `cherry-pick` and `revert` · B read the config at each resume | A | It is a state file, and the stored mode decides the message of the picks left (D5). `revert` shares the writer. Level: story. Trade-off: state-file-line-behind-rare-key -> match. Basis: REFERENCE(D1–D8), DOCTRINE(D-11), DOCTRINE(D-5). |
| 9 | Order of `allow-empty` and `record-origin` | A git's order · B leave it | A | The change edits the function, whose comment claims git's order. Level: mechanics. Trade-off: divergence-in-edited-seam -> fold. Basis: REFERENCE(D4), DOCTRINE(D-5). |
| 10 | `scissors` conflict block | A write it for the sequencer commands: `cherry-pick`, `revert`, `rebase` · B also `merge` · C leave it out | A | A file git writes is matched in every shape the pins expose. B needs `git merge`'s own reading of the key, a second mechanism. Level: story. Trade-off: state-file-line-behind-rare-key -> match. Basis: REFERENCE(H), DOCTRINE(D-11), DOCTRINE(D-14). |
| 11 | Breaking mark | A `fix(cherry-pick)!:` · B a plain `fix` | A | Changed commit ids alone are a verdict-only fix and take no mark (D-6). The mark is for calls that returned and now throw: rows 6, 7 and D7. Level: contract. Trade-off: returning-call-now-throws -> breaking. Basis: PRECEDENT(R-1562, R-1570), DOCTRINE(D-3), DOCTRINE(D-6). |
| 12 | `core.commentChar` | A read it for the sequencer's `strip` and the trailer block, leave the templates in the ledger · B keep `#` everywhere, extend the ledger row · C every reader | A | B makes two results wrong that are right on main (I1, I5). C is templates and other commands: a second mechanism, and leaving it out breaks nothing right on main. Level: story. Trade-off: comment-character -> the-readers-this-change-reaches. Basis: REFERENCE(I1–I5), DOCTRINE(D-2), DOCTRINE(D-14). |
| 13 | Where the draft is built | A once, before the merge, carried by `Replayed` · B at each use, with a separate config check | A | git's order (G6), and one build in place of two. Level: mechanics. Trade-off: draft-build-point -> before-the-merge. Basis: REFERENCE(G5, G6), PRINCIPLE(one home for one rule). |

## Test strategy

**Unit** (`trackedContexts` or a memory context; London style, `sut`, Given/When/Then)

| File | Rows |
|---|---|
| `test/unit/domain/pretty/trailers.test.ts` | F1–F21 on `hasTrailerBlock`; F19–F21 on `formatTrailers` with `only`, `unfold`, `valueonly`; the order rows of § 2; I4, I5 |
| `test/unit/domain/pretty/trailers.properties.test.ts` | below |
| `test/unit/domain/pretty/ascii.test.ts` | `isGitSpace`: each of the four, `\v`, `\f` |
| `test/unit/application/primitives/config-read.test.ts` | the six variables one at a time, `foo`, no value, a name in two cases; I2, I3, an empty value |
| `test/unit/application/primitives/internal/trailer-config.test.ts` (new) | each refused key alone with `key`, `source`, `line`; `where` alone passes; G7 |
| `test/unit/application/commands/internal/sequencer-state.test.ts` | the options file for the 8 flag sets by the 5 modes, written and read back; D7, D8 |
| `test/unit/application/commands/internal/commit-hooks.test.ts` | `sequencerCleanupMode` per word and unknown; `strip` with `;` and `//` |
| `test/unit/application/commands/cherry-pick.test.ts` | A1, A3, A7; B per value with and without `-x`; D5, D6; E1; G2, G3 with the state left |
| `test/unit/application/commands/revert.test.ts` | D3, D5's kept file at a second stop, E5, D7 before the resolution is committed |

**Property test.** It fits: `hasTrailerBlock` is a matcher over a grammar (lenses 2 and 3). In the existing sibling, 100 runs, over
lines free of cut lines, `Conflicts:` and comments: (1) a message with a title plus a paragraph of generated trailers has a block;
(2) a title alone never has one; (3) for any message with a title, the `-x` draft built from it has a block, so a second `-x`
adds no blank line. The options file has 40 states, so a sweep replaces a property there.

**Interop** (`trackedRepositories`)

| File | Rows |
|---|---|
| `test/integration/raw-commit-message-interop.test.ts` | its eight messages, committed: commit bytes equal, plain and `-x`; its draft rows gain `-n -x`; F23 and the footers F1–F13, F19–F22 |
| `test/integration/cherry-pick-interop.test.ts` | B by path (single, sequence, after `--continue`, after `--skip`, `--allow-empty`); `sequencer/opts` for D1–D6; E1–E5; F14–F18; G1–G7; the state left by each refusal; I1–I5 |
| `test/integration/revert-interop.test.ts` | D3, E5, H |
| `test/integration/rebase-interop.test.ts` | H on a plain and on an interactive stop; I1 on a pick and on a `merge -C` |
| `test/integration/archive-export-interop.test.ts` | G8; F17, F19–F21, I4, I5 through `%(trailers)`, `only` and `valueonly` |

Every row compares the raw commit bytes or the file, never a trimmed text. One row resumes with git a stop tsgit wrote, and one the
reverse, under `strip`.

**Tests that assert the old bytes.** The proto ran the `cherry-pick`, `commands/internal`, `repository` and `pretty` unit suites
and the `cherry-pick`, raw message, commit text and archive interop suites. One test fails and changes:

- `test/unit/application/commands/cherry-pick.test.ts:2287`, "the commit step refuses with EMPTY_COMMIT_MESSAGE": it now commits an
  empty message.

`cherry-pick.test.ts:2341` (`--continue` with an empty message refuses) stays: C2. The parity scenario returns no message, so its golden
stays. `reports/api.json` changes for row 5 and for the new
`commentString` member.

## Out of scope

- 32.116, the hooks of `cherry-pick` and `revert`: its own row. The cleanup of § 3 is where a hook's text will pass.
- 32.117, the state left when the commit fails: its own row.
- 32.96, what `allowEmpty` keeps: its own row.
- The reflog subject after leading blank lines: R-1521.
- The form feed `stripspace` drops at a line's end: fenced by the brief. A6 is right on a plain pick, not with `-x` or `whitespace`.
- `merge` and `commit.cleanup`: `git merge` reads the key by its own rules, in a file this change does not edit. Reported.
- The other readers of `core.commentChar`: row 12.
