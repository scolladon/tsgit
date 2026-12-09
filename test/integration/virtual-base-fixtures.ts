/**
 * Criss-cross histories as canonical git sees them, in two directories: git merges in the first and
 * tsgit in the second. Commits go in by plumbing under a per-commit date, so the order of the merge
 * bases is the same in both tools whatever the clock.
 */
import { existsSync, readdirSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import * as path from 'node:path';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import { git, type PeerPair, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const datedEnv = (seconds: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_NAME: IDENTITY.name,
  GIT_AUTHOR_EMAIL: IDENTITY.email,
  GIT_AUTHOR_DATE: `${seconds} +0000`,
  GIT_COMMITTER_NAME: IDENTITY.name,
  GIT_COMMITTER_EMAIL: IDENTITY.email,
  GIT_COMMITTER_DATE: `${seconds} +0000`,
});

/** The clock both tools merge under. */
export const MERGE_ENV = datedEnv(IDENTITY.timestamp);

export const EPOCH = 1_700_000_000;

export type FileBody = string | Uint8Array;
/** An entry that is not a plain file: an executable, a symlink (content is the target) or a gitlink (content is the commit id). */
export interface SpecialEntry {
  readonly mode: '100755' | '120000' | '160000';
  readonly content: string;
}
export type Files = Readonly<Record<string, FileBody | SpecialEntry>>;

/** A commit of a history: its tree is `files`, or the tree of the named commit (`-s ours`). */
export interface CommitSpec {
  readonly name: string;
  readonly parents: ReadonlyArray<string>;
  readonly at: number;
  readonly files: Files | { readonly sameTreeAs: string };
}

export interface HistorySpec {
  readonly commits: ReadonlyArray<CommitSpec>;
  /** Branch name to the commit it points at. */
  readonly branches: Readonly<Record<string, string>>;
  readonly config?: ReadonlyArray<readonly [key: string, value: string]>;
  /** Run in the peer after it is built and before the copy. */
  readonly prepare?: (peer: string) => void;
}

export type Kind = 'text' | 'binary';

/** `f`'s content: a middle line between two fixed ones, or a NUL-led binary line. */
export const body = (kind: Kind, word: string): FileBody =>
  kind === 'text' ? `1\n${word}\n3\n` : Buffer.from(`\0${word}\n`, 'latin1');

const asBuffer = (content: FileBody): Buffer =>
  typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);

const isSpecial = (content: FileBody | SpecialEntry): content is SpecialEntry =>
  typeof content === 'object' && 'mode' in content;

const indexEntry = (dir: string, name: string, content: FileBody | SpecialEntry): string => {
  if (isSpecial(content) && content.mode === '160000')
    return `160000 ${content.content}\t${name}\n`;
  const [mode, bytes] = isSpecial(content) ? [content.mode, content.content] : ['100644', content];
  const blob = runGit(['-C', dir, 'hash-object', '-w', '--stdin'], {
    input: asBuffer(bytes),
  }).trim();
  return `${mode} ${blob}\t${name}\n`;
};

const commitTreeOf = (dir: string, files: Files): string => {
  const entries = Object.entries(files).map(([name, content]) => indexEntry(dir, name, content));
  git(dir, 'read-tree', '--empty');
  runGit(['-C', dir, 'update-index', '--add', '--index-info'], { input: entries.join('') });
  return git(dir, 'write-tree').trim();
};

const treeOfCommit = (dir: string, commit: string): string =>
  git(dir, 'rev-parse', `${commit}^{tree}`).trim();

const commitTree = (
  dir: string,
  tree: string,
  parents: ReadonlyArray<string>,
  seconds: number,
  message: string,
): string => {
  const parentArgs = parents.flatMap((parent) => ['-p', parent]);
  return runGit(['-C', dir, 'commit-tree', tree, ...parentArgs, '-m', message], {
    env: datedEnv(seconds),
  }).trim();
};

/** One commit written by plumbing under its own date; the id it gets. */
export const commitAt = (
  dir: string,
  files: Files,
  parents: ReadonlyArray<string>,
  seconds: number,
  message: string,
): string => commitTree(dir, commitTreeOf(dir, files), parents, seconds, message);

const isShared = (files: CommitSpec['files']): files is { readonly sameTreeAs: string } =>
  'sameTreeAs' in files;

const idOf = (ids: ReadonlyMap<string, string>, name: string): string => {
  const id = ids.get(name);
  if (id === undefined) throw new Error(`fixture names no commit ${name}`);
  return id;
};

const writeCommits = (dir: string, commits: ReadonlyArray<CommitSpec>): Map<string, string> => {
  const ids = new Map<string, string>();
  for (const spec of commits) {
    const tree = isShared(spec.files)
      ? treeOfCommit(dir, idOf(ids, spec.files.sameTreeAs))
      : commitTreeOf(dir, spec.files);
    const parents = spec.parents.map((parent) => idOf(ids, parent));
    ids.set(spec.name, commitTree(dir, tree, parents, spec.at, spec.name));
  }
  return ids;
};

/** Builds the history in the peer, checks `checkout` out, then copies the repository into `ours`. */
export const buildHistory = async (
  { peer, ours }: PeerPair,
  spec: HistorySpec,
  checkout = 'main',
): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', peer]);
  for (const [key, value] of spec.config ?? []) git(peer, 'config', key, value);
  const ids = writeCommits(peer, spec.commits);
  for (const [branch, commit] of Object.entries(spec.branches)) {
    git(peer, 'update-ref', `refs/heads/${branch}`, idOf(ids, commit));
  }
  for (const [name, id] of ids) git(peer, 'update-ref', `refs/tags/at-${name}`, id);
  git(peer, 'symbolic-ref', 'HEAD', `refs/heads/${checkout}`);
  git(peer, 'reset', '-q', '--hard');
  spec.prepare?.(peer);
  await cp(peer, ours, { recursive: true, verbatimSymlinks: true });
};

export interface MergeAttempt {
  readonly rev: string;
  readonly strategy?: 'ort' | 'resolve' | 'subtree';
  /** `-X` values, as git's `-X <value>`. */
  readonly options?: ReadonlyArray<string>;
  readonly allowUnrelated?: boolean;
}

export interface MergeRuns {
  readonly exitCode: number;
  /** tsgit's result kind, or the code of its refusal. */
  readonly outcome: string | undefined;
}

const gitFlags = ({ strategy, options = [], allowUnrelated = false }: MergeAttempt): string[] => [
  ...(strategy === undefined ? [] : ['-s', strategy]),
  ...options.flatMap((option) => ['-X', option]),
  ...(allowUnrelated ? ['--allow-unrelated-histories'] : []),
];

/** Merges `rev` in both directories, git with its default message and tsgit with none. */
export const mergeBoth = async (
  { peer, ours }: PeerPair,
  attempt: MergeAttempt,
): Promise<MergeRuns> => {
  const { exitCode } = tryRunGitWithExit(
    ['-C', peer, 'merge', '--no-edit', ...gitFlags(attempt), attempt.rev],
    { env: MERGE_ENV },
  );
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.merge
    .run({
      rev: attempt.rev,
      ...(attempt.strategy === undefined ? {} : { strategy: attempt.strategy }),
      ...(attempt.options === undefined ? {} : { strategyOptions: attempt.options }),
      ...(attempt.allowUnrelated === true ? { allowUnrelatedHistories: true } : {}),
      author: IDENTITY,
      committer: IDENTITY,
    })
    .then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, outcome };
};

/** The loose object ids under `dir`. */
export const looseObjects = (dir: string): ReadonlySet<string> => {
  const root = path.join(dir, '.git', 'objects');
  const ids = readdirSync(root)
    .filter((fan) => /^[0-9a-f]{2}$/.test(fan))
    .flatMap((fan) => readdirSync(path.join(root, fan)).map((rest) => `${fan}${rest}`));
  return new Set(ids);
};

/** The loose objects `dir` holds now that it did not in `before`, sorted. */
export const newObjects = (dir: string, before: ReadonlySet<string>): string[] =>
  [...looseObjects(dir)].filter((id) => !before.has(id)).sort();

/** What the last reflog entry of HEAD says. */
export const headReflogSubject = (dir: string): string =>
  git(dir, 'log', '-g', '-1', '--format=%gs', 'HEAD').trim();

/** The blob a stage of `name` holds. */
export const stageBlob = (dir: string, stage: 1 | 2 | 3, name: string): string =>
  git(dir, 'show', `:${stage}:${name}`);

export const stageBlobId = (dir: string, stage: 1 | 2 | 3, name: string): string =>
  git(dir, 'rev-parse', `:${stage}:${name}`).trim();

export const hasGitFile = (dir: string, name: string): boolean =>
  existsSync(path.join(dir, '.git', name));

const f = (kind: Kind, word: string): Files => ({ f: body(kind, word) });

const BASE_TIME = EPOCH + 1;

/** The headline criss-cross: O, then M (main) and D (dev) crossed by `-s ours` merges. */
export const crissCross = (kind: Kind, order: 'M-older' | 'D-older'): HistorySpec => {
  const [m, d] =
    order === 'M-older' ? [BASE_TIME + 1, BASE_TIME + 2] : [BASE_TIME + 2, BASE_TIME + 1];
  return {
    commits: [
      { name: 'O', parents: [], at: BASE_TIME, files: f(kind, 'base') },
      { name: 'M', parents: ['O'], at: m, files: f(kind, 'M') },
      { name: 'D', parents: ['O'], at: d, files: f(kind, 'D') },
      { name: 'main', parents: ['M', 'D'], at: BASE_TIME + 3, files: { sameTreeAs: 'M' } },
      { name: 'dev', parents: ['D', 'M'], at: BASE_TIME + 3, files: { sameTreeAs: 'D' } },
    ],
    branches: { main: 'main', dev: 'dev' },
  };
};

export type Outcome = 'revert' | 'delete' | 'edit';

/**
 * M and D cross by ordinary merges, then one tip takes the change back (revert), takes the new
 * file out (delete) or edits `f` (edit): the virtual base holds the crossed change.
 */
export const crossedOrdinarily = (
  kind: Kind,
  order: 'M-older' | 'D-older',
  outcome: Outcome,
): HistorySpec => {
  const [m, d] =
    order === 'M-older' ? [BASE_TIME + 1, BASE_TIME + 2] : [BASE_TIME + 2, BASE_TIME + 1];
  const mainSide: Files =
    outcome === 'delete' ? { f: body(kind, 'base'), n: body(kind, 'X') } : f(kind, 'X');
  const crossed: Files = { ...mainSide, g: body(kind, 'g') };
  const { n: _removed, ...withoutN } = crossed as Record<string, FileBody>;
  const tipFiles: Files = {
    revert: { ...crossed, f: body(kind, 'base') },
    delete: withoutN,
    edit: { ...crossed, f: body(kind, 'Y') },
  }[outcome];
  const editing = outcome === 'edit';
  return {
    commits: [
      { name: 'O', parents: [], at: BASE_TIME, files: f(kind, 'base') },
      { name: 'M', parents: ['O'], at: m, files: mainSide },
      { name: 'D', parents: ['O'], at: d, files: { f: body(kind, 'base'), g: body(kind, 'g') } },
      { name: 'cross-main', parents: ['M', 'D'], at: BASE_TIME + 3, files: crossed },
      { name: 'cross-dev', parents: ['D', 'M'], at: BASE_TIME + 3, files: crossed },
      {
        name: 'tip',
        parents: [editing ? 'cross-main' : 'cross-dev'],
        at: BASE_TIME + 4,
        files: tipFiles,
      },
    ],
    branches: { main: editing ? 'tip' : 'cross-main', dev: editing ? 'cross-dev' : 'tip' },
  };
};

const tipOver = (name: string, parent: string, word: string, at: number): CommitSpec => ({
  name,
  parents: [parent],
  at,
  files: f('text', word),
});

/** Three bases a, b, c off O that both tips merge, as one commit each; the tips then differ on `f`. */
export const threeBases = (dates: Readonly<Record<'a' | 'b' | 'c', number>>): HistorySpec => {
  const late = Math.max(...Object.values(dates)) + 1;
  return {
    commits: [
      { name: 'O', parents: [], at: BASE_TIME, files: f('text', 'base') },
      { name: 'a', parents: ['O'], at: dates.a, files: f('text', 'a') },
      { name: 'b', parents: ['O'], at: dates.b, files: f('text', 'b') },
      { name: 'c', parents: ['O'], at: dates.c, files: f('text', 'c') },
      { name: 'main', parents: ['a', 'b', 'c'], at: late, files: f('text', 'MT') },
      { name: 'dev', parents: ['a', 'b', 'c'], at: late, files: f('text', 'DT') },
    ],
    branches: { main: 'main', dev: 'dev' },
  };
};

/** Two criss-cross rounds: the bases of the tips, A3 and B3, have bases A1 and B1 of their own. */
export const nestedCrissCross = (
  dates: Readonly<Record<'b1' | 'a1' | 'a3' | 'b3', number>>,
): HistorySpec => ({
  commits: [
    { name: 'O', parents: [], at: BASE_TIME, files: f('text', 'base') },
    { name: 'b1', parents: ['O'], at: dates.b1, files: f('text', 'B1') },
    { name: 'a1', parents: ['O'], at: dates.a1, files: f('text', 'A1') },
    { name: 'a3', parents: ['a1', 'b1'], at: dates.a3, files: f('text', 'A3') },
    { name: 'b3', parents: ['b1', 'a1'], at: dates.b3, files: f('text', 'B3') },
    { name: 'main', parents: ['a3', 'b3'], at: EPOCH + 100, files: f('text', 'MT') },
    { name: 'dev', parents: ['b3', 'a3'], at: EPOCH + 100, files: f('text', 'DT') },
  ],
  branches: { main: 'main', dev: 'dev' },
});

/** Three bases b1, b2, b3 over x1 and x2, the digits naming each base's first parent; one date throughout. */
export const octopusTips = (digits: string): HistorySpec => ({
  commits: [
    { name: 'O', parents: [], at: EPOCH, files: f('text', 'base') },
    { name: 'x1', parents: ['O'], at: EPOCH, files: f('text', 'X1') },
    { name: 'x2', parents: ['O'], at: EPOCH, files: f('text', 'X2') },
    ...[...digits].map(
      (digit, i): CommitSpec => ({
        name: `b${i + 1}`,
        parents: digit === '1' ? ['x1', 'x2'] : ['x2', 'x1'],
        at: EPOCH,
        files: { sameTreeAs: `x${digit}` },
      }),
    ),
    { name: 'main', parents: ['b1', 'b2', 'b3'], at: EPOCH, files: f('text', 'MT') },
    { name: 'dev', parents: ['b1', 'b2', 'b3'], at: EPOCH, files: f('text', 'DT') },
  ],
  branches: { main: 'main', dev: 'dev' },
});

/** Two roots R1 (main) and R2 (dev): crossed by `-s ours` merges, or left unrelated. */
export const rootedPair = (crossed: boolean): HistorySpec => ({
  commits: [
    { name: 'R1', parents: [], at: BASE_TIME, files: f('text', 'R1') },
    { name: 'R2', parents: [], at: BASE_TIME + 1, files: f('text', 'R2') },
    ...(crossed
      ? [
          { name: 'main', parents: ['R1', 'R2'], at: BASE_TIME + 2, files: { sameTreeAs: 'R1' } },
          { name: 'dev', parents: ['R2', 'R1'], at: BASE_TIME + 2, files: { sameTreeAs: 'R2' } },
        ]
      : []),
  ],
  branches: crossed ? { main: 'main', dev: 'dev' } : { main: 'R1', dev: 'R2' },
});

/** A criss-cross with a commit above it on `ahead`, and `behind` holding one of its merges. */
export const crissCrossWithTip = (): HistorySpec => {
  const base = crissCross('text', 'M-older');
  return {
    commits: [...base.commits, tipOver('ahead', 'main', 'A', BASE_TIME + 4)],
    branches: { ...base.branches, ahead: 'ahead', behind: 'main' },
  };
};
