import { describe, expect, it } from 'vitest';

import { charsetDecoder } from '../../../../src/domain/objects/charset.js';

const bytesOf = (...values: number[]): Uint8Array => new Uint8Array(values);

describe('charset', () => {
  describe.each([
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
  ])('Given the Latin-1 label %s', (label) => {
    describe('When decoding a C1 byte and a high byte', () => {
      it('Then each byte becomes the code point of the same value', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const result = sut(label)?.(bytesOf(0x80, 0xe9));

        // Assert
        expect(result).toBe('\u0080\u00E9');
      });
    });
  });

  describe('Given a Latin-1 label and a text longer than one decoding chunk', () => {
    describe('When decoding it', () => {
      it('Then every byte is read, the last one included', () => {
        // Arrange
        const sut = charsetDecoder;
        const input = new Uint8Array(8193).fill(0xe9);

        // Act
        const result = sut('ISO-8859-1')?.(input);

        // Assert
        expect(result).toBe('\u00E9'.repeat(8193));
      });
    });
  });

  describe.each([
    ['shift_jis', [0x83, 0x65], '\u30C6'],
    ['windows-1252', [0x80], '\u20AC'],
    ['windows-1252', [0xff, 0x41], '\u00FFA'],
    ['cp1252', [0xff], '\u00FF'],
    ['ISO-8859-1', [0x80], '\u0080'],
    ['Latin-1', [0x80], '\u0080'],
    ['Shift_JIS', [0x83, 0x65], '\u30C6'],
    ['iso-8859-2', [0xa1], '\u0104'],
  ])('Given the label %s', (label, bytes, expected) => {
    describe('When decoding bytes of that charset', () => {
      it('Then the text of that charset is returned', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const result = sut(label)?.(bytesOf(...bytes));

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a label whose platform decoder reads a byte order mark', () => {
    describe('When the bytes start with one', () => {
      it('Then it is kept as a character of the text', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const result = sut('unicode-1-1-utf-8')?.(bytesOf(0xef, 0xbb, 0xbf, 0x61));

        // Assert
        expect(result).toBe('\uFEFFa');
      });
    });
  });

  describe('Given a label that names UTF-8 by another alias and bytes that are not UTF-8', () => {
    describe('When decoding', () => {
      it('Then there is no text', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const decode = sut('unicode-1-1-utf-8');
        const result = decode?.(bytesOf(0x63, 0xe9));

        // Assert
        expect(decode).toBeDefined();
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a Shift_JIS lead byte with nothing after it', () => {
    describe('When decoding', () => {
      it('Then there is no text', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const decode = sut('shift_jis');
        const result = decode?.(bytesOf(0x83));

        // Assert
        expect(decode).toBeDefined();
        expect(result).toBeUndefined();
      });
    });
  });

  describe.each([
    '',
    'utf-8',
    'utf8',
    'UTF-8',
    'us-ascii',
    'ascii',
    'ansi_x3.4-1968',
    'iso88591',
    'x-cp1252',
    'x-user-defined',
    'US-ASCII',
    ' ISO-8859-1 ',
    'shift_jis ',
    '\twindows-1252',
    'utf-16',
    'utf-16le',
    'utf-16be',
    'unicode',
    'cp850',
    'cp437',
    'x-nope',
  ])('Given the label %j', (label) => {
    describe('When asking for its decoder', () => {
      it('Then there is none, so the text stays raw', () => {
        // Arrange
        const sut = charsetDecoder;

        // Act
        const result = sut(label);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});
