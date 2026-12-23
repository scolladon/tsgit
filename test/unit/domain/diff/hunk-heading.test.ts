import { describe, expect, it } from 'vitest';
import {
  compileHeading,
  findFuncLine,
  type HeadingRule,
  hunkHeadings,
  matchFuncRec,
} from '../../../../src/domain/diff/hunk-heading.js';

const line = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('matchFuncRec', () => {
  describe('Given a line beginning with a valid identifier byte, When matched', () => {
    it.each([
      ['a letter', 'int main(void)'],
      ['an underscore', '_private(void)'],
      ['a dollar', '$vms_routine'],
      ['an uppercase A boundary', 'Apply()'],
      ['an uppercase Z boundary', 'Zero()'],
      ['a lowercase a boundary', 'apply()'],
      ['a lowercase z boundary', 'zip()'],
    ])('Then a line beginning with %s is returned as the heading', (_label, text) => {
      // Arrange & Act
      const result = matchFuncRec(line(text));

      // Assert
      expect(result).toBe(text);
    });
  });

  describe.each([
    ['an opening brace', '{'],
    ['a tab indent', '\tint a = 1;'],
    ['a space indent', '  spaced'],
    ['an empty line', ''],
    ['a digit', '0xdead'],
    ['an at-sign (just below A)', '@home'],
    ['a bracket (just above Z)', '[index]'],
    ['a backtick (just below a)', '`tick'],
  ])('Given a line beginning with %s, When matched', (_label, text) => {
    it('Then it is not a function line', () => {
      // Arrange & Act
      const result = matchFuncRec(line(text));

      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe.each([
    ['a space', 'void f() '],
    ['a tab', 'void f()\t'],
    ['a newline', 'void f()\n'],
    ['a carriage return', 'void f()\r'],
  ])('Given a function line ending with %s, When matched', (_label, text) => {
    it('Then the trailing whitespace byte is stripped', () => {
      // Arrange & Act
      const result = matchFuncRec(line(text));

      // Assert
      expect(result).toBe('void f()');
    });
  });

  describe.each([
    ['a backspace', 'void f()\b'],
    ['a vertical tab', 'void f()\v'],
    ['a form feed', 'void f()\f'],
    ['a unit separator', 'void f()\x1f'],
  ])('Given a function line ending with %s, When matched', (_label, text) => {
    it('Then the byte is kept: git counts only space, tab, line feed and carriage return', () => {
      // Arrange
      const sut = matchFuncRec;

      // Act
      const result = sut(line(text));

      // Assert
      expect(result).toBe(text);
    });
  });

  describe('Given a function line longer than 80 bytes, When matched', () => {
    it('Then the heading is capped at 80 bytes', () => {
      // Arrange
      const long = `a${'b'.repeat(99)}`; // 100 identifier bytes

      // Act
      const result = matchFuncRec(line(long));

      // Assert
      expect(result).toBe(long.slice(0, 80));
    });
  });

  describe('Given a function line holding a byte that is not UTF-8', () => {
    describe('When matched', () => {
      it('Then the heading ends before that byte', () => {
        // Arrange
        const bytes = Uint8Array.of(...line('caf'), 0xe9, ...line(' foo()'));
        const sut = matchFuncRec;

        // Act
        const result = sut(bytes);

        // Assert
        expect(result).toBe('caf');
      });
    });
  });

  describe('Given a two-byte character split by the 80-byte cap', () => {
    describe('When matched', () => {
      it('Then the split character is dropped whole', () => {
        // Arrange
        const ascii = 'a'.repeat(79);
        const sut = matchFuncRec;

        // Act
        const result = sut(line(`${ascii}\u00e9`));

        // Assert
        expect(result).toBe(ascii);
      });
    });
  });

  describe('Given a space before a byte that is not UTF-8', () => {
    describe('When matched', () => {
      it('Then the space is kept', () => {
        // Arrange
        const bytes = Uint8Array.of(...line('caf '), 0xe9, ...line('x'));
        const sut = matchFuncRec;

        // Act
        const result = sut(bytes);

        // Assert
        expect(result).toBe('caf ');
      });
    });
  });
});

describe('findFuncLine', () => {
  describe('Given an old file scanned backward from a hunk, When searched', () => {
    it('Then it returns the nearest preceding function line', () => {
      // Arrange
      const lines = ['int f(void)', '{', '\tint a = 1;', '\tint b = 2;'].map(line);

      // Act — scan from index 3 down toward -1
      const result = findFuncLine(lines, 3, -1);

      // Assert
      expect(result).toEqual({ index: 0, heading: 'int f(void)' });
    });
  });

  describe('Given a scan that finds no function line, When searched', () => {
    it.each([
      {
        lines: ['{', '\tx', '\ty'],
        start: 2,
        limit: -1,
        label: 'it returns undefined',
      },
      {
        lines: ['fn a()', '\tbody', '\tmore'],
        start: 2,
        limit: 0,
        label: 'the limit boundary line is not scanned',
      },
      {
        lines: ['{', '\tbody', '\tmore', 'fn z()'],
        start: 0,
        limit: 3,
        label: 'the limit boundary stops the scan before reaching it',
      },
      {
        lines: ['{', '\tbody', '\tmore'],
        start: 0,
        limit: 99,
        label: 'the upper bound stops the scan at the last line',
      },
      {
        lines: ['\tbody', '\tmore'],
        start: 1,
        limit: -5,
        label: 'the lower bound stops the scan at the first line',
      },
    ])('Then $label', ({ lines, start, limit }) => {
      // Arrange
      const encoded = lines.map(line);

      // Act
      const result = findFuncLine(encoded, start, limit);

      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('Given a forward scan (start below limit), When searched', () => {
    it('Then it steps upward and returns the first function line ahead', () => {
      // Arrange
      const lines = ['{', '\tbody', 'int g(void)', '\tmore'].map(line);

      // Act — scan from index 0 up toward limit 4
      const result = findFuncLine(lines, 0, 4);

      // Assert
      expect(result).toEqual({ index: 2, heading: 'int g(void)' });
    });
  });

  describe('Given hunks of one file', () => {
    describe('When their headings are read from the old side', () => {
      it('Then each names the function line above it, or keeps the one before', () => {
        // Arrange
        const lines = ['1', 'int f(void)', '2', '3', '4', '5'].map(line);
        const hunks = [
          { oldStart: 1, oldLen: 1 },
          { oldStart: 3, oldLen: 1 },
          { oldStart: 6, oldLen: 1 },
        ];
        const sut = hunkHeadings;

        // Act
        const result = sut(lines, hunks);

        // Assert
        expect(result).toEqual(['', 'int f(void)', 'int f(void)']);
      });
    });
  });

  describe('Given a hunk with no old line, inserting after a function line', () => {
    describe('When its heading is read', () => {
      it('Then it is the line the insertion follows', () => {
        // Arrange
        const lines = ['int f(void)'].map(line);
        const sut = hunkHeadings;

        // Act
        const result = sut(lines, [{ oldStart: 1, oldLen: 0 }]);

        // Assert
        expect(result).toEqual(['int f(void)']);
      });
    });
  });
});

/** The heading the patterns give a line; `invalid` where they do not compile. */
const headingBy = (
  patterns: string,
  bytes: Uint8Array,
  dialect: HeadingRule['dialect'] = 'extended',
): string | undefined => {
  const compiled = compileHeading({ patterns, dialect });
  return compiled.kind === 'compiled' ? compiled.headingOf(bytes) : 'invalid';
};

describe('compileHeading', () => {
  describe('Given patterns, one per line of the value', () => {
    describe('When a line is read', () => {
      it.each([
        {
          label: 'the first pattern that matches gives group 1',
          patterns: '^def (f)\n^def .*',
          text: 'def f',
          heading: 'f',
        },
        {
          label: 'a later pattern is tried after one that misses',
          patterns: '^class .*\n^def .*',
          text: 'def f',
          heading: 'def f',
        },
        {
          label: 'group 1 absent gives the whole match',
          patterns: '^(x)|def',
          text: ' def f',
          heading: 'def',
        },
        {
          label: 'a negated pattern that matches hides the line',
          patterns: '!^def f\n^def .*',
          text: 'def f',
          heading: undefined,
        },
        {
          label: 'a negated pattern that misses leaves the line',
          patterns: '!^def g\n^def .*',
          text: 'def f',
          heading: 'def f',
        },
        {
          label: 'no pattern matching gives none',
          patterns: '^class',
          text: 'def f',
          heading: undefined,
        },
        {
          label: 'an empty match is an empty heading',
          patterns: '^z*',
          text: 'def f',
          heading: '',
        },
        {
          label: 'the line is read without its newline',
          patterns: 'f$',
          text: 'def f\n',
          heading: 'f',
        },
        {
          label: 'the line is read without its CRLF',
          patterns: 'f$',
          text: 'def f\r\n',
          heading: 'f',
        },
        {
          label: 'a lone carriage return stays on the line',
          patterns: '^def f$',
          text: 'def f\r',
          heading: undefined,
        },
        { label: 'trailing space goes', patterns: '^def .*', text: 'def f \t\n', heading: 'def f' },
        {
          label: 'a match of space alone is an empty heading',
          patterns: '^ +',
          text: '  x',
          heading: '',
        },
        {
          label: 'a multi-byte character before group 1 does not shift it',
          patterns: '^\u00e9\u00e9 (def .*)',
          text: '\u00e9\u00e9 def f',
          heading: 'def f',
        },
        {
          label: 'a character past the basic plane before group 1 does not shift it',
          patterns: '^. (def)',
          text: '\u{1f600} def',
          heading: 'def',
        },
        {
          label: 'a leading byte-order mark is kept',
          patterns: '^.*f$',
          text: '\ufeffdef f',
          heading: '\ufeffdef f',
        },
      ])('Then $label', ({ patterns, text, heading }) => {
        // Arrange
        const sut = headingBy;

        // Act
        const result = sut(patterns, line(text));

        // Assert
        expect(result).toBe(heading);
      });
    });
  });

  describe('Given a byte that is not UTF-8 before group 1', () => {
    describe('When the line is read', () => {
      it('Then group 1 is where it was', () => {
        // Arrange
        const bytes = Uint8Array.of(0xe9, 0xe9, ...line(' def f'));
        const sut = headingBy;

        // Act
        const result = sut('^.. (def .*)', bytes);

        // Assert
        expect(result).toBe('def f');
      });
    });
  });

  describe('Given a byte that is not UTF-8 inside the match', () => {
    describe('When the line is read', () => {
      it('Then the heading ends before it', () => {
        // Arrange
        const bytes = Uint8Array.of(...line('def caf'), 0xe9, ...line('x'));
        const sut = headingBy;

        // Act
        const result = sut('^def .*', bytes);

        // Assert
        expect(result).toBe('def caf');
      });
    });
  });

  describe('Given a match longer than 80 bytes, ending in a split character', () => {
    describe('When the line is read', () => {
      it('Then it is cut to whole characters within the cap', () => {
        // Arrange
        const ascii = 'a'.repeat(79);
        const sut = headingBy;

        // Act
        const result = sut('^.*', line(`${ascii}\u00e9tail`));

        // Assert
        expect(result).toBe(ascii);
      });
    });
  });

  describe('Given a value git refuses', () => {
    describe('When it is compiled', () => {
      it.each([
        { patterns: '!^int', pattern: '!^int', reason: 'negated-last' },
        { patterns: '!(', pattern: '!(', reason: 'negated-last' },
        { patterns: '^int\n!^zz', pattern: '!^zz', reason: 'negated-last' },
        { patterns: '(', pattern: '(', reason: 'syntax' },
        { patterns: '!(\n^int', pattern: '(', reason: 'syntax' },
        { patterns: '(\n!zz', pattern: '(', reason: 'syntax' },
      ])(
        'Then $patterns is refused as $reason, naming $pattern',
        ({ patterns, pattern, reason }) => {
          // Arrange
          const sut = compileHeading;

          // Act
          const result = sut({ patterns, dialect: 'extended' });

          // Assert
          expect(result).toEqual({ kind: 'invalid', pattern, reason });
        },
      );
    });
  });
});

describe('compileHeading in the basic dialect', () => {
  describe('Given a basic pattern', () => {
    describe('When a line is read', () => {
      it.each([
        { patterns: String.raw`^x \(def\)`, text: 'x def', heading: 'def' },
        { patterns: String.raw`a\{2\}`, text: 'x aab', heading: 'aa' },
        { patterns: String.raw`zz\|b`, text: 'abc', heading: 'b' },
        { patterns: String.raw`a\+`, text: 'x aaa', heading: 'aaa' },
        { patterns: String.raw`ab\?`, text: 'abb', heading: 'ab' },
        { patterns: 'a{2}', text: 'xa{2}', heading: 'a{2}' },
        { patterns: '(a|b)+?', text: 'x(a|b)+?', heading: '(a|b)+?' },
        { patterns: String.raw`a\}`, text: 'xa}', heading: 'a}' },
        { patterns: String.raw`a\}*`, text: 'xa}}', heading: 'a}}' },
        { patterns: '-a*', text: 'x-aaa', heading: '-aaa' },
        { patterns: '*a', text: 'x*a', heading: '*a' },
        { patterns: '**a', text: 'x**a', heading: '**a' },
        { patterns: String.raw`\(*a\)`, text: 'x*a', heading: '*a' },
        { patterns: String.raw`b\|*a`, text: 'x*a', heading: '*a' },
        { patterns: '^*a', text: '*a', heading: '*a' },
        { patterns: String.raw`\b*a`, text: 'x*a', heading: '*a' },
        { patterns: String.raw`\+a`, text: 'x+a', heading: '+a' },
        { patterns: String.raw`^\?a`, text: '?a', heading: '?a' },
        { patterns: 'a^b', text: 'xa^b', heading: 'a^b' },
        { patterns: '^^a', text: '^a', heading: '^a' },
        { patterns: String.raw`\(^a\)`, text: 'ab', heading: 'a' },
        { patterns: String.raw`x\|^a`, text: 'ab', heading: 'a' },
        { patterns: 'a$b', text: 'xa$b', heading: 'a$b' },
        { patterns: 'a$$', text: 'xa$', heading: 'a$' },
        { patterns: String.raw`\(a$\)`, text: 'ba', heading: 'a' },
        { patterns: String.raw`a$\|zz`, text: 'ba', heading: 'a' },
        { patterns: '[(]', text: 'x(', heading: '(' },
        { patterns: String.raw`[]a]\+`, text: 'x]a]', heading: ']a]' },
        { patterns: String.raw`x[^]|]\?`, text: 'xy', heading: 'xy' },
        { patterns: String.raw`[[:digit:](]\+`, text: 'x1(2', heading: '1(2' },
        { patterns: String.raw`a\.`, text: 'xa.', heading: 'a.' },
        { patterns: String.raw`\(a\)\1`, text: 'xaa', heading: 'a' },
        { patterns: String.raw`a\{2\}\+`, text: 'x aaaa', heading: 'aaaa' },
      ])('Then $patterns gives $heading for $text', ({ patterns, text, heading }) => {
        // Arrange
        const sut = headingBy;

        // Act
        const result = sut(patterns, line(text), 'basic');

        // Assert
        expect(result).toBe(heading);
      });
    });
  });

  describe('Given a basic value git refuses', () => {
    describe('When it is compiled', () => {
      it.each([
        { patterns: 'a**', pattern: 'a**', reason: 'syntax' },
        { patterns: String.raw`a\+*`, pattern: String.raw`a\+*`, reason: 'syntax' },
        { patterns: String.raw`a*\{2\}`, pattern: String.raw`a*\{2\}`, reason: 'syntax' },
        { patterns: String.raw`a\{2\}*`, pattern: String.raw`a\{2\}*`, reason: 'syntax' },
        { patterns: String.raw`a\{2}`, pattern: String.raw`a\{2}`, reason: 'syntax' },
        { patterns: String.raw`\{1\}`, pattern: String.raw`\{1\}`, reason: 'syntax' },
        { patterns: String.raw`^\{1\}`, pattern: String.raw`^\{1\}`, reason: 'syntax' },
        { patterns: String.raw`a\)`, pattern: String.raw`a\)`, reason: 'syntax' },
        { patterns: String.raw`\(a`, pattern: String.raw`\(a`, reason: 'syntax' },
        { patterns: 'a\\', pattern: 'a\\', reason: 'syntax' },
        { patterns: '[a', pattern: '[a', reason: 'syntax' },
        { patterns: '!a**\n^x', pattern: 'a**', reason: 'syntax' },
        { patterns: String.raw`!\(a`, pattern: String.raw`!\(a`, reason: 'negated-last' },
      ])(
        'Then $patterns is refused as $reason, naming $pattern',
        ({ patterns, pattern, reason }) => {
          // Arrange
          const sut = compileHeading;

          // Act
          const result = sut({ patterns, dialect: 'basic' });

          // Assert
          expect(result).toEqual({ kind: 'invalid', pattern, reason });
        },
      );
    });
  });
});

describe('findFuncLine with a line rule', () => {
  describe('Given a rule naming lines the default rule skips', () => {
    describe('When searched', () => {
      it('Then the rule decides which line is a function line', () => {
        // Arrange
        const lines = ['  def f', 'int g', '  x'].map(line);
        const sut = findFuncLine;

        // Act
        const result = sut(lines, 2, -1, (bytes) => headingBy('^ +(def .*)', bytes));

        // Assert
        expect(result).toEqual({ index: 0, heading: 'def f' });
      });
    });
  });
});
