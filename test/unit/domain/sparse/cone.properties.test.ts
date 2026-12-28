import fc from 'fast-check';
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
import { arbCaseMask, flipAsciiCase } from '../path/arbitraries.js';

const NUM_RUNS = 100;
const arbSegment = fc.stringMatching(/^[aAbB]{1,2}$/);
const arbDir = fc.array(arbSegment, { minLength: 1, maxLength: 3 }).map((s) => s.join('/'));
const arbSpec = fc.array(arbDir, { minLength: 1, maxLength: 3 }).map((dirs) => buildConeSpec(dirs));
const arbPath = fc
  .array(arbSegment, { minLength: 1, maxLength: 4 })
  .map((s) => FilePath.from(s.join('/')));
const arbMask = arbCaseMask();

const ROUND_TRIP_RUNS = 200;
const WALK_RUNS = 500;
const STAR = '*';
const arbGlobSegment = fc.stringMatching(/^[ab*?[\]\\!#]{1,3}$/);
/** A star alone below a directory is left out: git reads it back as that directory. */
const arbGlobDir = fc
  .array(arbGlobSegment, { minLength: 1, maxLength: 3 })
  .filter((segments) => segments.lastIndexOf(STAR) < 1)
  .map((segments) => segments.join('/'));
const arbGlobDirs = fc.array(arbGlobDir, { minLength: 1, maxLength: 4 });
const arbShuffledDirs = arbGlobDirs.chain((dirs) =>
  fc.tuple(
    fc.constant(dirs),
    fc.shuffledSubarray(dirs, { minLength: dirs.length, maxLength: dirs.length }),
  ),
);

const BACKSLASH = '\\';
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x2029);
const LINE_ENDS = [LINE_SEPARATOR, PARAGRAPH_SEPARATOR, '\r'];
const UNESCAPE_SEED = 2028;
const UNESCAPE_RUNS = 500;

/** git's own reading: a backslash is dropped and the character after it is kept, whatever it is. */
const unescapedByGit = (written: string): string => {
  const characters = [...written];
  let name = '';
  for (let at = 0; at < characters.length; at += 1) {
    if (characters[at] === BACKSLASH) at += 1;
    name += characters[at];
  }
  return name;
};

/** An escape git accepts, then any character: the pair a reader may fail to undo. */
const arbEscapedPair = fc
  .tuple(
    fc.constantFrom(`${BACKSLASH}${BACKSLASH}${BACKSLASH}`, `${BACKSLASH}${BACKSLASH}`, ''),
    fc.constantFrom(...LINE_ENDS, '*', '?', '[', ' ', '\t', 'x'),
  )
  .map((pair) => pair.join(''));
/** The name starts and ends with a plain letter: no blank to trim and no final wildcard to cut. */
const arbWrittenName = fc
  .array(arbEscapedPair, { minLength: 1, maxLength: 5 })
  .map((pairs) => `a${pairs.join('')}a`);

const arbBlank = fc.stringMatching(/^[ \t\n]{0,2}$/);
const DOTS: ReadonlyArray<string | undefined> = ['.', '..'];
/** A final `.` or `..` is left out: the separator it leaves is cut by the next pass. */
const endsWithName = (segments: ReadonlyArray<string>): boolean =>
  !DOTS.includes(segments.filter((segment) => segment !== '').at(-1));
/** A blank in a segment is left out too: `a/../ d` gives ` d`, whose blank the next pass cuts. */
const arbDirectoryText = fc
  .tuple(
    arbBlank,
    fc
      .array(fc.constantFrom('a', '.', '..', '', 'a\\b', 'b[1]'), { minLength: 1, maxLength: 4 })
      .filter(endsWithName),
    arbBlank,
  )
  .map(([before, segments, after]) => `${before}${segments.join('/')}${after}`);

const normalizedOrRefused = (texts: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  try {
    return normalizeConeDirs(texts);
  } catch (error) {
    if (error instanceof TsgitError) return undefined;
    throw error;
  }
};

describe('coneMatcher properties', () => {
  describe('Given ignoreCase', () => {
    describe('When the path has its ASCII case flipped', () => {
      it('Then the verdict is unchanged', () => {
        fc.assert(
          fc.property(arbSpec, arbPath, arbMask, (spec, p, mask) => {
            // Arrange
            const sut = coneMatcher(spec, { ignoreCase: true });

            // Act
            const result = sut(FilePath.from(flipAsciiCase(p, mask)));

            // Assert
            expect(result).toBe(sut(p));
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });

    describe('When the exact matcher includes a path', () => {
      it('Then the folded matcher includes it too', () => {
        fc.assert(
          fc.property(arbSpec, arbPath, (spec, p) => {
            // Arrange
            const sut = coneMatcher(spec, { ignoreCase: true });

            // Act
            const result = sut(p);

            // Assert
            expect(result || !coneMatcher(spec)(p)).toBe(true);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });

  describe('Given omitted options', () => {
    describe('When compared with ignoreCase false', () => {
      it('Then both matchers agree', () => {
        fc.assert(
          fc.property(arbSpec, arbPath, (spec, p) => {
            // Arrange
            const sut = coneMatcher(spec);

            // Act
            const result = sut(p);

            // Assert
            expect(result).toBe(coneMatcher(spec, { ignoreCase: false })(p));
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});

type HandWritten = Extract<SparseSpec, { mode: 'cone' }>;

/** A cone as a hand can write it: no directory is the parent of another by rule. */
const arbHandWritten = fc
  .tuple(fc.uniqueArray(arbDir, { maxLength: 4 }), fc.uniqueArray(arbDir, { maxLength: 4 }))
  .map(
    ([recursive, parents]): HandWritten => ({
      mode: 'cone',
      recursive: new Set(recursive),
      parents: new Set(parents.filter((dir) => !recursive.includes(dir))),
    }),
  );

/**
 * git's walk of the index: a directory is entered when the cone holds it, or
 * when the directory above it is a parent or the root, and one that is not
 * entered hides everything below it.
 */
const walkedVerdict = ({ recursive, parents }: HandWritten, p: string): boolean => {
  const directories = p.split('/').slice(0, -1);
  let above = '';
  for (const name of directories) {
    const directory = above === '' ? name : `${above}/${name}`;
    if (recursive.has(directory)) return true;
    if (above !== '' && !parents.has(above)) return false;
    above = directory;
  }
  return above === '' || parents.has(above);
};

describe('coneMatcher properties over a cone written by hand', () => {
  describe('Given directories and parents drawn apart', () => {
    describe('When a path of one of them is matched', () => {
      it('Then the verdict is the one of a walk from the root, directory by directory', () => {
        fc.assert(
          fc.property(
            arbHandWritten.chain((spec) =>
              fc.tuple(
                fc.constant(spec),
                fc.constantFrom('a', ...spec.recursive, ...spec.parents),
                arbPath,
              ),
            ),
            ([spec, directory, below]) => {
              // Arrange
              const sut = coneMatcher;
              const judged = `${directory}/${below}`;

              // Act
              const result = sut(spec)(FilePath.from(judged));

              // Assert
              expect(result).toBe(walkedVerdict(spec, judged));
            },
          ),
          { numRuns: WALK_RUNS },
        );
      });
    });
  });
});

describe('coneDirectoryMatcher properties', () => {
  describe.each([
    ['exact', {}],
    ['ignoreCase', { ignoreCase: true }],
  ])('Given %s matching', (_label, options) => {
    describe('When it judges a directory', () => {
      it('Then it agrees with the file matcher on a file inside it', () => {
        fc.assert(
          fc.property(arbSpec, arbDir, (spec, directory) => {
            // Arrange
            const sut = coneDirectoryMatcher;

            // Act
            const result = sut(spec, options)(directory);

            // Assert
            expect(result).toBe(coneMatcher(spec, options)(FilePath.from(`${directory}/f`)));
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});

describe('cone file properties', () => {
  describe('Given directories whose names hold glob characters', () => {
    describe('When their cone is written, then read', () => {
      it('Then the same cone comes back', () => {
        fc.assert(
          fc.property(arbGlobDirs, (dirs) => {
            // Arrange
            const sut = parseCone;
            const spec = buildConeSpec(dirs);

            // Act
            const result = sut(serializeCone(spec));

            // Assert
            expect(result).toStrictEqual(spec);
          }),
          { numRuns: ROUND_TRIP_RUNS },
        );
      });
    });

    describe('When a line git reads as a directory is read', () => {
      it('Then every escape is undone, a line end after a backslash included', () => {
        fc.assert(
          fc.property(arbWrittenName, (written) => {
            // Arrange
            const sut = parseCone;

            // Act
            const result = sut(`/${written}/\n`);

            // Assert
            fc.pre(result !== undefined);
            expect([...result.recursive]).toEqual([unescapedByGit(written)]);
          }),
          { numRuns: UNESCAPE_RUNS, seed: UNESCAPE_SEED },
        );
      });
    });

    describe('When they are given in another order', () => {
      it('Then the same text is written', () => {
        fc.assert(
          fc.property(arbShuffledDirs, ([dirs, shuffled]) => {
            // Arrange
            const sut = serializeCone;

            // Act
            const result = sut(buildConeSpec(shuffled));

            // Assert
            expect(result).toBe(sut(buildConeSpec(dirs)));
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});

describe('normalizeConeDirs properties', () => {
  describe('Given a directory text it accepts, with no blank in a segment and a name as the last one', () => {
    describe('When its result is normalized again', () => {
      it('Then nothing changes', () => {
        fc.assert(
          fc.property(arbDirectoryText, (text) => {
            // Arrange
            const sut = normalizeConeDirs;
            const once = normalizedOrRefused([text]);
            fc.pre(once !== undefined);

            // Act
            const result = sut(once);

            // Assert
            expect(result).toEqual(once);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
