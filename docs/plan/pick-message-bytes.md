# Plan — pick message bytes

<!-- cspell:words ifexists ifmissing -->

> Source: design doc docs/design/pick-message-bytes.md · Rulings R-1600 to R-1613

```
1 grammar -> 2 config types -> 3 archive reads them (throws)
                                 |
4 comment char in strip -> 5 pick message bytes -> 6 draft before the merge -> 7 -x footer -> 8 -x reads trailer.* (throws)
                                                                                                |
             9 stored mode (throws) -> 10 gate, cherry-pick (throws) -> 11 revert: gate and mode (throws)
                                                                                                |
                                       12 scissors block, cherry-pick -> 13 revert and rebase -> 14 docs
```

## Rules for every part

- Parts run in this order, in one work tree. A line number is the one of the base commit: earlier parts move it, the symbol
  name is the anchor.
- One RED at a time: write the test, run it, see it fail for the stated reason, then write the code. An interop row is a RED
  too: write it before the GREEN that satisfies it.
- Titles `describe('Given …')` > `describe('When …')` > `it('Then …')`. Body with `// Arrange`, `// Act`, `// Assert`.
  `sut` names the function under test, `result` or `error` what it gives.
- A refusal test asserts `code`, `key`, `source` and `line`, never the type alone. One test per guard. No call-count spy on a
  port.
- No ruling id, backlog id, pin row name (A1, F5, …) or phase name in source or tests. No suppression directive.
- Interop: git 2.56.1. Compare raw bytes or whole files, never a trimmed text. Open a repository through
  `trackedRepositories()` and a node context through `trackedContexts()`, both from test/integration/repository-lifecycle.ts. Call it
  after the suite's own `afterAll`: hooks run in reverse order, so the repositories close before the directory goes.
- Write config with `git config <key> <value>`, not by hand: in a config file a bare `;` or `#` opens a comment, so
  `commentChar = ;` reads as empty. By hand it is `commentChar = ";"`. A valueless key can only be written by hand
  (`[commit]\n\tcleanup\n`).
- A failed test's repository is deleted with the run: copy it out to inspect it.
- Gate of a part: the command in its `### Gate`. Nothing wider. Commit only the files of the part.

`<x>` below is `(cherry picked from commit <40 hex>)`.

## Part 1 — The trailer grammar takes git's blanks and leaves URLs alone

### Context

Files: `src/domain/pretty/ascii.ts`, `src/domain/pretty/trailers.ts`, `src/domain/objects/commit-message.ts`,
`test/unit/domain/pretty/ascii.test.ts`, `test/unit/domain/pretty/trailers.test.ts`,
`test/integration/archive-export-interop.test.ts`.

Two faults, both shared by `%(trailers)` and, later, `-x`:

- git's `isspace` is space, tab, LF, CR. ascii.ts:8 `isAsciiSpace(byte: number)` is C's, which adds `\v` and `\f`. trailers.ts:53
  `isSpaceAt(text, at)` uses it, and trailers.ts:226 `unfoldValue` holds `/\n[ \t\n\v\f\r]*/g`.
- In git a `:` followed by two slashes is no separator, unless whitespace stands before it. trailers.ts:81
  `findSeparator(line: string, separators: string): number` returns `at` on any separator.

New code:

- ascii.ts: `export const isGitSpace = (code: number): boolean` — space, tab, LF, CR. Internal: no index exports ascii.ts.
  `isAsciiSpace` keeps its other users (wrap, commit-view, ident, subject, parse-mailmap, resolve-undo): do not touch them.
- commit-message.ts:30 holds `const GIT_WHITESPACE = ' \t\r\n'`, used only by `skipLeadingBlankLines` (:37). Delete it and call
  `isGitSpace(message.charCodeAt(at))`. ascii.ts imports nothing, so no cycle. Keep the scan, the comment on it, and move the
  sentence "a vertical tab and a form feed are text" to `isGitSpace`.
- trailers.ts: `isSpaceAt` calls `isGitSpace`, the unfold pattern becomes `/\n[ \t\n\r]*/g`, and in `findSeparator`
  `if (separators.includes(char)) return isUrlColon(line, at, whitespaceFound) ? -1 : at;` with a private
  `isUrlColon` = no whitespace found, and `line.startsWith('://', at)`.
- The note on `isSpaceAt` (NaN past either end is false) must stay true: `isGitSpace(NaN)` is false.

Test helpers in trailers.test.ts: `block(message, config)` (:13), `render(options, config, message)` (:374),
`DEFAULT_TRAILER_OPTIONS`. The two `it.each` tables at :244 and :560 are the places to extend.

Interop: archive-export-interop.test.ts, `describe('archive export-subst interop')` (:757), with `makeSubstRepo(slug, layout)`
(:772), `writeLayout`, `commitAll(dir, message)` (:713, verbatim cleanup) and `expectSameExpansion(dir, 'HEAD', expected)` (:791),
which compares git's bytes with the literal and tsgit's with git's. Model: "Given a commit whose message has no body" (:893).

Pins (`only`, `unfold` and `valueonly` on each; read git's literal bytes, then write them in the row):

| Message | `%(trailers)` |
|---|---|
| `s\n\nhttps://x.y/z\n` | empty |
| `s\n\nhttps://x.y/z\nZed: 1\n` | empty |
| `s\n\nFoo ://x\n` | `Foo ://x\n` |
| `s\n\n\f\nFoo: a\n` | empty |
| `s\n\nb\n\f\nFoo: a\n` | empty |
| `s\n\nFoo: a\n\fbar\n` | empty |
| `s\n\nSigned-off-by: a\n\fbar\n` | the two lines |

### TDD steps

1. RED ascii.test.ts, `isGitSpace`: a table like the one of `isAsciiSpace` (:4), true for 0x09, 0x0a, 0x0d, 0x20, false for 0x08,
   0x0b, 0x0c, 0x0e, 0x1f, 0x21 and `Number.NaN`. Fails: the function does not exist. GREEN: write it.
2. RED trailers.test.ts, the four form-feed messages of the table through `block`, and the same with `\v`. The first three fail:
   the port reads the line as blank or as a continuation and finds a block. The fourth is a GUARD: its block is found today too.
   GREEN: `isSpaceAt`.
3. RED trailers.test.ts, unfold of `s\n\nFoo: a\n \fb\n` gives `Foo: a \fb\n`. Fails: the pattern eats the form feed. GREEN: the
   pattern.
4. RED trailers.test.ts, the two `https://` messages give no block. Fails: `https` is taken for a token. Add in the same table
   `Foo ://x` (GUARD, whitespace before the colon), `Foo:/x` and `Foo: //x` (GUARD, no `://`), and
   `https=//x` with `separators: '='` (GUARD). GREEN: `isUrlColon`.
5. RED archive interop, one `describe.each` over the table with the four forms of the placeholder in four files. Write it before
   step 2's GREEN and see the rows fail there; it is green at the end of step 4.
6. REFACTOR: `skipLeadingBlankLines` on `isGitSpace`. GUARD: test/unit/domain/objects/commit-message.test.ts already pins the
   form feed and the vertical tab.

### Gate

```bash
npx vitest run test/unit/domain/pretty test/unit/domain/objects/commit-message.test.ts test/integration/archive-export-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/pretty/ascii.ts src/domain/pretty/trailers.ts src/domain/objects/commit-message.ts test/unit/domain/pretty/ascii.test.ts test/unit/domain/pretty/trailers.test.ts test/integration/archive-export-interop.test.ts && npm run check:spelling
```

### Commit

`fix(archive): read a URL and a form feed in a trailer block as git does`

## Part 2 — The config keeps every known trailer token and the comment string

### Context

Files: `src/application/primitives/config-read.ts`, `src/domain/pretty/trailers.ts`,
`test/unit/application/primitives/config-read.test.ts`, `test/unit/domain/pretty/trailers.test.ts`,
`test/integration/archive-export-interop.test.ts`, `reports/api.json`.

**Public surface.** `ParsedConfig` is public: `trailer.keys` widens and `core.commentString` is new. No barrel, facade, command
count or doc-coverage gate moves; the only gate is the api report. This is the one part that changes the public surface:
regenerate reports/api.json here with `npm run docs:json`, once the code is final, and commit it (a large id diff is normal).
`TrailerConfig` is internal (absent from the report).

config-read.ts today:

- :255 `readonly trailer?: { readonly separators?: string; readonly keys?: ReadonlyMap<string, string> }`
- :1413 `type MutableTrailer = { separators?: string; keys?: ReadonlyMap<string, string> }`
- :2472 `mergeTrailerKey(acc, token, sec)` keeps valued `key` entries only.
- :1506 `type MutableCore`; :1782 `applyCoreEntry(core, lowered, value)`; :1755 `applyCoreEol` is the model for a key whose bad
  value unsets the earlier one; :2498 `finalizeCoreIdentityFields` copies the string fields.

New behaviour:

- `keys` becomes `ReadonlyMap<string, string | undefined>` in both types and in `TrailerConfig` (trailers.ts:6): every token that
  `key`, `command`, `cmd`, `where`, `ifexists` or `ifmissing` names (keys case-insensitive), in file order, with its key when it
  has one. `where`, `ifexists` and `ifmissing` count without a value; `key`, `command` and `cmd` do not. Any other key
  names nothing. A name met again in another case is the same token: it keeps its first spelling and place, and the last `key` wins.
- `core.commentString?: string`, doc "`core.commentChar` or `core.commentString`, the last entry of the two; absent for `auto`, an
  empty value or none". Either key sets it; `auto` in any case, `''` and a valueless key unset it.

trailers.ts:

- `TrailerConfig` gains `readonly comment?: string` ("What opens a comment line, `#` by default"). `Grammar` (:144) gains `comment`.
  `isCommentLine(text, at)` (:74) takes the comment, and so do its callers `endOfLogMessage` (:103), `trailerBlockStart` (:171) and
  `parseEntry` (:242). `CUT_LINE` (:35) becomes `cutLine(comment)` = `` `${comment} ------------------------ >8 ------------------------\n` ``,
  read by `cutLineStart` (:96).
- `namesConfiguredToken` (:125) and `canonicalToken` (:234) take the wider map. Both test "the name or the key starts alike", so
  write that once; a missing key never matches. `canonicalToken` stops at the first token that matches and gives its key, or the
  token as written when it has none.
- `grammarOf(config: TrailerConfig): Grammar` holds the defaults `formatTrailers` (:300) spells inline. The message there is a byte
  string (one code unit per byte), so `formatTrailers` turns the config's texts into byte strings first:
  `toByteString(encodeEscaped(text))`, `encodeEscaped` from src/domain/objects/encoding.ts:278. Without it
  `trailer.ack.key = Ré` prints the byte `e9` where git prints `c3 a9`, and `core.commentString = §` never matches.

Pins, git 2.56.1:

```
[trailer "acked-by"] where = end   then   [trailer "acked"] key = X      "acked: b" prints "acked: b"
the two sections the other way round                                    "acked: b" prints "X: b"
s\n\nAcked: b\nplain\n   no config, or [trailer "Acked"] foo = x          no block
                         [trailer "Acked"] with only where, ifexists, ifmissing, command or cmd, or [trailer "q"] key = Acked   a block
trailer.ack.key = Ré     "ack: a" prints "Ré: a" in UTF-8
core.commentString = §   "s\n\nbody\n\nFoo: a\n§ note\n"   %(trailers:only) is "Foo: a\n"
```

Existing tests that stay as they are: config-read.test.ts:10338 (`command = ignored` beside a key), :10361 (only valueless
`separators` and `key`: trailer absent). `seed(ctx, text)` (:58) writes the config of a memory context; the `core.eol` rows at
:329 are the model for the unset rows.

### TDD steps

1. RED config-read.test.ts, `it.each` over the six keys one at a time, `[trailer "Acked"]\n\t<key> = x\n`: `keys` is
   `[['Acked', undefined]]`, and `[['Acked', 'x']]` for `key`. The five fail: only `key` is read. Then: `where`, `ifexists`, `ifmissing`
   valueless name the token (RED); `key`, `command`, `cmd` valueless and `foo = x` leave `trailer` absent (GUARD); a
   key in upper case (RED); `[trailer "Acked"] key = A`, `[trailer "other"] where = end`, `[trailer "ACKED"] key = B` gives
   `[['Acked', 'B'], ['other', undefined]]` (RED). GREEN: `mergeTrailerKey` and the types.
2. RED config-read.test.ts, `core.commentString`: each key alone, `//`, both keys in both orders, then unset by `auto`, `AUTO`, an
   empty value and a valueless key placed after a `;`. Fails: the field does not exist. GREEN: one `applyCoreComment` beside
   `applyCoreEol`, the line in `finalizeCoreIdentityFields`, the field.
3. RED trailers.test.ts, `formatTrailers` with keys: the two order rows, and `Acked` with an undefined key making
   `s\n\nAcked: b\nplain\n` a block. Fails: the type refuses it, then an undefined key throws. GREEN: the shared match.
4. RED trailers.test.ts, `comment: ';'`: `Foo: a` then `; note`, and then a `;` cut line and text, are a block; `Foo: a` then
   `# note`, and then a `#` cut line and text, are not. `comment: '//'` once. `only` drops the `; note` line inside a block. Fails:
   `#` is fixed. GREEN: the grammar's comment.
5. RED trailers.test.ts, `Ré` as a key and `§` as a comment, compared as bytes. Fails: `e9` for `c3 a9`. GREEN: the byte
   strings.
6. RED archive interop, one row per config line of the pins (not the comment ones: `archive` passes the character in the next
   part), over `%(trailers)`, `%(trailers:only)` and `%(trailers:valueonly)`. Write it before step 1's GREEN.
7. `npm run docs:json`.

### Gate

```bash
npx vitest run test/unit/application/primitives/config-read.test.ts test/unit/domain/pretty/trailers.test.ts test/unit/domain/pretty/trailers.properties.test.ts test/integration/archive-export-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/domain/pretty/trailers.ts test/unit/application/primitives/config-read.test.ts test/unit/domain/pretty/trailers.test.ts test/integration/archive-export-interop.test.ts && npm run check:spelling
```

### Commit

`fix(config): know every trailer token and the comment string git knows`

## Part 3 — archive refuses a valueless trailer key

### Context

Files: `src/application/primitives/internal/trailer-config.ts` (new),
`test/unit/application/primitives/internal/trailer-config.test.ts` (new), `src/domain/pretty/user-format.ts`,
`test/unit/domain/pretty/user-format.test.ts`, `src/application/commands/internal/archive-subst.ts`,
`test/integration/archive-export-interop.test.ts`.

All new symbols are internal. `FormatRequirements` appears in the api report as a name only, so its new member does not change it.

```ts
/** `trailer.*` as git's message builder reads it: a valueless key it needs refuses. */
export const readTrailerConfig = async (ctx: Context): Promise<TrailerConfig>
```

Two passes, as git makes, so `separators` is named whatever the lines:

1. `assertNoValuelessConfig(ctx, 'trailer', undefined, ['separators'])`, from
   src/application/primitives/internal/valueless-config-guard.ts:19.
2. `findFirstValuelessInSection(ctx, 'trailer', ['key', 'command', 'cmd'], { requireSubsection: true })`
   (src/application/primitives/config-read.ts:874), then `throw configMissingValue(found.key, found.source, found.line)`
   (src/domain/commands/error.ts:1180).

Then `const { trailer, core } = await readConfig(ctx)` and the result is `trailer` with `comment` set from `core.commentString` when
it is defined (`exactOptionalPropertyTypes` is on: spread, do not assign `undefined`).

user-format.ts: `FormatRequirements` (:615) gains `readonly trailers: boolean`, filled in `formatRequirements` (:634) by
`specs.some((spec) => spec.kind === 'trailers')`. A malformed `%(trailers` is a declined spec, so it does not count.

archive-subst.ts: `resolveEnv` (:244) reads `const { trailer } = await readConfig(ctx)` at :252 for every file. It becomes a read by
`readTrailerConfig`, only when an occurrence needs it; `anyRequires(occurrences, need)` (:200) takes the new need. `resolveOptional`
(:223) is the place for "read only when asked". `readConfig` stays imported for `verifySignature`.

Pins (`git archive`, exit 128, stderr holds `missing value for '<key>'`):

| Config | File | git |
|---|---|---|
| `[trailer]\n\tseparators\n` | `$Format:%(trailers)$` | refuses, `trailer.separators` |
| `[trailer "t"]` with a valueless `key`, `command` or `cmd` | the same | refuses, `trailer.t.<key>` |
| the token key on a line above `separators` | the same | refuses, `trailer.separators` |
| `where`, `ifexists` or `ifmissing` valueless | the same | archives |
| `separators` valueless | `$Format:%h$`, or `$Format:%(trailers:nope)$` | archives |

Comment pins, through `%(trailers)` and `%(trailers:only)`, message `s\n\nbody\n\nFoo: a\n; note\n`: with `core.commentChar` `;` a block,
without it none; the `#` twin the other way round. The same with `core.commentString` `§` and a `§ note` line.

Interop helpers: `tsgitRefusal(dir, 'HEAD')` (:692), `gitRefusal(dir, 'HEAD')` (:702); model "Given %(count) or %(total)" (:1048). Append
the valueless text to `.git/config` with `appendFileSync`.

Unit model: a memory context, `init(ctx)`, config through `ctx.fs.append`, and a `catchTsgitError` helper as in
test/unit/application/primitives/internal/diff-config-gate.test.ts:35.

### TDD steps

1. RED trailer-config.test.ts, one test per refused key alone, `toEqual({ code: 'CONFIG_MISSING_VALUE', key, source, line })` with
   `trailer.separators`, `trailer.t.key`, `trailer.t.command`, `trailer.t.cmd`. Fails: no module. GREEN: the two passes.
2. RED, a token key on line 2 and `separators` on line 4 names `separators`, line 4. Write it before the second pass.
3. RED, the value: `separators`, `keys` and `comment` come back; no `[trailer]` and no comment gives `{}`; `where` valueless gives its
   token; a subsectionless valueless `key` is inert. GREEN: the read.
4. RED user-format.test.ts, in `formatRequirements for resolved data` (:1410): `%(trailers)` and `%(trailers:only)` true, `%h` and
   `%(trailers:nope)` false, and add the member to the refusal table (`%(count)…%(trailers)` false,
   `…%(trailers)%(count)` true). Fails: the member does not exist. GREEN: one line.
5. RED archive interop: the refusal rows (`toEqual` on tsgit's whole `data`, `toContain` on git's stderr) and the comment rows.
   Fails: `archive` reads the config leniently and knows only `#`. GREEN: archive-subst.ts. The three "archives" rows are GUARDs.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/trailer-config.test.ts test/unit/domain/pretty/user-format.test.ts test/unit/domain/pretty/user-format.properties.test.ts test/unit/application/commands/internal/archive-subst.test.ts test/integration/archive-export-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/trailer-config.ts test/unit/application/primitives/internal/trailer-config.test.ts src/domain/pretty/user-format.ts test/unit/domain/pretty/user-format.test.ts src/application/commands/internal/archive-subst.ts test/integration/archive-export-interop.test.ts && npm run check:spelling
```

### Commit

`fix(archive)!: refuse a trailer key with no value where a file prints trailers`

## Part 4 — The sequencer's strip follows core.commentChar

### Context

Files: `src/application/commands/internal/commit-message.ts`, `src/application/commands/internal/commit-hooks.ts`,
`src/application/commands/rebase.ts`, `src/application/commands/internal/rebase-merges-steps.ts`,
`test/unit/application/commands/internal/commit-hooks.test.ts`, `test/integration/rebase-merges-interop.test.ts`.

- commit-message.ts:62 `stripComments(message: string): string` drops the lines that start with `#`. It becomes
  `stripComments(message, comment = '#')`. Its other callers keep the default and do not change: commit.ts:297,
  rebase.ts:2489 (the last squash), replay-sequence.ts:953 (the resolution `--continue` commits), commit-hooks.ts:56.
- commit-hooks.ts:143 `sequencerCleanup(mode: string | undefined): (message: string) => string` becomes
  `sequencerCleanup(mode: string | undefined, comment?: string)`, and `strip` passes the character on. Update its doc: the lines that
  open with the comment string, `#` by default.
- rebase.ts:519, in `pickMessage`: `return sequencerCleanup((await readConfig(ctx)).commit?.cleanup)(edited);`
- rebase-merges-steps.ts:491, in `commitTwoHead`: the same call on `edited.value`.
  Both pass `core?.commentString` of the same `readConfig`. The field exists since part 2.

Internal symbols only.

Unit table: commit-hooks.test.ts:835, `it.each` rows `[mode, input, expected]` calling `sut(mode)(input)`.

Interop. The fixtures that build a kept comment live in rebase-merges-interop.test.ts, not in the plain rebase suite, so both
rows go there:

- pick: `describe('When no hook is installed and commit.cleanup is strip over a kept comment')` (:2141) — `setUp`, `setBoth`, `dated`,
  `rebaseSettled(dirs)`, `commitBytes(dir)`.
- `merge -C`: the block of :2406 to :2530 has its own `hookedFork`, `setBoth`, `rebaseSettled` (with `--rebase-merges`) and `commitBytes`.
  The merge message needs the two comment lines: give it with a verbatim `git merge -F` in the shape, or with a
  `prepare-commit-msg` that writes the file, as :2185 does.

Pin: `core.commentChar` `;`, `commit.cleanup` `strip`, message `s\n\n# h\n; semi\n`: git drops `; semi` and keeps `# h`. Two slashes under either
key drop the lines that open with them. `auto` is `#`.

### TDD steps

1. RED commit-hooks.test.ts, `sequencerCleanup('strip', ';')` over `s\n\n# h\n; semi\nb  \n` gives `s\n\n# h\nb\n`; `'//'` over a
   `// x` and a `/ y` line drops the first only. Fails: the second argument is ignored. `whitespace` with `;` keeps `; semi`
   (GUARD); no second argument drops `#` (GUARD, the existing table). GREEN: the two signatures.
2. RED interop, the pick row. Fails: tsgit keeps `; semi` and drops `# h`. GREEN: rebase.ts.
3. RED interop, the `merge -C` row. Same reason. GREEN: rebase-merges-steps.ts.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/commands/internal/commit-message.test.ts test/unit/application/commands/internal/rebase-merges-steps.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/commit-message.ts src/application/commands/internal/commit-hooks.ts src/application/commands/rebase.ts src/application/commands/internal/rebase-merges-steps.ts test/unit/application/commands/internal/commit-hooks.test.ts test/integration/rebase-merges-interop.test.ts && npm run check:spelling
```

### Commit

`fix(rebase): strip the comment lines core.commentChar names`

## Part 5 — A clean pick keeps the message bytes

### Context

Files: `src/application/commands/internal/commit-hooks.ts`, `test/unit/application/commands/internal/commit-hooks.test.ts`,
`src/application/commands/cherry-pick.ts`, `test/unit/application/commands/cherry-pick.test.ts`,
`test/integration/raw-commit-message-interop.test.ts`, `test/integration/cherry-pick-interop.test.ts`.

commit-hooks.ts gains, beside `sequencerCleanup` (:143) and on its `CLEANUP_*` constants (add `verbatim`):

```ts
export type SequencerCleanup = 'verbatim' | 'whitespace' | 'strip' | 'scissors';
/** The mode a cleanup word names, case-sensitive; any other word names none. */
export const sequencerCleanupMode = (raw: string | undefined): SequencerCleanup | undefined
/** The mode `commit.cleanup` asks the sequencer for. */
export const configuredCleanup = async (ctx: Context): Promise<SequencerCleanup | undefined>
```

`configuredCleanup` reads `(await readConfig(ctx)).commit?.cleanup` through `sequencerCleanupMode`. Consumers: cherry-pick.ts takes
`configuredCleanup` and the type (it names the result of the mode helper below) in this part; `sequencerCleanupMode` is used here and by the
opts reader of part 9. The type lives here and not in
sequencer-state.ts: that file will import this one, and the other way round would be a cycle.

cherry-pick.ts:221 `createPickCommit(ctx, source, cData, parentId, tree, opts)` writes
`sanitizeMessage(messageDraft(cData.message, source, opts.recordOrigin), { allowEmpty: false })`. It becomes the draft cleaned by

```
mode = configuredCleanup(ctx) ?? (opts.recordOrigin ? 'whitespace' : undefined)
sequencerCleanup(mode, core.commentString)(draft)        never refuses an empty text
```

in one small helper. Drop the `sanitizeMessage` import. `createCommit` takes an empty message. `messageDraft` (:215) and
`appendCherryPickOrigin` (:206) do not change here, except the "equivalent-mutant" note on `/\s$/`: its subject, the stripspace that
always ran after, is gone, so delete the note. `--continue` keeps `commitResolvedReplay` (replay-sequence.ts:947): it strips and refuses an empty
message, whatever the config says. The reflog subject (`subjectLine(cData.message)`, :258) does not change.

Pins, `commit.cleanup` unset, no `-x`. Source → commit:

| Source | Commit |
|---|---|
| `feat: add g (#12)` | the same bytes |
| `s\r\n\r\nb\r\n` | the same bytes |
| `s  \n\nbody  \n\n` | the same bytes |
| `s\n\n\n\nb\n` | the same bytes |
| `\n\n \t\ns\n` | `s\n` |
| `s\f\n\nb\v\n` | the same bytes |
| `""`, `\n\n`, two spaces | picked, empty message |
| `caf\xe9` with no encoding header | `caf\xc3\xa9` |

Source `s  \n\n# c\nbody`, by `commit.cleanup`:

| Value | no `-x` | `-x` |
|---|---|---|
| unset | the same bytes | `s\n\n# c\nbody\n\n<x>\n` |
| `default`, `bogus`, `STRIP`, `""` | the same bytes | `s\n\n# c\nbody\n\n<x>\n` |
| `verbatim` | the same bytes | `s  \n\n# c\nbody\n\n<x>\n` |
| `whitespace`, `scissors` | `s\n\n# c\nbody\n` | `s\n\n# c\nbody\n\n<x>\n` |
| `strip` | `s\n\nbody\n` | `s\n\nbody\n\n<x>\n` |

Source `# a\n# b\n` under `strip`: empty message, and `<x>\n` with `-x`. A cut line in the source (`# ---… >8 ---…`) is a comment line for
`strip` and text for the rest: nothing below it is cut.

Paths: a single pick, each pick of a sequence, a pick with `allowEmpty`, and the picks after `--continue` or `--skip`, with the config read
at the commit: a sequence stopped with no cleanup set, then `commit.cleanup = strip`, then `--skip`, cleans the rest as `strip`.
`core.commentChar` `;` and `strip` over `s\n\n# h\n; semi\n` commits `s\n\n# h\n`.

Unit helpers in cherry-pick.test.ts: `seedFeature()` (:128), `makeCleanRootPick(ctx, fileName, message)` (:307, stores the message as
it is), `seedDoubleConflict`, `seedCleanThenConflict`, `readCommit(ctx, id)` (:82), `codeOf` (:88). The config is appended with
`ctx.fs.append(…/config, encode('\n[commit]\n\tcleanup = strip\n'))`, as `setUser` (:76) does.

**The one old test that changes:** cherry-pick.test.ts:2287, `describe('cherryPickRun — empty source message')`, "Then the commit step
refuses with EMPTY_COMMIT_MESSAGE". It becomes "Then it commits the empty message": `result.kind` is `picked` and
`readCommit(…).message` is `''`. cherry-pick.test.ts:2341 (`--continue` with no `MERGE_MSG` refuses) stays as it is.

Interop, raw-commit-message-interop.test.ts: `MESSAGES` (:31), `seedTwins(message, 'main')` (:114, `side` is the clean commit), `ENV`
(:22), `withRepo`, `git`. Add a `describe.each` over `MESSAGES`, plus `feat: add g (#12)`, `s\n\n\n\nb\n`, `s\f\n\nb\v\n`, `\n\n` and
two spaces. Both tools pick `side`; compare `git cat-file commit HEAD` as bytes and the status. git runs with
`GIT_COMMITTER_DATE='1700000000 +0000'`, tsgit under `withFixedClock` from no-commit-state-fixtures.ts:162. A commit whose message is not
UTF-8: take `git cat-file commit side`, replace the message, write it with `git hash-object -t commit -w --literally --stdin` from a
Buffer, and pick that id. The new rows open with `trackedRepositories()`; leave `withRepo` for the old ones.

Interop, cherry-pick-interop.test.ts: append one top-level block that parts 8, 9, 10 and 12 extend.

```ts
describe.skipIf(!GIT_AVAILABLE)('cherry-pick interop — the message of a pick', { timeout: 60_000 }, () => {
  // root = makeScratchRoot('pick-message') in beforeAll; rmSync in afterAll; then const open = trackedRepositories();
  // twinsWith(label, message, prepare): a git-built history copied by copyTwins, `prepare(dir)` run on both copies
  //   base (f, k); side: cf (f, conflicts), one (new file), kf (k, conflicts), two (new file), each committed with
  //   `commit -q --cleanup=verbatim --allow-empty-message -F <file>` and tagged by its name; main then changes f and k
});
```

`runGitSteps(dir, steps)` (dates and identity fixed), `copyTwins`, `makeScratchRoot`, `withFixedClock` and `noCommitState(dir)` are already
imported (:89). `noCommitState` holds the files, index, HEAD, its commit bytes, the refs and every state file, so one
`toEqual` is a whole row, and equal ids prove every commit of a sequence. Config goes in through `runGitSteps(dir, [['config', key, value]])`.

### TDD steps

1. RED commit-hooks.test.ts: `sequencerCleanupMode` gives each of the four words back, and `undefined` for `default`, `bogus`, `STRIP`,
   `''` and `undefined`. Fails: no such function. GREEN: the function on one readonly list of the words.
2. RED cherry-pick.test.ts: a table of the first pins (no final LF, trailing blanks, CRLF, inner blank lines), message equal byte for
   byte. Fails: stripspace. And the three empty sources commit `''`, replacing the test at :2287. Fails: `EMPTY_COMMIT_MESSAGE`.
   GREEN: `createPickCommit` through `sequencerCleanup` and `configuredCleanup`, with no `-x` rule yet.
3. RED: the `-x` column for unset, `bogus` and `verbatim`. `verbatim` passes (GUARD); unset and `bogus` fail, since step 2 keeps `s  `. GREEN: the
   `whitespace` fallback.
4. RED, `core.commentChar` `;` with `strip`. Fails: `#` lines go. GREEN: pass the string.
5. The rest of the table, the comment-only source and the config set between a stop and `--skip`: GUARD, the code is there.
6. Interop rows of both files: write the first of each kind before step 2 and see it fail on the added LF; by path: single, sequence, after
   `--continue` (the resolution itself stays `strip`), after `--skip`, `--allow-empty`, under `strip` and `whitespace`.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/commit-hooks.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/raw-commit-message-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/commit-hooks.ts test/unit/application/commands/internal/commit-hooks.test.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/raw-commit-message-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick): commit the message of the picked commit byte for byte`

## Part 6 — The message of a replay is built once, before the merge

### Context

Files: `src/application/commands/internal/replay-sequence.ts`, `src/application/commands/cherry-pick.ts`,
`src/application/commands/revert.ts`, `test/unit/application/commands/internal/replay-sequence.test.ts`.

Behaviour stays the same for `cherry-pick` and `revert`; the seam is what part 8 needs, so that a config refusal lands before the
merge with the sequencer written.

replay-sequence.ts today:

- `ReplayCommand` (:97), `Replayed { source, cData, abbrev }` (:246), `StopContext { seq, source, cData, remaining, currentHead }` (:603).
- `readReplayed(ctx, command, source, known)` (:323), the `-n` path: reads the commit, refuses a merge, abbreviates.
- `replayStep(ctx, lock, command, source: { oid, known }, currentIndex)` (:501) and
  `accumulateReplays(ctx, lock, command, todo, known)` (:536), called at :347 with `resume.seq.known`. `NoCommitResume` (:423) holds `seq`, `opts`,
  `currentHead`.
- `applyStep(ctx, command, { todo, opts, applyOne }, stop)` (:779) builds `replayed` outside the `catch`, which only guards `applyOne`.
- `commitStep` (:793) builds `stop` before it calls `applyStep`.

After:

```ts
// ReplayCommand
/** The message git builds before it merges; it can refuse on the config. */
readonly draft: (ctx: Context, source: ObjectId, cData: CommitData, opts: SequencerOpts) => Promise<string>;
// Replayed and StopContext
readonly draft: string;
```

- `readReplayed` calls `command.draft` after its merge check, and before nothing else reads the index. It needs the options: pass
  `opts` beside `known` in the `source` argument of `replayStep`, and hand `accumulateReplays` the `resume` in place of `known`.
- `StopContext` carries the draft, but `commitStep` builds the stop before the draft exists. So `applyStep` takes
  `Omit<StopContext, 'draft'>` and gives back `{ outcome, draft }`; `commitStep` builds the full stop from it. The abbreviation stays outside the
  `catch`, `command.draft` then `applyOne` go inside it. `refusePickThenRethrow` (:713) already picks the fields it needs; a
  `CONFIG_MISSING_VALUE` is not in `RETURNED_FAILURES`, so abort-safety stays as git leaves it.

cherry-pick.ts:

- `draft: (_ctx, source, cData, opts) => Promise.resolve(messageDraft(…))`, then fold `messageDraft` (:215) into it.
- `writeNoCommitMarkers` (:132) reads `replayed.draft`; `createPickCommit` (:221) and `persistStop` (:264) take the draft, not `source`
  and `opts.recordOrigin`; `stopRun` (:185) passes `stop.draft`.

revert.ts:

- `draft: (_ctx, source, cData) => Promise.resolve(revertMessage(cData, source))`.
- `revertDraft(cData, source, conflicts)` (:131) becomes a function of the draft and the conflicts. `writeNoCommitMarkers` (:124), `persistStop` (:176)
  and the empty stop in `stopRun` (:202) use the carried draft; `buildRevertCommit` (:141) uses `replayed.draft` in its
  `sanitizeMessage(…, { allowEmpty: false })`. Keep the directive above that line, with its text pointing at the draft.

Unit fixtures in replay-sequence.test.ts: `twoCommitRepo()` (:499) gives `{ ctx, first, second }`; `replaySequence` is driven at :551 with a
partial command cast to `ReplayCommand`. That test needs `draft: () => Promise.resolve('')` in its cast command, and its
`objectContaining` can assert the draft. No other cast command reaches a replay (`resumeNoCommitReplay` at :165 has an empty todo).

### TDD steps

1. RED replay-sequence.test.ts, `replaySequence`: a command whose `draft` rejects with a `TsgitError` `CONFIG_MISSING_VALUE`, `applyOne` rejecting with
   another error, a todo of `[first, second]`, `multiPick: true`, a fresh `sequenceHead`. Then the thrown error is the draft's, `sequencer/todo`
   holds both lines, `sequencer/head` and `abort-safety` hold the head. Fails: `draft` is never called, so `applyOne`'s error comes out.
   GREEN: `applyStep`.
2. RED, the draft and the options reach the step: `applyOne` gets `draft` as `command.draft` built it from `opts.recordOrigin`, and a stopped run gives it
   back in `stop.draft`. Fails: neither field exists. GREEN: `Replayed`, `StopContext`, `commitStep`.
3. RED, the no-commit pass: `resumeNoCommitReplay` with a rejecting `draft` keeps the todo and rejects with that error, and `writeNoCommitMarkers`
   receives the draft. A merge commit in the todo refuses through `refuseMerge` before `draft` runs: make `draft` reject with
   something else and assert `refuseMerge`'s error. GREEN: `readReplayed`.
4. REFACTOR cherry-pick.ts and revert.ts on the carried draft. GUARD: their unit suites and the raw-message interop, unchanged.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/replay-sequence.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/raw-commit-message-interop.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/replay-sequence.ts src/application/commands/cherry-pick.ts src/application/commands/revert.ts test/unit/application/commands/internal/replay-sequence.test.ts && npm run check:spelling
```

### Commit

`refactor(cherry-pick): build the message of a replay once, before its merge`

## Part 7 — The -x line joins a trailer block

### Context

Files: `src/domain/pretty/trailers.ts`, `test/unit/domain/pretty/trailers.test.ts`,
`test/unit/domain/pretty/trailers.properties.test.ts`, `src/application/commands/cherry-pick.ts`,
`test/unit/application/commands/cherry-pick.test.ts`, `test/integration/raw-commit-message-interop.test.ts`.

trailers.ts, internal, consumed by cherry-pick.ts in this same part:

```ts
/** Whether git would find a trailer block at the end of `message`: what `-x` appends to. */
export const hasTrailerBlock = (message: string, config: TrailerConfig = {}): boolean => {
  const { start, end } = locateBlock(message, grammarOf(config));
  return start < end;
};
```

It runs on the escape-carrying string, not on bytes: every test the port makes is on ASCII. So it uses `grammarOf` as it is, without the
byte strings of `formatTrailers`.

cherry-pick.ts, `appendCherryPickOrigin` (:206), today `` `${message.replace(/\s+$/, '')}\n\n(cherry picked from commit ${source})\n` ``:

```
text = message, with a final LF added when it has text and no final LF ("" stays "")
gap  = hasTrailerBlock(text) ? '' : '\n'
`${text}${gap}(cherry picked from commit ${source})\n`
```

Call it with the default grammar here; part 8 passes the config.

**One more fault on the same draft.** `withConflictBlock` (:140) goes through `conflictMergeMsg`, which skips leading blank lines again. The draft of an
empty message under `-x` opens with one, and git keeps it. So `withConflictBlock` writes the draft as it is, followed by
`conflictsHint(sortedRecordedPaths(conflicts))` (src/application/commands/internal/cherry-pick-state.ts:43). `conflictMergeMsg` stays for `revert` and `rebase`.

```
empty message, -x, conflict:  git "\n<x>\n\n# Conflicts:\n#\tf\n"     tsgit "<x>\n\n# Conflicts:\n#\tf\n"
```

Pins. "add" is no gap, "blank" is the gap. `X` is an earlier `<x>` line, `CUT` a `#` cut line.

| Message | |
|---|---|
| `s\n\n` + `Signed-off-by: a <a@x>\n`, `Co-authored-by: b\n`, `Note: something\n`, `X\n` | add |
| only a title: `s\n`, `fix: x\n`, `Signed-off-by: a\n`, `X\n` | blank |
| `s\n\nFoo: a` | LF added, then add |
| `s\n\nFoo: a\n  \n`, `s\n\nFoo: a\n\n`, `s\n\nFoo: a\n\n\n` | add: git writes no line feed of its own, the lines stay |
| `s\n\nFoo: a\n# note\n`, `s\n\nFoo: a\n\n# note\n`, `s\n\nFoo: a\n# note\nBar: b\n` | add |
| `s\r\n\r\nFoo: a\r\n` | add |
| `Signed-off-by: a` under 3 plain lines / under 4 | add / blank |
| `Co-authored-by: b` or `Acked: b`, then one plain line | blank |
| `Foo: a\n  more\n`; `plain\n  more\nSigned-off-by: a\n`; `  more\nSigned-off-by: a\n` | add |
| `s\n\nb\n---\n\nFoo: a\n` / `s\n\nFoo: a\n---\n`, `s\n\nFoo: a\n\n---\n` | add / blank |
| `Foo: a\n` then `CUT` and text; then `\nConflicts:\n\tf\n`; then `\n# Conflicts:\n#\tf\n` | add |
| `s\n\nCUTFoo: a\n`, `s\n\nb\nCUT\nFoo: a\n` | blank |
| `Bug #42` | blank |
| `https://x.y/z`; the same above `Zed: 1` / `Foo ://x` | blank / add |
| `s\n\n\f\nFoo: a\n`; `Foo: a\n\fbar\n` | blank |
| byte `e9` in the value / in the token | add / blank |
| `s  \n`, `s\n\n\n`, `s\r\n`, `""` | blank, the bytes above kept: `s  \n\n<x>\n`, `s\n\n\n\n<x>\n`, `s\r\n\n<x>\n`, `\n<x>\n` |

The commit under no cleanup value is that draft cleaned as `whitespace`; `verbatim` keeps it, so an empty source commits `\n<x>\n` under
`verbatim` and `<x>\n` under every other value.

Unit helpers: cherry-pick.test.ts `describe('cherryPickRun — the -x provenance footer')` (:2246), `makeCleanRootPick`. In a string literal the
byte `e9` is `'\uDCE9'`.

Interop: raw-commit-message-interop.test.ts. The draft rows at :193 gain `-n -x`; `REPLAYS` (:70) gains `cherry-pick -x` stopped on the clash;
the committed rows of part 5 gain `-x`, and `-x` under `verbatim`. Add the footer messages of the table as one more `describe.each`, `-n -x` (draft) and
`-x` (commit bytes). An unused `/\s$/` import or note must not stay.

The bundle of the cherry-pick entry grows by about 1.7 kB gzipped. The size gate runs in the session, not here: do not touch the size
limits, say it in the final message.

### TDD steps

1. RED trailers.test.ts, `hasTrailerBlock` over the whole table, one `it.each` with a label per row. Fails: no such function. GREEN:
   the function. The rows with a missing final LF belong to cherry-pick.ts, not here.
2. RED trailers.properties.test.ts, `numRuns` 100, generators beside `subjectArb`, `bodyArb`, `trailersArb` (:10), lines free of cut lines, `Conflicts:` and
   comments: a title plus a paragraph of trailers has a block; a title alone never has one; for any message with a title, the draft
   `-x` builds from it (rebuild it in the test: text, gap, a 40-hex footer line) has a block, so a second `-x` adds no gap. They pass
   once step 1 is green: GUARD.
3. RED cherry-pick.test.ts, `-n -x` drafts through `MERGE_MSG`: after `Signed-off-by` no gap; no final LF gets one, then no gap; `s\n\n\n` keeps
   its lines; `''` gives `\n<x>\n`. Fails: main trims and always writes the gap. GREEN: `appendCherryPickOrigin`. The tests at :1092, :2247 and :2628 stay as they are.
4. RED cherry-pick.test.ts, a conflicting commit with an empty message under `-x`: `MERGE_MSG` opens with the line feed. Fails: it is
   skipped. GREEN: `withConflictBlock`.
5. Interop rows: write the `-n -x` one and the stopped one before steps 3 and 4.

### Gate

```bash
npx vitest run test/unit/domain/pretty/trailers.test.ts test/unit/domain/pretty/trailers.properties.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/raw-commit-message-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/pretty/trailers.ts test/unit/domain/pretty/trailers.test.ts test/unit/domain/pretty/trailers.properties.test.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/raw-commit-message-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick): add the -x line to a trailer block and keep the bytes above it`

## Part 8 — -x reads trailer.* and refuses a valueless key

### Context

Files: `src/application/commands/cherry-pick.ts`, `test/unit/application/commands/cherry-pick.test.ts`,
`test/integration/cherry-pick-interop.test.ts`.

The `draft` of `CHERRY_PICK_COMMAND` passes `await readTrailerConfig(ctx)` (src/application/primitives/internal/trailer-config.ts, part 3) to
`appendCherryPickOrigin` and on to `hasTrailerBlock`, only when `opts.recordOrigin`. Nothing else changes: part 6 put the draft where the refusal
leaves git's state.

Pins, tokens:

| Message | Config | |
|---|---|---|
| `s\n\nBug #42\n` | `trailer.separators` = `#` / none | add / blank |
| `s\n\nNote: something\n` | `trailer.separators` empty | blank |
| `s\n\nAcked: b\nplain\n` | `trailer.q.key` = `Acked`, or `trailer.Acked.` with only `where`, `ifexists`, `ifmissing`, `command` or `cmd` | add |
| the same | `trailer.Acked.foo` = `x`, or nothing | blank |
| `s\n\nFoo: a\n; note\n`, and `Foo: a` then a `;` cut line and text | `core.commentChar` = `;` | add |
| `s\n\nFoo: a\n# note\n`, and `Foo: a` then a `#` cut line and text | `core.commentChar` = `;` | blank |

Pins, valueless `trailer.separators`, `trailer.<t>.key`, `.command`, `.cmd` (git: exit 128, stderr `missing value for '<key>'`):

- One pick with `-x`: nothing merged, no `sequencer`, no `MERGE_MSG`, no `CHERRY_PICK_HEAD`, a clean status.
- A sequence, and one with `-n`: the same, and `sequencer/` is written with the whole todo, `opts`, and `head` and `abort-safety` at HEAD.
- After `--skip`: the reset is done; after `--continue`: the resolution is committed. The todo holds the rest, no marker.
- No `-x`, `--abort`, or `where` / `ifexists` / `ifmissing` valueless: no refusal.
- With a staged change, or on a merge commit: that refusal comes first (`WORKING_TREE_DIRTY`, `CHERRY_PICK_MERGE_NO_MAINLINE`).
- With an untracked file in the way of the pick: the config refusal comes first.
- `separators` and a token key both valueless: `separators`, whatever the lines.

tsgit's refusal: `{ code: 'CONFIG_MISSING_VALUE', key, source, line }`, `source` the path of the config file.

Unit helpers: `dataOf` (:97), `seedFeature`, `seedRange`, `seedDoubleConflict`, `makeCleanRootPick`, `seedMerge` (:217). For the resume rows make the key
valueless after the stop.

Interop: the block part 5 appended. One `describe.each` of the token rows with `-x`, HEAD's commit bytes equal; one of the refusal rows, `noCommitState`
equal and both refusals checked. The valueless key is appended to `.git/config` with `appendFileSync`; run git with
`tryRunGitWithExit` for its stderr.

### TDD steps

1. RED unit, `trailer.separators` = `#` over `Bug #42`: no gap. Fails: the default grammar. GREEN: pass the config. The other token rows at
   unit level: one keyless token and one comment character, GUARD.
2. RED unit, a single `-x` pick over a valueless `trailer.separators`: the full error data, `MERGE_MSG` and `CHERRY_PICK_HEAD` absent, `f` untouched. If step 1's
   GREEN already refuses, record it as a GUARD. Then the sequence, `-n`, `--skip` and `--continue` rows with the state left, GUARD.
3. Interop: write the token rows and the refusal rows before step 1's GREEN; they fail on the gap and on the missing refusal.
4. GUARDs: no `-x` over the same config picks; `where` valueless picks; the staged change and the merge commit refuse first; the
   untracked file refuses second.

### Gate

```bash
npx vitest run test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick)!: read trailer.* for the -x line and refuse a key with no value`

## Part 9 — cherry-pick stores its cleanup mode

### Context

Files: `src/application/primitives/config-read.ts`, `src/application/commands/internal/sequencer-state.ts`,
`test/unit/application/commands/internal/sequencer-state.test.ts`, `src/application/commands/cherry-pick.ts`,
`test/unit/application/commands/cherry-pick.test.ts`, `test/integration/cherry-pick-interop.test.ts`.

All internal. config-read.ts gains one export that is not re-exported by the primitives index:

```ts
/** Every entry of `key` under the subsectionless `[<section>]` of a config text already read, in file order. */
export const findEntriesIn = (raw: string, source: string, section: string, key: string): ReadonlyArray<LocatedConfigEntry> =>
  [...entriesIn(tokenizeConfig(raw, source), source, section, key)];
```

beside `findEntries` (:987). `entriesIn` (:967) yields `{ key: 'options.default-msg-cleanup', source, line, value }`, `value` `null` when there is none. No second
read of the file.

sequencer-state.ts:

- `SequencerOpts` (:29) gains `readonly cleanup?: SequencerCleanup | undefined`, the type imported from commit-hooks.ts (part 5).
- `serializeOpts` (:117) writes `no-commit`, `allow-empty`, `record-origin`, then `\tdefault-msg-cleanup = <mode>\n`. git writes `allow-empty` before
  `record-origin`; fix the order and the comment.
- `writeSequencerOpts` (:126) writes the file when any of the four is set.
- `readSequencerOpts` (:144): each `default-msg-cleanup` entry, in file order, is checked: no value throws `configMissingValue(key, source, line)`, a word that is
  neither `default` nor one `sequencerCleanupMode` knows throws `configInvalidEnumValue(key, source, value, line)` (src/domain/commands/error.ts:1180 and :1389).
  The last entry wins; `default` reads as `whitespace`. No entry leaves `cleanup` out.
- The directive on `hasTrueKey` (:138) says opts files are never hand-edited. Leave it: a valueless flag still reads as false.

Pins of the opts file by hand, then `--skip`:

```
default-msg-cleanup = bogus, then = strip        dies on bogus          = strip, then = bogus     dies on bogus
default-msg-cleanup = strip, then = verbatim     verbatim               valueless, then = strip   dies on the first
default-msg-cleanup =                            dies                   STRIP                     dies
DEFAULT-MSG-CLEANUP = strip                      strip                  = default                 cleans as whitespace
```

git exits 128, "Invalid cleanup mode <word>". `--continue` leaves everything as it was; `--skip` has already reset; `--abort` does not read the file.

cherry-pick.ts:

- `PickOptions` (:92) and `sequencerOptsOf` (:154) are `SequencerOpts` less two fields: use `SequencerOpts` throughout and drop both.
- `cherryPickRun` (:277) builds the options once, with `noCommit` and `cleanup: await configuredCleanup(ctx)`, and passes them to `assertIndexAcceptsRun`,
  `runNoCommitReplay` and `runSequence`.
- A resume keeps what `readSequencerOpts` gave (`resolveResumeOpts`, :329) and never adds the config's mode to it. `cherryPickContinue` already reads it
  before it commits the resolution, and `cherryPickSkip` after the reset: both as git.
- The mode of a commit is `opts.cleanup ?? (await configuredCleanup(ctx)) ?? (opts.recordOrigin ? 'whitespace' : undefined)`.
- The note on the lone resume in `resolveResumeOpts` stays: a lone pick has no pick left.

Until part 11, `revert` reads the same file after the resolution is committed. That is known.

Pins:

| Run | `sequencer/opts` |
|---|---|
| `commit.cleanup` = `strip`, `whitespace`, `verbatim`, `scissors` | `\tdefault-msg-cleanup = <value>\n`, last line |
| unset or an unknown word, no other option | no file |
| `-n`, `strip` | `\tno-commit = true\n`, then the mode |
| `--allow-empty -x` | `allow-empty`, then `record-origin` |

Stored `strip`, config now unset, `whitespace` or `verbatim`, `--skip`: cleans as `strip`. Nothing stored, config now `strip`: cleans as `strip`, still no file.

Test helpers: `seqPath` (:19) in sequencer-state.test.ts; cherry-pick.test.ts `seedDoubleConflict`, `seedRange`, `dataOf`, `readState` (:2997, local to its block). The opts
assertions at cherry-pick.test.ts:626, :772, :2741, :3033, :3146, :3253 stay true.

### TDD steps

1. RED sequencer-state.test.ts: the sweep of the 8 flag sets by 5 modes (none and the four), exact file text (or no file), read back equal. The rows with
   `allowEmpty` and `recordOrigin`, and those with a mode, fail: the order, and no fourth line. GREEN: write and read a valid word.
2. RED, `default` reads as `whitespace`; the key in upper case; two valid entries, the last wins.
3. RED, one test per refusal: `bogus`, `STRIP`, an empty value (`CONFIG_INVALID_ENUM_VALUE` with `value`), no value (`CONFIG_MISSING_VALUE`), each with
   `key` `options.default-msg-cleanup`, `source` the opts path and `line`; `bogus` on line 2 before `strip`, and after it; the entry under `[core]` is ignored. GREEN: the
   check.
4. RED cherry-pick.test.ts: a sequence stopped under `strip` writes the line; a config changed to unset, `whitespace` or `verbatim` before `--skip` still
   strips. Fails: no line, and the config decides. GREEN: store, then prefer.
5. RED cherry-pick.test.ts, `bogus` by hand: `--continue` refuses with HEAD, `CHERRY_PICK_HEAD`, the index and `MERGE_MSG` untouched; `--skip` refuses with the reset done;
   `--abort` returns. After step 3 these are GUARDs.
6. RED interop in the block of part 5, before step 4: the four values by `-n` and plain, `noCommitState` equal; the changed-config rows; one row stops with tsgit and
   resumes with git's `--continue`, one the reverse, under `strip`; the by-hand rows, both refuse and leave the same state.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/sequencer-state.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/application/commands/internal/sequencer-state.ts test/unit/application/commands/internal/sequencer-state.test.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick)!: keep the cleanup mode of a sequence in sequencer/opts and refuse one git does not know`

## Part 10 — cherry-pick refuses a valueless commit.cleanup

### Context

Files: `src/application/primitives/internal/diff-config-gate.ts`,
`test/unit/application/primitives/internal/diff-config-gate.test.ts`, `src/application/commands/cherry-pick.ts`,
`test/unit/application/commands/cherry-pick.test.ts`, `test/integration/cherry-pick-interop.test.ts`.

diff-config-gate.ts: `DiffConfigClass` (:27) gains `'sequencer'`; `CLASS_FINDERS` (:94) gives it `[...BASIC, cleanupValue]`, where

```ts
/** git's sequencer reads `commit.cleanup` as a string: with no value it dies. */
const cleanupValue: RefusalFinder  // findFirstValuelessEntry(ctx, 'commit', undefined, ['cleanup']) as { kind: 'valueless', line, entry }
```

`findFirstValuelessEntry` is config-read.ts:812; the candidate shape is the one `userdiff` (:57) builds. The gate already takes the lowest line among
the finders and the eager `core.*` and `core.abbrev` keys.

cherry-pick.ts: the four `assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'basic', workTree: … })` calls (`cherryPickRun` :281, `cherryPickContinue` :376,
`cherryPickSkip` :421, `cherryPickAbort` :448) pass `'sequencer'`. The later `assertDiffConfigValid(ctx, 'status')` does not change. `rebase` keeps its own, later check.

Pins (git: exit 128, `missing value for 'commit.cleanup'`, nothing changed):

- run, `-n`, a range; `--continue`, `--skip`, `--abort`, in a sequence or on a lone stop.
- With nothing in progress, a bad revision, a staged change or a detached HEAD: git still names the config.
- With a bad `diff.renameLimit` or `core.abbrev`: the lower line of the two.
- With a bad `merge.renames` on a later line: `commit.cleanup`.
- A valued entry after the valueless one: still a refusal.

The entry in the global file is a known limit of every eager check here (they read the repository's own file): no row.

Test helpers: diff-config-gate.test.ts `seededCtx(config)` (:23), `catchTsgitError` (:35); cherry-pick.test.ts `dataOf` (:97). Interop: the block of part 5, `appendFileSync` for the key.

### TDD steps

1. RED diff-config-gate.test.ts, "Given the sequencer class": a valueless `commit.cleanup` refuses, `toEqual({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup', source, line })`.
   Fails: the class does not exist. Then: a valued one resolves; valueless then valued refuses on the first line; it carries `basic` (one row,
   `diff.renamelimit = abc`); with that key above, then below, the lower line wins; the `basic` class ignores `commit.cleanup` (GUARD). GREEN: the class.
2. RED cherry-pick.test.ts, one test per entry point, the full data, with the state before and after equal (`snapshotFiles` from ./fixtures.js, imported
   at :53). Fails: each goes on. GREEN: the four calls, one at a time.
3. RED cherry-pick.test.ts, a detached HEAD with a valueless key names `commit.cleanup`. GUARD after step 2.
4. RED interop, before step 2: every pin line, `noCommitState` of both copies equal, git's stderr and tsgit's data on the same key.

### Gate

```bash
npx vitest run test/unit/application/primitives/internal/diff-config-gate.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/diff-config-gate.ts test/unit/application/primitives/internal/diff-config-gate.test.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick)!: refuse a commit.cleanup with no value before touching anything`

## Part 11 — revert refuses and stores as cherry-pick does

### Context

Files: `src/application/commands/revert.ts`, `test/unit/application/commands/revert.test.ts`,
`test/integration/revert-interop.test.ts`, `src/application/commands/internal/replay-sequence.ts`.

revert.ts:

- The four gate calls (`revertRun` :239, `revertContinue` :287, `revertSkip` :336, `revertAbort` :351) pass `'sequencer'` (part 10).
- `REVERT_SEQUENCER_OPTS` (:188) stays the default; its comment ("the opts file is always absent") is no longer true, rewrite it. `revertRun` (:238) builds
  `{ ...REVERT_SEQUENCER_OPTS, noCommit, cleanup: await configuredCleanup(ctx) }` (commit-hooks.ts, part 5) and passes it to `assertIndexAcceptsRun`,
  `runNoCommitReplay`, and `runSequence` (:220) and `stopRun` (:195), which take the options as an argument.
- `resumeReverts` (:312) reads the file itself, after the resolution is committed. The read moves to its callers: `revertContinue` reads it before
  `finaliseStoppedReplay`, `revertSkip` after `skipStoppedReplay`; only when `resume.todoOnDisk` is defined, else the default, as cherry-pick.ts:334 does.
- No cleanup value changes a revert's message, not even `verbatim`: `buildRevertCommit` does not change.

replay-sequence.ts, `stopSequence` (:637): git writes `sequencer/opts` once, when the sequence starts, and never again. A resume that stops again must leave the bytes on
disk: `writeSequencerOpts` moves under the same `stop.seq.sequenceHead !== undefined` as `writeSequencerHead`.

```
opts by hand "default-msg-cleanup = default", --skip, second stop:    git: the file unchanged    tsgit: "= whitespace"
```

Pins:

- `commit.cleanup = strip`, a stopped sequence: `[options]\n\tdefault-msg-cleanup = strip\n`; with `-n`: `\tno-commit = true\n` first.
- Valueless `commit.cleanup`: `revert` run, `--continue`, `--skip`, `--abort` exit 128 and change nothing.
- `default-msg-cleanup = bogus` by hand: `--continue` refuses before it commits the resolution; `--skip` has reset; `--abort` goes on.

Unit helpers in revert.test.ts: `seedConflictStop()` (:886, a lone stop), `seedRangeConflictStop()` (:1076), `seedLinear` (:112), `dataOf` (:76), `exists` (:108), `gitDir`
(:85). The opts assertions at :735, :2160 and :2296 stay true. A `--skip` that meets a second conflict is at :1904.

Interop: revert-interop.test.ts, a new top-level block shaped as the one part 5 added to the cherry-pick suite: `makeScratchRoot`, `copyTwins`, `runGitSteps`, `noCommitState`,
`withFixedClock` are imported (:60); `buildRevertConflictRange` (:375) shows a history whose reverts conflict. `trackedRepositories()` for the repositories.

### TDD steps

1. RED revert.test.ts, one test per entry point with a valueless `commit.cleanup`: the full data, the state unchanged. Fails: each goes on. GREEN: the four calls.
2. RED, a stopped range under `strip` writes the mode; the same with `noCommit`. Fails: the constant options. GREEN: the options as an argument.
3. RED, `bogus` by hand and a resolved conflict: `revertContinue` refuses with `CONFIG_INVALID_ENUM_VALUE`, HEAD unmoved, `REVERT_HEAD` and `MERGE_MSG` still there. Fails: the
   resolution is committed first. GREEN: move the read. `revertSkip`, `revertAbort`: GUARD.
4. RED, `default` by hand, `--skip`, a second conflict: the file is byte for byte the same. Fails: `whitespace` is written. GREEN: `stopSequence`. The
   refused `-n` resumes (:2282) and cherry-pick.test.ts:2727 are GUARDs.
5. RED interop, before steps 1 and 2: the refusals, the stored line plain and `-n`, the file kept at a second stop, the by-hand rows.

### Gate

```bash
npx vitest run test/unit/application/commands/revert.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/internal/replay-sequence.test.ts test/integration/revert-interop.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/revert.ts test/unit/application/commands/revert.test.ts test/integration/revert-interop.test.ts src/application/commands/internal/replay-sequence.ts && npm run check:spelling
```

### Commit

`fix(revert)!: refuse a commit.cleanup with no value and keep the cleanup mode in sequencer/opts`

## Part 12 — The conflict block of a pick opens with the cut line under scissors

### Context

Files: `src/domain/pretty/trailers.ts`, `src/application/commands/internal/cherry-pick-state.ts`,
`test/unit/application/commands/internal/cherry-pick-state.test.ts`, `src/application/commands/cherry-pick.ts`,
`test/unit/application/commands/cherry-pick.test.ts`, `test/integration/cherry-pick-interop.test.ts`.

Bytes, after the draft:

```
<blank line>
# ------------------------ >8 ------------------------
# Do not modify or remove the line above.
# Everything below it will be ignored.
#
# Conflicts:
#	f
```

- trailers.ts: export `cutLine` (part 2), `#` by default, so the text has one home. Its new consumer is cherry-pick-state.ts. Internal.
- cherry-pick-state.ts:43 `conflictsHint(paths)` becomes `conflictsHint(paths, cleanup?: SequencerCleanup)`: under `'scissors'` the four lines go between the line feed and
  `# Conflicts:`. `conflictMergeMsg(draft, paths)` (:33) takes and passes the same argument; part 13 uses it. merge.ts:1288 and :1293 and
  rebase-merges-steps.ts:419 call `conflictsHint(paths)` and do not change: they belong to `git merge`.
- cherry-pick.ts: both places that write a stopped draft (`writeNoCommitMarkers` and `persistStop`) pass `opts.cleanup ?? (await configuredCleanup(ctx))`; the stored mode wins. That
  expression is also the start of the commit's mode: name it once. A draft with no conflicts gets no block, whatever the mode.

The character stays `#` in this block whatever `core.commentChar` says: a known divergence. The resolution's commit is not touched by this: it drops every `#` line.

Unit table: cherry-pick-state.test.ts:127 (`conflictMergeMsg`) and :164 (`conflictsHint`).

### TDD steps

1. RED cherry-pick-state.test.ts: `conflictsHint(paths, 'scissors')` gives the exact bytes; `strip`, `whitespace`, `verbatim` and none give the old ones (GUARD); one `conflictMergeMsg` row
   under `scissors`. Fails: the argument is ignored. GREEN.
2. RED cherry-pick.test.ts: `commit.cleanup = scissors`, a conflicting pick, `MERGE_MSG` exact; with `noCommit`; an empty stop has no block (GUARD). Then a sequence stored as
   `strip` that stops again under a config now `scissors` has no cut line, and the reverse has one. GREEN: the two writers.
3. GUARD cherry-pick.test.ts: resolve the first one and continue: the commit holds the message alone.
4. RED interop in the block of part 5, before step 2: plain, `-x`, `-n`, an empty message under `-x -n`, and the two changed-config stops, `noCommitState` equal.

### Gate

```bash
npx vitest run test/unit/application/commands/internal/cherry-pick-state.test.ts test/unit/domain/pretty/trailers.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/pretty/trailers.ts src/application/commands/internal/cherry-pick-state.ts test/unit/application/commands/internal/cherry-pick-state.test.ts src/application/commands/cherry-pick.ts test/unit/application/commands/cherry-pick.test.ts test/integration/cherry-pick-interop.test.ts && npm run check:spelling
```

### Commit

`fix(cherry-pick): open the conflict block with the cut line under commit.cleanup=scissors`

## Part 13 — The same block for revert and rebase

### Context

Files: `src/application/commands/revert.ts`, `test/unit/application/commands/revert.test.ts`, `test/integration/revert-interop.test.ts`,
`src/application/commands/rebase.ts`, `test/unit/application/commands/rebase.test.ts`, `test/integration/rebase-interop.test.ts`.

`conflictMergeMsg(draft, paths, cleanup?)` takes the mode since part 12. The bytes:

```
<draft>
<blank line>
# ------------------------ >8 ------------------------
# Do not modify or remove the line above.
# Everything below it will be ignored.
#
# Conflicts:
#	f
```

- revert.ts: the function that adds the block to the draft (`revertDraft` before part 6), called by `writeNoCommitMarkers` and `persistStop`, passes `opts.cleanup ?? (await configuredCleanup(ctx))`.
  The options reach both since part 11. An empty stop has no block. If the expression is now written in both commands, move it beside
  `configuredCleanup` in commit-hooks.ts as one function and use it in cherry-pick.ts too.
- rebase.ts has no stored mode: `stopOnConflict` (:921, the call at :935) and `stopOnStepConflict` (:2809, the call at :2815) pass `await configuredCleanup(ctx)`. The merge line in
  `stopOnConflict` keeps the original message. The text goes to `MERGE_MSG` and to `rebase-merge/message`: both hold the block in git.
- A squash or fixup stop lists no conflicts and does not change.

Unit helpers: revert.test.ts `seedLinear`, `seedConflictStop`; rebase.test.ts `seedConflict(ctx?)` (:1990, runs the rebase and stops on `t2`) — the config has to be in place before the run, so
copy its history or append the config through a context that already holds it; :9383 shows the `MERGE_MSG` assertion.

Interop: revert-interop.test.ts, the block of part 11. rebase-interop.test.ts: `buildConflict(dir)` (:410, HEAD on `topic`, `t2 conflict` clashes with main on `f.txt`), `makePeerPair`, `tryRunGitWithExit`.
Plain: `git rebase main` against `repo.rebase.run({ upstream: 'main' })`. Interactive: `repo.rebase.run({ upstream: 'main', interactive: [{ action: 'pick', oid }, …] })` against
`git rebase -i main` with `GIT_SEQUENCE_EDITOR=true`. Compare `MERGE_MSG` and `rebase-merge/message` whole, and assert that git's holds the cut line.

### TDD steps

1. RED revert.test.ts, `MERGE_MSG` under `scissors`, plain and `noCommit`; a stored `scissors` with the config now unset. Fails: no cut line. GREEN: revert.ts.
2. RED rebase.test.ts, a plain stop under `scissors`: `MERGE_MSG` and `rebase-merge/message` hold the block. Same reason. GREEN: `stopOnConflict`.
3. RED rebase.test.ts, an interactive stop. GREEN: `stopOnStepConflict`.
4. GUARD rebase.test.ts: resolve and continue: the commit holds the message alone.
5. RED interop, before the GREENs: revert plain and `-n`; rebase plain and interactive.

### Gate

```bash
npx vitest run test/unit/application/commands/revert.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/cherry-pick.test.ts test/integration/revert-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-stop-messages-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/revert.ts test/unit/application/commands/revert.test.ts test/integration/revert-interop.test.ts src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-interop.test.ts && npm run check:spelling
```

If commit-hooks.ts and cherry-pick.ts change for the shared function, add both to the `biome check` list.

### Commit

`fix(revert,rebase): open the conflict block with the cut line under commit.cleanup=scissors`

## Part 14 — Docs

### Context

Docs only, no source. Files: `docs/known-divergences.md`, `docs/BACKLOG.md`, `docs/design/cherry-pick.md`, `docs/use/commands/cherry-pick.md`,
`docs/use/commands/revert.md`, `docs/use/commands/archive.md`.

- docs/known-divergences.md: delete the rows `**(cherry-pick -x)** Trailing blanks…` (:784) and `**(cherry-pick)** Picking a commit with an empty message…` (:794) with their code blocks. Rewrite
  `**(core.commentChar)**` (:564): the sequencer's `strip` and the trailer block now follow the key; the todo help, the squash template, the
  conflict block, the cleanup of `--continue`, and git's death on an empty value do not. Extend `**(commit)** Message cleanup drops a form feed…` (:776): every `whitespace` or `strip` cleanup does,
  `-x` included; a plain pick keeps it.
- docs/BACKLOG.md: 32.115 done, in the shape 32.125 has: `~~32.115~~` in the release order table (:74), `- [x]` on the entry (:1029).
- docs/design/cherry-pick.md: §2.3 (:76) says the blank line comes from the block, not from the draft, and gives the `scissors` lines; `createPickCommit` (:214) and `messageDraft` (:222 to :230) follow
  the code: the draft is built before the merge, cleaned by the stored mode, else `commit.cleanup`, else `whitespace` with `-x`, else nothing.
- docs/use/commands/cherry-pick.md: the message rule and the `-x` rule under Behaviour (near :92); under Throws (:130): `CONFIG_MISSING_VALUE` for a valueless `commit.cleanup` on every verb, for the valueless trailer keys
  with `recordOrigin`, and `CONFIG_INVALID_ENUM_VALUE` / `CONFIG_MISSING_VALUE` for a `default-msg-cleanup` git does not know, each marked **breaking**. `EMPTY_COMMIT_MESSAGE` only on `continue`.
- docs/use/commands/revert.md: the first and the third of those refusals under Throws (:123); the opts file of a sequence holds the mode.
- docs/use/commands/archive.md: under Throws (:119), the valueless trailer keys where a file prints `%(trailers)`, **breaking**.

Follow the prose of each file: short sentences, no history. No absolute path.

### TDD steps

No code, so no RED. GUARD: `npm run docs:json` leaves reports/api.json as part 2 committed it. If it changes, commit it with this part and say so in the
final message.

### Gate

```bash
npm run check:spelling && npm run docs:json && git diff --stat -- reports/api.json
```

### Commit

`docs(cherry-pick): describe the message bytes, the -x block and the new refusals`
