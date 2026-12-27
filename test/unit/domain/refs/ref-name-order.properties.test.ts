import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareBytes, encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import { compareRefNames } from '../../../../src/domain/refs/ref-name-order.js';
import { arbRawRefName } from './arbitraries.js';

describe('Given any two ref names holding arbitrary bytes', () => {
  describe('When compareRefNames orders them', () => {
    it('Then answers as the order of their bytes does', () => {
      // Arrange + Act + Assert
      fc.assert(
        fc.property(arbRawRefName(), arbRawRefName(), (a, b) => {
          const sut = compareRefNames;

          const result = sut(a, b);

          expect(Math.sign(result)).toBe(
            Math.sign(compareBytes(encodeEscaped(a), encodeEscaped(b))),
          );
        }),
        { numRuns: 200, endOnFailure: true },
      );
    });
  });
});
