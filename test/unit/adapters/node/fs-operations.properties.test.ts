/**
 * Property tests for the path an operation gives the system: whatever bytes a
 * name holds, the escaped text leads back to exactly those bytes, and no
 * escape can add a separator, a dot or a NUL.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { takesSystemPathSync } from '../../../../src/adapters/node/fs-operations.js';
import { TsgitError } from '../../../../src/domain/index.js';
import { decodeEscapingInvalid } from '../../../../src/domain/objects/encoding.js';

const ROUND_TRIP_NUM_RUNS = 200;
const NUL = 0x00;
const DOT = 0x2e;
const SLASH = 0x2f;
const ESCAPE_BASE = 0xdc00;
const FIRST_ESCAPED_BYTE = 0x80;
const LAST_ESCAPED_BYTE = 0xff;

/** The bytes a wrapped operation gives the system for `text`. */
const systemBytesOf = (text: string): Buffer => {
  const received: Array<string | Buffer> = [];
  takesSystemPathSync((path: string | Buffer) => received.push(path))(text);
  const [path] = received;
  return Buffer.from(path as string);
};

const arbName = (): fc.Arbitrary<Uint8Array> =>
  fc
    .uint8Array({ minLength: 1, maxLength: 24 })
    .filter((bytes) => !bytes.includes(SLASH) && !bytes.includes(NUL));

const arbEscapes = (): fc.Arbitrary<string> =>
  fc
    .array(fc.integer({ min: FIRST_ESCAPED_BYTE, max: LAST_ESCAPED_BYTE }), { minLength: 1 })
    .map((bytes) => bytes.map((byte) => String.fromCharCode(ESCAPE_BASE + byte)).join(''));

describe('Given the arbitrary bytes of a name', () => {
  describe('When their text is given to an operation', () => {
    it('Then the system gets those bytes', () => {
      // Arrange
      const sut = systemBytesOf;

      // Act + Assert
      fc.assert(
        fc.property(arbName(), (bytes) => {
          expect([...sut(decodeEscapingInvalid(bytes))]).toStrictEqual([...bytes]);
        }),
        { numRuns: ROUND_TRIP_NUM_RUNS },
      );
    });
  });
});

describe('Given arbitrary escapes', () => {
  describe('When an operation takes them, or refuses their spelling', () => {
    it('Then no escape gives the system a separator, a dot or a NUL', () => {
      // Arrange
      const sut = (text: string): ReadonlyArray<number> => {
        try {
          return [...systemBytesOf(text)];
        } catch (error) {
          if (error instanceof TsgitError) return [];
          throw error;
        }
      };

      // Act + Assert
      fc.assert(
        fc.property(arbEscapes(), (text) => {
          const bytes = sut(text);
          expect([SLASH, DOT, NUL].filter((byte) => bytes.includes(byte))).toStrictEqual([]);
        }),
        { numRuns: ROUND_TRIP_NUM_RUNS },
      );
    });
  });
});
