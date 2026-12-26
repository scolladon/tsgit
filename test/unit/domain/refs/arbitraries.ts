import fc from 'fast-check';
import { decodeEscapingInvalid } from '../../../../src/domain/objects/encoding.js';
import type { RefName } from '../../../../src/domain/objects/index.js';
import type { PackedRefEntry } from '../../../../src/domain/refs/ref-types.js';
import { arbObjectId } from '../objects/arbitraries.js';

const COMPONENT_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-'.split('');

const arbComponent = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...COMPONENT_CHARS), { minLength: 1, maxLength: 10 })
    .map((chars: ReadonlyArray<string>) => chars.join(''))
    .filter((s: string) => !s.startsWith('-') && !s.endsWith('.lock') && !s.startsWith('.'));

export function arbRefName(): fc.Arbitrary<RefName> {
  return fc
    .array(arbComponent(), { minLength: 2, maxLength: 4 })
    .map((components: ReadonlyArray<string>) => components.join('/') as RefName);
}

/** Byte sequences a ref name may hold: ASCII, well-formed UTF-8 of each length, and bytes no
 *  UTF-8 sequence takes. */
const NAME_BYTE_FRAGMENTS: ReadonlyArray<ReadonlyArray<number>> = [
  [0x61],
  [0x62],
  [0x2d],
  [0xc3, 0xa9],
  [0xe4, 0xb8, 0xad],
  [0xee, 0x80, 0x80],
  [0xef, 0xbc, 0xa1],
  [0xf0, 0x9f, 0x98, 0x80],
  [0xe9],
  [0x80],
  [0xc3],
  [0xe2, 0x82],
  [0xff],
];

const RAW_NAME_PREFIX: ReadonlyArray<number> = [...new TextEncoder().encode('refs/heads/x')];

export function arbRawRefName(): fc.Arbitrary<RefName> {
  return fc
    .array(fc.constantFrom(...NAME_BYTE_FRAGMENTS), { minLength: 0, maxLength: 8 })
    .map((fragments) => {
      const bytes = Uint8Array.from([...RAW_NAME_PREFIX, ...fragments.flat()]);
      return decodeEscapingInvalid(bytes) as RefName;
    });
}

/** A plain name, or one whose bytes need not be UTF-8. */
export function arbAnyRefName(): fc.Arbitrary<RefName> {
  return fc.oneof(arbRefName(), arbRawRefName());
}

/** One packed-refs entry, optionally peeled — a rewrite must drop a peeled
 *  value together with its entry, never leave it orphaned. */
export function arbPackedRefEntry(): fc.Arbitrary<PackedRefEntry> {
  return fc
    .tuple(arbAnyRefName(), arbObjectId(), fc.option(arbObjectId(), { nil: undefined }))
    .map(([name, id, peeled]) => (peeled === undefined ? { name, id } : { name, id, peeled }));
}

/** Arbitrary short strings over fast-check's default (ASCII) alphabet — any
 *  glob metacharacter included, as a pattern or as a ref text. */
export function arbGlobText(): fc.Arbitrary<string> {
  return fc.string({ minLength: 0, maxLength: 12 });
}

/** A glob-metacharacter-free literal — matches only itself. */
export function arbGlobLiteral(minLength = 0): fc.Arbitrary<string> {
  return fc.stringMatching(new RegExp(`^[a-z/0-9-]{${minLength},12}$`));
}

/** A single ASCII byte outside every glob metacharacter (`*?[]\`) and every
 *  bracket-set operator (`!^-`) — safe to escape or to embed as a bracket
 *  member without perturbing the grammar. */
export function arbPlainGlobChar(): fc.Arbitrary<string> {
  return fc.stringMatching(/^[a-zA-Z0-9/]$/);
}
