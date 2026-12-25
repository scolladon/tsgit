# Design — raw reflog subjects

> Brief: a reflog line that holds a byte outside UTF-8 loses it. tsgit writes U+FFFD, reads U+FFFD, and a compaction of a
> reftable destroys the byte in a log git wrote. git keeps every byte (backlog 32.119).
> Status: self-reviewed ×3. Rows 1 and 9 wait for the owner; the text below is written on their recommendation.

<!-- cspell:words FFFD udce xbdad xbdb xbfb -->

## Context

```
subject of a commit, no encoding header      63 61 66 e9
git writes in the reflog                     63 61 66 e9
tsgit, read from the commit                  "caf\uDCE9"            lossless since the commit-text change
tsgit, written in the reflog                 63 61 66 ef bf bd      <- this design
```

The commit text reaches the reflog intact. Three places then lose it:

| Place | Loss |
|---|---|
| `appendUtf8` on the `FileSystem` port | takes a string and encodes it, so an escape becomes U+FFFD |
| `decodeLogData` (`src/domain/refs/reftable/reftable-log.ts:132`), `encodeLogData` (`reftable-writer.ts:884`) | `decode` then `encode`: every rewritten record is damaged, whoever wrote it |
| `parseReflogEntryFromBytes` (`src/domain/reflog/reflog-format.ts:238`) | the display strings hold U+FFFD; the bytes survive in `entry.raw` only |

The tools exist: `decodeEscapingInvalid` and `encodeEscaped` (`src/domain/objects/encoding.ts`). A byte outside a UTF-8
sequence becomes the lone surrogate `U+DC00 + byte`, called **an escape** here, and goes back to that byte.

Rulings that bind: R-226 and R-249 (faithful data), R-1500 to R-1502 (escapes in commit text, out and in), R-1507 (this
change and its four pieces), R-818 (the memory adapter refuses a link at the leaf), R-1013 (a port change that is needed is
made required), R-985 and R-1512 (names stay well-formed). R-060 added `appendUtf8`. Doctrine D-2, D-5, D-6, D-10, D-11, D-12.

Pins: git 2.56.1, macOS arm64, `GIT_*` scrubbed with `env -i`, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off,
`gc.auto=0`, one `mktemp -d` per run. tsgit ran on copies of the same repositories. "Proto" is a scratch copy of `src` with this
design applied. It is not kept.

## Requirements

1. Every reflog line tsgit writes holds the message bytes git writes, on both backends.
2. No tsgit command changes the bytes of an entry it does not write: `reflog delete`, `reflog expire`, `stash drop`, a branch
   rename, and the compaction any ref write can trigger.
3. `readReflog`, `reflog` show and `stash list` return a string that gives back the bytes on disk.
4. The committer name and email of an entry follow 2 and 3.
5. An all-ASCII append costs one more scan of the line and nothing else.
6. The domain stays pure, and no option is added.

## Design

### Pin matrix

Bytes are shown as `\xNN`. Every sample commit below was stored with `hash-object`, so it holds the raw byte and has no
`encoding` header.

**Writers.** Identical on the files and the reftable backend, for git and for tsgit.

| Writer | git logs | main | proto |
|---|---|---|---|
| `cherry-pick` | `cherry-pick: caf\xe9` | `caf\xef\xbf\xbd` | as git |
| `commit -F` with `arg\xe9`; `commit({ message: 'arg\uDCE9' })` | `commit: arg\xe9` | `arg\xef\xbf\xbd` | as git |
| `revert` | `revert: Revert "h\xe9ad"` | `h\xef\xbf\xbdad` | as git |
| `update-ref -m`; `updateRef(…, { reflogMessage })` | `upd\xe9` | `upd\xef\xbf\xbd` | as git |
| `stash push` | `WIP on main: 4c611e6 h\xe9ad` | `h\xef\xbf\xbdad` | as git |
| `stash push -m 'st\xe9'` | `On main: st\xe9` | `st\xef\xbf\xbd` | as git |
| `rebase` | `rebase (pick): r\xe9b` | `r\xef\xbf\xbdb` | as git |
| `rebase (edit)`, `(continue)`, `(merge)`, `(reword)`, `commit (cherry-pick)`, files backend | the raw byte | U+FFFD | as git |

The last row is not a new pin. The two suites of the commit-text change cut the subject from the raw rows. With the cut
removed, all 205 tests pass on the proto.

`git commit` repairs the object (`arg\xc3\xa9`) and logs the subject as typed (`arg\xe9`). tsgit builds the reflog subject from the
message before the repair, so it has the same asymmetry.

**Readers**, on a log git wrote.

| Reader | git | main, files | main, reftable | proto, both |
|---|---|---|---|---|
| `reflog show` | `r\xe9b` | `r\uFFFDb`, bytes in `entry.raw` | `r\uFFFDb`, no `raw` | `r\uDCE9b` |
| `stash list` | `st\xe9` | `st\uFFFD` | `st\uFFFD` | `st\uDCE9` |
| committer `J\xe9 <a\xe9@x>` | unchanged | `J\uFFFD`, `a\uFFFD@x`, bytes in `raw` | `J\uFFFD`, `a\uFFFD@x`, no `raw` | `J\uDCE9`, `a\uDCE9@x` |

**Rewriters**, on a repository whose four logs git wrote with raw bytes.

| Operation | git, both backends | main, files | main, reftable | proto, both |
|---|---|---|---|---|
| `reflog delete HEAD@{1}` | all kept | all kept | **every raw byte of every log** becomes `\xef\xbf\xbd` | all kept |
| `reflog expire --expire=never --all` | all kept | all kept | destroyed | all kept |
| `stash drop stash@{1}` | all kept | all kept | destroyed | all kept |
| 12 commits by tsgit | not run | all kept | destroyed by the compaction | all kept |
| committer name and email, after a `reflog delete` | kept | kept | destroyed | kept |
| git's own `pack-refs --all`, 3 tables to 1 | all kept | — | — | — |

**Valid text lost by the same functions.** A message here is well-formed UTF-8, or ASCII.

| Message | git, both backends | main | Cause |
|---|---|---|---|
| `a  b<TAB>c` | `a b c` | `a  b<TAB>c` | `sanitizeReflogMessage` folds CR and LF only |
| `<VT>a<FF>` | unchanged | `a` | `trim()` removes more than git's `isspace` |
| `n` + U+00A0 | `n\xc2\xa0` | `n` | the same |
| `i` + U+3000 | `i\xe3\x80\x80` | `i` | the same |
| U+FEFF + `b` | `\xef\xbb\xbfb` | `b` | the same |
| a git entry ending in U+00A0, after tsgit's `reflog delete` | kept | files: kept; reftable: **lost** | `applyReflogReplaceRecords` sanitises entries it only copies |
| a git entry starting with U+FEFF, after any tsgit rewrite | kept | files: kept; reftable: **lost** | `decode` drops a leading BOM |
| 2,040 × `x`, then 20 × `é` (2,080 bytes) | files: whole; reftable: 2,048 bytes | whole on both | git cuts at half its block size |
| 2,041 × `x`, then 20 × `é` | reftable: 2,048 bytes, **the last one is `\xc3`** | whole | the same; git itself makes a raw byte |

The proto equals git on every row. The last row shows that a raw byte needs no odd commit: a long accented subject on a
reftable is enough.

### The codec

```
           files backend                                         reftable backend
write      serializeReflogLine -> encodeEscaped -> fs.append     encodeLogData: encodeEscaped per field
read       decodeField: ASCII copy, else decodeEscapingInvalid   decodeLogData: decodeEscapingInvalid per field
rewrite    entry.raw, verbatim (unchanged)                       decode, then encode: the exact inverse
```

`encodeEscaped(decodeEscapingInvalid(b))` equals `b` for any bytes. So a compaction keeps every record without knowing it does.

- `decodeEscapingInvalid` keeps a leading BOM. That closes the BOM row with no extra code.
- An escape stands for `80` to `FF` only. It can never bring in a line feed, a tab, `<` or `>`, so the one-line refusals of
  `serializeReflogLine` and `serializeIdentity` stay complete.
- A lone surrogate outside U+DC80–U+DCFF names no byte. It is still written as U+FFFD.
- A log key holds a ref name. `splitLogKey` and `encodeLogKey` keep `decodeSafeRefName` and `encode` (see "Out of scope").

### The port: `append` takes bytes

```ts
/** Append bytes to a file, creating parent directories and the file as needed. Never reads or
 *  re-encodes what the file already holds. Refuses a directory or a symbolic link at the leaf with
 *  PERMISSION_DENIED. Atomic per call for line-sized writes (relies on `O_APPEND`). */
readonly append: (path: string, data: Uint8Array) => Promise<void>;
```

It replaces `appendUtf8`, whose only two callers are the reflog appends. The name pairs with `write`, the bytes member. `appendUtf8` goes: no
caller would be left. This is row 1, and it is the only breaking part of the change.

| Adapter | Today | After |
|---|---|---|
| Node (`node-file-system.ts:1326`) | `appendFile(real, content, { encoding: 'utf-8', flag })` | `appendFile(real, data, { flag })`, twice; the retry after `ENOENT` does not change |
| Memory (`memory-file-system.ts:181`) | decodes the whole file, rewrites it | `write(path, concatBytes([stored, data]))` on the stored bytes; `readExistingUtf8` goes. The refusals still come from `write` (R-818) |
| Browser (`browser-file-system.ts:109`) | `write({ type: 'write', position: size, data: string })` | the same call with the bytes |
| `wrap-fs-validator.ts:211` | guards, delegates | the same |

The memory adapter damages bytes already in the file, so the member is needed there even if no new byte is raw:

```
file 63 e9 0a, then append "x\n"      main: 63 ef bf bd 0a 78 0a      proto: 63 e9 0a 78 0a
```

**The browser.** The File System standard (WHATWG, section 2.5, "write a chunk") accepts a `BufferSource` as `data`, copies it, and replaces the
buffer from `position`. A string is UTF-8 encoded by the same step. So tsgit passes bytes and does not rewrite the file itself.
`createWritable({ keepExistingData: true })` makes the browser copy the file to a temporary one and swap it on `close`; that is the
cost on main too. The only call that writes in place, `createSyncAccessHandle`, exists in a dedicated worker only.

### Two rules at the message

**Folding (row 7).** git's rule, pinned above: each run of space, tab, CR and LF becomes one space, and none is left at either
end. Vertical tab, form feed and every non-ASCII space are text.

```ts
const REFLOG_WHITESPACE_RUN = /[ \t\r\n]+/g;
export function sanitizeReflogMessage(message: string): string;   // same signature
```

It applies to a message tsgit writes, never to an entry it copies. `applyReflogReplaceRecords`
(`reftable-transaction.ts:639`) stops calling it: the files backend never did, and git keeps `a  b<TAB>c` when it rewrites a log
that already holds it (pinned on both backends). A caller of `writeReflog` whose message holds an embedded line feed is then
refused by `canonicaliseLogMessage`, as the files backend already refuses it.

**The cut (row 8), reftable only.** The folded message is cut at 2,048 bytes, half of `DEFAULT_BLOCK_SIZE`. git folds first: 2,047 × `x`, two
spaces, `yy` gives 2,047 × `x` and one space. The cut counts bytes and may split a character:

```ts
// src/domain/refs/reftable/reftable-writer.ts, beside canonicaliseLogMessage
export function cutLogMessage(message: string): string;
// 'x' * 2041 + 'é' * 20  ->  2,048 bytes; the last character is '\uDCC3'
```

`maybeAppendReflog` (`reftable-transaction.ts:548`) calls it after `sanitizeReflogMessage`. A message of at most 682 UTF-16 units is returned at
once: a unit is at most 3 bytes.

### `ReflogEntry.raw` stays, for the files backend

`message`, `name` and `email` now hold every byte, so no reader needs `raw`. The files rewriter does. git copies the committer
verbatim, and the fields cannot rebuild an odd one:

```
line on disk         … J<a@x> 1700000000 +0000<TAB>commit (initial): one
git reflog delete    … J<a@x> 1700000000 +0000<TAB>commit (initial): one
from the fields      … J <a@x> …
```

So `raw` keeps its type and its meaning, and only its comment changes. The reftable backend needs none: its records store the
name, the email and the message as separate counted fields.

### Every reader of a reflog string

Lesson 093. An escape is one UTF-16 unit for one byte, so each measure is checked.

| Reader | What it takes from the strings | Verdict |
|---|---|---|
| `reflog` show (`commands/reflog.ts:149`, `159`) | passes them through | escape reaches the caller |
| `reflog delete`, `expire` (`:225`, `:398`) | ids and timestamps | right |
| stash stack, `stash list` (`stash-ref.ts:44`) | `message`, passed through | escape reaches the caller |
| `stash drop` (`stash-ref.ts:88`) | copies entries; `raw` on files, fields on reftable | right |
| `dropStashEntry`'s chain repair | spreads the entry with a new `oldId`; `raw` stays true | right |
| `@{-n}` (`commands/internal/prior-checkout.ts:16`) | `startsWith`, `slice`, `indexOf(' to ')`: ASCII marks, positions within one string | the slice is a **ref name**: see below |
| `rev-parse @{n}`, `@{date}` (`rev-parse.ts:553`) | ids, timestamps | right |
| `push --force-if-includes` (`push.ts:644`) | ids, timestamps | right |
| fork point, `fsck` and `gc` roots, stash snapshot | ids | right |
| reftable `readReflog` (`reftable-ref-store.ts:285`) | `replace(/\n$/, '')` | right: an escape is never a line feed |
| `canonicaliseLogMessage` (`reftable-writer.ts:862`) | strips and looks for `\n`; `JSON.stringify` in the refusal | right |
| `encodeLogData` | the varint lengths | taken from the encoded bytes, not from the string |
| `parseReflogEntryFromBytes` | offsets | taken from the Latin-1 projection, before any decode |
| `serializeReflogRewriteLineBytes` without `raw` | encodes the string | `encodeEscaped` |
| branch rename and copy | files: bytes. reftable: records passed through | right with the codec |

**`@{-n}`.** git accepts a branch named `caf\xe9` and logs `checkout: moving from caf\xe9 to main`. tsgit reads the ref itself as
`refs/heads/caf\uFFFD`. With the escape, `checkout -` would return a `branch` holding the escape, where main returns U+FFFD.
`branchLeft` decodes the bytes of its slice with the decoder of the ref store, so the name stays the one the ref store gives (row 6).
`wellFormed` is not that spelling: for a character cut after two bytes (`caf\xe2\x82`) it gives two U+FFFD, and the ref store gives one.

**A TAB in the committer.** git accepts `J<TAB>X` as a name and looks for the message after the first `>`. `parseReflogLine` cut the line at
its first TAB, so the entry did not parse, and the next rewrite of the log lost it. The message TAB is now the first one after
the first `>` that a `<` precedes. A line with no such pair is cut at its first TAB, as before.

**A time past 32 bits.** A reftable keeps the time as a varint. The writer's varint kept 32 bits, so a rewrite turned 4300000000 into
5032704, and the reader refused more than 5 bytes. The writer now divides, and the reader takes any value up to 2^53 − 1. The writer
refuses a time that is not a whole number in that range. git takes a later time: `docs/known-divergences.md` records it.

**A long run of line feeds.** A copied entry is no longer folded, so `canonicaliseLogMessage` meets the message as the table holds it. Its
strip of the last line feeds walks back from the end: the regex it replaces took 5 s on 100,000 of them.

### Every writer of a reflog string

All of them reach one of two functions, so no command is edited but `prior-checkout.ts`.

| Path | Function |
|---|---|
| files: `updateRef`, `applyRefUpdates` (`set`, `delete`, `reflogOnly`), `clone`, `worktree add` | `commitRefUpdate` → `appendReflogFile` (`record-ref-update.ts:129`) |
| files: public `appendReflog` | `reflog-store.ts:17` |
| reftable: the same updates | `maybeAppendReflog` → `encodeLogData` |
| files: `reflogReplace` | `serializeReflogRewriteLineBytes` |
| reftable: `reflogReplace`, `reflogMerge`, `reflogCopy`, compaction (`mergeSegment`) | the record itself → `encodeLogData` |

`createPickCommit` is not touched.

### Cost

10,000 entries, a 65-character message, median, three interleaved runs. The machine was loaded (load average 11).

| Work | main | proto |
|---|---|---|
| build one files line, ASCII | 271 to 467 ns | 458 to 530 ns |
| decode one reftable record | 1,322 to 1,445 ns | 1,343 to 1,432 ns |
| encode one reftable record, no deflate | 2,484 to 3,241 ns | 2,756 to 2,897 ns |
| read and rewrite a 10,000-entry table | 64 to 90 ms | 69 to 76 ms |

On the same process and the same run the new line cost 8 to 94 ns more than the old one. That figure leaves the folding out. With it, one
new line costs about 370 ns more (10,000 entries, medians of 25 runs: 4.9 ms on main, 8.6 ms here), of which the fold is 330 ns. One append to a file was measured at 15 µs or more
by the session-cache design. The reftable rows are within noise. The ASCII path of the files parser
does not change. No bench pair is added: the added work is a scan in memory, once per entry (D-7, second counter-case).

Size, scratch build with esbuild, gzip: browser entry +31 B, Node entry +34 B, memory adapter +29 B, primitives entry +50 B, Node and
browser adapters −1 and −2 B. The chunks that grow are `domain`, `primitives` and the no-build browser bundle. A cap is raised in a
`chore(size):` commit if the clean build needs it.

### Changes

| # | Part | Commit | Size | Needs |
|---|---|---|---|---|
| 1 | `append` replaces `appendUtf8` | `feat(ports)!:` | 60, and 136 test lines renamed in 53 files | — |
| 2 | Files codec, and `@{-n}` | `fix(reflog):` | 180 | 1 |
| 3 | Reftable codec | `fix(reftable):` | 160 | — |
| 4 | Folding, and no folding of a copied entry | `fix(reflog):` | 120 | 3 |
| 5 | The cut | `fix(reftable):` | 90 | 3, 4 |
| 6 | Docs | `docs(...)` | 60 | all |

**Part 1.** `src/ports/file-system.ts`, the three adapters, `wrap-fs-validator.ts`, and the two callers with
`encodeEscaped(serializeReflogLine(entry, hexLength))`. Fixtures: the recording file system in
`test/unit/application/primitives/fixtures.ts:512`; `test/unit/ports/file-system.contract.ts:80`, `194`, `1234`, `1461`–`1502`;
`wrap-fs-validator.test.ts` and its properties sibling. Most of the renamed lines append a config section to a fixture.

**Part 2.** `reflog-format.ts`: `decodeField` returns `decodeEscapingInvalid(...)`; `serializeReflogRewriteLineBytes` without `raw` uses
`encodeEscaped`. `prior-checkout.ts`: `branchLeft`. The comments of `ReflogEntry.raw`, `parseReflogBytes` and `serializeReflogRewriteLineBytes`
stop saying that a display string loses bytes. The unit row "the display strings carry U+FFFD and raw carries the exact on-disk
bytes" flips to the escape. `textStateOf` (`test/integration/commit-text-fixtures.ts:246`) and `logsOf`
(`commit-text-stops-interop.test.ts:539`) lose their cut.

**Part 3.** `reftable-log.ts` `decodeLogData`: three calls. `reftable-writer.ts` `encodeLogData`: three calls.

**Part 4.** `sanitizeReflogMessage`; `applyReflogReplaceRecords` passes `entry.message`.

**Part 5.** `cutLogMessage`, called in `maybeAppendReflog`.

**Part 6.** `docs/design/reflog.md` section 4; `docs/design/ports-and-adapters.md` (the list that names `appendUtf8`);
`docs/understand/design-decisions.md`, `docs/understand/security.md`, `docs/use/errors.md` (the member's name);
`docs/use/commands/reflog.md` and `stash.md`, `docs/use/primitives/update-ref.md` and `internals.md` (the escape, out and in; the folding);
`docs/known-divergences.md`: the "(reflog)" row keeps its second half only (row 9); `reports/api.json` regenerated.

### Public surface

| Member | Change |
|---|---|
| `FileSystem.appendUtf8` | **removed**; `append(path, bytes)` is new and required (row 1) |
| `ReflogEntry.message`, `identity.name`, `identity.email` | an escape where U+FFFD stood; a leading BOM kept on reftable |
| `ReflogEntry.raw` | the same type, still files only |
| `message` of `stash list` | an escape where U+FFFD stood |
| `reflogMessage`, and every message that becomes a subject | an escape is written as its byte |

Only the first row is breaking (D-6).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | How bytes reach the end of a file through the port | **a** a required `append(path, bytes)`; `appendUtf8` is removed · **b** an optional `append?` beside `appendUtf8`; without it, read the file and write it back · **c** no new member: `appendUtf8` must write an escape as its byte | a | A custom adapter stops compiling under a, and the fix is one line. Under b it compiles, but its fallback loses `O_APPEND` and rewrites the log at each ref update, and `appendUtf8` stays for the fallback alone. Under c it compiles and goes on writing U+FFFD, with nothing to tell; R-1507 names a bytes member, which c is not. ASK(a\|b\|c): the choice breaks every implementer of a public port, so it is outward-facing; R-1013 chose the required member for `write`, and refused the optional one with a fallback. |
| 2 | What a reader returns for a raw byte | **a** the escape in `message`, `name` and `email`, on both backends · **b** U+FFFD, and `raw` extended to the reftable backend | a | `git reflog` prints the byte, and `stash list` has no `raw` to rebuild it from. The subject is commit text, which `log` already returns with escapes. b leaves the reftable rewriter with two copies of each field. Trade-off: raw-byte-in-public-commit-text -> escape-out-and-in. Basis: R-1502, R-1501. |
| 3 | What becomes of `ReflogEntry.raw` | **a** kept as it is, files only · **b** narrowed to the identity · **c** dropped | a | The files rewriter needs the identity region: git keeps `J<a@x>`, the fields give `J <a@x>`, so c loses bytes main keeps. b breaks a public type to save one slice per entry. Trade-off: reflog-raw-field -> keep-for-the-files-rewriter. Basis: R-226, DOCTRINE(D-6). |
| 4 | How a reftable rewrite keeps a record's bytes | **a** the escape codec on both sides · **b** carry each record's stored `log_data` bytes through the merge and copy them | a | The codec is an exact inverse, and it also serves the readers and the writers. b adds a second form of every record, and the readers would still need a. The measured cost of a is noise. Trade-off: reftable-log-rewrite -> escape-codec. Basis: R-1501, DOCTRINE(D-12). |
| 5 | How the browser adapter appends | **a** `createWritable({ keepExistingData: true })` and a write at the end, with bytes · **b** `createSyncAccessHandle` | a | The standard accepts bytes there. b exists in a dedicated worker only. Trade-off: browser-append -> positioned-write. Basis: PATTERN(src/adapters/browser/browser-file-system.ts), the WHATWG File System standard. |
| 6 | The branch name `@{-n}` reads from a subject | **a** its well-formed form · **b** the escape | a | It is a name, and the ref store gives names with U+FFFD. b changes the `branch` that `checkout -` returns to a name `branch list` does not show. Trade-off: raw-byte-in-name-from-commit-text -> well-formed-name. Basis: R-1512, R-985. |
| 7 | The folding rule of `sanitizeReflogMessage`, half of a row in the ledger | **a** git's whole rule, and no folding of a copied entry · **b** only stop `trim()` from eating bytes · **c** leave it | a | c still destroys valid UTF-8 that git wrote on a reftable. b edits the same expression and leaves `a  b` wrong in it. Trade-off: reflog-message-folding -> git-rule. Basis: DOCTRINE(D-5), DOCTRINE(D-11), R-226. |
| 8 | A message longer than half a reftable block | **a** cut it at 2,048 bytes, as git does · **b** leave it whole | a | The cut sits in the record builder this change edits, and only the escape can hold the split character it leaves. Trade-off: reftable-long-message -> cut-as-git. Basis: R-226, DOCTRINE(D-5), DOCTRINE(D-13). |
| 9 | The other half of that ledger row: a commit whose message starts with blank lines gets an empty subject | **a** leave it in the ledger · **b** fold it: `replaySubject` at the cherry-pick and rebase calls, `foldSubject` for `stash push` | a | It loses no byte. The cause is which line the commands pick, at about eleven calls in five command files, one of them the caller of `createPickCommit`, whose message bytes the next item rewrites. ASK(a\|b): D-11 says to fold a ledger row the change meets again; the brief bounds this change to the reflog files. |

## Test strategy

**Interop, red first.** New `test/integration/raw-reflog-interop.test.ts`. One seed per backend, copied for each tool. Logs are compared as
bytes: `readFileSync` of each file under `logs/` on the files backend, `runGitBytes` of
`git reflog show --format=%H%x00%gn%x00%ge%x00%gs <ref>` on the reftable one, for `HEAD`, each branch and `refs/stash`.

| Group, each × {files, reftable} | git command | Red on main |
|---|---|---|
| writers | `cherry-pick`, `commit -F`, `revert`, `update-ref -m`, `stash push`, `stash push -m`, `rebase` | all |
| rewriters, over logs git wrote | `reflog delete HEAD@{1}`, `reflog expire --expire=never --all`, `stash drop stash@{1}`, `branch -m`, `remote rename` | reftable |
| compaction | 12 commits by tsgit; the bytes of git's own entries before and after | reftable |
| identity | `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL` with `e9`, then `reflog delete` | reftable |
| readers | `reflog show`, `stash list`, rebuilt from the fields through `encodeEscaped` | both |
| folding | the six short rows of the valid-text table, through `update-ref -m` and `commit -F` | all |
| copied entries | a git entry ending in U+00A0, one starting with U+FEFF, then `reflog delete` | reftable |
| the cut | 2,040 and 2,041 × `x` then 20 × `é`; exactly 2,048 bytes; 2,047 × `x`, two spaces, `yy` | reftable |
| `@{-1}` over a branch named `caf\xe9` | `checkout -`; the returned name against main's | a guard: right today |

On files the rewriter rows and the long messages are guards, and they ran on main. Four rows ran on git or on neither tool, not on
tsgit: `remote rename` and `branch -m` over raw entries, the message of exactly 2,048 bytes, and the folding rows through
`commit -F`. Probe them before the plan calls them red or guard (lesson 005).

- `commit-text-encoding-interop.test.ts` and `commit-text-stops-interop.test.ts` lose their cut. That covers the rebase and
  cherry-pick stops.
- No row goes through the host iconv: no sample commit has an `encoding` header. So no row is gated by host for that.
- Node cannot pass a raw byte in `argv`. The rows of `update-ref -m`, `stash push -m` and the raw branch name go through
  `sh -c 'git … "$(printf "upd\351")"'`. The escape is octal, because `printf` in `dash` has no `\x`. They skip on Windows: not pinned there.
- The raw branch name runs on the reftable backend only. macOS refuses such a file name.
- No stub program is involved.

**Unit.**

| Suite (`test/unit/`) | Rows |
|---|---|
| `ports/file-system.contract.ts` | `append` over a file holding `e9` keeps it; raw bytes come back; the four rows of `appendUtf8`, with bytes; the refusal tables |
| `adapters/node`, `adapters/memory`, `adapters/browser` | the existing rows, renamed; the browser row reads the bytes given to `write` |
| `domain/reflog/reflog-format.test.ts` | an escape in each field, both parsers; a BOM kept; a rewrite without `raw`; one folding row per character: space, tab, CR, LF, VT, FF, U+00A0, U+FEFF |
| `domain/refs/reftable/reftable-log.test.ts`, `reftable-writer.test.ts` | a raw byte in each of the three fields alone, both ways; the varint is the byte length; the edges of `cutLogMessage`: 2,047, 2,048, 2,049 bytes, 682 and 683 units |
| `application/primitives/reftable-transaction.test.ts` | a rewrite of one log keeps the bytes of another; a copied entry is not folded |
| `application/commands/internal/prior-checkout-resolvers.test.ts` | the well-formed name |

**Properties** (lenses 1 and 4), in the existing siblings:

- `reflog-format.properties.test.ts`: any message bytes without LF, and any name and email bytes the grammar accepts, come back
  unchanged with `raw` dropped (200 runs). `sanitizeReflogMessage` twice equals once.
- `reftable-writer.properties.test.ts`: any bytes in the three fields come back unchanged. The generator in `arbitraries.ts` draws bytes
  and decodes them.
- `cutLogMessage`: the encoded result is a prefix of the encoded input, at most 2,048 bytes long.

**Mutation**, one narrowed bucket at concurrency 1: `reflog-format.ts`, `reftable-log.ts` (`decodeLogData`), `reftable-writer.ts`
(`canonicaliseLogMessage` to `encodeLogData`), `prior-checkout.ts`, `record-ref-update.ts`, `reflog-store.ts`, `memory-file-system.ts`
(`append`), the changed lines of `reftable-transaction.ts`, `node-file-system.ts` and `browser-file-system.ts`. Suites: each file's own, plus `ref-store`,
`reftable-ref-store`, `stash-ref`, `reflog` and `branch`. A survivor on the folding class or on the cut is probed against git before its test is
written (lesson 088).

## Out of scope

- **Ref names in a reftable.** A rewrite by tsgit also re-encodes the **names**, and two names that differ by a raw byte become one: a
  branch is lost. The brief fences names (R-982, R-985, R-987). It is not in the ledger. Pinned on main, for the owner to judge:

  ```
  git branch caf\xe8 (commit 1), git branch caf\xe9 (commit 2), then tsgit reflog delete HEAD@{0}
  git for-each-ref before:  1 refs/heads/caf\xe8   2 refs/heads/caf\xe9   2 refs/heads/main
  git for-each-ref after:   2 refs/heads/caf\xef\xbf\xbd                  2 refs/heads/main
  ```

  Locus: `decodeSafeRefName` in `src/domain/refs/reftable/reftable-block.ts`.
- **The empty subject after leading blank lines** (row 9). Same raw commit, `\n\n\nlead  x\nmore\n`:

  | Writer | git | proto |
  |---|---|---|
  | `cherry-pick`, `rebase (pick)`, `rebase (edit)` | `lead x` | empty |
  | `stash push` | `WIP on side: 0c75e05 lead x more` | `WIP on side: 0c75e05` |
  | `revert` | `Revert "lead x"` | the same as git |

- **`reftable.blockSize`.** git cuts at half the configured size: 512 bytes for `1024`. tsgit reads the key nowhere and writes 4,096-byte
  blocks, so its cut is always 2,048.
- **The message of a tag's reflog.** With `core.logAllRefUpdates=always`, git logs `tag: tagging 919e2b3 (three, 2023-11-14)`; tsgit logs
  `tag: t1` (`src/application/commands/tag.ts:124`, read, not run). Another text, not a lost byte.
- **A NUL in a message.** git truncates there and tsgit keeps the bytes. `reflog-interop.test.ts` already records it.
- **`user.name` holding a raw byte.** Config text: the config reader gives U+FFFD, as the commit-text design records.
- **`createPickCommit`** and the message bytes of a clean `cherry-pick`: the next item.
