import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseGitBoolean } from '../../../../src/domain/config/config-ini.js';
import { parseRenameDetection } from '../../../../src/domain/config/rename-detection.js';

const isCopyWord = (s: string): boolean => ['copies', 'copy'].includes(s.toLowerCase());

describe('parseRenameDetection properties', () => {
  describe('Given any case-fold of a copy word, When parsed', () => {
    it("Then it is 'copies'", () => {
      // Arrange
      const sut = parseRenameDetection;
      const word = fc.constantFrom('copies', 'copy').chain((w) => fc.mixedCase(fc.constant(w)));

      // Act & Assert
      fc.assert(
        fc.property(word, (value) => {
          expect(sut(value)).toBe('copies');
        }),
        { numRuns: 200 },
      );
    });
  });

  describe('Given a non-copy string in the boolean grammar, When parsed', () => {
    it('Then it follows the boolean value', () => {
      // Arrange
      const sut = parseRenameDetection;
      const arbitrary = fc.oneof(
        fc.string(),
        fc.integer().map(String),
        fc.constantFrom('yes', 'No', 'ON', 'off'),
      );

      // Act & Assert
      fc.assert(
        fc.property(arbitrary, (value) => {
          const parsed = parseGitBoolean(value);
          fc.pre(!isCopyWord(value) && parsed.ok);
          expect(sut(value)).toBe(parsed.ok && parsed.value ? 'renames' : 'off');
        }),
        { numRuns: 50 },
      );
    });
  });

  describe('Given a string outside both grammars, When parsed', () => {
    it('Then it is undefined', () => {
      // Arrange
      const sut = parseRenameDetection;

      // Act & Assert
      fc.assert(
        fc.property(fc.string(), (value) => {
          fc.pre(!isCopyWord(value) && !parseGitBoolean(value).ok);
          expect(sut(value)).toBeUndefined();
        }),
        { numRuns: 50 },
      );
    });
  });
});
