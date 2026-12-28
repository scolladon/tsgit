import { describe, expect, it } from 'vitest';

import {
  parseGitignore,
  patternOfLine,
  tokenizeIgnoreLine,
  tokenizeIgnorePattern,
} from '../../../../src/domain/ignore/parse-gitignore.js';

const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);

describe('parseGitignore', () => {
  describe('Given input containing no effective rule', () => {
    describe('When parsed', () => {
      it.each([
        { input: '', label: 'empty input yields zero rules' },
        { input: '# this is a comment\n', label: 'a comment-only line yields zero rules' },
        { input: '\n\n\n', label: 'empty lines yield zero rules' },
      ])('Then $label', ({ input }) => {
        // Arrange + Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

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

  describe('Given "build/"', () => {
    describe('When parsed', () => {
      it('Then yields one directory-only rule', () => {
        // Arrange
        const input = 'build/';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.directoryOnly).toBe(true);
        expect(result[0]?.negated).toBe(false);
        expect(result[0]?.pattern).toBe('build/');
      });
    });
  });

  describe('Given "Documentation/**.html" (a star run that is not a whole component)', () => {
    describe('When parsed', () => {
      it('Then the run stops at a slash like a single star, as git check-ignore does', () => {
        // Arrange
        const input = 'Documentation/**.html';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result[0]?.compiled.test('Documentation/git.html')).toBe(true);
        expect(result[0]?.compiled.test('Documentation/ppc/ppc.html')).toBe(false);
      });
    });
  });

  describe('Given "*.log"', () => {
    describe('When parsed', () => {
      it('Then yields one rule that matches "foo.log"', () => {
        // Arrange
        const input = '*.log';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.compiled.test('foo.log')).toBe(true);
        expect(result[0]?.compiled.test('foo/log')).toBe(false);
      });
    });
  });

  describe('Given "!**/*.keep"', () => {
    describe('When parsed', () => {
      it('Then yields one negated rule', () => {
        // Arrange
        const input = '!**/*.keep';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.negated).toBe(true);
        expect(result[0]?.pattern).toBe('!**/*.keep');
      });
    });
  });

  describe('Given a pattern with a given slash position', () => {
    describe('When parsed', () => {
      it.each([
        { input: '/dist', expected: true, label: 'a leading slash makes the pattern anchored' },
        // Kills the `||` -> `&&` LogicalOperator mutant on the `anchored`
        // expression: `startsWith('/')` is false here, `includes('/')` is
        // true, so `||` yields true while `&&` would yield false.
        {
          input: 'a/b',
          expected: true,
          label: 'a slash only in the middle makes the pattern anchored',
        },
        // Complements the `a/b` row: with no slash, `anchored` is false —
        // pins that `includes('/')` actually drives the result.
        {
          input: 'plain',
          expected: false,
          label: 'no slash anywhere leaves the pattern NOT anchored',
        },
      ])('Then $label', ({ input, expected }) => {
        // Arrange + Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.anchored).toBe(expected);
      });
    });
  });

  describe('Given a line with a trailing space, escaped or not', () => {
    describe('When parsed', () => {
      it.each([
        { input: 'foo   \n', expected: 'foo', label: 'unescaped trailing spaces are stripped' },
        // `foo` followed by exactly one space, no backslash. The
        // backslash-escape guard inside the trim loop must NOT break here:
        // charCodeAt(end-2) is 'o' (0x6f), not '\' (0x5c), so the loop must
        // proceed and strip the space. A mutant that forces an immediate
        // `break` leaves the pattern as `foo ` instead of `foo`.
        {
          input: 'foo ',
          expected: 'foo',
          label: 'a single unescaped trailing space is stripped',
        },
        { input: 'foo\\ \n', expected: 'foo\\ ', label: 'an escaped trailing space is preserved' },
        // Line is exactly backslash + space (length 2). stripTrailingSpaces
        // starts at end=2; the `end >= 2` guard must hold so it inspects
        // charCodeAt(0)===0x5c and breaks, preserving the space. The
        // `end > 2` mutant would make `2 > 2` false → no break → space
        // stripped → pattern '\'.
        {
          input: '\\ ',
          expected: '\\ ',
          label: 'a bare escaped space (length-2 line) is preserved',
        },
      ])('Then $label', ({ input, expected }) => {
        // Arrange + Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.pattern).toBe(expected);
      });
    });
  });

  describe('Given an escaped # at line start', () => {
    describe('When parsed', () => {
      it('Then yields a literal-# rule (not a comment)', () => {
        // Arrange
        const input = '\\#literal';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.pattern).toBe('\\#literal');
        expect(result[0]?.compiled.test('#literal')).toBe(true);
      });
    });
  });

  describe('Given a line written with escapes', () => {
    describe('When parsed', () => {
      it.each([
        { line: '!e\\[x]', expected: '!e\\[x]' },
        { line: 'f\\[ab]/', expected: 'f\\[ab]/' },
        { line: '/g[h]', expected: '/g[h]' },
        { line: '\\#a', expected: '\\#a' },
        { line: 'c\\ ', expected: 'c\\ ' },
        { line: 'd\\*', expected: 'd\\*' },
        { line: 'g\\\\h   ', expected: 'g\\\\h' },
      ])('Then the rule reports $line as written', ({ line, expected }) => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut(line);

        // Assert
        expect(result[0]?.pattern).toBe(expected);
      });
    });
  });

  describe('Given an escaped wildcard', () => {
    describe('When matched', () => {
      it.each([
        { line: '\\*', path: 'x', expected: false },
        { line: '\\*', path: '*', expected: true },
        { line: '\\?', path: 'x', expected: false },
        { line: 'd/\\*', path: 'd/x', expected: false },
        { line: '**\\/b', path: 'b', expected: false },
        { line: '\\[a]', path: '[a]', expected: true },
        { line: '\\[a]', path: 'a', expected: false },
        { line: '[[:__proto__:]]', path: 'a', expected: false },
      ])('Then the escape reaches the matcher for $line vs $path', ({ line, path, expected }) => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut(line)[0]?.compiled.test(path);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a folded rule set', () => {
    describe('When parseGitignore runs with caseFold', () => {
      it('Then *.LOG ignores x.log', () => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut('*.LOG', { caseFold: true })[0]?.compiled.test('x.log');

        // Assert
        expect(result).toBe(true);
      });
    });

    describe('When parseGitignore runs without the option', () => {
      it('Then *.LOG does not ignore x.log', () => {
        // Arrange
        const sut = parseGitignore;

        // Act
        const result = sut('*.LOG')[0]?.compiled.test('x.log');

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a "?" glob', () => {
    describe('When parsed', () => {
      it('Then matches a single non-slash character', () => {
        // Arrange
        const input = 'foo?.txt';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.compiled.test('foo1.txt')).toBe(true);
        expect(result[0]?.compiled.test('foo.txt')).toBe(false);
        expect(result[0]?.compiled.test('foo/.txt')).toBe(false);
      });
    });
  });

  describe('Given "**foo" (no slash after **)', () => {
    describe('When parsed', () => {
      it('Then the ** consumes only itself', () => {
        // Arrange
        const input = '**foo';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.compiled.test('barfoo')).toBe(true);
        expect(result[0]?.compiled.test('a/b/foobar')).toBe(false);
      });
    });
  });

  describe('Given "**" followed by "/foo"', () => {
    describe('When parsed', () => {
      it('Then the slash after ** is consumed', () => {
        // Arrange
        const input = '**/foo';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.compiled.test('foo')).toBe(true);
        expect(result[0]?.compiled.test('a/b/foo')).toBe(true);
      });
    });
  });

  describe('Given a pattern with regex specials (parens, brackets)', () => {
    describe('When parsed', () => {
      it('Then they are escaped', () => {
        // Arrange
        const input = 'a(b).txt';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(1);
        expect(result[0]?.compiled.test('a(b).txt')).toBe(true);
        expect(result[0]?.compiled.test('ab.txt')).toBe(false);
      });
    });
  });

  describe('Given multiple lines mixing comments + rules', () => {
    describe('When parsed', () => {
      it('Then yields only the rules', () => {
        // Arrange
        const input = '# header\n\n*.log\nbuild/\n!important.log\n# trailing comment\n';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result).toHaveLength(3);
        expect(result[0]?.pattern).toBe('*.log');
        expect(result[1]?.directoryOnly).toBe(true);
        expect(result[2]?.negated).toBe(true);
      });
    });
  });

  describe('Given multiple lines with comments and blanks', () => {
    describe('When parsed', () => {
      it('Then every rule carries its 1-based source line number', () => {
        // Arrange — three rules on lines 3, 4, 5 of the source. Line numbers
        // are 1-based and track the SOURCE position, not the rule index.
        const input = '# header\n\n*.log\nbuild/\n!important.log\n# trailing\n';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result[0]?.lineNumber).toBe(3);
        expect(result[1]?.lineNumber).toBe(4);
        expect(result[2]?.lineNumber).toBe(5);
      });
    });
  });

  describe('Given a single rule on line 1', () => {
    describe('When parsed', () => {
      it('Then lineNumber is 1 (kills off-by-one mutants)', () => {
        // Arrange — the simplest case pins that the parser uses 1-based
        // indexing, not 0-based.
        const input = '*.log';

        // Act
        const result = parseGitignore(input);

        // Assert
        expect(result[0]?.lineNumber).toBe(1);
      });
    });
  });
});

describe('tokenizeIgnorePattern', () => {
  describe('Given a plain pattern', () => {
    describe('When tokenized', () => {
      it('Then no flags are set', () => {
        // Arrange
        const input = 'plain';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result).toEqual({
          negated: false,
          anchored: false,
          directoryOnly: false,
          cleanPattern: 'plain',
        });
      });
    });
  });

  describe('Given a "!"-prefixed pattern', () => {
    describe('When tokenized', () => {
      it('Then negated is true and the "!" is stripped', () => {
        // Arrange
        const input = '!keep.txt';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result.negated).toBe(true);
        expect(result.cleanPattern).toBe('keep.txt');
      });
    });
  });

  describe('Given a leading-slash pattern', () => {
    describe('When tokenized', () => {
      it('Then anchored is true and the slash is stripped', () => {
        // Arrange
        const input = '/dist';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result.anchored).toBe(true);
        expect(result.cleanPattern).toBe('dist');
      });
    });
  });

  describe('Given a mid-slash pattern', () => {
    describe('When tokenized', () => {
      it('Then anchored is true and no slash is stripped', () => {
        // Arrange
        const input = 'a/b';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result.anchored).toBe(true);
        expect(result.cleanPattern).toBe('a/b');
      });
    });
  });

  describe('Given a trailing-slash pattern', () => {
    describe('When tokenized', () => {
      it('Then directoryOnly is true and the slash is stripped', () => {
        // Arrange
        const input = 'build/';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result.directoryOnly).toBe(true);
        expect(result.cleanPattern).toBe('build');
      });
    });
  });

  describe('Given an escaped pattern', () => {
    describe('When tokenized', () => {
      it('Then the escape is kept in cleanPattern', () => {
        // Arrange
        const input = '\\#literal';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result.cleanPattern).toBe('\\#literal');
      });
    });
  });

  describe('Given an escaped body', () => {
    describe('When tokenized', () => {
      it.each([
        { line: '\\#a', cleanPattern: '\\#a', negated: false },
        { line: '\\!a', cleanPattern: '\\!a', negated: false },
        { line: '\\*', cleanPattern: '\\*', negated: false },
        { line: 'a\\ ', cleanPattern: 'a\\ ', negated: false },
      ])('Then cleanPattern keeps the escape of $line', ({ line, cleanPattern, negated }) => {
        // Arrange
        const sut = tokenizeIgnorePattern;

        // Act
        const result = sut(line);

        // Assert
        expect(result.cleanPattern).toBe(cleanPattern);
        expect(result.negated).toBe(negated);
      });
    });
  });

  describe('Given a negated directory-only anchored pattern', () => {
    describe('When tokenized', () => {
      it('Then all three flags are set', () => {
        // Arrange
        const input = '!/src/';

        // Act
        const result = tokenizeIgnorePattern(input);

        // Assert
        expect(result).toEqual({
          negated: true,
          anchored: true,
          directoryOnly: true,
          cleanPattern: 'src',
        });
      });
    });
  });
});

describe('tokenizeIgnoreLine', () => {
  describe('Given a line with no effective pattern', () => {
    describe('When tokenized', () => {
      it.each([
        { input: '', label: 'an empty line yields undefined' },
        { input: '   ', label: 'a whitespace-only line yields undefined' },
        { input: '# a comment', label: 'a comment line yields undefined' },
      ])('Then $label', ({ input }) => {
        // Arrange + Act
        const result = tokenizeIgnoreLine(input);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a trailing-space pattern', () => {
    describe('When tokenized', () => {
      it('Then the trailing space is stripped', () => {
        // Arrange
        const input = 'foo   ';

        // Act
        const result = tokenizeIgnoreLine(input);

        // Assert
        expect(result?.cleanPattern).toBe('foo');
      });
    });
  });
});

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
