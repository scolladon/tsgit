import { describe, expect, it } from 'vitest';
import { parseRenameDetection } from '../../../../src/domain/config/rename-detection.js';

describe('parseRenameDetection', () => {
  describe('Given a valueless entry, When parsed', () => {
    it("Then it is 'renames'", () => {
      // Arrange
      const sut = parseRenameDetection;

      // Act
      const result = sut(null);

      // Assert
      expect(result).toBe('renames');
    });
  });

  describe.each([
    ['copies', 'copies'],
    ['COPY', 'copies'],
    ['Copy', 'copies'],
    ['true', 'renames'],
    ['yes', 'renames'],
    ['1', 'renames'],
    ['2', 'renames'],
    ['false', 'off'],
    ['', 'off'],
    ['0', 'off'],
    ['maybe', undefined],
    ['copied', undefined],
  ] as const)('Given the value %j, When parsed', (value, expected) => {
    it(`Then it is ${String(expected)}`, () => {
      // Arrange
      const sut = parseRenameDetection;

      // Act
      const result = sut(value);

      // Assert
      expect(result).toBe(expected);
    });
  });
});
