# Plan — ignore files with CRLF

> Source: design doc `docs/design/ignore-files-crlf.md` · Rulings R-1571, R-1572, R-1573, R-1574, R-1575, R-1576, R-1577, R-1578, R-1579
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.

```
before   parseGitignore ── tokenizeIgnoreLine(raw) ── parseNonCone     patternLines + beforeNul (cone)
                three rules for one git function

Part 1   patternOfLine(line) + tokenizeIgnorePattern(pattern)          parseGitignore uses them
Part 2   patternLines uses patternOfLine; compileRules, parseCone      the sparse file uses them
Part 3   tokenizeIgnoreLine goes, stripTrailingSpaces is private       one rule is left
Part 4   docs and ledger
```

## Why four parts

- A part may edit six files. The change edits eighteen. The old tokenizer has callers in both readers and in three test files, so the rename and the
  behaviour it carries do not fit in one part.
- The cut keeps every commit green: Part 1 adds the new functions beside `tokenizeIgnoreLine`, Part 2 moves the sparse reader off it, Part 3 removes
  it. Each interop file goes with the source it proves.
- Three files are edited in two parts, on purpose: the ignore parser and its unit test (Parts 1 and 3), and the ignore barrel (Parts 2 and 3).
- Part 4 is docs only, which the sizing rules allow alone.

## For every part

- Work from the worktree root. Never switch branch, restore, stash, reset or clean: another agent may share the tree. Commit your own files only.
- Run `vitest`, `tsc` and typedoc under `nice -n 19`. `check:types` and `check:spelling` are cached by wireit: `rm -rf ./.wireit` before you trust
  a cached green of either. Never run `npm run validate`: the session does.
- Send any output that may pass 100 lines to a file and read the lines you need.
- The pre-commit hook runs biome and `vitest related` on the staged files. Let it run. Never `--no-verify`.
- Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')`, body in `// Arrange`, `// Act`, `// Assert`. `sut` is the function or object
  under test, never a call result bound from an inline async function: the test audit refuses `const sut = async (…) => …`, so name such a function at
  module level first. Error rows assert `.data`.
- No ruling, plan or backlog reference in source or test code. No new suppression comment of any kind.
- Probes that write git state run in a `mktemp -d` throwaway with `HOME` set inside it, every `GIT_*` unset and `GIT_CONFIG_NOSYSTEM=1`.
- The reference is git 2.56.1. The code and test blocks below were run together: all rows pass with the final code, and each RED entry was seen to
  fail for the reason written beside it, on the code its part starts from. Type them in; do not design them again.
- No new symbol is public. `patternOfLine` and `tokenizeIgnorePattern` are internal: no package entry point exports them. The one surface that moves
  is the generated API report, in Part 3.

## Part 1 — the line rule, in the ignore reader

### Context

Files:

- `src/domain/ignore/parse-gitignore.ts` — edit
- `test/unit/domain/ignore/parse-gitignore.test.ts` — edit
- `test/unit/domain/ignore/parse-gitignore.properties.test.ts` — edit
- `test/integration/crlf-ignore-file-interop.test.ts` — create
- `test/integration/skip-worktree-gitignore-interop.test.ts` — edit

What is wrong: git's `add_patterns_from_buffer` reads a line in this order: skip it when empty or when it starts with a hash mark, cut one final CR,
stop at a NUL, cut the unescaped trailing spaces. The parser keeps the CR and the NUL, and drops any line that matches `/^\s*$/`.

Current signatures in the parser module:

- `stripTrailingSpaces(line: string): string`, exported. Keep the export in this part: src/domain/sparse/pattern-lines.ts and
  src/domain/sparse/cone.ts import it until Part 2.
- `tokenizeIgnoreLine(rawLine: string): TokenizedIgnoreLine | undefined`, exported, also through the barrel src/domain/ignore/index.ts. Its one
  caller outside this module is `parseNonCone` in src/domain/sparse/parse-sparse-checkout.ts. Keep it in this part with the same behaviour.
- `parseGitignore(text: string, options?: { readonly caseFold?: boolean }): IgnoreRuleset`. The signature stays. Its one caller is `parseEscaped` in
  src/application/primitives/internal/read-gitignore.ts, which cuts the byte order mark first and serves the four sources: the .gitignore of the work
  tree, info/exclude, core.excludesFile, and the .gitignore blob of a skip-worktree entry.
- `IgnoreRule.pattern` is what `isIgnored` reports as `source.pattern`.

New symbols, both internal: `patternOfLine(line: string): string | undefined` and `tokenizeIgnorePattern(pattern: string): TokenizedIgnoreLine`.
Do not add them to the barrel here; Part 2 adds the second one.

Constants `SPACE` and `BACKSLASH` are there; add `COMMENT_MARK`, `CARRIAGE_RETURN` and `NUL` beside them. A function named `beforeNul` exists in
src/domain/sparse/cone.ts; this part adds the new one here, Part 2 removes the old one there.

The empty pattern: a line of one CR, of spaces, or with a NUL first gives a rule whose `pattern` is empty. `compileGlob('')` matches the empty path
alone, which is the root of the work tree (`isIgnored` on a dot). No matcher change is needed.

Unit rows that flip, six, by title in the parser's unit test:

| # | Row | Becomes |
|---|---|---|
| 1 | parseGitignore > Given input containing no effective rule > When parsed > Then a blank-only line yields zero rules | one rule, empty pattern, line 2 |
| 2 | same describe > Then a line that becomes empty after trailing-space strip yields zero rules | one rule, empty pattern, line 1 |
| 3 | tokenizeIgnoreLine > Given a line with no effective pattern > When tokenized > Then an empty line yields undefined | a `patternOfLine` row |
| 4 | same describe > Then a whitespace-only line yields undefined | a `patternOfLine` row, now the empty string |
| 5 | same describe > Then a comment line yields undefined | a `patternOfLine` row |
| 6 | tokenizeIgnoreLine > Given a trailing-space pattern > When tokenized > Then the trailing space is stripped | a `patternOfLine` row |

Rows 1 and 2 flip in this part. Rows 3 to 6 stay on `tokenizeIgnoreLine` until Part 3 removes it; their `patternOfLine` twins are written here.
All nine rows of the `stripTrailingSpaces` describe move to `patternOfLine`, and that describe goes.

Interop helpers, all exported by test/integration/interop-helpers.ts: `runGit(args, { input?, env? }): string`, `git(dir, ...args): string`,
`tryRunGitWithExit(args, { input?, env? }): { stdout, stderr, exitCode }`, `hashBlob(dir, content): string` (writes the blob),
`makePeerPair(slug): Promise<{ peer, ours, dispose }>`, `initBothRepos(peer, ours, branch?)`, `GIT_AVAILABLE`. Each git call has a clean `GIT_*`
environment and its own `HOME`. `POSIX` comes from test/integration/merge-twin-fixtures.ts.

git facts the new interop file relies on:

- `git check-ignore -v -n -z --stdin` prints source, line, pattern and path, each ended by a NUL; the first three are empty when no rule matches. A
  negated rule is printed too, with its exclamation mark, so the helper reads it as not ignored.
- Never pass `--no-index`: git then ignores the index source. On the index source git answers nothing for a dot, because the root covers a tracked
  path, so the root rows run on three sources.
- The skip-worktree .gitignore is planted with `hash-object -w --stdin` then `update-index --add --cacheinfo`, so no line end conversion runs.

The skip-worktree harness, its parts to change: the `StateName` union, the `STATES` array of `GitignoreState { name, rules, prepare }`, the header
comment, and the one test body. `GITIGNORE` is other/.gitignore, committed as `*.tmp` then LF. `gitDated(dir, ...args)`, `rmSync`, `join` and
`readIfFile(dir, name)` are in the file. `ROWS` crosses each state with the eight commands of `COMMANDS`, so one state adds eight rows; `rules: true`
gives them the expectations of the plain state.

### TDD steps

**Cycle 1 — `patternOfLine`.**

RED, unit, describe `patternOfLine`, 39 rows in three tables. They fail with `TypeError: sut is not a function`: the module does not export it. Import
it, delete the `stripTrailingSpaces` describe and its import, and add above the first describe:

```ts
const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
```

```ts
describe('patternOfLine', () => {
  describe('Given a line git skips', () => {
    describe('When read', () => {
      it.each([
        { line: '', label: 'an empty line' },
        { line: '#', label: 'a comment mark alone' },
        { line: '#foo', label: 'a comment' },
        { line: '#foo\r', label: 'a comment in CRLF' },
      ])('Then $label gives no pattern', ({ line }) => {
        // Arrange
        const sut = patternOfLine;

        // Act
        const result = sut(line);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a line git keeps', () => {
    describe('When read', () => {
      it.each([
        { label: 'a line with nothing to cut', line: 'plain', expected: 'plain' },
        { label: 'an escaped comment mark', line: '\\#x', expected: '\\#x' },
        { label: 'a comment mark after a space', line: ' #x', expected: ' #x' },
        { label: 'a final CR', line: 'foo\r', expected: 'foo' },
        { label: 'two final CRs', line: 'foo\r\r', expected: 'foo\r' },
        { label: 'an inner CR', line: 'fo\ro', expected: 'fo\ro' },
        { label: 'an escaped final CR', line: 'foo\\\r', expected: 'foo\\' },
        { label: 'an escaped CR, then a final one', line: 'foo\\\r\r', expected: 'foo\\\r' },
        { label: 'spaces before a final CR', line: 'foo  \r', expected: 'foo' },
        { label: 'spaces after a CR', line: 'foo\r  ', expected: 'foo\r' },
        { label: 'an escaped space before a final CR', line: 'foo\\ \r', expected: 'foo\\ ' },
        { label: 'a tab before a final CR', line: 'foo\t\r', expected: 'foo\t' },
        { label: 'a text after a NUL', line: 'foo\0x', expected: 'foo' },
        { label: 'a text after the first of two NULs', line: 'foo\0a\0b', expected: 'foo' },
        { label: 'a text after a NUL, then a final CR', line: 'foo\0x\r', expected: 'foo' },
        { label: 'spaces before a NUL', line: 'foo \0x', expected: 'foo' },
        { label: 'a CR before a NUL', line: 'foo\r\0x\r', expected: 'foo\r' },
        { label: 'plain trailing spaces', line: 'foo  ', expected: 'foo' },
        { label: 'an escaped space', line: 'bar\\ ', expected: 'bar\\ ' },
        { label: 'an escaped space, then spaces', line: 'bar\\   ', expected: 'bar\\ ' },
        { label: 'an escaped backslash, then spaces', line: 'esc\\\\  ', expected: 'esc\\\\' },
        { label: 'inner spaces', line: 'a b ', expected: 'a b' },
        { label: 'a final lone backslash after spaces', line: 'a  \\', expected: 'a  \\' },
        { label: 'a final lone backslash after one space', line: 'x \\', expected: 'x \\' },
      ])('Then $label is read as git reads it', ({ line, expected }) => {
        // Arrange
        const sut = patternOfLine;

        // Act
        const result = sut(line);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a line of blanks', () => {
    describe('When read', () => {
      it.each([
        { label: 'a tab', line: '\t', expected: '\t' },
        { label: 'a vertical tab', line: '\v', expected: '\v' },
        { label: 'a form feed', line: '\f', expected: '\f' },
        { label: 'a no-break space', line: NO_BREAK_SPACE, expected: NO_BREAK_SPACE },
        { label: 'a line separator', line: LINE_SEPARATOR, expected: LINE_SEPARATOR },
        { label: 'a CR, then a space', line: '\r ', expected: '\r' },
        { label: 'two CRs', line: '\r\r', expected: '\r' },
        { label: 'one CR', line: '\r', expected: '' },
        { label: 'spaces', line: '   ', expected: '' },
        { label: 'spaces, then a CR', line: '  \r', expected: '' },
        { label: 'a NUL, then a comment mark', line: '\0#', expected: '' },
      ])('Then $label gives the pattern git keeps, empty or not', ({ line, expected }) => {
        // Arrange
        const sut = patternOfLine;

        // Act
        const result = sut(line);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
```

RED, property: replace the last describe of the properties file (the trim property on `stripTrailingSpaces`) by this one, and swap the import. It fails
on its first run with `TypeError: sut is not a function`.

```ts
  describe('Given an arbitrary line of spaces, backslashes and letters', () => {
    describe('When read', () => {
      it('Then the pattern is a prefix, only spaces are removed and a second read is a no-op', () => {
        // Arrange
        const sut = patternOfLine;
        const arbLine = fc
          .array(fc.constantFrom(' ', '\\', 'a'), { minLength: 1, maxLength: 12 })
          .map((chars) => chars.join(''));

        // Act + Assert
        fc.assert(
          fc.property(arbLine, (line) => {
            const result = sut(line) as string;
            expect(line.startsWith(result)).toBe(true);
            expect(line.slice(result.length).replaceAll(' ', '')).toBe('');
            expect(sut(result) ?? '').toBe(result);
          }),
          { numRuns: 200 },
        );
      });
    });
  });
```

GREEN: add the three constants (`'#'`, `'\r'`, `'\0'`) and, after `stripTrailingSpaces`:

```ts
/** The text a C string holds: what stands before its first NUL. */
const beforeNul = (text: string): string => {
  const end = text.indexOf(NUL);
  return end === -1 ? text : text.slice(0, end);
};

/**
 * What git's `add_patterns_from_buffer` keeps of one line of a pattern file, in
 * its order: nothing of an empty line or a `#` comment, else the text without its
 * final CR, cut at a NUL, then without its unescaped trailing spaces. The result
 * may be empty: that pattern matches the root of the work tree alone.
 */
export const patternOfLine = (line: string): string | undefined => {
  if (line === '' || line.startsWith(COMMENT_MARK)) return undefined;
  const text = line.endsWith(CARRIAGE_RETURN) ? line.slice(0, -1) : line;
  return stripTrailingSpaces(beforeNul(text));
};
```

**Cycle 2 — `tokenizeIgnorePattern`.**

RED, unit: rename the describe `tokenizeIgnoreLine` to `tokenizeIgnorePattern` for these eight `it` blocks and call the new function in them: plain
pattern, exclamation mark, leading slash, middle slash, trailing slash, escaped pattern, escaped body (four rows), negated directory-only anchored
pattern. `result?.` becomes `result.`, since the result is never undefined. They fail with `TypeError: … is not a function`. Keep a second describe
`tokenizeIgnoreLine` that holds the three undefined rows and the trailing-space row (flip rows 3 to 6) unchanged.

GREEN: move the body of `tokenizeIgnoreLine`, from `negated` on, into the new function. The comment line above `anchored` is in the code today: move
it with its line, byte for byte.

```ts
/** Decompose a pattern, as `patternOfLine` keeps it, into its semantic parts. */
export const tokenizeIgnorePattern = (pattern: string): TokenizedIgnoreLine => {
  const negated = pattern.startsWith('!');
  const afterNegation = negated ? pattern.slice(1) : pattern;
  const directoryOnly = afterNegation.endsWith('/');
  const withoutTrailingSlash = directoryOnly ? afterNegation.slice(0, -1) : afterNegation;
  // Stryker disable next-line MethodExpression: equivalent — any string that startsWith '/' (or endsWith '/') necessarily also includes '/', so the left operand can never change the `||` result; it collapses to `includes('/')`.
  const anchored = withoutTrailingSlash.startsWith('/') || withoutTrailingSlash.includes('/');
  const stripped = withoutTrailingSlash.startsWith('/')
    ? withoutTrailingSlash.slice(1)
    : withoutTrailingSlash;
  return {
    negated,
    anchored,
    directoryOnly,
    cleanPattern: stripped,
  };
};
```

`tokenizeIgnoreLine` keeps its doc comment, its three guards and the comment above the first guard, and ends with:

```ts
  return tokenizeIgnorePattern(stripTrailingSpaces(rawLine));
```

GUARD: the four rows left on `tokenizeIgnoreLine`, and test/unit/domain/sparse as it stands. They pass because the old function has the same behaviour.

**Cycle 3 — `parseGitignore`, from the outside in.** Write the tests of this cycle first, all of them, then the one GREEN.

RED, interop, the new file. On the code of this step 131 of its 174 rows fail:

- 27 of the 37 `LINE_ROWS`, on each of the four sources. The CR or the NUL is still in the pattern, or the line of blanks is dropped, so `isIgnored`
  gives no rule, or a rule with the CR for the three rows asked about a name that must not match.
- 7 of the 8 `ROOT_ROWS`, on each of the three sources. The line is dropped or keeps its CR, so the root has no rule, or `foo` has none.
- The core.autocrlf row: `status` lists `a.tmp` as untracked, because the file tsgit wrote holds a CR.
- The checkout row: tsgit takes `a.tmp` CR for ignored and overwrites the user's file, so it does not refuse.

GUARD, interop, the other 43 rows. They pass already, because no final CR takes part in the answer, or because the wrong pattern matches nothing
either: a CR before trailing spaces stays · an escaped final CR is cut, plain name · an escaped final CR is cut, name in backslash · an inner CR
stays · a CR ends no line, second name · a negation is read in CRLF · an anchored pattern matches nowhere else · a comment is skipped · a set holds a
CR · a question mark matches a CR (four sources each) · an empty negation wins at the root (three sources).

```ts
/**
 * Cross-tool interop — how a line of an ignore file is read: the final CR, a NUL, blanks and
 * trailing spaces, in the four places git reads ignore rules from. The verdict, the line number
 * and the pattern are compared with live `git check-ignore -v` and with the pinned answer.
 *
 * @proves
 *   surface:        isIgnored, status, checkout
 *   bucket:         cross-tool-interop
 *   unique:         a line of an ignore file that ends in CRLF, holds a NUL or holds only blanks is read as git reads it, in every ignore source
 *   interopSurface: isIgnored
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import type { FilePath } from '../../src/domain/objects/object-id.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  hashBlob,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';

const GITIGNORE = '.gitignore';
const DIRECTORY = 'dir';
const ROOT = '.';
const LAST_CONTROL_CHARACTER = '\x1f';
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);
const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);

/** The rule that ignores a path; `undefined` when no rule does. */
interface Rule {
  readonly line: number;
  readonly pattern: string;
}

interface LineRow {
  readonly title: string;
  readonly text: string;
  readonly path: string;
  readonly rule: Rule | undefined;
}

const row = (title: string, text: string, asked: string, rule?: readonly [number, string]) => ({
  title,
  text,
  path: asked,
  rule: rule === undefined ? undefined : { line: rule[0], pattern: rule[1] },
});

/** The file that a line made only of `blank` names. */
const blankRow = (title: string, line: string, blank: string): LineRow =>
  row(title, `${line}\n`, blank, [1, blank]);

const LINE_ROWS: ReadonlyArray<LineRow> = [
  row('a final CR is cut', 'foo\r\n', 'foo', [1, 'foo']),
  row('a cut CR is not of the pattern', 'foo\r\n', 'foo\r'),
  row('the spaces before a final CR are cut', 'foo  \r\n', 'foo', [1, 'foo']),
  row('an escaped space before a final CR stays', 'foo\\ \r\n', 'foo ', [1, 'foo\\ ']),
  row('a CR before trailing spaces stays', 'foo\r  \n', 'foo\r', [1, 'foo\r']),
  row('one CR of two is cut', 'foo\r\r\n', 'foo\r', [1, 'foo\r']),
  row('two CRs are not both kept', 'foo\r\r\n', 'foo\r\r'),
  row('an escaped final CR is cut, plain name', 'foo\\\r\n', 'foo'),
  row('an escaped final CR is cut, name in CR', 'foo\\\r\n', 'foo\r'),
  row('an escaped final CR is cut, name in backslash', 'foo\\\r\n', 'foo\\'),
  row('an escaped CR before a final one stays', 'foo\\\r\r\n', 'foo\r', [1, 'foo\\\r']),
  row('a final CR with no LF after it is cut', 'bar\nfoo\r', 'foo', [2, 'foo']),
  row('an inner CR stays', 'fo\ro\n', 'fo\ro', [1, 'fo\ro']),
  row('a CR ends no line, second name', 'foo\rbar\r', 'foo'),
  row('a CR ends no line, whole text', 'foo\rbar\r', 'foo\rbar', [1, 'foo\rbar']),
  row('a directory pattern keeps its slash last', 'dir/\r\n', DIRECTORY, [1, 'dir/']),
  row('a negation is read in CRLF', '*\r\n!foo\r\n', 'foo'),
  row('a wildcard before a negation is read in CRLF', '*\r\n!foo\r\n', 'bar', [1, '*']),
  row('an anchored pattern matches at the root', '/foo\r\n', 'foo', [1, '/foo']),
  row('an anchored pattern matches nowhere else', '/foo\r\n', 'dir/foo'),
  row('a comment is skipped', '#foo\r\n', '#foo'),
  row('a line of one CR keeps its number', '\r\n\r\nfoo\r\n', 'foo', [3, 'foo']),
  row('a byte order mark is cut', `${BYTE_ORDER_MARK}foo\r\n`, 'foo', [1, 'foo']),
  row('a set holds a CR', 'foo[\r]\n', 'foo\r', [1, 'foo[\r]']),
  row('a question mark matches a CR', 'foo?\n', 'foo\r', [1, 'foo?']),
  row('a tab before a final CR stays', 'foo\t\r\n', 'foo\t', [1, 'foo\t']),
  blankRow('a tab alone is a pattern', '\t', '\t'),
  blankRow('a vertical tab alone is a pattern', '\v', '\v'),
  blankRow('a form feed alone is a pattern', '\f', '\f'),
  blankRow('a no-break space alone is a pattern', NO_BREAK_SPACE, NO_BREAK_SPACE),
  blankRow('a line separator alone is a pattern', LINE_SEPARATOR, LINE_SEPARATOR),
  blankRow('a CR before a space is a pattern', '\r ', '\r'),
  blankRow('a CR before a final CR is a pattern', '\r\r', '\r'),
  row('a NUL ends the line', 'foo\0x\n', 'foo', [1, 'foo']),
  row('a NUL ends the line in CRLF', 'foo\0x\r\n', 'foo', [1, 'foo']),
  row('the spaces before a NUL are cut', 'foo \0x\n', 'foo', [1, 'foo']),
  row('a CR before a NUL stays', 'foo\r\0x\r\n', 'foo\r', [1, 'foo\r']),
];

/** The index is left out: git skips a path that covers a tracked one, and the root covers all. */
const ROOT_ROWS: ReadonlyArray<LineRow> = [
  row('a line of one CR matches the root', '\r\n', ROOT, [1, '']),
  row('a line of spaces matches the root', '  \n', ROOT, [1, '']),
  row('a line of spaces and a CR matches the root', '  \r\n', ROOT, [1, '']),
  row('a line that starts with a NUL matches the root', '\0#\n', ROOT, [1, '']),
  row('the last empty pattern wins at the root', '*\r\n\r\n', ROOT, [2, '']),
  row('an empty pattern matches no name', '*\r\n\r\n', 'foo', [1, '*']),
  row('an empty negation wins at the root', '*\r\n!\r\n', ROOT),
  row('an empty negation matches no name', '*\r\n!\r\n', 'foo', [1, '*']),
];

interface Source {
  readonly source: string;
  readonly rows: ReadonlyArray<LineRow>;
  readonly write: (repo: string, text: string) => void;
}

const excludesPathOf = (repo: string): string => path.join(repo, '.git', 'global-excludes');

const SOURCES: ReadonlyArray<Source> = [
  {
    source: '.gitignore',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => writeFileSync(path.join(repo, GITIGNORE), text),
  },
  {
    source: 'info/exclude',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => writeFileSync(path.join(repo, '.git', 'info', 'exclude'), text),
  },
  {
    source: 'core.excludesFile',
    rows: [...LINE_ROWS, ...ROOT_ROWS],
    write: (repo, text) => {
      writeFileSync(excludesPathOf(repo), text);
      git(repo, 'config', 'core.excludesFile', excludesPathOf(repo));
    },
  },
  {
    source: 'the index, for a skip-worktree .gitignore',
    rows: LINE_ROWS,
    write: (repo, text) => {
      const entry = `100644,${hashBlob(repo, text)},${GITIGNORE}`;
      git(repo, 'update-index', '--add', '--cacheinfo', entry);
      git(repo, 'update-index', '--skip-worktree', GITIGNORE);
    },
  },
];

/** Windows reads a backslash as a separator, and has no name with a control character or a final space. */
const isNameHere = (name: string): boolean =>
  POSIX ||
  !(name.endsWith(' ') || [...name].some((c) => c <= LAST_CONTROL_CHARACTER || c === '\\'));

/** `-v -n -z` prints the source, the line, the pattern and the path, each ended by a NUL. */
const gitRule = (repo: string, asked: string): Rule | undefined => {
  const { stdout } = tryRunGitWithExit(['-C', repo, 'check-ignore', '-v', '-n', '-z', '--stdin'], {
    input: `${asked}\0`,
  });
  const [file = '', line = '', pattern = ''] = stdout.split('\0');
  return file === '' || pattern.startsWith('!') ? undefined : { line: Number(line), pattern };
};

const tsgitRule = async (repo: Repository, asked: string): Promise<Rule | undefined> => {
  const isDirectory = asked === ROOT || asked === DIRECTORY;
  const [match] = await repo.primitives.isIgnored([{ path: asked as FilePath, isDirectory }]);
  const source = match?.source;
  return source === undefined ? undefined : { line: source.line, pattern: source.pattern };
};

const withRepository = async <T>(
  dir: string,
  act: (repo: Repository) => Promise<T>,
): Promise<T> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await act(repo);
  } finally {
    await repo.dispose();
  }
};

const checkoutOtherThenStatus = async (repo: Repository) => {
  await repo.checkout({ rev: 'other' });
  return repo.status();
};

const refusalOfCheckout = async (repo: Repository): Promise<unknown> => {
  try {
    await repo.checkout({ rev: 'other' });
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  return expect.unreachable('checkout did not refuse');
};

describe.skipIf(!GIT_AVAILABLE)('the lines of an ignore file, interop', () => {
  let root = '';
  const pairs: PeerPair[] = [];

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-interop-ignore-lines-')));
  });

  afterEach(async () => {
    await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe.each(SOURCES)('Given rules in $source', ({ rows, write }) => {
    let repo = '';

    beforeAll(async () => {
      repo = await mkdtemp(path.join(root, 'repo-'));
      runGit(['init', '-q', '-b', 'main', repo]);
      mkdirSync(path.join(repo, DIRECTORY));
      mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    });

    describe('When isIgnored is asked about a path', () => {
      it.each(rows.filter(({ path: asked }) => isNameHere(asked)))(
        'Then $title, as git check-ignore reports',
        async ({ text, path: asked, rule }) => {
          // Arrange
          write(repo, text);
          const sut = tsgitRule;

          // Act
          const result = await withRepository(repo, (opened) => sut(opened, asked));

          // Assert
          expect(gitRule(repo, asked)).toEqual(rule);
          expect(result).toEqual(rule);
        },
      );
    });
  });

  const makeTwins = async (prepare: (dir: string) => void): Promise<PeerPair> => {
    const pair = await makePeerPair('ignore-lines');
    pairs.push(pair);
    initBothRepos(pair.peer, pair.ours);
    for (const dir of [pair.peer, pair.ours]) prepare(dir);
    return pair;
  };

  const commitFile = (dir: string, name: string, text: string): void => {
    writeFileSync(path.join(dir, name), text);
    git(dir, 'add', '-f', '--', name);
    git(dir, 'commit', '-qm', name);
  };

  /** main holds `keep`; `other` holds one file more. */
  const seedOther = (dir: string, name: string, text: string): void => {
    commitFile(dir, 'keep', 'k\n');
    git(dir, 'checkout', '-q', '-b', 'other');
    commitFile(dir, name, text);
    git(dir, 'checkout', '-q', 'main');
  };

  describe('Given core.autocrlf and a branch that adds a .gitignore', () => {
    describe('When checkout writes that file and status runs', () => {
      it('Then the file holds CRs and still ignores what git ignores', async () => {
        // Arrange
        const { peer, ours } = await makeTwins((dir) => {
          seedOther(dir, GITIGNORE, '*.tmp\n');
          git(dir, 'config', 'core.autocrlf', 'true');
          writeFileSync(path.join(dir, 'a.tmp'), 'a\n');
        });
        const sut = checkoutOtherThenStatus;

        // Act
        const result = await withRepository(ours, sut);

        // Assert
        git(peer, 'checkout', '-q', 'other');
        expect(git(peer, 'status', '--porcelain', '-uall')).toBe('');
        expect(result.untracked).toEqual([]);
        for (const dir of [peer, ours]) {
          expect(readFileSync(path.join(dir, GITIGNORE), 'utf8')).toBe('*.tmp\r\n');
        }
      });
    });
  });

  describe.skipIf(!POSIX)('Given an untracked file whose name ends in a CR', () => {
    describe('When checkout brings that name and info/exclude names it without the CR', () => {
      it('Then the checkout is refused and the file is kept, as in git', async () => {
        // Arrange
        const name = 'a.tmp\r';
        const { peer, ours } = await makeTwins((dir) => {
          seedOther(dir, name, 'tracked\n');
          writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'a.tmp\r\n');
          writeFileSync(path.join(dir, name), 'mine\n');
        });
        const sut = refusalOfCheckout;

        // Act
        const result = await withRepository(ours, sut);

        // Assert
        expect(tryRunGitWithExit(['-C', peer, 'checkout', '-q', 'other']).exitCode).toBe(1);
        expect(result).toMatchObject({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: [name],
        });
        for (const dir of [peer, ours]) {
          expect(readFileSync(path.join(dir, name), 'utf8')).toBe('mine\n');
        }
      });
    });
  });
});
```

RED, interop, the state `autocrlf` of the skip-worktree harness, eight rows: status, check-ignore, add dir, add path, stash -u, checkout, ff merge,
conflicting merge. They fail because no rule of the CRLF file matches: the two files are listed, staged or stashed, and the two merges and the checkout
refuse. Add `| 'autocrlf'` to `StateName`, then above `STATES`:

```ts
/** git writes the file again under `core.autocrlf`, so each of its lines ends in CRLF. */
const checkedOutInCrlf = (dir: string): void => {
  gitDated(dir, 'config', 'core.autocrlf', 'true');
  rmSync(join(dir, GITIGNORE));
  gitDated(dir, 'checkout', '-q', '--', GITIGNORE);
};
```

then the last entry of `STATES`:

```ts
  { name: 'autocrlf', rules: true, prepare: checkedOutInCrlf },
```

then, in the test body, just before `if (state.name === 'flagged-absent')`:

```ts
        if (state.name === 'autocrlf') {
          for (const dir of [pair.peer, pair.ours]) {
            expect(readIfFile(dir, GITIGNORE)).toBe('*.tmp\r\n');
          }
        }
```

and end the first paragraph of the header comment with: One state has the file on disk with CRLF line ends, as git writes it under core.autocrlf: its
rules are the same.

RED, unit, two describes placed before `Given "build/"`. In `Given input containing no effective rule`, the two flipped rows go and one takes their
place: `{ input: '\n\n\n', label: 'empty lines yield zero rules' }`, a GUARD (an empty line is skipped before and after).

- The four rows of the empty pattern fail with `expected [] to match object [ { pattern: '' … } ]`; the NUL row has the pattern NUL and hash mark
  instead.
- The CRLF table fails: the first rule is `*` CR and four rules come out instead of five. The matcher row fails with `expected false to be true`.

```ts
  describe('Given a line that leaves an empty pattern', () => {
    describe('When parsed', () => {
      it.each([
        { input: '\n   \n\n', lineNumber: 2, label: 'a line of spaces between empty lines' },
        { input: '   \n', lineNumber: 1, label: 'a line of spaces' },
        { input: '\r\n', lineNumber: 1, label: 'a line of one CR' },
        { input: '\0#\n', lineNumber: 1, label: 'a line that starts with a NUL' },
      ])(
        'Then $label gives one rule that matches the root and no name',
        ({ input, lineNumber }) => {
          // Arrange
          const sut = parseGitignore;

          // Act
          const result = sut(input);

          // Assert
          expect(result).toMatchObject([
            { pattern: '', negated: false, directoryOnly: false, anchored: false, lineNumber },
          ]);
          expect(result[0]?.compiled.test('')).toBe(true);
          expect(result[0]?.compiled.test('foo')).toBe(false);
          expect(result[0]?.compiled.test(' ')).toBe(false);
        },
      );
    });
  });

  describe('Given a text whose lines end in CRLF', () => {
    describe('When parsed', () => {
      it('Then each rule has its source line number and no CR', () => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut('\r\n# note\r\n*\r\n!foo\r\nbuild/\r\n/a/b\r\n');

        // Assert
        expect(result).toMatchObject([
          { pattern: '', negated: false, directoryOnly: false, anchored: false, lineNumber: 1 },
          { pattern: '*', negated: false, directoryOnly: false, anchored: false, lineNumber: 3 },
          { pattern: '!foo', negated: true, directoryOnly: false, anchored: false, lineNumber: 4 },
          {
            pattern: 'build/',
            negated: false,
            directoryOnly: true,
            anchored: false,
            lineNumber: 5,
          },
          { pattern: '/a/b', negated: false, directoryOnly: false, anchored: true, lineNumber: 6 },
        ]);
      });

      it('Then the rule matches the name without the CR and not the name with it', () => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut('foo\r\n')[0]?.compiled;

        // Assert
        expect(result?.test('foo')).toBe(true);
        expect(result?.test('foo\r')).toBe(false);
      });
    });
  });
```

RED, property, before the trim property. It fails within a few runs: the CR is part of the patterns read from the CRLF text. The lines must not be
empty: an empty line in CRLF is an empty pattern, and in LF it is no line at all.

```ts
  describe('Given arbitrary non-empty lines that end in no CR', () => {
    describe('When joined by CRLF and by LF', () => {
      it('Then both texts give the same rules on the same lines', () => {
        // Arrange
        const sut = parseGitignore;
        const arbLine = fc
          .array(fc.constantFrom(' ', '\\', '\r', '\0', '\t', '#', '!', '/', '*', 'a'), {
            minLength: 1,
            maxLength: 8,
          })
          .map((chars) => chars.join(''))
          .filter((line) => !line.endsWith('\r'));
        const plain = (text: string) => sut(text).map(({ compiled: _compiled, ...rule }) => rule);

        // Act + Assert
        fc.assert(
          fc.property(fc.array(arbLine, { maxLength: 8 }), (lines) => {
            expect(plain(lines.join('\r\n'))).toEqual(plain(lines.join('\n')));
          }),
          { numRuns: 200 },
        );
      });
    });
  });
```

GREEN: `parseGitignore` uses the two functions.

```ts
export const parseGitignore = (
  text: string,
  options: { readonly caseFold?: boolean } = {},
): IgnoreRuleset => {
  const out: IgnoreRule[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const pattern = patternOfLine(lines[i] as string);
    if (pattern === undefined) continue;
    const { negated, anchored, directoryOnly, cleanPattern } = tokenizeIgnorePattern(pattern);
    out.push({
      pattern,
      negated,
      directoryOnly,
      anchored,
      lineNumber: i + 1,
      compiled: compileGlob(cleanPattern, { anchored, caseFold: options.caseFold === true }),
    });
  }
  return out;
};
```

REFACTOR: the doc of `IgnoreRule.pattern` becomes "The pattern git keeps of the line, escapes kept; empty for a line of spaces alone." In
`TokenizedIgnoreLine`, "line" becomes "pattern" in the type's comment and in that of `negated`. Then remove the CR cut from `patternOfLine` in your
editor for one run of the two interop files: the `autocrlf` rows and the first CRLF row must fail. Put it back before you go on; do not commit the
break.

Also run, as GUARD, the consumers with nothing to change: test/unit/application/primitives/is-ignored.test.ts and
test/unit/application/primitives/internal.

### Gate

```bash
rm -rf ./.wireit
nice -n 19 npx vitest run test/unit/domain/ignore/parse-gitignore.test.ts test/unit/domain/ignore/parse-gitignore.properties.test.ts test/unit/domain/sparse test/integration/crlf-ignore-file-interop.test.ts test/integration/skip-worktree-gitignore-interop.test.ts && nice -n 19 npm run check:types && ./node_modules/.bin/biome check src/domain/ignore/parse-gitignore.ts test/unit/domain/ignore/parse-gitignore.test.ts test/unit/domain/ignore/parse-gitignore.properties.test.ts test/integration/crlf-ignore-file-interop.test.ts test/integration/skip-worktree-gitignore-interop.test.ts && nice -n 19 npm run check:spelling
```

Then `node --experimental-strip-types tooling/audit-test-pyramid.ts` must not end with "audit gating failed".

### Commit

`fix(ignore): read the lines of an ignore file as git does, CRLF included`

## Part 2 — the same rule, in the sparse pattern file

### Context

Files:

- `src/domain/ignore/index.ts` — edit: export `tokenizeIgnorePattern` too, after `tokenizeIgnoreLine`
- `src/domain/sparse/pattern-lines.ts` — edit
- `src/domain/sparse/cone.ts` — edit
- `src/domain/sparse/parse-sparse-checkout.ts` — edit
- `test/unit/domain/sparse/parse-sparse-checkout.test.ts` — edit
- `test/integration/sparse-checkout-argument-checks-interop.test.ts` — edit

Part 1 landed `patternOfLine(line: string): string | undefined` and `tokenizeIgnorePattern(pattern: string): TokenizedIgnoreLine` in
src/domain/ignore/parse-gitignore.ts. The first reads one raw line as git does; it may return the empty string.

Current code:

- `patternLines(text: string): ReadonlyArray<string>` skips empty lines and comments, cuts a final CR and the trailing spaces, and keeps the NUL. Callers:
  `parseCone`, and `specToList` and `extendedPatterns` in src/application/commands/sparse-checkout.ts. That command file does not change: `list` and
  `add` get the NUL cut from this function.
- `beforeNul` in the cone module, used once, in `parseCone`: `readConeLine(draft, beforeNul(line))`. The `NUL` constant there stays: the argument check
  uses it. The import of `stripTrailingSpaces` goes.
- `parseNonCone(text, options?: { readonly caseFold?: boolean }): ReadonlyArray<SparseRule>`, private, called three times: twice in
  `parseSparseCheckout`, once in `buildSparseMatcher`, which joins the kept patterns and parses them again to fold their case.
- `compileSparseRule(tokenized, source, options)` in src/domain/sparse/non-cone.ts does not change. `source` is the kept pattern from now on.
- `MAX_SPARSE_PATTERN_BYTES` is 256 and `MAX_SPARSE_PATTERNS` is 2048. Both values and both errors stay:
  `{ code: 'INVALID_OPTION', option: 'patterns', reason: 'pattern exceeds max length 256 bytes' }` and `reason: 'pattern file exceeds max 2048 patterns'`.
  They now judge the kept patterns. An empty pattern is not compiled and does not count. The count is judged before the sizes, so a file with both
  faults names the count.

Not in this change: non-cone `set` and `add` still read back the text they write. Do not touch the command file, and leave `patternVerbsOf` as it is.

Pinned, non-cone, what is on disk after `reapply` (`H` is the root line then its negation):

| File | git | today |
|---|---|---|
| `H`, /d/ NUL `x` LF; also /d/, space, NUL, space, CR LF | d/f | nothing of d |
| `H`, TAB LF, with a tracked directory named TAB | that directory | not that directory |
| `x` CR CR LF, tracked x/f and x CR/f, core.ignorecase false | x CR/f | same |
| the same, core.ignorecase true | x CR/f | x/f, the other directory |
| a comment of 300 bytes, `H`, /d/ LF | d/f | INVALID_OPTION |
| `H`, /d/, 300 spaces, CR LF | d/f | INVALID_OPTION |

The interop file, 2402 lines, what to know: `TwinRow { label, states, git, tsgit, posixOnly? }`; `twins.run(row)` makes two copies of the seed, runs
git on one and tsgit on the other; `expectSameEnd(result)` compares config, pattern file, disk, index bits. Steps in the file: `trackedIn(name)`,
`git(...args)`, `patternFileOf(text)`, `write(repo, name, body)`. `REAPPLY` is the row base for `reapply`. `labelled(rows)` feeds `describe.each`.
`POSIX` is imported. The seed tracks d/x, d/y, d/deep/k, e/z, top and a .gitignore of `*.log`, and leaves an ignored e/keep.log. `OTHER_SHAPES` maps a
label to a pattern file; each entry runs four verbs in cone mode and three without a cone. `HEADER` is `H`.

### TDD steps

**Cycle 1 — the caps and the rules, unit.** Add under `path` in the unit test:

```ts
/** A pattern of `MAX_SPARSE_PATTERN_BYTES` bytes. */
const AT_LIMIT = `/${'a'.repeat(MAX_SPARSE_PATTERN_BYTES - 1)}`;
```

Before `Given exactly the maximum number of patterns`:

- RED: a long comment, long trailing spaces then a CR, a long text after a NUL. They throw `pattern exceeds max length 256 bytes`: the raw line is
  measured.
- RED: the maximum number of patterns beside lines that leave an empty one. It throws `pattern file exceeds max 2048 patterns`: the NUL line counts.
- GUARD: a pattern of the limit, then a CR (accepted), and one byte over the limit, then a CR (refused). The CR is cut before the measure today too.

```ts
  describe('Given a line over the byte limit whose pattern is within it', () => {
    describe('When parsed', () => {
      it.each([
        { label: 'a long comment', line: `#${'c'.repeat(300)}`, sources: [] },
        {
          label: 'long trailing spaces, then a CR',
          line: `/d/${' '.repeat(300)}\r`,
          sources: ['/d/'],
        },
        { label: 'a long text after a NUL', line: `/d/\0${'x'.repeat(300)}`, sources: ['/d/'] },
        { label: 'a pattern of the limit, then a CR', line: `${AT_LIMIT}\r`, sources: [AT_LIMIT] },
      ])('Then $label is accepted', ({ line, sources }) => {
        // Arrange
        const sut = parseSparseCheckout;

        // Act
        const result = sut(`${line}\n`, false);

        // Assert
        expect(result.spec).toMatchObject({
          mode: 'no-cone',
          rules: sources.map((source) => ({ source })),
        });
      });
    });
  });

  describe('Given a pattern one byte over the limit, then a CR', () => {
    describe('When parsed', () => {
      it('Then it throws INVALID_OPTION', () => {
        // Arrange
        const sut = parseSparseCheckout;

        // Act
        let caught: unknown;
        try {
          sut(`${AT_LIMIT}a\r\n`, false);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OPTION',
          option: 'patterns',
          reason: `pattern exceeds max length ${MAX_SPARSE_PATTERN_BYTES} bytes`,
        });
      });
    });
  });

  describe('Given the maximum number of patterns beside lines that leave an empty one', () => {
    describe('When parsed', () => {
      it('Then the empty patterns are not compiled and do not count', () => {
        // Arrange
        const sut = parseSparseCheckout;
        const reals = Array.from({ length: MAX_SPARSE_PATTERNS }, () => '/src/');

        // Act
        const result = sut(['   ', '\r', '\0x', ...reals].join('\n'), false);

        // Assert
        expect(result.spec.mode === 'no-cone' && result.spec.rules.map((r) => r.source)).toEqual(
          reals,
        );
      });
    });
  });
```

Before `Given buildSparseMatcher with ignoreCase`:

- RED: the two NUL rows, the tab row, and the two-CR row with ignoreCase true. All fail with `expected false to be true`: the NUL is in the pattern,
  the tab line is dropped, and the second parse cuts the second CR.
- GUARD: the two-CR row with ignoreCase false. One parse cuts one CR.

```ts
  describe('Given a non-cone line that holds a NUL', () => {
    describe('When directories are judged', () => {
      it.each([
        { label: 'the text before the NUL', text: '/*\n!/*/\n/d/\0x\n' },
        { label: 'that text without its trailing spaces', text: '/*\n!/*/\n/d/ \0 \r\n' },
      ])('Then the pattern is $label', ({ text }) => {
        // Arrange
        const { spec } = parseSparseCheckout(text, false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('d/f'))).toBe(true);
        expect(sut(path('e/f'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone line of one tab', () => {
    describe('When directories are judged', () => {
      it('Then the one named by a tab is in and another is not', () => {
        // Arrange
        const { spec } = parseSparseCheckout('/*\n!/*/\n\t\n', false);

        // Act
        const sut = buildSparseMatcher(spec);

        // Assert
        expect(sut(path('\t/f'))).toBe(true);
        expect(sut(path('d/f'))).toBe(false);
      });
    });
  });

  describe('Given a non-cone line that ends in two CRs', () => {
    describe.each([{ ignoreCase: false }, { ignoreCase: true }])(
      'When directories are judged with ignoreCase $ignoreCase',
      (options) => {
        it('Then the one whose name ends in a CR is in and the one without is not', () => {
          // Arrange
          const { spec } = parseSparseCheckout('x\r\r\n', false);

          // Act
          const sut = buildSparseMatcher(spec, options);

          // Assert
          expect(sut(path('x\r/f'))).toBe(true);
          expect(sut(path('x/f'))).toBe(false);
        });
      },
    );
  });
```

**Cycle 2 — beside git, interop.** Write these rows before the GREEN.

Five entries of `OTHER_SHAPES`, after `'negation alone'`:

```ts
  'tab line': `${HEADER}\t\n/d/\n`,
  'spaces then CR': `${HEADER}  \r\n/d/\n`,
  'CR alone': `${HEADER}\r\n/d/\n`,
  'NUL first': `${HEADER}\0x\n/d/\n`,
  'NUL no slash': `${HEADER}/d\0x\r\n`,
```

`WITHOUT_CONE` takes the NUL shape back; the comment above it and the destructuring go:

```ts
const WITHOUT_CONE = shapeCases(
  { ...CONE_SHAPES, ...OTHER_SHAPES },
  PATTERNS_START,
  patternVerbsOf,
);
```

- RED: `NUL first` and `NUL no slash`, in cone mode and in non-cone mode (four rows). In cone mode `list` gives the text with the NUL. In non-cone mode
  the file `add` writes keeps it.
- RED: `NUL`, in non-cone mode. `reapply` removes the directory git keeps.
- GUARD: `tab line`, `spaces then CR`, `CR alone`, in both modes (six rows). Nothing tracked is named by a blank, and `list` and `add` already read
  these lines as git does.

Rows of a directory named with a control character, and of an ignore file in CRLF. Put this above the comment of `CONE_SHAPES`:

```ts
const PLAIN_FILE = 'x/f';
const CR_FILE = 'x\r/f';
const TAB_FILE = '\t/f';

interface OneDirectoryRow {
  readonly row: TwinRow;
  readonly tracked: ReadonlyArray<string>;
  readonly kept: string;
}

/** Of two tracked files, a pattern file of one line keeps the one in the directory it names. */
const oneDirectoryRow = (
  label: string,
  text: string,
  [kept, dropped]: readonly [string, string],
  ignoreCase: boolean,
): OneDirectoryRow => ({
  row: {
    ...REAPPLY,
    label: `reapply over ${label}, core.ignorecase ${ignoreCase}`,
    states: [
      trackedIn(kept),
      trackedIn(dropped),
      git('config', 'core.ignorecase', String(ignoreCase)),
      git('sparse-checkout', 'set', '--no-cone', '*'),
      patternFileOf(text),
    ],
  },
  tracked: [kept, dropped],
  kept,
});

const CONTROL_NAME_ROWS: ReadonlyArray<OneDirectoryRow> = [
  oneDirectoryRow('a line that ends in two CRs', 'x\r\r\n', [CR_FILE, PLAIN_FILE], false),
  oneDirectoryRow('a line that ends in two CRs', 'x\r\r\n', [CR_FILE, PLAIN_FILE], true),
  oneDirectoryRow('a line of one tab', '\t\n', [TAB_FILE, PLAIN_FILE], false),
];

const crlfIgnoreFile: Step = (repo) => write(repo, '.gitignore', '*.log\r\n');

/** The seed leaves an ignored file in `e`, which no tracked file keeps once the cone is `d`. */
const CRLF_IGNORE_ROW: TwinRow = {
  label: 'set --cone d',
  states: [crlfIgnoreFile],
  git: [['sparse-checkout', 'set', '--cone', 'd']],
  tsgit: (repo) => repo.sparseCheckout.set({ patterns: ['d'], cone: true }),
};
```

and these two describes at the end of the describe `sparse-checkout beside git`:

```ts
  describe.skipIf(!POSIX)('Given a pattern that names a directory with a control character', () => {
    describe.each(CONTROL_NAME_ROWS.map((control) => [control.row.label, control] as const))(
      'When git and tsgit run %s',
      (_label, { row, tracked, kept }) => {
        it(
          'Then both keep that directory alone',
          async () => {
            // Arrange
            const sut = twins.run;

            // Act
            const result = await sut(row);

            // Assert
            expectSameEnd(result);
            const files = Object.keys(result.tsgitState.disk);
            expect(files.filter((name) => tracked.includes(name))).toEqual([kept]);
          },
          TWIN_TIMEOUT_MS,
        );
      },
    );
  });

  describe('Given an ignore file in CRLF and an ignored file outside the cone', () => {
    describe.each(labelled([CRLF_IGNORE_ROW]))('When git and tsgit run %s', (_label, row) => {
      it(
        'Then both remove the directory of that file',
        async () => {
          // Arrange
          const sut = twins.run;

          // Act
          const result = await sut(row);

          // Assert
          expectSameEnd(result);
          expect(Object.keys(result.tsgitState.disk)).not.toContain('e');
        },
        TWIN_TIMEOUT_MS,
      );
    });
  });
```

- RED: two CRs with core.ignorecase true (x/f is kept, the other directory), and the line of one tab (no file of it is kept).
- GUARD: two CRs with core.ignorecase false.
- GUARD: `set --cone d` over the ignore file in CRLF. Part 1 fixed it; without Part 1, tsgit keeps the directory `e`.

GREEN, for both cycles:

1. The barrel exports `tokenizeIgnorePattern`.
2. The whole of the pattern-lines module:

```ts
import { patternOfLine } from '../ignore/parse-gitignore.js';

/** The patterns git reads from a pattern file, one per line it keeps. */
export const patternLines = (text: string): ReadonlyArray<string> =>
  text.split('\n').flatMap((line) => patternOfLine(line) ?? []);
```

3. The cone module: delete `beforeNul` and the `stripTrailingSpaces` import; in `parseCone`:

```ts
  if (!patternLines(text).every((line) => readConeLine(draft, line))) return undefined;
```

4. The parser: import `tokenizeIgnorePattern` instead of `tokenizeIgnoreLine`, and `patternLines` from `./pattern-lines.js`. `parseNonCone` and its
   comment give way to:

```ts
const assertPatternSize = (pattern: string): void => {
  if (PATTERN_ENCODER.encode(pattern).byteLength <= MAX_SPARSE_PATTERN_BYTES) return;
  throw invalidOption('patterns', `pattern exceeds max length ${MAX_SPARSE_PATTERN_BYTES} bytes`);
};

/** Compile kept patterns, at most `MAX_SPARSE_PATTERNS` of at most `MAX_SPARSE_PATTERN_BYTES` each. */
const compileRules = (
  patterns: ReadonlyArray<string>,
  options: { readonly caseFold?: boolean } = {},
): ReadonlyArray<SparseRule> => {
  if (patterns.length > MAX_SPARSE_PATTERNS) {
    throw invalidOption('patterns', `pattern file exceeds max ${MAX_SPARSE_PATTERNS} patterns`);
  }
  return patterns.map((pattern) => {
    assertPatternSize(pattern);
    return compileSparseRule(tokenizeIgnorePattern(pattern), pattern, options);
  });
};

/** An empty pattern matches the root alone, which no sparse matcher is asked about: it is not compiled. */
const nonConeSpecOf = (text: string): SparseSpec => ({
  mode: 'no-cone',
  rules: compileRules(patternLines(text).filter((pattern) => pattern !== '')),
});
```

   In `parseSparseCheckout` the two returns become `{ spec: nonConeSpecOf(text), degraded: true }` and `{ spec: nonConeSpecOf(text), degraded: false }`.
   The end of `buildSparseMatcher`:

```ts
  // Rules are compiled before the case rule is known: compile their patterns again, folded.
  return nonConeMatcher(
    compileRules(
      spec.rules.map((rule) => rule.source),
      { caseFold: true },
    ),
  );
```

REFACTOR: the comments of the two constants become "Maximum UTF-8 byte length of a single sparse-checkout pattern, as kept from its line." and
"Maximum number of patterns in a sparse-checkout file, the empty ones left out."

GUARD, not edited: test/unit/domain/sparse/cone.test.ts and its property file pin the CR, NUL and space rows of the cone reader; they pass because the
new rule gives a cone line the same text. test/unit/application/commands/sparse-checkout.test.ts passes too.

### Gate

The interop file takes from 90 seconds to 3 minutes alone. Wait for a load under 15 (`uptime`) before you run it whole, and send its output to a file. While
you iterate, narrow it with `-t "control character|CRLF|shape: (NUL|tab line|CR alone|spaces then CR)"`.

```bash
rm -rf ./.wireit
nice -n 19 npx vitest run test/unit/domain/sparse test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && nice -n 19 npm run check:types && ./node_modules/.bin/biome check src/domain/ignore/index.ts src/domain/sparse/pattern-lines.ts src/domain/sparse/cone.ts src/domain/sparse/parse-sparse-checkout.ts test/unit/domain/sparse/parse-sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && nice -n 19 npm run check:spelling
```

### Commit

`fix(sparse-checkout): read the lines of a pattern file as git does, NUL and blanks included`

## Part 3 — one tokenizer is left

### Context

Files:

- `src/domain/ignore/parse-gitignore.ts` — edit
- `src/domain/ignore/index.ts` — edit
- `test/unit/domain/ignore/parse-gitignore.test.ts` — edit
- `test/unit/domain/sparse/non-cone.test.ts` — edit
- `test/unit/domain/sparse/non-cone.properties.test.ts` — edit
- `reports/api.json` — generated again

After Part 2 no source file calls `tokenizeIgnoreLine`. Three tests do: the four rows Part 1 left in the parser's unit test, and the helpers of the two
non-cone tests. While it exists, a caller can pass a raw line and read it by the old rule; once it is gone, such a caller does not compile.
`stripTrailingSpaces` has no importer left either: it becomes private. The type `TokenizedIgnoreLine` keeps its name.

The API report holds `tokenizeIgnoreLine`, because typedoc reads src/domain/index.ts. It is a prepush gate (`check:doc-typedoc`), not a part of
`validate`, so it is paid here. The diff is large: typedoc numbers its ids again.

### TDD steps

No RED: this part removes code and changes no behaviour.

GUARD, every suite of the gate. They pass before and after. The compiler proves the removal: after step 1, `check:types` names the three tests, and
nothing under src.

1. Delete `tokenizeIgnoreLine` with its comments from the parser module and from the barrel. Drop the `export` of `stripTrailingSpaces`; biome then
   wants it on one line.
2. Parser unit test: delete the describe `tokenizeIgnoreLine` and its import. Its four rows have their twins under `patternOfLine`.
3. In `non-cone.test.ts`, import `tokenizeIgnorePattern`. The helper `rule` and the inner helper `tokenized` lose their `undefined` guards:

```ts
const rule = (line: string): SparseRule =>
  compileSparseRule(tokenizeIgnorePattern(line), line);
```

```ts
  const tokenized = tokenizeIgnorePattern;
```

4. In `non-cone.properties.test.ts`, the same import, and `const tokenized = tokenizeIgnorePattern;` at module level.
5. `rm -rf ./.wireit && nice -n 19 npm run docs:json`, then check with grep that `tokenizeIgnoreLine` is gone from the report and `tokenizeIgnorePattern`
   is in it. `patternOfLine` may appear only inside the comment text of the renamed function, and `stripTrailingSpaces` nowhere.
6. Search src, test and tooling for `tokenizeIgnoreLine`, `parseNonCone` and `beforeNul`: only `beforeNul` in the parser module is left.

### Gate

```bash
rm -rf ./.wireit
nice -n 19 npx vitest run test/unit/domain/ignore test/unit/domain/sparse && nice -n 19 npm run check:types && ./node_modules/.bin/biome check src/domain/ignore/parse-gitignore.ts src/domain/ignore/index.ts test/unit/domain/ignore/parse-gitignore.test.ts test/unit/domain/sparse/non-cone.test.ts test/unit/domain/sparse/non-cone.properties.test.ts && nice -n 19 npm run check:spelling
```

### Commit

`refactor(ignore): drop the tokenizer that reads a raw line`

## Part 4 — docs and ledger

### Context

Files:

- `docs/known-divergences.md` — edit, section on ignore files and sparse checkout, near line 1104
- `docs/use/primitives/is-ignored.md` — edit, Behaviour list
- `docs/use/commands/sparse-checkout.md` — edit, Behaviour list and Throws
- `docs/use/primitives/internals.md` — edit, the ignore readers' paragraph, near line 254

The behaviour is landed. The rule: an empty line or a comment is skipped, one final CR is cut, the text ends at a NUL, then the unescaped trailing
spaces go. What is left may be empty.

Style: short factual sentences, as the lines around them. Paths of code in the ledger are written as in its other rows. The backlog row and the
rulings are not edited here.

Checked for the ledger row that stays, git 2.56.1: tracked d/f, e/f, t; pattern file `H` then `/d/` CR CR LF; `add e` without a cone. After `add`, git has
e/f and t, tsgit has d/f, e/f and t. After git's own next `reapply`, git has d/f, e/f and t. Both write the same file. So the row's second example holds
for this file as well.

### TDD steps

No RED and no GUARD: prose only. Steps:

1. Ledger, delete two rows whole, with their code blocks: the one that starts with "(ignore files, blank lines)" and the one that starts with "(ignore
   files, sparse patterns, NUL)".
2. Ledger, the row "(sparse-checkout, non-cone arguments)", two edits:
   - "a line of the file that ends in CR and spaces" becomes "a line of the file that ends in CR and spaces, or in two CRs".
   - The locus becomes: `nonConePatterns` and `extendedPatterns` in `src/application/commands/sparse-checkout.ts`. The mention of `parseNonCone` goes.
   - In its code block, under the last table, add a line: `the same with '/*\n!/*/\n/d/\r\r\n'`.
3. isIgnored page:
   - After the sentence that ends with "it is ignored under `*` and not under `/*` or `*/`.", add: "A line that leaves an empty pattern (spaces alone, one
     CR, or a NUL first) matches it too, and matches no other path."
   - The `source.pattern` item becomes: "`source.pattern` is the pattern git keeps of the rule line, with its `!`, `/` and `\` escapes, as `git check-ignore
     -v` prints it. An empty line and a `#` comment are skipped. Of any other line, one final CR is cut, the text ends at a NUL, then the unescaped
     trailing spaces go. So a file with CRLF line ends gives the same rules as one with LF, and a line of one tab is a pattern."
4. sparse-checkout page:
   - A new item before "Non-cone mode": "**How a line is read.** As in an ignore file: an empty line and a `#` comment are skipped, one final CR is cut, the
     text ends at a NUL, then the unescaped trailing spaces go. A line of spaces alone leaves an empty pattern: `list` returns it, and it matches nothing."
   - In "The cone file is read with git's grammar", "empty lines and `#` comments are skipped; a final CR and unescaped trailing spaces are cut" becomes
     "a line is read as below".
   - In "`add` and `reapply` write no config", "a whitespace-only line kept as an empty pattern" becomes "a line of spaces alone kept as an empty pattern", and
     a final CR and the text after a NUL are named among what is dropped.
   - In Throws, "a line longer than 256 bytes, or more than 2048 patterns" becomes "a pattern longer than 256 bytes, as kept from its line, or more than
     2048 patterns. Comments and empty patterns do not count."
5. internals page, after "Ignore files are read by their bytes, a byte outside UTF-8 kept as its escape, and an entry with such a name is matched on its
   exact name.", add: "One function, `patternOfLine`, reads each line of an ignore file and of the sparse pattern file, in git's order: an empty line or a
   `#` comment is skipped, one final CR is cut, the text ends at a NUL, then the unescaped trailing spaces go."

### Gate

```bash
rm -rf ./.wireit
nice -n 19 npm run check:spelling && npm run check:doc-coverage
```

`npm run check:doc-links` too when `lychee` is on the path. No test and no TypeScript file is touched, so the other two commands of the part gate have
nothing to check.

### Commit

`docs(ignore): say how a line of an ignore file and of a sparse pattern file is read`
