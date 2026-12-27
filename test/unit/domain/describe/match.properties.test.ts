import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { refNameFilter } from '../../../../src/domain/describe/match.js';
import { arbTagName } from './arbitraries.js';

const tagRef = (name: string): string => `refs/tags/${name}`;

/** The name as a pattern that matches it alone. */
const literal = (name: string): string => name.replace(/[*?[\]\\]/g, '\\$&');

describe('refNameFilter properties', () => {
  describe('Given an arbitrary tag name', () => {
    describe('When no pattern is given', () => {
      it('Then its ref is kept', () => {
        // Arrange
        const sut = refNameFilter;

        // Act + Assert
        fc.assert(
          fc.property(arbTagName(), (name) => {
            expect(sut([], [])(tagRef(name))).toBe(true);
          }),
          { numRuns: 100 },
        );
      });
    });

    describe('When the name itself is the match pattern, then the exclude pattern too', () => {
      it('Then its ref is kept, then dropped', () => {
        // Arrange
        const sut = refNameFilter;

        // Act + Assert
        fc.assert(
          fc.property(arbTagName(), (name) => {
            const pattern = literal(name);
            expect(sut([pattern], [])(tagRef(name))).toBe(true);
            expect(sut([pattern], [pattern])(tagRef(name))).toBe(false);
          }),
          { numRuns: 100 },
        );
      });
    });

    describe('When the name follows a namespace no pattern reaches', () => {
      it('Then any pattern of either kind drops its ref', () => {
        // Arrange
        const sut = refNameFilter;

        // Act + Assert
        fc.assert(
          fc.property(arbTagName(), (name) => {
            expect(sut(['*'], [])(`refs/notes/${name}`)).toBe(false);
            expect(sut([], [literal(name)])(`refs/notes/${name}`)).toBe(false);
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});
