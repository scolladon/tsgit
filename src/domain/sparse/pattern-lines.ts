import { stripTrailingSpaces } from '../ignore/parse-gitignore.js';

const COMMENT_MARK = '#';

/**
 * The lines git's `add_patterns_from_buffer` keeps of a pattern file: only an
 * empty line or a `#` comment is skipped, then a final CR and the unescaped
 * trailing spaces are cut. So a line of spaces alone stays, as an empty pattern.
 */
export const patternLines = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith(COMMENT_MARK))
    .map((line) => stripTrailingSpaces(line.replace(/\r$/, '')));
