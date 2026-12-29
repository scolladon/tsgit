# Design — ignore files with CRLF

> Brief: an ignore file whose lines end in CRLF ignores nothing, for `.gitignore`, `info/exclude` and `core.excludesFile` (backlog 32.126).
> Status: self-reviewed ×2

## Context

```
.gitignore '*.tmp\r\nbuild/\r\n'       untracked  a.tmp  build/x

git     '*.tmp\r' -> cut the CR -> '*.tmp'     a.tmp is ignored
tsgit   '*.tmp\r' -> kept        -> '*.tmp\r'   a.tmp is untracked, add --all commits it
```

One git function, `add_patterns_from_buffer`, reads the lines of every ignore file and of the sparse pattern file.
tsgit has three versions of it:

| Reader | Skips | Final CR | NUL | Trailing spaces |
|---|---|---|---|---|
| `parseGitignore` + `tokenizeIgnoreLine` (`src/domain/ignore/parse-gitignore.ts`) | empty, `#`, **any `\s` line** | **kept** | **kept** | cut |
| `parseNonCone` (`src/domain/sparse/parse-sparse-checkout.ts`) | the same, through `tokenizeIgnoreLine` | cut, own regex | **kept** | cut |
| `patternLines` (`src/domain/sparse/pattern-lines.ts`) + `beforeNul` (`src/domain/sparse/cone.ts`) | empty, `#` | cut, own regex | cut, in `cone.ts` only | cut |

Bold cells differ from git. `parseGitignore` has one caller, `parseEscaped` in
`src/application/primitives/internal/read-gitignore.ts`. It serves the three files and the blob of a skip-worktree
`.gitignore`, after the BOM is cut. So one fix reaches every consumer: `status`, `add`, `stash`, `isIgnored`, the overwrite
checks of `checkout` and `merge`, and the directory clean-up of `sparseCheckout`.

Rulings that bind: R-1041, R-1249 (the matcher resolves escapes), R-1250 (a rule reports its pattern as written), R-1475,
R-1551 (files are read by their bytes), R-1555 (cone grammar). Doctrine: D-5, D-6, D-10, D-11.

## Requirements

1. The four sources of ignore rules read a CRLF file as git reads it.
2. `isIgnored` reports the pattern and the line number `git check-ignore -v` prints, without the CR.
3. A line is read by git's whole rule, in git's order, by one function for the ignore files and the sparse pattern file.
4. A pattern whose text ends in a CR (`foo\r\r\n`) keeps that CR, whatever `core.ignorecase` is.
5. No other parser changes: `.gitattributes`, `.gitmodules` and config.

## Design

### Pinned matrix

git 2.56.1, macOS arm64, `mktemp` throwaways, isolated `HOME`, `GIT_*` scrubbed, `GIT_CONFIG_NOSYSTEM=1`. **main** is
7ce62268. "L2 `foo`" is the line and the pattern of `check-ignore -v` or of `isIgnored`; `-` is "not ignored".

**L, one line of an ignore file.** Every row was run on `.gitignore`, `info/exclude`, `core.excludesFile` and the
skip-worktree `.gitignore` of the index. The four agree.

| Row | File | Path asked | git | main |
|---|---|---|---|---|
| L1 | `foo\r\n` | `foo` | L1 `foo` | - |
| | | `foo\r` (the name ends in CR) | - | **L1 `foo\r`** |
| L2 | `foo  \r\n` | `foo` | L1 `foo` | - |
| L3 | `foo\ \r\n` | `foo ` | L1 `foo\ ` | - |
| L4 | `foo\r  \n` (spaces after the CR) | `foo\r` | L1 `foo\r` | same |
| L5 | `foo\r\r\n` | `foo\r` | L1 `foo\r` | - |
| | | `foo\r\r` | - | **L1 `foo\r\r`** |
| L6 | `foo\` CR LF (escaped CR) | `foo`, `foo\r`, `foo\` | -, -, - | -, **L1**, - |
| L7 | `foo\` CR CR LF | `foo\r` | L1 `foo\` CR | - |
| L8 | `bar\nfoo\r`, no final LF | `foo` | L2 `foo` | - |
| L9 | `fo\ro\n` | `fo\ro` | L1 `fo\ro` | same |
| L10 | `foo\rbar\r`, no LF at all | `foo`, `foo\rbar` | -, L1 `foo\rbar` | -, - |
| L11 | `dir/\r\n` | `dir` | L1 `dir/` | - |
| L12 | `*\r\n!foo\r\n` | `foo`, `bar` | negated by L2 `!foo`, L1 `*` | -, - |
| L13 | `/foo\r\n` | `foo`, `dir/foo` | L1 `/foo`, - | -, - |
| L14 | `#foo\r\n` | `#foo` | - | same |
| L15 | `\r\n\r\nfoo\r\n` | `foo` | L3 `foo` | - |
| L16 | BOM, `foo\r\n` | `foo` | L1 `foo` | - |
| L17 | `foo[\r]\n`, `foo?\n` | `foo\r` | L1 | same |
| L18 | `foo\t\r\n` | `foo\t` | L1 `foo\t` | - |
| L19 | `\t\n`, `\v\n`, `\f\n`, U+00A0, U+2028, `\r \n`, `\r\r\n` | the file of that name | L1, that text | - |
| L20 | `foo\0x\n`, `foo\0x\r\n`, `foo \0x\n` | `foo` | L1 `foo` | - |
| L21 | `foo\r\0x\r\n` | `foo\r` | L1 `foo\r` | - |

**E, the empty pattern.** A line that holds only a CR, only spaces, or a NUL first leaves an empty pattern. It matches a path whose
last component is empty: the root of the work tree, which `check-ignore .` asks about, and any path asked with a final slash.
It matches no entry of a walk and overrides nothing for one.

| Row | File | `.` in git | `.` in main | another path |
|---|---|---|---|---|
| E1 | `\r\n`, `  \n`, `  \r\n`, `\0#\n` | L1, empty text | - | `dir/`, `dir/sub/`, `dir/.`: L1, empty text; `dir`, `dir/sub`, `foo`: - |
| E2 | `*\r\n\r\n` | L2, empty text | - | `foo` and `dir/` stay L1 `*` |
| E3 | `*\r\n!\r\n` | negated by L2 `!` | - | `foo` and `dir/` stay L1 `*` |

On the index source git answers nothing for `.`, because without `--no-index` it skips a pathspec that covers a tracked path. The E rows
are therefore compared on the three files only.

**C, what the user sees.** `.gitignore` (`*.tmp`, `build/`) is committed with LF, `core.autocrlf = true`, and `git checkout -- .gitignore`
writes it with CRLF. `a.tmp` and `build/x` are on disk, and branch `occ` tracks `a.tmp`.

| Row | Call | git | main |
|---|---|---|---|
| C1 | `status` | clean | `untracked: ['a.tmp', 'build/x']` |
| C2 | `add` all | index unchanged | **both files staged** |
| C3 | `add a.tmp` | exit 1, listed as ignored | staged, `ignored: []` |
| C4 | `stash push -u` | nothing to stash | **stash made, both files off the disk** |
| C5 | `checkout occ` | switches | `CHECKOUT_OVERWRITE_DIRTY` |
| C6 | `merge occ` | fast-forward | `WORKING_TREE_DIRTY` |
| C7 | `sparse-checkout set --cone d`, ignored `e/a.tmp` | `e/` removed | `e/` kept |
| C8 | tsgit's own `checkout` writes `.gitignore`, then `status` | clean | `untracked: ['a.tmp']` |
| C9 | `info/exclude` `a.tmp\r\n`, an untracked file named `a.tmp\r`, `checkout` of a branch that tracks it | refused, the file is kept | **overwrites the user's file** |

`rm` reads no ignore rule, and tsgit has no `clean`.

**S, the sparse pattern file, non-cone.** `H` stands for `/*\n!/*/\n`. The disk after `reapply`.

| Row | File | git | main |
|---|---|---|---|
| S1 | `H` in CRLF, `/d/\r\n` | `d/f t` | same |
| S2 | `H`, `/d/\0x\n`; also `/d/ \0 \r\n` | `d/f t` | **`t`: `d/f` removed** |
| S3 | `H`, `\t\n`, a tracked directory named TAB | that directory and `t` | **`t` only** |
| S4 | `x\r\r\n`, tracked `x/f` and `x\r/f`, `core.ignorecase = false` | `x\r/f` | same |
| S5 | the same, `core.ignorecase = true` | `x\r/f` | **`x/f`, the other directory** |
| S6 | a comment of 300 bytes, then `H`, `/d/\n` | `d/f t` | `INVALID_OPTION`, over 256 bytes |
| S7 | `H`, `/d/`, 300 spaces, CRLF | `d/f t` | `INVALID_OPTION`, over 256 bytes |
| S8 | S2's file, `list`, then `add e` | the text without the NUL and what follows | the NUL is kept, in the result and in the file |

S5: `buildSparseMatcher` joins the kept patterns and parses them again to fold their case, which cuts a second CR.

**N, neighbours.** Already right on main with CRLF, and their code is not touched: `.gitattributes` (`*.x text eol=lf\r\n`),
`[core]\r\n\texcludesFile = …\r\n` in config. `.gitmodules` goes through the config tokenizer.

### Shape

```
                       patternOfLine(line)                 the one line rule
                      /                  \
parseGitignore (keeps line numbers)    patternLines(text)
                      |                  |        \
                      |            compileRules   parseCone, list, add
                      \                  /
                 tokenizeIgnorePattern(pattern)            '!'  '/'  anchoring
```

`src/domain/ignore/parse-gitignore.ts`:

```ts
/**
 * What git's `add_patterns_from_buffer` keeps of one line of a pattern file, in
 * its order: nothing of an empty line or a `#` comment, else the text without its
 * final CR, cut at a NUL, then without its unescaped trailing spaces. The result
 * may be empty: that pattern matches a path whose last component is empty, the root
 * of the work tree or one asked with a final slash, and no entry of a walk.
 */
export const patternOfLine = (line: string): string | undefined => {
  if (line === '' || line.startsWith(COMMENT_MARK)) return undefined;
  const text = line.endsWith(CARRIAGE_RETURN) ? line.slice(0, -1) : line;
  return stripTrailingSpaces(beforeNul(text));
};

export const tokenizeIgnorePattern = (pattern: string): TokenizedIgnoreLine => /* today's body, from `negated` on */;
```

- `tokenizeIgnoreLine` becomes `tokenizeIgnorePattern`: it takes a kept pattern and always returns its parts. The new name makes a caller
  that still passes a raw line fail to compile. It is a domain function; no package entry point exports it.
- `parseGitignore(text, options)` keeps its signature. Its loop calls `patternOfLine`, skips `undefined`, and stores that text as `pattern`.
- `stripTrailingSpaces` is no longer exported. `beforeNul` moves here from `cone.ts`. The `/^\s*$/` test goes, with the suppression
  comment above it.

`src/domain/sparse/pattern-lines.ts`:

```ts
export const patternLines = (text: string): ReadonlyArray<string> =>
  text.split('\n').flatMap((line) => patternOfLine(line) ?? []);
```

`src/domain/sparse/parse-sparse-checkout.ts`: `parseNonCone(text, options)` becomes a function of the kept patterns.

```ts
const compileRules = (
  patterns: ReadonlyArray<string>,
  options: { readonly caseFold?: boolean } = {},
): ReadonlyArray<SparseRule>
```

- `parseSparseCheckout` calls `compileRules` with the patterns of `patternLines(text)` that are not empty. `buildSparseMatcher` calls `compileRules(sources, { caseFold: true })`
  and no longer joins and parses again (S5).
- The two caps keep their values and their error, and now judge the kept patterns (S6, S7). The sparse matcher is never asked
  about the root or a path with a final slash, so an empty pattern decides nothing there: it is not compiled, and a line of spaces stays out of the 2048 as on main.
  git does ask with a final slash, as for an untracked embedded repository that `add` meets; `add` here asks without it, on main too.
  `patternLines` still returns it, for `list`.
- `cone.ts`: `parseCone` passes each line of `patternLines` to `readConeLine` as it is.

`src/application/commands/sparse-checkout.ts` does not change: S8 follows from `patternLines`.

**Prototype.** The shape was run in the work tree, then removed. Every L, E, C and S row equals git. The sparse argument suite passes
with a NUL and five new shapes added without a cone (496 rows).

**Cost.** One pass per file read, none per path. On 200 lines the line rule takes about 8 µs, against about 16 µs on main, which trims each
line twice and runs a regular expression. No bench pair is needed (D-7, counter-case R-1416). The empty patterns now kept are one string
comparison each per path.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | Where the line rule lives | a: `patternOfLine` in the ignore parser, used by all three readers · b: a CR cut added to `parseGitignore` · c: the CR cut inside `tokenizeIgnoreLine` | a | b makes a third copy of the CR rule. c cuts a second CR for a caller that already cut one (L5). a removes two copies. Level: mechanics. Trade-off: line-rule-home -> one-function. Basis: PRINCIPLE(one home for one rule), PATTERN(src/domain/sparse/pattern-lines.ts). |
| 2 | The ledger row "ignore files, blank lines" | a: fold · b: leave in the ledger | a | Its locus is the function this change rewrites. L19's `\r \n` and `\r\r\n` lines cannot match git while the `\s` test stays. Level: story. Trade-off: met-again-ledger-row-in-edited-member -> fold. Basis: REFERENCE(L19, S3), R-1542, DOCTRINE(D-5), DOCTRINE(D-11). |
| 3 | The ledger row "ignore files, sparse patterns, NUL" | a: fold for both files · b: ignore files only · c: leave in the ledger | a | Both loci are edited, and the cone reader already has the cut. b keeps the half that removes files git keeps. Level: story. Trade-off: met-again-ledger-row-in-edited-member -> fold. Basis: REFERENCE(L20, L21, S2, S8), R-1542, DOCTRINE(D-2), DOCTRINE(D-11). |
| 4 | A line that leaves an empty pattern | a: keep it as a rule with an empty `pattern` · b: drop it | a | `isIgnored` on `.` shows the difference: git names that line. Level: story. Trade-off: empty-pattern -> as-git. Basis: REFERENCE(E1, E2, E3). |
| 5 | A sparse pattern that ends in CR, under `core.ignorecase` | a: compile the kept patterns again · b: leave in the ledger | a | The second parse is in the function this change rewrites, and it keeps the wrong directory. Level: story. Trade-off: divergence-in-edited-function -> fold. Basis: REFERENCE(S5), DOCTRINE(D-5). |
| 6 | What the 256-byte cap measures | a: the kept pattern · b: the raw line, comments included | a | git reads the file, and b needs a second pass over the raw lines. The cap itself stays. Level: story. Trade-off: pattern-cap-subject -> kept-pattern. Basis: REFERENCE(S6, S7), DOCTRINE(D-5). |
| 7 | The ledger row "sparse-checkout, non-cone arguments" | a: leave it, with its locus corrected · b: fold | a | The cause is that two calls in a command file read their own text back. This change does not edit that file, and no byte is lost: the files are clean ones of HEAD. Level: story. Trade-off: met-again-ledger-row-in-other-commands -> leave-in-ledger. Basis: R-1521, DOCTRINE(D-11, counter-case R-1521). |
| 8 | The breaking mark | a: `fix(ignore): …` · b: `fix(ignore)!: …` | a | Only verdicts and the text of `source.pattern` change. No signature moves, and no new kind of refusal exists. No file under the two sparse caps on main goes over them. In C9 `checkout` now gives the refusal it already has, because the verdict moved, as in the wildmatch fix. Level: contract. Trade-off: verdict-only-fix -> not-breaking. Basis: DOCTRINE(D-6), R-1257. |
| 9 | Where the interop rows go | a: one new file for the line matrix, and rows in the two existing harnesses for the commands · b: everything in a new file | a | The harnesses already hold the consumers and compare disk, index and stat data. b copies them. Level: mechanics. Trade-off: interop-rows-home -> existing-harness. Basis: DOCTRINE(D-10), PATTERN(test/integration/skip-worktree-gitignore-interop.test.ts). |

## Test strategy

| File | Rows |
|---|---|
| `test/unit/domain/ignore/parse-gitignore.test.ts` | `patternOfLine`: one row per step and per pair of steps (L1 to L8, L14, L18 to L21, E1). `parseGitignore`: line numbers over CRLF (L15), negation (L12), an empty pattern matches `''` and no name (E1). |
| the same file, rows that flip | Two inputs of spaces now give a rule with an empty pattern. The three `undefined` rows and the trailing-space row of `tokenizeIgnoreLine` move to `patternOfLine`, and so do the `stripTrailingSpaces` rows. |
| `parse-gitignore.properties.test.ts` | New: for lines with no final CR, the text joined by CRLF gives the same rules and line numbers as joined by LF. The trim property moves to `patternOfLine`. |
| `test/unit/domain/sparse/parse-sparse-checkout.test.ts` | S2, S3, S5 (both values of `ignoreCase`), S6, S7; 256 kept bytes plus a CR pass, 257 do not; 2048 patterns and a line of spaces pass. |
| `test/unit/domain/sparse/non-cone.test.ts`, `non-cone.properties.test.ts` | The renamed function; their `undefined` guards go. |
| `test/integration/crlf-ignore-file-interop.test.ts` (new) | The L rows on the four sources and the E rows on the three files, against `git check-ignore -v -n -z --stdin` (pattern and line). C8 and C9. Rows with a TAB or CR in a file name are skipped on Windows. |
| `test/integration/skip-worktree-gitignore-interop.test.ts` | One more state, `autocrlf`: `core.autocrlf = true`, then `other/.gitignore` is checked out again. It runs all eight commands of the harness (C1 to C6), and asserts that the file holds a CR. Its header names the state. |
| `test/integration/sparse-checkout-argument-checks-interop.test.ts` | `WITHOUT_CONE` takes the NUL shape back. New shapes: a TAB line, spaces then CR, a CR alone, a NUL first, a NUL after `/d`. One row for S5, one for C7 with a CRLF ignore file. |

The red check for the change: with the CR cut removed from `patternOfLine`, the `autocrlf` rows and L1 fail.

**Docs.**

- `docs/known-divergences.md`: the "blank lines" and "NUL" rows go. The "non-cone arguments" row stays; its locus becomes `nonConePatterns` and
  `extendedPatterns` alone, and it also covers a line that ends in two CRs.
- `docs/use/primitives/is-ignored.md`: `source.pattern` has no final CR; an empty pattern is the second kind of rule that matches `.`, and it matches a path asked with a final slash.
- `docs/use/commands/sparse-checkout.md`: how a line is read, and that the 256 bytes are those of the kept pattern.
- `docs/use/primitives/internals.md`: the ignore readers' paragraph names the line rule.
- `reports/api.json` is generated again, for the renamed domain function.

Commit: `fix(ignore): read the lines of an ignore file as git does, CRLF included`.

## Out of scope

- **Arguments of non-cone `set` and `add`** (row 7): they stay in the ledger.
- **The 256-byte and 2048-pattern caps**: tsgit's own limits, unchanged in value.
- **`.gitattributes`, `.gitmodules`, config**: right on main with CRLF (N).
