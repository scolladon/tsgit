/**
 * Shared builder of the interop suites that compare `rebase-merge/patch`. A row is a history of
 * three commits conflicting in `c`; `stopBoth` copies one seed, builds the row, copies it again,
 * stops git on one copy and tsgit on the other, and leaves both on disk to read.
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { gitRebaseStep, gitRebaseTodo, installHookLog, setHookFlag } from './rebase-hook-log.js';

const EPOCH = 1_700_000_000;

export const DATED_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
};

/** The bytes of a Latin-1 string: one byte per character. */
export const text = (latin1: string): Buffer => Buffer.from(latin1, 'latin1');

type Step = (dir: string) => void;

export interface PatchRow {
  readonly label: string;
  /** Extra work tree changes of the base commit, which also adds `c`. */
  readonly base?: Step;
  /** Extra work tree changes of main's commit, which also edits `c`. */
  readonly main?: Step;
  /** The changes of side's commit, which also edits `c`: the one every stop stops on. */
  readonly side: Step;
  /** A second commit on side, picked after the stopped one. */
  readonly next?: Step;
  readonly config?: ReadonlyArray<readonly [key: string, value: string]>;
}

export const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

export const write = (dir: string, name: string, content: string | Buffer): void => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), content);
};

export const remove = (dir: string, name: string): void => {
  rmSync(path.join(dir, name), { recursive: true, force: true });
};

/** Stages a gitlink at `name` over whatever was there; the empty directory keeps it staged. */
export const gitlink = (dir: string, name: string, oid: string): void => {
  remove(dir, name);
  mkdirSync(path.join(dir, name), { recursive: true });
  git(dir, 'update-index', '--add', '--replace', '--cacheinfo', `160000,${oid},${name}`);
};

export const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
};

const commitStep = (dir: string, message: string, content: string, step?: Step): void => {
  step?.(dir);
  write(dir, 'c', content);
  commitAll(dir, message);
};

/** base, then main and side each editing `c`, with side left checked out. */
const buildRow = (dir: string, row: PatchRow): void => {
  commitStep(dir, 'base', 'x\n', row.base);
  git(dir, 'branch', 'side');
  commitStep(dir, 'main', 'main\n', row.main);
  git(dir, 'checkout', '-q', 'side');
  commitStep(dir, 'side', 'side\n', row.side);
  if (row.next === undefined) return;
  row.next(dir);
  commitAll(dir, 'next');
};

export interface Line {
  readonly action: 'pick' | 'edit' | 'reword' | 'squash' | 'fixup';
  readonly rev: string;
}

interface Onto {
  /** The branch or revision rebased onto. */
  readonly upstream: string;
  /** Absent for a rebase that generates its own todo. */
  readonly todo?: ReadonlyArray<Line>;
}

export interface Stop {
  readonly name: string;
  /** Reshapes the built history so that this stop happens, and names what to run. */
  readonly arrange: (dir: string) => Onto;
  readonly rebaseMerges?: true;
}

const HAS_NEXT = 'refs/heads/side~1';

/** The revisions of the stopped commit and of the one after it, when the row has one. */
const pickedRevs = (dir: string): ReadonlyArray<string> =>
  git(dir, 'log', '-1', '--format=%s', 'side').trim() === 'next' ? [HAS_NEXT, 'side'] : ['side'];

const todoOf = (dir: string, action: Line['action']): ReadonlyArray<Line> =>
  pickedRevs(dir).map((rev, index) => ({ action: index === 0 ? action : 'pick', rev }));

/** A clean commit under the stopped one, for a member to meld into. */
const addLead = (dir: string): void => {
  const side = git(dir, 'rev-parse', 'side').trim();
  git(dir, 'checkout', '-q', '-B', 'side', 'side~1');
  write(dir, 'lead', 'lead\n');
  commitAll(dir, 'lead');
  git(dir, 'cherry-pick', side);
};

const meld = (action: 'squash' | 'fixup'): Stop => ({
  name: `${action} conflict`,
  arrange: (dir) => {
    addLead(dir);
    const todo: ReadonlyArray<Line> = [
      { action: 'pick', rev: 'side~1' },
      { action, rev: 'side' },
    ];
    return { upstream: 'main', todo };
  },
});

export const PLAIN: Stop = { name: 'a plain rebase', arrange: () => ({ upstream: 'main' }) };

export const REBASE_MERGES: Stop = {
  name: 'a --rebase-merges rebase',
  arrange: () => ({ upstream: 'main' }),
  rebaseMerges: true,
};

const PICK: Stop = {
  name: 'an interactive pick',
  arrange: (dir) => ({ upstream: 'main', todo: todoOf(dir, 'pick') }),
};

/** Onto the base, so the line fast-forwards and stops by itself. */
export const EDIT: Stop = {
  name: 'an interactive edit',
  arrange: (dir) => ({ upstream: 'main~1', todo: todoOf(dir, 'edit') }),
};

export const SQUASH: Stop = meld('squash');

export const FIXUP: Stop = meld('fixup');

/** Onto a commit on main that already holds side's tree. */
export const EMPTY_PICK: Stop = {
  name: 'an interactive pick that became empty',
  arrange: (dir) => {
    const absorbed = git(dir, 'commit-tree', 'side^{tree}', '-p', 'main', '-m', 'absorbed').trim();
    git(dir, 'branch', 'absorbed', absorbed);
    return { upstream: 'absorbed', todo: todoOf(dir, 'pick') };
  },
};

/** Onto a commit beside the base, so the pick applies cleanly and the hook refuses it. */
export const HOOK_REFUSAL: Stop = {
  name: 'an interactive pick a hook refuses',
  arrange: (dir) => {
    git(dir, 'checkout', '-q', '-b', 'beside', 'main~1');
    write(dir, 'beside', 'beside\n');
    commitAll(dir, 'beside');
    git(dir, 'checkout', '-q', 'side');
    installHookLog(dir, ['prepare-commit-msg']);
    setHookFlag(dir, 'fail', 'prepare-commit-msg');
    return { upstream: 'beside', todo: todoOf(dir, 'pick') };
  },
};

export const STOPS: ReadonlyArray<Stop> = [PLAIN, REBASE_MERGES, PICK];

export interface StopRun {
  /** The copy git rebased. */
  readonly theirs: string;
  /** The copy tsgit rebased. */
  readonly ours: string;
  /** git's exit code. */
  readonly exitCode: number;
  /** tsgit's result kind, or the error code it threw. */
  readonly outcome: string;
}

let root: string | undefined;
let runs = 0;

const copy = (from: string, to: string): void => {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
};

const buildSeed = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'merge.conflictStyle', 'merge');
};

const seedCopy = (): string => {
  if (root === undefined) {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-patch-')));
    buildSeed(path.join(root, 'seed'));
  }
  runs += 1;
  const dir = path.join(root, `git-${runs}`);
  copy(path.join(root, 'seed'), dir);
  return dir;
};

/** Removes every repository `stopBoth` and `stopBothOver` built. */
export const disposeStops = (): void => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
};

const revParse = (dir: string, rev: string): ObjectId =>
  git(dir, 'rev-parse', rev).trim() as ObjectId;

const runTheirs = (dir: string, stop: Stop, onto: Onto): number => {
  const { upstream, todo } = onto;
  if (todo === undefined) {
    const flags = stop.rebaseMerges ? ['--rebase-merges'] : [];
    return tryRunGitWithExit(['-C', dir, 'rebase', ...flags, upstream], { env: DATED_ENV })
      .exitCode;
  }
  const lines = todo.map(({ action, rev }) => `${action} ${revParse(dir, rev)}`);
  return gitRebaseTodo(dir, upstream, lines).exitCode;
};

/** What a tsgit call answered: its result kind, or the code of the error it threw. */
export const outcomeOf = async (
  run: () => ReturnType<Repository['rebase']['run']>,
): Promise<string> => {
  try {
    return (await run()).kind;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

const runOurs = async (dir: string, stop: Stop, onto: Onto): Promise<string> => {
  const { upstream, todo } = onto;
  const interactive = todo?.map(({ action, rev }) => ({
    ...(action === 'reword' ? { action, message: 'reworded' } : { action }),
    oid: revParse(dir, rev),
  }));
  const repo = await openRepository({ cwd: dir });
  try {
    return await outcomeOf(() =>
      repo.rebase.run({
        upstream,
        ...(interactive === undefined ? {} : { interactive }),
        ...(stop.rebaseMerges ? { rebaseMerges: true } : {}),
      }),
    );
  } finally {
    await repo.dispose();
  }
};

const twinsOf = (theirs: string): Pick<StopRun, 'theirs' | 'ours'> => {
  const ours = `${theirs}-ts`;
  copy(theirs, ours);
  return { theirs, ours };
};

/** A history built once, and a copy of it for tsgit. */
export const buildTwins = (build: Step): Pick<StopRun, 'theirs' | 'ours'> => {
  const theirs = seedCopy();
  build(theirs);
  return twinsOf(theirs);
};

/** Builds a history with `build`, then stops git on it and tsgit on its copy, under one clock. */
export const stopBothOver = async (build: Step, stop: Stop): Promise<StopRun> => {
  const built = seedCopy();
  build(built);
  const onto = stop.arrange(built);
  const { theirs, ours } = twinsOf(built);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const exitCode = runTheirs(theirs, stop, onto);
  const outcome = await runOurs(ours, stop, onto);
  return { theirs, ours, exitCode, outcome };
};

export const stopBoth = (row: PatchRow, stop: Stop): Promise<StopRun> =>
  stopBothOver((dir) => {
    buildRow(dir, row);
    for (const [key, value] of row.config ?? []) git(dir, 'config', key, value);
  }, stop);

export const patchPathOf = (dir: string): string => path.join(dir, '.git', 'rebase-merge', 'patch');

export const patchOf = (dir: string): Buffer => readFileSync(patchPathOf(dir));

export const expectSamePatch = (run: StopRun): void => {
  const theirs = patchOf(run.theirs);
  const ours = patchOf(run.ours);
  expect(
    Buffer.compare(ours, theirs),
    `git:\n${theirs.toString('latin1')}\ntsgit:\n${ours.toString('latin1')}`,
  ).toBe(0);
};

/** git's exit code when it dies. */
export const GIT_FATAL = 128;

/** What is left aside: the object store, what a stop never writes, and the editor template git
 *  writes into `COMMIT_EDITMSG`, which the suite's hook log copies. */
const NOT_STATE = new Set([
  'objects',
  'hooks',
  'info',
  'config',
  'description',
  'index',
  'COMMIT_EDITMSG',
  'hook.log',
]);

/** git copies a hand-written todo line as typed, without the subject tsgit's own lines carry. */
const withoutSubjects = (todo: string): string => todo.replace(/^(\w+ [0-9a-f]+) # .*$/gm, '$1');

const filesUnder = (dir: string, prefix: string): ReadonlyArray<string> =>
  readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (NOT_STATE.has(name)) return [];
    return entry.isDirectory() ? filesUnder(dir, name) : [name];
  });

export const stateOf = (dir: string): Readonly<Record<string, string>> => {
  const gitDir = path.join(dir, '.git');
  const files = filesUnder(gitDir, '').map((name) => {
    const content = readFileSync(path.join(gitDir, name), 'latin1');
    return [name, name === 'rebase-merge/done' ? withoutSubjects(content) : content] as const;
  });
  return { ...Object.fromEntries(files), 'index stages': git(dir, 'ls-files', '--stage') };
};

export const expectSameState = (run: Pick<StopRun, 'theirs' | 'ours'>): void => {
  expect(stateOf(run.ours)).toEqual(stateOf(run.theirs));
};

/** Onto a commit beside the base, so the picked `edit` applies cleanly and is not a fast-forward. */
export const EDIT_REPLAYED: Stop = {
  name: 'an interactive edit of a replayed commit',
  arrange: (dir) => {
    git(dir, 'checkout', '-q', '-b', 'beside', 'main~1');
    write(dir, 'beside', 'beside\n');
    commitAll(dir, 'beside');
    git(dir, 'checkout', '-q', 'side');
    return { upstream: 'beside', todo: [{ action: 'edit', rev: 'side' }] };
  },
};

/** Both lines `edit`, onto the base: each fast-forwards, and the first leaves its `message`. */
export const EDIT_TWICE: Stop = {
  name: 'two fast-forwarded edits',
  arrange: () => ({
    upstream: 'main~1',
    todo: [
      { action: 'edit', rev: 'side~1' },
      { action: 'edit', rev: 'side' },
    ],
  }),
};

export const resolveConflict = (dir: string): void => {
  write(dir, 'c', 'resolved\n');
  git(dir, 'add', 'c');
};

export type ResumeStep = 'continue' | 'skip';

const resumeOurs = async (dir: string, step: ResumeStep): Promise<string> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await outcomeOf(() => repo.rebase[step]() as ReturnType<Repository['rebase']['run']>);
  } finally {
    await repo.dispose();
  }
};

export const resumeBoth = async (run: StopRun, step: ResumeStep) => ({
  exitCode: gitRebaseStep(run.theirs, `--${step}`).exitCode,
  outcome: await resumeOurs(run.ours, step),
});

export const headOf = (dir: string): string => git(dir, 'rev-parse', 'HEAD').trim();
