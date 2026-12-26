import { compareBytes, encodeEscaped } from '../objects/encoding.js';

const BEYOND_BYTE_ORDER = /[\uD800-\uFFFF]/;

/** git's order, by byte. `<` agrees with it unless a name holds a unit from U+D800 up. */
export const compareRefNames = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!BEYOND_BYTE_ORDER.test(a) && !BEYOND_BYTE_ORDER.test(b)) return a < b ? -1 : 1;
  return compareBytes(encodeEscaped(a), encodeEscaped(b));
};
