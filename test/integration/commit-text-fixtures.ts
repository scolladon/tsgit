/**
 * Shared objects of the interop suites about commit text that is not UTF-8. Each one is written
 * byte for byte by git, from a string holding one character per byte.
 */
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import type { ObjectId } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { runGit, runGitBytes } from './interop-helpers.js';
import {
  buildTwins,
  commitAll,
  DATED_ENV,
  git,
  type Line,
  stateOf,
  write,
} from './rebase-patch-fixtures.js';

/** An `encoding ISO-8859-1` header, or no encoding header. */
export type Source = 'header' | 'raw';

export const SOURCES: ReadonlyArray<Source> = ['header', 'raw'];

const ENCODING_HEADER: Readonly<Record<Source, string>> = {
  header: 'encoding ISO-8859-1\n',
  raw: '',
};

export const RAW_NAME = 'J\xE9';
export const RAW_MESSAGE = 'caf\xE9\n\nb\xE9\n';

const person = (name: string): string => `${name} <a\xE9@x> 1700000000 +0000`;

/** Writes the object whose bytes are `latin1`, one byte per character, and returns its id. */
export const writeRawObject = (dir: string, type: 'commit' | 'tag', latin1: string): ObjectId =>
  runGit(['-C', dir, 'hash-object', '-t', type, '-w', '--stdin'], {
    input: Buffer.from(latin1, 'latin1'),
  }).trim() as ObjectId;

export interface RawCommit {
  /** Header lines after `committer`, each ending in a line feed. */
  readonly headers: string;
  readonly message: string;
  readonly person: string;
}

/** The bytes of a commit over HEAD's tree and parents. */
export const rawCommitBytes = (dir: string, commit: RawCommit): string => {
  const [tree, ...parents] = git(dir, 'log', '-1', '--format=%T %P').trim().split(' ');
  const header = [
    `tree ${tree}`,
    ...parents.filter((parent) => parent !== '').map((parent) => `parent ${parent}`),
    `author ${commit.person}`,
    `committer ${commit.person}`,
  ].join('\n');
  return `${header}\n${commit.headers}\n${commit.message}`;
};

export const commitBytes = (
  dir: string,
  source: Source,
  message: string,
  name: string = RAW_NAME,
): string =>
  rawCommitBytes(dir, { headers: ENCODING_HEADER[source], message, person: person(name) });

/** Rewrites the commit just made as the raw bytes of `commit`, and moves the branch to it. */
export const amendWith = (dir: string, commit: RawCommit): void => {
  const id = writeRawObject(dir, 'commit', rawCommitBytes(dir, commit));
  git(dir, 'reset', '-q', '--hard', id);
};

export const amendRaw = (dir: string, source: Source, message: string, name?: string): void => {
  const id = writeRawObject(dir, 'commit', commitBytes(dir, source, message, name));
  git(dir, 'reset', '-q', '--hard', id);
};

type Build = (dir: string) => void;

const commitFile = (dir: string, file: string, content: string, message: string): void => {
  write(dir, file, content);
  commitAll(dir, message);
};

/** base and main's own commit, with side branched off base and checked out. */
export const forkedAt = (dir: string, file: string, content: string): void => {
  commitFile(dir, 'c', 'x\n', 'base');
  git(dir, 'branch', 'side');
  commitFile(dir, file, content, 'main');
  git(dir, 'checkout', '-q', 'side');
};

type Amend = (dir: string, message: string) => void;

/** The messages of side's two commits. */
type Messages = readonly [first: string, second: string];

const amendAs =
  (source: Source): Amend =>
  (dir, message) =>
    amendRaw(dir, source, message);

/** A commit whose author, committer and message are all UTF-8. */
const amendUtf8: Amend = (dir, message) =>
  amendWith(dir, {
    headers: '',
    message,
    person: 'J\xC3\xA9 <a\xC3\xA9@x> 1700000000 +0000',
  });

const UTF8_MESSAGE = 'caf\xC3\xA9\n\nb\xC3\xA9\n';

const cleanOf =
  (amend: Amend, [first, second]: Messages): Build =>
  (dir) => {
    forkedAt(dir, 'm', 'm\n');
    commitFile(dir, 'a', 'a\n', 'a');
    amend(dir, first);
    commitFile(dir, 'b', 'b\n', 'b');
    amend(dir, second);
  };

const conflictOf =
  (amend: Amend, [first, second]: Messages): Build =>
  (dir) => {
    forkedAt(dir, 'c', 'main\n');
    commitFile(dir, 'c', 'side\n', 'side');
    amend(dir, first);
    commitFile(dir, 'n', 'n\n', 'next');
    amend(dir, second);
  };

/** main adds `m`; side adds `a` and `b`, two raw commits, and stays checked out. */
export const cleanHistory = (source: Source): Build =>
  cleanOf(amendAs(source), [RAW_MESSAGE, 's\xE9cond\n']);

/** main and side both edit `c`; side then adds `n`. side stays checked out. */
export const conflictHistory = (source: Source): Build =>
  conflictOf(amendAs(source), [RAW_MESSAGE, 'n\xE9xt\n']);

/** `cleanHistory` in UTF-8 throughout. */
export const utf8CleanHistory: Build = cleanOf(amendUtf8, [UTF8_MESSAGE, 's\xC3\xA9cond\n']);

/** `conflictHistory` in UTF-8 throughout. */
export const utf8ConflictHistory: Build = conflictOf(amendUtf8, [UTF8_MESSAGE, 'n\xC3\xA9xt\n']);

/** `cleanHistory` whose tip is Shift_JIS: its bytes `83 65` are the one character U+30C6. */
const shiftJisTip: Build = (dir) => {
  cleanHistory('raw')(dir);
  amendWith(dir, {
    headers: 'encoding Shift_JIS\n',
    message: '\x83\x65\n',
    person: 'A <a@x> 1700000000 +0000',
  });
};

/** `utf8CleanHistory` whose tip also names its encoding. */
const utf8HeaderTip: Build = (dir) => {
  utf8CleanHistory(dir);
  amendWith(dir, {
    headers: 'encoding UTF-8\n',
    message: 'caf\xC3\xA9\n',
    person: 'J\xC3\xA9 <a\xC3\xA9@x> 1700000000 +0000',
  });
};

/** The histories a reader of commit text is compared with git on. */
export const TEXT_HISTORIES: ReadonlyArray<{ readonly label: string; readonly build: Build }> = [
  { label: 'two commits with an ISO-8859-1 header', build: cleanHistory('header') },
  { label: 'a commit with a Shift_JIS header', build: shiftJisTip },
  { label: 'raw commits that are not UTF-8', build: cleanHistory('raw') },
  { label: 'UTF-8 commits without an encoding header', build: utf8CleanHistory },
  { label: 'a commit with a UTF-8 header', build: utf8HeaderTip },
];

export const onMain =
  (build: Build): Build =>
  (dir) => {
    build(dir);
    git(dir, 'checkout', '-q', 'main');
  };

/** side's last two commits, named before either tool moves a branch. */
export interface Picked {
  readonly first: ObjectId;
  readonly second: ObjectId;
}

export interface Scenario {
  readonly build: Build;
  readonly theirs: (dir: string, picked: Picked) => void;
  readonly ours: (repo: Repository, picked: Picked) => Promise<unknown>;
}

export interface Twins {
  readonly theirs: string;
  readonly ours: string;
}

const EPOCH_MILLIS = 1_700_000_000_000;

const revParse = (dir: string, rev: string): ObjectId =>
  git(dir, 'rev-parse', rev).trim() as ObjectId;

/** Builds one history, runs git on one copy and tsgit on the other, under one clock. */
export const runBoth = async ({ build, theirs, ours }: Scenario): Promise<Twins> => {
  const twins = buildTwins(build);
  const picked = {
    first: revParse(twins.theirs, 'side~1'),
    second: revParse(twins.theirs, 'side'),
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLIS);
  try {
    theirs(twins.theirs, picked);
    const repo = await openRepository({ cwd: twins.ours });
    try {
      await ours(repo, picked);
    } finally {
      await repo.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
  return twins;
};

export const commitOf = (dir: string, rev = 'HEAD'): Uint8Array =>
  runGitBytes(['-C', dir, 'cat-file', 'commit', rev]);

export const expectSameBytes = (ours: Uint8Array, theirs: Uint8Array): void => {
  const dump = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
  expect(Buffer.compare(ours, theirs), `git:\n${dump(theirs)}\ntsgit:\n${dump(ours)}`).toBe(0);
};

/** `stateOf` drops the subjects of `done`. git edits its own todo here, so they compare too. */
const doneWithSubjects = (dir: string): Readonly<Record<string, string>> => {
  const done = path.join(dir, '.git', 'rebase-merge', 'done');
  return existsSync(done) ? { 'done, subjects included': readFileSync(done, 'latin1') } : {};
};

/** git's reflog subjects are cut for raw commits: tsgit's reflog keeps U+FFFD for their bytes. */
export const textStateOf = (dir: string, source: Source): Readonly<Record<string, string>> => {
  const state = { ...stateOf(dir), ...doneWithSubjects(dir) };
  if (source === 'header') return state;
  return Object.fromEntries(
    Object.entries(state).map(([name, content]) => [
      name,
      name.startsWith('logs/') ? content.replace(/\t.*$/gm, '') : content,
    ]),
  );
};

export const expectSameTextState = (run: Twins, source: Source): void => {
  expect(textStateOf(run.ours, source)).toEqual(textStateOf(run.theirs, source));
};

/** COMMIT_EDITMSG without git's template, which tsgit does not write. */
export const editMsgOf = (dir: string): string =>
  readFileSync(path.join(dir, '.git', 'COMMIT_EDITMSG'), 'latin1')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .trimEnd();

export interface TodoLine {
  readonly action: Exclude<Line['action'], 'reword'>;
  readonly rev: string;
}

/** git's `sequence.editor`: gives the nth pick of its todo the nth action. */
const sequenceEditor = (lines: ReadonlyArray<TodoLine>): string => {
  const edits = lines.map(({ action }, index) => `-e '${index + 1}s/^pick/${action}/'`).join(' ');
  return `sequence.editor=f() { LC_ALL=C sed ${edits} "$1" > "$1.t" && mv "$1.t" "$1"; }; f`;
};

/** Rebases side onto main interactively, git on one copy and tsgit on the other, under one clock. */
export const rebaseBoth = async (run: Twins, lines: ReadonlyArray<TodoLine>): Promise<void> => {
  const interactive = lines.map(({ action, rev }) => ({ action, oid: revParse(run.theirs, rev) }));
  const { GIT_SEQUENCE_EDITOR: _ignored, ...env } = DATED_ENV;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLIS);
  try {
    runGit(['-C', run.theirs, '-c', sequenceEditor(lines), 'rebase', '-i', 'main'], { env });
    const repo = await openRepository({ cwd: run.ours });
    try {
      await repo.rebase.run({ upstream: 'main', interactive });
    } finally {
      await repo.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
};
