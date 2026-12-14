/**
 * Twin fixture for the flagged-entry interop rows: the same repository is built twice by real
 * git, one copy is driven by git and the other by tsgit, and the two end states are compared.
 * Each entry ends older than the index (not racy) unless a row asks for it.
 */
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm as removeTree,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const PINNED_DATE = '@1700000000 +0000';
const SETTLE_AGE_MS = 10_000;
const TOUCH_SHIFT_MS = 2_000;
const NEXT_SECOND_MS = 1_100;
const EXPECT_FILES_ON = ['-c', 'sparse.expectFilesOutsideOfPatterns=true'] as const;
const GIT_DIRECTORY = '.git';

export type Mutation = (repo: string) => Promise<void>;
export type Flag = 'skip-worktree' | 'assume-unchanged';

export interface Snapshot {
  readonly tags: string;
  readonly files: Readonly<Record<string, string>>;
  readonly head: string;
  readonly origHead: string;
  readonly stash: string;
}

export interface Twins {
  readonly gitRepo: string;
  readonly tsgitRepo: string;
}

export type Prepare = (repo: string) => Promise<void>;

export interface TwinFactory {
  readonly make: (prepare: Prepare) => Promise<Twins>;
  readonly dispose: () => Promise<void>;
}

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_DATE: PINNED_DATE,
  GIT_COMMITTER_DATE: PINNED_DATE,
});

export const gitIn = (repo: string, args: ReadonlyArray<string>): string =>
  runGit(['-C', repo, ...args], { env: gitEnv() });

export const tryGitIn = (repo: string, args: ReadonlyArray<string>) =>
  tryRunGitWithExit(['-C', repo, ...args], { env: gitEnv() });

const writeFiles = async (repo: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), body);
  }
};

const commitOnBranch = async (
  repo: string,
  branch: string,
  files: Readonly<Record<string, string>>,
  removed: ReadonlyArray<string> = [],
): Promise<void> => {
  gitIn(repo, ['checkout', '-q', '-b', branch, 'main']);
  await writeFiles(repo, files);
  for (const name of removed) gitIn(repo, ['rm', '-q', name]);
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', branch]);
  gitIn(repo, ['checkout', '-q', 'main']);
};

/** main = f, g, s/a, z; t1 edits f, s/a, z; t2 deletes f; t3 edits g; t4 edits f and adds n. */
export const seedB = async (repo: string): Promise<void> => {
  runGit(['init', '-q', '-b', 'main', repo]);
  gitIn(repo, ['config', 'user.name', 'A']);
  gitIn(repo, ['config', 'user.email', 'a@a']);
  gitIn(repo, ['config', 'merge.conflictStyle', 'merge']);
  await writeFiles(repo, { f: 'base\n', g: 'g\n', 's/a': 'x\n', z: 'z\n' });
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-qm', 'B']);
  await commitOnBranch(repo, 't1', { f: 't\n', 's/a': 'y\n', z: 'zz\n' });
  await commitOnBranch(repo, 't2', {}, ['f']);
  await commitOnBranch(repo, 't3', { g: 'g3\n' });
  await commitOnBranch(repo, 't4', { f: 't4\n', n: 'n\n' });
};

const workFiles = async (repo: string): Promise<string[]> => {
  const entries = await readdir(repo, { recursive: true, withFileTypes: true });
  return entries
    .map((entry) => path.relative(repo, path.join(entry.parentPath, entry.name)))
    .filter((name) => name.split(path.sep)[0] !== GIT_DIRECTORY)
    .sort();
};

const describeEntry = async (repo: string, name: string): Promise<string> => {
  const absolute = path.join(repo, name);
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink()) return `link:${await readlink(absolute)}`;
  if (stat.isDirectory()) return 'dir';
  const kind = (stat.mode & 0o111) === 0 ? 'file' : 'exec';
  return `${kind}:${await readFile(absolute, 'utf8')}`;
};

/** Every work-tree path with its kind, executable bit and bytes, symlinks by target. */
export const diskOf = async (repo: string): Promise<Record<string, string>> => {
  const names = await workFiles(repo);
  const described = await Promise.all(names.map((name) => describeEntry(repo, name)));
  return Object.fromEntries(names.map((name, i) => [name, described[i] ?? '']));
};

const optionalRev = (repo: string, rev: string): string => {
  const result = tryGitIn(repo, ['rev-parse', '-q', '--verify', rev]);
  return result.exitCode === 0 ? result.stdout.trim() : '';
};

/** Index bits as stored (the clear on read turned off), work tree, HEAD, ORIG_HEAD and refs/stash. */
export const snapshot = async (repo: string): Promise<Snapshot> => ({
  tags: gitIn(repo, [...EXPECT_FILES_ON, 'ls-files', '-v', '-s']),
  files: await diskOf(repo),
  head: optionalRev(repo, 'HEAD'),
  origHead: optionalRev(repo, 'ORIG_HEAD'),
  stash: optionalRev(repo, 'refs/stash^{tree}'),
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const wholeSecondsAgo = (ageMs: number): Date =>
  new Date(Math.floor((Date.now() - ageMs) / 1000) * 1000);

/** Age every work file, refresh the index over them, then date the index now: no entry is racy. */
export const settleNonRacy = async (repo: string): Promise<void> => {
  const past = wholeSecondsAgo(SETTLE_AGE_MS);
  for (const name of await workFiles(repo)) await utimes(path.join(repo, name), past, past);
  gitIn(repo, ['update-index', '-q', '--really-refresh']);
  const now = new Date();
  await utimes(path.join(repo, GIT_DIRECTORY, 'index'), now, now);
};

/** Date the index in the file's own second, so its entry is racy. */
export const makeRacy = async (repo: string, file: string): Promise<void> => {
  const { mtime } = await lstat(path.join(repo, file));
  await utimes(path.join(repo, GIT_DIRECTORY, 'index'), mtime, mtime);
};

/** Wait until the clock is in a new second, so a ctime written next differs from the recorded one. */
export const tickSecond = (): Promise<void> => sleep(NEXT_SECOND_MS);

export const flagPaths = (repo: string, flag: Flag, paths: ReadonlyArray<string>): void => {
  if (paths.length === 0) return;
  gitIn(repo, ['update-index', `--${flag}`, ...paths]);
};

export const edit =
  (...names: ReadonlyArray<string>): Mutation =>
  async (repo) => {
    for (const name of names) await writeFile(path.join(repo, name), 'local\n');
  };

/** Same size, same mtime, other bytes: only the content tells it from the recorded file. */
export const editKeepingMtime =
  (name: string): Mutation =>
  async (repo) => {
    const absolute = path.join(repo, name);
    const { mtime } = await lstat(absolute);
    await writeFile(absolute, 'BASE\n');
    await utimes(absolute, mtime, mtime);
  };

export const touch =
  (name: string): Mutation =>
  async (repo) => {
    const absolute = path.join(repo, name);
    const { mtime } = await lstat(absolute);
    const later = new Date(mtime.getTime() + TOUCH_SHIFT_MS);
    await utimes(absolute, later, later);
  };

export const rewriteSame =
  (name: string): Mutation =>
  async (repo) => {
    const absolute = path.join(repo, name);
    const replacement = `${absolute}.new`;
    await writeFile(replacement, await readFile(absolute));
    await rename(replacement, absolute);
  };

/** A new inode carrying the old bytes and the old mtime. */
export const copyRename =
  (name: string): Mutation =>
  async (repo) => {
    const absolute = path.join(repo, name);
    const replacement = `${absolute}.new`;
    const { mtime } = await lstat(absolute);
    await copyFile(absolute, replacement);
    await utimes(replacement, mtime, mtime);
    await rename(replacement, absolute);
  };

export const toDirectory =
  (name: string): Mutation =>
  async (repo) => {
    await removeTree(path.join(repo, name));
    await writeFiles(repo, { [`${name}/inner`]: 'inner\n' });
  };

export const toSymlink =
  (name: string, target: string): Mutation =>
  async (repo) => {
    await removeTree(path.join(repo, name));
    await symlink(target, path.join(repo, name));
  };

export const absent =
  (name: string): Mutation =>
  async (repo) => {
    await removeTree(path.join(repo, name));
  };

/** `name` is a directory in the commit; put a plain file where it stands. */
export const fileInPlaceOf =
  (name: string): Mutation =>
  async (repo) => {
    await removeTree(path.join(repo, name), { recursive: true });
    await writeFile(path.join(repo, name), 'file\n');
  };

export const chmodTo =
  (name: string, mode: number): Mutation =>
  async (repo) => {
    await chmod(path.join(repo, name), mode);
  };

/** Moves the ctime only: the mode ends where it began. */
export const chmodRoundTrip =
  (name: string): Mutation =>
  async (repo) => {
    await chmod(path.join(repo, name), 0o600);
    await chmod(path.join(repo, name), 0o644);
  };

export const untrackedFile =
  (name: string, body: string): Mutation =>
  async (repo) => {
    await writeFiles(repo, { [name]: body });
  };

export const sequence =
  (...steps: ReadonlyArray<Mutation>): Mutation =>
  async (repo) => {
    for (const step of steps) await step(repo);
  };

/** One scratch root per suite; every `make` builds the same repository twice. */
export const createTwinFactory = async (prefix: string): Promise<TwinFactory> => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  let counter = 0;
  return {
    make: async (prepare) => {
      counter += 1;
      const gitRepo = path.join(root, `git-${counter}`);
      const tsgitRepo = path.join(root, `tsgit-${counter}`);
      for (const repo of [gitRepo, tsgitRepo]) await prepare(repo);
      return { gitRepo, tsgitRepo };
    },
    dispose: () => removeTree(root, { recursive: true, force: true }),
  };
};
