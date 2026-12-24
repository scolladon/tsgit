# Plan — commit text encoding

> Source: design doc `docs/design/commit-text-encoding.md` · Rulings `R-1500` to `R-1510`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

<!-- cspell:words csisolatin DCFF -->

## Sizing rules

- Every part costs a full agent lifecycle, so it must earn it. No part is only tests: the interop, property and unit rows sit in the part whose code they
  exercise. The two docs parts have no `src/` delta and are standalone.
- A part lands in about 100 tool calls, 5 RED→GREEN cycles and 6 files. The design cuts seven parts; the six-file ceiling cuts them into seventeen. A path
  between backticks in a Context block is a file the part creates or edits; a read-only path is plain text.
- Interop files are shared by several parts on purpose: each part adds the rows its own code turns green.

## Order

```
design part   1          2          3     4            5                6                   7
plan part     1 -> 2 ->  3 -> 4 ->  5 ->  6 -> 7 ->    8 -> 9 -> 10 -> 11   ->   12 13 14 15 -> 16 -> 17
```

| Constraint | Why |
|---|---|
| 1 to 5 in order, nothing between | parsing is lossless from Part 1, so a replay would store the raw byte until Part 5 repairs it |
| 6 and 7 before 8 and 9 | `amendEditStop` starts to commit the message file, which reads as U+FFFD until Part 6 |
| 8 before 9 | converted text must survive the message file |
| 12 to 15 after 4 | they call `commitText`; their order among themselves is free. `blame` converts in Part 9 with its shared reader |
| 16, 17 last | they describe the result |

When each interop row turns green, measured on a prototype against git 2.56.1 on macOS:

| Row | raw (no header) | header |
|---|---|---|
| read then write back: commit, tag | 1, 2 | 1 |
| ambiguous id hint | 1 | 1 (never converted) |
| `cherry-pick -n`, stopped `revert`: MERGE_MSG | 1 | 9 |
| `merge --log`: MERGE_MSG; commit | 1; 5 | 1; 5 (never converted) |
| `rebase`, `fixup`, `reword`, `cherry-pick`, `revert`, clean | 5 | 9 |
| stops: `edit`, conflict | 6 | 9 |
| stops: `cherry-pick` range, squash conflict | 7 | 9 |
| `--continue` of `cherry-pick` and `revert` | 7 | 9 |
| hook-edited pick, `squash`, `merge -C`, `--continue` of a rebase, hand-edited message, pick concluded by `commit` | 8 | 9 |
| `stash push`: commit; reflog | 5; cut | 5; 10 |
| bundle comment | 10 | 10 |
| `merge --squash` and its commit | 11 | 11 |
| `blame` | 1 | 9 |
| `log`, `whatchanged`; `show` | 1; 1 | 12; 13 |
| `shortlog` | 14 | 14 |
| `range-diff`: status and subject; lines | 1; 15 | 15; 15 |

A row of a later part is not written early: it would be red in this part's gate.

## Scope fences

- `createPickCommit` in cherry-pick.ts is not edited: the next backlog item owns it.
- Nothing about reflogs, a bytes-append port member, the reftable codec, `i18n.commitEncoding` or the config reader. `appendUtf8` stays.
- merge-log.ts is not edited. The design and R-1508 list the `merge --log` lines among the converted text; git 2.56.1 leaves them raw (Part 5 holds the pin).
- git's sources are never opened: every table needed is copied in its part.
- No follow-up is filed. No breaking change: every commit is a plain `fix`, `feat` or `docs`.
- Probes that write run in a `mktemp` directory, never in the worktree.
- Phase gate, run by the session: `npm run validate`. New exports can trip the size caps: `rm -rf ./dist ./.wireit` before trusting a red `check:size`; a real
  overrun is raised in its own `chore(size):` commit.

## Part 1 — Commits parse and serialise losslessly

### Context

Needs nothing. Size about 150 lines. Files: `src/domain/objects/commit.ts`, `test/unit/domain/objects/commit.test.ts`,
`test/unit/domain/objects/commit.properties.test.ts`, `test/integration/commit-text-fixtures.ts` (new),
`test/integration/commit-text-encoding-interop.test.ts` (new), `test/integration/rev-parse-ambiguity-interop.test.ts`.

**Behaviour.** Parsing never converts; it only stops losing bytes. A byte outside a UTF-8 sequence becomes the lone surrogate
U+DC00 + byte ("an escape"), and serialising puts the byte back. So `writeObject(readObject(id))` keeps the id.

**Existing helpers** in src/domain/objects/encoding.ts, not edited here:

- `decodeEscapingInvalid(bytes: Uint8Array): string`: UTF-8, BOM kept, one escape per rejected byte.
- `encodeEscaped(text: string): Uint8Array`: its exact inverse. Any other lone surrogate is written as U+FFFD.
- `decodePreservingBom(bytes)`: what the parser calls now; it turns a rejected byte into U+FFFD.

**Edits in commit.ts** (lines checked against the code):

- `parseRequiredFields` (`:142`): the author value (`:167`) and the committer value (`:173`) go through `decodeEscapingInvalid`.
  `tree` and `parent` values keep `decodeLineValue`. Example: give `decodeLineValue` a sibling `decodeIdentityValue` with the same
  three parameters.
- `messageAfter` (`:117`): `decodeEscapingInvalid`.
- `parseOptionalHeaders(bytes, lines, startIndex)` (`:179`): decode once instead of once per line. When `lines[startIndex]` is
  `undefined` the lines are `[]`; otherwise `decodeEscapingInvalid(bytes.subarray(lines[startIndex][0])).split('\n')`. A line feed is
  never inside an escape or a sequence, so the lines are the same. This one call pays for the escaping decoder: do not go back to
  one call per line.
- `serializeCommitContent` (`:202`): `encodeEscaped` in place of `encode`.
- Limits kept: `serializeIdentity` still refuses a name holding `<` or `>`; `gpgsig` is still written last.

**New fixture file**, kept to what this part uses:

```ts
export type Source = 'header' | 'raw';                       // "encoding ISO-8859-1", or no encoding header
/** Writes the object whose bytes are `latin1`, one byte per character, and returns its id. */
export const writeRawObject = (dir: string, type: 'commit' | 'tag', latin1: string): ObjectId;
/** The bytes of a commit over HEAD's tree and parents. */
export const commitBytes = (dir: string, source: Source, message: string, name?: string): string;
```

`writeRawObject` calls `runGit(['-C', dir, 'hash-object', '-t', type, '-w', '--stdin'], { input: Buffer.from(latin1, 'latin1') })`.
`runGit` writes a string input as UTF-8, so the input must be bytes. Author and committer: name `J\xe9`, mail `a\xe9@x`, date
`1700000000 +0000`; message `caf\xe9\n\nb\xe9\n`. Repositories come from `buildTwins(build)`, `git`, `write`, `commitAll` and
`disposeStops` in test/integration/rebase-patch-fixtures.ts, which is not edited here. `runGitBytes` in
test/integration/interop-helpers.ts returns raw stdout. Every suite is wrapped in `describe.skipIf(!GIT_AVAILABLE)`.

**Ambiguity suite.** `writeSharing(repo, 'commit', prefix, template)` writes an object sharing a prefix; `@@` in the template is the
counter, and a Latin-1 `Buffer` template carries the raw byte. `candidateLine` and `tsgitOutcome` rebuild git's `hint:` lines.
`gitOutcome` reads stderr as UTF-8, so it cannot see the byte: read git's stderr as a `Buffer` with `spawnSync('git', …, { env: runGitEnv() })`
and compare it to `encodeEscaped` of the rebuilt lines. git prints the subject **unconverted** there, header or not: `e9` both times.

**What is wrong until Part 5, on purpose.** After this part a replay would write the raw byte `e9` into a new commit, where git
writes `c3 a9`. Parts 1 to 5 run in order with nothing between. Do not add an interop row for a written commit here.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED interop: `readObject` then `writeObject` keeps the id, header and raw. Fails: `OBJECT_HASH_MISMATCH`. It turns green after step 6.
2. RED interop: the ambiguity row for two commits sharing a prefix, header and raw. Fails: the hint holds `ef bf bd`. It turns green after step 4.
3. RED `commit.test.ts`: raw `e9` in the author name, author mail, committer name, committer mail, message, an extra header value and a
   folded signature line gives `\uDCE9` in that field. Fails: `decodePreservingBom` returns U+FFFD.
4. GREEN: the parse edits above.
5. RED `commit.test.ts`: parse then serialise gives the same bytes back for such a commit. Fails: `encode` writes `ef bf bd` for a lone
   surrogate.
6. GREEN: `encodeEscaped` in `serializeCommitContent`.
7. GUARD `commit.test.ts`: no optional header, one optional header, a folded signature, and a leading BOM in message, name and header line.
   They pass because the text is valid UTF-8; they hold the one-call decode of the optional headers.
8. GUARD `commit.properties.test.ts`: any message bytes and any name bytes without NUL, LF, `<` or `>` come back unchanged, 200 runs. Green
   after step 6 by construction; it holds the grammar.
9. REFACTOR: drop imports no longer used; keep functions under 20 lines.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/objects/commit.test.ts test/unit/domain/objects/commit.properties.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/rev-parse-ambiguity-interop.test.ts test/unit/domain/objects test/unit/application/primitives && npm run check:types && ./node_modules/.bin/biome check src/domain/objects/commit.ts test/unit/domain/objects/commit.test.ts test/unit/domain/objects/commit.properties.test.ts test/integration/commit-text-fixtures.ts test/integration/commit-text-encoding-interop.test.ts test/integration/rev-parse-ambiguity-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(objects): keep the bytes of a commit that are not UTF-8`

## Part 2 — Tags, and the text a merge takes, keep their bytes

### Context

Needs Part 1. Size about 90 lines. Files: `src/domain/objects/tag.ts`, `src/application/commands/merge.ts`,
`test/unit/domain/objects/tag.test.ts`, `test/unit/domain/objects/tag.properties.test.ts`,
`test/unit/application/commands/merge.test.ts`, `test/integration/commit-text-encoding-interop.test.ts`.

**Edits in tag.ts.** `parseTagContent` (`:62`): `decodeEscapingInvalid(content)` in place of `decodePreservingBom(content)`.
`serializeTagContent` (`:154`): `encodeEscaped` in place of `encode`. Tag text is never repaired and its `encoding` header is never read:
`git tag -F` stores `caf e9` as given.

**Edits in merge.ts.**

- `signedTagHeader` (`:1319`): `mergeTagHeader(decodeEscapingInvalid((await readRawObject(ctx, tag.id)).content))`. `TAG_DECODER` (`:1316`)
  goes.
- `settleMessage` (`:412`): `const given = opts.message === undefined ? undefined : wellFormed(opts.message)` becomes `opts.message`, and the
  comment above it goes. This is the only `wellFormed` call on commit text. The calls in pathspec-intake.ts, resolve-pathspec.ts and
  mv.ts take **paths**: they stay.
- The import on `:30` is `encodeEscaped, hasEscapedBytes, wellFormed`. The first two are used by `treeEntryOfEscaped`: only `wellFormed`
  leaves, and `decodeEscapingInvalid` joins.

`writeMergeMsg` already writes escapes as bytes, so MERGE_MSG is right as soon as `wellFormed` goes. A caller's text works both ways: an
escape is written as its byte. A lone surrogate outside U+DC80 to U+DCFF spells no byte and is still written as U+FFFD.

**merge.test.ts.** The row under "Given a conflicting merge whose caller message holds a lone surrogate" (`:1683`) flips. It asserts
U+FFFD today; it must assert the byte: `result.includes(0xff)` is true and the text starts with `msg ff end`. Retitle it "Then
.git/MERGE_MSG holds the byte the surrogate spells". The signed-tag rows start at `:5581` (`taggedRepo`, `mergeHeaders`).

**Interop file.** `writeRawObject(dir, 'tag', …)` exists in the fixture file; `git update-ref` names the tag.

Until Part 5 the `mergetag` header of a new merge commit holds the raw byte. Do not assert that byte; Part 5 asserts the repaired one.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `tag.test.ts`: raw `e9` in the tagger name, tagger mail, message, an extra header and the tag name gives an escape; parse then
   serialise gives the same bytes. Fails: U+FFFD.
2. RED interop: `readObject` then `writeObject` keeps the id of a tag holding `e9`. Fails: `OBJECT_HASH_MISMATCH`.
3. GREEN: the two swaps in `tag.ts`.
4. GUARD `tag.properties.test.ts`: any message and tagger name bytes come back unchanged, 200 runs, signature armor excluded from the
   generated message as the existing arbitrary does.
5. RED `merge.test.ts`: merging a signed tag whose message holds raw `e9`, the `mergetag` value holds no U+FFFD. Fails: `TAG_DECODER` puts one
   there. Assert the absence of U+FFFD, not the raw byte: Part 5 repairs it.
6. GREEN: `signedTagHeader`.
7. RED `merge.test.ts`: the flipped lone-surrogate row. Fails: `wellFormed` replaced the escape.
8. GREEN: `settleMessage`.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/objects/tag.test.ts test/unit/domain/objects/tag.properties.test.ts test/unit/application/commands/merge.test.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/objects/tag.ts src/application/commands/merge.ts test/unit/domain/objects/tag.test.ts test/unit/domain/objects/tag.properties.test.ts test/unit/application/commands/merge.test.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(objects): keep the bytes of a tag and of a merge message that are not UTF-8`

## Part 3 — Charset labels

### Context

Needs Part 1. Size about 130 lines. Files: `src/domain/objects/charset.ts` (new), `src/domain/pretty/reencode.ts`,
`test/unit/domain/objects/charset.test.ts` (new), `test/unit/domain/objects/charset.properties.test.ts` (new),
`test/unit/domain/pretty/reencode.test.ts`.

```ts
/** `undefined`: git's iconv would fail on these bytes. */
export type CharsetDecoder = (bytes: Uint8Array) => string | undefined;
/** `undefined`: no conversion, the text stays raw. */
export const charsetDecoder = (label: string): CharsetDecoder | undefined;
```

**Public or internal: internal.** Do not add it to src/domain/objects/index.ts; import it by its file path.

**Label table**, whole. Labels are compared in lower case:

| Label | Conversion | Why |
|---|---|---|
| none, `utf-8`, `utf8` | none | git skips it |
| `iso-8859-1`, `iso8859-1`, `iso_8859-1`, `iso_8859-1:1987`, `iso-ir-100`, `csisolatin1`, `latin1`, `latin-1`, `l1`, `cp819`, `ibm819` | byte = code point, so `80` is U+0080 | WHATWG reads these as windows-1252 (`80` = U+20AC) and has no `latin-1` |
| `us-ascii`, `ascii`, `ansi_x3.4-1968`, `iso88591`, `x-cp1252`, `x-user-defined` | none: raw | WHATWG converts them; git's iconv refuses the high bytes or the name |
| any label holding white space | none: raw | `TextDecoder` trims, git does not |
| a label whose WHATWG decoder is UTF-16 | none: raw | ruled: the replay succeeds |
| any other label `TextDecoder` knows (`fatal: true`, `ignoreBOM: true`) | that decoder | same result as git |
| any other label (`cp850`, `cp437`, `x-nope`) | none: raw | counts as git's failed conversion |

A decoder that throws on a byte returns `undefined`. The `catch` is the answer, not a swallowed error: the existing `strictDecoder` and
`tryDecode` in reencode.ts have the same shape.

**reencode.ts.** `decodeText(label, bytes)` receives a label already trimmed and lowered by `normalise`. After its `UTF16_LABELS` branch it
becomes: the platform decoder when that decoder's `encoding` is UTF-16 (`utf-16le`, `utf-16be` and their WHATWG aliases such as
`unicode` keep today's result), else `charsetDecoder(label)?.(bytes)`. Everything else stays: `LATIN1_LABELS` with its three labels,
`buildTable`, `charsetIdentity`, the encoders, and the trimming of labels. Do **not** widen that set to the eleven labels above: the row
`['l1', 'windows-1252']` of `charsetIdentity` pins the encoder side. `export-subst` gains the ASCII rows of the table.

`charsetDecoder` is used by `reencode.ts` in this part and by Part 4, so nothing is dead.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `charset.test.ts`: one row per line of the label table, with the bytes `80` and `e9` for the Latin-1 family (each of the eleven
   labels), `83 65` for `shift_jis`, `80` for `windows-1252` (U+20AC), a truncated `shift_jis` byte giving `undefined`, upper and mixed case,
   ` ISO-8859-1 ` with spaces, `utf-16`, `utf-16le`, `cp850`, `x-nope`. Fails: the module does not exist.
2. GREEN: `charset.ts`.
3. GUARD `charset.properties.test.ts`: over the labels of the table and any bytes the decoder never throws; for the Latin-1 family each
   character code equals its byte. 100 runs.
4. RED `reencode.test.ts`: `decodeToUtf8('us-ascii', [0x80])` is `undefined`. Fails: WHATWG reads `us-ascii` as windows-1252 and returns `e2 82 ac`.
5. GUARD `reencode.test.ts`: `unicode` and `utf-16le` decode as before. They pass today; they hold the UTF-16 branch through step 6.
6. GREEN: `decodeText`. Every existing row of the suite stays green.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/objects/charset.test.ts test/unit/domain/objects/charset.properties.test.ts test/unit/domain/pretty test/unit/application/commands/archive.test.ts test/unit/application/commands/internal/archive-subst.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/objects/charset.ts src/domain/pretty/reencode.ts test/unit/domain/objects/charset.test.ts test/unit/domain/objects/charset.properties.test.ts test/unit/domain/pretty/reencode.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`feat(objects): decode a commit charset label as git does`

## Part 4 — Commit text and its repair

### Context

Needs Part 3. Size about 200 lines. Files: `src/domain/objects/commit-text.ts` (new), `src/domain/objects/encoding.ts`,
`test/unit/domain/objects/commit-text.test.ts` (new), `test/unit/domain/objects/commit-text.properties.test.ts` (new),
`test/unit/domain/objects/encoding.test.ts`, `test/unit/domain/objects/encoding.properties.test.ts`.

```ts
// commit-text.ts
export type CommitText = Pick<CommitData, 'author' | 'committer' | 'message'>;
export const commitTextReader = (data: CommitData): ((bytes: Uint8Array) => string);
export const commitText = (data: CommitData): CommitText;
export const repairedCommitData = (data: CommitData): CommitData;
// encoding.ts, next to encodeEscaped
export const latin1Repaired = (text: string): string;
```

**Public or internal: internal**, all of them. Import by file path; the barrel does not change. `commitText` and `repairedCommitData` have no
caller in `src` until Parts 5 and 9. The dead-code check runs in the phase gate, not in this part's gate.

**`commitTextReader`.** git converts the whole commit buffer or none of it:

| Case | git |
|---|---|
| header converts every byte | author, committer and message converted |
| one bad byte anywhere, in another header too | the whole commit stays raw |
| two `encoding` headers | the first one counts |
| ` ISO-8859-1 ` with extra spaces | not trimmed: unknown, raw |
| `UTF-8`, `utf8`, any case | no conversion, raw |

It finds the first extra header with key `encoding`, takes `charsetDecoder(value)`, then tries it on `encodeEscaped` of every field: both
names, both mails, message, `gpgSignature`, and the key and value of every extra header. No header, no decoder or one failure returns
`decodeEscapingInvalid`. Otherwise it returns the decoder, falling back to `decodeEscapingInvalid(bytes)` when the bytes handed in later do not
convert.

**`commitText`** returns the three fields only, so it is not applied twice to a whole `CommitData` by accident. When nothing converts it returns
the fields of `data` as they are, without encoding anything: a commit without the header must cost one search in a mostly empty list.
Find the decoder once, not once per field.

**`latin1Repaired`** is git's commit writer check. A sequence git accepts is kept; every byte of anything else becomes its Latin-1 code
point: `e9` gives `c3 a9`. Accepted:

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

Rejected although they fit the table, the 66 non-characters: `EF B7 90` to `EF B7 AF` (U+FDD0 to U+FDEF); `EF BF BE` and `EF BF BF`; and U+1FFFE,
U+1FFFF, … U+10FFFF. `EF BF BD` (U+FFFD) and `EF B7 B0` (U+FDF0) are kept. On a string with escapes the whole rule is one expression:

```ts
/[\p{NChar}\uDC80-\uDCFF]/gu   // each match -> one character per byte of encodeEscaped(match)
```

With the `u` flag a paired surrogate never matches. `NChar` is Unicode's short name for the 66 code points. This is **not** `gitPickerSequenceLength`, which rejects only U+FFFE and U+FFFF: git has
two different functions. Do not merge them.

**`repairedCommitData`** repairs both names, both mails, the message and the values of the extra headers. It leaves the header keys and
`gpgSignature` alone. When nothing changes it returns `data` itself: Part 5 compares the reference to decide on the warning.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `encoding.test.ts`: `latin1Repaired` on each edge of the accept table, both sides, and on each reject group; `c3 a9 e9 c3 a9` gives
   `é`, `é`, `é`; U+FFFD and U+FDF0 are kept; an astral character is kept. Fails: no such export.
2. GREEN: `latin1Repaired`.
3. GUARD `encoding.properties.test.ts`: twice equals once; well-formed text without a non-character is unchanged; the UTF-8 of the output
   decodes with a `fatal` decoder and holds no non-character. 200 runs.
4. RED `commit-text.test.ts`: header `ISO-8859-1` converts names, mails and message; the first of two headers wins; one row per field that can
   fail alone (a truncated `Shift_JIS` byte in each name, each mail, message, signature, header key, header value) leaves all raw; no header
   gives the same strings; only three keys come back; the reader falls back to escapes on bytes it cannot convert. Fails: no module.
5. GREEN: `commitTextReader`, `commitText`.
6. RED `commit-text.test.ts`: `repairedCommitData` per field; keys and signature untouched; clean data returns the same reference
   (`toBe`). Fails: no such export.
7. GREEN: `repairedCommitData`.
8. GUARD `commit-text.properties.test.ts`: `commitText` never throws for any label and bytes, and equals its input without an `encoding` header.
   100 runs. Arbitraries live in the directory's arbitraries.ts; reuse `arbAuthorIdentity` and `arbExtraHeader`.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/objects/commit-text.test.ts test/unit/domain/objects/commit-text.properties.test.ts test/unit/domain/objects/encoding.test.ts test/unit/domain/objects/encoding.properties.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/objects/commit-text.ts src/domain/objects/encoding.ts test/unit/domain/objects/commit-text.test.ts test/unit/domain/objects/commit-text.properties.test.ts test/unit/domain/objects/encoding.test.ts test/unit/domain/objects/encoding.properties.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`feat(objects): read commit text through its encoding header`

## Part 5 — A commit is repaired where it is written or signed

### Context

Needs Parts 1, 2 and 4, right after them. Size about 250 lines with the interop rows. Files:
`src/application/primitives/create-commit.ts`, `src/application/commands/internal/sign-request.ts`,
`test/unit/application/primitives/create-commit.test.ts`, `test/unit/application/commands/internal/sign-request.test.ts`,
`test/integration/commit-text-fixtures.ts`, `test/integration/commit-text-encoding-interop.test.ts`.

**create-commit.ts.** `writeCommit(ctx, input, extraHeaders)` (`:92`) builds the `CommitData`; `createCommit` and
`createCommitWithStoredHeaders` are its only callers, and every commit writer passes there. `writeObject` receives
`repairedCommitData(data)`. When the returned reference differs from `data`, one call to `ctx.logger?.warn?.(…)`, once per commit, with git's
three lines joined by line feeds:

```
Warning: commit message did not conform to UTF-8.
You may want to amend it after fixing the message, or set the config
variable i18n.commitEncoding to the encoding your project uses.
```

`warnRenameLimit` in detect-merge-renames.ts is the pattern. `assertCommitInput` does not change. `writeObject` itself writes what it is
given, as `git hash-object` does: no repair there. Keep the Stryker comment above the `gpgSignature` spread.

**sign-request.ts.** `signCommitData(ctx, config, data, signKey)` (`:77`) signs `serializeCommitContent` of `repairedCommitData(data)`, without a
warning, so the signed payload equals the stored one. `stubCommandRunner` in the suite records what a signer receives.

**Fixture file.** Add the histories below and the comparison. Reuse from rebase-patch-fixtures.ts: `buildTwins`, `git`, `write`,
`commitAll`, `DATED_ENV`, `disposeStops`; the committer clock is `vi.useFakeTimers({ toFake: ['Date'] })` at `1_700_000_000_000`, as `stopBothOver`
does, so both tools write the same ids.

- `amendRaw(dir, source, message, name?)`: rewrites the commit just made over its own tree and parents with `writeRawObject`, then
  `git reset -q --hard <id>`.
- `cleanHistory(source)`: `base` adds `c`; main then adds `m`; side adds `a` (message `caf\xe9\n\nb\xe9\n`) and `b` (`s\xe9cond\n`); side checked out.
- `conflictHistory(source)`: `base` adds `c`; main and side both edit it (side: `caf\xe9…`); then side adds `n` (`n\xe9xt\n`).

**Which rows turn green here** (measured on a prototype against git 2.56.1). Only commit bytes; a **header** row still has a wrong reflog
subject and wrong state files until Part 9, so do not assert header rows here except where listed.

| Row | Label |
|---|---|
| raw: `rebase` clean, `fixup`, `reword`, `cherry-pick` clean, `revert` clean | RED |
| raw: `stash push`: the `WIP on` commit. Header: the same commit bytes, not its reflog | RED |
| merge of a signed tag holding `e9`: message and `mergetag` | RED |
| `merge` with message `caf\uDCE9`, against `git merge -F <file>` holding `caf e9` without a final line feed: clean | RED |
| the same merge stopped on a conflict: MERGE_MSG holds `e9` | GUARD, green since Part 2 |
| `merge --log`, clean, header and raw; and one `Shift_JIS` commit `83 65` | RED |
| `merge --log` stopped on a conflict, header and raw: MERGE_MSG | GUARD, green since Part 1 |
| raw: `cherry-pick -n` and a stopped `revert`: MERGE_MSG | GUARD, green since Part 1 |
| a label git cannot use, message `83 65` or `e9`: `X-NOPE`, `UTF-8`, `US-ASCII` with `80`, truncated `Shift_JIS`, `Shift_JIS` with a bad byte in another header, ` ISO-8859-1 ` with spaces | RED |
| repair: every reject group of the table in Part 4 (`e9`, `c0 80`, `e0 80 80`, `ed a0 80`, `f4 90 80 80`, `ef b7 90`, `ef bf be`, `f0 9f bf be`), and `c3 a9 e9 c3 a9` | RED |
| `ef bf bd`, `ef b7 b0`, plain UTF-8, plain UTF-8 with a `UTF-8` header | GUARD, green on main |

**`merge --log` is pinned raw.** git 2.56.1 does not convert those lines: MERGE_MSG of a stopped merge holds `* side:\n  caf e9` for a commit
**with** the ISO-8859-1 header, and a clean merge over a `Shift_JIS` commit `83 65` stores `c2 83 65`, the repaired raw bytes. merge-log.ts is
therefore not edited in this plan: do not add `commitText` to it.

**Traps.**

- A raw reflog subject keeps U+FFFD by decision. Cut it before comparing a raw row: `content.replace(/\t.*$/gm, '\t')` on files under logs only.
  The ids, the committer and the number of lines are still compared. This part compares commit bytes with
  `runGitBytes(['-C', dir, 'cat-file', 'commit', 'HEAD'])` and leaves the full snapshot to Part 6.
- Resolve every id before git runs: git moves the branches of its own copy only, but a name resolved afterwards names another commit.
- The signed tag: set `gpg.program` to `false` in the history. Without it the verifier's error text, which names a home directory, lands in the
  message and differs between the tools.
- `reword` needs a `message` in tsgit. git keeps the text its editor opened with, which is already repaired: pass `caf\u00e9\n\nb\u00e9\n`.
- git's side of an interactive rebase: rewrite its **own** todo so the subjects stay byte for byte. Use the environment `DATED_ENV` without
  `GIT_SEQUENCE_EDITOR` (it wins over the config) and
  `-c sequence.editor=f() { LC_ALL=C sed '1s/^pick/reword/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`.
  `gitRebaseTodo` types ids without subjects, which makes git-rebase-todo differ for a reason unrelated to this change.
- Use only bytes on which macOS iconv and glibc agree. `cp850` is not one: it goes to the ledger, not to a row.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `create-commit.test.ts`: an escape in each name, each mail, the message and a stored header value is written repaired; a non-character in
   the message too. Fails: the raw byte, or the non-character, is stored.
2. RED `create-commit.test.ts`: a logger receives the three lines once for such a commit; none for clean text; no logger does not throw.
   Fails: nothing is logged.
3. RED interop: the RED rows of the table. Fail: the commit holds `e9` (Part 1) where git holds `c3 a9`.
4. GREEN: `writeCommit`.
5. GUARD interop: the GUARD rows of the table, for the reason given there.
6. RED `sign-request.test.ts`: `signCommitData` on data with an escape hands the signer the bytes `writeCommit` stores without `gpgsig`. Fails: the
   payload holds the raw byte.
7. GREEN: `signCommitData`.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/primitives/create-commit.test.ts test/unit/application/commands/internal/sign-request.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-signing-interop.test.ts test/integration/merge-message-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/create-commit.ts src/application/commands/internal/sign-request.ts test/unit/application/primitives/create-commit.test.ts test/unit/application/commands/internal/sign-request.test.ts test/integration/commit-text-fixtures.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(commit): write the bytes git writes for text that is not UTF-8`

## Part 6 — Rebase state files carry the bytes

### Context

Needs Part 1; runs after Part 5. Size about 220 lines. Files: `src/application/primitives/internal/escaped-text-file.ts` (new),
`src/application/commands/internal/rebase-state.ts`, `test/unit/application/commands/internal/rebase-state.test.ts`,
`test/integration/rebase-patch-fixtures.ts`, `test/integration/commit-text-fixtures.ts`,
`test/integration/commit-text-stops-interop.test.ts` (new).

```ts
export const readEscapedText = (ctx: Context, path: string): Promise<string>;       // fs.read, decodeEscapingInvalid
export const writeEscapedText = (ctx: Context, path: string, text: string): Promise<void>;   // encodeEscaped, fs.write
```

**Internal.** Do not add them to src/application/primitives/index.ts. `ctx.fs.write` returns a `FileStat`: await it and return nothing. An absent
file throws the same `FILE_NOT_FOUND` as `readUtf8`. Unlike `readUtf8` a leading BOM is kept, as git keeps it.

**rebase-state.ts, symbol by symbol** (line in the file today):

| Symbol | Change |
|---|---|
| `writeRebaseStop` (`:243`), `writeRescheduled` (`:287`), `writeRebaseBegun` (`:355`) | the local `write` helper calls `writeEscapedText`; the direct `ctx.fs.write(…, encodeEscaped(…))` of `patch` and MERGE_MSG use it too |
| `writeRefusedLineFiles` (`:329`) | the message-squash write (`:338`) |
| `writeOrRemove` (`:405`) | its write (`:410`); this covers author-script, message and message-fixup |
| `readLiveTodoText` (`:238`), `readTodoSides` (`:468`), `readLiveTodoLines` (`:483`) | `readEscapedText` |
| `readRebaseState` (`:490`) | author-script and message |
| `readMessageSquash` (`:544`) | `readEscapedText` |

Files that hold only ids keep `readUtf8` and `writeUtf8`: refs-to-delete, rewritten-list, autostash, current-fixups, rewritten-pending,
head-name on read, and `liveTodoHoldsNoLine`. The bytes of an all-UTF-8 file do not change.

**Fixtures.** `stateOf(dir)` in rebase-patch-fixtures.ts is **not exported today**: export it, change nothing else there. It reads every file under
.git as Latin-1 except the object store, hooks, info, config, description, index (compared as `ls-files --stage`) and COMMIT_EDITMSG.
In commit-text-fixtures.ts add:

- `expectSameTextState(run, source)`: `stateOf` of both copies; for `raw`, the subjects of files under logs are cut (`/\t.*$/gm`). For `header` nothing
  is cut.
- `editMsgOf(dir)`: COMMIT_EDITMSG as Latin-1, lines starting with `#` dropped and the end trimmed (git's template is not written by tsgit).
- `rebaseBoth(run, lines)`: git through the `sequence.editor` rewrite with `sed`, tsgit through `repo.rebase.run({ upstream, interactive })`.
  The recipe: environment `DATED_ENV` without `GIT_SEQUENCE_EDITOR`, and
  `-c sequence.editor=f() { LC_ALL=C sed '1s/^pick/edit/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`. Resolve ids before git runs.

**Rows, raw source only** (measured): after this part an `edit` stop and a conflict stop leave the same state as git: MERGE_MSG,
git-rebase-todo and its backup, done, message, author-script, the conflict label in the work tree file. What git writes in each is `e9`.
A **squash** conflict stop still differs in SQUASH_MSG until Part 7. A **header** row differs everywhere until Part 9. `--continue` differs until
Part 8. Do not assert those yet.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `rebase-state.test.ts`: write then read an escape, one row per file: message, author-script (name and mail), git-rebase-todo, its backup, done,
   message-squash, message-fixup; assert the byte on disk with `ctx.fs.read`, then the string `readRebaseState`, `readLiveTodoLines` and
   `readMessageSquash` return. One row each for the three writers of the table. Fails: `writeUtf8` writes `ef bf bd`.
2. RED interop: conflict stop and `edit` stop, raw, whole state plus the conflicted file `c`. Fails: the five text files hold `ef bf bd`.
3. GREEN: `escaped-text-file.ts`, then the table.
4. GUARD interop: the same two stops with plain UTF-8 messages. They pass on main; they hold the all-UTF-8 bytes.
5. REFACTOR: `encodeEscaped` leaves the imports of `rebase-state.ts`.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/rebase*.test.ts test/integration/commit-text-stops-interop.test.ts test/integration/rebase-stop-messages-interop.test.ts test/integration/rebase-patch-file-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/escaped-text-file.ts src/application/commands/internal/rebase-state.ts test/unit/application/commands/internal/rebase-state.test.ts test/integration/rebase-patch-fixtures.ts test/integration/commit-text-fixtures.ts test/integration/commit-text-stops-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(rebase): keep the bytes of a stopped commit in the state files`

## Part 7 — Sequencer, merge and squash state files carry the bytes

### Context

Needs Part 6. Size about 150 lines. Files: `src/application/commands/internal/sequencer-state.ts`,
`src/application/commands/internal/merge-state.ts`, `test/unit/application/commands/internal/sequencer-state.test.ts`,
`test/unit/application/commands/internal/merge-state.test.ts`, `test/unit/application/commands/commit.test.ts`,
`test/integration/commit-text-stops-interop.test.ts`.

`readEscapedText(ctx, path)` and `writeEscapedText(ctx, path, text)` are in src/application/primitives/internal/escaped-text-file.ts.

| File | Symbol | Change |
|---|---|---|
| sequencer-state.ts | `writeSequencerTodo` (`:76`) | `writeEscapedText` |
| sequencer-state.ts | `readTodoLines` (`:88`) | `readEscapedText` |
| merge-state.ts | `readMergeMsg` (`:126`), `readSquashMsg` (`:148`) | `readEscapedText` |
| merge-state.ts | `writeSquashMsg` (`:155`) | `writeEscapedText` |
| merge-state.ts | `writeMergeMsg` (`:75`) | already writes the byte; use `writeEscapedText` so `encodeEscaped` leaves the imports |

The head, abort-safety and opts files of the sequencer, MERGE_HEAD, MERGE_MODE and ORIG_HEAD hold ids or flags: they keep `readUtf8` and
`writeUtf8`. The cherry-pick test that makes `ctx.fs.writeUtf8` fail for the sequencer directory (cherry-pick.test.ts `:3154`) stays green: the
opts write still goes through it.

**commit.test.ts `:1367`**, "Given an unreadable SQUASH_MSG and a given message", makes `ctx.fs.readUtf8` throw for SQUASH_MSG. That file is
read through `ctx.fs.read` now, so the spy would guard nothing: spy on `read` instead, same condition.

**Rows, raw source** (measured), whole state through `expectSameTextState(run, 'raw')` in test/integration/commit-text-fixtures.ts:

- `cherry-pick side~2..side` stopped on its first commit: the sequencer todo and MERGE_MSG hold `e9`.
- then `--continue`: the commits hold `c3 a9`. tsgit writes no COMMIT_EDITMSG there (a separate item): leave that file out.
- `revert` stopped on a conflict, then `--continue`: the commit. Leave COMMIT_EDITMSG out for the same reason.
- a `squash` member that conflicts: SQUASH_MSG and message-squash. git: the first member reads `c3 a9`, the next `e9`, because the first one is
  already committed and repaired.

`createPickCommit` in cherry-pick.ts is **not edited**, in this part or any other. SQUASH_MSG of `merge --squash` stays wrong until Part 11, and
a stopped pick concluded by `commit` until Part 8: do not assert them. Header rows wait for Part 9.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `sequencer-state.test.ts`: a todo subject holding an escape is on disk as its byte and comes back. Fails: `ef bf bd`.
2. RED `merge-state.test.ts`: SQUASH_MSG written with an escape holds the byte and reads back; MERGE_MSG holding `e9` reads as an escape. Fails: U+FFFD.
3. RED interop: the rows above. The stopped `revert` alone is a GUARD, green since Part 1: MERGE_MSG was already written with `encodeEscaped`; its
   `--continue` is RED because `readMergeMsg` returns U+FFFD.
4. GREEN: the table.
5. GUARD `commit.test.ts`: the spy moves to `read`; the commit never reads the draft, so it passes. Prove it bites: in a scratch run without a given
   message the same spy makes `commit` throw. Do not commit that run.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/internal/merge-state.test.ts test/unit/application/commands/commit.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/merge*.test.ts test/integration/commit-text-stops-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/sequencer-state.ts src/application/commands/internal/merge-state.ts test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/internal/merge-state.test.ts test/unit/application/commands/commit.test.ts test/integration/commit-text-stops-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(cherry-pick): keep the bytes of a stopped commit in the state files`

## Part 8 — The message file, and what an edit stop commits

### Context

Needs Parts 5, 6 and 7. Size about 200 lines. Files: `src/application/commands/internal/commit-hooks.ts`, `src/application/commands/rebase.ts`,
`test/unit/application/commands/internal/commit-hooks.test.ts`, `test/unit/application/commands/rebase.test.ts`,
`test/integration/commit-text-encoding-interop.test.ts`, `test/integration/commit-text-stops-interop.test.ts`.

**commit-hooks.ts.** The four writes and three reads of COMMIT_EDITMSG go through `writeEscapedText` and `readEscapedText`
(src/application/primitives/internal/escaped-text-file.ts): `applyCommitMessageHooks` (`:72`, two writes, one read), `writeEditMsg` (`:92`),
`applyPickMessageHook` (`:111`, one read), `applyEditorMessageHook` (`:121`, one read, one write). git's file holds `e9` for a raw source. The
template git appends is not written, by an earlier decision.

**rebase.ts `amendEditStop`** (`:3103`, the call on `:3111`). It reads HEAD's message today. git commits what rebase-merge/message holds, hand edits
included:

```
edit stop, "from-file" written to rebase-merge/message, staged change, --continue
    git     commit message   from-file
    main    commit message   orig
raw, edit stop, staged change, --continue
    git     COMMIT_EDITMSG   caf e9        from rebase-merge/message
    main    COMMIT_EDITMSG   from the commit, already repaired
```

The call becomes `commitResolutionMessage(ctx, stripspace(state.message))`; `stripspace` is exported by src/domain/objects/commit-message.ts,
which the file already imports from. **The `stripspace` is needed**: an `edit` that fast-forwards writes the message with one more line feed
(`t2 subject\n\n`), and git strips it before `prepare-commit-msg` reads the file. Without it the existing row
"Then prepare-commit-msg and post-commit fire for the amend, in git order" (rebase.test.ts `:3414`) goes red with the extra line feed.
Pinned: message `\n\nhand  \n\n\n# note\nbody\n\n` reaches the hook as `hand\n\n# note\nbody\n`, and the commit is `hand\n\nbody\n`.
The amend keeps the parents and the carried headers of HEAD's commit. Touch no other caller of `commitResolutionMessage`.

**Fixtures** in commit-text-fixtures.ts: `cleanHistory`, `conflictHistory`, `rebaseBoth`, `expectSameTextState`, `editMsgOf`. `resolveConflict(dir)`,
`resumeBoth(run, 'continue')` in rebase-patch-fixtures.ts; `installHookLog(dir, ['prepare-commit-msg'])` and
`setHookFlag(dir, 'append', 'prepare-commit-msg')` in rebase-hook-log.ts append text after the message; the `rewrite` flag would drop the bytes.

**Rows, raw source** (measured), whole state plus `editMsgOf`:

| Row | File |
|---|---|
| rebase whose picks a `prepare-commit-msg` hook appends to; `squash`; `rebase -r` with a `merge -C` | encoding suite |
| `commit` with message `caf\uDCE9`, against `git commit -F <file>` | encoding suite |
| `edit`, conflict and squash conflict stops, then `--continue` | stops suite |
| `edit` stop with rebase-merge/message rewritten by hand to `h e9 nd`, a staged change, then `--continue` | stops suite |
| a stopped cherry-pick range concluded by `commit`, against `git commit --no-edit --cleanup=strip` | stops suite |
| each stop started by git and continued by tsgit, and the reverse: the commit and the ids of logs | stops suite |

**Traps.** In the `rebase -r` row give the merge the subject `Merge branch 'topic'` and put `e9` in its body, then delete the branch. A raw byte in the
subject becomes the label, git writes a ref named by it, and macOS refuses that file name: git itself fails. `git commit --no-edit` alone keeps
the `# Conflicts:` lines, hence `--cleanup=strip`. The text typed by hand is raw whatever the source, so its reflog subject is cut. Header rows
wait for Part 9.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `commit-hooks.test.ts`: for each of the three functions, a message holding an escape is on disk as the byte when the hook runs (assert with
   `ctx.fs.read` inside the runner) and comes back as the escape; `edited` text too. Fails: `writeUtf8` writes `ef bf bd`.
2. RED interop: the raw rows of the table that do not end an `edit` stop. Fail: the commit holds `ef bf bd`.
3. GREEN: `commit-hooks.ts`.
4. RED `rebase.test.ts`: at an `edit` stop, rebase-merge/message rewritten, a staged change, `rebaseContinue`: the commit holds the file's text, its comment
   lines and blank runs stripped, and the hook saw it stripped of blank runs. Extend `stopAtEdit` under "rebaseContinue (edit stop amend hooks)" (`:3396`).
   Fails: HEAD's message is committed.
5. RED interop: the `edit` continue row (COMMIT_EDITMSG holds `c3 a9` where git holds `e9`) and the hand-edited row (the old message).
6. GREEN: `amendEditStop`.
7. GUARD: every existing row of `rebase.test.ts`, the one at `:3414` first.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/commands/rebase*.test.ts test/unit/application/commands/commit*.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/commit-hooks.ts src/application/commands/rebase.ts test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/commands/rebase.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(rebase): commit the message an edit stop holds, with its bytes`

## Part 9 — Replays and blame convert through the encoding header

### Context

Needs Parts 4 to 8: Part 6 before this one is strict, because the state files must already hold what these readers return. Size about 230 lines, mostly
rows. Files: `src/application/primitives/internal/read-commit-data.ts`, `src/application/commands/internal/rebase-merges-todo.ts`,
`test/unit/application/primitives/internal/read-commit-data.test.ts` (new), `test/integration/commit-text-encoding-interop.test.ts`,
`test/integration/commit-text-stops-interop.test.ts`, `test/integration/blame-interop.test.ts`.

**read-commit-data.ts.** `readCommitData(ctx: Context, id: ObjectId): Promise<CommitData>` returns the grafted data with the three fields of
`commitText(data)` over it. rebase, cherry-pick, revert, `commit` concluding a pick, patch-id and blame all read through it. The extra headers stay
as stored: `amendedExtraHeaders` already drops `encoding` when a commit is amended. Extend the doc comment: the names and the message are
converted.

**rebase-merges-todo.ts** `:65`: `subjectLine(commitText(commit.data).message)`. `:52` reads through `readCommitData` and needs nothing.

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path. Never apply it to data that came from
`readCommitData`: the header is still there, so the text would convert twice.

`createPickCommit` in cherry-pick.ts is **not edited**: it receives converted text through `readCommitData`. merge-log.ts is **not edited**: git
leaves those lines raw (pinned in Part 5).

**Rows, header source** (all RED now, all green after this part, measured). For a header row nothing is cut from logs: the reflog subject reads
`c3 a9`. Expected git bytes: every commit, state file, todo line and COMMIT_EDITMSG holds `c3 a9`.

| Suite | Rows |
|---|---|
| encoding | `rebase` clean, with the appending hook, `squash`, `fixup`, `reword`, `-r`; `cherry-pick` clean and `-n`; `revert` clean |
| stops | `edit`, conflict, squash conflict, `edit` with a hand-written UTF-8 message, cherry-pick range (continued, and concluded by `commit`), `revert` conflict: each stop, then its end. `rebase -r` stopped on a conflict: git-rebase-todo. Each stop started by one tool and continued by the other |
| encoding, plain rebase, one commit each | `Shift_JIS` `83 65`, `EUC-JP`, `ISO-2022-JP`, `windows-1252` `80`, `latin1` `80 e9`, `latin-1` `e9`, two `encoding` headers with `Shift_JIS` first |
| blame | `git blame --porcelain` read with `runGitBytes`, against `encodeEscaped(renderPorcelain(result))`; header, and raw as a GUARD (green since Part 1) |

The rows of Part 5 for labels git cannot use must stay green: they are the "one bad byte leaves the commit raw" half. COMMIT_EDITMSG stays out of
`cherry-pick --continue` and `revert --continue`. `renderPorcelain` in the blame suite decodes line content with a plain decoder: keep the blamed
file ASCII.

Fixtures: `cleanHistory('header')`, `conflictHistory('header')`, `rebaseBoth`, `expectSameTextState(run, 'header')`, `editMsgOf`. For another label add an optional
label argument in the row itself through `writeRawObject`; do not edit the fixture file.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `read-commit-data.test.ts`: a commit with the ISO-8859-1 header comes back with converted names, mails and message, its `extraHeaders` untouched;
   a raw one with escapes; a shallow boundary with no parents and converted text; a blob id refuses with `UNEXPECTED_OBJECT_TYPE` data. Fails: the first
   row returns escapes. The last three are GUARD rows.
2. RED interop: the header rows of the table. Fail: state files and MERGE_MSG hold `e9`, and reflog subjects U+FFFD.
3. GREEN: `readCommitData`.
4. RED interop: `rebase -r` stopped on a conflict, header: git-rebase-todo. Fails after step 3: `:65` reads its own `Commit` and writes `e9`.
5. GREEN: `rebase-merges-todo.ts`.
6. GUARD interop: plain UTF-8 for one replay and for blame; raw blame.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/primitives/internal/read-commit-data.test.ts test/unit/application/commands/internal/history-rewrite.test.ts test/unit/application/commands/internal/rebase-merges-todo.test.ts test/unit/application/commands/blame.test.ts test/unit/application/commands/rebase*.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts test/integration/blame-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/read-commit-data.ts src/application/commands/internal/rebase-merges-todo.ts test/unit/application/primitives/internal/read-commit-data.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/commit-text-stops-interop.test.ts test/integration/blame-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(rebase): convert a replayed commit through its encoding header`

## Part 10 — Stash subject and bundle comment

### Context

Needs Part 4. Size about 90 lines. Files: `src/application/commands/stash.ts`, `src/application/commands/bundle-create.ts`,
`src/domain/bundle/serialize-bundle-header.ts`, `test/unit/domain/bundle/serialize-bundle-header.test.ts`,
`test/unit/application/primitives/internal/ambiguous-candidates.test.ts`, `test/integration/commit-text-encoding-interop.test.ts`.

- stash.ts `resolveBase`, `:222`: `subjectLine(commitText(obj.data).message)`.
- bundle-create.ts `makePrerequisites`, `:310`: `foldSubject(commitText(commit.data).message)`.
- serialize-bundle-header.ts, last line: `encodeEscaped(parts.join(''))` in place of `new TextEncoder().encode(…)`; it lives in
  src/domain/objects/encoding.ts.

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path.

**Pins.**

| Surface | header | raw |
|---|---|---|
| `stash push`: the `WIP on` commit | `c3 a9` | `c3 a9` |
| its reflog, refs/stash | `c3 a9` | `e9` in git, U+FFFD in tsgit by decision: cut |
| bundle prerequisite comment | `c3 a9` | `e9` |

The bundle row: `git bundle create -q x.bundle side~1..side` against `repo.bundle.create({ revs: [{ range: ['side~1', 'side'] }] })`; compare the bytes
before the first blank line of the file and of `result.bytes`. merge-log.ts is **not** part of this list: git leaves those lines raw.

**The candidates of an ambiguous short id** read their own object and are **not** converted: git prints `e9` there, header or not. The source is not
edited; the unit row holds it. `writeObjects(ctx)` in that suite builds a commit to copy.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `serialize-bundle-header.test.ts`: a comment holding an escape is its byte in the header. Fails: `ef bf bd`.
2. RED interop: bundle, header and raw. Fails: the comment holds `ef bf bd`.
3. GREEN: `serialize-bundle-header.ts` turns the raw row green, `makePrerequisites` the header row.
4. RED interop: `stash push`, header, whole state with refs/stash in logs. Fails: the reflog subject holds U+FFFD; the commit is already right (Part 5).
5. GREEN: `resolveBase`.
6. GUARD interop: `stash push`, raw, subjects cut; green since Part 5.
7. GUARD `ambiguous-candidates.test.ts`: a commit with the ISO-8859-1 header and `e9` in its subject is described with the escape, not converted. Green since
   Part 1.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/bundle test/unit/application/commands/bundle-create.test.ts test/unit/application/commands/stash.test.ts test/unit/application/primitives/internal/ambiguous-candidates.test.ts test/integration/commit-text-encoding-interop.test.ts test/integration/bundle-interop.test.ts test/integration/stash-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/stash.ts src/application/commands/bundle-create.ts src/domain/bundle/serialize-bundle-header.ts test/unit/domain/bundle/serialize-bundle-header.test.ts test/unit/application/primitives/internal/ambiguous-candidates.test.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(stash): convert the subject a stash and a bundle name a commit by`

## Part 11 — The message of a squashed merge

### Context

Needs Parts 4, 7 and 8. Size about 90 lines. Files: `src/domain/merge/squash-message.ts`, `src/application/commands/internal/squash-message.ts`,
`test/unit/domain/merge/squash-message.test.ts`, `test/unit/domain/merge/squash-message.properties.test.ts`,
`test/integration/commit-text-encoding-interop.test.ts`.

**Domain.** `SquashedCommit` gains `readonly read: (bytes: Uint8Array) => string`, documented as how the commit's own bytes read as text. `authorLines` uses
it for the name and the mail in place of the module's `decoder`, which goes. `splitIdentLine` returns `name?: Uint8Array` and `mail?: Uint8Array`: the
mail is checked before it is read; the name can be `undefined`, and `TextDecoder.decode(undefined)` gave the empty string: keep that result. The raw
`author` line stays the source, because git reads its date with `split_ident_line`.

**Command.** `squashed(ctx, commit)`: `message` is `commitText(commit.data).message`, `read` is `commitTextReader(commit.data)`. Both come from
src/domain/objects/commit-text.ts, by path. `SquashedCommit` is internal: `squashed` is its only builder in `src`.

**Test churn.** `read` is required, so the ten literals of squash-message.test.ts and the `commit` arbitrary of the properties suite need it: add one
`const read = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)` per suite.

**Pins.** `merge --squash side` over `cleanHistory(source)` from main: SQUASH_MSG holds the name, the mail and the message as `c3 a9` for the header, as `e9`
for raw. The commit made from it holds `c3 a9` both times; git's side is `git commit --no-edit`, tsgit's `repo.commit({ message: '' })`. Compare the
whole state with `expectSameTextState` and COMMIT_EDITMSG with `editMsgOf`.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `squash-message.test.ts`: `read` is applied to the name and the mail (a reader that marks what it reads), and an ident without a name renders as
   before. Fails: the module decoder is used; type error on the unknown field first.
2. GREEN: the domain file.
3. RED interop: `merge --squash`, header and raw, the file and then the commit. Fails: the author line, and the body for the header, are not git's bytes.
4. GREEN: `squashed`.
5. GUARD: the properties suite with `read` added.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/domain/merge/squash-message.test.ts test/unit/domain/merge/squash-message.properties.test.ts test/unit/application/commands/merge-squash.test.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/squash-message.ts src/application/commands/internal/squash-message.ts test/unit/domain/merge/squash-message.test.ts test/unit/domain/merge/squash-message.properties.test.ts test/integration/commit-text-encoding-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(merge): list squashed commits with the text git prints`

## Part 12 — log and whatchanged return converted text

### Context

Needs Part 4. Size about 90 lines. Files: `src/application/commands/log.ts`, `src/application/commands/whatchanged.ts`,
`test/unit/application/commands/log.test.ts`, `test/unit/application/commands/whatchanged.test.ts`, `test/integration/log-interop.test.ts`,
`test/integration/whatchanged-interop.test.ts`.

- log.ts `entryOf` (`:140`, fields `:144` to `:146`): `...commitText(commit.data)` for the three fields.
- whatchanged.ts `toEntry` (`:60`, fields `:64` to `:66`): the same.

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path. What the fields hold is the text git
prints: converted through the header, or an escape such as `caf\uDCE9` for a byte git prints unchanged. No option is added and no display string is
returned; the interop row rebuilds git's output from the fields and compares **bytes**: `runGitBytes(…)` against `encodeEscaped(rebuilt)`. Raw commits
come from `cleanHistory(source)` and `writeRawObject` in test/integration/commit-text-fixtures.ts.

| Suite | git | Rebuilt by |
|---|---|---|
| log | `log --format=%an%n%ae%n%cn%n%ce%n%B` | the entry fields |
| whatchanged | `log --raw --no-merges --no-abbrev --format=%an%n%B` | the entry fields and the suite's `rawLine` |

`%B` prints the message and one more line feed.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `log.test.ts` and `whatchanged.test.ts`: a commit with the ISO-8859-1 header comes back converted. Fails: escapes.
2. GUARD, same suites: a raw commit comes back with the escape. Green since Part 1.
3. RED interop, both suites: header. Fails: `e9` where git prints `c3 a9`.
4. GREEN: the two call sites.
5. GUARD interop, both suites: raw (green since Part 1), plain UTF-8 without a header and with a `UTF-8` header (green on main).

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/log.test.ts test/unit/application/commands/whatchanged.test.ts test/integration/log-interop.test.ts test/integration/whatchanged-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/log.ts src/application/commands/whatchanged.ts test/unit/application/commands/log.test.ts test/unit/application/commands/whatchanged.test.ts test/integration/log-interop.test.ts test/integration/whatchanged-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(log): return commit text converted through its encoding header`

## Part 13 — show returns converted text

### Context

Needs Part 4. Size about 70 lines. Files: `src/application/commands/show.ts`, `test/unit/application/commands/show.test.ts`,
`test/integration/show-interop.test.ts`, `test/integration/show-render/show-stream.ts`.

- show.ts `buildCommit` (returns on `:162` and `:165`): `commit` is `{ ...obj.data, ...commitText(obj.data) }`, computed once and used by both returns.
  The `encoding` header **stays** in `extraHeaders`.
- `ShowCommitResult.commit` (`:59`): one more sentence in its comment: the names and the message are converted, and the `encoding` header names the charset
  of the stored object. The comment already says never to write this data back.
- `buildTag` does not change: a tag's text is raw, an escape where U+FFFD stood.

git gives out both views of the header, which is why it stays:

| Commit | `--format=raw` | `--format=%e` |
|---|---|---|
| header converts, or says `UTF-8` | no `encoding` line | the label |
| `X-NOPE` | `encoding X-NOPE` | the label |

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path. What the fields hold is the text git
prints: converted through the header, or an escape such as `caf\uDCE9` for a byte git prints unchanged. No option is added and no display string is
returned; the interop row rebuilds git's output from the fields and compares **bytes**: `runGitBytes(…)` against `encodeEscaped(rebuilt)`. Raw commits
come from `cleanHistory(source)` and `writeRawObject` in test/integration/commit-text-fixtures.ts.

`show-stream.ts` is test code: its `encode` calls on text become `encodeEscaped`. The row runs `git show <id>` against `reconstructShow(ctx, items)`. The changed comment
makes reports/api.json stale; it is regenerated in the last part.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `show.test.ts`: header, on a plain commit and on a merge: names and message converted, `extraHeaders` still holds `encoding`. Fails: escapes.
2. RED interop: `git show`, header. Fails: `e9`.
3. GREEN: `buildCommit`.
4. GUARD interop: raw, once `show-stream.ts` takes `encodeEscaped`; plain UTF-8. Raw is right in the fields since Part 1.
5. GUARD `show.test.ts`: a tag holding `e9` shows the escape (Part 2).

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/show.test.ts test/integration/show-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/show.ts test/unit/application/commands/show.test.ts test/integration/show-interop.test.ts test/integration/show-render/show-stream.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(show): return commit text converted through its encoding header`

## Part 14 — shortlog groups by the bytes git groups by

### Context

Needs Part 4. Size about 90 lines. Files: `src/application/commands/shortlog.ts`, `src/domain/shortlog/group.ts`,
`test/unit/application/commands/shortlog.test.ts`, `test/unit/domain/shortlog/group.test.ts`, `test/integration/shortlog-interop.test.ts`.

- shortlog.ts, the walk loop (`:46`, `:51`): one `commitText(commit.data)` per commit, for `who` (author or committer) and for the subject.
- group.ts `:46`: `encodeEscaped` in place of `nameEncoder.encode`, and `nameEncoder` goes. With `TextEncoder` every escape sorts as `ef bf bd`.

**Pin.** Names `J 80`, `J e8`, `J e9` raw and `J c3 a9` are one group plus another on main; git prints four groups: `J 80`, `J c3 a9`, `J e8`, `J e9`. With the
ISO-8859-1 header on the first three, `J e9` joins `J c3 a9`: three groups, `J c2 80`, `J c3 a8`, `J c3 a9`.

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path. What the fields hold is the text git
prints: converted through the header, or an escape such as `caf\uDCE9` for a byte git prints unchanged. No option is added and no display string is
returned; the interop row rebuilds git's output from the fields and compares **bytes**: `runGitBytes(…)` against `encodeEscaped(rebuilt)`. Raw commits
come from `cleanHistory(source)` and `writeRawObject` in test/integration/commit-text-fixtures.ts.

The rows run `git shortlog HEAD` and `git shortlog -e HEAD` against the suite's `renderDefault` and `renderEmail`. `toEmailSubgroups` sorts its keys with a
`TextEncoder`: take `encodeEscaped` there too. Always name `HEAD`: without a revision and without a terminal git reads stdin.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED `group.test.ts`: `J 80` sorts before `J é`, and `J e8`, `J e9` after it. Fails: every escape sorts as U+FFFD, after `J é`.
2. RED interop: the four names, raw; default and `-e`. Fails: the order of the groups; there are four since Part 1.
3. GREEN: `group.ts`, and the suite's own sort helper.
4. RED `shortlog.test.ts`: header, by author and by committer, name and subject converted. Fails: escapes.
5. RED interop: the four names, header; default and `-e`. Fails: names, subjects, number of groups.
6. GREEN: the walk loop.
7. GUARD interop: plain UTF-8, green on main.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/shortlog.test.ts test/unit/domain/shortlog test/integration/shortlog-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/shortlog.ts src/domain/shortlog/group.ts test/unit/application/commands/shortlog.test.ts test/unit/domain/shortlog/group.test.ts test/integration/shortlog-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(shortlog): group and order names by the bytes git reads`

## Part 15 — range-diff compares the text git compares

### Context

Needs Part 4. Size about 150 lines. Files: `src/application/commands/range-diff.ts`, `src/domain/range-diff/interleave.ts`,
`src/domain/range-diff/diff-size.ts`, `test/unit/application/commands/range-diff.test.ts`, `test/unit/domain/range-diff/range-diff.test.ts`,
`test/integration/range-diff-interop.test.ts`.

- range-diff.ts `hydrate` (`:91` to `:94`): one `commitText(commit.data)`, for the author name, author mail, subject and message given to `renderRangePatch`.
- interleave.ts `:66`, `:67`: `encodeEscaped` for the two texts of `diffOfDiffs`; the module `encoder` goes.
- diff-size.ts `:15`: `encodeEscaped` for both texts; the module `encoder` goes. It is the cost that pairs commits: with `TextEncoder` two raw bytes that differ
  count as equal.

**Pins**, `base..old base..new` with `--creation-factor=999`, the same tree change, author `J e9`. "Lines" are the changed lines of the diff of diffs:

| Old | New | git |
|---|---|---|
| header, `caf e9` | the same text in UTF-8, no header | `=`, subject `caf c3 a9` |
| header, `caf e9` | header, `caf e8` | `!`, lines `-caf c3 a9`, `+caf c3 a8` |
| raw, `caf e9` | the same text in UTF-8 | `!`, subject `caf e9`, lines `-Author: J e9`, `+Author: J c3 a9`, `-caf e9`, `+caf c3 a9` |
| raw, `caf e9` | raw, `caf e8` | `!`, lines `-caf e9`, `+caf e8` |
| raw, `caf e9` | itself | `=`, subject `caf e9` |
| ASCII text, file line `x e9` | ASCII text, file line `x e8` | `!`, lines `-+x e9`, `++x e8` |

The last row is file content, not commit text: the same call closes it.

`commitText(data): { author, committer, message }` is in src/domain/objects/commit-text.ts; import it by path. What the fields hold is the text git
prints: converted through the header, or an escape such as `caf\uDCE9` for a byte git prints unchanged. No option is added and no display string is
returned; the interop row rebuilds git's output from the fields and compares **bytes**: `runGitBytes(…)` against `encodeEscaped(rebuilt)`. Raw commits
come from `cleanHistory(source)` and `writeRawObject` in test/integration/commit-text-fixtures.ts.

`rangeDiff(ctx, { old: { base, tip }, new: { base, tip }, creationFactor: 999 })` returns the entries. `reconstructS` rebuilds `range-diff -s`; the lines come from the
hunks of `diffOfDiffs`, whose lines are bytes: compare them as bytes. The two unit rows of the domain live in the domain's own range-diff.test.ts, which
drives `rangeDiffEntries` and imports from the package index: import `diffSize` and `interleave` there by file path.

**Test rules.** Titles are split `describe('Given …')` > `describe('When …')` > `it('Then …')`; the test-pyramid audit fails the
phase gate on any other shape. Body in Arrange / Act / Assert with section comments; the system under test is named `sut`. An
error assertion checks the error's data, not only its class. 100% coverage is enforced and no ignore directive is allowed. A
large byte array is compared with `expect(Buffer.compare(a, b)).toBe(0)`, never `toEqual`. Write escapes in upper case, `\uDCE9`:
the spelling check refuses the lower-case form. No phase, ruling or backlog number in source or tests.

### TDD steps

1. RED domain `range-diff.test.ts`: `diffSize` of two texts that differ by one raw byte, `\uDCE9` against `\uDCE8`, counts the header and both lines, not
   0. Fails: both encode as U+FFFD.
2. RED domain `range-diff.test.ts`: the two sides of `diffOfDiffs` hold `e9` and `e8`. Fails: `ef bf bd` on both.
3. RED interop: pin rows 3 (lines), 4 (lines) and 6 (lines). Fail for the same reason.
4. GREEN: `diff-size.ts` and `interleave.ts`.
5. RED commands `range-diff.test.ts`: a header commit against its UTF-8 twin is `unchanged` with the converted subject. Fails: `changed`.
6. RED interop: pin rows 1 and 2. Fail: status, subject.
7. GREEN: `hydrate`.
8. GUARD interop: pin row 5, green since Part 1; plain UTF-8, green on main.

### Gate

```bash
rm -rf ./.wireit
npx vitest run test/unit/application/commands/range-diff*.test.ts test/unit/domain/range-diff test/integration/range-diff-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/range-diff.ts src/domain/range-diff/interleave.ts src/domain/range-diff/diff-size.ts test/unit/application/commands/range-diff.test.ts test/unit/domain/range-diff/range-diff.test.ts test/integration/range-diff-interop.test.ts && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`fix(range-diff): compare and return the text git compares`

## Part 16 — Docs: the commands that return commit text

### Context

Docs only, no `src` change. Needs Parts 9 and 12 to 15. Size about 40 lines. Files: `docs/use/commands/log.md`, `docs/use/commands/blame.md`,
`docs/use/commands/show.md`, `docs/use/commands/whatchanged.md`, `docs/use/commands/shortlog.md`, `docs/use/commands/range-diff.md`.

Facts to state, short sentences, no superlative:

- Names and message are converted through the commit's `encoding` header, as git prints them. If one byte does not convert, the whole commit stays raw.
- A byte no charset names comes back as a lone surrogate, U+DC00 + byte: `caf\uDCE9`. `charCode - 0xDC00` gives the byte back. `TextEncoder` writes U+FFFD for it;
  `JSON.stringify` writes `\uDCE9`, which strict parsers refuse, and `encodeURIComponent` throws.
- log.md `:42` says "the raw commit-object body, returned verbatim", and whatchanged.md `:56` says "`message` is the raw commit message": both are wrong now. Keep
  their point about the trailing newline and the missing subject folding.
- show.md: the `encoding` header is kept as stored, so `%e` can still be printed. A tag's text is not converted.
- shortlog.md: two raw names that differ are two groups, in byte order.
- range-diff.md: the status follows the converted text, so a commit and its UTF-8 twin are `unchanged`.
- log.md carries the full explanation of the escape; the other pages link to it in one sentence.

### TDD steps

No test: prose. Check each claim against the code of its part before writing it. Run `npm run check:doc-links` and `npm run check:doc-coverage`.

### Gate

```bash
rm -rf ./.wireit
npm run check:doc-links && npm run check:doc-coverage && npm run check:types && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`docs(use): describe converted commit text and the raw byte escape`

## Part 17 — Docs: writers, object model, ledger, API report

### Context

Docs only, last part. Needs all others. Size about 40 lines, plus the generated report. Files: `docs/use/commands/merge.md`, `docs/use/commands/commit.md`,
`docs/use/primitives/read-object.md`, `docs/use/primitives/create-commit.md`, `docs/design/domain-object-model.md`, `docs/known-divergences.md`. The API
report, reports/api.json, is generated, not edited: run `npm run docs:json` and commit the result with this part. Its large id diff is normal. The prepush hook
fails on a stale report, `validate` does not.

- merge.md and commit.md: an escape in `message` is written as its byte; the commit then holds it repaired, `é` for `e9`, and MERGE_MSG of a stopped merge holds
  the byte.
- read-object.md: parsing is lossless; an escape stands for each byte that is not UTF-8, so writing back a commit or a tag that was read keeps its id. Link
  log.md for the escape. Nothing is converted here.
- create-commit.md: a byte git's commit writer rejects, the 66 non-characters included, is written as its Latin-1 character, and git's three-line warning goes
  to the logger. `writeObject` writes what it is given.
- domain-object-model.md `:284`: the last clause of the third sentence, "but always decode message bodies as UTF-8", and the two sentences after it are
  replaced by: "We preserve `encoding` as an extra header. Parsing is lossless: a byte that is not UTF-8 becomes a lone surrogate `U+DC00 + byte`, and
  `commitText` converts names and message through the header where a command uses them." The line "Name and email are UTF-8" (`:278`) gets the same
  exception.
- known-divergences.md, section "Rare configuration and edge input" (`:251`), two bullets in the style of its neighbours:
  1. Charset tables: WHATWG and iconv differ, measured against git for each byte 80 to FF.

     | Charset | Difference |
     |---|---|
     | `windows-1250`, `-1251`, `-1252`, `-1253`, `-1255`, `-1257`, `-1258`, `-874` | 1 to 31 bytes, unassigned for the most part: git keeps the commit raw, WHATWG maps them |
     | `iso-8859-9`, `latin5`, `iso-8859-11`, `tis-620` | bytes 80–9F (and FF for Thai): control characters in git, symbols in WHATWG |
     | `shift_jis`, `euc-jp`, `big5`, `gb2312` | a few punctuation signs; `shift_jis` `5c` is U+00A5 with macOS iconv |
     | `cp850`, `cp437` and other labels the platform lacks | the text stays raw: `82` is written `c2 82` where git writes `c3 a9` |

  2. A UTF-16 label on an ASCII commit: tsgit keeps the commit raw and the replay succeeds. git refuses at an even byte count (182 bytes: "unable to parse
     commit author", a stop with an empty message and no author script) and replays at an odd one (183 bytes).

  Whether these bullets carry an id follows the section's own rule at the top of the file; file no backlog item. The raw reflog subject is a change of its own,
  already ruled: mention it nowhere as fixed.

### TDD steps

No test: prose. After `npm run docs:json` check that the diff of the report names only the changed `show` comment and renumbered ids. Reword rather than add a
dictionary word; never re-sort cspell.json.

### Gate

```bash
rm -rf ./.wireit
npm run docs:json && npm run check:doc-links && npm run check:doc-coverage && npm run check:types && npm run check:spelling
```

Run `rm -rf ./.wireit` first: a cached `check:types` or `check:spelling` reads as a pass.

### Commit

`docs(objects): describe lossless commit text, its repair and the charset limits`

## Validation input

**Mutation**, one narrowed bucket, concurrency 1, `--incremental`, the changed lines only:

- `src/domain/objects/`: commit.ts, tag.ts, encoding.ts, charset.ts, commit-text.ts
- `src/domain/`: pretty/reencode.ts, shortlog/group.ts, range-diff/interleave.ts, range-diff/diff-size.ts, bundle/serialize-bundle-header.ts, merge/squash-message.ts
- `src/application/primitives/`: create-commit.ts, internal/escaped-text-file.ts, internal/read-commit-data.ts
- `src/application/commands/`: internal/sign-request.ts, internal/rebase-state.ts, internal/sequencer-state.ts, internal/merge-state.ts, internal/commit-hooks.ts,
  internal/squash-message.ts, internal/rebase-merges-todo.ts, rebase.ts, merge.ts, stash.ts, bundle-create.ts, log.ts, show.ts, whatchanged.ts, shortlog.ts, range-diff.ts

Suites: each file's own, plus the unit suites `rebase`, `rebase-merges`, `cherry-pick`, `revert`, `commit`, `stash`, `merge`, `merge-log`, `merge-squash`, `bundle-create`, `log`, `blame`,
`show`, `whatchanged`, `shortlog`, `range-diff` (command and domain), `history-rewrite`, `format-subst`, `archive`, `ambiguous-candidates`. A survivor on a label or a byte range is
probed against git before its test is written. Every timeout is checked by hand, and a kill needs a failed-test count.

**Bench guard**: `npm run bench:ab -- main HEAD 5 log.bench.ts blame.bench.ts`, reported in the PR. No bench pair is added.
