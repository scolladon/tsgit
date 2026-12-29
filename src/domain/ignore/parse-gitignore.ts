import { compileGlob, type GlobMatcher } from '../pathspec/index.js';

export interface IgnoreRule {
  /** The pattern git keeps of the line, escapes kept; empty when nothing is left, as for a blank line in CRLF. */
  readonly pattern: string;
  /** True when the pattern starts with `!`. */
  readonly negated: boolean;
  /** True when the pattern ends with `/`. */
  readonly directoryOnly: boolean;
  /** True when the pattern contains `/` before any `*` (anchored to repo root). */
  readonly anchored: boolean;
  /**
   * 1-based source line number this rule was parsed from. Tracks the SOURCE
   * position (gaps for comment / blank lines), not the rule index. Used by
   * `isIgnored` and other diagnostic tools that report "this path was ignored
   * by line N of <file>".
   */
  readonly lineNumber: number;
  /** Compiled glob matcher for paths against the pattern. */
  readonly compiled: GlobMatcher;
}

export type IgnoreRuleset = ReadonlyArray<IgnoreRule>;

/** A `.gitignore`-syntax pattern decomposed into its semantic parts. */
export interface TokenizedIgnoreLine {
  /** True when the pattern started with `!` (negation). */
  readonly negated: boolean;
  /** True when the pattern is anchored to the repo root (contains a `/`). */
  readonly anchored: boolean;
  /** True when the pattern ended with `/` (directory-only). */
  readonly directoryOnly: boolean;
  /** Pattern body — negation, trailing `/` and leading `/` removed; escapes kept for the matcher. */
  readonly cleanPattern: string;
}

const SPACE = ' ';
const BACKSLASH = '\\';
const COMMENT_MARK = '#';
const CARRIAGE_RETURN = '\r';
const NUL = '\0';

/**
 * Where a line's unescaped trailing spaces start, scanned forwards as git's
 * `trim_trailing_spaces` does: a backslash escapes the next character, and a
 * line ending on a lone backslash is left untrimmed.
 */
const trailingSpaceStart = (line: string): number | undefined => {
  let lastSpace: number | undefined;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (char === SPACE) {
      lastSpace ??= at;
      continue;
    }
    if (char === BACKSLASH) at += 1;
    lastSpace = undefined;
  }
  return lastSpace;
};

/** `slice(0, undefined)` keeps the whole line when there is nothing to trim. */
const stripTrailingSpaces = (line: string): string => line.slice(0, trailingSpaceStart(line));

/** The text a C string holds: what stands before its first NUL. */
const beforeNul = (text: string): string => {
  const end = text.indexOf(NUL);
  return end === -1 ? text : text.slice(0, end);
};

/**
 * What git's `add_patterns_from_buffer` keeps of one line of a pattern file, in
 * its order: nothing of an empty line or a `#` comment, else the text without its
 * final CR, cut at a NUL, then without its unescaped trailing spaces. The result
 * may be empty: that pattern matches a path whose last component is empty, the root
 * of the work tree or one asked with a final slash, and no entry of a walk.
 */
export const patternOfLine = (line: string): string | undefined => {
  if (line === '' || line.startsWith(COMMENT_MARK)) return undefined;
  const text = line.endsWith(CARRIAGE_RETURN) ? line.slice(0, -1) : line;
  return stripTrailingSpaces(beforeNul(text));
};

/** Decompose a pattern, as `patternOfLine` keeps it, into its semantic parts. */
export const tokenizeIgnorePattern = (pattern: string): TokenizedIgnoreLine => {
  const negated = pattern.startsWith('!');
  const afterNegation = negated ? pattern.slice(1) : pattern;
  const directoryOnly = afterNegation.endsWith('/');
  const withoutTrailingSlash = directoryOnly ? afterNegation.slice(0, -1) : afterNegation;
  // Stryker disable next-line MethodExpression: equivalent — any string that startsWith '/' (or endsWith '/') necessarily also includes '/', so the left operand can never change the `||` result; it collapses to `includes('/')`.
  const anchored = withoutTrailingSlash.startsWith('/') || withoutTrailingSlash.includes('/');
  const stripped = withoutTrailingSlash.startsWith('/')
    ? withoutTrailingSlash.slice(1)
    : withoutTrailingSlash;
  return {
    negated,
    anchored,
    directoryOnly,
    cleanPattern: stripped,
  };
};

export const parseGitignore = (
  text: string,
  options: { readonly caseFold?: boolean } = {},
): IgnoreRuleset => {
  const out: IgnoreRule[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const pattern = patternOfLine(lines[i] as string);
    if (pattern === undefined) continue;
    const { negated, anchored, directoryOnly, cleanPattern } = tokenizeIgnorePattern(pattern);
    out.push({
      pattern,
      negated,
      directoryOnly,
      anchored,
      lineNumber: i + 1,
      compiled: compileGlob(cleanPattern, { anchored, caseFold: options.caseFold === true }),
    });
  }
  return out;
};
