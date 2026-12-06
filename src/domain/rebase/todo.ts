/**
 * Pure grammar for the rebase todo list (`.git/rebase-merge/git-rebase-todo`
 * and `done`), the git-faithful work-list of a `rebase`. Each instruction line
 * is `<verb> <oid> [# <subject>]` for one of the six interactive verbs (`pick`,
 * `reword`, `edit`, `squash`, `fixup`, `drop`; the ` # <subject>` part is optional, as git
 * accepts it) — note the ` # ` separator, which
 * distinguishes it from the `domain/sequencer` grammar (`pick <oid> <subject>`,
 * no `#`) used by cherry-pick / revert. A non-interactive rebase only ever emits
 * `pick`; `--rebase-merges` adds `label`, `reset` and `merge -C`. `serializeRebaseTodo` writes **full** oids (git re-resolves them);
 * `parseRebaseTodo` extracts the raw oid token (full or abbreviated) and leaves
 * resolution to the command tier. Blank and `#`-comment lines are ignored so a
 * git-written todo (which carries the help block) and the `.backup` round-trip.
 * The generator's ` # empty` mark is subject text, so it round-trips through `parseRebaseTodo`.
 */
import { invalidSequencerTodo } from '../commands/error.js';

export type RebaseTodoAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';

export interface RebaseTodoEntry {
  readonly action: RebaseTodoAction;
  readonly oid: string;
  readonly subject?: string;
  /** git's `fixup -C` (replace the message) or `fixup -c` (replace it and edit): read, never written. */
  readonly fixupMessage?: FixupMessage;
  /** The line as the file held it, the comment and blank lines before it included, set only when `serializeRebaseTodo` would write it otherwise: git copies a resumed line verbatim. */
  readonly text?: string;
}

export type FixupMessage = 'replace' | 'edit';

/** `label <name>`: names the current HEAD `refs/rewritten/<name>`. */
export interface RebaseLabelLine {
  readonly action: 'label';
  readonly label: string;
  /** The line as the file held it, as {@link RebaseTodoEntry.text}. */
  readonly text?: string;
}

/** `reset <label> [# <oneline>]`: moves HEAD to a label (or a commit-ish). */
export interface RebaseResetLine {
  readonly action: 'reset';
  readonly label: string;
  readonly subject?: string;
  /** The block's tip label, git's `# Branch <label>` header — kept by the backup only. */
  readonly branch?: string;
  /** The line as the file held it, as {@link RebaseTodoEntry.text}. */
  readonly text?: string;
}

/** `merge -C <oid> <label>… # <oneline>`: recreates a merge with the original's message. */
export interface RebaseMergeLine {
  readonly action: 'merge';
  readonly oid: string;
  readonly labels: ReadonlyArray<string>;
  readonly subject: string;
  /** The line as the file held it, as {@link RebaseTodoEntry.text}. */
  readonly text?: string;
}

/** `exec`, `break` or `update-ref`: read so a resume can name and refuse it, never replayed. */
export interface RebaseUnsupportedLine {
  readonly action: 'unsupported';
  /** The line as the file held it. */
  readonly command: string;
  readonly text?: string;
}

/** One instruction of a todo, `--rebase-merges` verbs included. */
export type RebaseTodoLine =
  | RebaseTodoEntry
  | RebaseLabelLine
  | RebaseResetLine
  | RebaseMergeLine
  | RebaseUnsupportedLine;

// git's one-letter command aliases (`todo_command_info`), indented or tab-separated as it reads them.
const VERB_ALIASES: Readonly<Record<string, RebaseTodoAction>> = {
  pick: 'pick',
  p: 'pick',
  reword: 'reword',
  r: 'reword',
  edit: 'edit',
  e: 'edit',
  squash: 'squash',
  s: 'squash',
  fixup: 'fixup',
  f: 'fixup',
  drop: 'drop',
  d: 'drop',
};
const TODO_LINE = /^[ \t]*(pick|p|reword|r|edit|e|squash|s|fixup|f|drop|d)[ \t]+([\s\S]*)$/;
const FIXUP_FLAG = /^-([Cc])[ \t]*/;
// git ends the object name at a space or tab: whatever follows is the line's own text.
const OBJECT_NAME = /^([^ \t]+)([\s\S]*)$/;
const SUBJECT_TAIL = /^ # ([\s\S]*)$/;
const LABEL_LINE = /^(?:label|l) (\S+)$/;
const RESET_LINE = /^(?:reset|t) (\[new root\]|\S+)(?: # (.*))?$/;
// git's `todo_command_info`: `exec`/`x` and `update-ref`/`u` take an argument, `break`/`b` none.
const UNSUPPORTED_LINE = /^[ \t]*(?:(?:exec|x|update-ref|u)[ \t]|(?:break|b)[ \t]*$)/;
const MERGE_LINE = /^(?:merge|m) -C (\S+) (\S.*?) # (.*)$/;

const resetText = (line: RebaseResetLine): string =>
  `reset ${line.label}${line.subject !== undefined ? ` # ${line.subject}` : ''}\n`;

const subjectSuffix = (line: RebaseTodoEntry): string =>
  line.subject !== undefined ? ` # ${line.subject}` : '';

const branchHeader = (line: RebaseTodoLine): string =>
  line.action === 'reset' && line.branch !== undefined ? `# Branch ${line.branch}\n` : '';

// git separates each `--rebase-merges` block — always opened by a `reset` — with a blank line.
const serializeLine = (line: RebaseTodoLine): string => {
  if (line.text !== undefined) return `${line.text}\n`;
  switch (line.action) {
    case 'label':
      return `label ${line.label}\n`;
    case 'reset':
      return `\n${resetText(line)}`;
    case 'unsupported':
      return `${line.command}\n`;
    case 'merge':
      return `merge -C ${line.oid} ${line.labels.join(' ')} # ${line.subject}\n`;
    default:
      return `${line.action} ${line.oid}${subjectSuffix(line)}\n`;
  }
};

const EMPTY_MARK = ' # empty';

const COMMIT_VERBS: ReadonlySet<RebaseTodoAction> = new Set([
  'pick',
  'reword',
  'edit',
  'squash',
  'fixup',
  'drop',
]);

const isCommitLine = (line: RebaseTodoLine): line is RebaseTodoEntry =>
  COMMIT_VERBS.has(line.action as RebaseTodoAction);

/** git's generator marks a commit empty by origin after its subject; label/reset/merge stay as is. */
export const markOriginallyEmpty = (
  lines: ReadonlyArray<RebaseTodoLine>,
  emptyOids: ReadonlySet<string>,
): ReadonlyArray<RebaseTodoLine> =>
  lines.map((line) =>
    isCommitLine(line) && line.subject !== undefined && emptyOids.has(line.oid)
      ? { ...line, subject: `${line.subject}${EMPTY_MARK}` }
      : line,
  );

export const serializeRebaseTodo = (entries: ReadonlyArray<RebaseTodoLine>): string =>
  entries.map(serializeLine).join('');

/** The todo as generated, before git strips its comments: blocks keep their `# Branch` header. */
export const serializeRebaseScript = (entries: ReadonlyArray<RebaseTodoLine>): string =>
  entries
    .map((line) => {
      const header = branchHeader(line);
      return header === ''
        ? serializeLine(line)
        : `\n${header}${resetText(line as RebaseResetLine)}`;
    })
    .join('');

const FIXUP_MESSAGES: Readonly<Record<string, FixupMessage>> = { C: 'replace', c: 'edit' };

const parseCommitLine = (line: string, verb: string, argument: string): RebaseTodoEntry => {
  const action = VERB_ALIASES[verb]!;
  const flag = action === 'fixup' ? FIXUP_FLAG.exec(argument) : null;
  const name = OBJECT_NAME.exec(flag === null ? argument : argument.slice(flag[0].length));
  if (name === null) throw invalidSequencerTodo(line);
  const subject = SUBJECT_TAIL.exec(name[2]!)?.[1];
  return {
    action,
    oid: name[1]!,
    ...(subject !== undefined ? { subject } : {}),
    ...(flag === null ? {} : { fixupMessage: FIXUP_MESSAGES[flag[1]!]! }),
  };
};

const parseLine = (line: string): RebaseTodoLine => {
  const pick = TODO_LINE.exec(line);
  if (pick !== null) return parseCommitLine(line, pick[1]!, pick[2]!);
  if (UNSUPPORTED_LINE.test(line)) return { action: 'unsupported', command: line };
  const label = LABEL_LINE.exec(line);
  if (label !== null) return { action: 'label', label: label[1]! };
  const reset = RESET_LINE.exec(line);
  if (reset !== null) {
    const subject = reset[2];
    // Stryker disable next-line ConditionalExpression: equivalent — a reset's subject is read only through `!== undefined`, so `{ subject: undefined }` reads as no subject
    return { action: 'reset', label: reset[1]!, ...(subject !== undefined ? { subject } : {}) };
  }
  const merge = MERGE_LINE.exec(line);
  if (merge === null) throw invalidSequencerTodo(line);
  return { action: 'merge', oid: merge[1]!, labels: merge[2]!.split(' '), subject: merge[3]! };
};

// git reads a line holding only blanks, a carriage return or a `#` after its indentation as a comment.
const COMMENT_LINE = /^[ \t]*(#|\r|$)/;

/** An instruction with its 1-based line in the todo text: git numbers its faults by that line, comments and blanks counted. */
export interface SourcedTodoLine {
  readonly number: number;
  readonly line: RebaseTodoLine;
}

/** A commit line keeps its source text when writing it back would not reproduce it. */
const withSourceText = (
  line: RebaseTodoLine,
  source: string,
  preceding: ReadonlyArray<string>,
): RebaseTodoLine => {
  const text = [...preceding, source].join('\n');
  return `${text}\n` === serializeLine(line) ? line : { ...line, text };
};

/** What the file held for an entry whose oid resolves to another: git writes the line back as read, so resolving must not rewrite it. */
export const sourceTextOf = (entry: RebaseTodoEntry, resolvedOid: string): string | undefined =>
  entry.text ?? (entry.oid === resolvedOid ? undefined : serializeLine(entry).slice(0, -1));

export const parseRebaseTodoLines = (text: string): ReadonlyArray<SourcedTodoLine> => {
  const lines: SourcedTodoLine[] = [];
  let comments: string[] = [];
  for (const [index, source] of text.split('\n').entries()) {
    if (COMMENT_LINE.test(source)) {
      comments.push(source);
      continue;
    }
    lines.push({ number: index + 1, line: withSourceText(parseLine(source), source, comments) });
    comments = [];
  }
  return lines;
};

/** What follows the last instruction line as the file held it: git consumes a todo from its front and never rewrites the rest. */
export const trailingOfTodo = (text: string): string => {
  const lines = text.split('\n');
  const lastInstruction = lines.map((source) => COMMENT_LINE.test(source)).lastIndexOf(false);
  return lines.slice(lastInstruction + 1).join('\n');
};

/** A file whose last instruction line git read without its newline: it copies that line on as it read it. */
const endsInUnterminatedInstruction = (text: string): boolean =>
  text !== '' && !text.endsWith('\n') && trailingOfTodo(text) === '';

const withoutFinalNewline = (text: string): string => text.replace(/\n$/, '');

/** git consumes a todo from its front and keeps the rest as read: the lines still to run, then what trailed the file. */
export const withTodoTail = (remaining: string, previous: string): string =>
  `${endsInUnterminatedInstruction(previous) ? withoutFinalNewline(remaining) : remaining}${trailingOfTodo(previous)}`;

/** The lines git consumed so far; when they end the file, its unterminated last line is copied as read. */
export const withConsumedTodo = (done: string, remaining: string, previous: string): string =>
  remaining === '' && endsInUnterminatedInstruction(previous) ? withoutFinalNewline(done) : done;

export const parseRebaseTodo = (text: string): ReadonlyArray<RebaseTodoLine> =>
  parseRebaseTodoLines(text).map(({ line }) => line);
