/**
 * Commit-message normalization, a faithful port of git's `strbuf_stripspace`
 * with no comment prefix — i.e. the `whitespace` cleanup mode git applies when
 * a message is supplied via `-m`. Per `\n`-delimited line it strips trailing
 * ASCII whitespace; it then collapses consecutive blank lines to one, drops
 * leading and trailing blank lines, and guarantees exactly one trailing `\n`
 * (an empty result stays empty). Comment lines are preserved.
 *
 * git's `isspace` is ASCII-only, so non-ASCII whitespace (e.g. U+00A0) is kept
 * as content — this is why the porcelain must not lean on JS `String.trim()`,
 * which is Unicode-aware and would diverge from canonical git.
 */

import { isAsciiSpace, isGitSpace } from '../pretty/ascii.js';

/** The line without its trailing ASCII whitespace. Walks back from the end: `/[ \t]+$/` takes
 *  quadratic time on a long run that is not at the end. */
const trimLineEnd = (line: string): string => {
  let end = line.length;
  while (isAsciiSpace(line.charCodeAt(end - 1))) end -= 1;
  return line.slice(0, end);
};

/**
 * A commit's subject: the first line of its message — everything before the
 * first `\n`, or the whole string when single-line. An empty message yields the
 * empty string. git splits on `\n` only, so a trailing CR (CRLF endings) is kept.
 */
export const subjectLine = (message: string): string => {
  const newline = message.indexOf('\n');
  return newline === -1 ? message : message.slice(0, newline);
};

/**
 * The message from its first line that holds more than whitespace: git's
 * `skip_blank_lines`. A scan, since a regex over millions of blank lines
 * overflows the stack.
 */
export const skipLeadingBlankLines = (message: string): string => {
  let lineStart = 0;
  for (let at = 0; at < message.length; at++) {
    const char = message.charAt(at);
    if (!isGitSpace(char.charCodeAt(0))) return message.slice(lineStart);
    if (char === '\n') lineStart = at + 1;
  }
  return '';
};

/** The subject git names a replayed commit by (`find_commit_subject`): its first line that is not blank. */
export const replaySubject = (message: string): string =>
  subjectLine(skipLeadingBlankLines(message));

/**
 * A commit's folded subject — git's `%s` (`format_subject`): the leading
 * paragraph collapsed to a single line, joining consecutive non-blank lines with
 * one space. Each line's trailing ASCII whitespace is stripped (git's
 * `is_blank_line`); leading blank lines are skipped, then the first blank line
 * after content ends the subject so the body never appears; leading whitespace on
 * a content line is preserved. Unlike `subjectLine`, a trailing CR (CRLF endings)
 * is trimmed rather than kept.
 */
export const foldSubject = (message: string): string => {
  const lines: string[] = [];
  for (const raw of message.split('\n')) {
    const line = trimLineEnd(raw);
    if (line === '') {
      if (lines.length > 0) break;
      continue;
    }
    lines.push(line);
  }
  return lines.join(' ');
};

export const stripspace = (message: string): string => {
  const lines: string[] = [];
  for (const raw of message.split('\n')) {
    const line = trimLineEnd(raw);
    const previous = lines[lines.length - 1];
    // Drop leading blanks (nothing emitted yet) and collapse a run of blanks to
    // one; a blank only survives as a single separator between content lines.
    if (line === '' && (lines.length === 0 || previous === '')) continue;
    lines.push(line);
  }
  // Collapse guarantees at most one trailing blank; drop it, then re-terminate
  // with exactly one newline (an all-blank message yields the empty string).
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
};
