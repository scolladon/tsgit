/**
 * Property tests for quoteCStyle.
 *
 * Lens 1 (round-trip pair): `unquoteCStyle` is the independently tested reader of
 * the same quoting. It expects an opening quote, so every generated name holds at
 * least one character to escape.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import { quoteCStyle } from '../../../../src/domain/path/quote-path.js';
import { unquoteCStyle } from '../../../../src/domain/storage/alternates.js';

const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const NUM_RUNS = 200;

const arbEscaped = fc.oneof(
  fc.integer({ min: 0, max: FIRST_PRINTABLE - 1 }).map((code) => String.fromCharCode(code)),
  fc.constantFrom(String.fromCharCode(DELETE), '"', '\\'),
);

const arbPart = fc.string({
  unit: fc.oneof(arbEscaped, fc.string({ unit: 'grapheme', maxLength: 1 })),
});

const arbName = fc.tuple(arbPart, arbEscaped, arbPart).map((parts) => parts.join(''));

describe.each(['keep', 'escape'] as const)(
  'quoteCStyle properties, high bytes: %s',
  (highBytes) => {
    describe('Given an arbitrary name holding a character to escape', () => {
      describe('When it is quoted', () => {
        it('Then the reader gives back its bytes', () => {
          // Arrange
          const sut = quoteCStyle;

          // Act & Assert
          fc.assert(
            fc.property(arbName, (name) => {
              const bytes = encodeEscaped(sut(name, highBytes));

              const result = unquoteCStyle(bytes, 0);

              expect(result).toEqual({ value: encodeEscaped(name), end: bytes.length });
            }),
            { numRuns: NUM_RUNS },
          );
        });

        it('Then no control byte is left in it', () => {
          // Arrange
          const sut = quoteCStyle;

          // Act & Assert
          fc.assert(
            fc.property(arbName, (name) => {
              const result = encodeEscaped(sut(name, highBytes));

              expect(
                result.filter((byte) => byte < FIRST_PRINTABLE || byte === DELETE),
              ).toHaveLength(0);
            }),
            { numRuns: NUM_RUNS },
          );
        });
      });
    });
  },
);
