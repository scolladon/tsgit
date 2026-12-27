/**
 * Property tests for the path an operation gives the system: whatever bytes a
 * name holds, the escaped text leads back to exactly those bytes, and a text
 * that is not the spelling of its bytes is refused.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { takesSystemPathSync } from '../../../../src/adapters/node/fs-operations.js';
import { TsgitError } from '../../../../src/domain/index.js';
import { decodeEscapingInvalid } from '../../../../src/domain/objects/encoding.js';

const ROUND_TRIP_NUM_RUNS = 200;
const NUL = 0x00;
const SLASH = 0x2f;
const ESCAPE_BASE = 0xdc00;
const FIRST_ESCAPED_BYTE = 0x80;
const LAST_BYTE = 0xff;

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

/** One unit of the block that holds the escapes; below U+DC80 it stands for no byte. */
const arbUnit = (firstByte: number): fc.Arbitrary<string> =>
  fc
    .integer({ min: firstByte, max: LAST_BYTE })
    .map((byte) => String.fromCharCode(ESCAPE_BASE + byte));

/** The escapes of a well-formed character: a second spelling of it. */
const arbRespelled = (): fc.Arbitrary<string> =>
  fc
    .constantFrom('\u00E9', '\uFFFD', '\u{1F600}')
    .map((text) =>
      [...Buffer.from(text)].map((byte) => String.fromCharCode(ESCAPE_BASE + byte)).join(''),
    );

/** Text that mixes plain characters and that block, and holds at least one real escape. */
const arbEscapedText = (): fc.Arbitrary<string> => {
  const part = fc.oneof(fc.constantFrom('a', '/', '.', '\u00E9'), arbUnit(0), arbRespelled());
  const parts = fc.array(part, { maxLength: 8 });
  return fc
    .tuple(parts, arbUnit(FIRST_ESCAPED_BYTE), parts)
    .map(([before, required, after]) => [...before, required, ...after].join(''));
};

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

describe('Given arbitrary text that holds an escape', () => {
  describe('When it is given to an operation', () => {
    it('Then the system gets bytes that decode to that text, or the text is refused', () => {
      // Arrange
      const sut = (text: string): string | undefined => {
        try {
          return decodeEscapingInvalid(systemBytesOf(text));
        } catch (error) {
          if (error instanceof TsgitError) return undefined;
          throw error;
        }
      };

      // Act + Assert
      fc.assert(
        fc.property(arbEscapedText(), (text) => {
          expect([text, undefined]).toContain(sut(text));
        }),
        { numRuns: ROUND_TRIP_NUM_RUNS },
      );
    });
  });
});
