import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../../src/domain/error.js';
import { FilePath } from '../../../../src/domain/objects/object-id.js';
import {
  buildConeSpec,
  coneDirectoryMatcher,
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
  describe('Given a directory needing separator normalisation', () => {
    describe('When normalized', () => {
      it.each([
        {
          dirs: ['/src/app/'],
          normalized: ['src/app'],
          label: 'leading and trailing slashes are stripped',
        },
        {
          dirs: ['src\\app'],
          normalized: ['src/app'],
          label: 'backslash separators become POSIX slashes',
        },
        // Pins the `+` quantifier in the `/^\/+/` strip regex.
        { dirs: ['//src'], normalized: ['src'], label: 'every leading slash is stripped' },
        // Pins the `+` quantifier in the `/\/+$/` strip regex.
        { dirs: ['src//'], normalized: ['src'], label: 'every trailing slash is stripped' },
      ])('Then $label', ({ dirs, normalized }) => {
        // Arrange + Act
        const result = normalizeConeDirs(dirs);

        // Assert
        expect(result).toEqual(normalized);
      });
    });
  });

  describe('Given a directory string rejected with a specific reason', () => {
    describe('When normalized', () => {
      it.each([
        {
          // `/` normalises to `''`, which splits to a single empty segment.
          dirs: ['/'],
          reason: 'cone directory has an invalid segment: /',
          label: 'a directory that normalises to empty throws an invalid-segment INVALID_OPTION',
        },
        {
          dirs: ['src/./app'],
          reason: 'cone directory has an invalid segment: src/./app',
          label: 'a "." segment throws an invalid-segment INVALID_OPTION',
        },
        {
          dirs: ['srcdir*'],
          reason: 'cone directory must not contain glob metacharacters: srcdir*',
          label: 'a "*" metacharacter throws a glob-metacharacter INVALID_OPTION',
        },
      ])('Then $label', ({ dirs, reason }) => {
        // Arrange + Act
        let caught: unknown;
        try {
          normalizeConeDirs(dirs);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OPTION',
          option: 'patterns',
          reason,
        });
      });
    });
  });

  describe('Given a directory string rejected by the segment grammar', () => {
    describe('When normalized', () => {
      it.each([
        { dirs: ['src/../etc'], label: 'a ".." segment throws INVALID_OPTION' },
        { dirs: ['sr?c'], label: 'a "?" metacharacter throws INVALID_OPTION' },
        // A doubled internal slash leaves an empty segment.
        { dirs: ['src//app'], label: 'an empty segment in the middle throws INVALID_OPTION' },
      ])('Then $label', ({ dirs }) => {
        // Arrange + Act
        let caught: unknown;
        try {
          normalizeConeDirs(dirs);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'patterns',
        });
      });
    });
  });

  describe('Given a 2000-char cone directory with a bad segment', () => {
    describe('When normalized', () => {
      it('Then the reflected name in the error reason is clamped to 128 chars', () => {
        // Arrange — a pathologically long directory name; the error reason must
        // not amplify it into a megabyte-class payload.
        const dirs = [`${'a'.repeat(2000)}/..`];

        // Act
        let caught: unknown;
        try {
          normalizeConeDirs(dirs);
        } catch (error) {
          caught = error;
        }

        // Assert — the reason embeds at most the first 128 chars of the input.
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('INVALID_OPTION');
        if (data.code === 'INVALID_OPTION') {
          expect(data.reason).toBe(`cone directory has an invalid segment: ${'a'.repeat(128)}`);
        }
      });
    });
  });

  describe('Given a cone directory containing a newline', () => {
    describe('When normalized', () => {
      it('Then it throws a control-character INVALID_OPTION', () => {
        // Arrange — a newline in a cone dir would inject extra lines into the
        // serialised `.git/info/sparse-checkout` file.
        const dirs = ['src\napp'];

        // Act
        let caught: unknown;
        try {
          normalizeConeDirs(dirs);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('INVALID_OPTION');
        if (data.code === 'INVALID_OPTION') {
          expect(data.option).toBe('patterns');
          expect(data.reason).toBe('cone directory must not contain control characters: src\napp');
        }
      });
    });
  });
});

describe('coneMatcher', () => {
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

describe('serializeCone', () => {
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
          // `/!weird/` starts and ends with `/`, but the inner `!weird` is
          // rejected because it begins with `!` (an exclusion marker, not a dir).
          text: '/*\n!/*/\n/!weird/\n',
          label: 'a slash-bounded line whose inner part starts with "!" returns undefined',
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
