/**
 * One diverged history, as canonical git builds it, in two directories: git merges `side` in the
 * first and tsgit in the second. Entries go in by blob and mode, so no base symlink reaches the disk.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { cp } from 'node:fs/promises';
import * as path from 'node:path';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import {
  git,
  lsStage,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const DATED_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: IDENTITY.name,
  GIT_AUTHOR_EMAIL: IDENTITY.email,
  GIT_AUTHOR_DATE: `${IDENTITY.timestamp} ${IDENTITY.timezoneOffset}`,
  GIT_COMMITTER_NAME: IDENTITY.name,
  GIT_COMMITTER_EMAIL: IDENTITY.email,
  GIT_COMMITTER_DATE: `${IDENTITY.timestamp} ${IDENTITY.timezoneOffset}`,
};

export const POSIX = process.platform !== 'win32';

const MODES = { plain: '100644', exec: '100755', link: '120000' } as const;

export type TwinFiles = Readonly<Record<string, readonly [kind: keyof typeof MODES, text: string]>>;

export interface TwinHistory {
  readonly base: TwinFiles;
  readonly ours: TwinFiles;
  readonly theirs: TwinFiles;
}

/** A history whose `f` is the files given, beside one file no side touches. */
export const withRest = (
  base: TwinFiles,
  ours: TwinFiles,
  theirs: TwinFiles,
  attributes = '',
): TwinHistory => {
  const rest: TwinFiles = {
    rest: ['plain', 'rest\n'],
    ...(attributes === '' ? {} : { '.gitattributes': ['plain', `${attributes}\n`] as const }),
  };
  return { base: { ...rest, ...base }, ours: { ...rest, ...ours }, theirs: { ...rest, ...theirs } };
};

/** What HEAD, the index, the work tree and the stop state hold. */
export const twinState = (dir: string) => ({
  head: git(dir, 'rev-parse', 'HEAD'),
  stages: lsStage(dir),
  files: Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name !== '.git')
      .sort()
      .map((name) => [name, onDisk(dir, name)]),
  ),
  stopped: existsSync(path.join(dir, '.git', 'MERGE_HEAD')),
  message: messageOf(dir),
  autoMerge: autoMergeOf(dir),
});

/** The file's kind and bytes as one line, `undefined` when nothing stands there. */
export const onDisk = (dir: string, name: string): string | undefined => {
  const at = path.join(dir, name);
  const stat = lstatSync(at, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (stat.isSymbolicLink()) return `link ${readlinkSync(at)}`;
  return `${(stat.mode & 0o100) === 0 ? 'plain' : 'exec'} ${readFileSync(at, 'latin1')}`;
};

const messageOf = (dir: string): string | undefined => {
  const at = path.join(dir, '.git', 'MERGE_MSG');
  const isFile = lstatSync(at, { throwIfNoEntry: false })?.isFile() === true;
  return isFile ? readFileSync(at, 'utf8') : undefined;
};

const autoMergeOf = (dir: string): string | undefined =>
  existsSync(path.join(dir, '.git', 'AUTO_MERGE'))
    ? git(dir, 'ls-tree', '-r', 'AUTO_MERGE')
    : undefined;

/** The mode and id `name` has in the tree of `rev`. */
export const entryIn = (dir: string, rev: string, name: string): string =>
  git(dir, 'ls-tree', rev, '--', name);

/** The index stages `name` has, in order: `123` for a full conflict, `0` when merged. */
export const stagesOf = (dir: string, name: string): string =>
  git(dir, 'ls-files', '--format=%(stage)', '--', name).replaceAll('\n', '');

const commitFiles = (dir: string, files: TwinFiles, parents: ReadonlyArray<string>): string => {
  const entries = Object.entries(files).map(([name, [kind, text]]) => {
    const id = runGit(['-C', dir, 'hash-object', '-w', '--stdin'], { input: text }).trim();
    return `${MODES[kind]} ${id}\t${name}\n`;
  });
  git(dir, 'read-tree', '--empty');
  runGit(['-C', dir, 'update-index', '--add', '--index-info'], { input: entries.join('') });
  const tree = git(dir, 'write-tree').trim();
  const parentArgs = parents.flatMap((parent) => ['-p', parent]);
  return runGit(['-C', dir, 'commit-tree', tree, ...parentArgs, '-m', 'c'], {
    env: DATED_ENV,
  }).trim();
};

/** `main` (checked out, holding ours) and `side` (theirs) diverge from one base in both directories. */
export const buildTwins = async (
  { peer, ours }: PeerPair,
  history: TwinHistory,
  config: ReadonlyArray<readonly [key: string, value: string]> = [],
): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', peer]);
  for (const [key, value] of config) git(peer, 'config', key, value);
  const base = commitFiles(peer, history.base, []);
  git(peer, 'update-ref', 'refs/heads/side', commitFiles(peer, history.theirs, [base]));
  git(peer, 'update-ref', 'refs/heads/main', commitFiles(peer, history.ours, [base]));
  git(peer, 'reset', '-q', '--hard', 'main');
  await cp(peer, ours, { recursive: true, verbatimSymlinks: true });
};

/** The tree of `side` becomes the stashed work tree, over the base `side` grew from. */
export const stashTheSide = (dir: string): void => {
  const base = git(dir, 'rev-parse', 'side^').trim();
  const index = runGit(['-C', dir, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'index']);
  const work = runGit([
    '-C',
    dir,
    'commit-tree',
    'side^{tree}',
    '-p',
    base,
    '-p',
    index.trim(),
    '-m',
    'WIP on main: c',
  ]);
  git(dir, 'stash', 'store', '-m', 'WIP on main: c', work.trim());
};

export interface TwinRuns {
  readonly exitCode: number;
  readonly stderr: string;
  /** tsgit's result kind, or the code of its refusal. */
  readonly outcome: string | undefined;
}

/** How both tools merge `side`, or the heads named: git's `-m`, `-s` and `--squash`. */
export interface TwinMerge {
  readonly heads?: ReadonlyArray<string>;
  readonly message?: string;
  readonly strategy?: 'ort' | 'resolve' | 'octopus';
  readonly squash?: boolean;
}

export const mergeTwins = async (
  { peer, ours }: PeerPair,
  { heads = ['side'], message = 'm', strategy = 'ort', squash = false }: TwinMerge = {},
): Promise<TwinRuns> => {
  const flags = ['-q', '-s', strategy, ...(squash ? ['--squash'] : []), '-m', message];
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, 'merge', ...flags, ...heads], {
    env: DATED_ENV,
  });
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.merge
    .run({ rev: heads, message, strategy, squash, author: IDENTITY, committer: IDENTITY })
    .then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, stderr, outcome };
};

export const abortTwins = async ({ peer, ours }: PeerPair): Promise<number> => {
  const { exitCode } = tryRunGitWithExit(['-C', peer, 'merge', '--abort'], { env: DATED_ENV });
  const repo = await openRepository({ cwd: ours });
  await repo.merge.abort();
  await repo.dispose();
  return exitCode;
};

export const inBoth = ({ peer, ours }: PeerPair, act: (dir: string) => void): void => {
  act(peer);
  act(ours);
};

/** Removes the one loose object holding `text` from both stores. */
export const forgetBlob = (pair: PeerPair, text: string): void =>
  inBoth(pair, (dir) => {
    const id = runGit(['-C', dir, 'hash-object', '--stdin'], { input: text }).trim();
    unlinkSync(path.join(dir, '.git', 'objects', id.slice(0, 2), id.slice(2)));
  });

/** A local change to one file; `expected` is what `onDisk` reads there afterwards. */
export interface LocalChange {
  readonly state: string;
  readonly expected: string | undefined;
  readonly posixOnly?: boolean;
  readonly apply: (pair: PeerPair, name: string) => void;
}

export const EDITED: LocalChange = {
  state: 'edited',
  expected: 'plain local\n',
  apply: (pair, name) => inBoth(pair, (dir) => writeFileSync(path.join(dir, name), 'local\n')),
};

export const RETARGETED: LocalChange = {
  state: 'retargeted',
  expected: 'link local',
  posixOnly: true,
  apply: (pair, name) =>
    inBoth(pair, (dir) => {
      unlinkSync(path.join(dir, name));
      symlinkSync('local', path.join(dir, name));
    }),
};

export const DELETED: LocalChange = {
  state: 'deleted',
  expected: undefined,
  apply: (pair, name) => inBoth(pair, (dir) => unlinkSync(path.join(dir, name))),
};

/** The file made executable and its content left alone. */
export const madeExecutable = (text: string): LocalChange => ({
  state: 'made executable',
  expected: `exec ${text}`,
  posixOnly: true,
  apply: (pair, name) => inBoth(pair, (dir) => chmodSync(path.join(dir, name), 0o755)),
});
