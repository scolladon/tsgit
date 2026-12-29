/**
 * The twin seed of the no-commit rows: one history built with real git, copied once per tool, and
 * the record that compares the two copies after a cherry-pick or a revert that did not commit.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const EPOCH_SECONDS = 1_700_000_000;
const EPOCH_MILLISECONDS = EPOCH_SECONDS * 1000;
const EXECUTABLE_BITS = 0o111;

const FIXED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@a',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@a',
  GIT_AUTHOR_DATE: `${EPOCH_SECONDS} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH_SECONDS} +0000`,
};

const QUIET_CONFIG = ['-c', 'core.editor=true', '-c', 'commit.gpgsign=false'];

const STATE_FILES = [
  'MERGE_MSG',
  'SQUASH_MSG',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'AUTO_MERGE',
  'ORIG_HEAD',
  'sequencer/todo',
  'sequencer/head',
  'sequencer/opts',
  'sequencer/abort-safety',
] as const;

/** Runs one argv in `dir`; a refusal is data here, not a throw. */
export const runGitStep = (dir: string, args: ReadonlyArray<string>) =>
  tryRunGitWithExit(['-C', dir, ...QUIET_CONFIG, ...args], { env: FIXED_ENV });

/** Runs each argv in `dir` and returns the exit codes. */
export const runGitSteps = (
  dir: string,
  steps: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<number> => steps.map((args) => runGitStep(dir, args).exitCode);

/** What git prints; a read git refuses throws, so that no row compares two empty texts. */
const out = (dir: string, args: ReadonlyArray<string>): string => {
  const read = runGitStep(dir, args);
  if (read.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} exited ${read.exitCode}: ${read.stderr}`);
  return read.stdout;
};

const put = (dir: string, file: string, text: string): void => {
  writeFileSync(path.join(dir, file), text);
};

const branchOff = (dir: string, name: string, file: string, text: string): void => {
  runGitSteps(dir, [
    ['checkout', '-q', 'base'],
    ['checkout', '-qb', name],
  ]);
  put(dir, file, text);
  runGitSteps(dir, [
    ['add', '.'],
    ['commit', '-qm', name],
  ]);
};

const buildHistory = (dir: string): void => {
  runGitSteps(dir, [
    ['-c', 'init.defaultBranch=main', 'init', '-q'],
    ['config', 'user.name', 'a'],
    ['config', 'user.email', 'a@a'],
  ]);
  put(dir, 'keep', 'k\n');
  put(dir, 'c', 'base\n');
  runGitSteps(dir, [
    ['add', '.'],
    ['commit', '-qm', 'base'],
    ['branch', 'base'],
  ]);
  branchOff(dir, 'u3', 'n', 'n\n');
  branchOff(dir, 'u4', 'o', 'o\n');
  branchOff(dir, 'u5', 'c', 'u5\n');
  branchOff(dir, 'x', 'c', 'x\n');
  runGitSteps(dir, [['checkout', '-q', 'main']]);
  put(dir, 'c', 'stash\n');
  runGitSteps(dir, [['stash', 'push', '-q']]);
  put(dir, 'c', 'main\n');
  runGitSteps(dir, [['commit', '-qam', 'main']]);
  put(dir, 'c', 'main2\n');
  runGitSteps(dir, [['commit', '-qam', 'main2']]);
  branchOff(dir, 'ff', 'f', 'f\n');
  runGitSteps(dir, [['checkout', '-q', 'main']]);
};

/** Builds the state no operation has touched, in a fresh directory under `root`. */
export const buildNoCommitSeed = (root: string): string => {
  const seed = path.join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  buildHistory(seed);
  return seed;
};

/** A fresh scratch directory; the caller removes it. */
export const makeScratchRoot = (slug: string): string =>
  realpathSync(mkdtempSync(path.join(os.tmpdir(), `tsgit-${slug}-`)));

export const copyTwins = (
  seed: string,
  root: string,
  label: string,
): { readonly git: string; readonly ours: string } => {
  const git = path.join(root, 'rows', label, 'git');
  const ours = path.join(root, 'rows', label, 'ours');
  for (const dir of [git, ours]) cpSync(seed, dir, { recursive: true });
  return { git, ours };
};

const filesUnder = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true })
    .filter(({ name }) => name !== '.git')
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? filesUnder(full) : [full];
    })
    .sort();

const workTreeOf = (dir: string) =>
  filesUnder(dir).map((file) => ({
    path: path.relative(dir, file),
    mode: lstatSync(file).mode & EXECUTABLE_BITS ? 'executable' : 'file',
    text: readFileSync(file, 'utf8'),
  }));

const textOrAbsent = (file: string): string | null =>
  existsSync(file) ? readFileSync(file, 'utf8') : null;

/** The comparison record: what a pick or revert that did not commit must leave as git does. */
export const noCommitState = (dir: string) => ({
  files: workTreeOf(dir),
  index: out(dir, ['ls-files', '-s', '-v']),
  head: out(dir, ['rev-parse', 'HEAD']),
  commit: out(dir, ['cat-file', 'commit', 'HEAD']),
  refs: out(dir, ['for-each-ref', '--format=%(refname) %(objectname)', '--exclude=refs/stash']),
  state: Object.fromEntries(
    STATE_FILES.map((name) => [name, textOrAbsent(path.join(dir, '.git', name))]),
  ),
  sequencerDirectory: existsSync(path.join(dir, '.git', 'sequencer')),
});

/** Runs the tsgit side under the clock git's fixed dates stand for. */
export const withFixedClock = async <T>(run: () => Promise<T>): Promise<T> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLISECONDS);
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
};
