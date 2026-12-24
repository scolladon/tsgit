# Design — commit text encoding

> Brief: replaying a commit whose bytes are not UTF-8 writes U+FFFD over them; git writes the text converted to UTF-8 (backlog 32.118).
> Status: self-reviewed ×2; two rows wait for the owner (1 and 8).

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
R-985 and R-987 keep escapes off the public **path** surface; `renderPatch` returns escapes since R-1494.
Doctrine D-1, D-3, D-5, D-6, D-7, D-10, D-11 and D-12 apply.

Pins: git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, `LC_ALL=C`, on macOS
(system iconv). "Proto" is a scratch copy of `src` with this design applied, on Node with the files ref backend, without
the reftable half, the `append` port member and the fix of `amendEditStop`. It is not kept.

## Requirements

1. Every commit tsgit writes from another commit's text holds the bytes git writes, author included.
2. Every state file, todo line and reflog subject holds the bytes git writes: converted text, or the raw bytes.
3. `parse` then `serialize` gives the same bytes back, whatever the bytes, so `writeObject(readObject(id))` keeps the id.
4. An all-UTF-8 commit costs no more to parse than on main.
5. The domain stays pure, and no option is added.

## Design

### Two mechanisms

```
                      READ                                          WRITE
commit bytes --parse--> CommitData (lossless, escapes) --commitText--> text --+--> state file, todo, reflog: encodeEscaped
                                                                              +--> commit object: repair, then encode
encoding ISO-8859-1    "caf\uDCE9"                      "café"                file 63 61 66 c3 a9   commit 63 61 66 c3 a9
no header              "caf\uDCE9"                      "caf\uDCE9"           file 63 61 66 e9      commit 63 61 66 c3 a9
```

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
| ` ISO-8859-1 ` with extra spaces | not trimmed: unknown, raw |
| `UTF-8`, `utf8`, any case | no conversion, raw |
| `mergetag` and other headers carried by an amend | copied raw, then repaired at write |
| new commit | never has an `encoding` header (`amendedExtraHeaders` drops it already; other writers pass `[]`) |

**Label table.** Labels are compared in lower case.

| Label | Conversion | Why |
|---|---|---|
| none, `utf-8`, `utf8` | none | git skips it |
| `iso-8859-1`, `iso8859-1`, `iso_8859-1`, `iso_8859-1:1987`, `iso-ir-100`, `csisolatin1`, `latin1`, `latin-1`, `l1`, `cp819`, `ibm819` | byte = code point, so `80` is U+0080 | WHATWG reads these as windows-1252 (`80` = U+20AC) and has no `latin-1` |
| `us-ascii`, `ascii`, `ansi_x3.4-1968`, `iso88591`, `x-cp1252`, `x-user-defined` | none: raw | WHATWG converts them; git's iconv refuses the high bytes or the name |
| any label holding white space | none: raw | `TextDecoder` trims, git does not |
| a label whose WHATWG decoder is UTF-16 | none: raw | row 8 |
| any other label `TextDecoder` knows (`fatal`, `ignoreBOM`) | that decoder | same result as git for `iso-8859-2`, `-5`, `-7`, `-8`, `-13`, `-15`, `koi8-r`, `koi8-u`, `macintosh`, `cp866`; pinned `shift_jis`, `euc-jp`, `iso-2022-jp`, `windows-1252` |
| any other label (`cp850`, `cp437`, `x-nope`) | none: raw | row 3 |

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
twice. The repair covers the whole commit: names, message, and the values of extra headers. Pinned: a `mergetag`
holding `e9` is written `c3 a9`. A signature is made over the repaired text.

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
| `merge --log`: shortlog lines | `c3 a9` | `c3 a9` | `FFFD` | same |
| `stash push`: `WIP on` commit; reflog | `c3 a9` | `c3 a9`; `e9` | `FFFD` | same |
| reflog subjects | `c3 a9` | `e9`; `c3 a9` after a meld | `FFFD` | same, but one row below |
| `COMMIT_EDITMSG` | `c3 a9` | `e9` | `FFFD` | same, without the template (R-1322) |
| bundle prerequisite comment | `c3 a9` | `e9` | `FFFD` | same for the header; the raw row needs part 5 |
| merge of a tag whose text holds `e9`: message and `mergetag` | — | `c3 a9` | `FFFD` | same |
| `readObject` then `writeObject`, commit or tag | same id | same id | `OBJECT_HASH_MISMATCH` | same id |
| `commit --amend`, `commit -C`, `--fixup`, `--squash`; todo `fixup -C` | pinned | pinned | no such surface | — |

The proto left 13 of main's 118 differing lines. Eight are `COMMIT_EDITMSG` (the template, and `cherry-pick --continue`,
which writes no such file: 32.116). Four come from the probe asking git for `--no-edit` and tsgit for an empty message. One is
real:

```
raw, edit stop, staged change, --continue      reflog
    git                                        rebase (continue): caf e9       from rebase-merge/message
    proto                                      rebase (continue): caf c3 a9    from the commit already repaired
```

git commits `rebase-merge/message` there: a hand-edited file is what it commits (pinned). `amendEditStop` reads HEAD's
message instead. It takes `state.message` now.

### Readers and writers of commit text

There is no single reader (lesson 038). Every consumer of `data.message` and `data.author`:

| Consumer | Gets the text through |
|---|---|
| rebase, cherry-pick, revert, `commit` concluding a pick, blame | `readCommitData` (`primitives/internal/read-commit-data.ts`) → converted there |
| `rebaseMergesTodo`, `merge-log` `subjectOf`, `buildSquashMessage`, stash `subject` (`stash.ts:222`), bundle `makePrerequisites`, `log` `entryOf` | their own `Commit` → each calls `commitText` |
| `treeOf`, `patch-id`, fast-forward checks | tree and parents only, no text |
| `show`, `whatchanged`, `shortlog`, `range-diff` | their own `Commit` → not converted here, see Out of scope |

Writers: every commit goes through `writeCommit` in `create-commit.ts` (`createCommit` and
`createCommitWithStoredHeaders` are its only callers, and no command builds a commit for `writeObject`). The repair lives
there. `writeObject` itself writes what it is given, as `git hash-object` does.

### `log`

`message`, `author` and `committer` hold the text `git log` prints. A byte that git prints unchanged, because no charset
names it, is an escape: `caf\uDCE9`. A caller gets the byte back with `charCode - 0xDC00`. Written to a terminal or
through `TextEncoder` it still gives U+FFFD, the same output as today.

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

Guard: `npm run bench:ab -- main HEAD 5 log.bench.ts blame.bench.ts`, reported in the PR. No bench pair is added: the
parse gets cheaper, so D-7's trigger is absent.

Browser bundle, scratch build with esbuild: 420,688 → 421,530 bytes gzip, so about +0.85 kB. The decode half of
`reencode.ts` moves to the domain core; the encoder tables stay reachable from `archive` only. The caps in
`.size-limit.json` are raised in a `chore(size):` commit if the clean build needs it.

### Changes

Sizes are changed lines, tests included. Each part is green alone. Order: 1, 2, 3, then 4 to 7 in any order, 8 last.

| # | Part | Commit | Size |
|---|---|---|---|
| 1 | Lossless parse and serialise, commits and tags | `fix(objects):` | 150 |
| 2 | `charset.ts`, `commit-text.ts` | `feat(objects):` | 230 |
| 3 | Repair where a commit is written or signed | `fix(commit):` | 170 |
| 4 | State files carry escapes | `fix(rebase):` | 180 |
| 5 | Readers convert | `fix(rebase):` | 250 |
| 6 | Reflogs carry escapes | `fix(reflog):` | 270 |
| 7 | `log` | `fix(log):` | 60 |
| 8 | Docs | `docs(...)` | 60 |

About 1,370 lines, more than half of them tests, plus about 350 lines of interop rows spread over the parts. That is above a
usual M. Part 6 is the one to move out first; until it ships, a raw reflog subject keeps U+FFFD.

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
- `reencode.ts`: `decodeText` calls `charsetDecoder` after its own UTF-16 branch, fixed-order labels included.
  Its encoder tables stay, and it keeps trimming labels. `export-subst` gains the ASCII rows of the label table.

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

**Part 5. Readers.**

- `readCommitData`: returns the grafted data with the three fields of `commitText`.
- `rebase-merges-todo.ts:65`, `merge-log.ts:97`, `stash.ts:222`, `bundle-create.ts:310`: `commitText(commit.data).message`.
- `serializeBundleHeader` (`src/domain/bundle/serialize-bundle-header.ts`): `encodeEscaped`.
- `commands/internal/squash-message.ts` `squashed`: passes `commitTextReader(commit.data)` as a new `read` field of
  `SquashedCommit`; `authorLines` (`src/domain/merge/squash-message.ts`) uses it in place of `decoder`. The raw `author`
  line stays the source, because git reads its date with `split_ident_line`.
- `rebase.ts` `amendEditStop` (`:3104`): `commitResolutionMessage(ctx, state.message)`.
- `merge.ts:412`: see row 1.
- Seam for 32.115: `createPickCommit` in `cherry-pick.ts` is **not edited**. It receives converted text through
  `readCommitData`, and still calls `sanitizeMessage`.

**Part 6. Reflogs.**

- `FileSystem` gains an optional `append?: (path, data: Uint8Array) => Promise<void>`, with the contract of `appendUtf8`.
  The three adapters implement it, and `wrap-fs-validator.ts` forwards it when it is there.
- The memory adapter's `appendUtf8` decodes the whole file and writes it back, which would damage a raw line: it becomes `append(encode(…))`.
- `appendReflogFile` (`record-ref-update.ts`) and `appendReflog` (`reflog-store.ts`): one shared helper. A line holding
  an escape goes through `fs.append`; every other line keeps `appendUtf8`. An adapter without `append` writes U+FFFD, as today.
- Reftable: `encodeLogData` (`reftable-writer.ts:884`) encodes name, email and message with `encodeEscaped`, and
  `decodeLogData` (`reftable-log.ts:132`) decodes them with `decodeEscapingInvalid`. Without the read half, tsgit's own
  compaction destroys the byte. That happens on main with a log git wrote:

```
git commit -m "arg\xe9"    reflog (reftable) 61 72 67 e9
12 tsgit commits later     same entry        61 72 67 ef bf bd
```

- `readReflog` (`reftable-ref-store.ts:285`): an entry holding an escape shows the decoded view and carries `raw`, as the
  files backend does. `applyReflogReplaceRecords` prefers `raw`, as `serializeReflogRewriteLineBytes` does. The public
  `ReflogEntry` does not change.

**Part 7.** `entryOf` (`log.ts:141`): one `commitText(commit.data)` call gives the three fields.

**Part 8.**

- `docs/design/domain-object-model.md:284`: the sentence that ends in "always decode message bodies as UTF-8", and the
  two after it, become: "We preserve `encoding` as an extra header. Parsing is lossless: a byte that is not UTF-8 becomes a lone surrogate `U+DC00 + byte`,
  and `commitText` converts names and message through the header where a command uses them." The identity line above it
  ("Name and email are UTF-8") gets the same exception.
- `docs/use/commands/log.md`, `docs/use/primitives/read-object.md`, `create-commit.md`: the escape and the repair.
- `docs/known-divergences.md`, "Rare configuration and edge input": the charset table row (`cp850` included), and the
  UTF-16 row if row 8 stands.
- `reports/api.json` regenerated.

### Public surface

| Member | Change |
|---|---|
| `readObject`, `walkCommits`, `walkCommitsByDate`: commit and tag strings | an escape where U+FFFD stood |
| `LogEntry.message`, `author`, `committer` | converted text; an escape for a byte no charset names |
| `blame` lines | the same, through `readCommitData` |
| strings of `show`, `whatchanged`, `shortlog`, `range-diff` | an escape where U+FFFD stood |
| `createCommit` | an escape or a noncharacter in the text is repaired; it was written as is, or as U+FFFD |
| `writeObject` | no longer throws `OBJECT_HASH_MISMATCH` on such a commit or tag |
| `FileSystem.append?` | new optional member |

No signature narrows, no member becomes required, and no returning method starts to throw. So nothing is breaking (D-6).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What public text holds for a byte no charset names (`log` on raw `e9`), and what a caller's text with an escape means | **a** the escape, out and in: `log` returns `caf\uDCE9`, and `commit` writes that back as `é`, like `git commit -m` does with the byte; the `wellFormed` call at `merge.ts:412` goes · **b** the escape in `readObject` only; commands return U+FFFD, and normalise caller text · **c** U+FFFD everywhere, plus byte fields on the commit and identity types | a | Git prints the byte unchanged, and an interop test can only rebuild that output from a lossless field (R-226, R-249). `renderPatch` already returns escapes (R-1494). With b, `log` cannot tell two commits apart, and copying an entry into `commit` repeats this bug. With c, `{ ...data, message }` writes stale bytes. Against a: `JSON.stringify` output holds `\udce9`, which strict parsers refuse, and `encodeURIComponent` throws on it. ASK(a\|b\|c): R-982 and R-985 refused both halves of a for paths (exposing the escape, accepting it from a caller), and `merge.ts:412` applies R-985 to a message; R-226 and R-249 rank the other way for commit text. |
| 2 | Where the text is converted | **a** the parser stays lossless, readers call `commitText` · **b** the parser converts · **c** each writer converts | a | It is git's own split: raw buffer, then `logmsg_reencode` at use. b breaks row 4 and puts charset code in every parse. c repeats the label rules in seven writers. Trade-off: fidelity -> a. Basis: R-226, D-12. |
| 3 | A charset the platform cannot decode, where git's iconv can (`CP850`) | **a** treat it as a failed conversion: raw, then repaired · **b** ship tables · **c** refuse | a | `82` becomes `c2 82` where git writes `c3 a9`; the byte can still be recovered. iconv knows hundreds of names, so b never ends. git does not refuse, so c adds a divergence. Where git's iconv fails too, a is git's result. Recorded in the ledger. Trade-off: bundle size over full parity -> a. Basis: R-934, which settled this for `export-subst`. |
| 4 | How a parsed commit serialises back to its bytes | **a** strings carry escapes, `serialize` is the exact inverse · **b** a `raw` field beside the text, as `ReflogEntry` has · **c** encode again from the header's charset | a | The codec cannot lose a byte. b writes stale bytes when a caller spreads the data. c is not exact: two Shift_JIS sequences can decode to one character. Trade-off: guarantee by construction -> a. Basis: D-12. |
| 5 | Where the repair lives | **a** `writeCommit`, and before signing · **b** each command · **c** `writeObject` | a | All commit writers pass there. c would change the id of an object a caller copies, which `git hash-object` never does. Trade-off: one place -> a. Basis: R-226, D-10. |
| 6 | How a raw reflog line reaches the disk | **a** optional `FileSystem.append?` · **b** required `append`, replacing `appendUtf8` · **c** read the log and write it back | a | c loses the atomic append git has. b breaks every custom adapter for a rare line. Trade-off: atomicity without a break -> a. Basis: D-12, D-6, precedent R-884 (optional port members). |
| 7 | Which returning commands convert | **a** `log` (and `blame`, which shares the reader) · **b** `show`, `whatchanged`, `shortlog`, `range-diff` too · **c** none | a | `log` is the row the backlog entry pins, and row 1 defines its fields. The others are one call each, but the owner's fence splits `log`/`show` output from this run. Trade-off: scope -> a. Basis: owner's fence in the brief. |
| 8 | `encoding UTF-16` on ASCII bytes | **a** keep the commit raw, so the replay succeeds; ledger row · **b** refuse as git does, with its stop state | a | git's refusal depends on the byte count. 182 bytes: `unable to parse commit author`, a stop with an empty `message` and no `author-script`. 183 bytes: the conversion fails and the replay succeeds. b needs a commit with no author through every stop writer, about 150 lines. No data is lost with a. ASK(a\|b): R-1170 puts it in "rare configuration and edge input"; D-3 and D-5 say a pinned refusal mismatch is folded and rarity is no reason to leave it. |
| 9 | The stderr warning | **a** `ctx.logger?.warn` with git's lines · **b** a result field · **c** nothing | a | b changes seven result types for a line of text. Trade-off: structured output -> a. Basis: precedent `detect-merge-renames.ts:155`, R-249. |
| 10 | Tag text, bundle comments, stash subjects, reftable compaction | **a** fold them · **b** ledger | a | Same decoder, same writer, damage proven for each. Trade-off: data integrity -> a. Basis: D-5, D-11. |

If the owner picks 1b: `entryOf` and `blame` end with `wellFormed`, `commit`, `stash push`, `merge` and the rebase
instruction messages normalise their caller text, and the `log` row of the interop suite is recorded in the ledger. Parts 1
to 6 do not change.

## Test strategy

**Interop, red first.** New `test/integration/commit-text-encoding-interop.test.ts` with
`test/integration/commit-text-fixtures.ts`: a raw commit through `runGit(['hash-object', '-t', 'commit', '-w', '--stdin'], { input })`
with a `Uint8Array`, one seed copied for each twin, `expectSameState` and `stateOf` from `rebase-patch-fixtures.ts` (they read Latin-1, so
bytes compare exactly), `runGitBytes` for objects. The snapshot covers every file in the table above (lesson 073), and
the conflicted work tree file for its label.

| Group, each × {`ISO-8859-1` header, no header} | Red on main |
|---|---|
| rebase: clean, squash, fixup, reword, hook-edited, `-r` with `merge -C` | commit, reflog |
| rebase stops: edit, conflict, squash conflict; then `--continue` | every state file, then the commit |
| edit stop with `rebase-merge/message` changed by hand, then `--continue` | the message committed |
| each stop started by one tool and continued by the other | the commit |
| cherry-pick: clean, `-n`, range conflict, `--continue`, concluded by `commit` | commit, `MERGE_MSG`, `sequencer/todo` |
| revert: clean, conflict, `--continue` | commit, `MERGE_MSG` |
| `merge --squash` and its commit, `merge --log`, `stash push`, bundle comment | file and commit |
| merge of a signed tag holding `e9` | message, `mergetag` |
| `log`, `blame -p` rebuilt from the fields with `encodeEscaped` | names, summary |
| reftable: raw reflog line, kept after compaction | the log |

Single rows, plain rebase:

- **Charsets**: `Shift_JIS` `83 65`, `EUC-JP`, `ISO-2022-JP`, `windows-1252` `80`, `latin1` `80 e9`, `latin-1`, `X-NOPE`, `UTF-8` + `e9`,
  `US-ASCII` + `80`, `Shift_JIS` truncated, a bad byte in another header, two `encoding` headers, a label with spaces.
  Only bytes on which macOS iconv and glibc agree.
- **Repair**: every row of the reject table, `EF BF BD`, `EF B7 B0`, and `c3 a9 e9 c3 a9`.

COMMIT_EDITMSG is compared without git's template (R-1322). A row expected to pass on main is a guard and is marked so (lesson 005):
UTF-8 text, and `EF BF BD` in the source.

**Unit.**

| Suite (`test/unit/`) | Rows |
|---|---|
| `domain/objects/commit.test.ts`, `tag.test.ts` | escapes in each field; same bytes back; BOM kept; no optional header, one, a folded signature |
| new `domain/objects/charset.test.ts` | one row per line of the label table |
| new `domain/objects/commit-text.test.ts` | first header wins; one row per field that can fail alone; headers untouched |
| `domain/objects/encoding.test.ts` | `latin1Repaired`: each range edge on both sides |
| `application/primitives/create-commit.test.ts`, `commands/internal/sign-request.test.ts` | repair per field; warning once, and none for clean text; signed payload equals stored payload |
| `commands/internal/`: `rebase-state`, `sequencer-state`, `merge-state`, `commit-hooks` | write then read an escape, per file |
| `application/primitives/`: `record-ref-update`, `reflog-store`, `reftable-ref-store`, `reftable-transaction` | raw line; adapter without `append`; expire keeps the bytes |
| the three adapter suites and `wrap-fs-validator` | `append`: creates, appends, refuses as `appendUtf8` |
| `domain/pretty/reencode.test.ts` | unchanged rows stay green |

**Properties** (`.claude/workflow/property-testing.md`, lenses 1, 3 and 4):

- `commit.properties.test.ts`, `tag.properties.test.ts`: any message and name bytes come back unchanged (200 runs).
- New `commit-text.properties.test.ts`: `commitText` never throws, and equals its input without an `encoding` header.
- `encoding.properties.test.ts`: `latin1Repaired` twice equals once; well-formed text without noncharacters is unchanged; the
  output's UTF-8 decodes with a `fatal` decoder and holds no noncharacter.

**Mutation**, one narrowed bucket at concurrency 1: `commit.ts`, `tag.ts`, `encoding.ts`, `charset.ts`, `commit-text.ts`,
`reencode.ts`, `create-commit.ts`, `sign-request.ts`, `escaped-text-file.ts`, `read-commit-data.ts`, `record-ref-update.ts`,
`reflog-store.ts`, `reftable-log.ts`, `reftable-writer.ts`, and the changed lines of the command files. Suites: each file's own, plus `rebase`, `rebase-merges`,
`cherry-pick`, `revert`, `stash`, `merge-log`, `merge-squash`, `bundle-create`, `log`, `blame`, `format-subst`, `archive`. A survivor
on a label or a byte range is probed against git before its test is written (lesson 088).

## Out of scope

- **`i18n.commitEncoding` on write.** tsgit reads the key nowhere. The owner's fence: it makes this an L. Pins:

  | Config of the replaying repository | Source | git writes |
  |---|---|---|
  | `ISO-8859-1` | Latin-1 with header | header kept, `4a e9`, `caf e9` |
  | `ISO-8859-1` | UTF-8, no header | header added, converted to `e9` |
  | `ISO-8859-1` | raw `e9`, no header | header added, bytes kept, no warning |
  | `UTF-8`; or `i18n.logOutputEncoding` only | Latin-1 with header | UTF-8, no header |

- **`show`, `whatchanged`, `shortlog`, `range-diff` on a commit with an `encoding` header.** The same fence. git prints `4a c3 a9`
  and `caf c3 a9` for `show`, `log --raw` and `shortlog`; tsgit returns U+FFFD on main, and an escape after this change. One
  `commitText` call in each closes it.
- **32.115**, the bytes of a clean `cherry-pick`: next in the release order. `createPickCommit` is left alone.
- **32.116**, hooks of `cherry-pick` and `revert`, `COMMIT_EDITMSG` included.
- **`user.name` holding a raw byte.** The config reader decodes it as U+FFFD; git writes `c3 a9` in the commit. It is config text,
  not commit text.
- **The `encoding` header of a tag.** Not pinned. Tag text is read as raw bytes.
