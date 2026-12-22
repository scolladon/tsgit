import type { DiffChange } from '../diff/diff-change.js';
import type { FilePath } from '../objects/index.js';

const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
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

const octalEscape = (char: string): string | undefined => {
  const code = char.charCodeAt(0);
  if (code >= FIRST_PRINTABLE && code !== DELETE) return undefined;
  return `\\${code.toString(OCTAL_RADIX).padStart(OCTAL_DIGITS, '0')}`;
};

const escapeChar = (char: string): string => NAMED_ESCAPES.get(char) ?? octalEscape(char) ?? char;

/** git's C-style quoting: the name itself, or `"…"` when a byte needs an escape. */
export const quoteCStyle = (name: string): string => {
  const escaped = Array.from(name, escapeChar).join('');
  return escaped === name ? name : `"${escaped}"`;
};

const quotePath = (path: FilePath): FilePath => quoteCStyle(path) as FilePath;

/** The change with every path it names quoted. */
export const quoteChangePaths = (change: DiffChange): DiffChange => {
  switch (change.type) {
    case 'add':
      return { ...change, newPath: quotePath(change.newPath) };
    case 'delete':
      return { ...change, oldPath: quotePath(change.oldPath) };
    case 'rename':
    case 'copy':
      return { ...change, oldPath: quotePath(change.oldPath), newPath: quotePath(change.newPath) };
    case 'modify':
    case 'type-change':
      return { ...change, path: quotePath(change.path) };
  }
};
