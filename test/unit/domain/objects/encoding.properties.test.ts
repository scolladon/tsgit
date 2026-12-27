import fc from 'fast-check';
import { describe, it } from 'vitest';

import {
  bytesEqual,
  concatBytes,
  decodeEscapingInvalid,
  decodePreservingBom,
  encode,
  encodeEscaped,
  hasEscapedBytes,
  latin1Repaired,
  lossyView,
} from '../../../../src/domain/objects/encoding.js';

const ASCII_MAX = 0x7f;
const ESCAPE_BASE = 0xdc00;

const arbBytes = (): fc.Arbitrary<Uint8Array> => fc.uint8Array({ maxLength: 12 });
const arbWellFormed = (): fc.Arbitrary<string> => fc.string({ unit: 'grapheme' });

const NON_CHARACTER = /\p{NChar}/u;

/** Escaped bytes, plain text and non-characters side by side: uniform bytes seldom spell the last. */
const arbEscapedText = (): fc.Arbitrary<string> =>
  fc
    .array(
      fc.oneof(
        arbBytes().map(decodeEscapingInvalid),
        arbWellFormed(),
        fc.constantFrom(
          '\uFDD0',
          '\uFFFE',
          '\u{1FFFF}',
          String.fromCodePoint(0x10fffe),
          '\uFFFD',
          '\uFDF0',
        ),
      ),
      { maxLength: 6 },
    )
    .map((parts) => parts.join(''));

const decodesStrictly = (text: string): string =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(encodeEscaped(text));

describe('surrogate-escape codec properties', () => {
  describe('Given arbitrary bytes', () => {
    describe('When the escaped text is viewed as a lossy decode', () => {
      it('Then it is the text a lossy decode gives', () => {
        // Arrange
        const property = fc.property(
          arbBytes(),
          (bytes) => lossyView(decodeEscapingInvalid(bytes)) === decodePreservingBom(bytes),
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });

    describe('When decoding with escapes then encoding back', () => {
      it('Then the original bytes come back', () => {
        // Arrange
        const property = fc.property(arbBytes(), (bytes) =>
          bytesEqual(encodeEscaped(decodeEscapingInvalid(bytes)), bytes),
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });

    describe('When decoding with escapes', () => {
      it('Then every ascii byte keeps the code-unit offset of its prefix', () => {
        // Arrange
        const property = fc.property(arbBytes(), (bytes) =>
          bytes.every(
            (byte, i) =>
              byte > ASCII_MAX ||
              decodeEscapingInvalid(bytes).charCodeAt(
                decodeEscapingInvalid(bytes.subarray(0, i)).length,
              ) === byte,
          ),
        );

        // Act & Assert
        fc.assert(property, { numRuns: 100 });
      });
    });
  });

  describe('Given an arbitrary well-formed string', () => {
    describe('When encoding and decoding with escapes', () => {
      it('Then it has no escape and both directions are plain UTF-8', () => {
        // Arrange
        const property = fc.property(
          arbWellFormed(),
          (text) =>
            !hasEscapedBytes(text) &&
            decodeEscapingInvalid(encode(text)) === text &&
            bytesEqual(encodeEscaped(text), encode(text)),
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });
  });

  describe('Given well-formed text around a byte no UTF-8 sequence can contain', () => {
    describe('When decoding with escapes', () => {
      it('Then only that byte is escaped and the text around it is kept', () => {
        // Arrange
        const property = fc.property(
          arbWellFormed(),
          fc.constantFrom(0xfe, 0xff),
          arbWellFormed(),
          (before, invalid, after) =>
            decodeEscapingInvalid(
              concatBytes([encode(before), Uint8Array.of(invalid), encode(after)]),
            ) ===
            before + String.fromCharCode(ESCAPE_BASE + invalid) + after,
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });
  });
});

describe('latin1Repaired properties', () => {
  describe('Given arbitrary escaped text', () => {
    describe('When repairing it twice', () => {
      it('Then the second pass changes nothing', () => {
        // Arrange
        const sut = latin1Repaired;
        const property = fc.property(arbEscapedText(), (text) => sut(sut(text)) === sut(text));

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });

    describe('When repairing it once', () => {
      it('Then its bytes are strict UTF-8 without a non-character', () => {
        // Arrange
        const sut = latin1Repaired;
        const property = fc.property(
          arbEscapedText(),
          (text) => !NON_CHARACTER.test(decodesStrictly(sut(text))),
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });
  });

  describe('Given well-formed text without a non-character', () => {
    describe('When repairing it', () => {
      it('Then it is unchanged', () => {
        // Arrange
        const sut = latin1Repaired;
        const property = fc.property(
          arbWellFormed().filter((text) => !NON_CHARACTER.test(text)),
          (text) => sut(text) === text,
        );

        // Act & Assert
        fc.assert(property, { numRuns: 200 });
      });
    });
  });
});
