import fc from 'fast-check';
import type { ReflogExpiryConfigEntry } from '../../../../src/domain/reflog/expire-policy.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/reflog-entry.js';
import { serializeReflogLine } from '../../../../src/domain/reflog/reflog-format.js';
import { arbObjectId } from '../objects/arbitraries.js';

// Identity name/email exclude angle brackets, control chars, and the
// surrounding-space ambiguity parseIdentity strips.
export const arbIdentityText = (): fc.Arbitrary<string> =>
  fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !/[\n\r<>]/.test(s) && s.trim() === s);

// Messages exclude CR/LF and the framing whitespace sanitizeReflogMessage trims.
export const arbMessage = (): fc.Arbitrary<string> =>
  fc.string({ maxLength: 30 }).filter((s) => !/[\n\r]/.test(s) && s.trim() === s);

const TZ_OFFSETS = ['+0000', '-0500', '+0900', '+0530'] as const;

/** A message dense in white space, in the characters that only look like it, and in one escape. */
export const arbSpacedMessage = (): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(
      ' ',
      '\t',
      '\r',
      '\n',
      '\u000B',
      '\u000C',
      '\u00A0',
      '\u3000',
      '\uFEFF',
      'a',
      '\uDCE9',
    ),
    maxLength: 30,
  });

/** A non-zero timestamp — shared by every arbitrary that must never trip the zero-timestamp refusal. */
export const arbNonZeroTimestamp = (): fc.Arbitrary<number> =>
  fc.integer({ min: 1, max: 4_000_000_000 });

/**
 * A timestamp that CAN be 0 — an explicit constant, so the zero case is
 * guaranteed rather than left to fast-check's boundary bias.
 */
export const arbTimestampIncludingZero = (): fc.Arbitrary<number> =>
  fc.oneof(fc.constant(0), arbNonZeroTimestamp());

/** An arbitrary reflog entry. `timestamp` defaults to the zero-inclusive arbitrary. */
export const arbEntry = (
  timestamp: fc.Arbitrary<number> = arbTimestampIncludingZero(),
): fc.Arbitrary<ReflogEntry> =>
  fc.record({
    oldId: arbObjectId(40),
    newId: arbObjectId(40),
    identity: fc.record({
      name: arbIdentityText(),
      email: arbIdentityText(),
      timestamp,
      timezoneOffset: fc.constantFrom(...TZ_OFFSETS),
    }),
    message: arbMessage(),
  });

// Single-line garbage: the same safe alphabet minus LF, so it can never
// smuggle in an extra line when joined into a candidate-lines file.
const arbGarbageLine = (): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.oneof(
      fc.constantFrom('\t', '\r'),
      fc.integer({ min: 0x20, max: 0x7e }).map((code) => String.fromCharCode(code)),
    ),
    maxLength: 60,
  });

/**
 * One candidate reflog line (LF already stripped) — either a validly
 * serialized entry or arbitrary single-line garbage, mixed to fuzz the
 * lenient parser's per-line accept/reject boundary against a real file shape.
 */
export const arbCandidateLine = (): fc.Arbitrary<string> =>
  fc.oneof(
    arbEntry(arbNonZeroTimestamp()).map((entry) =>
      serializeReflogLine(entry, 40).replace(/\n$/, ''),
    ),
    arbGarbageLine(),
  );

const BYTES_ENCODER = new TextEncoder();

const concatByteArrays = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// A byte an identity name/email may carry: TAB, and the full latin1-inclusive
// range (printable ASCII through 0xFF), minus the bracket delimiters that would
// shift where the byte-tier parser locates the identity boundaries.
const arbIdentityByte = (): fc.Arbitrary<number> =>
  fc.oneof(
    { weight: 1, arbitrary: fc.constant(0x09) },
    {
      weight: 9,
      arbitrary: fc.integer({ min: 0x20, max: 0xff }).filter((b) => b !== 0x3c && b !== 0x3e),
    },
  );

// A byte a message may carry: every byte but LF, which ends the line. TAB is
// drawn often: a message TAB must never be taken for the separator.
const arbMessageByte = (): fc.Arbitrary<number> =>
  fc.oneof(
    { weight: 1, arbitrary: fc.constant(0x09) },
    { weight: 9, arbitrary: fc.integer({ min: 0, max: 0xff }).filter((b) => b !== 0x0a) },
  );

// A ref-name-shaped string built from a safe alphabet only — never a glob
// metacharacter (`*?[]\`), so a literal reflog-expiry pattern built from a
// DIFFERENT such string can never accidentally cross-match it.
export const arbSafeRefName = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { minLength: 1, maxLength: 8 })
    .map((parts) => `refs/heads/${parts.join('')}`);

/** A finite pair of expiry cutoffs — never a `NEVER`/`Infinity` sentinel, so
 *  every property comparison stays a plain finite-number equality. */
export const arbExpiryCuts = (): fc.Arbitrary<{
  readonly expireCut: number;
  readonly unreachableCut: number;
}> =>
  fc.record({
    expireCut: fc.integer({ min: 0, max: 1_000_000 }),
    unreachableCut: fc.integer({ min: 0, max: 1_000_000 }),
  });

const EXPIRY_SLOT_KEYS = { total: 'reflogexpire', unreachable: 'reflogexpireunreachable' } as const;

/** A valid `[gc]` or `[gc "<pattern>"]` reflog-expiry entry whose value is a
 *  decimal cutoff; `arbPattern` decides which subsection (if any) it sits in. */
export const arbReflogExpiryEntry = (
  arbPattern: fc.Arbitrary<string | undefined>,
): fc.Arbitrary<ReflogExpiryConfigEntry> =>
  fc
    .record({
      pattern: arbPattern,
      slot: fc.constantFrom('total', 'unreachable'),
      cutoff: fc.integer({ min: 0, max: 1_000_000 }),
    })
    .map(({ pattern, slot, cutoff }) => ({
      pattern,
      slot,
      value: String(cutoff),
      key:
        pattern === undefined
          ? `gc.${EXPIRY_SLOT_KEYS[slot]}`
          : `gc.${pattern}.${EXPIRY_SLOT_KEYS[slot]}`,
      source: '/repo/.git/config',
      line: 1,
    }));

/**
 * One well-formed reflog line, built directly in BYTES rather than through a
 * UTF-8 string encode: the identity/message payloads are arbitrary bytes
 * across the full latin1-inclusive range, including values (0x80–0xFF) that
 * are not valid UTF-8 on their own. This is what a UTF-8 `serializeReflogLine`
 * round trip cannot exercise — encoding a JS string codepoint 0x80–0xFF
 * always produces a valid 2-byte UTF-8 sequence, never the lone invalid byte
 * a corrupted or legacy-encoded reflog file actually carries.
 */
export const arbReflogLineBytes = (length: 40 | 64 = 40): fc.Arbitrary<Uint8Array> =>
  fc
    .record({
      oldId: arbObjectId(length),
      newId: arbObjectId(length),
      nameBytes: fc.array(arbIdentityByte(), { minLength: 1, maxLength: 12 }),
      emailBytes: fc.array(arbIdentityByte(), { minLength: 1, maxLength: 12 }),
      timestamp: arbNonZeroTimestamp(),
      timezoneOffset: fc.constantFrom(...TZ_OFFSETS),
      messageBytes: fc.array(arbMessageByte(), { minLength: 0, maxLength: 16 }),
    })
    .map(({ oldId, newId, nameBytes, emailBytes, timestamp, timezoneOffset, messageBytes }) =>
      concatByteArrays([
        BYTES_ENCODER.encode(`${oldId} ${newId} `),
        Uint8Array.from(nameBytes),
        BYTES_ENCODER.encode(' <'),
        Uint8Array.from(emailBytes),
        BYTES_ENCODER.encode(`> ${timestamp} ${timezoneOffset}\t`),
        Uint8Array.from(messageBytes),
        BYTES_ENCODER.encode('\n'),
      ]),
    );
