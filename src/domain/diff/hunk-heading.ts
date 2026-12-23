/**
 * git's hunk section-heading detection (`get_func_line` in `xdiff/xemit.c`), the
 * heading appended to `@@` lines. By default (`def_ff`) a line is a "function
 * line" when its first byte is an identifier start (`[A-Za-z_$]`), and the
 * heading is that line; a diff driver's patterns name their own lines and
 * headings. Either is trailing-whitespace-stripped, capped at 80 bytes and ended
 * at the first byte that is not valid UTF-8. The hunk's heading is the nearest
 * such line at or before the hunk, scanned backward through the **old** file.
 */

import {
  decodeEscapingInvalid,
  encodeEscaped,
  wellFormedSequenceLength,
} from '../objects/encoding.js';
import { compileSpanFinder } from '../regex/extended-regex.js';

/** git's `func_line.buf` size — the heading byte cap. */
const FUNCNAME_MAX_BYTES = 80;

/** A heading keeps a leading byte-order mark, as git keeps the line's bytes. */
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** C `isalpha` under the C locale (ASCII letters) plus `_` and `$`. */
const isIdentifierStart = (byte: number): boolean =>
  (byte >= 0x41 && byte <= 0x5a) ||
  (byte >= 0x61 && byte <= 0x7a) ||
  byte === 0x5f ||
  byte === 0x24;

/** C `isspace` under the C locale: space, `\t`, `\n`, `\v`, `\f`, `\r`. */
const isSpace = (byte: number): boolean => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);

/** `bytes` up to the first byte that does not belong to a whole UTF-8 character. */
const wellFormedPrefix = (bytes: Uint8Array): Uint8Array => {
  let end = 0;
  // No bound check: no sequence is well-formed past the last byte, so the walk stops there too.
  for (let step = wellFormedSequenceLength(bytes, end); step > 0; ) {
    end += step;
    step = wellFormedSequenceLength(bytes, end);
  }
  return bytes.subarray(0, end);
};

/** A matched text as git writes it: cut at 80 bytes, stripped, ended at the first invalid byte. */
const asHeading = (matched: Uint8Array): string => {
  let len = Math.min(matched.length, FUNCNAME_MAX_BYTES);
  // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent — at len === 0 the byte read is matched[-1], undefined, which isSpace rejects, so the len > 0 bound is never the exit condition.
  while (len > 0 && isSpace(matched[len - 1]!)) len--;
  return decoder.decode(wellFormedPrefix(matched.subarray(0, len)));
};

/**
 * git's `def_ff`: the heading for `line` if it begins with an identifier byte,
 * else `undefined`.
 */
export const matchFuncRec = (line: Uint8Array): string | undefined => {
  // Stryker disable next-line ConditionalExpression: equivalent — an empty line makes line[0] undefined and isIdentifierStart(undefined) false, so the second clause already returns undefined; the length check is only a fast-path.
  if (line.length === 0 || !isIdentifierStart(line[0]!)) return undefined;
  return asHeading(line);
};

/** The heading a line gives, `undefined` where it is not a function line. */
export type LineRule = (line: Uint8Array) => string | undefined;

type HeadingCompilation =
  | { readonly kind: 'compiled'; readonly headingOf: LineRule }
  | {
      readonly kind: 'invalid';
      readonly pattern: string;
      readonly reason: 'syntax' | 'negated-last';
    };

interface LinePattern {
  readonly negated: boolean;
  readonly find: NonNullable<ReturnType<typeof compileSpanFinder>>;
}

const NEGATION = '!';
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/** `line` without its `\n` or `\r\n`; a `\r` of its own stays. */
const withoutLineEnd = (line: Uint8Array): Uint8Array => {
  if (line.at(-1) !== LINE_FEED) return line;
  return line.subarray(0, line.at(-2) === CARRIAGE_RETURN ? -2 : -1);
};

/** The first pattern that matches decides; a negated one says the line gives no heading. */
const headingByPatterns =
  (patterns: ReadonlyArray<LinePattern>): LineRule =>
  (line) => {
    const subject = decodeEscapingInvalid(withoutLineEnd(line));
    for (const { negated, find } of patterns) {
      const span = find(subject);
      if (span === undefined) continue;
      return negated ? undefined : asHeading(encodeEscaped(subject.slice(span.start, span.end)));
    }
    return undefined;
  };

/**
 * A diff driver's heading patterns, one per line of `value`, or the first of
 * them git refuses, named as git names it.
 */
export const compileHeading = (value: string): HeadingCompilation => {
  const sources = value.split('\n');
  const patterns: LinePattern[] = [];
  for (const [index, source] of sources.entries()) {
    const negated = source.startsWith(NEGATION);
    if (negated && index === sources.length - 1) {
      return { kind: 'invalid', pattern: source, reason: 'negated-last' };
    }
    const pattern = negated ? source.slice(NEGATION.length) : source;
    const find = compileSpanFinder(pattern);
    if (find === undefined) return { kind: 'invalid', pattern, reason: 'syntax' };
    patterns.push({ negated, find });
  }
  return { kind: 'compiled', headingOf: headingByPatterns(patterns) };
};

export interface FuncLine {
  readonly index: number;
  readonly heading: string;
}

/**
 * git's `get_func_line`: scan `lines` from `start` toward `limit` (the limit
 * index itself excluded), returning the first function line found, or
 * `undefined`. The step direction follows `start`/`limit` order.
 */
export const findFuncLine = (
  lines: ReadonlyArray<Uint8Array>,
  start: number,
  limit: number,
  rule: LineRule = matchFuncRec,
): FuncLine | undefined => {
  // Stryker disable next-line EqualityOperator: equivalent — when start === limit the loop's l !== limit is false immediately, so the loop never runs and the step direction is unobservable.
  const step = start > limit ? -1 : 1;
  for (let l = start; l !== limit && l >= 0 && l < lines.length; l += step) {
    const heading = rule(lines[l]!);
    if (heading !== undefined) return { index: l, heading };
  }
  return undefined;
};

/**
 * The heading of each hunk of one file, `''` when no function line stands above
 * it. A hunk scans the old side no further back than the one before it did, and
 * keeps that one's heading when it finds nothing of its own.
 */
export const hunkHeadings = (
  oldLines: ReadonlyArray<Uint8Array>,
  hunks: ReadonlyArray<{ readonly oldStart: number; readonly oldLen: number }>,
  rule?: LineRule,
): ReadonlyArray<string> => {
  let previous = -1;
  let heading = '';
  return hunks.map(({ oldStart, oldLen }) => {
    // An empty old span already names the line before it, not its first line.
    const start = oldLen > 0 ? oldStart - 1 : oldStart;
    const found = findFuncLine(oldLines, start - 1, previous, rule);
    previous = start - 1;
    if (found !== undefined) heading = found.heading;
    return heading;
  });
};
