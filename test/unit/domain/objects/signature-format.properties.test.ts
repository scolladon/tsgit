import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  SIGNATURE_MARKERS,
  signatureStart,
} from '../../../../src/domain/objects/signature-format.js';

const MARKERS = SIGNATURE_MARKERS.map(([marker]) => marker);

/** Lines drawn from markers, near markers and plain text, with or without a last line feed. */
const arbText = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(
        fc.oneof(
          fc.constantFrom(...MARKERS),
          fc.constantFrom(...MARKERS).map((marker) => ` ${marker}`),
          fc.constantFrom(...MARKERS).map((marker) => `${marker}tail`),
          fc.string({ maxLength: 12 }).filter((line) => !line.includes('\n')),
        ),
        { maxLength: 12 },
      ),
      fc.boolean(),
    )
    .map(([lines, terminated]) => `${lines.join('\n')}${terminated ? '\n' : ''}`);

/** The same answer, read off the split lines. */
const lastOpeningLine = (text: string): number => {
  let offset = 0;
  let found = text.length;
  for (const line of text.split('\n')) {
    if (line !== '' && MARKERS.some((marker) => line.startsWith(marker))) found = offset;
    offset += line.length + 1;
  }
  return found;
};

describe('signature-format properties', () => {
  describe('Given any text made of lines', () => {
    describe('When looking for where the signature starts', () => {
      it('Then it is the offset of the last line that opens one, else the length', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbText(), (text) => {
            const sut = signatureStart;
            expect(sut(text)).toBe(lastOpeningLine(text));
          }),
          { numRuns: 300 },
        );
      });
    });
  });
});
