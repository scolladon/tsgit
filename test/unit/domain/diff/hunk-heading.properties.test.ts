import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { matchFuncRec } from '../../../../src/domain/diff/hunk-heading.js';

const arbLine = fc.uint8Array({ minLength: 0, maxLength: 200 });

describe('Given an arbitrary byte line', () => {
  describe('When matchFuncRec inspects it', () => {
    it('Then it returns undefined or a heading of at most 80 characters, never throwing', () => {
      // Arrange + Act + Assert
      fc.assert(
        fc.property(arbLine, (bytes) => {
          const result = matchFuncRec(bytes);
          if (result !== undefined) {
            expect(typeof result).toBe('string');
            expect(result.length).toBeLessThanOrEqual(80);
          }
        }),
        { numRuns: 100 },
      );
    });
  });
});

const IDENTIFIER_STARTS = [...'AZaz_$'].map((char) => char.charCodeAt(0));

const arbFunctionLine = fc
  .tuple(fc.constantFrom(...IDENTIFIER_STARTS), fc.uint8Array({ minLength: 0, maxLength: 200 }))
  .map(([first, rest]) => Uint8Array.of(first, ...rest));

describe('Given an arbitrary byte line starting with an identifier byte', () => {
  describe('When matchFuncRec inspects it', () => {
    it('Then the bytes of the heading are a prefix of the line, at most 80 long', () => {
      // Arrange
      const sut = matchFuncRec;

      // Act + Assert
      fc.assert(
        fc.property(arbFunctionLine, (bytes) => {
          const heading = new TextEncoder().encode(sut(bytes));

          expect(heading.length).toBeLessThanOrEqual(80);
          expect(Buffer.compare(heading, bytes.subarray(0, heading.length))).toBe(0);
        }),
        { numRuns: 200 },
      );
    });
  });
});
