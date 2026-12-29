/**
 * Pure builder for git's `squash`/`fixup` combined-message template — the body
 * the merge backend writes to `.git/rebase-merge/message` (and `message-squash`)
 * while melding a group. Byte-faithful to git 2.54:
 *
 *   # This is a combination of <N> commits.
 *   # This is the 1st commit message:
 *
 *   <message 1>
 *
 *   # This is the commit message #2:
 *
 *   <message 2>
 *
 *   # The commit message #3 will be skipped:
 *
 *   # <message 3, each line commented>
 *
 * The first member is introduced by `the 1st commit message:`; a kept (squash)
 * member by `the commit message #<k>:`, its subject commented out when it opens
 * with `squash!`, `fixup!` or `amend!`; a skipped (fixup) member by `The commit
 * message #<k> will be skipped:` with its body commented out (so the editor
 * "cleanup" `stripComments` + `stripspace` drops it). Each message loses its
 * leading blank lines, and its trailing newlines are normalised to the single
 * separating newline git writes. The cleaned commit message is obtained by the
 * caller's `stripComments` + `stripspace`, so this module only serialises.
 */

import { skipLeadingBlankLines } from '../objects/commit-message.js';

/** One group member's message and whether it is a `fixup` (commented/skipped). */
export interface CombinedMessageEntry {
  readonly message: string;
  /** `fixup` members are commented out so the cleaned message drops them. */
  readonly skip?: boolean;
}

/** Walks back from the end: `/\n+$/` takes quadratic time on a long run that is not at the end. */
const normalise = (message: string): string => {
  let end = message.length;
  while (message[end - 1] === '\n') end -= 1;
  return message.slice(0, end);
};

/** git puts no space between `#` and a tab, nor after the `#` of a blank line. */
const commentLine = (line: string): string =>
  line === '' || line.startsWith('\t') ? `#${line}` : `# ${line}`;

const commentOut = (body: string): string => body.split('\n').map(commentLine).join('\n');

const COMMENTED_SUBJECT = /^(?:squash|fixup|amend)!/;

const isBlankLine = (line: string): boolean => skipLeadingBlankLines(line) === '';

/** The body with its subject, the lines before the first blank one, commented out. */
const commentOutSubject = (body: string): string => {
  const lines = body.split('\n');
  const blank = lines.findIndex(isBlankLine);
  const subjectLength = blank === -1 ? lines.length : blank;
  return lines.map((line, index) => (index < subjectLength ? commentLine(line) : line)).join('\n');
};

const keptBody = (body: string): string =>
  COMMENTED_SUBJECT.test(body) ? commentOutSubject(body) : body;

const blockFor = (entry: CombinedMessageEntry, index: number): string => {
  const body = normalise(skipLeadingBlankLines(entry.message));
  if (index === 0) return `# This is the 1st commit message:\n\n${body}\n`;
  if (entry.skip === true) {
    return `\n# The commit message #${index + 1} will be skipped:\n\n${commentOut(body)}\n`;
  }
  return `\n# This is the commit message #${index + 1}:\n\n${keptBody(body)}\n`;
};

export const buildCombinedMessage = (entries: ReadonlyArray<CombinedMessageEntry>): string => {
  const count = entries.length;
  const plural = count === 1 ? 'commit' : 'commits';
  let out = `# This is a combination of ${count} ${plural}.\n`;
  for (let i = 0; i < count; i += 1) {
    out += blockFor(entries[i] as CombinedMessageEntry, i);
  }
  return out;
};

const FIRST_BLOCK_OPENING =
  /^# This is a combination of \d+ commits?\.\n# This is the 1st commit message:\n\n/;
const NEXT_BLOCK_OPENING = /\n\n# (?:This is the commit message|The commit message) #\d+/;

/** The base message of a template `buildCombinedMessage` made, as the template carries it — one trailing newline, the bytes git commits — or `undefined` for any other text. */
export const firstCommitMessage = (template: string): string | undefined => {
  const opening = FIRST_BLOCK_OPENING.exec(template);
  if (opening === null) return undefined;
  const rest = template.slice(opening[0].length);
  const next = rest.search(NEXT_BLOCK_OPENING);
  return `${normalise(next === -1 ? rest : rest.slice(0, next))}\n`;
};
