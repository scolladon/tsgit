import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../../src/domain/error.js';
import { FilePath } from '../../../../src/domain/objects/object-id.js';
import {
  assertConeArguments,
  buildConeSpec,
  coneDirectoryMatcher,
  coneLookup,
  coneMatcher,
  normalizeConeDirs,
  parseCone,
  serializeCone,
} from '../../../../src/domain/sparse/cone.js';
import type { SparseSpec } from '../../../../src/domain/sparse/sparse-pattern.js';

type ConeSpec = Extract<SparseSpec, { mode: 'cone' }>;

const ABOVE_PLANE_ZERO = String.fromCodePoint(0x1f600);
const FULL_WIDTH_TILDE = String.fromCodePoint(0xff5e);

const path = (p: string): FilePath => FilePath.from(p);

describe('assertConeArguments', () => {
  const trackedAmong =
    (...tracked: ReadonlyArray<string>) =>
    (dir: string): boolean =>
      tracked.includes(dir);

  const dataOf = (run: () => void): unknown => {
    try {
      run();
    } catch (error) {
      if (error instanceof TsgitError) return error.data;
      throw error;
    }
    return undefined;
  };

  describe('Given a list with an argument at fault', () => {
    describe('When checked', () => {
      it.each([
        { dirs: ['/d'], directory: '/d', reason: 'leading-slash', label: 'a leading slash' },
        {
          dirs: ['!d'],
          directory: '!d',
          reason: 'leading-exclamation-mark',
          label: 'a leading exclamation mark',
        },
        { dirs: ['a*b'], directory: 'a*b', reason: 'glob-character', label: 'a star' },
        { dirs: ['a?b'], directory: 'a?b', reason: 'glob-character', label: 'a question mark' },
        { dirs: ['a[b'], directory: 'a[b', reason: 'glob-character', label: 'an opening bracket' },
        { dirs: ['a]b'], directory: 'a]b', reason: 'glob-character', label: 'a closing bracket' },
        {
          dirs: ['/d*'],
          directory: '/d*',
          reason: 'leading-slash',
          label: 'a slash before a star',
        },
        {
          dirs: ['!d*'],
          directory: '!d*',
          reason: 'leading-exclamation-mark',
          label: 'an exclamation mark before a star',
        },
        { dirs: ['d', 'f'], directory: 'f', reason: 'tracked-path', label: 'a tracked file' },
        {
          dirs: ['d*', '!d'],
          directory: 'd*',
          reason: 'glob-character',
          label: 'the first of two patterns',
        },
        {
          dirs: ['f', '/d'],
          directory: '/d',
          reason: 'leading-slash',
          label: 'a pattern after a tracked file',
        },
        {
          dirs: ['g', 'f'],
          directory: 'g',
          reason: 'tracked-path',
          label: 'the first of two tracked files',
        },
      ])('Then $label is refused under its own name', ({ dirs, directory, reason }) => {
        // Arrange
        const sut = assertConeArguments;

        // Act
        const result = dataOf(() => sut(dirs, trackedAmong('f', 'g')));

        // Assert
        expect(result).toEqual({ code: 'SPARSE_DIRECTORY_INVALID', directory, reason });
      });
    });
  });

  describe('Given names a cone can hold', () => {
    describe('When checked', () => {
      it.each([
        { dirs: ['d'], label: 'a plain name' },
        { dirs: ['d!'], label: 'an exclamation mark that does not lead' },
        { dirs: ['d/'], label: 'a trailing slash' },
        { dirs: [' f', 'f/'], label: 'a tracked file spelled another way' },
      ])('Then $label is accepted', ({ dirs }) => {
        // Arrange
        const sut = assertConeArguments;

        // Act
        const result = dataOf(() => sut(dirs, trackedAmong('f')));

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('buildConeSpec', () => {
  describe('Given a set of requested directories', () => {
    describe('When built', () => {
      it.each([
        {
          dirs: ['a/b/c'],
          recursive: ['a/b/c'],
          parents: ['a', 'a/b'],
          label: 'a single nested directory: recursive holds it and parents holds its ancestors',
        },
        {
          dirs: ['src/app', 'src/lib'],
          recursive: ['src/app', 'src/lib'],
          parents: ['src'],
          label: 'sibling directories: parents is their shared ancestor',
        },
        {
          dirs: ['docs'],
          recursive: ['docs'],
          parents: [],
          label: 'a root-level directory: parents stays empty (root is implicit)',
        },
      ])('Then $label', ({ dirs, recursive, parents }) => {
        // Arrange + Act
        const result = buildConeSpec(dirs);

        // Assert
        expect([...result.recursive].sort()).toEqual(recursive);
        expect([...result.parents].sort()).toEqual(parents);
      });
    });
  });

  describe('Given directories one of which covers another', () => {
    describe('When built', () => {
      it.each([
        { dirs: ['src', 'src/app'], label: 'the covering directory first: only it is kept' },
        { dirs: ['src/app', 'src'], label: 'the covering directory last: only it is kept' },
        { dirs: ['src', 'src/app/lib'], label: 'the covering directory two levels up' },
        { dirs: ['src', 'src'], label: 'the same directory twice: it is kept once' },
      ])('Then $label', ({ dirs }) => {
        // Arrange
        const sut = buildConeSpec;

        // Act
        const result = sut(dirs);

        // Assert
        expect(result).toEqual({ mode: 'cone', recursive: new Set(['src']), parents: new Set() });
      });
    });
  });

  describe('Given a directory covered below its topmost parent', () => {
    describe('When built', () => {
      it('Then the parents stop at the directory that covers it', () => {
        // Arrange
        const sut = buildConeSpec;

        // Act
        const result = sut(['a/b/c/d', 'a/b']);

        // Assert
        expect(result).toEqual({
          mode: 'cone',
          recursive: new Set(['a/b']),
          parents: new Set(['a']),
        });
      });
    });
  });

  describe('Given a directory many levels deep', () => {
    describe('When built', () => {
      it('Then each level above it is a parent', () => {
        // Arrange
        const sut = buildConeSpec;
        const levels = Array.from({ length: 1000 }, (_, level) => 'a/'.repeat(level));

        // Act
        const result = sut([`${'a/'.repeat(1000)}b`]);

        // Assert
        expect([...result.recursive]).toEqual([`${'a/'.repeat(1000)}b`]);
        expect([...result.parents]).toEqual(levels.map((level) => `${level}a`));
      });
    });
  });

  describe('Given two directories where one name starts with the other', () => {
    describe('When built', () => {
      it('Then both are kept', () => {
        // Arrange
        const sut = buildConeSpec;

        // Act
        const result = sut(['a-b', 'a']);

        // Assert
        expect([...result.recursive]).toEqual(['a-b', 'a']);
        expect([...result.parents]).toEqual([]);
      });
    });
  });

  describe('Given directories that differ in case and ignoreCase', () => {
    describe('When built', () => {
      it.each([
        {
          dirs: ['d', 'D/deep'],
          recursive: ['d'],
          parents: [],
          label: 'a directory covered in another case is dropped',
        },
        {
          dirs: ['d', 'D'],
          recursive: ['d', 'D'],
          parents: [],
          label: 'two spellings of one directory are both kept',
        },
        {
          dirs: ['d/deep', 'D/x'],
          recursive: ['d/deep', 'D/x'],
          parents: ['d'],
          label: 'a parent keeps its first spelling only',
        },
        {
          dirs: ['D/x/y', 'd/x'],
          recursive: ['d/x'],
          parents: ['D'],
          label: 'a parent keeps the spelling of a covered directory that came first',
        },
        {
          dirs: ['D/x', 'd/y/z', 'D/Y/w'],
          recursive: ['D/x', 'd/y/z', 'D/Y/w'],
          parents: ['D', 'd/y'],
          label: 'each level keeps the spelling of the first directory that names it',
        },
      ])('Then $label', ({ dirs, recursive, parents }) => {
        // Arrange
        const sut = buildConeSpec;

        // Act
        const result = sut(dirs, { ignoreCase: true });

        // Assert
        expect([...result.recursive]).toEqual(recursive);
        expect([...result.parents]).toEqual(parents);
      });
    });
  });

  describe('Given directories that differ in case and no ignoreCase', () => {
    describe('When built', () => {
      it('Then both are kept, with the parent of each', () => {
        // Arrange
        const sut = buildConeSpec;

        // Act
        const result = sut(['d', 'D/deep']);

        // Assert
        expect([...result.recursive]).toEqual(['d', 'D/deep']);
        expect([...result.parents]).toEqual(['D']);
      });
    });
  });
});

describe('normalizeConeDirs', () => {
  const NO_BREAK_SPACE = String.fromCodePoint(0xa0);
  const VERTICAL_TAB = '\v';
  const FORM_FEED = '\f';
  const NUL = '\0';

  describe('Given a directory with segments that add nothing to its path', () => {
    describe('When normalized', () => {
      it.each([
        { dir: '/src/app/', normalized: 'src/app', label: 'the outer slashes are dropped' },
        { dir: '//src', normalized: 'src', label: 'every leading slash is dropped' },
        { dir: 'src//', normalized: 'src', label: 'every trailing slash is dropped' },
        { dir: 'src//app', normalized: 'src/app', label: 'an empty segment is dropped' },
        { dir: './src', normalized: 'src', label: 'a leading "." is dropped' },
        { dir: 'src/./app', normalized: 'src/app', label: 'a "." in the middle is dropped' },
        { dir: 'src/../etc', normalized: 'etc', label: '".." drops the segment before it' },
        { dir: 'a/b/../..//c', normalized: 'c', label: 'two ".." drop two segments' },
        { dir: 'a/b/..', normalized: 'a/', label: 'a final ".." leaves its separator' },
        { dir: 'a/b/../', normalized: 'a/', label: 'a slash after a final ".." adds nothing' },
        { dir: 'a/b/.', normalized: 'a/b/', label: 'a final "." leaves its separator' },
        { dir: '/a/b/..//', normalized: 'a/', label: 'the slashes around a final ".." are cut' },
        { dir: 'a/b/.. ', normalized: 'a/', label: 'white space after a final ".." is cut first' },
        { dir: '...', normalized: '...', label: 'three dots are a name' },
      ])('Then $label', ({ dir, normalized }) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut([dir]);

        // Assert
        expect(result).toEqual([normalized]);
      });
    });
  });

  describe('Given a directory with white space around or inside it', () => {
    describe('When normalized', () => {
      it.each([
        { dir: ' d/x', normalized: 'd/x', label: 'a leading space is cut' },
        { dir: 'd ', normalized: 'd', label: 'a trailing space is cut' },
        { dir: '\td\t', normalized: 'd', label: 'the outer tabs are cut' },
        { dir: '\rd\r', normalized: 'd', label: 'the outer carriage returns are cut' },
        { dir: '\nd\n', normalized: 'd', label: 'the outer newlines are cut' },
        { dir: ' \t\r\nd\n\r\t ', normalized: 'd', label: 'a run of them is cut' },
        { dir: 'd /x', normalized: 'd /x', label: 'a space before a slash is kept' },
        { dir: 'd\ne', normalized: 'd\ne', label: 'a newline inside is kept' },
        {
          dir: `${NO_BREAK_SPACE}d${NO_BREAK_SPACE}`,
          normalized: `${NO_BREAK_SPACE}d${NO_BREAK_SPACE}`,
          label: 'a no-break space is kept',
        },
        {
          dir: `${VERTICAL_TAB}d${VERTICAL_TAB}`,
          normalized: `${VERTICAL_TAB}d${VERTICAL_TAB}`,
          label: 'a vertical tab is kept',
        },
        {
          dir: `${FORM_FEED}d${FORM_FEED}`,
          normalized: `${FORM_FEED}d${FORM_FEED}`,
          label: 'a form feed is kept',
        },
      ])('Then $label', ({ dir, normalized }) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut([dir]);

        // Assert
        expect(result).toEqual([normalized]);
      });
    });
  });

  describe('Given a name that holds a glob character', () => {
    describe('When normalized', () => {
      it.each(['srcdir*', 'sr?c', 'b[1]'])('Then %s stays as it is', (dir) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut([dir]);

        // Assert
        expect(result).toEqual([dir]);
      });
    });
  });

  describe('Given an argument that names the root', () => {
    describe('When normalized alone', () => {
      it.each([
        { dir: '', label: 'the empty text' },
        { dir: '/', label: 'a slash' },
        { dir: '//', label: 'two slashes' },
        { dir: '.', label: 'a dot' },
        { dir: 'a/..', label: 'a directory and back' },
        { dir: '  ', label: 'two spaces' },
      ])('Then $label gives an empty list', ({ dir }) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut([dir]);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When normalized after a leading slash and a segment that adds nothing', () => {
      it.each(['/.', '/./', '/a/..', '//.', ' /a/../'])(
        'Then %j is kept as the nameless directory git writes',
        (dir) => {
          // Arrange
          const sut = normalizeConeDirs;

          // Act
          const result = sut([dir]);

          // Assert
          expect(result).toEqual(['']);
        },
      );
    });

    describe('When normalized between two directories', () => {
      it('Then it is left out and the others keep their order', () => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut(['b', '.', 'a']);

        // Assert
        expect(result).toEqual(['b', 'a']);
      });
    });
  });

  describe('Given an argument no cone directory can come from', () => {
    describe('When normalized', () => {
      it.each([
        { dir: '..', reason: 'outside-repository', label: '".." alone' },
        { dir: '../x', reason: 'outside-repository', label: '".." first' },
        { dir: '/..', reason: 'outside-repository', label: '".." after the leading slash' },
        { dir: ' .. ', reason: 'outside-repository', label: '".." between spaces' },
        {
          dir: 'd/../../e',
          reason: 'outside-repository',
          label: '".." once everything is dropped',
        },
        {
          dir: `${'a'.repeat(2000)}/../..`,
          reason: 'outside-repository',
          label: 'a long name, whole',
        },
        { dir: `s${NUL}rc`, reason: 'nul-byte', label: 'a NUL inside a name' },
        { dir: `src${NUL}`, reason: 'nul-byte', label: 'a NUL at the end' },
        { dir: `src${NUL}/..`, reason: 'nul-byte', label: 'a NUL in a segment ".." drops' },
      ])('Then $label is refused with the argument as given', ({ dir, reason }) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        let caught: unknown;
        try {
          sut(['kept', dir]);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'SPARSE_DIRECTORY_INVALID',
          directory: dir,
          reason,
        });
      });
    });
  });

  describe('Given a name that holds a backslash', () => {
    describe('When normalized', () => {
      it.each([
        { options: undefined, normalized: 'src\\app\\x', label: 'it is one name by default' },
        {
          options: { windowsPathSyntax: false },
          normalized: 'src\\app\\x',
          label: 'it is one name without the Windows path syntax',
        },
        {
          options: { windowsPathSyntax: true },
          normalized: 'src/app/x',
          label: 'each backslash is a separator with the Windows path syntax',
        },
      ])('Then $label', ({ options, normalized }) => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut(['src\\app\\x'], options);

        // Assert
        expect(result).toEqual([normalized]);
      });
    });

    describe('When that backslash is the last character and the Windows path syntax is on', () => {
      it('Then it is cut as a trailing separator', () => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        const result = sut(['src\\app\\'], { windowsPathSyntax: true });

        // Assert
        expect(result).toEqual(['src/app']);
      });
    });

    describe('When normalized with the Windows path syntax and a climbing segment', () => {
      it('Then the refusal names the argument as given', () => {
        // Arrange
        const sut = normalizeConeDirs;

        // Act
        let caught: unknown;
        try {
          sut(['d\\..\\..'], { windowsPathSyntax: true });
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'SPARSE_DIRECTORY_INVALID',
          directory: 'd\\..\\..',
          reason: 'outside-repository',
        });
      });
    });
  });
});

describe('coneMatcher', () => {
  describe('Given a cone that includes everything', () => {
    describe('When it asks about a deep path outside every directory', () => {
      it.each([
        { label: 'exact matching', options: {} },
        { label: 'ignoreCase', options: { ignoreCase: true } },
      ])('Then the path is in, with $label', ({ options }) => {
        // Arrange
        const sut = coneMatcher;
        const spec: ConeSpec = { ...buildConeSpec(['a']), full: true };

        // Act
        const result = sut(spec, options)(path('x/y/z'));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a matcher built for the cone `["src/app"]`, and a path', () => {
    describe('When matched', () => {
      it.each([
        { filePath: 'README.md', expected: true, label: 'a root-level file is included' },
        {
          // `src` is a parent of the recursive `src/app`.
          filePath: 'src/index.ts',
          expected: true,
          label: 'a file directly inside a parent directory is included',
        },
        {
          // `src/other` is neither a parent nor under a recursive dir.
          filePath: 'src/other/file.ts',
          expected: false,
          label: 'a file in a non-recursive subdirectory of a parent directory is excluded',
        },
        {
          filePath: 'src/app/main.ts',
          expected: true,
          label: 'a file inside a recursive directory is included',
        },
        {
          // Exercises the ancestor-of-d branch of underRecursive.
          filePath: 'src/app/components/button/index.ts',
          expected: true,
          label: 'a deeply nested file under a recursive directory is included',
        },
        {
          filePath: 'docs/guide.md',
          expected: false,
          label: 'a file fully outside the cone is excluded',
        },
      ])('Then $label', ({ filePath, expected }) => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['src/app']));

        // Act
        const result = sut(path(filePath));

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

/** Cones no verb writes, for a line that would lead to a directory is missing. */
const BROKEN_CHAINS = [
  { text: '/a/b/c/\n', path: 'a/b/c/f', label: 'a directory three levels deep' },
  { text: '/a/b/c/\n', path: 'a/b/c/k/f', label: 'what is below such a directory' },
  { text: '/a/b/\n!/a/b/*/\n', path: 'a/b/f', label: 'a parent two levels deep' },
  {
    text: '/a/b/\n!/a/b/*/\n/a/b/c/\n',
    path: 'a/b/c/f',
    label: 'a directory whose parent is itself out of reach',
  },
  {
    text: '/a/\n!/a/*/\n/a/b/c/k/\n',
    path: 'a/b/c/k/f',
    label: 'a directory two levels below the last parent',
  },
  {
    text: '/a/b/c/k/\n/a/b/c/\n!/a/b/c/*/\n/a/b/\n!/a/b/*/\n',
    path: 'a/b/c/f',
    label: 'a chain of parents that lacks its first one',
  },
];

const WHOLE_CHAINS = [
  { text: '/a/b/\n', path: 'a/b/f', label: 'a directory two levels deep, alone' },
  { text: '/a/b/\n', path: 'a/b/c/k/f', label: 'what is below such a directory' },
  { text: '/a/\n!/a/*/\n/a/b/c/\n', path: 'a/b/c/f', label: 'one level without a line' },
  { text: '/a/b/\n/a/b/c/k/\n', path: 'a/b/c/k/f', label: 'a directory another one covers' },
  {
    text: '/a/b/c/\n/a/b/\n!/a/b/*/\n/a/\n!/a/*/\n',
    path: 'a/b/f',
    label: 'a chain written from its end',
  },
  { text: '/a/b/c/\n/*\n', path: 'a/b/f', label: 'every path of a file whose last line is "/*"' },
];

const specOf = (text: string, options = {}): ConeSpec => {
  const spec = parseCone(text, options);
  if (spec === undefined) throw new Error(`not a cone: ${text}`);
  return spec;
};

describe('coneMatcher over a cone file written by hand', () => {
  describe('Given a file that names no line for a directory on the way', () => {
    describe('When a path below the gap is matched', () => {
      it.each(BROKEN_CHAINS)('Then $label is out', ({ text, path: judged }) => {
        // Arrange
        const sut = coneMatcher;

        // Act
        const result = sut(specOf(text))(path(judged));

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a file whose directories can all be reached', () => {
    describe('When a path of one of them is matched', () => {
      it.each(WHOLE_CHAINS)('Then $label is in', ({ text, path: judged }) => {
        // Arrange
        const sut = coneMatcher;

        // Act
        const result = sut(specOf(text))(path(judged));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given ignoreCase and a chain of parents that differ in case', () => {
    describe('When a path of the last directory is matched', () => {
      it('Then it is in', () => {
        // Arrange
        const sut = coneMatcher;
        const options = { ignoreCase: true };
        const spec = specOf('/A/\n!/A/*/\n/a/B/\n!/a/B/*/\n/a/b/c/\n', options);

        // Act
        const result = sut(spec, options)(path('a/b/c/f'));

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('coneLookup', () => {
  describe('Given a file that names no line for a directory on the way', () => {
    describe('When a path below the gap is looked up', () => {
      it.each(BROKEN_CHAINS)(
        'Then $label is in, for no directory is walked',
        ({ text, path: p }) => {
          // Arrange
          const sut = coneLookup;

          // Act
          const result = sut(specOf(text))(path(p));

          // Assert
          expect(result).toBe(true);
        },
      );
    });

    describe('When a path of no line is looked up', () => {
      it('Then it is out', () => {
        // Arrange
        const sut = coneLookup;

        // Act
        const result = sut(specOf('/a/b/c/\n'))(path('a/b/f'));

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given ignoreCase', () => {
    describe('When a path in another case is looked up', () => {
      it('Then it is in', () => {
        // Arrange
        const sut = coneLookup;

        // Act
        const result = sut(specOf('/a/b/c/\n'), { ignoreCase: true })(path('A/B/C/f'));

        // Assert
        expect(result).toBe(true);
      });
    });
  });
});

describe('serializeCone', () => {
  describe('Given a directory whose name ends with a separator', () => {
    describe('When serialized', () => {
      it.each([
        { dirs: ['a/'], text: '/*\n!/*/\n/a/\n!/a/*/\n/a//\n', label: 'its name is a parent' },
        { dirs: ['a/', 'a'], text: '/*\n!/*/\n/a/\n', label: 'the plain name covers it' },
        { dirs: ['', 'a'], text: '/*\n!/*/\n//\n/a/\n', label: 'a nameless one is two slashes' },
      ])('Then $label', ({ dirs, text }) => {
        // Arrange
        const sut = serializeCone;

        // Act
        const result = sut(buildConeSpec(dirs));

        // Assert
        expect(result).toBe(text);
      });
    });
  });

  describe('Given a directory whose name holds a character git escapes, or a closing bracket', () => {
    describe('When serialized', () => {
      it.each([
        { directory: 's*r', line: '/s\\*r/' },
        { directory: 'q?', line: '/q\\?/' },
        { directory: 'b[1]', line: '/b\\[1]/' },
        { directory: 'w\\s', line: '/w\\\\s/' },
        { directory: '**', line: '/\\*\\*/' },
        { directory: 'c]', line: '/c]/' },
      ])('Then $directory is written as $line', ({ directory, line }) => {
        // Arrange
        const sut = serializeCone;

        // Act
        const result = sut(buildConeSpec([directory]));

        // Assert
        expect(result).toBe(`/*\n!/*/\n${line}\n`);
      });
    });
  });

  describe('Given a parent whose name holds a character git escapes', () => {
    describe('When serialized', () => {
      it('Then it is escaped on both of its lines', () => {
        // Arrange
        const sut = serializeCone;

        // Act
        const result = sut(buildConeSpec(['b[1]/c']));

        // Assert
        expect(result).toBe('/*\n!/*/\n/b\\[1]/\n!/b\\[1]/*/\n/b\\[1]/c/\n');
      });
    });
  });

  describe('Given names whose order changes once they are escaped', () => {
    describe('When serialized', () => {
      it('Then they are in the order of the plain names', () => {
        // Arrange
        const sut = serializeCone;

        // Act
        const result = sut(buildConeSpec(['A', '*']));

        // Assert
        expect(result).toBe('/*\n!/*/\n/\\*/\n/A/\n');
      });
    });
  });

  describe('Given the cone for "src/app" and "docs"', () => {
    describe('When serialized', () => {
      it('Then the parents come before the directories', () => {
        // Arrange
        const cone = buildConeSpec(['src/app', 'docs']);

        // Act
        const result = serializeCone(cone);

        // Assert
        expect(result).toBe('/*\n!/*/\n/src/\n!/src/*/\n/docs/\n/src/app/\n');
      });
    });
  });

  describe('Given directories whose byte order is not their UTF-16 order', () => {
    describe('When serialized', () => {
      it('Then the directories are in byte order', () => {
        // Arrange
        const cone: ConeSpec = {
          mode: 'cone',
          recursive: new Set([ABOVE_PLANE_ZERO, FULL_WIDTH_TILDE, 'a']),
          parents: new Set(),
        };

        // Act
        const result = serializeCone(cone);

        // Assert
        expect(result).toBe(`/*\n!/*/\n/a/\n/${FULL_WIDTH_TILDE}/\n/${ABOVE_PLANE_ZERO}/\n`);
      });
    });
  });

  describe('Given parents whose byte order is not their UTF-16 order', () => {
    describe('When serialized', () => {
      it('Then the parents are in byte order', () => {
        // Arrange
        const cone: ConeSpec = {
          mode: 'cone',
          recursive: new Set(),
          parents: new Set([ABOVE_PLANE_ZERO, FULL_WIDTH_TILDE]),
        };

        // Act
        const result = serializeCone(cone);

        // Assert
        expect(result).toBe(
          `/*\n!/*/\n/${FULL_WIDTH_TILDE}/\n!/${FULL_WIDTH_TILDE}/*/\n/${ABOVE_PLANE_ZERO}/\n!/${ABOVE_PLANE_ZERO}/*/\n`,
        );
      });
    });
  });

  describe('Given a cone with no parents', () => {
    describe('When serialized', () => {
      it('Then no negated wildcard line is emitted', () => {
        // Arrange
        const cone = buildConeSpec(['docs']);

        // Act
        const result = serializeCone(cone);

        // Assert
        expect(result).toBe('/*\n!/*/\n/docs/\n');
      });
    });
  });
});

describe('parseCone', () => {
  describe("Given git's cone-file text", () => {
    describe('When parsed', () => {
      it('Then it round-trips the recursive and parent sets', () => {
        // Arrange
        const original = buildConeSpec(['src/app', 'docs']);
        const text = serializeCone(original);

        // Act
        const result = parseCone(text);

        // Assert
        expect(result).toBeDefined();
        expect([...(result as ConeSpec).recursive].sort()).toEqual(['docs', 'src/app']);
        expect([...(result as ConeSpec).parents].sort()).toEqual(['src']);
      });
    });
  });

  describe('Given a cone file with a trailing blank line', () => {
    describe('When parsed', () => {
      it('Then the blank line is skipped', () => {
        // Arrange
        const text = '/*\n!/*/\n/docs/\n\n';

        // Act
        const result = parseCone(text);

        // Assert
        expect(result).toBeDefined();
        expect([...(result as ConeSpec).recursive]).toEqual(['docs']);
      });
    });
  });

  describe('Given the lines git reads as a cone', () => {
    describe('When parsed', () => {
      it.each([
        { text: '', label: 'an empty file is a cone of the root files' },
        { text: '!/*/\n', label: 'the negated root line alone is a cone of the root files' },
        { text: '/*\n', full: true, label: 'the root line alone includes everything' },
        { text: '!/*/\n/*\n/d/\n', recursive: ['d'], full: true, label: 'the last root line wins' },
        { text: '/*\n/d/\n!/*/\n', recursive: ['d'], label: 'a later negated root line narrows' },
        { text: '/d/\n', recursive: ['d'], label: 'the header may be absent' },
        { text: '/d/\n/*\n!/*/\n', recursive: ['d'], label: 'the header may come last' },
        { text: '#c\n/d/\n', recursive: ['d'], label: 'a comment is skipped' },
        { text: '\n/d/\n\n/e/\n', recursive: ['d', 'e'], label: 'an empty line is skipped' },
        { text: '/d/', recursive: ['d'], label: 'the final newline may be absent' },
        { text: '/d/\r\n', recursive: ['d'], label: 'a trailing CR is cut' },
        { text: '/d/\0x/\n', recursive: ['d'], label: 'the text after a NUL is cut' },
        { text: '/d/  \n', recursive: ['d'], label: 'trailing spaces are cut' },
        { text: '/*  \n', full: true, label: 'trailing spaces are cut from a root line' },
        { text: '/d/  \0x\n', recursive: ['d'], label: 'the spaces before a NUL are cut' },
        { text: '/d/  \r\n', recursive: ['d'], label: 'the spaces before a trailing CR are cut' },
        { text: '/d/\n/d/\n', recursive: ['d'], label: 'a repeated directory is kept once' },
        {
          text: '/d/\n/d/\n!/d/*/\n',
          recursive: ['d'],
          parents: ['d'],
          label: 'a parent line takes back one of two directory lines',
        },
        {
          text: '/d/\n/d/\n!/d/*/\n!/d/*/\n',
          parents: ['d'],
          label: 'a second parent line takes back the other',
        },
        { text: '/d/\n/D/\n', recursive: ['d', 'D'], label: 'two cases are two directories' },
        { text: '/a/m/\n', recursive: ['a/m'], label: 'a nested directory needs no parent line' },
        { text: '/!weird/\n', recursive: ['!weird'], label: 'a name may start with "!"' },
        { text: '/#x/\n', recursive: ['#x'], label: 'a name may start with "#"' },
        { text: '/a//m/\n', recursive: ['a//m'], label: 'a double slash is kept' },
        { text: '/./d/\n', recursive: ['./d'], label: 'a dot segment is kept' },
        { text: '/*/\n', recursive: ['*'], label: 'a star alone is a directory' },
        { text: '/c]/\n', recursive: ['c]'], label: 'a closing bracket needs no escape' },
        { text: '/\\*/\n', recursive: ['*'], label: 'an escaped star alone is a directory' },
        { text: '/s\\*r/\n', recursive: ['s*r'], label: 'an escaped star is a name' },
        { text: '/q\\?/\n', recursive: ['q?'], label: 'an escaped question mark is a name' },
        { text: '/b\\[1]/\n', recursive: ['b[1]'], label: 'an escaped bracket is a name' },
        { text: '/w\\\\s/\n', recursive: ['w\\s'], label: 'an escaped backslash is a name' },
        {
          text: '/w\\\\\\*/\n',
          recursive: ['w\\*'],
          label: 'the escapes are undone left to right',
        },
        {
          text: '/a\\\\[x/\n',
          recursive: ['a\\[x'],
          label: 'only the character before a bracket is judged',
        },
        { text: '/a/\\*/\n', recursive: ['a'], label: 'an escaped star below a directory is cut' },
        { text: '/a/\n!/a/*/\n', parents: ['a'], label: 'the negated line makes a parent' },
        {
          text: '/a/\n/b/\n!/a/*/\n/a/m/\n',
          recursive: ['b', 'a/m'],
          parents: ['a'],
          label: 'the negated line may be far from its directory',
        },
        {
          text: '/a/m/\n/a/\n!/a/*/\n',
          recursive: ['a/m'],
          parents: ['a'],
          label: 'a directory may come before its parent',
        },
        {
          text: '/b\\[1]/\n!/b\\[1]/*/\n',
          parents: ['b[1]'],
          label: 'the name of a parent is unescaped on both lines',
        },
      ])('Then $label', ({ text, recursive = [], parents = [], full }) => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut(text);

        // Assert
        expect(result).toStrictEqual({
          mode: 'cone',
          recursive: new Set(recursive),
          parents: new Set(parents),
          ...(full === undefined ? {} : { full }),
        });
      });
    });
  });

  describe('Given a name whose escaped backslash is followed by an escaped line end', () => {
    describe('When parsed', () => {
      it.each([
        { end: String.fromCodePoint(0x2028), label: 'a line separator' },
        { end: String.fromCodePoint(0x2029), label: 'a paragraph separator' },
        { end: '\r', label: 'a carriage return' },
      ])('Then the backslash before $label is dropped, as before any character', ({ end }) => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut(`/*\n!/*/\n/\\\\\\${end}x/\n`);

        // Assert
        expect([...(result?.recursive ?? [])]).toEqual([`\\${end}x`]);
      });
    });
  });

  describe('Given a line git does not read as a cone', () => {
    describe('When parsed', () => {
      it.each([
        { text: '/d\n', label: 'a line with no closing slash' },
        { text: 'd/\n', label: 'a line with no opening slash' },
        { text: '/\n', label: 'a slash alone' },
        { text: '//\n', label: 'two slashes' },
        { text: '!/*\n', label: 'a negated root line with no closing slash' },
        { text: '!\n', label: 'an exclamation mark alone' },
        { text: '!/d/\n', label: 'a negated directory' },
        { text: '!/a/*/\n', label: 'a parent line with no directory line' },
        { text: '!/a/*/\n/a/\n', label: 'a parent line before its directory line' },
        { text: '/a/\n!/a/*/\n!/a/*/\n', label: 'a parent line twice' },
        { text: '/a/\n!/a/*/\n/a/\n', label: 'a directory that is already a parent' },
        { text: '/A/\n!/a/*/\n', label: 'a parent line in another case' },
        { text: '/a/*/\n', label: 'a star below a directory' },
        { text: '/a/\n/a/*/\n', label: 'a star below a directory already listed' },
        { text: '/d/*\n', label: 'a star with no closing slash' },
        { text: '/d/**/\n', label: 'two stars' },
        { text: '/d/\n!/d/**/\n', label: 'two stars on a parent line' },
        { text: '/**/\n', label: 'two stars alone' },
        { text: '/s\\**r/\n', label: 'an escaped star before another star' },
        { text: '/s*r/\n', label: 'a bare star' },
        { text: '/q?/\n', label: 'a bare question mark' },
        { text: '/d[/\n', label: 'a bare bracket' },
        { text: '/a/b*/\n', label: 'a bare star that ends a name' },
        { text: '/d\\x/\n', label: 'a backslash before a letter' },
        { text: '/d\\]/\n', label: 'a backslash before a closing bracket' },
        { text: '/d\\/\n', label: 'a backslash at the end of a name' },
        { text: '/d\\x\\\\/\n', label: 'a backslash before a letter, then an escaped one' },
        { text: '   \n', label: 'a line of spaces' },
        { text: '\r\n', label: 'a line of one CR' },
        { text: '\0\n', label: 'a line of one NUL' },
        { text: ' #c\n', label: 'a space before a comment mark' },
        { text: '\\#x\n', label: 'an escaped comment mark' },
        { text: '/d/\\ \n', label: 'an escaped trailing space' },
        { text: '/d/\t\n', label: 'a trailing tab' },
        { text: '/d/\r \n', label: 'a CR before a trailing space' },
        { text: '/d/\r\r\n', label: 'a second trailing CR' },
        { text: ' /d/\n', label: 'a leading space' },
      ])('Then $label makes the file no cone', ({ text }) => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut(`/*\n!/*/\n${text}`);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given names that differ by ASCII case and ignoreCase', () => {
    describe('When parsed', () => {
      it.each([
        { text: '/D/\n!/d/*/\n', parents: ['d'], label: 'a parent line keeps its own spelling' },
        {
          text: '/d/\n/D/\n!/d/*/\n',
          recursive: ['d'],
          parents: ['d'],
          label: 'a parent line takes back the last directory line',
        },
        { text: '/d/\n/D/\n', recursive: ['d', 'D'], label: 'both spellings are kept' },
      ])('Then $label', ({ text, recursive = [], parents = [] }) => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut(text, { ignoreCase: true });

        // Assert
        expect(result).toStrictEqual({
          mode: 'cone',
          recursive: new Set(recursive),
          parents: new Set(parents),
        });
      });

      it('Then a parent takes the spelling of its own line, not of its directory line', () => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut('/d/\n!/D/*/\n', { ignoreCase: true });

        // Assert
        expect([...(result?.parents ?? [])]).toEqual(['D']);
      });

      it('Then a directory that is already a parent in another case makes the file no cone', () => {
        // Arrange
        const sut = parseCone;

        // Act
        const result = sut('/D/\n!/D/*/\n/d/\n', { ignoreCase: true });

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given malformed cone-file text', () => {
    describe('When parsed', () => {
      it.each([
        {
          text: '/x\n!/*/\n/docs/\n',
          label: 'a wrong first header line returns undefined',
        },
        {
          text: '/*\n!/x/\n/docs/\n',
          label: 'a wrong second header line returns undefined',
        },
        {
          // `*.ts` is a non-cone pattern, not a directory line.
          text: '/*\n!/*/\n*.ts\n',
          label: 'a body line that is not a "/<d>/" line returns undefined',
        },
        {
          text: '/*\n!/*/\n/src\n',
          label: 'a body line ending without a slash returns undefined',
        },
        {
          text: '/*\n!/*/\n//\n',
          label: 'an empty "//" directory line returns undefined',
        },
        {
          // `!/src/*/` not preceded by its `/src/` line.
          text: '/*\n!/*/\n!/src/*/\n',
          label: 'an orphan negated wildcard line returns undefined',
        },
        {
          text: '/*\n!/*/\n/s\\*r/\n!/s*r/*/\n',
          label: 'a parent line whose name holds an unescaped star returns undefined',
        },
      ])('Then $label', ({ text }) => {
        // Arrange + Act
        const result = parseCone(text);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a "/<d>/" line not followed by its negated wildcard', () => {
    describe('When parsed', () => {
      it('Then d is recursive', () => {
        // Arrange
        const text = '/*\n!/*/\n/src/\n';

        // Act
        const result = parseCone(text);

        // Assert
        expect([...(result as ConeSpec).recursive]).toEqual(['src']);
        expect([...(result as ConeSpec).parents]).toEqual([]);
      });
    });
  });

  describe('Given a cone file with CRLF line endings', () => {
    describe('When parsed', () => {
      it('Then it still parses as cone', () => {
        // Arrange — a `\r\n`-terminated file leaves a trailing `\r` on each line;
        // it must be stripped before the cone-grammar checks.
        const text = '/*\r\n!/*/\r\n/src/\r\n!/src/*/\r\n/src/app/\r\n';

        // Act
        const result = parseCone(text);

        // Assert
        expect(result).toBeDefined();
        expect([...(result as ConeSpec).recursive]).toEqual(['src/app']);
        expect([...(result as ConeSpec).parents]).toEqual(['src']);
      });
    });
  });

  describe('Given a directory line with a mid-line carriage return', () => {
    describe('When parsed', () => {
      it('Then only a trailing CR is stripped (the inner CR survives)', () => {
        // Arrange — `/sr\rc/` carries a `\r` in the MIDDLE of the line, not at its
        // end. The strip is anchored with `$`, so the inner `\r` is preserved and
        // the dir is `sr\rc`. An un-anchored `/\r/` strip would remove it and
        // wrongly yield `src`.
        const text = '/*\n!/*/\n/sr\rc/\n';

        // Act
        const result = parseCone(text);

        // Assert — the inner CR is part of the recursive directory name.
        expect([...(result as ConeSpec).recursive]).toEqual(['sr\rc']);
      });
    });
  });
});

describe('coneMatcher with ignoreCase', () => {
  describe('Given a cone of b with ignoreCase', () => {
    describe('When matching paths that differ from the cone by ASCII case', () => {
      it.each(['B/f', 'B/c/d'])('Then %s is included', (p) => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['b']), { ignoreCase: true });

        // Act
        const result = sut(path(p));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a cone of a/b with ignoreCase', () => {
    describe('When matching a parent directory file and a deep file in other case', () => {
      it.each(['A/x', 'A/B/c/d'])('Then %s is included', (p) => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['a/b']), { ignoreCase: true });

        // Act
        const result = sut(path(p));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a cone of b with ignoreCase and outside paths', () => {
    describe('When matching paths outside the cone', () => {
      it.each([
        { p: 'x/y', expected: false },
        { p: 'TOP', expected: true },
      ])('Then $p yields $expected', ({ p, expected }) => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['b']), { ignoreCase: true });

        // Act
        const result = sut(path(p));

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a cone of a non-ASCII directory with ignoreCase', () => {
    describe('When matching its uppercase form', () => {
      it('Then the non-ASCII letter stays distinct', () => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['é']), { ignoreCase: true });

        // Act
        const result = sut(path('É/f'));

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a cone of b without ignoreCase', () => {
    describe('When matching B/f', () => {
      it('Then it is excluded', () => {
        // Arrange
        const sut = coneMatcher(buildConeSpec(['b']));

        // Act
        const result = sut(path('B/f'));

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});

describe('coneDirectoryMatcher', () => {
  describe('Given a cone that includes everything', () => {
    describe('When it asks about a deep path outside every directory', () => {
      it.each([
        { label: 'exact matching', options: {} },
        { label: 'ignoreCase', options: { ignoreCase: true } },
      ])('Then the path is in, with $label', ({ options }) => {
        // Arrange
        const sut = coneDirectoryMatcher;
        const spec: ConeSpec = { ...buildConeSpec(['a']), full: true };

        // Act
        const result = sut(spec, options)('x/y');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given the cone of a/b', () => {
    describe('When it asks about a/b, a, a/b/c and z', () => {
      it.each([
        ['a/b', true],
        ['a', true],
        ['a/b/c', true],
        ['z', false],
      ])('Then %s is %s', (directory, expected) => {
        // Arrange
        const sut = coneDirectoryMatcher;

        // Act
        const result = sut(buildConeSpec(['a/b']))(directory);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given ignoreCase', () => {
    describe('When it asks about A/B', () => {
      it('Then the directory is in', () => {
        // Arrange
        const sut = coneDirectoryMatcher;

        // Act
        const result = sut(buildConeSpec(['a/b']), { ignoreCase: true })('A/B');

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given no ignoreCase', () => {
    describe('When it asks about A/B', () => {
      it('Then the directory is out', () => {
        // Arrange
        const sut = coneDirectoryMatcher;

        // Act
        const result = sut(buildConeSpec(['a/b']))('A/B');

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});
