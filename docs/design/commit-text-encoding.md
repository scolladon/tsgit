# Design — commit text encoding

> Brief: replaying a commit whose bytes are not UTF-8 writes U+FFFD over them; git writes the text converted to UTF-8 (backlog 32.118).
> Status: revised against rulings R-1500 to R-1509. Every decision row the owner saw is settled. Raw reflog subjects ship as
> their own change (R-1507).

<!-- cspell:words charsets csisolatin DCFF FFFD logmsg Noncharacter noncharacters udce -->

## Context

`parseCommitContent` (`src/domain/objects/commit.ts:121`) decodes the names and the message with
`decodePreservingBom`, which turns every byte that is not UTF-8 into U+FFFD. The bytes are lost before any
command sees them.

```
commit bytes   63 61 66 e9            "caf\xe9", encoding ISO-8859-1
main           parse -> "caf\uFFFD"   -> every writer: 63 61 66 ef bf bd
git            63 61 66 c3 a9
```

What the code already has:

- `decodeEscapingInvalid` and `encodeEscaped` (`src/domain/objects/encoding.ts`): a byte outside a UTF-8 sequence
  becomes the lone surrogate `U+DC00 + byte`, and goes back to that byte. This document calls it **an escape**.
- `MERGE_MSG`, the rebase `patch` file and conflict labels are already written with `encodeEscaped`.
- `src/domain/pretty/reencode.ts` decodes a labelled charset for `export-subst`.

Rulings that bind: R-226 and R-249 (faithful data, no rendering option), R-934 (charsets come from the platform's
WHATWG decoders; what they cannot do falls back as git's failed conversion), R-1149 (one UTF-8 picker), R-1322
(`COMMIT_EDITMSG` has no editor template), R-727 and R-869 (the parsed-commit cache), R-1170 (filing bar). R-968, R-982,
R-985 and R-987 keep escapes off the public **path** surface, and still do; `renderPatch` returns escapes since R-1494.
R-1500 to R-1509 settle this design. Doctrine D-1, D-3, D-5, D-6, D-7, D-10, D-11, D-12 and D-14 apply.

Pins: git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, `LC_ALL=C`, on macOS
(system iconv). "Proto" is a scratch copy of `src` with this design applied, on Node with the files ref backend, without
the fix of `amendEditStop`. It is not kept.

## Requirements

1. Every commit tsgit writes from another commit's text holds the bytes git writes, author included.
2. Every state file and todo line holds the bytes git writes: converted text, or the raw bytes. A reflog subject does when
   the text converts; a raw one keeps U+FFFD, as on main (R-1507).
3. `parse` then `serialize` gives the same bytes back, whatever the bytes, so `writeObject(readObject(id))` keeps the id.
4. Every command that returns commit text returns the text git prints (R-1506).
5. An all-UTF-8 commit costs no more to parse than on main.
6. The domain stays pure, and no option is added.

## Design

### Two mechanisms

```
                      READ                                          WRITE
commit bytes --parse--> CommitData (lossless, escapes) --commitText--> text --+--> state file, todo: encodeEscaped
                                                                              +--> commit object: repair, then encode
encoding ISO-8859-1    "caf\uDCE9"                      "café"                file 63 61 66 c3 a9   commit 63 61 66 c3 a9
no header              "caf\uDCE9"                      "caf\uDCE9"           file 63 61 66 e9      commit 63 61 66 c3 a9
```

The reflog takes the same text through `appendUtf8`, unchanged: right in the first row, U+FFFD in the second.

- **Parsing** never converts. It only stops losing bytes.
- **`commitText`** is git's `repo_logmsg_reencode`: called where a command starts to use the text of a commit.
- **The repair** is git's `verify_utf8`: done once, where a commit object is built.

### Mechanism 1: the `encoding` header, at read

git converts the whole commit buffer or none of it. Pinned:

| Case | git |
|---|---|
| header converts every byte | author, committer and message converted |
| one bad byte anywhere, in another header too | the whole commit stays raw |
| two `encoding` headers | the first one counts |
| ` ISO-8859-1 ` with extra spaces | not trimmed by git. macOS iconv refuses the name: raw. git on Linux converts under it |
| `UTF-8`, `utf8`, any case | no conversion, raw |
| `mergetag` and other headers carried by an amend | copied raw, then repaired at write |
| new commit | never has an `encoding` header (`amendedExtraHeaders` drops it already; other writers pass `[]`) |

**Label table.** Labels are compared in lower case.

| Label | Conversion | Why |
|---|---|---|
| none, `utf-8`, `utf8` | none | git skips it |
| `iso-8859-1`, `iso8859-1`, `iso_8859-1`, `iso_8859-1:1987`, `iso-ir-100`, `csisolatin1`, `latin1`, `latin-1`, `l1`, `cp819`, `ibm819` | byte = code point, so `80` is U+0080 | WHATWG reads these as windows-1252 (`80` = U+20AC) and has no `latin-1` |
| `us-ascii`, `ascii`, `ansi_x3.4-1968`, `iso88591`, `x-cp1252`, `x-user-defined` | none: raw | WHATWG converts them; git's iconv refuses the high bytes or the name |
| any label holding white space | none: raw | `TextDecoder` trims, git does not: it hands the label to iconv as written. macOS iconv refuses it, and git on Linux converts under it (ledger row) |
| a label whose WHATWG decoder is UTF-16 | none: raw | row 8, R-1509 |
| any other label `TextDecoder` knows (`fatal`; `ignoreBOM` for a UTF-8 decoder only, since Node 22 drops a leading `FF` byte of windows-1252 text under it) | that decoder | same result as git for `iso-8859-2`, `-5`, `-7`, `-8`, `-13`, `-15`, `koi8-r`, `koi8-u`, `macintosh`, `cp866`; pinned `shift_jis`, `euc-jp`, `iso-2022-jp`, `windows-1252`. A spelling the host iconv refuses (`iso88592`, `x-cp1251`) converts here where git stays raw: recorded in known-divergences |
| any other label (`cp850`, `cp437`, `x-nope`) | none: raw | row 3, R-1503 |

**Where the platform's tables differ from iconv's** (measured against git for each byte 80–FF, one commit per byte;
double-byte charsets by sample). One ledger row records them, with `cp850`:

| Charset | Difference |
|---|---|
| `windows-1250`, `-1251`, `-1252`, `-1253`, `-1255`, `-1257`, `-1258`, `-874` | 1 to 31 bytes, unassigned for the most part: git keeps the commit raw, WHATWG maps them |
| `iso-8859-9`, `latin5`, `iso-8859-11`, `tis-620` | bytes 80–9F (and FF for Thai): control characters in git, symbols in WHATWG |
| `shift_jis`, `euc-jp`, `big5`, `gb2312` | a few punctuation signs. `shift_jis` `5c` is U+00A5 with macOS iconv |

### Mechanism 2: raw bytes, repaired when a commit is written

A sequence git accepts is kept. Every byte of anything else becomes its Latin-1 code point: `e9` → `c3 a9`.

| Lead | Second | Third | Fourth |
|---|---|---|---|
| `01`–`7F` | | | |
| `C2`–`DF` | `80`–`BF` | | |
| `E0` | `A0`–`BF` | `80`–`BF` | |
| `E1`–`EC`, `EE`, `EF` | `80`–`BF` | `80`–`BF` | |
| `ED` | `80`–`9F` | `80`–`BF` | |
| `F0` | `90`–`BF` | `80`–`BF` | `80`–`BF` |
| `F1`–`F3` | `80`–`BF` | `80`–`BF` | `80`–`BF` |
| `F4` | `80`–`8F` | `80`–`BF` | `80`–`BF` |

Rejected although they fit the table, the 66 noncharacters:

| Bytes | Code points |
|---|---|
| `EF B7 90` to `EF B7 AF` | U+FDD0 to U+FDEF |
| `EF BF BE`, `EF BF BF` | U+FFFE, U+FFFF |
| a four-byte lead, a second byte ending in `F` (`8F 9F AF BF`), `BF`, then `BE` or `BF` | U+1FFFE, U+1FFFF, … U+10FFFF |

`EF BF BD` (U+FFFD) and `EF B7 B0` (U+FDF0) are kept. `00` is refused earlier, as today.

This is **not** `gitPickerSequenceLength`: that picker (R-1149) rejects only U+FFFE and U+FFFF. The two are different
functions in git too. On a string that carries escapes the rule is one expression, checked over every code point (194 matches:
128 escapes and 66 noncharacters):

```ts
/[\p{Noncharacter_Code_Point}\u{DC80}-\u{DCFF}]/gu   // each match -> one character per byte of encodeEscaped(match)
```

With the `u` flag a paired surrogate never matches. The result holds nothing the rule rejects, so the repair can run
twice. The repair covers the whole commit: names, message, and the extra headers, key and value. Pinned: a `mergetag`
holding `e9` is written `c3 a9`, and so is a header key holding it. A signature is made over the repaired text.

git also warns. tsgit sends the same lines to `ctx.logger?.warn`, as it does for the rename limit:

```
Warning: commit message did not conform to UTF-8.
You may want to amend it after fixing the message, or set the config
variable i18n.commitEncoding to the encoding your project uses.
```

### What tsgit does today, writer by writer

Twin runs, header and raw. Author `J e9 <a e9 @x>`, message `caf e9`. `FFFD` means `ef bf bd` for each such byte.

| Surface | git, header | git, raw | main | proto |
|---|---|---|---|---|
| rebase, cherry-pick, revert (clean) | `c3 a9` | `c3 a9` | `FFFD` | same |
| squash, fixup, reword, `merge -C`, hook-edited pick | `c3 a9` | `c3 a9` | `FFFD` | same |
| edit, conflict, squash stop, then `--continue` | `c3 a9` | `c3 a9` | `FFFD` | same |
| `MERGE_MSG`, `rebase-merge/message`, `author-script`, `done`, `git-rebase-todo` and its backup, `sequencer/todo` | `c3 a9` | `e9` | `FFFD` | same |
| `message-squash`, `SQUASH_MSG` of a stopped squash | `c3 a9` | first member `c3 a9`, the next `e9` | `FFFD` | same |
| `SQUASH_MSG` of `merge --squash`; the commit made from it | `c3 a9` | `e9`; `c3 a9` | `FFFD` | same |
| `commit` concluding a stopped pick (git's `commit -C` arm) | `c3 a9` | `c3 a9` | `FFFD` | same |
| `cherry-pick -n`, `revert` stop: `MERGE_MSG` | `c3 a9` | `e9` | `FFFD` | same |
| `merge --log`: shortlog lines, in `MERGE_MSG` at a stop; in the merge commit | `e9`; `c3 a9` | `e9`; `c3 a9` | `FFFD` | not converted (R-1511): the escape alone gives git's bytes |
| `stash push`: `WIP on` commit; reflog | `c3 a9` | `c3 a9`; `e9` | `FFFD` | same; raw reflog `FFFD` |
| reflog subjects | `c3 a9` | `e9`; `c3 a9` after a meld | `FFFD` | header: same; raw: `FFFD`, as on main (R-1507) |
| `COMMIT_EDITMSG` | `c3 a9` | `e9` | `FFFD` | same, without the template (R-1322) |
| bundle prerequisite comment | `c3 a9` | `e9` | `FFFD` | same for the header; the raw row needs part 5 |
| merge of a tag whose text holds `e9`: message and `mergetag` | — | `c3 a9` | `FFFD` | same |
| `readObject` then `writeObject`, commit or tag | same id | same id | `OBJECT_HASH_MISMATCH` | same id |
| `commit --amend`, `commit -C`, `--fixup`, `--squash`; todo `fixup -C` | pinned | pinned | no such surface | — |

The proto left 23 of main's 118 differing lines:

| Lines | Cause |
|---|---|
| 11 | reflog subjects of raw rows: deferred (R-1507) |
| 8 | `COMMIT_EDITMSG`: the template, and `cherry-pick --continue`, which writes no such file (32.116). One of them also shows the defect below |
| 4 | the probe asks git for `--no-edit` and tsgit for an empty message |

The defect is which message an edit stop commits. git commits `rebase-merge/message`, hand edits included; `amendEditStop`
reads HEAD's message instead:

```
edit stop, "from-file" written to rebase-merge/message, staged change, --continue
    git     commit message   from-file
    main    commit message   orig
raw, edit stop, staged change, --continue
    git     COMMIT_EDITMSG   caf e9        from rebase-merge/message
    proto   COMMIT_EDITMSG   caf c3 a9     from the commit already repaired
```

`amendEditStop` takes `state.message` now, with its blank runs stripped as git strips them before the hook: a
fast-forwarded `edit` writes one extra line feed into that file.

**`merge --log` is not converted** (R-1511). git writes the stored bytes of each subject, header or not:

| Commit merged with `--log` | git, `MERGE_MSG` at a stop | git, merge commit |
|---|---|---|
| `ISO-8859-1` header, `caf e9` | `caf e9` | `caf c3 a9` |
| `Shift_JIS` header, `caf 83 65` | `caf 83 65` | `caf c2 83 65` (the repair, not the converted character) |
| no header, `caf e9` | `caf e9` | `caf c3 a9` |

### Readers and writers of commit text

There is no single reader (lesson 038). Every consumer of the message and the names of a commit:

| Consumer | Gets the text through |
|---|---|
| rebase, cherry-pick, revert, `commit` concluding a pick, blame | `readCommitData` (`primitives/internal/read-commit-data.ts`) → converted there |
| `rebaseMergesTodo`, `buildSquashMessage`, stash `subject` (`stash.ts:222`), bundle `makePrerequisites` | their own `Commit` → each calls `commitText` |
| `merge-log` `subjectOf` (`merge --log`) | its own `Commit`, **not converted** (R-1511): the escape alone makes the row right |
| `log`, `show`, `whatchanged`, `shortlog`, `range-diff` | their own `Commit` → each calls `commitText` (table below) |
| the candidates of an ambiguous short id (`ambiguous-candidates.ts:146`) | `readObject`, **not converted**: git prints `e9` there, header or not (pinned). The escape alone makes the row right |
| `:/text` and `^{/text}` (`commit-message-search.ts`) | the raw bytes of the commit; not changed |
| `treeOf`, `patch-id`, fast-forward checks | tree and parents only, no text |

Writers: every commit goes through `writeCommit` in `create-commit.ts` (`createCommit` and
`createCommitWithStoredHeaders` are its only callers, and no command builds a commit for `writeObject`). The repair lives
there. `writeObject` itself writes what it is given, as `git hash-object` does.

### Commands that return commit text

R-1506: every one of them converts. `blame` gets it from `readCommitData`; the other five have one call site each.

| Command | Symbol | Line on main | Change |
|---|---|---|---|
| `log` | `entryOf` | `src/application/commands/log.ts:144`–`146` | `...commitText(commit.data)` for the three fields |
| `show` | `buildCommit` | `src/application/commands/show.ts:162`, `165` | `commit: { ...obj.data, ...commitText(obj.data) }`, computed once; the header stays (row 11) |
| `whatchanged` | `toEntry` | `src/application/commands/whatchanged.ts:64`–`66` | as `log` |
| `shortlog` | `shortlog`, walk loop | `src/application/commands/shortlog.ts:46`, `51` | one `commitText` per commit, for `who` and the subject |
| `range-diff` | `hydrate` | `src/application/commands/range-diff.ts:91`–`94` | one `commitText`, for the four fields given to `renderRangePatch` |

`message`, `author` and `committer` hold the text git prints. A byte that git prints unchanged, because no charset names it,
is an escape: `caf\uDCE9`. A caller gets the byte back with `charCode - 0xDC00`. Written to a terminal or through
`TextEncoder` it still gives U+FFFD, the same output as today.

**An escape must also survive the domain code behind two of them**, which encodes text with `TextEncoder`:

| File | Use | On main |
|---|---|---|
| `src/domain/shortlog/group.ts:46` | sorts groups by the bytes of the name | names `J 80`, `J e8` and `J e9` are one group, after `J c3 a9`; git prints four groups: `J 80`, `J c3 a9`, `J e8`, `J e9` |
| `src/domain/range-diff/interleave.ts:66`, `67` | the two texts of `diffOfDiffs` | U+FFFD on both sides |
| `src/domain/range-diff/diff-size.ts:15` | the cost that pairs commits | two raw bytes count as equal |

Each takes `encodeEscaped`.

**`range-diff`, pinned.** Two commits with the same tree change, author `J e9`, compared as `base..old base..new` with
`--creation-factor=999`. "Lines" are the changed lines of the diff of diffs.

| Old | New | git | main | proto |
|---|---|---|---|---|
| header, `caf e9` | the same text in UTF-8, no header | `=`, subject `caf c3 a9` | `!`, subject `FFFD` | same as git |
| header, `caf e9` | header, `caf e8` | `!`, lines `-caf c3 a9`, `+caf c3 a8` | `=`, subject `FFFD` | same as git |
| raw, `caf e9` | the same text in UTF-8 | `!`, subject `caf e9`, lines `-Author: J e9`, `+Author: J c3 a9`, `-caf e9`, `+caf c3 a9` | `!`, `FFFD` in the subject and the `-` lines | same as git |
| raw, `caf e9` | raw, `caf e8` | `!`, lines `-caf e9`, `+caf e8` | `=`, subject `FFFD` | same as git |
| raw, `caf e9` | itself | `=`, subject `caf e9` | `=`, subject `FFFD` | same as git |
| ASCII text, file line `x e9` | ASCII text, file line `x e8` | `!`, lines `-+x e9`, `++x e8` | `!`, no changed line | same as git |

So main also gets the **status** wrong, in both directions. The last row is file content, not commit text: the same
`encodeEscaped` call closes it (D-11).

**`show`, `whatchanged`, `shortlog`, pinned.** Header: git prints `4a c3 a9` and `caf c3 a9`. Raw: `4a e9` and `caf e9`. main
returns U+FFFD in both, the proto returns git's text.

`git show` and the `encoding` header itself (row 11):

| Commit | `--format=raw` | `--format=%e` |
|---|---|---|
| header converts, or says `UTF-8` | no `encoding` line | the label |
| `X-NOPE` | `encoding X-NOPE` | the label |

### Text a caller passes in

R-1502 works both ways. An escape in a caller's text is written as its byte, and a commit then repairs it like git does with
that byte. Pinned, with the byte given to git through `-F <file>`:

| Call | git | main | proto |
|---|---|---|---|
| `commit`, `merge` that commits | `caf c3 a9` | `caf ef bf bd` | `caf c3 a9` |
| `merge` that stops on a conflict: `MERGE_MSG` | `caf e9` | `caf ef bf bd` | `caf e9` |

| Entry point | What normalises on main | After |
|---|---|---|
| `merge` `message`, through `settleMessage` | `wellFormed(opts.message)`, `src/application/commands/merge.ts:412` | the call goes, with its comment: `MERGE_MSG` holds the byte, the commit the repaired text |
| `commit`, `stash push`, rebase `reword` and `squash` messages, `createCommit` | the encoder in `serializeCommitContent` | repaired in `writeCommit` |
| annotated tag, `createTag` | the encoder in `serializeTagContent` | the byte, not repaired: `git tag -F` stores `caf e9` (pinned) |
| state files written from these texts | `writeUtf8` | the byte, through `writeEscapedText` |
| reflog subjects written from these texts | `appendUtf8` | no change: U+FFFD (R-1507) |

`merge.ts:412` is the only `wellFormed` call on commit text. The others, in `pathspec-intake.ts:61` and `mv.ts:187` and
`192`, take paths: they stay. R-982, R-985 and R-987 keep governing paths. A lone surrogate outside U+DC80–U+DCFF spells no
byte and is still written as U+FFFD.

### Cost

Parsing 379 commits of this repository, 15 interleaved runs, median per commit:

| Version | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| main | 5.5 µs | 9.2 µs | 5.7 µs |
| escaping decoder on each line | 5.1 → 5.4 µs and 4.9 → 5.3 µs (two runs, main → new) | | |
| the same, optional headers decoded in one call | 4.6 µs | 6.9 µs | 5.0 µs |

The machine was loaded (load average 9). The order held in all three runs. The escaping decoder adds one
`includes('\uFFFD')` per field. Decoding the optional headers in one call instead of one per line (a signature is about
16 lines) pays for it. `tree` and `parent` lines keep the plain decoder. `commitText` on a commit with no `encoding`
header is one search in a list that is mostly empty.

`encodeEscaped` in the pairing cost of `range-diff` searches the text once more. Two patches of 60 kB, `diffSize`, median of
25, three runs: main 1.09, 1.10, 1.09 ms; new 1.07, 1.11, 1.20 ms. That is noise.

Guard: `npm run bench:ab -- main HEAD 5 log.bench.ts blame.bench.ts`, reported in the PR. No bench pair is added: the
parse gets cheaper, so D-7's trigger is absent.

Browser bundle, scratch build with esbuild, before the four extra readers: 420,688 → 421,530 bytes gzip, so about +0.85 kB. The decode half of
`reencode.ts` moves to the domain core; the encoder tables stay reachable from `archive` only. The caps in
`.size-limit.json` are raised in a `chore(size):` commit if the clean build needs it.

Raises made, each after a clean build: the domain chunk cap 139 → 139.3 kB for the charset reader, then 139.3 → 139.5 kB
for the review folds (the signature start rule, the signed tag payload rule), 112 B over; the tarball cap 1638 → 1639 KiB,
the pack measured at 1,677,426 B, 114 B over.

### Changes

Sizes are changed lines, unit tests included. Each part is green alone.

| # | Part | Commit | Size | Needs |
|---|---|---|---|---|
| 1 | Lossless parse and serialise, commits and tags | `fix(objects):` | 150 | — |
| 2 | `charset.ts`, `commit-text.ts` | `feat(objects):` | 230 | 1 |
| 3 | Repair where a commit is written or signed | `fix(commit):` | 170 | 2 |
| 4 | State files carry escapes | `fix(rebase):` | 180 | 1 |
| 5 | Replay readers convert, caller text in | `fix(rebase):` | 250 | 3, 4 |
| 6 | Returning commands convert | `fix(log):` | 170 | 2, and 5 for `blame` |
| 7 | Docs | `docs(...)` | 70 | all |

About 1,220 lines, plus about 420 lines of interop rows spread over the parts: 1,640 in all. The reflog part took about 300
lines out; the four extra readers put about 230 back.

Two constraints are strict. Part 3 comes right after 1 and 2: once parsing is lossless, a commit written without the repair
would hold the raw byte. Part 4 comes before 5: `amendEditStop` starts to commit `state.message`, which `readRebaseState` still
reads with U+FFFD until part 4.

**Part 1. `src/domain/objects/commit.ts`, `tag.ts`.**

- `parseRequiredFields`: `author` and `committer` values use `decodeEscapingInvalid`; `tree` and `parent` do not change.
- `messageAfter`: `decodeEscapingInvalid`.
- `parseOptionalHeaders(bytes, lines, startIndex)`: decode `bytes.subarray(lines[startIndex][0])` once, then split on
  `\n`; no line left gives `[]`. A line feed is never inside an escape or a sequence, so the lines are the same.
- `serializeCommitContent`: `encodeEscaped` in place of `encode`.
- `tag.ts`: `parseTagContent` and `serializeTagContent`, the same two swaps.
- `merge.ts` `signedTagHeader` (`:1318`): `decodeEscapingInvalid`; `TAG_DECODER` goes.
- Limit kept: `serializeIdentity` still refuses a name holding `<` or `>`, and `gpgsig` is still written last.

**Part 2. New domain files.**

```ts
// src/domain/objects/charset.ts — the label table above, moved from reencode.ts and corrected
export type CharsetDecoder = (bytes: Uint8Array) => string | undefined;            // undefined: git's iconv would fail
export const charsetDecoder = (label: string): CharsetDecoder | undefined;

// src/domain/objects/commit-text.ts
export type CommitText = Pick<CommitData, 'author' | 'committer' | 'message'>;
export const commitTextReader = (data: CommitData): ((bytes: Uint8Array) => string);
export const commitText = (data: CommitData): CommitText;
export const repairedCommitData = (data: CommitData): CommitData;                  // used by part 3
```

- `commitTextReader` finds the first `encoding` header, then tries the decoder on every field (names, emails, message,
  signature, header keys and values, each through `encodeEscaped`). One failure returns `decodeEscapingInvalid`.
- `commitText` returns the three fields only, never the headers, so it is not applied twice by accident to a whole
  `CommitData`.
- `latin1Repaired(text)` joins `encoding.ts`, next to `encodeEscaped`.
- `reencode.ts`: `decodeText` reads `utf-16` and `utf16` itself, then calls `charsetDecoder`, then falls back to the
  platform decoder for the fixed-order UTF-16 labels. Its encoder shares the Latin-1 label set of `charset.ts`, so the
  eleven labels encode the way they decode, and it keeps trimming labels. `export-subst` gains the ASCII rows of the
  label table.

**Part 3. `src/application/primitives/create-commit.ts`, `commands/internal/sign-request.ts`.**

- `writeCommit(ctx, input, extraHeaders)`: `writeObject` receives `repairedCommitData(data)`. When a field changed, the three warning lines
  go to `ctx.logger?.warn`.
- `signCommitData(ctx, config, data, signKey)`: signs `repairedCommitData(data)`.
- `assertCommitInput` does not change.

**Part 4. State files.** New `src/application/primitives/internal/escaped-text-file.ts`:

```ts
export const readEscapedText = (ctx: Context, path: string): Promise<string>;       // fs.read, decodeEscapingInvalid
export const writeEscapedText = (ctx: Context, path: string, text: string): Promise<void>;
```

| File (`src/application/commands/internal/`) | Symbols |
|---|---|
| `rebase-state.ts` | `writeRebaseStop`, `writeRescheduled`, `writeRebaseBegun`, `writeRefusedLineFiles`, `writeOrRemove`; `readLiveTodoText`, `readTodoSides`, `readLiveTodoLines`, `readRebaseState`, `readMessageSquash` |
| `sequencer-state.ts` | `writeSequencerTodo`, `readTodoLines` |
| `merge-state.ts` | `readMergeMsg`, `readSquashMsg`, `writeSquashMsg`; `writeMergeMsg` already does it |
| `commit-hooks.ts` | the four writes and three reads of `COMMIT_EDITMSG` |

Files that hold only ids keep `readUtf8` and `writeUtf8`. The bytes of an all-UTF-8 file do not change.

**Part 5. Replay readers.**

- `readCommitData`: returns the grafted data with the three fields of `commitText`.
- `rebase-merges-todo.ts:65`, `stash.ts:222`, `bundle-create.ts:310`: `commitText(commit.data).message`. `merge-log.ts` is
  not edited (R-1511).
- `serializeBundleHeader` (`src/domain/bundle/serialize-bundle-header.ts`): `encodeEscaped`.
- `commands/internal/squash-message.ts` `squashed`: passes `commitTextReader(commit.data)` as a new `read` field of
  `SquashedCommit`; `authorLines` (`src/domain/merge/squash-message.ts`) uses it in place of `decoder`. The raw `author`
  line stays the source, because git reads its date with `split_ident_line`.
- `rebase.ts` `amendEditStop` (`:3103`): `commitResolutionMessage` takes `state.message` with its blank runs stripped. It decides which message is
  committed, so it stays here although the reflog part left.
- `merge.ts:412`: `given` is `opts.message` (R-1502). The unit row "MERGE_MSG carries U+FFFD bytes for it"
  (`test/unit/application/commands/merge.test.ts:1683`) flips: the file holds `ff`.
- Seam for 32.115: `createPickCommit` in `cherry-pick.ts` is **not edited**. It receives converted text through
  `readCommitData`, and still calls `sanitizeMessage`.

**Part 6. Returning commands.** The five call sites and the three `encodeEscaped` swaps of
"Commands that return commit text". `ShowCommitResult.commit` gets one more sentence in its comment: the names and the message
are converted, and the `encoding` header names the charset of the stored object. `ambiguous-candidates.ts` is not edited.

**Part 7.**

- `docs/design/domain-object-model.md:284`: the sentence that ends in "always decode message bodies as UTF-8", and the
  two after it, become: "We preserve `encoding` as an extra header. Parsing is lossless: a byte that is not UTF-8 becomes a lone surrogate `U+DC00 + byte`,
  and `commitText` converts names and message through the header where a command uses them." The identity line above it
  ("Name and email are UTF-8") gets the same exception.
- `docs/use/commands/`: `log.md`, `blame.md`, `show.md`, `whatchanged.md`, `shortlog.md`, `range-diff.md` for the converted text and
  the escape; `merge.md` and `commit.md` for an escape in the message. `docs/use/primitives/read-object.md`,
  `create-commit.md`: the escape and the repair.
- `docs/known-divergences.md`, "Rare configuration and edge input": the charset table row (`cp850` included, R-1503), and the
  UTF-16 row (R-1509), with the pin of row 8.
- `reports/api.json` regenerated.

### Public surface

| Member | Change |
|---|---|
| `readObject`, `walkCommits`, `walkCommitsByDate`: commit and tag strings | an escape where U+FFFD stood |
| `message`, `author`, `committer` of `log`, `whatchanged` and `show` commits; `blame` lines | converted text; an escape for a byte no charset names |
| `shortlog` | the same; two raw names that differ are two groups, sorted by their bytes |
| `range-diff` `subject`, `diffOfDiffs`, `status` | the same; the status follows git's when the bytes differ or the text converts to the same |
| `show` of a tag; candidates of an ambiguous short id | an escape where U+FFFD stood |
| `merge` `message`, and the other caller texts above | an escape is a byte, no longer U+FFFD |
| `createCommit` | an escape or a noncharacter in the text is repaired; it was written as is, or as U+FFFD |
| `writeObject` | no longer throws `OBJECT_HASH_MISMATCH` on such a commit or tag |

No signature narrows, no member becomes required, and no returning method starts to throw. So nothing is breaking (D-6).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What public text holds for a byte no charset names (`log` on raw `e9`), and what a caller's text with an escape means | **a** the escape, out and in: `log` returns `caf\uDCE9`, and `commit` writes that back as `é`, like `git commit -m` does with the byte; the `wellFormed` call at `merge.ts:412` goes · **b** the escape in `readObject` only; commands return U+FFFD, and normalise caller text · **c** U+FFFD everywhere, plus byte fields on the commit and identity types | a | Git prints the byte unchanged, and an interop test can only rebuild that output from a lossless field (R-226, R-249). `renderPatch` already returns escapes (R-1494). With b, `log` cannot tell two commits apart, and copying an entry into `commit` repeats this bug. With c, `{ ...data, message }` writes stale bytes. Against a: `JSON.stringify` output holds `\udce9`, which strict parsers refuse, and `encodeURIComponent` throws on it. Trade-off: raw-byte-in-public-commit-text -> escape-out-and-in. Settled: R-1502. |
| 2 | Where the text is converted | **a** the parser stays lossless, readers call `commitText` · **b** the parser converts · **c** each writer converts | a | It is git's own split: raw buffer, then `logmsg_reencode` at use. b breaks row 4 and puts charset code in every parse. c repeats the label rules in seven writers. Trade-off: fidelity -> a. Settled: R-1500. |
| 3 | A charset the platform cannot decode, where git's iconv can (`CP850`) | **a** treat it as a failed conversion: raw, then repaired · **b** ship tables · **c** refuse | a | `82` becomes `c2 82` where git writes `c3 a9`; the byte can still be recovered. iconv knows hundreds of names, so b never ends. git does not refuse, so c adds a divergence. Where git's iconv fails too, a is git's result. Recorded in the ledger. Trade-off: bundle size over full parity -> a. Settled: R-1503. |
| 4 | How a parsed commit serialises back to its bytes | **a** strings carry escapes, `serialize` is the exact inverse · **b** a `raw` field beside the text, as `ReflogEntry` has · **c** encode again from the header's charset | a | The codec cannot lose a byte. b writes stale bytes when a caller spreads the data. c is not exact: two Shift_JIS sequences can decode to one character. Trade-off: guarantee by construction -> a. Settled: R-1501. |
| 5 | Where the repair lives | **a** `writeCommit`, and before signing · **b** each command · **c** `writeObject` | a | All commit writers pass there. c would change the id of an object a caller copies, which `git hash-object` never does. Trade-off: one place -> a. Settled: R-1504. |
| 7 | Which returning commands convert | **a** `log` (and `blame`, which shares the reader) · **b** `show`, `whatchanged`, `shortlog`, `range-diff` too · **c** none | b | One command would return `é` where the next returns an escape for the same commit. Each is one call. `range-diff` on main even gives the wrong status. The first round recommended a, for scope. Trade-off: returning-readers-converted -> every-reader. Settled: R-1506. |
| 8 | `encoding UTF-16` on ASCII bytes | **a** keep the commit raw, so the replay succeeds; ledger row · **b** refuse as git does, with its stop state | a | git's refusal depends on the byte count. 182 bytes: `unable to parse commit author`, a stop with an empty `message` and no `author-script`. 183 bytes: the conversion fails and the replay succeeds. b needs a commit with no author through every stop writer, about 150 lines. No data is lost with a. Trade-off: utf16-label-on-ascii-commit -> keep-raw-ledger. Settled: R-1509. |
| 9 | The stderr warning | **a** `ctx.logger?.warn` with git's lines · **b** a result field · **c** nothing | a | b changes seven result types for a line of text. Trade-off: structured output -> a. Settled: R-1505. |
| 10 | The other copies of the same text: tag text, bundle comment, stash subject, `merge --log` lines, squash message | **a** fold them · **b** ledger | a | Same decoder, same writer, damage proven for each. Trade-off: data integrity -> a. Settled: R-1508, and R-1511 for the `merge --log` lines, which keep their bytes and are not converted. |
| 11 | The `encoding` header in the commit `show` returns, once its text is converted | **a** keep it as stored · **b** drop it when the conversion succeeds, as `git show --format=raw` does | a | git gives out both views: `raw` drops the line, `%e` still prints the label. With b, `%e` cannot be rebuilt from the fields. The header is on main's result too, and the comment on `ShowCommitResult.commit` already says never to write this data back. Trade-off: converted-commit-encoding-header -> keep-as-stored. Basis: R-1500 (names and message convert, nothing else), R-249 (ship the fields). |

Number 6, how a raw reflog line reaches the disk, left with its part (R-1507). Row 11 is new in this revision; the sources
rank it, so nothing is asked.

## Test strategy

**Interop, red first.** New `test/integration/commit-text-encoding-interop.test.ts` with
`test/integration/commit-text-fixtures.ts`: a raw commit through `runGit(['hash-object', '-t', 'commit', '-w', '--stdin'], { input })`
with a `Uint8Array`, one seed copied for each twin, `expectSameState` and `stateOf` from `rebase-patch-fixtures.ts` (they read Latin-1, so
bytes compare exactly), `runGitBytes` for objects.

**What the snapshot covers.** `stateOf` reads every file under `.git` but the object store, `hooks`, `info`, `config`, `description`,
`index` (compared as `ls-files --stage`) and `COMMIT_EDITMSG`. This change writes `COMMIT_EDITMSG`, so the suite compares it apart
(lesson 073), without git's template (R-1322). On top come the bytes of each commit written, and the conflicted work tree
file for its label.

**One thing is left out, on purpose.** For the raw rows, the subject of each line under `logs/` is cut before the comparison; the ids,
the committer and the number of lines are still compared. The reason is R-1507: a raw subject keeps U+FFFD until the
reflog change ships, and that change removes the cut. For the header rows the subject is compared.

| Group, each × {`ISO-8859-1` header, no header} | Files compared | Red on main |
|---|---|---|
| rebase: clean, squash, fixup, reword, hook-edited, `-r` with `merge -C` | commit, `COMMIT_EDITMSG` where one is written, `logs/` | commit; header: reflog subject |
| rebase stops: edit, conflict, squash conflict; then `--continue` | `MERGE_MSG`, `SQUASH_MSG`, all of `rebase-merge/`, `logs/`, the conflicted file; then the commit | each file that holds text, then the commit |
| edit stop with `rebase-merge/message` changed by hand, then `--continue` | commit, `COMMIT_EDITMSG`, `logs/` | the message committed |
| each stop started by one tool and continued by the other | commit, `logs/` | the commit |
| cherry-pick: clean, `-n`, range conflict, `--continue`, concluded by `commit` | commit, `MERGE_MSG`, `sequencer/`, `logs/`, the conflicted file | commit, `MERGE_MSG`, `sequencer/todo` |
| revert: clean, conflict, `--continue` | commit, `MERGE_MSG`, `logs/`, the conflicted file | commit, `MERGE_MSG` |
| `merge --squash` and its commit, `merge --log`, `stash push` | `SQUASH_MSG`, `MERGE_MSG`, commit, `logs/` with `logs/refs/stash` | file and commit |
| bundle with a prerequisite | the bundle header | the comment |
| merge of a signed tag holding `e9` | commit, `logs/` | message, `mergetag` |
| `merge` with a caller's message holding an escape, against `git merge -F <file>` (the file has no final line feed), clean and on a conflict | commit; `MERGE_MSG` | commit; the byte |

`cherry-pick --continue` writes no `COMMIT_EDITMSG` (32.116), so that file is left out of its rows.

**Returned text.** No file is written, so the row compares git's stdout, read with `runGitBytes`, to the bytes `encodeEscaped` gives for the
display rebuilt from the fields. Each row lives in the suite of its command and uses the renderer already there. The raw
commits come from the shared fixture. Each × {header, no header}:

| Suite (`test/integration/`) | git | Rebuilt by | Red on main |
|---|---|---|---|
| `log-interop` | `log --format=%an%n%ae%n%cn%n%ce%n%B` | the entry fields | names, message |
| `blame-interop` | `blame --porcelain` | the suite's renderer | names, summary |
| `show-interop` | `show` | `reconstructShow`; `show-stream.ts` takes `encodeEscaped` | names, message |
| `whatchanged-interop` | `log --raw --no-merges --no-abbrev --format=%an%n%B` | the entry fields, `rawLine` | names, message |
| `shortlog-interop` | `shortlog`; `shortlog -e`; four names `J 80`, `J c3 a9`, `J e8`, `J e9` | `renderDefault`, `renderEmail` | names, subjects, order and number of groups |
| `range-diff-interop` | `range-diff -s`; the `-` and `+` lines of `range-diff` | `reconstructS`; the hunks of `diffOfDiffs` | the rows of the pin table |
| `rev-parse-ambiguity-interop` | the `hint:` lines of a short id two such commits share | the suite's renderer | the subject: `e9` in both cases |

`shortlog-interop` sorts its `-e` keys with `TextEncoder`; that test helper takes `encodeEscaped` too.

Single rows, plain rebase:

- **Charsets**: `Shift_JIS` `83 65`, `EUC-JP`, `ISO-2022-JP`, `windows-1252` `80`, `latin1` `80 e9`, `latin-1`, `X-NOPE`, `UTF-8` + `e9`,
  `US-ASCII` + `80`, `Shift_JIS` truncated, a bad byte in another header, two `encoding` headers, a label with spaces.
  Only bytes on which macOS iconv and glibc agree; the label with spaces runs on macOS only, since git on Linux converts under it.
- **Repair**: every row of the reject table, `EF BF BD`, `EF B7 B0`, and `c3 a9 e9 c3 a9`.

A row expected to pass on main is a guard and is marked so (lesson 005):

- UTF-8 text without a header, and with a `UTF-8` header, for a rebase and for each returning command;
- `EF BF BD` in the source;
- the ids, committer and line count under `logs/` of a stop that writes no commit. Where a commit is written, the ids are red.

The subjects cut from the raw rows are not a guard: nothing in this suite checks them.

**Unit.**

| Suite (`test/unit/`) | Rows |
|---|---|
| `domain/objects/commit.test.ts`, `tag.test.ts` | escapes in each field; same bytes back; BOM kept; no optional header, one, a folded signature |
| new `domain/objects/charset.test.ts` | one row per line of the label table |
| new `domain/objects/commit-text.test.ts` | first header wins; one row per field that can fail alone; headers untouched |
| `domain/objects/encoding.test.ts` | `latin1Repaired`: each range edge on both sides |
| `application/primitives/create-commit.test.ts`, `commands/internal/sign-request.test.ts` | repair per field; warning once, and none for clean text; signed payload equals stored payload |
| `commands/internal/`: `rebase-state`, `sequencer-state`, `merge-state`, `commit-hooks` | write then read an escape, per file |
| `application/commands/`: `log`, `show`, `whatchanged`, `shortlog`, `range-diff` | header converted; raw as an escape; `show` keeps the header, on a merge too; `shortlog` by committer |
| `domain/shortlog/group`, `domain/range-diff/interleave`, `diff-size` | order of `J 80` and `J é`; the bytes of both texts; two raw bytes that differ cost two lines |
| `application/primitives/internal/ambiguous-candidates` | a commit with a header is not converted |
| `application/commands/merge` | the lone-surrogate row flips: the file holds the byte |
| `domain/pretty/reencode.test.ts` | unchanged rows stay green |

**Properties** (`.claude/workflow/property-testing.md`, lenses 1, 3 and 4):

- `commit.properties.test.ts`, `tag.properties.test.ts`: any message and name bytes come back unchanged (200 runs).
- New `commit-text.properties.test.ts`: `commitText` never throws, and equals its input without an `encoding` header.
- `encoding.properties.test.ts`: `latin1Repaired` twice equals once; well-formed text without noncharacters is unchanged; the
  output's UTF-8 decodes with a `fatal` decoder and holds no noncharacter.

**Mutation**, one narrowed bucket at concurrency 1: `commit.ts`, `tag.ts`, `encoding.ts`, `charset.ts`, `commit-text.ts`,
`reencode.ts`, `create-commit.ts`, `sign-request.ts`, `escaped-text-file.ts`, `read-commit-data.ts`, `group.ts`, `interleave.ts`,
`diff-size.ts`, `serialize-bundle-header.ts`, `squash-message.ts` (domain), and the changed lines of the command files. Suites: each file's own, plus `rebase`, `rebase-merges`,
`cherry-pick`, `revert`, `stash`, `merge-log`, `merge-squash`, `bundle-create`, `log`, `blame`, `show`, `whatchanged`, `shortlog`, `range-diff`, `merge`,
`format-subst`, `archive`. A survivor on a label or a byte range is probed against git before its test is written (lesson 088).

## Out of scope

- **Raw reflog subjects (I1).** They ship as their own change, after this one (R-1507, D-14): a bytes-append member on the file system
  port, the memory adapter's `appendUtf8` (it decodes and rewrites the whole file), the reftable log codec, and `readReflog`.
  **What stays wrong until then:** a reflog subject holding a byte no charset names is written U+FFFD, as on main, on the files
  and the reftable backend; and a tsgit compaction of a reftable destroys such a byte in a log git wrote. Subjects of a
  commit whose text converts are right with this change. Pins:

  | Raw source `caf e9`, no header | git | tsgit, before and after this change |
  |---|---|---|
  | `rebase (pick)`, `(edit)`, `(continue)`, `(merge)` | `caf e9` | `caf ef bf bd` |
  | `cherry-pick`, `commit (cherry-pick)` | `caf e9` | `caf ef bf bd` |
  | `revert` | `Revert "caf e9"` | `Revert "caf ef bf bd"` |
  | `stash push`, `logs/refs/stash` | `WIP on main: … caf e9` | `WIP on main: … caf ef bf bd` |
  | reftable: git logs `arg e9`, then 12 tsgit commits | `arg e9` | `arg ef bf bd` |

- **`i18n.commitEncoding` on write (I2).** tsgit reads the key nowhere. The owner's fence: it makes this an L. Pins:

  | Config of the replaying repository | Source | git writes |
  |---|---|---|
  | `ISO-8859-1` | Latin-1 with header | header kept, `4a e9`, `caf e9` |
  | `ISO-8859-1` | UTF-8, no header | header added, converted to `e9` |
  | `ISO-8859-1` | raw `e9`, no header | header added, bytes kept, no warning |
  | `UTF-8`; or `i18n.logOutputEncoding` only | Latin-1 with header | UTF-8, no header |

- **32.115**, the bytes of a clean `cherry-pick`: next in the release order. `createPickCommit` is left alone.
- **32.116**, hooks of `cherry-pick` and `revert`, `COMMIT_EDITMSG` included.
- **`user.name` holding a raw byte (I3).** The config reader decodes it as U+FFFD; git writes `c3 a9` in the commit. It is config text,
  not commit text.
- **The `encoding` header of a tag.** Not pinned. Tag text is read as raw bytes, and written back so.
