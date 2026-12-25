import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { charsetDecoder } from '../../../../src/domain/objects/charset.js';

const LATIN1_LABELS = [
  'iso-8859-1',
  'iso8859-1',
  'iso_8859-1',
  'iso_8859-1:1987',
  'iso-ir-100',
  'csisolatin1',
  'latin1',
  'latin-1',
  'l1',
  'cp819',
  'ibm819',
];
const OTHER_LABELS = [
  '',
  'utf-8',
  'utf8',
  'us-ascii',
  'ascii',
  'ansi_x3.4-1968',
  'iso88591',
  'x-cp1252',
  'x-user-defined',
  ' iso-8859-1 ',
  'utf-16',
  'utf-16le',
  'shift_jis',
  'euc-jp',
  'iso-2022-jp',
  'windows-1252',
  'iso-8859-2',
  'koi8-r',
  'cp850',
  'cp437',
  'x-nope',
];

const arbLabel = fc.constantFrom(...LATIN1_LABELS, ...OTHER_LABELS);
const arbBytes = fc.uint8Array({ maxLength: 64 });

describe('charset properties', () => {
  describe('Given a label of the table and any bytes', () => {
    describe('When decoding', () => {
      it('Then the decoder answers without throwing', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbLabel, arbBytes, (label, bytes) => {
            const sut = charsetDecoder;
            expect(() => sut(label)?.(bytes)).not.toThrow();
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a Latin-1 label and any bytes', () => {
    describe('When decoding', () => {
      it('Then each character code equals its byte', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(fc.constantFrom(...LATIN1_LABELS), arbBytes, (label, bytes) => {
            const sut = charsetDecoder;
            const result = sut(label)?.(bytes);
            expect(Array.from(result ?? '', (char) => char.charCodeAt(0))).toEqual([...bytes]);
            expect(result).toBeDefined();
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});
