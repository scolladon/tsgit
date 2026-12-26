import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  bytesEqual,
  bytesToHex,
  compareBytes,
  concatBytes,
  decode,
  decodeEscapingInvalid,
  decodePreservingBom,
  decodesLosslessly,
  encode,
  encodeEscaped,
  formatContinuationHeader,
  gitPickerSequenceLength,
  gitPickerValidPrefix,
  hasEscapedBytes,
  hexToBytes,
  indexOf,
  latin1Repaired,
  latin1Text,
  lossyView,
  parseHeaderLine,
  splitHeaderAndMessage,
  wellFormed,
} from '../../../../src/domain/objects/encoding.js';

describe('encoding', () => {
  describe('bytesToHex', () => {
    describe('Given a byte array', () => {
      describe('When converting to hex', () => {
        it.each([
          { bytes: [0xde, 0xad], expected: 'dead' },
          { bytes: [], expected: '' },
        ])('Then returns "$expected"', ({ bytes, expected }) => {
          // Arrange
          const array = new Uint8Array(bytes);

          // Act
          const result = bytesToHex(array);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });

    describe('Given every byte value from 0x00 to 0xff', () => {
      describe('When converting to hex', () => {
        it('Then each byte renders as two lowercase digits, zero-padded', () => {
          // Arrange
          const array = Uint8Array.from({ length: 256 }, (_, byte) => byte);
          const expected = Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');

          // Act
          const result = bytesToHex(array);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('hexToBytes', () => {
    describe('Given a valid hex string', () => {
      describe('When converting to bytes', () => {
        it.each([
          { hex: 'dead', expected: [0xde, 0xad], label: 'a hex string' },
          { hex: '', expected: [], label: 'an empty hex string' },
          { hex: '09af', expected: [0x09, 0xaf], label: 'digits and letters a-f' },
        ])('Then $label returns the correct bytes', ({ hex, expected }) => {
          // Arrange & Act
          const result = hexToBytes(hex);

          // Assert
          expect(result).toEqual(new Uint8Array(expected));
        });
      });
    });

    describe('Given an odd-length hex string', () => {
      describe('When converting to bytes', () => {
        it('Then throws with even length message', () => {
          // Arrange
          const hex = 'abc';

          // Act + Assert
          expect(() => hexToBytes(hex)).toThrow('Hex string must have even length');
        });
      });
    });

    // Each row isolates one boundary of `parseHexDigit`'s digit/letter ranges,
    // at a mix of high/low nibble and byte-pair position, so a StringLiteral or
    // off-by-one mutant on the position, or a range-boundary mutant, cannot survive.
    describe('Given a hex string with an invalid character', () => {
      describe('When converting to bytes', () => {
        it.each([
          { hex: 'zzzz', position: 0, label: 'chars above the letter range (both nibbles)' },
          { hex: 'ABCD', position: 0, label: 'uppercase letters (the gap between digits and a-f)' },
          {
            hex: 'aagb',
            position: 2,
            label: 'a valid high nibble but an above-range low nibble, in the second byte pair',
          },
          { hex: 'az', position: 0, label: 'a valid high nibble but an invalid low nibble' },
          { hex: '.0', position: 0, label: 'a char just below the digit range' },
        ])(
          'Then throws with invalid hex character at position $position for $label',
          ({ hex, position }) => {
            // Arrange & Act + Assert
            expect(() => hexToBytes(hex)).toThrow(`Invalid hex character at position ${position}`);
          },
        );
      });
    });
  });

  describe('compareBytes', () => {
    describe('Given two identical byte arrays', () => {
      describe('When comparing', () => {
        it('Then returns 0', () => {
          // Arrange
          const a = new Uint8Array([1, 2, 3]);
          const b = new Uint8Array([1, 2, 3]);

          // Act
          const result = compareBytes(a, b);

          // Assert
          expect(result).toBe(0);
        });
      });
    });

    describe('Given [0x01] and [0x02]', () => {
      describe('When comparing', () => {
        it('Then returns negative number', () => {
          // Arrange
          const a = new Uint8Array([0x01]);
          const b = new Uint8Array([0x02]);

          // Act
          const result = compareBytes(a, b);

          // Assert
          expect(result).toBeLessThan(0);
        });
      });
    });

    describe('Given [0x02] and [0x01]', () => {
      describe('When comparing', () => {
        it('Then returns positive number', () => {
          // Arrange
          const a = new Uint8Array([0x02]);
          const b = new Uint8Array([0x01]);

          // Act
          const result = compareBytes(a, b);

          // Assert
          expect(result).toBeGreaterThan(0);
        });
      });
    });

    describe('Given [0x01, 0x02] and [0x01]', () => {
      describe('When comparing', () => {
        it('Then returns positive (longer)', () => {
          // Arrange
          const a = new Uint8Array([0x01, 0x02]);
          const b = new Uint8Array([0x01]);

          // Act
          const result = compareBytes(a, b);

          // Assert
          expect(result).toBeGreaterThan(0);
        });
      });
    });
  });

  describe('bytesEqual', () => {
    // Each row isolates one branch: length-mismatch short-circuit, per-byte
    // early-return, and the fallthrough true — b in the length-mismatch row is
    // a strict prefix of a, so the per-byte loop alone would not catch it.
    describe('Given two byte arrays', () => {
      describe('When comparing for equality', () => {
        it.each([
          {
            a: [0x01, 0x02, 0x03],
            b: [0x01, 0x02, 0x03],
            expected: true,
            label: 'identical content',
          },
          { a: [0x01, 0x02], b: [0x01], expected: false, label: 'different length' },
          {
            a: [0x01, 0x02, 0x03],
            b: [0x01, 0x09, 0x03],
            expected: false,
            label: 'equal length differing in one byte',
          },
        ])('Then $label returns $expected', ({ a, b, expected }) => {
          // Arrange
          const arrayA = new Uint8Array(a);
          const arrayB = new Uint8Array(b);

          // Act
          const result = bytesEqual(arrayA, arrayB);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('indexOf', () => {
    describe('Given a byte array and a search start position', () => {
      describe('When searching with indexOf', () => {
        it.each([
          {
            bytes: [10, 20, 30, 40],
            target: 30,
            fromIndex: 0,
            expected: 2,
            label: 'the target is found',
          },
          {
            bytes: [10, 20, 30],
            target: 99,
            fromIndex: 0,
            expected: -1,
            label: 'the target is absent',
          },
          {
            bytes: [10, 20, 30],
            target: 10,
            fromIndex: 100,
            expected: -1,
            label: 'fromIndex is beyond the array length',
          },
          {
            bytes: [10, 20, 30, 40],
            target: 20,
            fromIndex: 1,
            expected: 1,
            label: 'the target sits exactly at fromIndex',
          },
          {
            bytes: [10, 20, 30],
            target: 10,
            fromIndex: 1,
            expected: -1,
            label: 'the target occurs only before fromIndex',
          },
          {
            bytes: [10, 20, 30],
            target: 30,
            fromIndex: 0,
            expected: 2,
            label: 'the target is the last element',
          },
        ])('Then $label, returns $expected', ({ bytes, target, fromIndex, expected }) => {
          // Arrange
          const array = new Uint8Array(bytes);

          // Act
          const result = indexOf(array, target, fromIndex);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('encode / decode', () => {
    describe('Given a string', () => {
      describe('When encoding to bytes', () => {
        it.each([
          { str: 'hello', expected: [104, 101, 108, 108, 111] },
          { str: '', expected: [] },
        ])('Then returns the UTF-8 Uint8Array for "$str"', ({ str, expected }) => {
          // Arrange & Act
          const result = encode(str);

          // Assert
          expect(result).toEqual(new Uint8Array(expected));
        });
      });
    });

    describe('Given a Uint8Array', () => {
      describe('When decoding to string', () => {
        it('Then returns UTF-8 string', () => {
          // Arrange
          const bytes = new Uint8Array([104, 101, 108, 108, 111]);

          // Act
          const result = decode(bytes);

          // Assert
          expect(result).toBe('hello');
        });
      });
    });

    describe('Given multi-byte UTF-8 chars', () => {
      describe('When encoding then decoding', () => {
        it('Then roundtrips correctly', () => {
          // Arrange
          const str = '日本語🚀';

          // Act
          const result = decode(encode(str));

          // Assert
          expect(result).toBe(str);
        });
      });
    });
  });

  describe('decodePreservingBom', () => {
    describe('Given bytes starting with a UTF-8 byte-order mark', () => {
      describe('When decoding', () => {
        it('Then the BOM character (U+FEFF) is kept at the start of the result', () => {
          // Arrange
          const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);

          // Act
          const result = decodePreservingBom(bytes);

          // Assert
          expect(result).toBe('\uFEFFhi');
        });
      });
    });

    describe('Given bytes without a byte-order mark', () => {
      describe('When decoding', () => {
        it('Then it decodes identically to decode', () => {
          // Arrange
          const bytes = new Uint8Array([104, 101, 108, 108, 111]);

          // Act
          const result = decodePreservingBom(bytes);

          // Assert
          expect(result).toBe(decode(bytes));
        });
      });
    });
  });

  describe('lossyView', () => {
    describe('Given an escaped text', () => {
      describe('When viewed', () => {
        it.each([
          { holding: 'no escape', text: 'caf\u00e9', expected: 'caf\u00e9' },
          { holding: 'one escaped byte', text: 'caf\uDCE9', expected: 'caf\uFFFD' },
          { holding: 'the bytes of one cut sequence', text: '\uDCE2\uDC82', expected: '\uFFFD' },
          {
            holding: 'two bytes no sequence starts with',
            text: '\uDCFF\uDCFE',
            expected: '\uFFFD\uFFFD',
          },
          { holding: 'a byte order mark first', text: '\uFEFFa\uDCE9', expected: '\uFEFFa\uFFFD' },
        ])('Then a text holding $holding reads as its bytes decode', ({ text, expected }) => {
          // Arrange
          const sut = lossyView;

          // Act
          const result = sut(text);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('splitHeaderAndMessage', () => {
    describe('Given text', () => {
      describe('When splitting', () => {
        it.each([
          {
            text: 'header1\nheader2\n\nmessage body',
            expected: { headerPart: 'header1\nheader2', message: 'message body' },
            label: 'a blank line separates headerPart and message',
          },
          {
            text: 'header only',
            expected: { headerPart: 'header only', message: '' },
            label: 'no blank line leaves message empty',
          },
        ])('Then $label', ({ text, expected }) => {
          // Arrange & Act
          const result = splitHeaderAndMessage(text);

          // Assert
          expect(result).toEqual(expected);
        });
      });
    });
  });

  describe('formatContinuationHeader', () => {
    describe('Given single-line value', () => {
      describe('When formatting', () => {
        it('Then returns key + space + value', () => {
          // Arrange & Act
          const result = formatContinuationHeader('gpgsig', 'value');

          // Assert
          expect(result).toBe('gpgsig value');
        });
      });
    });

    describe('Given multi-line value', () => {
      describe('When formatting', () => {
        it('Then continuation lines are prefixed with space', () => {
          // Arrange & Act
          const result = formatContinuationHeader('gpgsig', 'line1\nline2\nline3');

          // Assert
          expect(result).toBe('gpgsig line1\n line2\n line3');
        });
      });
    });

    // Each row isolates one condition of the `key.includes('\n') ||
    // key.includes(' ') || key === ''` guard.
    describe('Given an invalid key', () => {
      describe('When formatting', () => {
        it.each([
          { key: 'bad\nkey', label: 'containing a newline' },
          { key: 'bad key', label: 'containing a space' },
          { key: '', label: 'empty' },
        ])('Then throws for a key $label', ({ key }) => {
          // Arrange & Act & Assert
          expect(() => formatContinuationHeader(key, 'value')).toThrow('invalid header key');
        });
      });
    });
  });

  describe('parseHeaderLine', () => {
    describe('Given a line', () => {
      describe('When parsing', () => {
        it.each([
          {
            line: 'key value here',
            expected: { key: 'key', value: 'value here' },
            label: 'with a space, the key and value are split',
          },
          {
            line: 'keyonly',
            expected: { key: 'keyonly', value: '' },
            label: 'without a space, the value is the empty string',
          },
        ])('Then $label', ({ line, expected }) => {
          // Arrange & Act
          const result = parseHeaderLine(line);

          // Assert
          expect(result).toEqual(expected);
        });
      });
    });
  });

  describe('property-based tests', () => {
    describe('Given the roundtrip property "bytesToHex(hexToBytes(hex)) === hex for any valid even-length hex string"', () => {
      describe('When sampled', () => {
        it('Then it holds', () => {
          // Arrange
          fc.assert(
            fc.property(
              fc.uint8Array({ minLength: 0, maxLength: 100 }).map((bytes) =>
                Array.from(bytes)
                  .map((b) => b.toString(16).padStart(2, '0'))
                  .join(''),
              ),
              (hex) => {
                // Act
                const result = bytesToHex(hexToBytes(hex));

                // Assert
                expect(result).toBe(hex);
              },
            ),
          );
        });
      });
    });

    describe('Given the roundtrip property "hexToBytes(bytesToHex(bytes)) equals original bytes"', () => {
      describe('When sampled', () => {
        it('Then it holds', () => {
          // Arrange
          fc.assert(
            fc.property(fc.uint8Array({ minLength: 0, maxLength: 100 }), (bytes) => {
              // Act
              const result = hexToBytes(bytesToHex(bytes));

              // Assert
              expect(result).toEqual(bytes);
            }),
          );
        });
      });
    });

    describe('Given the reflexive property "compareBytes(a, a) === 0 for any array"', () => {
      describe('When checked', () => {
        it('Then it holds', () => {
          // Arrange
          fc.assert(
            fc.property(fc.uint8Array({ minLength: 0, maxLength: 100 }), (a) => {
              // Act
              const result = compareBytes(a, a);

              // Assert
              expect(result).toBe(0);
            }),
          );
        });
      });
    });

    describe('Given the antisymmetric property "Math.sign(compareBytes(a, b)) === -Math.sign(compareBytes(b, a))"', () => {
      describe('When checked', () => {
        it('Then it holds', () => {
          // Arrange
          fc.assert(
            fc.property(
              fc.uint8Array({ minLength: 0, maxLength: 50 }),
              fc.uint8Array({ minLength: 0, maxLength: 50 }),
              (a, b) => {
                // Act
                const ab = compareBytes(a, b);
                const ba = compareBytes(b, a);

                // Assert
                if (ab === 0) {
                  expect(ba).toBe(0);
                } else {
                  expect(Math.sign(ab)).toBe(-Math.sign(ba));
                }
              },
            ),
          );
        });
      });
    });
  });

  describe('concatBytes', () => {
    describe('Given an empty list of parts', () => {
      describe('When concatenating', () => {
        it('Then returns a zero-length buffer', () => {
          // Arrange
          const parts: ReadonlyArray<Uint8Array> = [];

          // Act
          const result = concatBytes(parts);

          // Assert
          expect(result).toEqual(new Uint8Array(0));
        });
      });
    });

    describe('Given several byte parts', () => {
      describe('When concatenating', () => {
        it('Then the parts land in order with additive length', () => {
          // Arrange
          const parts = [
            Uint8Array.of(1, 2),
            new Uint8Array(0),
            Uint8Array.of(3),
            Uint8Array.of(4, 5),
          ];

          // Act
          const result = concatBytes(parts);

          // Assert
          expect(result).toEqual(Uint8Array.of(1, 2, 3, 4, 5));
        });
      });
    });
  });

  describe('decodesLosslessly', () => {
    const cases: ReadonlyArray<readonly [string, number[], boolean]> = [
      ['ascii', [0x61, 0x2e, 0x74], true],
      ['a valid two-byte sequence', [0xc3, 0xa9], true],
      ['a leading byte-order mark', [0xef, 0xbb, 0xbf, 0x61], true],
      ['a literal replacement character', [0xef, 0xbf, 0xbd], true],
      ['a lone 0xff', [0xff], false],
      ['a lone continuation byte', [0x80], false],
      ['a truncated sequence', [0xc3], false],
      ['an overlong sequence', [0xc0, 0xaf], false],
      ['an encoded surrogate', [0xed, 0xa0, 0x80], false],
      ['a byte above the unicode range', [0xf5], false],
    ];

    describe.each(cases)('Given %s', (_label, input, expected) => {
      describe('When checking the decoded view against the raw bytes', () => {
        it(`Then it is ${expected ? 'lossless' : 'lossy'}`, () => {
          // Arrange
          const raw = Uint8Array.from(input);
          const text = decodePreservingBom(raw);

          // Act
          const result = decodesLosslessly(text, raw);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('decodeEscapingInvalid', () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<number>, string]> = [
      ['a rejected lead byte before ascii', [0xff, 0x2e, 0x74], '\uDCFF.t'],
      ['a lone continuation byte', [0x80], '\uDC80'],
      ['four continuation bytes', [0x80, 0x80, 0x80, 0x80], '\uDC80\uDC80\uDC80\uDC80'],
      ['a truncated two-byte lead', [0xc3], '\uDCC3'],
      ['an overlong two-byte lead', [0xc0, 0xaf], '\uDCC0\uDCAF'],
      ['an encoded surrogate', [0xed, 0xa0, 0x80], '\uDCED\uDCA0\uDC80'],
      ['a byte above the unicode range', [0xf5], '\uDCF5'],
      ['a truncated three-byte sequence', [0xe2, 0x80, 0x41], '\uDCE2\uDC80A'],
      ['a valid non-character code point', [0xef, 0xbf, 0xbe], '￾'],
      ['a literal replacement character', [0xef, 0xbf, 0xbd], '�'],
      ['a leading byte-order mark', [0xef, 0xbb, 0xbf, 0x61], '﻿a'],
      ['a valid astral sequence', [0xf0, 0x90, 0x82, 0x80], '\u{10080}'],
      ['an overlong lead C1 then an invalid byte', [0xc1, 0xbf, 0xff], '\uDCC1\uDCBF\uDCFF'],
      ['the lowest two-byte sequence then an invalid byte', [0xc2, 0x80, 0xff], '\u0080\uDCFF'],
      ['the highest two-byte sequence then an invalid byte', [0xdf, 0xbf, 0xff], '\u07FF\uDCFF'],
      ['a mid two-byte sequence then an invalid byte', [0xc3, 0x80, 0xff], '\u00C0\uDCFF'],
      [
        'the lowest three-byte sequence then an invalid byte',
        [0xe0, 0xa0, 0x80, 0xff],
        '\u0800\uDCFF',
      ],
      ['an overlong three-byte sequence', [0xe0, 0x9f, 0xbf], '\uDCE0\uDC9F\uDCBF'],
      [
        'the lowest four-byte sequence then an invalid byte',
        [0xf0, 0x90, 0x80, 0x80, 0xff],
        '\u{10000}\uDCFF',
      ],
      ['an overlong four-byte sequence', [0xf0, 0x8f, 0xbf, 0xbf], '\uDCF0\uDC8F\uDCBF\uDCBF'],
      [
        'the highest code point then an invalid byte',
        [0xf4, 0x8f, 0xbf, 0xbf, 0xff],
        '\u{10FFFF}\uDCFF',
      ],
      [
        'a four-byte sequence above the unicode range',
        [0xf4, 0x90, 0x80, 0x80],
        '\uDCF4\uDC90\uDC80\uDC80',
      ],
      ['a lead above the four-byte range', [0xf5, 0x80, 0x80, 0x80], '\uDCF5\uDC80\uDC80\uDC80'],
    ];

    describe.each(cases)('Given %s', (_label, input, expected) => {
      describe('When decoding with escapes', () => {
        it('Then each rejected byte becomes a lone low surrogate', () => {
          // Arrange
          const sut = Uint8Array.from(input);

          // Act
          const result = decodeEscapingInvalid(sut);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('Given more characters than fit in one call, valid and rejected ones mixed', () => {
    describe('When decoding with escapes then encoding back', () => {
      it('Then no character is lost where one call ends and the next starts', () => {
        // Arrange
        const sut = decodeEscapingInvalid;
        const repeats = 100_000;
        const bytes = Uint8Array.from(
          Array.from({ length: repeats }, () => [0x61, 0xe9, 0xc3, 0xa9]).flat(),
        );

        // Act
        const result = sut(bytes);

        // Assert
        expect(result === 'a\uDCE9\u00E9'.repeat(repeats)).toBe(true);
        // A failing `toEqual` spends minutes on the diff of this many bytes.
        expect(Buffer.compare(encodeEscaped(result), bytes)).toBe(0);
      });
    });
  });

  describe('encodeEscaped', () => {
    const cases: ReadonlyArray<readonly [string, string, ReadonlyArray<number>]> = [
      ['a lone escape before ascii', '\uDCFF.t', [0xff, 0x2e, 0x74]],
      [
        'an astral pair whose low half is in the escape range',
        '\u{10080}',
        [0xf0, 0x90, 0x82, 0x80],
      ],
      [
        'an astral pair in the escape range next to a lone escape',
        '\u{10080}\uDCFF',
        [0xf0, 0x90, 0x82, 0x80, 0xff],
      ],
      ['a lone high surrogate', '\uD800', [0xef, 0xbf, 0xbd]],
      ['a lone low surrogate outside the escape range', '\uDC41', [0xef, 0xbf, 0xbd]],
      [
        'an astral pair ending at the escape range start then a lone escape',
        '\u{10FC80}\uDCFF',
        [0xf4, 0x8f, 0xb2, 0x80, 0xff],
      ],
      [
        'a lone low surrogate just below the escape range then a lone escape',
        '\uDC7F\uDC80',
        [0xef, 0xbf, 0xbd, 0x80],
      ],
    ];

    describe.each(cases)('Given %s', (_label, input, expected) => {
      describe('When encoding with escapes', () => {
        it('Then a lone escape returns its byte and the rest is UTF-8', () => {
          // Arrange
          const sut = input;

          // Act
          const result = encodeEscaped(sut);

          // Assert
          expect(Array.from(result)).toEqual(expected);
        });
      });
    });
  });

  describe('hasEscapedBytes', () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      ['a lone escape', '\uDCFF', true],
      ['an escape after ascii', 'a\uDC80', true],
      ['an astral pair', '\u{10080}', false],
      ['a lone low surrogate outside the escape range', '\uDC41', false],
      ['the replacement character', '�', false],
      ['the empty string', '', false],
    ];

    describe.each(cases)('Given %s', (_label, input, expected) => {
      describe('When looking for escaped bytes', () => {
        it(`Then it is ${expected}`, () => {
          // Arrange
          const sut = input;

          // Act
          const result = hasEscapedBytes(sut);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('wellFormed', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['a lone low surrogate', '\uDCFF.txt', '\uFFFD.txt'],
      ['a lone high surrogate', 'a\uD800b', 'a\uFFFDb'],
      ['a valid pair', '\u{1F600}', '\u{1F600}'],
      ['a byte order mark', '\uFEFFa', '\uFEFFa'],
      ['a well-formed string', 'src/a.ts', 'src/a.ts'],
    ];

    describe.each(cases)('Given %s', (_label, input, expected) => {
      describe('When normalising', () => {
        it(`Then it is ${JSON.stringify(expected)}`, () => {
          // Arrange
          const sut = wellFormed;

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('gitPickerSequenceLength', () => {
    describe("Given byte sequences git's UTF-8 picker accepts or rejects", () => {
      describe('When the accepted length at an offset is measured', () => {
        it.each([
          { label: 'accepts ASCII', bytes: [0x61], at: 0, expected: 1 },
          { label: 'accepts lowest 2-byte', bytes: [0xc2, 0x80], at: 0, expected: 2 },
          { label: 'accepts valid 2-byte', bytes: [0xc3, 0xa9], at: 0, expected: 2 },
          { label: 'accepts E0 overlong boundary', bytes: [0xe0, 0xa0, 0x80], at: 0, expected: 3 },
          { label: 'accepts U+200C', bytes: [0xe2, 0x80, 0x8c], at: 0, expected: 3 },
          { label: 'accepts valid 3-byte', bytes: [0xe2, 0x98, 0x83], at: 0, expected: 3 },
          { label: 'accepts surrogate boundary', bytes: [0xed, 0x9f, 0xbf], at: 0, expected: 3 },
          {
            label: 'accepts non-character boundary second byte',
            bytes: [0xef, 0xbe, 0xbf],
            at: 0,
            expected: 3,
          },
          { label: 'accepts literal U+FFFD', bytes: [0xef, 0xbf, 0xbd], at: 0, expected: 3 },
          {
            label: 'accepts F0 overlong boundary',
            bytes: [0xf0, 0x90, 0x80, 0x80],
            at: 0,
            expected: 4,
          },
          { label: 'accepts valid 4-byte', bytes: [0xf0, 0x9f, 0x98, 0x80], at: 0, expected: 4 },
          {
            label: 'accepts 4-byte whose first three bytes compute to U+200C',
            bytes: [0xf2, 0x80, 0x8c, 0x80],
            at: 0,
            expected: 4,
          },
          { label: 'accepts U+10FFFF', bytes: [0xf4, 0x8f, 0xbf, 0xbf], at: 0, expected: 4 },
          { label: 'rejects lead at or above FE', bytes: [0xff], at: 0, expected: 0 },
          { label: 'rejects lead FE', bytes: [0xfe], at: 0, expected: 0 },
          {
            label: 'rejects lowest lead at or above F8',
            bytes: [0xf8, 0x80, 0x80, 0x80, 0x80],
            at: 0,
            expected: 0,
          },
          { label: 'rejects stray continuation', bytes: [0x80], at: 0, expected: 0 },
          { label: 'rejects C0 lead', bytes: [0xc0, 0x80], at: 0, expected: 0 },
          { label: 'rejects C1 lead', bytes: [0xc1, 0xbf], at: 0, expected: 0 },
          { label: 'rejects truncated 2-byte', bytes: [0xc2], at: 0, expected: 0 },
          { label: 'rejects truncated 3-byte', bytes: [0xe2, 0x80], at: 0, expected: 0 },
          { label: 'rejects bad third byte', bytes: [0xe2, 0x80, 0x41], at: 0, expected: 0 },
          { label: 'rejects bad second byte', bytes: [0xe2, 0xc0, 0x8c], at: 0, expected: 0 },
          { label: 'rejects ASCII second byte', bytes: [0xe2, 0x78], at: 0, expected: 0 },
          { label: 'rejects E0 overlong', bytes: [0xe0, 0x80, 0xaf], at: 0, expected: 0 },
          { label: 'rejects truncated E0', bytes: [0xe0, 0x80], at: 0, expected: 0 },
          { label: 'rejects surrogate', bytes: [0xed, 0xa0, 0x80], at: 0, expected: 0 },
          { label: 'rejects U+FFFE', bytes: [0xef, 0xbf, 0xbe], at: 0, expected: 0 },
          { label: 'rejects U+FFFF', bytes: [0xef, 0xbf, 0xbf], at: 0, expected: 0 },
          { label: 'rejects bad fourth byte', bytes: [0xf0, 0x9f, 0x98, 0x41], at: 0, expected: 0 },
          { label: 'rejects F0 overlong', bytes: [0xf0, 0x80, 0x80, 0x80], at: 0, expected: 0 },
          { label: 'rejects above U+10FFFF', bytes: [0xf4, 0x90, 0x80, 0x80], at: 0, expected: 0 },
          { label: 'rejects lead above F4', bytes: [0xf5, 0x80, 0x80, 0x80], at: 0, expected: 0 },
          {
            label: 'accepts 3-byte at offset 1',
            bytes: [0x61, 0xe2, 0x80, 0x8c],
            at: 1,
            expected: 3,
          },
          {
            label: 'rejects non-character at offset 1',
            bytes: [0x61, 0xef, 0xbf, 0xbe],
            at: 1,
            expected: 0,
          },
          {
            label: 'accepts U+FFFD at offset 1',
            bytes: [0x61, 0xef, 0xbf, 0xbd],
            at: 1,
            expected: 3,
          },
          { label: 'rejects the end of bytes', bytes: [0x61], at: 1, expected: 0 },
        ])('Then $label yields $expected', ({ bytes, at, expected }) => {
          // Arrange
          const sut = gitPickerSequenceLength;
          const input = Uint8Array.from(bytes);

          // Act
          const result = sut(input, at);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('gitPickerValidPrefix', () => {
    describe("Given byte sequences git's UTF-8 picker accepts or rejects", () => {
      describe('When the valid prefix is measured', () => {
        it.each([
          { label: 'empty', bytes: [], expected: 0 },
          { label: 'ASCII only', bytes: [0x61, 0x62], expected: 2 },
          { label: 'DEL', bytes: [0x7f], expected: 1 },
          { label: 'lowest 2-byte', bytes: [0xc2, 0x80], expected: 2 },
          { label: 'highest 2-byte', bytes: [0xdf, 0xbf], expected: 2 },
          { label: 'lowest 3-byte', bytes: [0xe0, 0xa0, 0x80], expected: 3 },
          { label: 'continuation above range', bytes: [0xc3, 0xc0], expected: 0 },
          { label: 'valid 2-byte', bytes: [0xc3, 0xa9], expected: 2 },
          { label: 'valid 3-byte', bytes: [0xe2, 0x80, 0x8c], expected: 3 },
          { label: 'valid 4-byte', bytes: [0xf0, 0x90, 0x80, 0x80], expected: 4 },
          { label: 'U+10FFFF', bytes: [0xf4, 0x8f, 0xbf, 0xbf], expected: 4 },
          { label: 'U+3FFFF', bytes: [0xf0, 0xbf, 0xbf, 0xbf], expected: 4 },
          { label: 'U+FFFD', bytes: [0xef, 0xbf, 0xbd], expected: 3 },
          { label: 'C0 lead', bytes: [0x61, 0xc0, 0xaf], expected: 1 },
          { label: 'C1 lead', bytes: [0xc1, 0xbf], expected: 0 },
          { label: 'stray continuation', bytes: [0x61, 0x80], expected: 1 },
          { label: 'E0 overlong', bytes: [0xe0, 0x9f, 0xbf], expected: 0 },
          { label: 'surrogate ED A0', bytes: [0xed, 0xa0, 0x80], expected: 0 },
          { label: 'ED 9F is not a surrogate', bytes: [0xed, 0x9f, 0xbf], expected: 3 },
          { label: 'U+FFFE', bytes: [0xef, 0xbf, 0xbe], expected: 0 },
          { label: 'U+FFFF', bytes: [0xef, 0xbf, 0xbf], expected: 0 },
          { label: 'F0 overlong', bytes: [0xf0, 0x8f, 0x80, 0x80], expected: 0 },
          { label: 'F4 beyond Unicode', bytes: [0xf4, 0x90, 0x80, 0x80], expected: 0 },
          { label: 'F5 lead', bytes: [0xf5, 0x80, 0x80, 0x80], expected: 0 },
          { label: 'truncated 3-byte', bytes: [0x61, 0xe2, 0x80], expected: 1 },
          { label: 'bad continuation', bytes: [0xc3, 0x28], expected: 0 },
          { label: 'bad third byte', bytes: [0xe2, 0x80, 0x28], expected: 0 },
        ])('Then $label yields $expected', ({ bytes, expected }) => {
          // Arrange
          const sut = gitPickerValidPrefix;
          const input = Uint8Array.from(bytes);

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('latin1Text', () => {
    describe('Given bytes of every value, shorter and longer than one chunk', () => {
      describe('When reading them', () => {
        it.each([0, 1, 8191, 8192, 8193, 16385, 1048577])(
          'Then %i bytes read as the code points of their values',
          (length) => {
            // Arrange
            const sut = latin1Text;
            const input = Uint8Array.from({ length }, (_, at) => (at * 7) % 256);

            // Act
            const result = sut(input);

            // Assert
            expect(result).toBe(Buffer.from(input).toString('latin1'));
          },
        );
      });
    });
  });

  describe('latin1Repaired', () => {
    describe('Given a sequence git accepts', () => {
      describe('When repairing its escaped form', () => {
        it.each([
          { label: 'lowest ascii', bytes: [0x01] },
          { label: 'highest ascii', bytes: [0x7f] },
          { label: 'C2 80', bytes: [0xc2, 0x80] },
          { label: 'C2 BF', bytes: [0xc2, 0xbf] },
          { label: 'DF 80', bytes: [0xdf, 0x80] },
          { label: 'DF BF', bytes: [0xdf, 0xbf] },
          { label: 'E0 A0 80', bytes: [0xe0, 0xa0, 0x80] },
          { label: 'E0 BF BF', bytes: [0xe0, 0xbf, 0xbf] },
          { label: 'E1 80 80', bytes: [0xe1, 0x80, 0x80] },
          { label: 'EC BF BF', bytes: [0xec, 0xbf, 0xbf] },
          { label: 'ED 80 80', bytes: [0xed, 0x80, 0x80] },
          { label: 'ED 9F BF', bytes: [0xed, 0x9f, 0xbf] },
          { label: 'EE 80 80', bytes: [0xee, 0x80, 0x80] },
          { label: 'U+FDCF before the non-character block', bytes: [0xef, 0xb7, 0x8f] },
          { label: 'U+FDF0 after the non-character block', bytes: [0xef, 0xb7, 0xb0] },
          { label: 'U+FFFD', bytes: [0xef, 0xbf, 0xbd] },
          { label: 'F0 90 80 80', bytes: [0xf0, 0x90, 0x80, 0x80] },
          {
            label: 'an astral pair ending in an escape-range unit',
            bytes: [0xf0, 0x90, 0x82, 0x80],
          },
          { label: 'an astral emoji', bytes: [0xf0, 0x9f, 0x98, 0x80] },
          { label: 'F0 BF BF BD', bytes: [0xf0, 0xbf, 0xbf, 0xbd] },
          { label: 'F1 80 80 80', bytes: [0xf1, 0x80, 0x80, 0x80] },
          { label: 'F3 BF BF BD', bytes: [0xf3, 0xbf, 0xbf, 0xbd] },
          { label: 'F4 80 80 80', bytes: [0xf4, 0x80, 0x80, 0x80] },
          { label: 'F4 8F BF BD', bytes: [0xf4, 0x8f, 0xbf, 0xbd] },
        ])('Then $label is kept', ({ bytes }) => {
          // Arrange
          const sut = latin1Repaired;
          const input = decodeEscapingInvalid(Uint8Array.from(bytes));

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(new TextDecoder().decode(Uint8Array.from(bytes)));
        });
      });
    });

    describe('Given a sequence git rejects', () => {
      describe('When repairing its escaped form', () => {
        it.each([
          { label: 'a stray low continuation', bytes: [0x80] },
          { label: 'a stray high continuation', bytes: [0xbf] },
          { label: 'a C0 lead', bytes: [0xc0, 0x80] },
          { label: 'a C1 lead', bytes: [0xc1, 0xbf] },
          { label: 'a second byte below the range', bytes: [0xc2, 0x7f] },
          { label: 'a second byte above the range', bytes: [0xdf, 0xc0] },
          { label: 'an E0 overlong', bytes: [0xe0, 0x9f, 0x80] },
          { label: 'a third byte below the range', bytes: [0xe0, 0xa0, 0x7f] },
          { label: 'a third byte above the range', bytes: [0xec, 0x80, 0xc0] },
          { label: 'the lowest surrogate', bytes: [0xed, 0xa0, 0x80] },
          { label: 'the highest surrogate', bytes: [0xed, 0xbf, 0xbf] },
          { label: 'an F0 overlong', bytes: [0xf0, 0x8f, 0x80, 0x80] },
          { label: 'a bad second byte after F1', bytes: [0xf1, 0x7f, 0x80, 0x80] },
          { label: 'a bad fourth byte', bytes: [0xf3, 0x80, 0x80, 0x7f] },
          { label: 'a point beyond Unicode', bytes: [0xf4, 0x90, 0x80, 0x80] },
          { label: 'an F5 lead', bytes: [0xf5, 0x80, 0x80, 0x80] },
          { label: 'FE', bytes: [0xfe] },
          { label: 'FF', bytes: [0xff] },
          { label: 'a truncated two-byte sequence', bytes: [0xc3] },
          { label: 'a truncated three-byte sequence', bytes: [0xe2, 0x80] },
          { label: 'a truncated four-byte sequence', bytes: [0xf0, 0x90, 0x80] },
          { label: 'U+FDD0', bytes: [0xef, 0xb7, 0x90] },
          { label: 'U+FDEF', bytes: [0xef, 0xb7, 0xaf] },
          { label: 'U+FFFE', bytes: [0xef, 0xbf, 0xbe] },
          { label: 'U+FFFF', bytes: [0xef, 0xbf, 0xbf] },
          { label: 'U+1FFFE', bytes: [0xf0, 0x9f, 0xbf, 0xbe] },
          { label: 'U+1FFFF', bytes: [0xf0, 0x9f, 0xbf, 0xbf] },
          { label: 'U+10FFFE', bytes: [0xf4, 0x8f, 0xbf, 0xbe] },
          { label: 'U+10FFFF', bytes: [0xf4, 0x8f, 0xbf, 0xbf] },
        ])('Then each byte of $label becomes its Latin-1 character', ({ bytes }) => {
          // Arrange
          const sut = latin1Repaired;
          const input = decodeEscapingInvalid(Uint8Array.from(bytes));

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe(String.fromCharCode(...bytes));
        });
      });
    });

    describe('Given a rejected byte between two accepted sequences', () => {
      describe('When repairing', () => {
        it('Then only that byte changes', () => {
          // Arrange
          const sut = latin1Repaired;
          const input = decodeEscapingInvalid(Uint8Array.of(0xc3, 0xa9, 0xe9, 0xc3, 0xa9));

          // Act
          const result = sut(input);

          // Assert
          expect(result).toBe('\xE9\xE9\xE9');
        });
      });
    });
  });
});
