import { patternOfLine } from '../ignore/parse-gitignore.js';

/** The patterns git reads from a pattern file, one per line it keeps. */
export const patternLines = (text: string): ReadonlyArray<string> =>
  text.split('\n').flatMap((line) => patternOfLine(line) ?? []);
