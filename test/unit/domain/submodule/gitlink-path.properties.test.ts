import { posix } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { relativePathBetween } from '../../../../src/domain/submodule/gitlink-path.js';

const RUNS = 200;

describe('Given two absolute directories', () => {
  describe('When deriving the relative path between them', () => {
    it('Then joining it onto the origin and normalising lands on the target', () => {
      // Arrange
      const segments = fc.array(fc.constantFrom('a', 'b', 'c', 'wt'), {
        minLength: 1,
        maxLength: 5,
      });
      fc.assert(
        fc.property(segments, segments, (fromSegments, toSegments) => {
          const from = `/${fromSegments.join('/')}`;
          const to = `/${toSegments.join('/')}`;

          // Act
          const result = relativePathBetween(from, to);

          // Assert
          expect(posix.normalize(posix.join(from, result))).toBe(to);
        }),
        { numRuns: RUNS },
      );
    });
  });
});
