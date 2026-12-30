import { describe, expect, it } from 'vitest';

import {
  assertValuesPresent,
  gitmodulesRowAt,
  parseGitmodules,
  parseWorkingGitmodules,
} from '../../../../src/application/primitives/parse-gitmodules.js';
import { TsgitError } from '../../../../src/domain/error.js';

describe('Given .gitmodules text', () => {
  describe('When it holds one submodule section', () => {
    it('Then the row carries name/path/url', () => {
      // Arrange
      const text = '[submodule "libs/a"]\n\tpath = libs/a\n\turl = ../a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([{ name: 'libs/a', path: 'libs/a', url: '../a' }]);
    });
  });

  describe('When the section name itself is spelled in mixed case', () => {
    it('Then the row still parses, because section names are case-insensitive', () => {
      // Arrange — git matches section names case-insensitively, so
      // `[Submodule "libs/a"]` is the same section as `[submodule "libs/a"]`;
      // the subsection is kept verbatim.
      const text = '[Submodule "libs/a"]\n\tpath = libs/a\n\turl = ../a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([{ name: 'libs/a', path: 'libs/a', url: '../a' }]);
    });
  });

  describe('When the section sets an ignore mode', () => {
    it('Then the row carries it verbatim', () => {
      // Arrange
      const text = '[submodule "s"]\n\tpath = sub\n\tignore = all\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([{ name: 's', path: 'sub', ignore: 'all' }]);
    });
  });

  describe('When the section holds a key the rows do not consume', () => {
    it('Then the key is left out of the row', () => {
      // Arrange
      const text = '[submodule "s"]\n\tpath = sub\n\tfetchRecurseSubmodules = true\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([{ name: 's', path: 'sub' }]);
    });
  });

  describe('When keys vary in case and update/branch are present', () => {
    it('Then keys are read case-insensitively and update/branch surface', () => {
      // Arrange
      const text = '[submodule "x"]\n\tPath = p\n\tURL = u\n\tUpdate = rebase\n\tBranch = main\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([
        { name: 'x', path: 'p', url: 'u', update: 'rebase', branch: 'main' },
      ]);
    });
  });

  describe('When multiple sections appear', () => {
    it('Then rows preserve file order', () => {
      // Arrange
      const text = '[submodule "b"]\n\tpath = b\n[submodule "a"]\n\tpath = a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result.map((r) => r.name)).toEqual(['b', 'a']);
    });
  });

  describe('When a section name is unsafe', () => {
    it('Then the row is dropped', () => {
      // Arrange
      const text = '[submodule "../evil"]\n\tpath = e\n\turl = u\n[submodule "ok"]\n\tpath = o\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result.map((r) => r.name)).toEqual(['ok']);
    });
  });

  describe.each([
    ['t\tb', 't\tb'],
    ['Icon\r', 'Icon\r'],
    ['q\r/f', 'q\r/f'],
  ])('When a section is named %j', (spelled, name) => {
    it('Then the row is kept with its name', () => {
      // Arrange
      const text = `[submodule "${spelled}"]\n\tpath = p\n`;
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([{ name, path: 'p' }]);
    });
  });

  describe('When a section name holds a CR and a double-dot segment', () => {
    it('Then the row is dropped', () => {
      // Arrange
      const text = '[submodule "a\r/../x"]\n\tpath = e\n[submodule "ok"]\n\tpath = o\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result.map((r) => r.name)).toEqual(['ok']);
    });
  });

  describe('When a section name holds a raw LF', () => {
    it('Then the text is refused at that line', () => {
      // Arrange
      const text = '[submodule "a\nb"]\n\tpath = p\n';
      const sut = parseGitmodules;
      // Act
      let caught: unknown;
      try {
        sut(text);
        expect.unreachable();
      } catch (err) {
        caught = err;
      }
      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'CONFIG_PARSE_ERROR',
        line: 1,
        source: '.gitmodules',
        partialSectionName: 'submodule.a',
      });
    });
  });

  describe('When a non-submodule section appears', () => {
    it('Then it is ignored', () => {
      // Arrange
      const text = '[core]\n\tbare = false\n[submodule "a"]\n\tpath = a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result.map((r) => r.name)).toEqual(['a']);
    });
  });

  describe('When a submodule section has no subsection name', () => {
    it('Then it is ignored', () => {
      // Arrange
      const text = '[submodule]\n\tpath = a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('When a non-submodule section carries a safe subsection name', () => {
    it('Then it is dropped rather than parsed as a submodule row', () => {
      // Arrange — the section guard, not the subsection/name guards, must reject
      // this: `[branch "main"]` has a defined, safe subsection, so only the
      // `section !== 'submodule'` check keeps it out of the rows.
      const text = '[branch "main"]\n\tpath = p\n[submodule "a"]\n\tpath = a\n';
      // Act
      const result = parseGitmodules(text);
      // Assert
      expect(result.map((r) => r.name)).toEqual(['a']);
    });
  });

  describe('When the text is malformed', () => {
    it('Then the parse error is labelled with the .gitmodules source', () => {
      // Arrange — a config line starting with a digit is not a valid key head.
      const text = '9bad\n';
      // Act
      let caught: unknown;
      try {
        parseGitmodules(text);
        expect.unreachable();
      } catch (err) {
        caught = err;
      }
      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data.code).toBe('CONFIG_PARSE_ERROR');
      if (data.code === 'CONFIG_PARSE_ERROR') {
        expect(data.source).toBe('.gitmodules');
      }
    });
  });

  describe('When it holds escaped bytes', () => {
    it('Then only the path is shown as the index shows it, one U+FFFD per broken sequence', () => {
      // Arrange
      const text =
        '[submodule "n\uDCE9"]\n\tpath = p\uDCE2\uDC82\n\turl = u\uDCE9\n\tbranch = b\uDCE9\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([
        { name: 'n\uDCE9', path: 'p\uFFFD', url: 'u\uDCE9', branch: 'b\uDCE9' },
      ]);
    });
  });
});

describe('Given a key without a value in .gitmodules', () => {
  const [before, after] = ['[submodule "s"]\n\tpath = sub\n', '\turl = u\n[submodule "t"]\n'];

  describe.each([
    { key: 'path' },
    { key: 'url' },
    { key: 'update' },
    { key: 'branch' },
    { key: 'ignore' },
  ])('When git needs the value of $key', ({ key }) => {
    it('Then the rows of a working file end there and tell the key and its line', () => {
      // Arrange
      const sut = parseWorkingGitmodules;

      // Act
      const result = sut(`${before}\t${key.toUpperCase()}\n${after}\tpath = t\n`);

      // Assert
      expect(result).toStrictEqual([
        { name: 's', path: 'sub', missingValue: { key: `submodule.s.${key}`, line: 3 } },
      ]);
    });

    it('Then the rows of a recorded file end there and tell nothing', () => {
      // Arrange
      const sut = parseGitmodules;

      // Act
      const result = sut(`${before}\t${key}\n${after}\tpath = t\n`);

      // Assert
      expect(result).toStrictEqual([{ name: 's', path: 'sub' }]);
    });
  });

  describe.each([{ key: 'shallow' }, { key: 'fetchRecurseSubmodules' }])(
    'When git needs no value of $key',
    ({ key }) => {
      it('Then the reading goes on', () => {
        // Arrange
        const sut = parseWorkingGitmodules;

        // Act
        const result = sut(`${before}\t${key}\n\turl = u\n`);

        // Assert
        expect(result).toStrictEqual([{ name: 's', path: 'sub', url: 'u' }]);
      });
    },
  );

  describe('When its section has a name git drops', () => {
    it('Then the reading goes on', () => {
      // Arrange
      const sut = parseWorkingGitmodules;

      // Act
      const result = sut(`[submodule "../x"]\n\turl\n${before}`);

      // Assert
      expect(result).toStrictEqual([{ name: 's', path: 'sub' }]);
    });
  });
});

describe('Given the rows of a working .gitmodules', () => {
  describe('When a later row tells a key without a value', () => {
    it('Then they are refused with the key and its line', () => {
      // Arrange
      const rows = [
        { name: 's', path: 'sub' },
        { name: 't', missingValue: { key: 'submodule.t.url', line: 4 } },
      ];
      const sut = assertValuesPresent;
      let caught: unknown;

      // Act
      try {
        sut(rows);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'CONFIG_MISSING_VALUE',
        key: 'submodule.t.url',
        source: '.gitmodules',
        line: 4,
      });
    });
  });

  describe('When none tells one', () => {
    it('Then they are taken', () => {
      // Arrange
      const sut = assertValuesPresent;

      // Act + Assert
      expect(() => sut([{ name: 's', path: 'sub' }])).not.toThrow();
    });
  });
});

describe('Given several sections of one name in .gitmodules', () => {
  describe('When they give different keys', () => {
    it('Then one row holds them all', () => {
      // Arrange
      const text = '[submodule "a"]\n\tpath = p\n[submodule "a"]\n\turl = u\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([{ name: 'a', path: 'p', url: 'u' }]);
    });
  });

  describe('When they give one key twice', () => {
    it('Then the last value stands', () => {
      // Arrange
      const text =
        '[submodule "a"]\n\tpath = p\n\turl = u\n[submodule "a"]\n\tpath = q\n\turl = v\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([{ name: 'a', path: 'q', url: 'v' }]);
    });
  });

  describe('When a refused update mode comes before one git knows', () => {
    it('Then the refused one stands', () => {
      // Arrange
      const text = '[submodule "a"]\n\tupdate = !x\n\tupdate = merge\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([{ name: 'a', update: '!x' }]);
    });
  });

  describe('When a known update mode comes before another', () => {
    it('Then the last one stands', () => {
      // Arrange
      const text = '[submodule "a"]\n\tupdate = merge\n\tupdate = rebase\n';
      const sut = parseGitmodules;
      // Act
      const result = sut(text);
      // Assert
      expect(result).toEqual([{ name: 'a', update: 'rebase' }]);
    });
  });
});

describe('Given rows and a path', () => {
  describe.each([
    { given: 'two names take it', order: ['a:p', 'b:p'], expected: 'b' },
    { given: 'the first name takes it again', order: ['a:p', 'b:p', 'a:p'], expected: 'a' },
    { given: 'its name moves to another path', order: ['a:p', 'a:q'], expected: undefined },
    { given: 'no name takes it', order: ['a:q'], expected: undefined },
    {
      given: 'a name another one followed on it moves away',
      order: ['a:p', 'b:p', 'a:q'],
      expected: undefined,
    },
    {
      given: 'a name another one followed on it takes it again and moves away',
      order: ['a:p', 'b:p', 'a:p', 'b:q'],
      expected: undefined,
    },
    {
      given: 'a name takes it after another one took it away',
      order: ['a:p', 'b:p', 'a:q', 'b:p'],
      expected: 'b',
    },
  ])('When $given', ({ order, expected }) => {
    it(`Then ${expected ?? 'no name'} is there`, () => {
      // Arrange
      const text = order
        .map((pair) => pair.split(':'))
        .map(([name, path]) => `[submodule "${name}"]\n\tpath = ${path}\n`)
        .join('');
      const sut = gitmodulesRowAt;
      // Act
      const result = sut(parseGitmodules(text), 'p');
      // Assert
      expect(result?.name).toBe(expected);
    });
  });

  describe('When a later section gives the name a url only', () => {
    it('Then the path stays with the name that took it last', () => {
      // Arrange
      const text =
        '[submodule "a"]\n\tpath = p\n[submodule "b"]\n\tpath = p\n[submodule "a"]\n\turl = u\n';
      const sut = gitmodulesRowAt;
      // Act
      const result = sut(parseGitmodules(text), 'p');
      // Assert
      expect(result?.name).toBe('b');
    });
  });
});

describe('Given a value of .gitmodules that opens with a dash', () => {
  describe.each([
    { key: 'url', value: '-u./payload', row: { name: 'a' } },
    { key: 'url', value: '-', row: { name: 'a' } },
    { key: 'path', value: '-x', row: { name: 'a' } },
    { key: 'update', value: '-x', row: { name: 'a', update: '-x' } },
    { key: 'branch', value: '-x', row: { name: 'a', branch: '-x' } },
  ])('When the key $key gives $value', ({ key, value, row }) => {
    it('Then a path or a url is as good as absent, and another key keeps it', () => {
      // Arrange
      const sut = parseGitmodules;
      // Act
      const result = sut(`[submodule "a"]\n\t${key} = ${value}\n`);
      // Assert
      expect(result).toStrictEqual([row]);
    });
  });

  describe('When a name another one follows on its path gives it as a path', () => {
    it('Then the name does not take its earlier path again', () => {
      // Arrange
      const text =
        '[submodule "a"]\n\tpath = p\n[submodule "b"]\n\tpath = p\n[submodule "a"]\n\tpath = -x\n';
      const sut = gitmodulesRowAt;
      // Act
      const result = sut(parseGitmodules(text), 'p');
      // Assert
      expect(result?.name).toBe('b');
    });
  });
});
