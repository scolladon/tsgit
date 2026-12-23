import { encodeEscaped } from '../objects/encoding.js';

const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const FIRST_HIGH_BYTE = 0x80;
const OCTAL_RADIX = 8;
const OCTAL_DIGITS = 3;

const NAMED_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\x07', '\\a'],
  ['\b', '\\b'],
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\v', '\\v'],
  ['\f', '\\f'],
  ['\r', '\\r'],
  ['"', '\\"'],
  ['\\', '\\\\'],
]);

/** Printable ASCII but `"` and `\`: a name git never quotes. */
const PLAIN_NAME = /^[ !#-[\]-~]*$/;

const toOctal = (code: number): string =>
  `\\${code.toString(OCTAL_RADIX).padStart(OCTAL_DIGITS, '0')}`;

const octalEscape = (char: string): string | undefined => {
  const code = char.charCodeAt(0);
  if (code >= FIRST_PRINTABLE && code !== DELETE) return undefined;
  return toOctal(code);
};

const escapeChar = (char: string): string => NAMED_ESCAPES.get(char) ?? octalEscape(char) ?? char;

const escapeByte = (byte: number): string =>
  byte < FIRST_HIGH_BYTE ? escapeChar(String.fromCharCode(byte)) : toOctal(byte);

const escapeUnits = (name: string): string => Array.from(name, escapeChar).join('');

const escapeBytes = (name: string): string => Array.from(encodeEscaped(name), escapeByte).join('');

/** git's C-style quoting: the name itself, or `"…"` when a byte needs an escape. Bytes from
 *  0x80 are kept as characters, or escaped one by one. */
export const quoteCStyle = (name: string, highBytes: 'keep' | 'escape'): string => {
  if (PLAIN_NAME.test(name)) return name;
  const escaped = highBytes === 'keep' ? escapeUnits(name) : escapeBytes(name);
  return escaped === name ? name : `"${escaped}"`;
};
