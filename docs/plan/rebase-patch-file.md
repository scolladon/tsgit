# Plan — the rebase patch file

> Source: design doc `docs/design/rebase-patch-file.md` (its parts 6 to 16; 1 to 5 shipped in #376) · Rulings `R-1492, R-1494, R-1495, R-1496, R-1497`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: read `Common ground` and your own part, then the design sections it names.
> `plan-lint.sh` enforces the schema below.

<!-- cspell:words uart defp defmacro defmodule defimpl defprotocol UNITCHECK numstat xfuncname nosuch suppressblankempty indentheuristic quotepath initialization finalization classdef proto Backticked udce nosuchkey -->

## Sizing rules

- One part = one agent = one commit, at most 6 edited files and about 5 RED→GREEN cycles. Backticked
  paths in `### Context` are files the part creates or edits; reference paths are plain text.
- Parts run in order in one working tree. Each part is green alone: unit, its interop files, types, dead code.
- `knip` counts an export used only by tests as dead code. Every new export of a part therefore has a
  consumer in `src/` in that same part. Do not export a type that no `src/` file imports.
- Order constraints of the design hold: 7 (part 2) before all the rest; 11 and 12 (parts 11–15) before 13
  (parts 16–19); 13 before 14 (parts 20–22).

| Design part | Plan parts |
|---|---|
| 6 | 1 |
| 7 | 2 |
| 8 | 3 |
| 9 | 4, 5, 6, 7, 8 |
| 10 | 9, 10 |
| 11 + R-1496 numstat, rename, grep | 11, 12, 13, 14 |
| 12, 13 | 15, 16, 17, 18, 19 |
| 14 | 20, 21, 22 |
| 15 + R-1496 blame | 23, 24, 25, 26 |
| 16 | 27, 28 |
| docs | 29 |

## Common ground

**Licence rule (R-1495), absolute, every part.** Never open, search, download, quote or reconstruct from memory
git's `userdiff.c`, nor any copy, extract or earlier prototype of it. The built-in heading patterns come only from the
rule table in the design (section "The 28 built-in drivers"), checked against the output of the installed git.

**git.** Pins are git 2.56.1, every `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, fixed
dates. A probe lives in a script run with `bash` (`set -euo pipefail`, one absolute `d=$(mktemp -d) || exit 1`), never in
the worktree. Pass `--no-ext-diff` to every `git diff` and `git show`.

**Tests.** `describe('Given …')` > `describe('When …')` > `it('Then …')`; Arrange / Act / Assert comments; `sut` is the
function or object under test. One RED at a time, run before its code. Assert error data, not only the class. Compare byte
arrays with `Buffer.compare(ours, theirs)` equal to 0: a failing `toEqual` on a large array looks like a timeout. No ignore
directive, no `any`, no backlog, ruling or part number in `src/` or `test/`. 100 % coverage of touched code.

**Words used below.** RED: the test fails against the code as it stands at that step, for the stated reason. GUARD: the
test already passes there, for the stated reason; write it anyway, never break code to see it fail.

**Commands.** Unit: `npx vitest run --project unit <files>`. Interop: `npx vitest run --project integration <files>`.
Part gates do not run `check:size`: the browser bundle is at 395.53 kB of 396 kB and the session raises the cap.
`reports/api.json` is regenerated once, by the session, after part 29 (`npm run docs:json`).

**Shape of the code this plan moves toward.** All in src/domain/diff/patch-serializer.ts, none re-exported from
src/domain/diff/index.ts (src/public-types.ts re-exports that whole barrel, so an entry there is public):

```ts
interface RenderStyle extends PatchPathPrefix {
  readonly abbreviate: (id: string) => string; // part 2
  readonly quote: (name: string) => string;    // part 4
  readonly suppressBlankEmpty: boolean;        // part 24
}
interface RenderedPatch { readonly text: string; readonly refusal?: TsgitError } // text: part 2, refusal: part 18
export function renderPatchAbbreviated(files: ReadonlyArray<DrivenPatchFile>, style: PatchStyle): RenderedPatch;
```

**Consumers of `renderPatch`** (public signature and option set never change): src/application/primitives/patch-id.ts;
src/application/commands/rebase.ts until part 2; library users through src/public-types.ts. In tests it is called by
test/integration/diff-reconstruct.ts (used by the diff-patch, diff-patch-git-parity, diff-recursive, diff-textconv,
diff-type-change, diff-whitespace, diff-whitespace-modes, lfs-pointer and rename-similarity suites),
test/integration/show-render/reconstruct.ts (show-interop), diff-attr-binary-interop and line-diff-xdiff-interop (which strips
the heading itself). `diff-trees`, `show` and `log` do not call it: they return structured data. `range-diff` shares only
`computeHunks`. A prototype of shapes 1 to 4 ran 17 of these integration files: 893 passed, no golden in
test/integration/fixtures/diff-patch moved. They are GUARDs of parts 3, 5 and 10; a moved golden is a defect.

## Part 1 — Patch file: top-level files only, rendered at the stop (design part 6)

### Context
- `src/application/commands/rebase.ts`
  - `renderCommitPatch(ctx, cData)` :539 diffs with `{ recursive: true }` (:545); the comment at :543 is wrong and goes.
    Call `diffTrees(ctx, parentTree, cData.tree)` without `recursive`, then drop every change that has a directory mode on
    either side (`isDirectory` from src/domain/objects/file-mode.ts:38) BEFORE hydrating: a tree read as a blob throws.
    A tree sorts as its name plus a slash, so a tree and a file never pair: file → directory is a delete plus an add.
  - `StopFields.patch` (:2157) becomes `cData: CommitData`; `stoppedLineFields` (:2544) returns `cData: line.cData`;
    `ReplayedLine.patch` (:2419) and the render in `replayInstruction` (:2446) go; `persistInteractiveStop` (:2172) renders
    `patch: await renderCommitPatch(ctx, fields.cData)`. Its six callers all pass `stoppedLineFields`: `persistMeldStop`,
    `stopOnStepConflict`, `stopForDroppedEdit`, `stopOnHookRefusal`, `persistPickStop`, `stopForEdit`.
  - `persistStop` (:632) keeps its render and its empty patch for a merge.
  - Stays: `materialiseQuotedPatchFiles` (paths quoted before the renderer) until part 4.
- `test/unit/application/commands/rebase.test.ts`: the test at :411 ("Then the rebase-merge/patch file recurses into the
  sub-directory") pins the wrong behaviour and flips. Existing assertions at :328 stay.
- New `test/integration/rebase-patch-fixtures.ts`, the shared builder of every later interop part (not a test file, so
  vitest does not collect it). Exports, all used by the interop file:
  - `DATED_ENV` (as in test/integration/rebase-patch-id-interop.test.ts:35), `text(latin1)`;
  - `PatchRow { label; base?(dir); main?(dir); side(dir); config?: ReadonlyArray<readonly [key, value]> }`;
    the builder makes: a base commit with `c` = `x\n` plus `base`, a main commit `c` = `main\n` plus `main`, a side commit
    `c` = `side\n` plus `side`, and leaves `side` checked out. Every row therefore conflicts in `c`;
  - `STOPS`: plain, `--rebase-merges`, interactive `pick`; plus the interactive variants `edit` (stops by itself), `squash`
    and `fixup` conflict, empty pick, hook refusal;
  - `stopBoth(row, stop)`: copies one seed twice, runs git on one and tsgit on the other under a fixed clock
    (`vi.useFakeTimers({ toFake: ['Date'] })`), and returns `{ theirs, ours, exitCode, outcome }`;
  - `patchOf(dir)`, `expectSamePatch(run)`: `Buffer.compare` is 0, and on failure prints both texts.
  - `gitlink(dir, name, oid)`: `git update-index --add --cacheinfo 160000,<oid>,<name>` and commit; no real submodule.
  Reuse test/integration/interop-helpers.ts (`runGit`, `runGitEnv`, `tryRunGitWithExit`, `GIT_AVAILABLE`) and
  test/integration/rebase-hook-log.ts (`gitRebaseTodo` for a prepared git todo, `installHookLog`, `setHookFlag`).
- New `test/integration/rebase-patch-file-interop.test.ts` with a `@proves` header (surface `rebase`, bucket
  `cross-tool-interop`, one `unique` sentence, interopSurface `rebaseMerge`), copied in form from rebase-patch-id-interop.
- `docs/known-divergences.md`: remove the entry "(rebase) `rebase-merge` patch lists changes below the top level" at :655,
  with its code block.
- New exports: test fixtures only; nothing public.

Design rows owned here: the whole table "Which changes git lists"; the first two rows of "Config keys and attributes";
the whole table "Which stops write it"; shape 6.

### TDD steps
1. RED unit (rebase.test.ts:411, renamed "… lists the top-level file only"): the patch holds `diff --git a/f.txt b/f.txt` and
   not `sub/g.txt`. Fails: the recursive diff lists `sub/g.txt`.
2. RED interop, plain stop, four rows: `d/y` modified (nothing listed); file → directory (delete only); directory → file
   (add only); rename into a directory (delete only). Fails: tsgit also lists the nested path.
   GREEN: non-recursive diff, directory modes dropped.
3. RED unit: a clean interactive run of two picks reads no blob for a patch. Spy the object reads by content, not by call
   count: delete from the store the parent-side blob of a file that only the patch would read, and expect the run to succeed.
   Fails: `replayInstruction` renders before each line and throws `OBJECT_NOT_FOUND`. If the merge itself reads that blob in
   the chosen shape, pick a fast-forwarded line, where only the renderer reads it.
   GREEN: render in `persistInteractiveStop`.
4. GUARD interop, plain stop, already equal on main: top-level modify, add, delete; symlink change, file ↔ symlink, mode +
   content (skip these three on win32); gitlink bump, add, delete, file ↔ gitlink; rename and copy, each with
   `diff.renames` unset, `true`, `false`, `copies`; binary modify, add, delete; no newline at the end; CRLF content; Latin-1
   content (the raw byte e9, delivered by #376); a root commit and a merge commit under `--rebase-merges` (0 bytes).
5. GUARD interop, one row per key of the first config row (`diff.context` … `format.pretty`), each set to a value that changes
   `git diff`; and a driver's `textconv`, `cachetextconv`, `command`, `wordRegex`, plus a binary file with a `textconv`.
   They pass because tsgit reads none of these for this file.
6. GUARD interop, the stop kinds: conflict, `edit`, empty pick, squash conflict, fixup conflict, hook refusal, each with a
   nested change beside `c` after step 3. And a line refused by an untracked occupant after a stop that wrote a patch: no
   `patch` file on either side (`STALE_STOP_FILES`, src/application/commands/internal/rebase-state.ts, already removes it).
   `break` and `exec` have no tsgit form: no row.
7. REFACTOR: keep `renderCommitPatch` under 20 lines; remove the ledger entry.

### Gate
```bash
npx vitest run --project unit test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/internal/rebase-state.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-interop.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/commands/rebase.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-patch-fixtures.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): list only top-level files in the patch file, as git does`

## Part 2 — Patch file: the length of the ids on the index lines (design part 7)

### Context
- `src/domain/diff/patch-serializer.ts`
  - `shortOid` :124 and `ZERO_OID_ABBREV` :59 fix 7 characters. Six places print an `index` line: `renderAddBlock` :414,
    `renderDeleteBlock` :433, `modePreamble` :470, `renderBrokenModifyBlock` :573, `twoPathIndexLine` :669,
    `renderAddBinary` :759 and `renderDeleteBinary` :768.
  - The `prefix: PatchPathPrefix` parameter of every block renderer becomes `style: RenderStyle` (`old`, `new`,
    `abbreviate`). `renderPatchWithBound` builds the default style `{ ...prefix, abbreviate: shortOid }`; the zero id goes
    through `abbreviate` like any other, so keep a full-length zero id constant instead of `ZERO_OID_ABBREV`.
    SHA-256 repositories have a 64-character zero: derive it from the length of the id on the other side.
  - New internal `renderPatchAbbreviated(files, style)`, returning `{ text }` (an object from the start: part 18 adds
    `refusal` to it). It shares the loop and the bound check of `renderPatchWithBound`.
    Not exported from src/domain/diff/index.ts. Consumer: rebase.ts, so `knip` is quiet.
- `src/application/commands/rebase.ts`: `renderCommitPatch` collects both ids of every change plus the zero id, calls
  `abbreviateAll(ctx, ids)` (src/application/primitives/abbreviate-object-id.ts, already imported here) AT the stop, after the
  merge wrote its blobs, and passes `abbreviate: (id) => known.get(id) ?? id`. Never `FreshStop.known`: that map is
  taken before the first pick. The zero id is `ctx.hashConfig.hexLength` zeros.
- `test/unit/domain/diff/patch-serializer.test.ts`, `test/unit/domain/diff/patch-serializer.properties.test.ts`
- `test/integration/rebase-patch-file-interop.test.ts` (add the length rows; builder in rebase-patch-fixtures.ts).
- No new public symbol. `renderPatch` keeps its bytes.

Design rows owned here: the whole table "`index` lengths". The edge described under it (listing cache) stays apart: no row.

### TDD steps
1. RED unit, table over block kinds (modify, mode + content, add, delete, binary add, binary delete, type change, rename with
   an edit, broken modify): `abbreviate` returns uneven lengths per id, the zero id included; the `index` line shows them.
   Fails: `renderPatchAbbreviated` does not exist. GREEN: `RenderStyle`, the new entry.
2. GUARD property: for arbitrary files, the entry with a 7-character `abbreviate` equals `renderPatch`.
3. RED interop, plain stop, `core.abbrev` = 12, `no`, 40, 4, each over modify, add and delete. Fails: tsgit prints 7.
   GREEN, after 4 and 5 are red: `abbreviateAll` at the stop.
4. RED interop, `core.abbrev = 4` with a rival blob, written before the GREEN of 3 (fails: 7 characters): one sharing the new id; one
   sharing the old id; one whose id starts `00004`, which lengthens the zero id; and the stopped merge itself writing the rival (search a `side`
   text whose conflicted `c` blob shares four characters with a patch blob). `findObjectWithPrefix` (interop-helpers.ts:692) finds contents.
5. RED interop, 16384 packed objects give 8 (`packTinyBlobs(dir, count)`, interop-helpers.ts:662), also before that GREEN. GUARD: unset, `auto` and
   16383 packed give 7.
6. GUARD interop after step 3: `core.abbrev = 12` over interactive conflict, `edit`, squash, fixup, empty pick.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/unit/domain/diff/patch-length.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/primitives/patch-id.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/patch-serializer.ts src/application/commands/rebase.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): size the ids of the patch file as git does`

## Part 3 — Empty files, mode-only changes, empty file turned binary (design part 8)

### Context
- `src/domain/diff/patch-serializer.ts`
  - shape 2: `renderAddBlock` and `renderDeleteBlock` push the two name lines before testing for an empty side. An empty
    side stops after `index`. An absent content counts as empty.
  - shape 3: `modePreamble` prints no `index` line when both ids are equal.
  - shape 4: `renderBinaryBody` prints `/dev/null` for a side of 0 bytes. In a modify both sides exist: always name both.
    `/dev/null` stays in `renderAddBinary` and `renderDeleteBinary`.
- `test/unit/domain/diff/patch-serializer.test.ts`: exactly these 8 tests move, a prototype showed: "an empty-content add file
  change" (:171), "an empty-content delete" (:249), "a mode-only modify (content identical)" (:577), "a type change with no blob
  content on either side" (:723), "an add PatchFile with no newContent" (:981), "a delete PatchFile with no oldContent" (:1012),
  "a modify whose old side is empty and new side is binary" (:1115), its mirror (:1148). Line numbers drift after part 2.
- `test/integration/rebase-patch-file-interop.test.ts`
- `renderPatch` is public: its text moves toward `git diff`, a plain fix. No signature change. patch-id hashes this text: a
  dropped `index` line was skipped already, the dropped name lines repeat what `diff --git` says, so equivalence holds.

Design rows owned here: shapes 2, 3, 4.

### TDD steps
1. RED unit: rewrite the empty add, empty delete, absent-content and empty type-change tests to end at `index`. Fails: two name
   lines follow. GREEN.
2. RED unit: the mode-only modify has no `index` line. Fails: `index` with twice the same id. GREEN.
3. RED unit: the two empty-against-binary modifies name both sides. Fails: `/dev/null`. GREEN.
4. RED interop (written before each GREEN, one row per shape): empty file added, empty file deleted, mode change only (skip on
   win32), empty file becoming binary and back.
5. GUARD: the suites named in Common ground pass untouched, goldens included; the patch-id suite too.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/unit/application/primitives/patch-id.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/diff-patch.test.ts test/integration/diff-patch-git-parity.test.ts test/integration/diff-type-change-interop.test.ts test/integration/diff-attr-binary-interop.test.ts test/integration/show-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/patch-serializer.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(diff): render empty files and mode-only changes as git does`

## Part 4 — Patch file: names quoted with their prefix (design part 9, first of five)

### Context
Pinned bytes (git 2.56.1, default config), `<TAB>` being one tab:

    name "a b"        diff --git a/a b b/a b        --- a/a b<TAB>            +++ b/a b<TAB>
    name "é b"        diff --git "a/\303\251 b" "b/\303\251 b"    --- "a/\303\251 b"<TAB>    (tab after the closing quote)
    name "é"          --- "a/\303\251"              (no space in the name: no tab)
    binary "bin é b"  Binary files "a/bin \303\251 b" and "b/bin \303\251 b" differ         (never a tab)
    rename            rename from "mv \303\251"     (no prefix, no tab)
    /dev/null         never quoted, never a tab

- `src/domain/path/quote-path.ts`: `quoteCStyle(name)` :15-40 escapes controls, DEL, `"` and `\`, and leaves every code unit
  from 0x80 as is, lone surrogates (escaped bytes) included. Give it a mode, not a boolean:
  `quoteCStyle(name, highBytes: 'keep' | 'escape')`. `'escape'` works on the bytes of `encodeEscaped(name)`
  (src/domain/objects/encoding.ts) and writes each byte from 0x80 as three octal digits.
  `quoteChangePaths` passes `'keep'` and still serves `materialiseQuotedPatchFiles`; both leave in part 5.
- `src/domain/diff/patch-serializer.ts`: `RenderStyle` gains `quote: (name: string) => string`; the default style of
  `renderPatch` uses the identity here, the abbreviated entry uses `quoteCStyle(name, 'escape')`. `quote` is applied to prefix
  and name together in `diffGitHeader`, the name lines, the `Binary files` lines; to the bare name in the `rename` and
  `copy` lines. One helper prints a name line and appends the tab when the NAME holds a space.
  Until part 5 the tab rule belongs to the abbreviated entry only: put it behind the style.
  `assertSafePaths` keeps its path checks for `renderPatch`; the abbreviated entry runs only the prefix check, as its names are quoted.
- `src/application/commands/rebase.ts`: `renderCommitPatch` calls `materialisePatchFiles` instead of
  `materialiseQuotedPatchFiles` (:546), else names are quoted twice.
- `test/unit/domain/path/quote-path.test.ts`, `test/unit/domain/diff/patch-serializer.test.ts`,
  `test/integration/rebase-patch-file-interop.test.ts`
- Nothing public.

Design rows owned here: shape 5 with the default `core.quotePath`, in the patch file.

### TDD steps
1. RED unit quote-path: `'escape'` turns `é` into `"\303\251"`, a lone surrogate for byte e9 into `"\351"`, leaves an ASCII name
   bare. Fails: no mode, the character is returned as is. GREEN. GUARD: every existing row under `'keep'`.
2. RED unit serializer through `renderPatchAbbreviated`: the six pinned forms above plus copy, add and delete (the
   `/dev/null` side), a name with a space and one without. Fails: names are bare and no tab. GREEN.
3. RED interop, plain stop: a name with a space; with `é`; with both; and on POSIX only (`process.platform !== 'win32'`)
   with a tab, a double quote, a newline; each as modify, add and delete, one as binary. Fails: the prefix sits outside the
   quotes, or the bytes are raw, or the tab is missing. GREEN: rebase.ts switches.
   macOS normalises no name on APFS but compares normal forms: build `é` as the composed character.

### Gate
```bash
npx vitest run --project unit test/unit/domain/path/quote-path.test.ts test/unit/domain/path/quote-path.properties.test.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/primitives/patch-id.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/path/quote-path.ts src/domain/diff/patch-serializer.ts src/application/commands/rebase.ts test/unit/domain/path/quote-path.test.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): quote the names of the patch file as git does`

## Part 5 — renderPatch quotes names itself; patch ids stay as they are (design part 9, second of five)

### Context
- `src/domain/diff/patch-serializer.ts`: the default style quotes with `'escape'` and prints the tab, so the two entries share one
  path. `assertSafePaths` shrinks to its two prefix checks (`pathPrefix.old`, `pathPrefix.new`).
- `test/unit/domain/diff/patch-serializer.test.ts`: in the table "an input that fails patch-serializer validation" (was :856)
  the rows with an unsafe path (newline add, NUL add, delete, rename newPath, copy oldPath) and in "a rejection carries a
  specific error reason" (was :2597) the rows naming oldPath, newPath and path become quoting rows. The prefix and
  `contextLines` rows stay refusals.
- `src/application/primitives/materialise-patch-files.ts`: `materialiseQuotedPatchFiles` goes with its import; its two callers
  were rebase.ts (gone in part 4) and patch-id.ts.
- `src/application/primitives/patch-id.ts` :85: call `materialisePatchFiles`. The order that keeps ids intact:
  `diffTreesEscaped` → `mapChangePaths(change, withoutWhitespace)` → hydrate → `renderPatch` (now quoting) → `canonicalise`.
  `withoutWhitespace` stays BEFORE the renderer: git strips the whitespace of a path, not of its quoted spelling. Quoting is
  injective, so equal ids stay equal and different stay different; the tab never appears (no space is left).
- `src/domain/path/quote-path.ts`: `quoteChangePaths` goes. `quoteCStyle` keeps both modes: `'keep'` has no caller
  between this part and part 7. Keep it with its tests: it is a parameter value, not an export, so `knip` stays quiet.
- `test/unit/domain/path/quote-path.test.ts`: the `quoteChangePaths` describe goes.
- Public effect: `renderPatch` text moves toward `git diff`, and a path holding a control character no longer throws
  `INVALID_DIFF_INPUT`. Plain fix, no signature change.

Design rows owned here: shape 5 in `renderPatch`.

### TDD steps
1. RED unit: the listed validation rows, now expecting quoted text. Fails: `INVALID_DIFF_INPUT` is thrown. Also a spaced name in
   `renderPatch` takes the tab: fails, no tab. GREEN: default style, `assertSafePaths` reduced.
2. GUARD before and after the change of patch-id.ts: test/unit/application/primitives/patch-id.test.ts :767-900 (whitespace in
   a path, newline, the quoted spelling of another path, a forged index line) and the whole rebase-patch-id interop file. After step 1 and
   before patch-id.ts moves, names holding a control character are quoted twice: still injective, still green.
3. REFACTOR: delete `materialiseQuotedPatchFiles`, `quoteChangePaths` and their tests.
4. GUARD: the consumer suites of Common ground; rename-similarity and lfs-pointer use names without space.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/unit/domain/path/quote-path.test.ts test/unit/domain/path/quote-path.properties.test.ts test/unit/application/primitives/patch-id.test.ts test/unit/application/primitives/materialise-patch-files.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-id-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/diff-patch.test.ts test/integration/diff-patch-git-parity.test.ts test/integration/diff-recursive-interop.test.ts test/integration/show-interop.test.ts test/integration/rename-similarity-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/domain/diff/patch-serializer.ts src/application/primitives/materialise-patch-files.ts src/application/primitives/patch-id.ts src/domain/path/quote-path.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/path/quote-path.test.ts \
  && npm run check:spelling
```

### Commit
`fix(diff): quote unusual path names in a rendered patch instead of refusing them`

## Part 6 — A malformed core.quotePath is refused before any write (design part 9, third of five)

### Context
- git reads the key in its default config, the class of `core.abbrev`: a probe with `core.quotePath = maybe` made
  status, log, diff, show, blame, grep, cat-file, commit, stash, merge, cherry-pick, rebase, describe, rev-parse, branch,
  tag and ls-files all exit 128. Valueless is true. Text: `fatal: bad boolean config value 'maybe' for 'core.quotepath'`.
- `src/application/primitives/internal/repo-state.ts`: add `'quotepath'` to `CORE_BOOLEAN_KEYS` (:183) and to the docblock list at
  :229-240. Nothing else: the finder, the race by line and the error exist.
- `test/unit/application/primitives/internal/repo-state.test.ts`: model at :679 (core.trustctime) and the `describe.each` after it
  for accepted spellings.
- `test/integration/core-abbrev-config-interop.test.ts`: `COMMANDS`, `VALUES`, `copyWith(lines)` (appends under `[core]`),
  `refusalOf`, `gitTextOf` (has no boolean form: add `CONFIG_BAD_BOOLEAN_VALUE`), `ORDERS`. Update its header comment and
  `unique` line: it now covers core.abbrev and core.quotePath.
- Error code `CONFIG_BAD_BOOLEAN_VALUE` exists; nothing new is public. Breaking: returning commands start to throw.

Design rows owned here: refusal row 1 (`core.quotePath`).

### TDD steps
1. RED unit: `quotePath = maybe` refuses with code, key `core.quotepath`, value `maybe`, source. Fails: it returns. GREEN.
   GUARD: valueless and `false` pass.
2. RED interop: `quotePath = maybe` over every entry of `COMMANDS`: both refuse, nothing written (write before the GREEN of 1).
   GUARD after: a bad `quotePath` and a bad `ignorecase`, both orders, name the lower line.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/internal/repo-state.test.ts \
  && npx vitest run --project integration test/integration/core-abbrev-config-interop.test.ts test/integration/config-boolean-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/repo-state.ts test/unit/application/primitives/internal/repo-state.test.ts test/integration/core-abbrev-config-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(config)!: refuse a malformed core.quotePath before any write, as git does`

## Part 7 — Patch file: core.quotePath honoured (design part 9, fourth of five)

### Context
- Pinned: with `core.quotePath=false` only names holding a control character, `"` or `\` stay quoted (`"a/t\tb c"`), and `é` is
  written raw. The last entry wins; valueless is true; unset is true.
- `src/application/primitives/config-read.ts`: `ParsedConfig.core.quotePath?: boolean` beside `fileMode` (:84), the mutable twin
  (:1508), the field union (:1693) and map (:1699, `quotepath: 'quotePath'`), `finalizeCore` (:2468).
  Decision: an additive optional field on the exported config type; it shows in reports/api.json, regenerated by the session.
- `test/unit/application/primitives/config-read.test.ts`: table near :2405 (`filemode`).
- `src/domain/diff/patch-serializer.ts`: `PatchStyle` gains `highBytes: 'keep' | 'escape'`, handed to `quoteCStyle`; `renderPatch`
  always uses `'escape'`. No new `PatchOptions` field: R-249 forbids a public rendering option.
- `test/unit/domain/diff/patch-serializer.test.ts`, `src/application/commands/rebase.ts` (`renderCommitPatch` reads
  `(await readConfig(ctx)).core?.quotePath`), `test/integration/rebase-patch-file-interop.test.ts`.

Design rows owned here: shape 5 under `core.quotePath = false`, in the patch file.

### TDD steps
1. RED unit config: `quotePath = false`, valueless, two entries. Fails: the field is absent. GREEN.
2. RED unit serializer: `highBytes: 'keep'` prints `é` raw and still quotes a tab. Fails: octal. GREEN.
3. RED interop: `core.quotePath=false` with `é`, with a space, with a tab (POSIX only) and with a space plus tab. Fails: octal for
   `é`. GREEN in rebase.ts. GUARD: `core.quotePath=true` and valueless.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/config-read.test.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/path/quote-path.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/domain/diff/patch-serializer.ts src/application/commands/rebase.ts test/unit/application/primitives/config-read.test.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): honour core.quotePath in the patch file`

## Part 8 — Patch file: names that are not UTF-8, and the excluded rows compared (design part 9, last of five)

### Context
- `diffTrees` without `recursive` goes through src/domain/diff/tree-diff.ts, whose paths are `entry.name`: a byte that is not UTF-8
  is already U+FFFD there. `TreeEntry.nameBytes` holds the bytes. `diffTreesEscaped` (diff-trees.ts:190) keeps them but only recurses.
- `src/application/primitives/diff-trees.ts`: new `diffTopLevelEscaped(ctx, a, b): Promise<TreeDiff>` beside `diffTreesEscaped`. It
  resolves both inputs with `resolveInput` (:528), replaces each entry's `name` by `decodeEscapingInvalid(entry.nameBytes)`, and calls
  the domain diff, which already sorts and compares by `nameBytes`. Internal: not exported from
  src/application/primitives/index.ts, as `diffTreesEscaped` is not.
- `test/unit/application/primitives/diff-trees.test.ts`
- `src/application/commands/rebase.ts`: `renderCommitPatch` calls it. The directory filter stays.
- `test/integration/rebase-patch-file-interop.test.ts`
- `test/integration/rebase-patch-id-interop.test.ts`: `NOT_COMPARED` (:390) excludes the patch file from the newline-path rows
  (:471, :653) because the header form differed, and the interactive rows of `describeRow` (:289) say "patch file not compared".
  Since part 5 the forms agree: compare `patchOf` with `Buffer.compare`, drop the constant and the words from the titles.
- Out of scope: the public `diffTrees` result for such names (docs/known-divergences.md:691 keeps its entry).

Design rows owned here: shape 5, byte from 0x80 that is not UTF-8. These rows run on Linux only
(`describe.skipIf(process.platform !== 'linux')`): macOS cannot hold the names. They are not pinned yet: the first Linux run pins them,
so say in the part report that CI must confirm them. Expected form: `"a/\351"`.

### TDD steps
1. RED unit: two trees whose entries differ in the bytes e8 and e9 give two paths, `\udce8` and `\udce9`. Fails: the function does not
   exist. Build the entries from bytes with the tree helpers of the diff-trees suite. GREEN.
2. RED interop: build the stopped commit with
   `git fast-import` (`importCommit` in the patch-id interop file is the model) on Linux: modify, add, delete of a name with byte e9.
   Fails on Linux: `\357\277\275` in the header. On macOS the row is skipped; step 1 carries the RED there. GREEN in rebase.ts.
3. GUARD: the rows of rebase-patch-id-interop, now comparing the patch file. If one is red, the cause is a defect of parts 4 or 5:
   fix it here.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/diff-trees.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/diff-trees.ts src/application/commands/rebase.ts test/unit/application/primitives/diff-trees.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): keep the bytes of a name that is not UTF-8 in the patch file`

## Part 9 — One home for the default heading rule, cut at the first invalid byte (design part 10, first half)

### Context
- `src/domain/range-diff/funcname.ts` moves (`git mv`) to `src/domain/diff/hunk-heading.ts`, with `matchFuncRec(line)`,
  `FuncLine`, `findFuncLine(lines, start, limit)`. The tests move too: test/unit/domain/range-diff/funcname.test.ts becomes
  `test/unit/domain/diff/hunk-heading.test.ts` and its properties sibling `test/unit/domain/diff/hunk-heading.properties.test.ts`.
- `src/domain/range-diff/patch-text.ts` :29 imports from the new home. It is the only importer.
- Behaviour change: `matchFuncRec` decodes with a lossy decoder and gives U+FFFD. git ends the heading at the first byte that is
  not valid UTF-8, and drops whole a character split by the 80-byte cut. Pinned with git 2.56.1: a line `caf\xe9 foo()` gives
  `@@ -5,4 +5,4 @@ caf` in `git diff` and `@@ f: caf` in `git range-diff`. Order: cut at 80 bytes, strip trailing C whitespace, then
  end at the first invalid byte. Walk with `wellFormedSequenceLength(bytes, at)` (src/domain/objects/encoding.ts:148, 0 means invalid), then decode.
  So the space before an invalid byte stays, pinned: `caf \xe9x` gives `@@ … @@ caf ` with its trailing space.
- R-281 stands: `range-diff` keeps the default rule and reads no driver.
- All internal.

Design rows owned here: "Shape 1, details", as a unit.

### TDD steps
1. REFACTOR: move the module and its tests, imports only; suites green.
2. RED unit: `caf\xe9 foo()` gives `caf`; a line of 79 ASCII bytes then `é` gives the 79 bytes; `caf \xe9x` gives `caf ` with its space. Fails: U+FFFD.
   GREEN.
3. RED property: the heading's bytes are a prefix of the line, valid UTF-8, at most 80 long. Fails on U+FFFD, whose 3 bytes are not in the
   line; write it before the GREEN of 2.
4. GUARD: `range-diff` unit and interop suites.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/hunk-heading.properties.test.ts test/unit/domain/range-diff \
  && npx vitest run --project integration test/integration/range-diff-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/hunk-heading.ts src/domain/range-diff/patch-text.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/hunk-heading.properties.test.ts \
  && npm run check:spelling
```

### Commit
`fix(range-diff): end a hunk heading at the first byte that is not UTF-8`

## Part 10 — Hunk headings by the default rule (design part 10, second half)

### Context
- `src/domain/diff/patch-serializer.ts`
  - `formatHunkHeader` (:132) gains the heading: `@@ -7,6 +7,6 @@ int main(void)`; no heading, no trailing space.
  - Used by `renderTextBody` and `renderTwoPathBody` (two paths). Add and delete blocks: the scan runs on the old side before the
    hunk, which is empty for an add and starts at line 1 for a delete, so they never have one.
  - Scan, as src/domain/range-diff/patch-text.ts:100-128 does: `start` = `oldLen > 0 ? oldStart - 1 : oldStart`;
    `findFuncLine(splitLines(oldBytes), start - 1, previous)`; `previous = start - 1`; a hunk that finds none keeps the
    heading of the hunk before. `npm run check:duplicates` may flag the copy: then move the threading into
    hunk-heading.ts and let both call it.
  - The heading adds to the line, so it is counted by `joinedLineLength`: nothing to do as long as it is part of the pushed line.
- `test/unit/domain/diff/patch-serializer.test.ts`: exactly these 5 tests move, a prototype showed: "two changes separated by 8 equal
  lines" (:416), "a pure insertion at the end with contextLines=0" (:1212), "a pure deletion at the end with contextLines=0" (:1239),
  "a changed last line at the true old-side EOF within a multi-line hunk" (:2734), "a pure insertion of the true new-side last line" (:2800).
- `test/integration/rebase-patch-file-interop.test.ts`
- `renderPatch` is public: text moves toward `git diff`. patch-id drops every line starting `@@ `, headings included: ids unchanged.

Design rows owned here: shape 1, in the file.

### TDD steps
1. RED unit: the 5 tests expect their heading; a new one for a second hunk that keeps the first one's heading; one for a rename with an
   edit. Fails: no heading. GREEN.
2. RED interop (before that GREEN): a function line above the hunk; an 80-byte cut; a Latin-1 line; two hunks where the second finds
   none; no function line at all (GUARD: equal already).
3. GUARD: the suites of Common ground, goldens included, and rebase-patch-id-interop.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/range-diff test/unit/application/primitives/patch-id.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-patch-id-interop.test.ts test/integration/diff-patch.test.ts test/integration/diff-patch-git-parity.test.ts test/integration/diff-recursive-interop.test.ts test/integration/diff-textconv-interop.test.ts test/integration/diff-whitespace-interop.test.ts test/integration/diff-whitespace-modes-interop.test.ts test/integration/line-diff-xdiff-interop.test.ts test/integration/show-interop.test.ts test/integration/rename-similarity-interop.test.ts test/integration/lfs-pointer-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/patch-serializer.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(diff): name the enclosing function on a hunk header, as git does`

## Part 11 — An empty diff driver section names no driver (design part 11, R-1496, ledger 32.56)

### Context
- Pinned with git 2.56.1 and `diff.default.binary=true`: `diff=emp` with an EMPTY `[diff "emp"]` section is binary (numstat, grep,
  patch file): the section is not a driver, so the `default` driver applies. A section with any key, even an unknown one
  (`nosuchkey = 1`) or `wordRegex`, is a driver: text. The design's verdict row says "empty section ⇒ text"; the ledger entry and
  git's output say otherwise, and git wins.
- `src/application/primitives/config-read.ts`: `mergeDiffDriver` (:2049) registers the section even with no entry. Return early when
  `sec.entries` is empty, before `acc.diff` is created. An earlier non-empty section of the same name stays registered.
- `test/unit/application/primitives/config-read-diff.test.ts`
- `test/integration/grep-interop.test.ts`: the `defaultDriver` fixture (:925-937) and its rows (:1065); add a file `g diff=emp` with an empty section.
- `docs/known-divergences.md`: remove 32.56 (:261).
- docs/use/commands/grep.md:157 carries the same note; part 29 removes it.

Design rows owned here: "an empty `[diff "x"]` section", corrected.

### TDD steps
1. RED unit: `readConfig` over an empty `[diff "emp"]` gives no `emp` in `diff`. Fails: it is registered. GREEN.
   GUARD: a section with only an unknown key is registered; `[diff "a"] binary = false` then an empty `[diff "a"]` keeps `false`.
2. RED interop (before the GREEN): grep of the empty-section file prints git's `Binary file … matches` form. Fails: tsgit returns lines.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/config-read.test.ts test/unit/domain/diff/userdiff-binary.test.ts \
  && npx vitest run --project integration test/integration/grep-interop.test.ts test/integration/diff-attr-binary-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/config-read.ts test/unit/application/primitives/config-read-diff.test.ts test/integration/grep-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(diff): treat an empty diff driver section as no driver, as git does`

## Part 12 — diff.default.binary in numstat, patch and rename scoring (design part 11, R-1496, ledger 32.59)

### Context
- Pinned with `diff.default.binary=true`, numstat of an edited file: no attribute, `diff=nosuch` and `diff=default` give `-	-`; bare
  `diff` and `diff=python` give counts. With `false`: counts everywhere, a NUL file included.
- `src/application/primitives/internal/resolve-similarity-content-kind.ts`: `resolveDriverBinary(ctx, value)` returns
  `undefined` for a value that names no driver and never falls back. The rule exists already:
  `userdiffBinaryOverride(value, drivers)` in src/domain/diff/userdiff-binary.ts (known name, else `default`).
  - `resolveDriverBinary` answers the driver's `binary` with that fallback for `'unspecified'` and for an unknown name, `undefined`
    for `true` and `false`.
  - `resolveSimilarityOverride(value, driverBinary)`: `'unspecified'` no longer returns early; it follows `driverBinary`.
- `src/application/primitives/resolve-binary-override.ts`: `'unspecified'` returns `EMPTY` whatever the driver says; it must follow
  `named.driverBinary` (`true` binary, `false` text, `undefined` empty). `default`'s own textconv is not in scope: read none.
- Their tests: `test/unit/application/primitives/internal/resolve-similarity-content-kind.test.ts` (:46 "the diff attribute is
  unspecified" passes `true` and expects `undefined`: it flips) and `test/unit/application/primitives/resolve-binary-override.test.ts`
  (:37 flips the same way for a set `driverBinary`).
- Callers that change with them, none edited: materialise-patch-files.ts (`resolveOverrideAndCommand`: numstat and patch overrides of the
  public `diff` with `withStat`), diff-trees.ts, internal/diff-binary-weighing.ts, commands/internal/staged-binary-override.ts (stash), rename
  and break scoring in detect-similarity-renames.ts. grep has its own reader, right already.
- `test/integration/diff-attr-binary-interop.test.ts`
- docs/known-divergences.md:263 (32.59) is removed in part 29 to keep this part at 5 files.

Design rows owned here: none of the tables; the R-1496 fold.

### TDD steps
1. RED unit, table of value × `default.binary` for `resolveDriverBinary` through `buildSimilarityContentKindResolver`: unspecified, unknown,
   `default`, builtin name, configured name, bare. Fails for the first two: `undefined`. GREEN.
2. RED unit `resolveBinaryOverride('unspecified', { driverBinary: true, … })` is binary on both surfaces, `false` is text. Fails: empty. GREEN.
3. RED interop numstat, before those GREENs: the pinned table through `diff(..., { withStat: true })`. Fails: counts for the first two.
4. RED interop rename scoring: git strips a CR before LF when it scores text, not binary. A file of 40 lines `line <i> of text`
   renamed with every LF turned to CRLF. Pinned: `git diff -M --raw` gives `R094` with the key unset, and an add plus a delete with
   `diff.default.binary=true`. Fails: tsgit still pairs them.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/internal/resolve-similarity-content-kind.test.ts test/unit/application/primitives/resolve-binary-override.test.ts test/unit/application/primitives/materialise-patch-files.test.ts test/unit/application/primitives/diff-trees.test.ts test/unit/application/commands/stash.test.ts \
  && npx vitest run --project integration test/integration/diff-attr-binary-interop.test.ts test/integration/rename-similarity-interop.test.ts test/integration/diff-textconv-interop.test.ts test/integration/grep-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/resolve-similarity-content-kind.ts src/application/primitives/resolve-binary-override.ts test/unit/application/primitives/internal/resolve-similarity-content-kind.test.ts test/unit/application/primitives/resolve-binary-override.test.ts test/integration/diff-attr-binary-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(diff): let diff.default.binary decide for a path with no known driver`

## Part 13 — Patch file: binary or text by attribute, driver and size (design part 11)

### Context
- New `src/application/primitives/internal/diff-driver.ts`:

    interface DiffDriver { readonly binary?: boolean }            // heading: part 17, algorithm: part 26
    export const drivePatchFiles = (ctx: Context, files: ReadonlyArray<PatchFile>): Promise<ReadonlyArray<DrivenPatchFile>>

  - One attribute provider for the call, built through `lazily` (internal/lazily.ts) as commands/internal/staged-binary-override.ts does:
    `buildAttributeProvider(ctx, { kind: 'worktree-first', index })`, so git's order holds: the work tree file, markers included, else the
    index. Then `resolveAttribute(sources, path, 'diff', macros)`; the info/attributes file is in the provider already.
  - Per side: mode regular (`100644`, `100755`) uses the attribute's driver; any other mode the `default` driver (attribute value `'unspecified'`).
    Verdict: `userdiffBinaryOverride(value, drivers)`; else `binary` when the side's size is greater than
    `readBigFileThreshold(ctx)` (internal/big-file-threshold.ts); else `undefined`, and the renderer sniffs for a NUL.
  - A side is resolved with its own path: old path for the old side.
- `src/domain/diff/patch-serializer.ts`: internal `DrivenPatchFile extends PatchFile` with optional `oldKind` and `newKind`
  (`'binary' | 'text'`). `PatchFile` itself does not change. A block is binary when either side is; `renderTypeChangeBlock` judges each block by
  its own side. The kinds win over `patchBinaryOverride`. All extra fields are optional, so a `PatchFile` is a `DrivenPatchFile`.
  Export it only because diff-driver.ts imports it.
  Part 3's early stop on an empty side comes before the binary test: `-diff` on an empty add prints no `Binary files` line.
  `renderFile` tests binary first today, so the order flips. That also touches the public `patchBinaryOverride: 'binary'` on an empty add: git agrees.
- `src/application/commands/rebase.ts`: `renderCommitPatch` passes the hydrated files through `drivePatchFiles`.
- New `test/unit/application/primitives/internal/diff-driver.test.ts`; `test/unit/domain/diff/patch-serializer.test.ts`;
  `test/integration/rebase-patch-file-interop.test.ts`.
- All internal.

Design rows owned here: shapes 7 and 10; the whole table "whose verdict wins" (its empty-section half reads "binary", see part 11); the
`core.bigFileThreshold` refusals under it.

### TDD steps
1. RED unit serializer: per-side kinds on modify, add, delete, both halves of a type change, a rename; a binary kind on an empty add
   stops at `index`. Fails: the field is ignored; the empty add says `Binary files`. GREEN.
2. RED unit diff-driver, with a memory context: attribute forms (`-diff`, `diff`, `diff=<configured>`, `diff=<builtin>`, unknown, none) ×
   `default.binary`; symlink side; size equal to, above, and threshold 0; `diff` over the threshold. Fails: no module. GREEN.
3. RED interop: `-diff`, `binary`, bare `diff` on a NUL file, `diff.<d>.binary` true and false; the same from `.git/info/attributes`;
   `diff.default.binary=true` with no attribute, an unknown driver, a symlink, `diff=python`, an empty section; `core.bigFileThreshold` 10 with size
   10, 11, and 0; large add, delete, type change, symlink; large with `diff` and with `binary=false`; mode change only of a large file;
   `.gitattributes` changed in the stopped commit, and in conflict. Fails: text where git says binary, or the reverse. GREEN in rebase.ts.
   Symlink and mode rows skip win32. Set the threshold after the seed is built, so the seed's own objects stay loose.
4. GUARD interop: `-diff` on a symlink and on the symlink half of a type change stay text; `core.bigFileThreshold` = `abc`, `-1`, empty:
   both refuse before any write.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/internal/diff-driver.test.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/diff-attr-binary-interop.test.ts test/integration/diff-textconv-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/internal/diff-driver.ts src/domain/diff/patch-serializer.ts src/application/commands/rebase.ts test/unit/application/primitives/internal/diff-driver.test.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): honour the diff attributes and the big file threshold in the patch file`

## Part 14 — Patch ids: ids or text by the same verdicts (design part 11, patch ids)

### Context
- `src/application/primitives/patch-id.ts`: `binaryKeyOf` sniffs both contents for a NUL and adds the object ids. It must follow the verdict:
  a binary change adds its ids, a text change does not, even when it holds a NUL. Use the kinds of part 13; keep the sniff when no kind is set.
  - `computePatchId(ctx, commitId)` is internal (in no barrel): add a third parameter, an object holding the shared attribute reader.
  - Look the attribute up on the path as recorded, BEFORE `withoutWhitespace` strips it. So: hydrate, drive, then strip, or carry the kinds over.
  - `renderPatch(files)` receives the driven files and reads the kinds (same block renderers).
- `src/application/primitives/internal/diff-driver.ts`: split `drivePatchFiles` so a caller can hold one reader for many calls
  (`diffDriverReader(ctx)` returning `{ drive(files) }`); both callers then use it.
- `src/application/commands/internal/rebase-replay.ts`: `walkRebaseRange` (:41) builds one reader and passes it to `patchIdsOf` (:97) and
  `isUpstream` (:55). Both the flat walk and rebase-merges-todo.ts go through it.
- `test/unit/application/primitives/patch-id.test.ts`, `test/integration/rebase-patch-id-interop.test.ts`.
- Test callers of `computePatchId(ctx, id)` with two arguments keep working: the parameter is optional, defaulting to a fresh reader.

Design rows owned here: "Patch ids" rows 1 and 2, each plain, `--rebase-merges` and interactive (todo backup).

### TDD steps
1. RED unit: a file with a NUL and the attribute `diff`, the same edit on two bases, gives equal ids. Fails: object ids differ. GREEN.
2. RED unit: `-diff` on a text file, the same edit on two bases, gives different ids; the same above the threshold. Fails: equal. GREEN.
   RED: a path holding a space, matched by an attribute pattern on its real name. Fails if the lookup uses the stripped path.
3. RED interop row 1 (before GREEN 1): git drops the commit, tsgit conflicts. Three forms.
4. RED interop row 2 (before GREEN 2): git replays it and finds it empty; the todo backup lists it. Fails in the interactive form, whose
   backup shows the difference; the two other forms end the same and are GUARDs.
5. GUARD: the whole of both suites.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/patch-id.test.ts test/unit/application/primitives/internal/diff-driver.test.ts test/unit/application/commands/internal/rebase-replay.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-id-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/patch-id.ts src/application/primitives/internal/diff-driver.ts src/application/commands/internal/rebase-replay.ts test/unit/application/primitives/patch-id.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): judge a change binary by its attributes when it computes a patch id`

## Part 15 — The span of group 1, and headings by a list of patterns (design parts 12 and 13, domain)

### Context
Both halves sit in one part because an export with no consumer in src fails `knip`: the chain is regex → hunk-heading → serializer.

- `src/domain/regex/extended-regex.ts`: beside `compileExtendedRegex` (:284) add
  `compileSpanFinder(pattern): ((subject: string) => MatchSpan | undefined) | undefined`, `MatchSpan { start; end }` local to this file
  (src/domain/grep/matcher.ts has a public type of that name: do not touch or reuse it).
  - `parse(pattern, engine, referenced)` (:310): `referenced` is a bit mask of the groups to record; pass group 1 (`1 << 1`) plus the
    back-referenced ones the first parse found. Slots `2n` and `2n + 1` of `Path.memory` hold group n; `UNSET` when it took no part.
  - Order: `undefined` for a pattern the parser refuses; the linear automaton answers "no match" first; then the backtracker (`backtracker`
    :1210, `backtrack` :1226, `attempt` :1252) from the leftmost matching start. A match does not end the run: record it if longer, `backUp`, go on until no way back is left.
    Result: group 1's span when recorded by the longest match, else the whole match.
  - The step budget (`MAX_BACKTRACK_STEPS`) stays. When it is spent: the longest match seen so far, or none. No throw.
  - One engine fix: an empty last copy of a repeated group keeps the group's earlier span (`progress` :1383 / `save`). Back-references in message search see it too.
  - Reference semantics: the GNU engine (git's compat/regex directory). macOS git links another engine, so GNU-only forms (`\w`, `\b`, `\s`, `\<`, an empty
    pattern) are unit rows only, never interop rows.
- `src/domain/diff/hunk-heading.ts`: `compileHeading(patterns: string)` returns
  `{ kind: 'compiled', headingOf(line) } | { kind: 'invalid', pattern, reason: 'syntax' | 'negated-last' }`. The value is split on newlines. Each line is a
  pattern, tried in order on the line without its `\n` or `\r\n`. The first match decides: `!` first means "no heading here", else group 1 or the
  whole match. `!` on the last pattern is `negated-last` with that pattern, the `!` included as git prints it
  (`Last expression must not be negated: !^int`: check the form). A pattern that does not compile is `syntax`; the first bad one in order wins.
  The heading then goes through the 80-byte cut, the trailing-space strip and the invalid-byte end of part 9. Subjects are decoded with `decodeEscapingInvalid`.
  `findFuncLine` takes the line rule as a parameter defaulting to `matchFuncRec`; `range-diff` passes none.
- `src/domain/diff/patch-serializer.ts`: `DrivenPatchFile` gains `heading?: HeadingRule`, `HeadingRule { patterns: string }`. A pattern is compiled when its text block
  renders, not before, once per distinct value in one render. An invalid rule gives no heading here; part 18 turns it into the refusal. Nothing in
  the application layer sets the field yet, so no command changes.
- `test/unit/domain/regex/extended-regex.test.ts`, `test/unit/domain/diff/hunk-heading.test.ts`, `test/unit/domain/diff/patch-serializer.test.ts`
- All internal.

### TDD steps
1. RED span: whole match without group; group 1 taking part; group 1 absent in the taken branch (`(a)|b`); leftmost start, longest end
   (`a|ab` on `xab`); no match; refused pattern. Fails: no function. GREEN.
2. RED: `(a|ab)(c|bcd)(d*)`-style rows, nested optional groups, `(a*)*` and `(a*)+` keeping the earlier span, back-reference with group 1.
   Fails for the empty last copy: the span is empty. GREEN: the engine fix. GUARD: GNU escapes.
3. RED budget: `^(a|aa)+$` over a long subject that fails at the end returns within the budget (asserted by its answer, not by time).
4. RED `compileHeading`: two patterns in order, a `!` that hides a line, group 1 absent, CRLF, `negated-last`, `syntax`, a `!` pattern whose
   body is invalid. Fails: no function. GREEN.
5. RED serializer: a file with `heading` prints the matching line; without it the default rule. Fails: ignored. GREEN.
6. GUARD: message search suites (src/application/commands/internal/commit-message-search.ts and its interop) stay green.

### Gate
```bash
npx vitest run --project unit test/unit/domain/regex test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/hunk-heading.properties.test.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/range-diff test/unit/application/commands/rev-parse-search.test.ts \
  && npx vitest run --project integration test/integration/range-diff-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/rev-parse-grammar-interop.test.ts test/integration/rev-parse-revision-list-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/domain/regex/extended-regex.ts src/domain/diff/hunk-heading.ts src/domain/diff/patch-serializer.ts test/unit/domain/regex/extended-regex.test.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/patch-serializer.test.ts \
  && npm run check:spelling
```

### Commit
`refactor(regex): find the span of a group, and pick a hunk heading by a list of patterns`

## Part 16 — Basic regular expressions for funcname, and the properties of both halves (design part 13)

### Context
- `src/domain/diff/hunk-heading.ts`: `HeadingRule` becomes `{ patterns, dialect: 'basic' | 'extended' }`; `compileHeading` takes the rule. File-local
  `basicToExtended(pattern)`, exported only if the property test needs it (it is used in the file, so `knip` accepts it):
  - `\(` `\)` `\{` `\}` `\|` `\+` `\?` become the bare operators; the bare characters become escaped literals;
  - `*` first, or after `\(`, `\|` or an anchor, is literal; `^` elsewhere than at a start and `$` elsewhere than at an end are literal
    (a start is also after `\(` and `\|`, an end also before `\)` and `\|`);
  - a bracket expression is copied as is, `]` first and `[:class:]` included; back-references stay; a trailing lone `\` stays, and is refused later.
- `test/unit/domain/diff/hunk-heading.test.ts`, `test/unit/domain/diff/hunk-heading.properties.test.ts`
- `test/unit/domain/regex/extended-regex.properties.test.ts`: the span properties, kept out of part 15 for its size.
- `test/unit/domain/diff/patch-serializer.test.ts`: the `heading` rows gain `dialect: 'extended'`.
- `patch-serializer.ts` hands the rule over unchanged: no edit expected.
- All internal.

### TDD steps
1. RED unit, table basic → extended through `compileHeading`: each operator swap, `a*`, `*a`, `\(*a\)`, `a^b`, `a$b`, `^*a`, `[(]`, `[]a]`, `\{2\}`. Fails: no dialect,
   `(` groups. GREEN.
2. GUARD property: a pattern of letters, digits and spaces is unchanged by `basicToExtended`.
3. GUARD properties on the span finder: a span is inside the subject with `start <= end`; one exists exactly when `compileExtendedRegex(pattern)` matches. Use the
   generators of the existing properties file; stay within its `numRuns`.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/hunk-heading.properties.test.ts test/unit/domain/regex test/unit/domain/diff/patch-serializer.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/domain/diff/hunk-heading.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/domain/diff/hunk-heading.properties.test.ts test/unit/domain/regex/extended-regex.properties.test.ts test/unit/domain/diff/patch-serializer.test.ts \
  && npm run check:spelling
```

### Commit
`refactor(diff): read a heading pattern in the basic dialect too`

## Part 17 — Patch file: headings by diff.<driver>.xfuncname and funcname (design part 13)

### Context
- `src/application/primitives/config-read.ts`: `DiffDriverEntry` (:2018) and `ParsedConfig.diff` (:175) gain `heading?: { patterns: string; dialect: 'basic' | 'extended' }`
  and `algorithm?: DiffAlgorithm`. `applyDiffDriverEntry` (:2040): `funcname` sets basic, `xfuncname` extended; the later in the file wins, also across
  two sections of one name. `algorithm` uses `diffAlgorithmValue`; an unknown value leaves the field as it was, no refusal. Valueless is refused by the gate
  already. Decision: additive optional fields of an exported type, visible in reports/api.json (session regenerates).
  `algorithm` is parsed here and used by part 26.
- `test/unit/application/primitives/config-read-diff.test.ts`
- `src/application/primitives/internal/diff-driver.ts`: `DiffDriver` gains `heading`. Which pattern applies (pinned): the old side's driver, else the new side's.
  A driver with no pattern of its own, a bare `diff`, `diff=default`, an unknown name and no attribute all fall to the `default` driver:
  `[diff "default"] xfuncname` serves them. Only then the default rule of part 10. The design omits this `default` step; git's output has it.
- `test/unit/application/primitives/internal/diff-driver.test.ts`
- New `test/integration/rebase-patch-headings-interop.test.ts`, on the builder of rebase-patch-fixtures.ts, with its own `@proves` header.
- rebase.ts needs no edit: the field travels in `DrivenPatchFile`.

Design rows owned here: "configured" rows of the headings file, except override of a built-in (part 20), invalid and negated last (part 19).

### TDD steps
1. RED unit config: `xfuncname`, `funcname`, the last of two, across sections, `algorithm` known and unknown. Fails: fields absent. GREEN.
2. RED unit diff-driver: the fallback table above. Fails: no `heading`. GREEN.
3. RED interop (before GREEN 2), each with portable patterns only: `xfuncname` with a group; group 1 absent; two lines (`\n` in the value) with `!` first; `funcname`
   with `\(…\)`; `funcname` after `xfuncname` and the reverse; the 80-byte cut; the old and new side with different drivers (`.gitattributes` cannot
   differ per side of one path, so use a type change or a symlink side); `[diff "default"]` for no attribute, unknown, bare, and a known driver without
   pattern. Fails: the default rule's heading, or none.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/internal/diff-driver.test.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/diff-config-lazy-read-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/application/primitives/internal/diff-driver.ts test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/internal/diff-driver.test.ts test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): take the headings of the patch file from the configured diff driver`

## Part 18 — The error code, and a render that stops where git stops (design part 13)

### Context
- Public decision: the CODE `INVALID_HUNK_HEADING_PATTERN { pattern: string; reason: 'syntax' | 'negated-last' }` is public, as a member of `DiffError`. Its factory
  `invalidHunkHeadingPattern(pattern, reason)` is internal: not added to src/domain/diff/index.ts:20. Surface gates paid here:
  - `src/domain/diff/error.ts`: union member and factory;
  - `src/domain/error.ts`: message switch near :360. Text built on git's: `invalid regexp to look for hunk header: <pattern>` and
    `last expression must not be negated: <pattern>`, in the file's `CODE: text` form;
  - `test/unit/domain/exhaustiveness.ts` :50;
  - `test/unit/domain/error.test.ts` near :595: message and data of both reasons, built with the factory;
  - docs/use/errors.md row: part 19. reports/api.json: session, at the end.
- `src/domain/diff/patch-serializer.ts`: `RenderedPatch` gains `refusal?: TsgitError`. Pinned: when a text block's rule is invalid the text holds every earlier block, and
  nothing of a failing modify without mode change; for a failing add, delete or mode change it also holds that block's header lines, up to `index`.
  Rendering ends there. Binary blocks, empty sides, equal ids and unused drivers never compile the pattern. For a type change the delete block may fail first: its
  header lines, then the end. An add or delete block compiles too, although it prints no heading.
  `renderPatch` and `renderPatchWithBound` never carry a rule, so they never refuse: assert no behaviour change.
- `test/unit/domain/diff/patch-serializer.test.ts`
- rebase.ts reads `.text` only until part 19: for one commit an invalid pattern gives a cut patch and no error. Part 19 lands next.

### TDD steps
1. RED unit error: data and message of both reasons. Fails: no factory. GREEN (types force the switch and exhaustiveness.ts).
2. RED unit render, table: failing modify after a good block; failing add; delete; mode + content; type change; binary block with an invalid rule
   (no refusal); a mode-only change (no refusal); `negated-last`. Fails: the text goes on and `refusal` is absent. GREEN.

### Gate
```bash
npx vitest run --project unit test/unit/domain/error.test.ts test/unit/domain/diff test/unit/domain/range-diff test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/domain/diff/error.ts src/domain/error.ts src/domain/diff/patch-serializer.ts test/unit/domain/exhaustiveness.ts test/unit/domain/error.test.ts test/unit/domain/diff/patch-serializer.test.ts \
  && npm run check:spelling
```

### Commit
`feat(diff): name an invalid hunk heading pattern with its own error code`

## Part 19 — An invalid heading pattern refuses at the stop, after the state is written (design part 13)

### Context
- Pinned (git exits 128, `fatal: Invalid regexp to look for hunk header: (`): the index keeps its stages, `AUTO_MERGE`, `MERGE_MSG` and `REBASE_HEAD` are written, and
  the rebase-merge directory holds author-script, done, drop_redundant_commits, end, git-rebase-todo, git-rebase-todo.backup, head-name, interactive, message, msgnum,
  no-reschedule-failed-exec, onto, orig-head, patch, stopped-sha. `patch` is the cut text of part 18.

| Stop | Left out |
|---|---|
| conflict, plain or interactive | nothing |
| `edit`, squash, fixup | `amend` |
| `edit` of a fast-forwarded commit | `amend` and `message` |

- `src/application/commands/rebase.ts`: `renderCommitPatch` returns `RenderedPatch`; `persistStop` (:632) and `persistInteractiveStop` (:2172) write the state without what the table leaves
  out, then throw `refusal`. What follows a persist and must also hold or not in git's state is part of the comparison: `writeSquashMsg` after `persistMeldStop`,
  `writeCherryPickHead` in `concludeEmptyStop` and `stopOnPickRefusal`. Compare the whole `.git` state, not only the patch.
- `src/application/commands/internal/rebase-state.ts`: `RebaseStop.message` (:80-115) is written always; make it optional for the last row. `amend` is optional already.
- `test/unit/application/commands/rebase.test.ts`, `test/integration/rebase-patch-headings-interop.test.ts`
- `docs/use/errors.md` near :153: the row of the new code.
- `rebase --continue` works after it: the pattern is compiled again only by a later stop of that driver.
- Breaking: a rebase that returned a conflict now throws on a bad pattern.

Design rows owned here: the refusal-state table; headings file "invalid", "negated last"; "binary blocks and unused drivers never compile it".

### TDD steps
1. RED unit: a plain conflict with `xfuncname = (` throws code, pattern `(`, reason `syntax`, and `rebase-merge/patch` exists. Fails: a conflict is returned. GREEN.
2. RED unit: `edit` leaves no `amend`; `edit` of a fast-forwarded commit no `message` either. Fails: files present. GREEN.
3. RED interop (before the GREENs), one row per line of the table, each comparing state files, index and refs: conflict plain and interactive with an earlier
   block in the patch; the failing block an add, a delete, a mode change (skip win32); `edit`; squash; fixup; `edit` fast-forwarded; `!` last.
4. GUARD interop: a `-diff` file and a driver no changed file uses, both with an invalid pattern: a normal stop.
5. GUARD interop: resolve and `--continue` after the refusal; both finish with the same HEAD.

### Gate
```bash
npx vitest run --project unit test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/pull.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-interop.test.ts \
  && npm run check:types && npm run check:doc-coverage \
  && ./node_modules/.bin/biome check src/application/commands/rebase.ts src/application/commands/internal/rebase-state.ts test/unit/application/commands/rebase.test.ts test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase)!: refuse an invalid hunk heading pattern at the stop, as git does`

## Part 20 — Built-in headings: bash, bibtex, css, dts, elixir, html, ini, markdown, python, ruby (design part 14, first of three)

### Context
- Licence rule first (Common ground). Write each pattern from its row of the design's table "The 28 built-in drivers" and check it with a probe that runs git on generated
  lines. Do not look for the original patterns anywhere.
- New `src/domain/diff/builtin-headings.ts`: `BUILTIN_HEADINGS: Readonly<Record<string, HeadingRule>>`, each value in the notation of `xfuncname` (one pattern a line, `!` to skip), `dialect:
  'extended'`. One code path with part 15. "Any case" is spelt `[Pp]` by a file-local helper `anyCase(word)`; the engine gets no flag. Named parts for ws and word.
  Own-property lookup: `diff=constructor` must not find `Object.prototype` (use a `Map`, or `Object.hasOwn`).
- `src/application/primitives/internal/diff-driver.ts`: a named driver's heading is the configured one, else the built-in one, else `default`'s, else the default rule. A
  configured section that sets only `binary` keeps the built-in heading.
- New `test/unit/domain/diff/builtin-headings.test.ts`: per driver one line per alternative and one per skip word, plus a near miss; run through `compileHeading`.
- `test/unit/application/primitives/internal/diff-driver.test.ts`, `test/integration/rebase-patch-headings-interop.test.ts`
- Drivers of parts 21 and 22 keep the default rule until then. The list of known names stays `BUILTIN_DRIVERS` in src/domain/diff/userdiff-binary.ts until part 22.
- All internal.

Design rows owned here: the ten drivers of the title; "override of a built-in".

### TDD steps
1. RED unit bash, then one driver at a time: its sample, each alternative, each skip. Fails: no entry. GREEN per driver, one RED per driver.
2. RED unit diff-driver: precedence table, `diff=constructor`. Fails: the default rule applies. GREEN.
3. RED interop (written with each driver, before its pattern): one row per driver, the old file holding the sample, then a line the driver skips or ignores that the default rule
   would take, then the edited line at least 4 lines below. Fails: tsgit names the default rule's line.
4. RED interop: `[diff "python"] xfuncname` replaces the built-in rule (GUARD if step 2 is done first: write it before).
5. Check, not committed: for each driver compare git and tsgit on a few thousand generated lines, in one probe script; report the count and the differences (expected 0).

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/builtin-headings.test.ts test/unit/domain/diff/hunk-heading.test.ts test/unit/application/primitives/internal/diff-driver.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/builtin-headings.ts src/application/primitives/internal/diff-driver.ts test/unit/domain/diff/builtin-headings.test.ts test/unit/application/primitives/internal/diff-driver.test.ts test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): take patch file headings from ten built-in diff drivers`

## Part 21 — Built-in headings: ada, fortran, fountain, golang, kotlin, matlab, pascal, scheme, tex (design part 14, second of three)

### Context
- Licence rule and method as in part 20: patterns from the design's rule table only, checked against git's output.
- `src/domain/diff/builtin-headings.ts`: nine entries more. `ada`, `fortran` and `fountain` are any case (`anyCase`); `golang`'s `type` alternative ends at the last `struct` or
  `interface` with its brace, the rest dropped, so its group 1 is shorter than the line; `scheme`'s last alternative takes `(def` in any case after one or two spaces.
- `test/unit/domain/diff/builtin-headings.test.ts`, `test/integration/rebase-patch-headings-interop.test.ts`
- All internal.

Design rows owned here: the nine drivers of the title; `golang` `type`.

### TDD steps
1. RED unit, one driver at a time: sample, each alternative, each skip. Fails: no entry. GREEN per driver.
2. RED interop, one row per driver as in part 20, plus `golang` `type`; written before the driver's pattern. Fails: the default rule's line.
3. Check, not committed: the generated-line comparison of part 20 on these nine; report it.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/builtin-headings.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/builtin-headings.ts test/unit/domain/diff/builtin-headings.test.ts test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): take patch file headings from nine more built-in diff drivers`

## Part 22 — Built-in headings: cpp, csharp, java, objc, perl, php, r, rust, swift; one list of names (design part 14, last of three)

### Context
- Licence rule and method as in part 20.
- `src/domain/diff/builtin-headings.ts`: the last nine, 28 in all. `perl` has the only group shorter than its match: `sub max($$) {` gives `($$)`, `BEGIN {` gives `BEGIN`, `sub foo {`
  the whole line. `csharp` and `java` are the longest rules: keep them as named pieces joined by a helper.
- `src/domain/diff/userdiff-binary.ts`: `BUILTIN_DRIVERS` goes; `isDriver` asks builtin-headings.ts (export a predicate `isBuiltinDriver(name)`). The set gains `ini`, which it lacked: `diff=ini` with
  `diff.default.binary=true` is text in git. This reaches numstat, rename scoring, grep and the patch file.
- `test/unit/domain/diff/userdiff-binary.test.ts` (`BUILTIN_NAMES`) and `test/unit/domain/diff/userdiff-binary.properties.test.ts` (own list): both gain `ini`.
- `test/unit/domain/diff/builtin-headings.test.ts`, `test/integration/rebase-patch-headings-interop.test.ts`
- Bundle: grep now pulls the heading table in. Report `npm run check:size` numbers to the session; do not raise the cap.
- All internal.

Design rows owned here: the nine drivers of the title; `perl` × 3.

### TDD steps
1. RED unit, one driver at a time: sample, each alternative, each skip word of `csharp`, `java`, `objc`, `cpp`. Fails: no entry. GREEN per driver.
2. RED interop, one row per driver, `perl` × 3; before each pattern. Fails: the default rule's line.
3. RED unit userdiff-binary: `diff=ini` with `default.binary = true` is left to the sniff. Fails: `ini` is unknown, so binary. GREEN: one list.
   GUARD: the 27 other names.
4. Check, not committed: the generated-line comparison over all 28; and the 300 kB worst line of the design under 100 ms.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/builtin-headings.test.ts test/unit/domain/diff/userdiff-binary.test.ts test/unit/domain/diff/userdiff-binary.properties.test.ts test/unit/application/primitives/internal/diff-driver.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-headings-interop.test.ts test/integration/grep-interop.test.ts test/integration/diff-attr-binary-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/domain/diff/builtin-headings.ts src/domain/diff/userdiff-binary.ts test/unit/domain/diff/builtin-headings.test.ts test/unit/domain/diff/userdiff-binary.test.ts test/unit/domain/diff/userdiff-binary.properties.test.ts test/integration/rebase-patch-headings-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): take patch file headings from the last built-in diff drivers`

## Part 23 — Malformed diff.suppressBlankEmpty and diff.indentHeuristic are refused (design part 15, gates)

### Context
- Pinned with the value `maybe`: `diff.suppressBlankEmpty`, its alias `diff.suppress-blank-empty` and `diff.indentHeuristic` exit 128 in status, log, diff, show, commit, stash list, stash
  push, merge, cherry-pick; `diff.indentHeuristic` also in blame. All three run in grep, cat-file, describe, rev-parse, branch, tag, ls-files, and in a rebase with nothing to do.
  Valueless is true. Every entry is parsed, so the first bad one in the file dies.
- `src/application/primitives/config-read.ts`: `findFirstInvalidSuppressBlankEmpty` and `findFirstInvalidIndentHeuristic`, modelled on `findFirstInvalidRenames` (:3061) with
  `findFirstRejectedBoolean({ section: 'diff', keys: [...], accepts: parseGitBoolean(value).ok })` and no `fixedKey` for the alias pair, so the refusal names the spelling used, lower-cased. Check the
  names against git's stderr.
- `src/application/primitives/internal/diff-config-gate.ts`: `CLASS_FINDERS`: both finders in `basic`, `ui`, `status` (extend `BASIC`; `status` lists its own), the heuristic also in `blame`. Not in
  `none` nor `userdiff`. The race by line and the order "`core.*` first, then diff keys" exist.
- `test/unit/application/primitives/config-read-diff.test.ts`, `test/unit/application/primitives/internal/diff-config-gate.test.ts`
- `test/integration/core-abbrev-config-interop.test.ts`: `copyWith` appends under `[core]`; let it take a section. One command per class: `status` (status), `merge` (ui), `rebase` and `cherry-pick` (basic), `blame`
  (blame: refuses the heuristic, runs with the two others). Update the header comment.
- `docs/known-divergences.md` :482, the "(diff config)" row: take both keys out of its list.
- test/unit/application/commands/diff-config-classes.test.ts and test/integration/diff-config-lazy-read-interop.test.ts may pin one of these keys as accepted: run them; a flip there is expected and belongs here.
- Breaking. Internal finders, existing code `CONFIG_BAD_BOOLEAN_VALUE`.

Design rows owned here: refusal rows 2 and 3 (row 3 is a GUARD).

### TDD steps
1. RED unit, finder tables: `maybe`, valueless, alias, last good after a bad one, a subsection entry (ignored). Fails: no finder. GREEN.
2. RED unit gate: class × key matrix. Fails: `basic` accepts. GREEN.
3. RED interop (before GREEN 2): the class rows above, nothing written. Fails: tsgit runs. GUARD: `blame` with a bad `suppressBlankEmpty`; a valueless `diff.x.xfuncname`, `funcname` and
   `algorithm` refuse in both.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/internal/diff-config-gate.test.ts test/unit/application/commands/diff-config-classes.test.ts \
  && npx vitest run --project integration test/integration/core-abbrev-config-interop.test.ts test/integration/diff-config-lazy-read-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/application/primitives/config-read.ts src/application/primitives/internal/diff-config-gate.ts test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/internal/diff-config-gate.test.ts test/integration/core-abbrev-config-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(config)!: refuse a malformed diff.suppressBlankEmpty or diff.indentHeuristic, as git does`

## Part 24 — Patch file: diff.suppressBlankEmpty (design part 15, shape 9)

### Context
- Pinned: with the key true a blank context line is an empty line, not one space. A line holding only a CR is not blank. The two spellings are one variable: the later in the file wins
  (`suppressBlankEmpty = true` then `suppress-blank-empty = false` is off). Valueless is true.
- New `src/application/primitives/internal/diff-flags.ts`: `readDiffFlag(ctx, spellings: ReadonlyArray<string>, fallback: boolean): Promise<boolean>`. Built on `findLastEntries(ctx, keys)` (config-read.ts:934): both come
  from one token list, so the higher `line` is the later. `null` is true; a value the grammar refuses cannot reach here past the gate, so fall back.
  Parts 25 and 26 call it with `['indentHeuristic']` and `true`.
- New `test/unit/application/primitives/internal/diff-flags.test.ts`
- `src/domain/diff/patch-serializer.ts`: `suppressBlankEmpty` in `RenderStyle` and `PatchStyle`, read in `renderHunkBody` (:405): a context line whose text is empty prints as `''`. `renderPatch`: always off.
- `test/unit/domain/diff/patch-serializer.test.ts`, `src/application/commands/rebase.ts`, `test/integration/rebase-patch-file-interop.test.ts`

Design rows owned here: shape 9.

### TDD steps
1. RED unit reader: unset, true, false, valueless, both spellings in both orders. Fails: no module. GREEN.
2. RED unit serializer: a blank context line is empty; `\r` keeps its space; blank added and deleted lines keep their sign. Fails: a space. GREEN.
3. RED interop: `diff.suppressBlankEmpty=true`, the alias, both in one file, a `\r` line. Fails: one space. GREEN in rebase.ts. GUARD: `false`.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/internal/diff-flags.test.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/application/primitives/internal/diff-flags.ts src/domain/diff/patch-serializer.ts src/application/commands/rebase.ts test/unit/application/primitives/internal/diff-flags.test.ts test/unit/domain/diff/patch-serializer.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): honour diff.suppressBlankEmpty in the patch file`

## Part 25 — blame honours diff.indentHeuristic (design part 15, R-1496)

### Context
R-1494 and R-1496 supersede R-910 ("compaction always applies the indent heuristic") for this key. Everything else keeps the heuristic on.

- `src/domain/diff/xdiff/xdl-compact.ts`: `placeGroup` (:335) ends with `slideToIndentHeuristic`; when the heuristic is off the group stays where `slideGroupToExtremes` left it (fully down). Thread the switch
  from `compactChanges` (:387) through `compactGroup`; prefer an options object over a sixth positional boolean, default on. The header comment says there is
  no flag: correct it.
- `src/domain/diff/line-diff.ts`: `LineDiffOptions` (:25) is a PUBLIC type (barrel, and the parameter of public `diffLines`). Do not widen it. Add an internal
  `interface PresplitDiffOptions extends LineDiffOptions { readonly indentHeuristic?: boolean }`, taken by `diffPresplitLines` (:289) and `diffPresplitLinesForMode` (:305), and pass it at both `compactChanges` calls.
  The two functions are not in the barrel.
- `src/application/commands/blame.ts`: `Scoreboard` (:168) gains the flag, read once in `blame` after the gate (:183) with `readDiffFlag(ctx, ['indentHeuristic'], true)`; both `diffPresplitLines` calls pass it (:278 work
  tree, :468 parent, keeping its hash argument).
- `test/unit/domain/diff/xdiff/xdl-compact.test.ts`, `test/unit/application/commands/blame.test.ts`, `test/integration/blame-interop.test.ts` (porcelain comparison exists there).
- Other readers of the line diff (merge, numstat, range-diff, stash) do not read the key: out of scope by R-1496.

Pinned example, `diff.indentHeuristic = false`: base lines `x`, blank, `f {`, `a`, `}`; the second commit adds `f {`, `b`, `}`, blank above the existing `f {`
(the commas of the design's one-line form separate lines).
git blames lines 1 to 9 as `1 1 1 2 2 2 2 1 1`; with the heuristic `1 1 2 2 2 2 1 1 1`.

### TDD steps
1. RED unit compaction: the example's added group (new lines 4 to 7) stays fully down with the switch off. Fails: it slides up by one, to 3 to 6. GREEN. GUARD: every existing test (default on).
2. RED unit blame: the example gives the first list. Fails: the second. GREEN. Also in `worktree` mode, last entry wins, valueless is on.
3. RED interop (before GREEN 2): the example, committed and with an uncommitted work tree. GUARD: the key unset and `true`.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/xdiff test/unit/domain/diff/line-diff.test.ts test/unit/application/commands/blame.test.ts \
  && npx vitest run --project integration test/integration/blame-interop.test.ts test/integration/line-diff-xdiff-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/xdiff/xdl-compact.ts src/domain/diff/line-diff.ts src/application/commands/blame.ts test/unit/domain/diff/xdiff/xdl-compact.test.ts test/unit/application/commands/blame.test.ts test/integration/blame-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(blame): honour diff.indentHeuristic`

## Part 26 — Patch file: diff.indentHeuristic and a driver's algorithm (design part 15)

### Context
- `src/domain/diff/patch-serializer.ts`: `buildEdits` (:235) calls `diffLines`. For the internal entry it must call `diffPresplitLinesForMode(ours, theirs, algorithm, { lineKey, indentHeuristic })` (line-diff.ts:305) on
  `splitLines` of both sides. `diffLines` also guards size and line length: read it first and keep its guards for both routes. `EmitOptions` (:53, internal) carries `algorithm` and `indentHeuristic`; `computeHunks` is a
  public value taking `EmitOptions`, whose public shape must not grow: keep its signature and add an internal sibling it delegates to.
  `DrivenPatchFile` gains `algorithm?: DiffAlgorithm`; `PatchStyle` gains `indentHeuristic: boolean`. `renderPatch`: `myers`, heuristic on.
- `src/application/primitives/internal/diff-driver.ts`: pinned: only a NAMED, known driver's `algorithm` applies, the old side's else the new side's; `diff.default.algorithm` has no effect on a path without
  the attribute nor on a bare `diff`. The config field exists since part 17.
- `src/application/commands/rebase.ts`: reads the flag with `readDiffFlag(ctx, ['indentHeuristic'], true)`.
- `test/unit/domain/diff/patch-serializer.test.ts`, `test/unit/application/primitives/internal/diff-driver.test.ts`, `test/integration/rebase-patch-file-interop.test.ts`
- `diff.algorithm` itself has no effect here (GUARD of part 1).
- Content where `myers`, `patience` and `histogram` all differ, one character a line: old `b{{bc{d}{a`, new `{adc{bb}d{`.

Design rows owned here: the two bold rows of the config table.

### TDD steps
1. RED unit serializer: that pair under each algorithm gives three different texts, the ones git prints (take them from git). Fails: `myers` for all. GREEN.
2. RED unit serializer: heuristic off moves the group of part 25's example. Fails: slid. GREEN.
3. RED unit diff-driver: the `algorithm` table (named, `default`, bare, old against new side). Fails: absent. GREEN.
4. RED interop (before the GREENs): `diff.<d>.algorithm` = patience, histogram; `diff.indentHeuristic=false`. GUARD: an unknown algorithm value, `diff.default.algorithm`, `indentHeuristic` valueless, `false` then `true`.

### Gate
```bash
npx vitest run --project unit test/unit/domain/diff/patch-serializer.test.ts test/unit/domain/diff/patch-serializer.properties.test.ts test/unit/domain/diff/line-diff.test.ts test/unit/domain/range-diff test/unit/application/primitives/internal/diff-driver.test.ts test/unit/application/commands/rebase.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/line-diff-xdiff-interop.test.ts test/integration/diff-patch-git-parity.test.ts test/integration/range-diff-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/domain/diff/patch-serializer.ts src/application/primitives/internal/diff-driver.ts src/application/commands/rebase.ts test/unit/domain/diff/patch-serializer.test.ts test/unit/application/primitives/internal/diff-driver.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): honour diff.indentHeuristic and a driver's algorithm in the patch file`

## Part 27 — Patch file: submodule.<name>.ignore = all hides a gitlink (design part 16)

### Context
- git reads `.gitmodules` once per process, at its first need, and keeps it; the repository config file wins over it. At each stop it also asks whether the index holds `.gitmodules` unmerged.
- `src/application/commands/internal/clean-work-tree.ts`: `configuredIgnores` (:98) keeps the MODES of the gitlinks it saw, so a gitlink first met at a stop is unknown. Keep the `.gitmodules` ROWS instead, behind one memoised read per
  run: `SubmoduleIgnoreModes` (:122) becomes a small object with `ignoreOf(path)` (async, `configuredSubmoduleIgnore(ctx, path, rows)`, itself reading the repository config) and `hidesGitlink(path)`: the row exists, and its mode is `all`, or it
  has no mode and the index holds `.gitmodules` unmerged NOW. First need: the pre-flight when it meets a gitlink, else the first patch id or stop that does (D-12: read at git's point). `policiesFor` (:124),
  `WorkTreePreflight.modes` (:202), `stagedChangePaths(…, modes?)` (:292) and the other `modes?` parameter (:344) follow.
  With `.gitmodules` unmerged at the FIRST read there are no rows (`readGitmodulesRows`), so nothing is hidden; the pinned row is unmerged by the stopped pick itself, after the read.
- `src/application/commands/internal/submodule-state.ts`: `isGitmodulesUnmerged` (:162) is exported for it.
- `src/application/commands/rebase.ts`: `renderCommitPatch` drops a change whose sides are both gitlink or absent when `hidesGitlink(path)`; gitlink ↔ file stays. `ReplayContext.submoduleIgnores` (:616) exists for plain runs. Interactive runs
  drop the pre-flight result (`rebaseRun` :1145-1152 passes only `interactiveSides`): add it to `InteractivePlan` and `InteractiveContext`. A resumed run (`--continue`, `--skip`) builds a fresh one, as git's new process does.
- `test/unit/application/commands/internal/clean-work-tree.test.ts` (known flake, not yours: the stat-refresh rows near :198-220), `test/unit/application/commands/internal/submodule-state.test.ts`, `test/integration/rebase-patch-file-interop.test.ts`
- All internal.

Design rows owned here: shape 11 and the whole table "Shape 11, which value applies".

### TDD steps
1. RED unit clean-work-tree: `ignoreOf` answers for a path the pre-flight never met, from the rows read then, after `.gitmodules` changed on disk. Fails: modes hold only the seen paths. GREEN. GUARD: every pre-flight test.
2. RED unit `hidesGitlink`: `all`; `none`, `dirty`, `untracked`, `All`, unknown; no row; `.git/config` over the row both ways; no value with `.gitmodules` unmerged. Fails: no method. GREEN.
3. RED interop, gitlinks by `update-index` (no real submodule): `all` in `.gitmodules`, in `.git/config`; bump, add, delete; `.git/config` against `.gitmodules`, both ways; the branch's `.gitmodules` against `onto`'s; `.gitmodules` in conflict with no value;
   plain and interactive. Fails: listed. GREEN in rebase.ts.
4. GUARD interop: `none`, `dirty`, `untracked`, `All`, unknown in `.gitmodules`; `diff.ignoreSubmodules` = `all`; `submodule.active`; gitlink ↔ file; a `.git/config` value unknown or valueless refuses before any write in both, and is unread
   when no row names it.

### Gate
```bash
npx vitest run --project unit test/unit/application/commands/internal/clean-work-tree.test.ts test/unit/application/commands/internal/submodule-state.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-interop.test.ts test/integration/gitlink-consumers-interop.test.ts \
  && npm run check:types && npm run check:dead-code \
  && ./node_modules/.bin/biome check src/application/commands/internal/clean-work-tree.ts src/application/commands/internal/submodule-state.ts src/application/commands/rebase.ts test/unit/application/commands/internal/clean-work-tree.test.ts test/unit/application/commands/internal/submodule-state.test.ts test/integration/rebase-patch-file-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): leave an ignored submodule out of the patch file, as git does`

## Part 28 — Patch ids: hidden gitlinks, and no indent heuristic (design parts 15 and 16, patch ids)

### Context
- `src/application/primitives/patch-id.ts`: the third parameter of part 14 also carries `hidesGitlink`; a hidden gitlink change is dropped before hydration, on the recorded path. The text is rendered with the heuristic OFF and `myers`: git's patch
  ids never use the heuristic, whatever `diff.indentHeuristic` says. The renderer's internal entry of part 26 has the switch; keep the 7-character default `abbreviate`, the default quoting and no `heading` (`index` and `@@ ` lines are dropped anyway).
  An invalid heading pattern must never refuse here: pass no `heading`.
- `src/application/commands/internal/rebase-replay.ts`: `walkRebaseRange`, `resolveRebaseReplay` and `RebaseReplayInput` hand the object of part 27 through.
- `src/application/commands/internal/rebase-merges-todo.ts`: same input.
- `src/application/commands/rebase.ts`: `planTodo` (:1119) and `defaultTodoOf` (:2777) pass the pre-flight's object, so one read of `.gitmodules` serves the run.
- `test/unit/application/primitives/patch-id.test.ts`, `test/integration/rebase-patch-id-interop.test.ts`

Design rows owned here: "Patch ids" row 3, plain, `--rebase-merges` and interactive.

### TDD steps
1. RED unit: two commits bumping one gitlink to different ids, hidden, give equal ids. Fails: different. GREEN. GUARD: not hidden, different.
2. RED unit: two commits whose text is equal without the heuristic and different with it give equal ids. Search for the pair: the same added block, at places where the indent of the surrounding lines moves the group differently on the two bases.
   Fails: different. GREEN. If a bounded search finds no such pair, keep the change, assert the option handed to the renderer through its text on one commit, and say so in the report.
3. RED interop: two bumps of a gitlink with `ignore = all`, on main and side: git drops the commit; tsgit throws `UNSUPPORTED_OPERATION`. Three forms, before GREEN 1.
4. GUARD: both suites whole.

### Gate
```bash
npx vitest run --project unit test/unit/application/primitives/patch-id.test.ts test/unit/application/commands/internal/rebase-replay.test.ts test/unit/application/commands/rebase.test.ts test/unit/application/commands/rebase-merges.test.ts \
  && npx vitest run --project integration test/integration/rebase-patch-id-interop.test.ts test/integration/rebase-patch-file-interop.test.ts test/integration/rebase-interop.test.ts \
  && npm run check:types \
  && ./node_modules/.bin/biome check src/application/primitives/patch-id.ts src/application/commands/internal/rebase-replay.ts src/application/commands/internal/rebase-merges-todo.ts src/application/commands/rebase.ts test/unit/application/primitives/patch-id.test.ts test/integration/rebase-patch-id-interop.test.ts \
  && npm run check:spelling
```

### Commit
`fix(rebase): leave ignored submodules and the indent heuristic out of patch ids`

## Part 29 — Documentation

### Context
Docs only, no source delta. Terse prose, git behaviour stated as pinned.

- `docs/use/commands/rebase.md`: what the rebase patch file holds (top-level files, id lengths, attributes, drivers, `core.quotePath`, `diff.suppressBlankEmpty`, `diff.indentHeuristic`, ignored submodules); the config refusal list (:377) gains
  `diff.suppressBlankEmpty`, `diff.indentHeuristic` and `core.quotePath`; Throws gains `INVALID_HUNK_HEADING_PATTERN`: thrown after the stop is written, `continue` works.
- `docs/use/commands/blame.md` :121: `diff.indentHeuristic` honoured, and refused when malformed.
- `docs/use/commands/diff.md`: the sentence "git's own default; there is no flag to turn it off" (:149) now holds for `diff` only; the parenthesis on `renderPatch` (:155) names the internal entry; `diff.default.binary` decides for a path with no known driver.
- `docs/use/commands/grep.md` :157: remove the bullet on an empty `[diff "<name>"]` section (fixed in part 11).
- `docs/known-divergences.md`: remove 32.59 (:263, fixed in part 12). Check 32.101 (:121): it already records that a plain rebase with a bad `diff.algorithm` leaves the first pick recorded in git and none in tsgit; add nothing if so. Check that
  32.56, the patch file entry and the two keys of the "(diff config)" row are gone. No new entry without the session's word.
- docs/use/errors.md was done in part 19. Other pages that list the `core.*` or `diff.*` keys refused by the gate: search docs/use for `trustctime` and `diff.renameLimit`, and report the pages that need a line rather than editing past six files.
- docs/BACKLOG.md and docs/RULINGS.md belong to the session.

### TDD steps
No test. For each sentence changed, name the interop row that proves it in the part report. `npm run check:doc-links` finds an anchor that points at a removed ledger entry.

### Gate
```bash
npm run check:spelling && npm run check:doc-links && npm run check:doc-coverage
```

### Commit
`docs: describe the rebase patch file and the diff keys it reads`
