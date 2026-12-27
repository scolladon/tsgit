import { describe, expect, it } from 'vitest';
import { compareRefNames } from '../../../../src/domain/refs/ref-name-order.js';

/** Adjacent names of git's order, the first sorting first. */
const ADJACENT_PAIRS = [
  { label: 'U+FF21 and U+1F600', first: 'refs/heads/\uFF21', second: 'refs/heads/\u{1F600}' },
  { label: 'U+4E2D and the byte e9', first: 'refs/heads/\u4E2D', second: 'refs/heads/\uDCE9' },
  { label: 'the byte e9 and U+E000', first: 'refs/heads/\uDCE9', second: 'refs/heads/\uE000' },
  { label: 'the bytes 80 and c3', first: 'refs/heads/\uDC80', second: 'refs/heads/\uDCC3' },
  { label: 'the byte c3 and U+00E9', first: 'refs/heads/\uDCC3', second: 'refs/heads/\u00E9' },
];

describe('compareRefNames', () => {
  describe("Given two names adjacent in git's order", () => {
    describe('When the first is compared to the second', () => {
      it.each(ADJACENT_PAIRS)('Then $label sort the first one first', ({ first, second }) => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut(first, second);

        // Assert
        expect(Math.sign(result)).toBe(-1);
      });
    });

    describe('When the second is compared to the first', () => {
      it.each(ADJACENT_PAIRS)('Then $label sort the second one last', ({ first, second }) => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut(second, first);

        // Assert
        expect(Math.sign(result)).toBe(1);
      });
    });
  });

  describe('Given two equal names', () => {
    describe('When they are compared', () => {
      it('Then answers zero', () => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut('refs/heads/\uDCE9', 'refs/heads/\uDCE9');

        // Assert
        expect(result).toBe(0);
      });
    });
  });

  describe('Given a name that is a prefix of the other', () => {
    describe('When they are compared', () => {
      it('Then the prefix sorts first', () => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut('refs/heads/a', 'refs/heads/ab');

        // Assert
        expect(Math.sign(result)).toBe(-1);
      });
    });
  });

  describe('Given two ASCII names', () => {
    describe('When they are compared', () => {
      it('Then answers as `<` does, the upper case first', () => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut('refs/heads/B', 'refs/heads/a');

        // Assert
        expect(Math.sign(result)).toBe(-1);
      });
    });
  });

  describe('Given only the left name holds a unit beyond U+D7FF', () => {
    describe('When they are compared', () => {
      it('Then answers by byte', () => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut('refs/heads/\uDC80', 'refs/heads/\u00E9');

        // Assert
        expect(Math.sign(result)).toBe(-1);
      });
    });
  });

  describe('Given only the right name holds a unit beyond U+D7FF', () => {
    describe('When they are compared', () => {
      it('Then answers by byte', () => {
        // Arrange
        const sut = compareRefNames;

        // Act
        const result = sut('refs/heads/\u00E9', 'refs/heads/\uDC80');

        // Assert
        expect(Math.sign(result)).toBe(1);
      });
    });
  });
});
