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

const arbBlank = fc.stringMatching(/^[ \t\n]{0,2}$/);
const arbDirectoryText = fc
  .tuple(
    arbBlank,
    fc.array(fc.constantFrom('a', '.', '..', '', 'a\\b', 'b[1]'), { minLength: 1, maxLength: 4 }),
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
  describe('Given a directory text it accepts', () => {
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
