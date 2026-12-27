import { describe, expect, it } from 'vitest';

import type { AttributeValue } from '../../../../src/domain/attributes/index.js';
import { parseGitattributes } from '../../../../src/domain/attributes/index.js';

const attrs = (entries: ReadonlyMap<string, AttributeValue>): Record<string, AttributeValue> =>
  Object.fromEntries(entries);

describe('parseGitattributes', () => {
  describe('Given empty input', () => {
    describe('When parsed', () => {
      it('Then yields zero rules and zero macros', () => {
        // Arrange
        const input = '';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result).toEqual({ rules: [], macros: [] });
      });
    });
  });

  describe('Given a comment line', () => {
    describe('When parsed', () => {
      it('Then is skipped', () => {
        // Arrange
        const input = '# a comment\n';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toEqual([]);
      });
    });
  });

  describe('Given a blank line', () => {
    describe('When parsed', () => {
      it('Then is skipped', () => {
        // Arrange
        const input = '   \n';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toEqual([]);
      });
    });
  });

  describe('Given a set attribute (`name`)', () => {
    describe('When parsed', () => {
      it('Then the attribute is true', () => {
        // Arrange
        const input = '*.txt text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toHaveLength(1);
        expect(result.rules[0]!.pattern).toBe('*.txt');
        expect(attrs(result.rules[0]!.attributes)).toEqual({ text: true });
      });
    });
  });

  describe('Given an unset attribute (`-name`)', () => {
    describe('When parsed', () => {
      it('Then the attribute is false', () => {
        // Arrange
        const input = '*.bin -merge';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ merge: false });
      });
    });
  });

  describe('Given an unspecified attribute (`!name`)', () => {
    describe('When parsed', () => {
      it("Then the attribute is 'unspecified'", () => {
        // Arrange
        const input = 'file !diff';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ diff: 'unspecified' });
      });
    });
  });

  describe('Given a valued attribute (`name=value`)', () => {
    describe('When parsed', () => {
      it('Then the attribute carries the string value', () => {
        // Arrange
        const input = '*.c merge=union';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ merge: { set: 'union' } });
      });
    });

    describe('When the value is empty (`name=`)', () => {
      it('Then the value is the empty string', () => {
        // Arrange
        const input = '*.c merge=';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ merge: { set: '' } });
      });
    });
  });

  describe('Given multiple attributes on one line', () => {
    describe('When parsed', () => {
      it('Then all are recorded', () => {
        // Arrange
        const input = '*.png -diff -merge';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ diff: false, merge: false });
      });
    });
  });

  describe('Given the same attribute twice on one line', () => {
    describe('When parsed', () => {
      it('Then the last token wins', () => {
        // Arrange
        const input = 'f merge merge=custom';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({ merge: { set: 'custom' } });
      });
    });
  });

  describe('Given a pattern with no attributes', () => {
    describe('When parsed', () => {
      it('Then a rule with an empty attribute map is kept', () => {
        // Arrange
        const input = '*.txt';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toHaveLength(1);
        expect(attrs(result.rules[0]!.attributes)).toEqual({});
      });
    });
  });

  describe('Given a line that assigns a name git refuses', () => {
    const REFUSED = [
      '@x',
      '-@x',
      '!@x',
      '@x=v',
      '-',
      '!',
      '=v',
      '-=v',
      '--x',
      '!-x',
      '-!x',
      '"y"',
      '\u00E9',
      '\uDCFF',
      'builtin_x',
      '-builtin_x',
    ];

    describe('When it is a rule', () => {
      it.each(REFUSED)('Then %s drops the line and keeps the next', (token) => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut(`f foo ${token} bar\nf next`);

        // Assert
        expect(result.rules.map((rule) => attrs(rule.attributes))).toEqual([{ next: true }]);
      });
    });

    describe('When it is a macro', () => {
      it.each(REFUSED)('Then %s drops the macro and keeps the next', (token) => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut(`[attr]m foo ${token}\n[attr]next foo`);

        // Assert
        expect(result.rules).toEqual([]);
        expect(result.macros.map((macro) => macro.name)).toEqual(['next']);
      });
    });
  });

  describe('Given names of every character git allows', () => {
    describe('When parsed', () => {
      it('Then each is assigned', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('f a.b_C-9 _x .y builtin my_builtin_z 0');

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({
          'a.b_C-9': true,
          _x: true,
          '.y': true,
          builtin: true,
          my_builtin_z: true,
          '0': true,
        });
      });
    });
  });

  describe('Given a value after a name that is unset or left unspecified', () => {
    describe('When parsed', () => {
      it('Then the name ends at the equals sign and the value is dropped', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('f -foo=a !bar=b=c baz=d=e');

        // Assert
        expect(attrs(result.rules[0]!.attributes)).toEqual({
          foo: false,
          bar: 'unspecified',
          baz: { set: 'd=e' },
        });
      });
    });
  });

  describe('Given a macro whose name git refuses', () => {
    describe('When parsed', () => {
      it.each([
        '[attr]@m',
        '[attr]-m',
        '[attr]m=a',
        '[attr]!m',
        '[attr]"m"',
        '[attr]builtin_m',
        '"[attr] "',
      ])('Then %s defines nothing and is no pattern', (header) => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut(`${header} foo`);

        // Assert
        expect(result).toEqual({ rules: [], macros: [] });
      });
    });
  });

  describe('Given the macro prefix inside quotes', () => {
    describe('When parsed', () => {
      it.each(['"[attr]m" foo', '"[attr] m" foo', '"[attr]m x" foo'])(
        'Then %s defines the macro its first word names',
        (input) => {
          // Arrange
          const sut = parseGitattributes;

          // Act
          const result = sut(input);

          // Assert
          expect(result.rules).toEqual([]);
          expect(result.macros.map(({ name, attributes }) => [name, attrs(attributes)])).toEqual([
            ['m', { foo: true }],
          ]);
        },
      );
    });
  });

  describe('Given the macro prefix followed by a blank', () => {
    describe('When parsed', () => {
      it('Then the line is a rule of that pattern', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('[attr] m foo');

        // Assert
        expect(result.macros).toEqual([]);
        expect(result.rules.map(({ pattern, attributes }) => [pattern, attrs(attributes)])).toEqual(
          [['[attr]', { m: true, foo: true }]],
        );
      });
    });
  });

  describe('Given a macro definition (`[attr]name ...`)', () => {
    describe('When parsed', () => {
      it('Then it becomes a macro, not a rule', () => {
        // Arrange
        const input = '[attr]binary -diff -merge -text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toEqual([]);
        expect(result.macros).toHaveLength(1);
        expect(result.macros[0]!.name).toBe('binary');
        expect(attrs(result.macros[0]!.attributes)).toEqual({
          diff: false,
          merge: false,
          text: false,
        });
      });
    });
  });

  describe('Given an unanchored pattern (no slash)', () => {
    describe('When parsed', () => {
      it('Then anchored is false and it matches at any depth', () => {
        // Arrange
        const input = '*.txt text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.anchored).toBe(false);
        expect(result.rules[0]!.compiled.test('a/b/c.txt')).toBe(true);
      });
    });
  });

  describe('Given a pattern with an interior slash', () => {
    describe('When parsed', () => {
      it('Then anchored is true', () => {
        // Arrange
        const input = 'sub/dir/*.txt text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.anchored).toBe(true);
        expect(result.rules[0]!.compiled.test('sub/dir/x.txt')).toBe(true);
      });
    });
  });

  describe('Given a leading-slash pattern', () => {
    describe('When parsed', () => {
      it('Then anchored is true and the slash is stripped from the compiled body', () => {
        // Arrange
        const input = '/top text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.anchored).toBe(true);
        expect(result.rules[0]!.compiled.test('top')).toBe(true);
        expect(result.rules[0]!.compiled.test('a/top')).toBe(false);
      });
    });
  });

  describe('Given an anchored pattern whose star run is not a whole path component', () => {
    describe('When parsed', () => {
      it('Then the star run matches within one segment only, as git check-attr does', () => {
        // Arrange
        const sut = parseGitattributes;
        const input = '/a**b text';

        // Act
        const result = sut(input);

        // Assert
        expect(result.rules[0]!.compiled.test('axb')).toBe(true);
        expect(result.rules[0]!.compiled.test('a/x/b')).toBe(false);
      });
    });
  });

  describe('Given a directory-only pattern (trailing slash)', () => {
    describe('When parsed', () => {
      it('Then directoryOnly is true', () => {
        // Arrange
        const input = 'build/ -merge';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.directoryOnly).toBe(true);
        // The trailing `/` is stripped before deriving anchor + compiled body:
        // `build` has no interior slash, so it is unanchored and matches `build`.
        expect(result.rules[0]!.anchored).toBe(false);
        expect(result.rules[0]!.compiled.test('build')).toBe(true);
        expect(attrs(result.rules[0]!.attributes)).toEqual({ merge: false });
      });
    });
  });

  describe('Given a double-quoted pattern containing a space', () => {
    describe('When parsed', () => {
      it('Then the quotes are removed and the space is preserved', () => {
        // Arrange
        const input = '"with space.txt" text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.pattern).toBe('with space.txt');
        expect(attrs(result.rules[0]!.attributes)).toEqual({ text: true });
      });
    });

    describe('When the quoted pattern carries C-style escapes', () => {
      it('Then the escapes are decoded', () => {
        // Arrange
        const input = '"tab\\ttext\\\\end" text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.pattern).toBe('tab\ttext\\end');
      });

      it('Then `\\n` and `\\r` decode to newline and carriage return', () => {
        // Arrange
        const input = '"a\\nb\\rc" text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.pattern).toBe('a\nb\rc');
      });
    });

    describe('When the quoted pattern ends with a dangling backslash', () => {
      it('Then the backslash is no attribute name and the line is dropped', () => {
        // Arrange
        const input = '"ab\\';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules).toEqual([]);
      });
    });

    describe('When the quote is never closed', () => {
      it('Then the pattern is read up to end of line', () => {
        // Arrange — no closing quote; the scanner consumes to the line end.
        const input = '"unterminated text';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules[0]!.pattern).toBe('unterminated text');
      });
    });
  });

  describe('Given a macro header with no name (`[attr]` alone)', () => {
    describe('When parsed', () => {
      it('Then no macro is recorded', () => {
        // Arrange
        const input = '[attr]   ';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.macros).toEqual([]);
      });
    });
  });

  describe('Given comment / blank lines interleaved with rules', () => {
    describe('When parsed', () => {
      it('Then lineNumber tracks the source line', () => {
        // Arrange
        const input = '# comment\n\n*.txt text\n*.bin -merge';

        // Act
        const result = parseGitattributes(input);

        // Assert
        expect(result.rules.map((r) => r.lineNumber)).toEqual([3, 4]);
      });
    });
  });

  describe('Given a negative pattern line', () => {
    describe('When parsed', () => {
      it.each([
        ['an unquoted negative pattern', '!a foo\n'],
        ['a quoted negative pattern', '"!a" foo\n'],
      ])('Then %s yields no rule', (_label, input) => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut(input);

        // Assert
        expect(result.rules).toHaveLength(0);
      });

      it('Then an escaped bang is the literal pattern', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('\\!b foo\n');

        // Assert
        expect(result.rules).toHaveLength(1);
        expect(result.rules[0]?.compiled.test('!b')).toBe(true);
      });

      it('Then a macro line is still a macro', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('[attr]m foo\n');

        // Assert
        expect(result.macros).toHaveLength(1);
        expect(result.rules).toHaveLength(0);
      });
    });
  });

  describe('Given the caseFold option', () => {
    describe('When a *.TXT line is parsed', () => {
      it('Then it matches a.txt', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('*.TXT foo\n', { caseFold: true });

        // Assert
        expect(result.rules[0]?.compiled.test('a.txt')).toBe(true);
      });

      it('Then without the option it does not match a.txt', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('*.TXT foo\n');

        // Assert
        expect(result.rules[0]?.compiled.test('a.txt')).toBe(false);
      });

      it('Then an escaped letter keeps its case', () => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut('\\A foo\n', { caseFold: true });

        // Assert
        expect(result.rules[0]?.compiled.test('A')).toBe(false);
      });
    });
  });

  describe('Given characters git does not count as white space', () => {
    describe('When parsed', () => {
      it.each([
        { label: 'a byte order mark', text: '\uFEFFf foo\n', pattern: '\uFEFFf', names: ['foo'] },
        { label: 'a vertical tab', text: '\vf foo\n', pattern: '\vf', names: ['foo'] },
        { label: 'a no-break space', text: 'f foo=\u00A0x\n', pattern: 'f', names: ['foo'] },
        { label: 'a CR and a tab', text: '\tf\tfoo\r\n', pattern: 'f', names: ['foo'] },
        { label: 'a CR before the pattern', text: '\rf foo\n', pattern: 'f', names: ['foo'] },
        { label: 'a CRLF blank line', text: 'f foo\r\n\r\n', pattern: 'f', names: ['foo'] },
      ])('Then they are part of the text, unlike the others: $label', (row) => {
        // Arrange
        const sut = parseGitattributes;

        // Act
        const result = sut(row.text).rules.map(({ pattern, attributes }) => ({
          pattern,
          names: [...attributes.keys()],
        }));

        // Assert
        expect(result).toEqual([{ pattern: row.pattern, names: row.names }]);
      });
    });
  });

  describe('Given escaped bytes in a pattern and in a value', () => {
    describe('When parsed', () => {
      it.each([
        { form: 'bare', input: 'r\uDCE2\uDC82p filter=caf\uDCE9' },
        { form: 'quoted', input: '"r\uDCE2\uDC82p" filter=caf\uDCE9' },
      ])(
        'Then a $form pattern reads as a path is shown and the value keeps its escape',
        ({ input }) => {
          // Arrange
          const sut = parseGitattributes;

          // Act
          const result = sut(input);

          // Assert
          expect(result.rules[0]?.pattern).toBe('r\uFFFDp');
          expect(result.rules[0]?.compiled.test('r\uFFFDp')).toBe(true);
          expect(attrs(result.rules[0]?.attributes ?? new Map())).toEqual({
            filter: { set: 'caf\uDCE9' },
          });
        },
      );
    });
  });
});
