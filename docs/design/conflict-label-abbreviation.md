# Design — conflict label abbreviation

> Brief: the abbreviated ids tsgit writes into conflicted files, `AUTO_MERGE`, stash commits, the rebase todo help and `rebase-merge/patch` are fixed at 7 characters; git sizes them from `core.abbrev`, or from the packed object count when it is unset (backlog 32.113).
> Status: revised against R-1489–R-1494; two new candidates open (the origin of the built-in driver table, three divergences outside the patch file)

<!-- cspell:words uart defp defmacro defmodule defimpl defprotocol UNITCHECK -->

## Context

```
git cherry-pick x      core.abbrev = 12
  git    >>>>>>> a64bc15ca57f (x)     AUTO_MERGE 958352df…
  tsgit  >>>>>>> a64bc15 (x)          AUTO_MERGE d4d706e0…
```

Four places cut an id to 7 characters and the text reaches the disk:

| Locus | Reaches |
|---|---|
| `abbreviateOid`, `src/domain/merge/merge-labels.ts:19` — used by `replayLabels`, `revertLabels`, `mergeLabels`, and by `resolveAt`, `src/application/primitives/virtual-merge-base.ts:117` | conflict markers, a merge driver's `%S` `%X` `%Y`, `AUTO_MERGE` |
| `stashCommitWriter`, `src/application/commands/stash.ts:953` | the messages, so the ids, of the stash commits, and the `refs/stash` reflog |
| `shortOid`, `src/application/commands/rebase.ts:300` | the `# Rebase a..b onto c` line of `rebase-merge/git-rebase-todo.backup` |
| `shortOid`, `src/domain/diff/patch-serializer.ts:126` — through `renderPatch`, from `renderCommitPatch`, `rebase.ts:534` | the `index` lines of `rebase-merge/patch` |

The pins exposed two more defects in the same code: `rebase` drops a commit whose non-UTF-8 edit differs
from upstream's (`patch-id.ts`), and the patch file differs from git's in eleven further shapes.

`abbreviateObjectId` (`src/application/primitives/abbreviate-object-id.ts`) already computes git's
length. The "stash base label" of the backlog entry is the fixed text `Stash base`; it holds no id.

Rulings that bind: R-1489 (every id written to disk has git's length), R-1490 (eager gate), R-1491 (a fresh
run abbreviates its todo first), R-1492 (the patch file matches git), R-1493 (patch ids over exact bytes,
its own commit), R-1494 (all eleven shapes). R-169 and R-244 stay for display. R-249 forbids a public
option. R-231: a patch id is an equivalence key, never stored. R-281: `range-diff` keeps the default
heading rule. R-1288: a config refusal covers the keys tsgit reads. Doctrine D-3, D-5, D-6, D-8, D-10,
D-11, D-12 apply.

## Requirements

1. Every id in a conflict label, a stash message and the todo backup header has git's length.
2. A `core.abbrev`, `core.quotePath`, `diff.suppressBlankEmpty` or `diff.indentHeuristic` value git refuses
   is refused before any write, in every command whose class git refuses it in.
3. `rebase` drops exactly the commits git drops, in the plain, interactive and `-r` forms.
4. `rebase-merge/patch` is byte-identical to git's at every stop that writes it, in every shape below.
5. An invalid `xfuncname` stops where git stops: after the conflict is on disk, with git's state files.
6. The domain stays pure, no public option is added, and no store git can read is refused.

## Design

### Labels and messages

git 2.56.1, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, fixed dates, throwaway
directories. "proto" is a scratch copy of `src` with this design applied. Each comparison covers the file
bytes, index stages, state refs, todo files, reflogs, HEAD and **every object id in the store**.

| `core.abbrev` | cherry-pick, rebase | revert | merge base | stash, todo backup | main | proto |
|---|---|---|---|---|---|---|
| unset or `auto`; unset with 16383 packed objects | `a64bc15` | `74a4251` | `fd3fd4f` | `74a4251` | same | same |
| 12 | `a64bc15ca57f` | `74a4251b8ab9` | `fd3fd4f98f45` | `74a4251b8ab9` | differs | same |
| `no` | 40 characters | 40 | 40 | 40 | differs | same |
| 4 | `a64b` | `74a4` | `fd3f` | `74a4` | differs | same |
| 4, a loose or a packed blob shares the prefix | `a64bc` | `74a42` | longer too | `74a42` | differs | same |
| unset, 16384 packed objects | `a64bc15c` | `74a4251b` | `fd3fd4f9` | `74a4251b` | differs | same |

- `AUTO_MERGE` (cherry-pick): `d4d706e0` (7), `6a9af23f` (8), `958352df` (12), `759af3c7` (`no`). Stash commit:
  `04654c73`, `9c77373b`, `2ded6379`, `032559e8`.
- Same with the proto under 12: `-n`, a range, a detached stash, both `--autostash`, `edit`, a merge recreated by
  `-r`, a driver's `%S|%X|%Y`, and the nested base marker of a criss-cross merge (`resolveAt` is recursive).
- Not affected: `stash apply`, and octopus merges, whose labels hold no id.
- 16384 blobs through `git fast-import` cost 0.10 s and need no repack.

**Invalid `core.abbrev`.** `2`, `3`, `0`, `-1`, `abc`, `99999999999` and a valueless key exit 128 while git loads the
config, before any write. Empty, `off`, `1k`, `40` and `41` mean full length. 70 commands gave the same exit
codes and writes as with a bad `core.checkstat`, so the key belongs to the class of `assertEagerConfigValid`
(`src/application/primitives/internal/repo-state.ts`). The first bad key in the file is named. With the label
fix alone, `merge` would refuse **after** a write.

**When git computes the id** (seen through its listing of `objects/<xx>`, with a `post-commit` hook as clock):

```
rebase, cherry-pick range:    [list all] HOOK y1 HOOK y2 …
cherry-pick --continue:       [list all left] HOOK y1 …
rebase --continue, --skip:    [list y1] HOOK y1  [list y2] HOOK y2 …
interactive, a commit outside the default todo:  … HOOK y2  [list it] HOOK it
```

git is eager, and a fresh run lists its whole todo before the first pick. With `core.abbrev = 4` and the blob of
pick 1 colliding with pick 2, git says `b3a4` where a lookup at each pick says `b3a40` (rebase, cherry-pick,
`sequencer/todo`). Stash has the same trap: git abbreviates before it writes the index tree, tsgit writes
first, in `findLocalChanges` (`stash.ts:673`): `74a4` against `74a42`.

**Cost.** 39–53 µs per id, 101–129 µs with 25,600 loose objects. 201 clean picks: 1224–1334 ms on main,
1250–1342 ms with one id per pick. So eager, with no bench pair (R-1461).

**Store faults.** Same as git with the proto: a missing alternate, a garbage `.idx` or `multi-pack-index`, a
file in place of `objects/pack` or a fan-out directory, a partial clone. No new refusal, no lazy fetch.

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
| `diff.<driver>.algorithm`: `patience` and `histogram` pinned as different | **changes the hunks**; an unknown value is ignored, with no refusal | ignored |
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
| conflict, plain rebase and `rebase -r` | patch | `persistStop`, `rebase.ts:643` |
| a merge in `rebase -r`; a root commit | 0 bytes | `persistStop` |
| interactive conflict, `edit`, empty pick, squash or fixup conflict, hook refusal | patch | `replayInstruction`, `rebase.ts:2422` |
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
| 5 | path with a space; with a tab, quote, newline or byte ≥ 0x80 | a tab after the `---` and `+++` names; `"a/\303\251"`, `core.quotePath` honoured | bare; a newline throws `INVALID_DIFF_INPUT` |
| 6 | Latin-1 content | the byte `e9` | U+FFFD, the byte is lost |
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
| no `diff` attribute, an unknown driver, a symlink | the `default` driver: `diff.default.binary = true` makes them binary |
| `diff=python` or an empty `[diff "x"]` section, with `diff.default.binary = true` | text: the driver is known |
| `-diff`, empty file added or deleted | stops after `index`, no `Binary files` line |
| size = threshold; size > threshold; threshold `0` | text; binary; binary |
| large file with `diff`, or `diff.<d>.binary = false` | text: the threshold decides only when the driver does not |
| large file, mode change only | the two mode lines |
| large symlink; large add, delete, type change | `Binary files` |
| `.gitattributes` changed or in conflict in the stopped commit | the work tree file, markers included |

`core.bigFileThreshold` = `abc`, `-1`, empty: both refuse before any write, with the same state (main too).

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

**Shape 8, driver headings.** The driver is the old side's, else the new side's, else none: then the rule of
shape 1 applies. `funcname` is a basic regex, `xfuncname` an extended one; the later of the two in the file
wins and replaces a built-in rule.

- The value is split on newlines, and each line is a pattern. They are tried in order on the line without its
  `\n` or `\r\n`. The first match decides: `!` means "no heading here", else the heading is group 1 when it
  took part, or the whole match.
- An invalid pattern, or `!` on the last one, is fatal **at the stop**, when a text block of that driver is
  reached. Binary blocks and unused drivers never compile it.

| Stop, `xfuncname = (` | git's state (exit 128) |
|---|---|
| conflict, plain or interactive; squash, fixup | the normal conflict state; `patch` holds the earlier blocks |
| the failing block is an add, a delete or has a mode change | `patch` also holds its header lines, up to `index` |
| `edit`, squash, fixup | `amend` is missing |
| `edit` of a fast-forwarded commit | `message` is missing too |

So the stop persists first and then throws. `rebase --continue` works after it, as in git.

**The 28 built-in drivers.** ws = space or tab. *Indent* = leading ws allowed, not part of the heading.
*Word* = letter or `_`, then letters, digits, `_`. Unless said otherwise, the heading runs to the end of the line.

| Driver | Rule | Pinned sample |
|---|---|---|
| `ada` | Any case. Skip a line with `is new`, `is separate` or `renames` as whole words, or starting with `with`. Indent, `procedure function package protected task`, ws | `procedure Foo is` |
| `bash` | Indent, word then `()` (ws allowed inside); or `function`, word, then `()` or ws | `foo() {` |
| `bibtex` | Anywhere: `@` and letters, ws, one `{`, ws, then up to a ws or one of `"@',\#{}~%`; stops there | `@article{key` |
| `cpp` | Skip a label: indent, word, `:`, then the end, `//` or `/*`. Column 0: letter, `_`, or `::` and one | `int f(void)` |
| `csharp` | Skip a line with `do while for foreach if else new default return switch case throw catch using lock fixed` between start/ws and ws/`(`/end. Indent, then: two or more names, `(`, no `;`; or two or more names, none of `;=:,()`; or modifiers, `class enum interface struct record`, ws; or `namespace`, ws. A name takes letters, digits, `@_.[]` and `<…>` | `public int F(int a)` |
| `css` | Any case. Skip a line ending in `:` or `;`. Column 0: at most one of `:[@.#`, then a letter, digit or `_` | `.nav {` |
| `dts` | Skip a line holding `;` or `=`. Indent, `/` and `{`, or an optional `&` and a letter or `_` | `&uart0 {` |
| `elixir` | Indent, `def defp defmacro defmodule defimpl defprotocol test`, ws | `def f(x) do` |
| `fortran` | Any case. Skip column 0 `C` or `*`, an indented `!`, and `module procedure`. Indent, optional `end`, then `program`, `module`, `block data`, or words without `!'"` and `subroutine function`; ws, a letter | `subroutine foo(a)` |
| `fountain` | Any case, column 0: `.` and a character other than `.`; or `int ext est int/ext int./ext i/e`, then `.` or a space | `INT. HOUSE` |
| `golang` | Indent, `func`; or `type`, ws, up to the last `struct` or `interface` with its `{`, the rest dropped | `func f(a int) {` |
| `html` | Indent, `<h1>` to `<h6>`, attributes allowed | `<h2 id="a">T</h2>` |
| `ini` | `[name]`, its indent kept, the rest dropped | `[core]` |
| `java` | Skip an indented `catch do for if instanceof new return switch throw while`, prefixes included. Indent, words of a–z and `-`, `class enum interface record`, ws; or one or more type words, a word, `(`, no `;`. A type word starts with a letter or `_<>&`, then also takes digits and `[]?.,` | `public int f(int a) {` |
| `kotlin` | Indent, a–z words, `fun class interface`, ws | `fun f(a: Int) {` |
| `markdown` | The whole line: up to 3 spaces, 1 to 6 `#`, ws | `## Title` |
| `matlab` | Indent, `classdef function`, space; or the whole line from `%%`, `%%%` or `##` and a space | `function y = f(x)` |
| `objc` | Skip an indented `do for if else return switch while`, prefixes included. Indent, `-` or `+`, `(type)`, a name; or two or more words, `(`, no `;`; or column 0 `@implementation @interface @protocol`, ws | `- (void)foo:(int)a` |
| `pascal` | Column 0: optional `class`, `procedure function`; or `constructor destructor interface implementation initialization finalization`; or any line with `= class` or `= record` | `procedure Foo;` |
| `perl` | Column 0: `package `; `=head`, digit, space; `sub`, a name, then only a prototype, `:attributes`, `{`, a comment; or `BEGIN END INIT CHECK UNITCHECK AUTOLOAD DESTROY`, then only `{`, a comment. Group 1 is the prototype, or the block keyword | `sub foo {`; `sub max($$) {` ⇒ `($$)`; `BEGIN {` ⇒ `BEGIN` |
| `php` | Indent, `public protected private static abstract final`, `function`; or `class` (after `final` or `abstract`), `enum interface trait` | `public function f($a)` |
| `python` | Indent, `class`, `def` or `async def`, ws | `async def f(a):` |
| `r` | Indent, one ASCII character from `A` to `z`, then letters, digits, `_.`, then `<-` or `=`, `function` | `f <- function(x) {` |
| `ruby` | Indent, `class module def`, ws | `def f(a)` |
| `rust` | Indent, `pub` or `pub(…)`, one of `async const unsafe extern "…"`, then `struct enum union mod trait fn impl macro_rules!`, then `<` or ws, no `;` | `pub fn f(a: u8) {` |
| `scheme` | Column 0 `(`; indent `(define` or `(def` and an optional `struct syntax class method rules record proto alias`, then one of `-*/` or ws; indent `(library (module (struct (class`, then `*`, `+` or ws; one or two spaces and `(def` in any case | `(define (f x)` |
| `swift` | Indent, `@attributes`, a–z words, `func init deinit subscript class struct enum protocol extension actor`, then ws or one of `(?!<` | `public func f(a: Int) {` |
| `tex` | Column 0 `\`, `sub…section chapter part`, optional `*`, `{` | `\section{Intro}` |

A prototype table was compared with git on 28 drivers × 103,000 generated lines (6 seeds): **0 differences**.
Per line of `rebase.ts`: 0.1 µs (`markdown`) to 2.7 µs (`csharp`). The worst line found, 300 kB, takes 19 ms.

**The regex engine.** `src/domain/regex/extended-regex.ts` follows the GNU engine, which git uses on Linux and
which its `compat/regex` holds. It only answers yes or no; a heading needs the span of group 1. The
backtracking half already records groups for back-references, so `compileSpanFinder` parses with group 1
recorded, lets the linear automaton refuse first, and keeps the longest match from the leftmost start.
Compared with git's `compat/regex` built as an oracle, on 40,000 random patterns: 3 differences, all in
nested optional groups inside repetitions. One engine fix is included: an empty last copy of a repeated group
keeps the group's earlier span, which back-references in message search then see too. Finding the longest end
tries every path, so a pathological pattern such as `^(a|aa)+` spends the step budget (36–51 ms a line) and then
answers the longest match seen so far, or none. git has no such limit; no built-in pattern reaches it.

macOS git links the system regex: there `\w`, `\b`, `\s`, `\<` do not match, and an empty pattern is
refused. Interop rows use portable patterns; GNU-only rows are unit rows taken from the oracle.

### Patch ids

`computePatchId` has one consumer, `walkRebaseRange` in `src/application/commands/internal/rebase-replay.ts`,
which feeds the plain run, the interactive default todo and `-r`. Pinned in all three forms:

```
base f=x    main f=\xe9 (é, Latin-1)    side f=\xe8 (è, Latin-1)    rebase main, on side
git, all forms      rc 1, f unmerged; the backup todo lists side's commit
main, plain and -r  { kind: 'rebased', commits: [] }: the commit is lost
main, interactive   the explicit todo replays it, but the backup todo lists 0 commits
```

| Row (upstream against side) | git | main | proto |
|---|---|---|---|
| two different Latin-1 edits | conflict | side dropped | same |
| the same Latin-1 edit | dropped | same | same |
| a path with a newline, other or same edit | replayed; dropped | throws `INVALID_DIFF_INPUT` | same |
| the same edit, one side without the final newline | dropped | conflict | same |
| the same edit, plus `chmod +x` on side | replayed | same | same |
| `diff` attribute on a file with a NUL, other base | dropped | conflict | same |
| `-diff`, or above the threshold, other base | replayed, then found empty | dropped (same result) | same |
| two bumps of a gitlink with `ignore = all` | dropped | throws `UNSUPPORTED_OPERATION` | same |

The three rows that R-1493 does not name are in the function it changes: D-5 folds them.

### Refusals

| Key | git refuses in | tsgit |
|---|---|---|
| `core.quotePath = maybe` (valueless is true) | the class of `core.abbrev`: all 11 commands probed | the eager gate |
| `diff.suppressBlankEmpty`, its alias, `diff.indentHeuristic` = `maybe` | `basic`, `ui`, `status`; `indentHeuristic` in `blame` too (about 50 commands probed) | `CLASS_FINDERS`, `diff-config-gate.ts` |
| `diff.<d>.xfuncname`, `funcname`, `algorithm` valueless | gated already | no change |

`rebase` names `core.*` first, then the diff keys by line; its two gate calls already do that.

### Changes

Every part is green alone. Sizes are changed lines, tests included.

| # | Part | Commit | Size |
|---|---|---|---|
| 1 | Eager gate: `core.abbrev` (R-1490) | `fix(config)!:` | 150 |
| 2 | Labels take text; merge, pick, revert and rebase callers (R-1489) | `fix(merge):` | 220 |
| 3 | Stash messages, todo backup header (R-1489) | `fix(stash):` | 150 |
| 4 | Ids taken at the start (R-1491) | `fix(rebase):` | 170 |
| 5 | Patch id over exact bytes (R-1493) | `fix(rebase):` | 190 |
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

Total: about 3,100 lines, some 1,100 of them in `src`. Order constraints: 7 before 8–16; 11 and 12 before 13; 13 before 14.

**Part 1.** `config-read.ts`: `findFirstInvalidAbbrev(ctx): Promise<DiffKeyRefusal | undefined>`, beside
`findFirstInvalidRenameLimit` (`:3072`), judged by `classifyAbbrev`; `assertValidAbbrevConfig` (`:1647`) is
rebuilt on it and stays, because `repo.primitives.abbreviateObjectId` runs with no gate. `repo-state.ts`,
`selectEagerCandidate`: one more candidate. Codes: `CONFIG_BAD_NUMERIC_VALUE`, `CONFIG_MISSING_VALUE`.
`config.worktree` stays ungated (ledger 32.62).

**Part 2.** `replayLabels(abbrev: string, subject: string)`, `revertLabels` alike. `abbreviateOid`,
`ABBREV_LENGTH` and `mergeLabels` (no `src` caller) go, with their names in `src/domain/merge/index.ts`.
Callers: `virtual-merge-base.ts:117` (`await abbreviateObjectId(ctx, only)`); `replay-sequence.ts:101` and
`:261`; `rebase.ts:450` `mergeUnderLock`, called at `:478`, `:2002`, `:2278`.

**Part 3.** `rebase.ts:1260` `backupHeaderOf` becomes async (callers `:1217`, `:2798`) and `shortOid` goes.
`stash.ts:211` `resolveBase`: `BaseState` gains `abbrev`, computed before `findLocalChanges` writes a tree.

**Part 4.** `abbreviateAll(ctx, ids): Promise<ReadonlyMap<ObjectId, string>>` in `abbreviate-object-id.ts`,
internal; a lookup is `known.get(id) ?? (await abbreviateObjectId(ctx, id))`. A fresh rebase builds the map
in `freshStopOf` (`rebase.ts:562`) and carries it in `ReplayContext` and the interactive context.
`--continue` and `--skip` carry none. Cherry-pick and revert build it before the first replay and in
`openReplayResume` (`replay-sequence.ts:593`); `replayMerge` and `writeSequencerTodo`
(`internal/sequencer-state.ts:65`) read it.

**Part 5.** Lands without parts 6–16.

- `patch-id.ts`: `canonicalise` also drops the lines starting with `\ `; the text is hashed with
  `encodeEscaped` (`src/domain/objects/encoding.ts`) in place of `TextEncoder`.
- `patch-serializer.ts`, `stripTrailingLf`: `decodeEscapingInvalid`. This is shape 6. `writeRebaseStop`
  (`internal/rebase-state.ts:261`) writes `patch` with `encodeEscaped`, as it does `MERGE_MSG`.
- New `src/domain/path/quote-path.ts`: `quoteCStyle(name, { highBytes })`, the inverse of `unquoteCStyle`
  (`src/domain/storage/alternates.ts:47`). `computePatchId` quotes the names before it renders, so the guard
  never fires and a name cannot forge an `index` line. Part 9 uses the same function in the serializer.

**Part 6.** `renderCommitPatch`: `diffTrees` without `recursive`, then drop every change with a directory mode
(`isDirectory`, `src/domain/objects/file-mode.ts:38`) before `materialisePatchFiles`. A tree sorts as `name/`,
so a tree and a file never pair. `StopFields` and `stoppedLineFields` (`:2525`) carry `cData` in place of
`patch`; `ReplayedLine.patch` goes; `persistInteractiveStop` (`:2152`) renders. The comment at `:538` is
wrong and goes. The ledger entry at `docs/known-divergences.md:627` goes with it.

**Part 7.** In `patch-serializer.ts`, not re-exported by `domain/diff/index.ts` (`public-types.ts` names the barrel):

```ts
interface RenderStyle extends PatchPathPrefix { readonly abbreviate: (id: string) => string }
export function renderPatchAbbreviated(files: ReadonlyArray<PatchFile>, style: PatchStyle): string;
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
end are literal. `DiffDriverEntry` (`config-read.ts:1991`) gains `heading` and `algorithm`. A pattern is
compiled when its block is rendered. The renderer returns `{ text, refusal? }`, never a partial text by
exception; `persistStop` and `persistInteractiveStop` write the state, leave out what git leaves out, then
throw. New error code `INVALID_HUNK_HEADING_PATTERN { pattern, reason: 'syntax' | 'negated-last' }`.

**Part 14.** `src/domain/diff/builtin-headings.ts`: `Record<name, patterns>`, in the notation of `xfuncname`, one
code path with part 13. "Any case" is written as `[Pp]` pairs by a helper, so the engine needs no flag. Its
keys replace `BUILTIN_DRIVERS`. See candidate 1.

**Part 15.** `LineDiffOptions` gains `indentHeuristic`, read in `placeGroup`; the serializer calls
`diffPresplitLinesForMode` with the driver's algorithm. `suppressBlankEmpty` acts in `renderHunkBody`. Two finders
join `CLASS_FINDERS`; the two keys leave the "(diff config)" ledger row. Patch ids run without the heuristic, as git's.

**Part 16.** `cleanWorkTreePreflight` keeps the modes of the gitlinks it saw. It keeps the `.gitmodules` rows
instead, behind one memoised read per run, made at git's first need: the pre-flight, else the first gitlink a
patch id or a stop meets (D-12). `hidesGitlink(path)`: the row exists, and its mode is `all`, or it has none
and the index holds `.gitmodules` unmerged. Used by `renderCommitPatch` and `computePatchId`.

### Public surface

| `renderPatch` (public) changes | Internal entry only |
|---|---|
| 1 heading by the default rule · 2 · 3 · 4 · 5 names quoted, tab after a name with a space · 6 a lone surrogate where U+FFFD stood; `TextEncoder` still gives U+FFFD | `index` lengths, `core.quotePath = false`, 7–11, `indentHeuristic`, driver `algorithm` |

- No signature or option changes. Text that moves toward `git diff` is a plain `fix(diff):` (D-6), and a path
  with a control character no longer throws.
- Breaking (D-3): parts 1, 9, 13 and 15, because returning commands start to throw on a bad key or pattern.
- `abbreviateOid`, `mergeLabels` and the label signatures reach no `package.json` export. `reports/api.json` is
  regenerated.
- Size: the browser bundle gains about 4.6 kB gzip (2.5 of it for the headings). The local build is 393.4 kB under a
  cap of 394, so the cap is raised in a `chore(size):` commit.

## Decisions

| Choice | Settled by |
|---|---|
| Every id written to disk has git's length; display stays with the caller | R-1489 |
| An invalid `core.abbrev` refuses in the eager gate; breaking | R-1490 |
| A fresh run abbreviates its whole todo first; `--continue` and `--skip` look up live | R-1491 |
| The patch file: `index` lengths, top-level files only, all eleven shapes; no ledger entry | R-1492, R-1494 |
| Patch ids over exact bytes, own commit; the three neighbour rows go with it | R-1493, D-5 |
| `diff.indentHeuristic` and `diff.<d>.algorithm` in the patch file | D-11 |
| Their refusals, and `core.quotePath`'s | D-8, R-1288 |
| `range-diff` keeps the default heading rule | R-281 |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Origin of the built-in table. tsgit is MIT; `userdiff.c` is GPL-2.0 | **A.** Write it from the rule table above; the implementer opens neither `userdiff.c` nor the prototype, and git's answers check it. **B.** Copy git's strings, with a GPL notice on the file. **C.** No table: configured drivers only | A | B puts GPL text in an MIT bundle. C contradicts R-1494. Limits of A: this document's author read `userdiff.c`, and simple rules have few spellings, so it is a separation, not a proven clean room. This is not legal advice. JGit ships 5 of the 28 under BSD-3, in near-identical text, so it settles nothing |
| 2 | Divergences the pins met outside the patch file: (a) `blame` ignores `diff.indentHeuristic = false`; (b) `diff.default.binary` ignored by numstat and rename scoring (ledger 32.59) and an empty `[diff "x"]` section (32.56); (c) `rebase` with a bad `diff.algorithm` leaves another state (the plain form of 32.101) | **A.** Fold a, b and c. **B.** Fold a and b, keep c in the ledger. **C.** Fold none | B | a and b sit in functions parts 11 and 15 change (D-5): about 60 and 90 lines. c is the merge-config read before the first pick, a seam nothing here edits; its size is not known. D-11 read strictly asks for A |

```
(a) base x,,f {,a,}   second commit adds "f {,b,},(blank)" above it   diff.indentHeuristic = false
    git blame     1 1 1 2 2 2 2 1 1        tsgit blame   1 1 2 2 2 2 1 1 1
```

## Test strategy

Interop rows, written red first. `core.abbrev` ∈ {12, `no`, 4 with a colliding blob, unset with 16384
packed objects} for each consumer (D-10):

| File (`test/integration/`) | Rows |
|---|---|
| `conflict-marker-size-and-labels-interop.test.ts` | merge (diff3 base), cherry-pick, revert, rebase, driver `%S %X %Y`: bytes and `AUTO_MERGE`; criss-cross nested label; 16383 objects as the lower bound |
| `stash-interop.test.ts` | the three commit ids and the reflog; an index tree sharing HEAD's prefix under 4; `stash apply` unchanged |
| `rebase-todo-backup-interop.test.ts`, `rebase-merges-interop.test.ts` | the header per setting; a recreated merge that conflicts |
| `cherry-pick-interop.test.ts`, `rebase-interop.test.ts` | the run's own blob collides with a later pick (last, middle, range) |
| new `core-abbrev-config-interop.test.ts` | `core.abbrev` = `2`, `abc`, valueless; `core.quotePath`, `diff.suppressBlankEmpty`, `diff.indentHeuristic` = `maybe` × one command per class: both refuse, nothing written; two bad keys in both orders |
| new `rebase-patch-id-interop.test.ts` | every row of the patch-id table × plain, interactive default todo, `-r` |
| new `rebase-patch-file-interop.test.ts` | `index` lengths × conflict, interactive conflict, `edit`, squash, fixup, empty pick; every row of the shape, config, verdict, ignore and refusal-state tables |
| new `rebase-patch-headings-interop.test.ts` | one row per built-in driver with the sample above and a line it must skip; `perl` × 3, `golang` `type`; configured: `!`, group 1 absent, two lines, `funcname`, override of a built-in, last of two, 80-byte cut, invalid, negated last |

Fixtures: one seed per file, copied per row; a `fast-import` helper in `interop-helpers.ts` adds N tiny blobs.
Names that are not UTF-8 run on Linux only: macOS cannot hold them, and they are not pinned yet.

| Unit suite | Change |
|---|---|
| `domain/diff/patch-serializer.test.ts` | one row per block kind with uneven id lengths, the zero id included; the `renderPatch` rows of shapes 1–6 move |
| `domain/diff/hunk-heading.test.ts` (from `range-diff/funcname.test.ts`), `builtin-headings.test.ts` | default rule, cut, Latin-1; per driver one line per alternative and per skip word |
| `domain/regex/extended-regex.test.ts` | span rows taken from the `compat/regex` oracle, GNU escapes and an empty repeated group included |
| `application/commands/rebase.test.ts:407` | the test that pins the false recursion flips; a clean interactive pick reads no blob |
| `application/primitives/patch-id.test.ts` | one row per patch-id row |
| `merge-labels`, `virtual-merge-base:132`, `abbreviate-object-id`, `config-read`, `repo-state`, `diff-config-gate`, `cherry-pick`, `revert`, `stash`, `replay-sequence` | the new signatures, finders and one row under `core.abbrev = 12` |

Properties: the 7-character style equals `renderPatch`; `unquoteCStyle` reads back `quoteCStyle`; a span found
is inside the subject, and exists exactly when `compileExtendedRegex` matches; `basicToExtended` keeps a pattern
without special characters.

Docs: `docs/use/commands/{cherry-pick,revert,rebase,merge,stash}.md`, `docs/use/primitives/internals.md`, the
ledger entries named above.

## Out of scope

- **`~/.gitconfig`**: `readConfig` reads the repository file only, for every key. **`config.worktree`**: ledger 32.62.
- **`attr.tree`**: not implemented for any attribute reader (ledger 31.9).
- **`post-commit` on cherry-pick and revert**: git fires it, tsgit does not; a hook gap.
- **Two gitlinks bumped apart**: tsgit has no gitlink conflict (`UNSUPPORTED_OPERATION`), so that stop writes no patch.
