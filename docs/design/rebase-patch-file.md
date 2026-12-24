# Design — the rebase patch file

> Brief: `rebase-merge/patch` differs from git's: its `index` lines are fixed at 7 characters, it lists changes inside directories, and eleven further shapes differ (backlog 32.114).
> Status: settled by R-1492 and R-1494–R-1497; no open candidate. Pinned by the conflict-label-abbreviation run, which ships first ([conflict-label-abbreviation](conflict-label-abbreviation.md)).

<!-- cspell:words uart defp defmacro defmodule defimpl defprotocol UNITCHECK -->

## Context

`shortOid` (`src/domain/diff/patch-serializer.ts:124`), reached through `renderPatch` from `renderCommitPatch`
(`src/application/commands/rebase.ts:539`), cuts the ids of the `index` lines to 7 characters.

Rulings that bind: R-1492 (the patch file matches git), R-1494 (all eleven shapes), R-1495 (origin of the
driver table), R-1496 (what is folded outside the patch file), R-1489 and R-1493 (shipped by the previous
change). R-169 and R-244 stay for display. R-249 forbids a public option. R-281: `range-diff` keeps the default
heading rule. R-1288: a config refusal covers the keys tsgit reads. Doctrine D-3, D-5, D-6, D-8, D-10, D-11,
D-12 apply.

Pins: git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, fixed dates. "Proto" is a
scratch copy of `src` with this design applied; it is not kept, and the implementer writes from this document.

## Requirements

1. `rebase-merge/patch` is byte-identical to git's at every stop that writes it, in every shape below.
2. A `core.quotePath`, `diff.suppressBlankEmpty` or `diff.indentHeuristic` value git refuses is refused before any
   write, in every command whose class git refuses it in.
3. An invalid `xfuncname` stops where git stops: after the conflict is on disk, with git's state files.
4. The domain stays pure and no public option is added.

## Design

### The patch file

Each row is a commit that also conflicts in the top-level file `c`; the file is compared byte for byte.

**Which changes git lists**

| Shape in the stopped commit | git | main | proto |
|---|---|---|---|
| top-level modify, add, delete, symlink change, file ↔ symlink, mode + content | one block (type change: delete + add) | same | same |
| gitlink: bump, add, delete, file ↔ gitlink | one block, `Subproject commit <40>` | same | same |
| rename, copy; also with `diff.renames` = `true`, `false`, `copies` | **no detection**: delete + add | same | same |
| binary modify, add, delete | short ids, `Binary files … differ` | same | same |
| no newline at the end, CRLF | same as `git diff` | same | same |
| root commit; merge commit under `rebase -r` | 0 bytes | same | same |
| `d/y` modified | nothing | lists `d/y` | same |
| file → directory | the delete only | delete, and add of `f/x` | same |
| directory → file | the add only | add, and delete of `f/x` | same |
| rename into a directory | the delete only | delete + add | same |

**Config keys and attributes.** git loads `git_diff_basic_config` here, not the `ui` keys.

| Key | git's file | main |
|---|---|---|
| `diff.context`, `interHunkContext`, `noprefix`, `mnemonicPrefix`, `srcPrefix`, `dstPrefix`, `algorithm`, `orderFile`, `external`, `renames`, `submodule`, `ignoreSubmodules`, `wsErrorHighlight`, `colorMoved`, `relative`, `wordRegex`, `dirstat`, `statGraphWidth`; `color.ui`, `color.diff`; `core.whitespace`; `log.*`, `format.pretty` | default | same |
| a driver's `textconv`, `cachetextconv`, `command`, `wordRegex` | default; a binary file with a `textconv` still says `Binary files` | same |
| `diff.indentHeuristic = false` (last entry wins, valueless is true) | **changes the hunks** | ignored |
| `diff.<driver>.algorithm`: `patience` and `histogram` pinned as different | **changes the hunks**, of the file and of every later file whose driver names none; an unknown value is ignored, with no refusal | ignored |
| `core.quotePath`, `diff.suppressBlankEmpty`, `core.bigFileThreshold`, `submodule.<n>.ignore`, `diff.<driver>.*` | shapes 5, 9, 10, 11, 7–8 | ignored |

The two bold rows are new, small, and folded under D-11: tsgit has the four algorithms
(`diffPresplitLinesForMode`), and the heuristic is one call in `placeGroup` (`xdiff/xdl-compact.ts`).

**`index` lengths**

| Setting | modify | add | delete | main | proto |
|---|---|---|---|---|---|
| unset, `auto`, 16383 packed | `d00491f..00750ed` | `0000000..8ba3a16` | `7898192..0000000` | same | same |
| 16384 packed; 12; `no`, 40 | 8; 12; 40 | the same, zeros included | the same | differs | same |
| 4 | `d004..0075` | `0000..8ba3` | `7898..0000` | differs | same |
| 4, a blob shares the new id, or the old one | `d004..00750`, `d0049..0075` | | | differs | same |
| 4, a blob `0000405…` exists | | `00000..8ba3` | `7898..00000` | differs | same |
| 4, the stopped merge itself wrote the rival blob | `d004..00750` | | | differs | same |

So each id has its own length, the zero id is abbreviated like any other, and the lookup happens at the
stop, after the merge wrote its blobs.

One edge stays apart. git keeps the listing of a loose fan-out directory for the whole process. When a todo
commit shares its first byte with a patch blob, and the stopped merge writes the rival, git says `0075` and
a lookup at the stop says `00750` (pinned). It needs both coincidences. R-1491 refused the listing cache
that would close it.

**Which stops write it**

| Stop | git | Render site today |
|---|---|---|
| conflict, plain rebase and `rebase -r` | patch | `persistStop`, `rebase.ts:654` |
| a merge in `rebase -r`; a root commit | 0 bytes | `persistStop` |
| interactive conflict, `edit`, empty pick, squash or fixup conflict, hook refusal | patch | `replayInstruction`, `rebase.ts:2446` |
| `break`, a failing `exec`, a line refused by an occupant | no file, and the previous one is gone | none (tsgit has no `break` or `exec`) |

`replayInstruction` renders before every line, clean ones included. 100 clean interactive picks of five
27 kB files: 977–1001 ms on main, 884–932 ms rendering at the stop only (3 runs each). All six callers of
`persistInteractiveStop` pass the stopped line's fields, so rendering moves there.

**Shapes 1–11** (R-1494) — `git diff` prints 1–6 the same way.

| # | Shape | git | main |
|---|---|---|---|
| 1 | a function line above the hunk | `@@ -7,6 +7,6 @@ int main(void)` | no heading |
| 2 | empty file added or deleted | stops after `index` | also `--- /dev/null`, `+++ b/n` |
| 3 | mode change only | no `index` line | `index 7898192..7898192` |
| 4 | empty file becomes binary | `Binary files a/f and b/f differ` | `Binary files /dev/null and b/f differ` |
| 5 | path with a space; with a tab, quote, newline or byte ≥ 0x80 | a tab after the `---` and `+++` names when the name, spelled with its prefix, holds a space; `"a/\303\251"`, `core.quotePath` honoured | bare; control characters quoted since #376, `renderPatch` alone still throws |
| 6 | Latin-1 content | the byte `e9` | same since #376 |
| 7 | `-diff`, `binary`, `diff` attributes, `diff.<d>.binary` | honoured, `info/attributes` too | ignored |
| 8 | driver headings | below | none |
| 9 | `diff.suppressBlankEmpty = true`, also spelt `diff.suppress-blank-empty` | a blank context line is empty; `\r` alone is not blank | one space |
| 10 | a side larger than `core.bigFileThreshold` | `Binary files …` | text |
| 11 | `submodule.<n>.ignore = all` | gitlink not listed | listed |

**Shape 1, details.** The heading is cut at 80 bytes, trailing space goes, and the header line then ends at
the first byte that is not valid UTF-8: `caf\xe9 foo()` gives `@@ … @@ caf`, and a character split by the
cut is dropped whole. `matchFuncRec` gives U+FFFD in both cases.

**Shape 7 and 10, whose verdict wins** (each pinned)

| Case | git |
|---|---|
| `-diff` on a symlink, or on the symlink side of a type change | text: attributes apply to regular files only |
| no `diff` attribute, an unknown driver, a symlink, a gitlink | the `default` driver: `diff.default.binary = true` makes them binary; a gitlink is never weighed against the threshold |
| `diff` or `diff=python`, with `diff.default.binary = true` | text when both sides are regular files: the driver is known |
| the same, added, deleted or turned into another kind | binary: git asks the `default` driver about the missing or non-regular side, and one binary side is enough |
| `diff=x` with an empty `[diff "x"]` section, same setting | binary: a section without a key names no driver |
| `-diff`, empty file added or deleted | stops after `index`, no `Binary files` line |
| size = threshold; size > threshold; threshold `0` | text; binary; binary |
| large file with `diff`, or `diff.<d>.binary = false` | text: the threshold decides only when the driver does not |
| large file, mode change only | the two mode lines |
| large symlink; large add, delete, type change | `Binary files` |
| `.gitattributes` changed or in conflict in the stopped commit | the work tree file, markers included |

`core.bigFileThreshold` = `abc`, `-1`, empty: both refuse (main too). The refusal comes before any write
when the pre-flight has a work tree file to hash; with every time matching the index, it comes at the first pick (ledger 32.101).

**Shape 11, which value applies**

| Case | git |
|---|---|
| `all` in `.gitmodules` or `.git/config`; add, delete and bump | not listed |
| `none`, `dirty`, `untracked`, `All` or unknown in `.gitmodules` | listed |
| `.git/config` against `.gitmodules` | `.git/config` wins, both ways |
| `diff.ignoreSubmodules`, any value; `submodule.active` | no effect |
| `.git/config` value unknown or valueless | refuses before any write (tsgit too); unread when no `.gitmodules` row names it |
| `.gitmodules` differs between the branch and `onto` | the branch's: git reads it once, at the start, and keeps it |
| `.gitmodules` in conflict at the stop, no `ignore` value anywhere | **not listed** (`is_gitmodules_unmerged`) |
| gitlink ↔ file | listed |

**Shape 8, driver headings.** The pattern is the old side's driver's, else the new side's. The `default` driver serves a path with no
attribute, an unknown name, an empty section, `diff=default`, a non-regular side and the missing side of an add or a delete. A bare
`diff`, and a known driver with no pattern, use the rule of shape 1, never `[diff "default"]`. `funcname` is a basic regex, `xfuncname` an extended one; the later of the two in the file
wins and replaces a built-in rule.

- The value is split on newlines, and each line is a pattern. They are tried in order on the line without its
  `\n` or `\r\n`. The first match decides: `!` means "no heading here", else the heading is group 1 when it
  took part, or the whole match.
- An invalid pattern, or `!` on the last one, is fatal **at the stop**, when a block of that driver is
  reached that git does not call binary: an empty file or a mode change alone included. Binary blocks and unused drivers never compile it.

| Stop, `xfuncname = (` | git's state (exit 128) |
|---|---|
| conflict, plain or interactive; squash, fixup | the normal conflict state; `patch` holds the earlier blocks |
| the failing block is an add, a delete or has a mode change | `patch` also holds its header lines, up to `index` |
| `edit`, squash, fixup | `amend` is missing |
| `edit` of a fast-forwarded commit | `message` is missing too |
| empty pick, hook refusal; last member of a squash | `CHERRY_PICK_HEAD`; `SQUASH_MSG` is already written |

So the stop persists first and then throws. `rebase --continue` works after it, as in git.

**The 28 built-in drivers.** ws = space or tab. *Indent* = leading ws allowed, not part of the heading.
*Word* = letter or `_`, then letters, digits, `_`. Unless said otherwise, the heading runs to the end of the line.

| Driver | Rule | Pinned sample |
|---|---|---|
| `ada` | Any case. Skip a line with `is new`, `is separate` or `renames`, between ws and ws or the end. Indent, `procedure function package protected task`, ws | `procedure Foo is` |
| `bash` | Indent, word then `()` (ws allowed inside); or `function`, word, then `()` or ws | `foo() {` |
| `bibtex` | Anywhere: `@` and letters, ws, at most one `{`, ws, then up to a ws or one of `"@',\#{}~%`; stops there | `@article{key` |
| `cpp` | Skip a label at column 0: word, `:`, any space, then the end, `//` or `/*`. Column 0: letter or `_`, after an optional `::` and any space | `int f(void)` |
| `csharp` | Skip a line with `do while for foreach if else new default return switch case throw catch using lock fixed` between start/ws and ws/`(`/end. Indent, then: two or more names, `(`, no `;`; or two or more names, none of `;=:,()`; or `public private protected internal static abstract sealed partial unsafe`, `class enum interface struct record`, ws; or `namespace`, ws. A name takes letters, digits, `@_.[]`, then `<…>`, which holds no `.` | `public int F(int a)` |
| `css` | Any case. Skip a line ending in `:` or `;`, any space after it. Column 0: at most one of `:[@.#`, then a letter, digit or `_` | `.nav {` |
| `dts` | Skip a line holding `;` or `=`. Indent, `/` and `{`, or an optional `&` and a letter or `_` | `&uart0 {` |
| `elixir` | Indent, `def defp defmacro defmodule defimpl defprotocol test`, ws | `def f(x) do` |
| `fortran` | Any case. Skip column 0 `C` or `*`, and `module procedure` with ws after it. Indent, optional `end`, then `program`, `module`, `block data`, or words without `!'"` and `subroutine function`; ws, a letter | `subroutine foo(a)` |
| `fountain` | Any case, column 0: `.` and a character other than `.`; or `int ext est int/ext int./ext i/e`, then `.` or a space | `INT. HOUSE` |
| `golang` | Indent, `func`, nothing needed after it; or `type`, ws, up to the last `struct` or `interface`, with its `{` if any, the rest dropped | `func f(a int) {` |
| `html` | Indent, `<h1>` to `<h6>`, attributes allowed | `<h2 id="a">T</h2>` |
| `ini` | `[name]`, not empty, its indent kept, the rest dropped | `[core]` |
| `java` | Skip an indented `catch do for if instanceof new return switch throw while`, prefixes included. Indent, words of a–z and `-`, `class enum interface record`, ws; or one or more type words, a word, `(`, no `;`. A type word starts with a letter or `_<>&`, then also takes digits and `[]?.,`. Letters are ASCII | `public int f(int a) {` |
| `kotlin` | Indent, a–z words, `fun class interface`, ws | `fun f(a: Int) {` |
| `markdown` | The whole line: up to 3 spaces, 1 to 6 `#`, ws | `## Title` |
| `matlab` | Indent, `classdef function`, a space of any class; or, at column 0, `%%`, `%%%` or `##` and such a space | `function y = f(x)` |
| `objc` | Skip an indented `do for if else return switch while`, prefixes included. Indent, `-` or `+`, `(type)` of letters, digits, `_*` and ws, a name; or two or more words, `(`, no `;`; or column 0 `@implementation @interface @protocol`, ws | `- (void)foo:(int)a` |
| `pascal` | Column 0, nothing needed after the word: optional `class` and ws, `procedure function`; or `constructor destructor interface implementation initialization finalization`; or any line with `= class` or `= record` | `procedure Foo;` |
| `perl` | Column 0: `package `; `=head`, digit, space; `sub`, one space, a name of letters, digits and `_':`, then only a prototype, `:attributes` without `;#`, `{`, a comment; or `BEGIN END INIT CHECK UNITCHECK AUTOLOAD DESTROY`, then only `{`, a comment. Group 1 is the prototype, or the block keyword | `sub foo {`; `sub max($$) {` ⇒ `($$)`; `BEGIN {` ⇒ `BEGIN` |
| `php` | Indent, `public protected private static abstract final`, `function`; or `class` (after `final` or `abstract`), `enum interface trait`; nothing needed after the word | `public function f($a)` |
| `python` | Indent, `class`, `def` or `async def`, ws | `async def f(a):` |
| `r` | Indent, one ASCII character from `A` to `z`, then letters, digits, `_.`, then `<-` or `=`, `function` | `f <- function(x) {` |
| `ruby` | Indent, `class module def`, ws | `def f(a)` |
| `rust` | Indent, `pub` or `pub(…)` without an inner `)`, at most one of `async const unsafe extern "…"`, then `struct enum union mod trait fn impl macro_rules!`, then `<` or ws, no `;` | `pub fn f(a: u8) {` |
| `scheme` | Column 0 `(`; indent `(define`, or `(def` and an optional `struct syntax class method rules record proto alias`, then one of `-*/` or ws; indent `(library (module (struct (class`, then `*`, `+` or ws; one or two spaces and `(def` in any case | `(define (f x)` |
| `swift` | Indent, `@attributes` (a letter or `_` first, optional `(…)` without inner parentheses), a–z words, `func init deinit subscript class struct enum protocol extension actor`, then ws or one of `(?!<` | `public func f(a: Int) {` |
| `tex` | Column 0 `\`, `sub…section chapter part`, optional `*`, `{` | `\section{Intro}` |

A prototype table was compared with git on 28 drivers × 103,000 generated lines (6 seeds): **0 differences**.
Per line of `rebase.ts`: 0.1 µs (`markdown`) to 2.7 µs (`csharp`). The shipped table takes at most
117 ms on a 300 kB line (`swift`, runs of blanks), in linear time. `[[:alnum:]]` in `csharp` and `perl` names takes `é`, as git does in a UTF-8 locale;
git under `LC_ALL=C` does not.

**The regex engine.** `src/domain/regex/extended-regex.ts` follows the GNU engine, which git uses on Linux and
which its `compat/regex` holds. It only answers yes or no; a heading needs the span of group 1. The
backtracking half already records groups for back-references, so `compileSpanFinder` parses with group 1
recorded, lets the linear automaton refuse first, and keeps the longest match from the leftmost start.
Compared with git's `compat/regex` built as an oracle, on 40,000 random patterns: 3 differences, all in
nested optional groups inside repetitions. One engine fix is included: an empty last copy of a repeated group
keeps the group's earlier span. It applies to the span finder only: in message search it would flip the pinned row `^(b?)*\1c$` on `bc`. Finding the longest end
tries every path. After 4,096 steps the search records each instruction and position it tried and never tries one twice,
so without a back-reference its time is linear in the line, except inside a repeated copy that can read nothing in several ways. The built-in `csharp` and `perl` patterns need this on a
2,000-character line. Such a copy, a pattern with a back-reference, or a line too long to record, keeps the step budget and then
answers the longest match seen so far, or none; git has no such limit.

macOS git links the system regex: there `\w`, `\b`, `\s`, `\<` do not match, and an empty pattern is
refused. Interop rows use portable patterns; GNU-only rows are unit rows taken from the oracle.

### Patch ids

These rows need the driver verdicts (part 11) or the hidden gitlinks (part 16); each runs in the plain,
interactive and `-r` forms.

| Row (upstream against side) | git | main | proto |
|---|---|---|---|
| `diff` attribute on a file with a NUL, other base | dropped | conflict | same |
| `-diff`, or above the threshold, other base | replayed, then found empty | dropped (same result) | same |
| an empty `-diff` file turned into different symlinks | stopped: one id for the pair of sides, not for the two blocks | not run | not run; the branch dropped it until the fold |
| two bumps of a gitlink with `ignore = all` | dropped | throws `UNSUPPORTED_OPERATION` | same |

### Refusals

| Key | git refuses in | tsgit |
|---|---|---|
| `core.quotePath = maybe` (valueless is true) | the class of `core.abbrev`: all 11 commands probed | the eager gate |
| `diff.suppressBlankEmpty`, its alias, `diff.indentHeuristic` = `maybe` | `basic`, `ui`, `status`; `indentHeuristic` in `blame` too (about 50 commands probed) | `CLASS_FINDERS`, `diff-config-gate.ts` |
| `diff.<d>.xfuncname`, `funcname`, `algorithm` valueless | gated already | no change |

`rebase` names `core.*` first, then the diff keys by line; its two gate calls already do that.

### Changes

Parts 1 to 5 shipped with the previous change; the numbers are kept. Every part is green alone. Sizes are
changed lines, tests included.

| # | Part | Commit | Size |
|---|---|---|---|
| 6 | Patch file: top-level files only, rendered at the stop (R-1492) | `fix(rebase):` | 150 |
| 7 | Patch file: `index` lengths, internal entry (R-1492) | `fix(rebase):` | 200 |
| 8 | Shapes 2, 3, 4 | `fix(diff):` | 130 |
| 9 | Shape 5, `core.quotePath` and its gate | `fix(diff)!:` | 220 |
| 10 | Shape 1 | `fix(diff):` | 180 |
| 11 | Shapes 7 and 10: one driver resolver; patch-id verdicts | `fix(rebase):` | 250 |
| 12 | Regex: span of group 1 | `refactor(regex):` | 200 |
| 13 | Shape 8, configured: `xfuncname`, `funcname`, refusal at the stop | `fix(rebase)!:` | 250 |
| 14 | Shape 8, built-in table | `fix(rebase):` | 240 |
| 15 | Shape 9, `diff.indentHeuristic`, driver `algorithm`, gates | `fix(rebase)!:` | 230 |
| 16 | Shape 11, patch ids included | `fix(rebase):` | 200 |

Total: about 2,250 lines, plus about 150 for R-1496. Order constraints: 7 before 8–16; 11 and 12 before 13; 13 before 14.

**Part 6.** `renderCommitPatch`: `diffTrees` without `recursive`, then drop every change with a directory mode
(`isDirectory`, `src/domain/objects/file-mode.ts:38`) before `materialisePatchFiles`. A tree sorts as `name/`,
so a tree and a file never pair. `StopFields` and `stoppedLineFields` (`:2544`) carry `cData` in place of
`patch`; `ReplayedLine.patch` goes; `persistInteractiveStop` (`:2172`) renders. The comment at `:543` is
wrong and goes. The ledger entry at `docs/known-divergences.md:655` goes with it.

**Part 7.** In `patch-serializer.ts`, not re-exported by `domain/diff/index.ts` (`public-types.ts` names the barrel):

```ts
interface RenderStyle extends PatchPathPrefix { readonly abbreviate: (id: string) => string }
export function renderPatchAbbreviated(files: ReadonlyArray<PatchFile>, style: PatchStyle): { readonly text: string };
```

The block renderers' `prefix` parameter becomes `style: RenderStyle`; the defaults keep `renderPatch`'s
bytes. The zero id is abbreviated like any other. `renderCommitPatch` calls `abbreviateAll` at the stop, on
both sides and the zero id, never with part 4's map.

**Part 8.** `renderAddBlock` and `renderDeleteBlock` stop after `index` on an empty side; `modePreamble` prints
no `index` line when the ids are equal; `renderBinaryBody` always names both sides.

**Part 9.** `diffGitHeader`, the `---`/`+++`, `Binary files`, `rename` and `copy` lines quote prefix and name
together; a name with a space takes a tab. `assertSafePaths` keeps only its prefix check. `quotePath` is a
`PatchStyle` field, true for `renderPatch`. `core.quotePath` joins the eager boolean keys.

**Part 10.** `findFuncLine` and `matchFuncRec` move from `range-diff/funcname.ts` to
`src/domain/diff/hunk-heading.ts`; `range-diff/patch-text.ts` imports them there. The heading is decoded with
`decodeEscapingInvalid` and cut at the first invalid byte. `renderTextBody` and the two-path block append it.

**Part 11.** New `src/application/primitives/internal/diff-driver.ts`:

```ts
interface DiffDriver { readonly binary?: boolean; readonly heading?: HeadingRules; readonly algorithm?: DiffAlgorithm }
driversOf(ctx, provider, change): Promise<{ old: DiffDriver; new: DiffDriver; named?: DiffDriver }>
```

- A side takes the attribute's driver when its mode is regular, else `default`. The verdict per side is
  `binary`, then the size against `readBigFileThreshold`, then the NUL sniff.
- The verdicts travel in an internal `DrivenPatchFile extends PatchFile`; the public type does not change. A
  type change renders each block with its own side.
- One attribute provider per run. `computePatchId` takes the same verdicts for text against ids. The known
  names come from part 14's table; until then from `BUILTIN_DRIVERS` (`userdiff-binary.ts`), which lacks `ini`.
- Cost: 200 commits against 100 upstream, five nested files each, with a `.gitattributes`: 1858–2042 ms
  against 1868–1900 ms on main (3 runs). Inside the noise, no bench pair.

**Part 12.** `compileSpanFinder(pattern): ((subject: string) => MatchSpan | undefined) | undefined`, about 70 lines
beside `compileExtendedRegex`. The step budget stays, and the message-search suite must stay green.

**Part 13.** `hunk-heading.ts` gains `compileHeading(patterns, dialect: 'basic' | 'extended')` and
`basicToExtended`: escapes swap for `(){}|+?`; `*` after an anchor or an opening, `^` elsewhere and `$` before the
end are literal. `DiffDriverEntry` (`config-read.ts:2018`) gains `heading` and `algorithm`. A pattern is
compiled when its block is rendered. The renderer returns `{ text, refusal? }`, never a partial text by
exception; `persistStop` and `persistInteractiveStop` write the state, leave out what git leaves out, then
throw. New error code `INVALID_HUNK_HEADING_PATTERN { pattern, reason: 'syntax' | 'negated-last' }`.

**Part 14.** `src/domain/diff/builtin-headings.ts`: `Record<name, patterns>`, in the notation of `xfuncname`, one
code path with part 13. "Any case" is written as `[Pp]` pairs by a helper, so the engine needs no flag. Its
keys replace `BUILTIN_DRIVERS`. Origin: R-1495, below.

**Part 15.** An internal options type gains `indentHeuristic` (`LineDiffOptions` is public), read in `placeGroup`; the serializer calls
`diffPresplitLinesForMode` with the driver's algorithm. `suppressBlankEmpty` acts in `renderHunkBody`. Two finders
join `CLASS_FINDERS`; the two keys leave the "(diff config)" ledger row. Patch ids run without the heuristic, as git's.

**Part 16.** `cleanWorkTreePreflight` keeps the modes of the gitlinks it saw. It keeps the `.gitmodules` rows
instead, behind one memoised read per run, made at git's first need: the pre-flight, else the first gitlink a
patch id or a stop meets (D-12). `hidesGitlink(path)`: the row exists, and its mode is `all`, or it has none
and the index holds `.gitmodules` unmerged. Used by `renderCommitPatch` and `computePatchId`. The pre-flight needs a
mode only for a gitlink staged apart from HEAD, so a bad value of an unmoved gitlink refuses nothing; a true merge
reads every gitlink. A bad value or a missing blob met while the patch is made leaves the stop's state with an empty
`patch`, then throws. A fast-forwarded stop ends `message` with one more newline, and a refused hook writes `amend` there.

**R-1495, the driver table.** tsgit is MIT and git's `userdiff.c` is GPL-2.0. The implementer writes the patterns from
the rule table above, opens neither `userdiff.c` nor any earlier prototype, and checks them against git's output. Limit: the author
of the rule table had read `userdiff.c`, so this is a separation, not a clean room.

**R-1496, outside the patch file.** Folded: `blame` honours `diff.indentHeuristic = false` (part 15, about 60 lines);
numstat and rename scoring honour `diff.default.binary` (ledger 32.59) and read an empty `[diff "x"]` section
(ledger 32.56) (part 11, about 90 lines). Recorded: a plain `rebase` with a bad `diff.algorithm` (ledger 32.101).

```
base x,,f {,a,}   second commit adds "f {,b,},(blank)" above it   diff.indentHeuristic = false
    git blame     1 1 1 2 2 2 2 1 1        tsgit blame   1 1 2 2 2 2 1 1 1
```

### Public surface

| `renderPatch` (public) changes | Internal entry only |
|---|---|
| 1 heading by the default rule · 2 · 3 · 4 · 5 names quoted, tab after a name with a space · 6 a lone surrogate where U+FFFD stood; `TextEncoder` still gives U+FFFD | `index` lengths, `core.quotePath = false`, 7–11, `indentHeuristic`, driver `algorithm` |

- No signature or option changes. Text that moves toward `git diff` is a plain `fix(diff):` (D-6), and a path
  with a control character no longer throws.
- Breaking (D-3): parts 9, 13 and 15, because returning commands start to throw on a bad key or pattern.
- `abbreviateOid`, `mergeLabels` and the label signatures reach no `package.json` export. `reports/api.json` is
  regenerated.
- Size: the browser bundle gains about 4.6 kB gzip (2.5 of it for the headings). The cap is 396 kB, set after the
  previous change; it is raised if the build needs it, in a `chore(size):` commit.

## Test strategy

Interop rows, written red first, each byte for byte against git (D-10):

| File | Rows |
|---|---|
| new `rebase-patch-file-interop.test.ts` | `index` lengths × conflict, interactive conflict, `edit`, squash, fixup, empty pick; every row of the shape, config, verdict, ignore and refusal-state tables |
| new `rebase-patch-headings-interop.test.ts` | one row per built-in driver with the sample above and a line it must skip; `perl` × 3, `golang` `type`; configured: `!`, group 1 absent, two lines, `funcname`, override of a built-in, last of two, 80-byte cut, invalid, negated last |
| `core-abbrev-config-interop.test.ts` | `core.quotePath`, `diff.suppressBlankEmpty`, `diff.indentHeuristic` = `maybe` × one command per class: both refuse, nothing written |
| `rebase-patch-id-interop.test.ts` | the three rows above × plain, interactive default todo, `-r` |

Names that are not UTF-8 run on Linux only: macOS cannot hold them, and they are not pinned yet.

| Unit suite | Change |
|---|---|
| `domain/diff/patch-serializer.test.ts` | one row per block kind with uneven id lengths, the zero id included; the `renderPatch` rows of shapes 1–6 move |
| `domain/diff/hunk-heading.test.ts` (from `range-diff/funcname.test.ts`), `builtin-headings.test.ts` | default rule, cut, Latin-1; per driver one line per alternative and per skip word |
| `domain/regex/extended-regex.test.ts` | span rows taken from the `compat/regex` oracle, GNU escapes and an empty repeated group included |
| `application/commands/rebase.test.ts:411` | the test that pins the false recursion flips; a clean interactive pick reads no blob |

Properties: the 7-character style equals `renderPatch`; `unquoteCStyle` reads back `quoteCStyle`; a span found
is inside the subject, and exists exactly when `compileExtendedRegex` matches; `basicToExtended` keeps a pattern
without special characters.

Docs: `docs/use/commands/rebase.md`, `docs/use/commands/blame.md`, and the ledger entries named above.

## Out of scope

- **`attr.tree`**: not implemented for any attribute reader (ledger 31.9).
- **Two gitlinks bumped apart**: tsgit has no gitlink conflict (`UNSUPPORTED_OPERATION`), so that stop writes no patch.
