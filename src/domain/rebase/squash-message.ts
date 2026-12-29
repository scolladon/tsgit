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
 * member by `the commit message #<k>:`; a skipped (fixup) member by `The commit
 * message #<k> will be skipped:` with its body commented out (so the editor
 * "cleanup" `stripComments` + `stripspace` drops it). Each message's trailing
 * newlines are normalised to the single separating newline git writes. The
 * cleaned commit message is obtained by the caller's `stripComments` +
 * `stripspace`, so this module only serialises.
 */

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

/** Comment every line git-style: `# <line>`, or a bare `#` for a blank line. */
const commentOut = (message: string): string =>
  normalise(message)
    .split('\n')
    .map((line) => (line === '' ? '#' : `# ${line}`))
    .join('\n');

const blockFor = (entry: CombinedMessageEntry, index: number): string => {
  if (index === 0) return `# This is the 1st commit message:\n\n${normalise(entry.message)}\n`;
  if (entry.skip === true) {
    return `\n# The commit message #${index + 1} will be skipped:\n\n${commentOut(entry.message)}\n`;
  }
  return `\n# This is the commit message #${index + 1}:\n\n${normalise(entry.message)}\n`;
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
