import { compareBytes, encodeEscaped } from '../objects/encoding.js';

const BEYOND_BYTE_ORDER = /[\uD800-\uFFFF]/;
const FIRST_UNIT_BEYOND = 0xd800;

/** Index of the first unit that differs between two names that are not equal: at the latest
 *  where the shorter one ends, as a unit past the end equals none. */
const firstDifference = (a: string, b: string): number => {
  let at = 0;
  while (a.charCodeAt(at) === b.charCodeAt(at)) at += 1;
  return at;
};

/** git's order, by byte. `<` agrees with it unless a name holds a unit from U+D800 up. */
export const compareRefNames = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!BEYOND_BYTE_ORDER.test(a) && !BEYOND_BYTE_ORDER.test(b)) return a < b ? -1 : 1;
  const at = firstDifference(a, b);
  const [x, y] = [a.charCodeAt(at), b.charCodeAt(at)];
  if (x < FIRST_UNIT_BEYOND && y < FIRST_UNIT_BEYOND) return x - y;
  return compareBytes(encodeEscaped(a), encodeEscaped(b));
};
