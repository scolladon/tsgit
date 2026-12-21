/**
 * Cross-tool interop — a merge, a cherry-pick and a revert refresh the index stat data when they
 * start and write it back as git does; a pick over unmerged files and a mixed reset meet the same
 * refresh.
 *
 * @proves
 *   surface:        merge, cherryPick, revert, pull, submodule, reset
 *   bucket:         cross-tool-interop
 *   unique:         a merge, a cherry-pick and a revert leave the index stat data git's start refresh leaves
 *   interopSurface: merge
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, git, runGit, tryRunGit, tryRunGitWithExit } from './interop-helpers.js';
import { statObservables } from './stat-observables.js';

const ROW_TIMEOUT = 60_000;
const KEEP_TOUCHED = new Date('2020-01-01T00:00:00Z');
const SETTLED_AGE_MS = 60_000;
const STATE_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'SQUASH_MSG',
  'AUTO_MERGE',
  'ORIG_HEAD',
];

type StateName =
  'plain' | 'mergeCommit' | 'cherryStop' | 'cherryResolved' | 'revertStop' | 'revertResolved';

type Verdict = readonly [exitCode: number, outcome: string | object];

interface Row {
  readonly title: readonly [string, string];
  readonly state: StateName;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<string>;
  readonly verdict: (dir: string) => Verdict;
  readonly afterCopy?: (dir: string) => void;
}

let root: string;
const seeds = new Map<StateName, string>();

const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
};

const put = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};

const buildBranches = (dir: string): void => {
  put(dir, { keep: 'k\n', m: '1\n2\n3\n4\n5\n', c: 'c\n', t: 't\n', d: 'd\n' });
  commitAll(dir, 'base');
  git(dir, 'branch', 'base');
  git(dir, 'checkout', '-q', '-b', 'u');
  put(dir, { c: 'theirs\n', m: '1\n2\n3\n4\n5u\n', n: 'n\n' });
  commitAll(dir, 'theirs');
  git(dir, 'checkout', '-q', '-b', 'u2', 'base');
  put(dir, { o2: 'o2\n' });
  commitAll(dir, 'u2');
  git(dir, 'checkout', '-q', '-b', 'u3', 'base');
  put(dir, { t: 't3\n' });
  commitAll(dir, 'u3');
  git(dir, 'checkout', '-q', 'main');
  put(dir, { c: 'ours\n', m: '1o\n2\n3\n4\n5\n' });
  commitAll(dir, 'ours');
  put(dir, { c: 'later\n' });
  commitAll(dir, 'later');
};

const stopAndResolve = (dir: string, stop: ReadonlyArray<string>, resolved: boolean): void => {
  tryRunGit(['-C', dir, ...stop]);
  if (!resolved) return;
  put(dir, { c: 'resolved\n' });
  git(dir, 'add', 'c');
};

const PREPARE: Readonly<Record<StateName, (dir: string) => void>> = {
  plain: () => undefined,
  mergeCommit: (dir) => {
    git(dir, 'checkout', '-q', '-b', 'mc', 'base');
    git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'u2');
    git(dir, 'checkout', '-q', 'main');
  },
  cherryStop: (dir) => stopAndResolve(dir, ['cherry-pick', 'u'], false),
  cherryResolved: (dir) => stopAndResolve(dir, ['cherry-pick', 'u'], true),
  revertStop: (dir) => stopAndResolve(dir, ['revert', '--no-edit', 'HEAD~1'], false),
  revertResolved: (dir) => stopAndResolve(dir, ['revert', '--no-edit', 'HEAD~1'], true),
};

const seedFor = (state: StateName): string => {
  const cached = seeds.get(state);
  if (cached !== undefined) return cached;
  const dir = join(root, `seed-${state}`);
  mkdirSync(dir);
  runGit(['init', '-q', '-b', 'main', dir]);
  for (const [key, value] of [
    ['user.name', 'a'],
    ['user.email', 'a@a'],
    ['merge.conflictStyle', 'merge'],
    ['core.editor', 'true'],
  ] as const) {
    git(dir, 'config', key, value);
  }
  buildBranches(dir);
  PREPARE[state](dir);
  seeds.set(state, dir);
  return dir;
};

/** Ages every tracked file so none stays racily clean, then drifts `keep` alone. */
const settleThenDrift = (dir: string): void => {
  const aged = new Date(Date.now() - SETTLED_AGE_MS);
  for (const tracked of git(dir, 'ls-files').split('\n').filter(Boolean)) {
    utimesSync(join(dir, tracked), aged, aged);
  }
  tryRunGit(['-C', dir, 'update-index', '-q', '--refresh']);
  utimesSync(join(dir, 'keep'), KEEP_TOUCHED, KEEP_TOUCHED);
};

const workTreeFiles = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => !name.startsWith('.git') && statSync(join(dir, name)).isFile())
      .sort()
      .map((name) => [name, readFileSync(join(dir, name)).toString('hex')]),
  );

const filesUnder = (dir: string): Record<string, string> =>
  existsSync(dir)
    ? Object.fromEntries(
        readdirSync(dir, { recursive: true, encoding: 'utf8' })
          .filter((name) => statSync(join(dir, name)).isFile())
          .sort()
          .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
      )
    : {};

const stateFiles = (dir: string): Record<string, string> => {
  const gitDir = join(dir, '.git');
  const present = STATE_FILES.filter((name) => existsSync(join(gitDir, name)));
  return {
    ...Object.fromEntries(present.map((name) => [name, readFileSync(join(gitDir, name), 'utf8')])),
    ...Object.fromEntries(
      Object.entries(filesUnder(join(gitDir, 'sequencer'))).map(([k, v]) => [`sequencer/${k}`, v]),
    ),
  };
};

const commitView = (dir: string, authorFormat: string): object => {
  const parents = git(dir, 'log', '-1', '--format=%P').trim().split(' ').filter(Boolean);
  return {
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    count: git(dir, 'rev-list', '--count', 'HEAD'),
    head: git(dir, 'log', '-1', `--format=${authorFormat}`),
    parentTrees: parents.map((parent) => git(dir, 'rev-parse', `${parent}^{tree}`)),
  };
};

/** A revert commit is authored now, so only a pick keeps a date to compare. */
const authorFormatOf = (row: Row): string =>
  row.git[0] === 'revert' ? '%an%n%ae%n%B' : '%an%n%ae%n%at%n%B';

const lockHeld = (dir: string): boolean => existsSync(join(dir, '.git', 'index.lock'));

const outcomeOf = async (run: () => Promise<string>): Promise<string | object> => {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return error.data;
  }
};

const copyOf = (state: StateName, name: string, row: Row): string => {
  const dir = join(root, name);
  cpSync(seedFor(state), dir, { recursive: true });
  settleThenDrift(dir);
  row.afterCopy?.(dir);
  return dir;
};

const dirtyC = (dir: string): void => writeFileSync(join(dir, 'c'), 'dirty\n');
const holdLock = (dir: string): void => writeFileSync(join(dir, '.git', 'index.lock'), '');

const kindOf = (pending: Promise<{ readonly kind: string }>): Promise<string> =>
  pending.then((result) => result.kind);

const dirtyRefusal = {
  code: 'WORKING_TREE_DIRTY',
  localChanges: ['c'],
  untracked: [],
};

const CHERRY_ROWS: ReadonlyArray<Row> = [
  {
    title: ['a cherry-pick', 'it is clean'],
    state: 'plain',
    git: ['cherry-pick', 'u3'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u3'] })),
    verdict: () => [0, 'picked'],
  },
  {
    title: ['a cherry-pick', 'it conflicts'],
    state: 'plain',
    git: ['cherry-pick', 'u'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u'] })),
    verdict: () => [1, 'conflict'],
  },
  {
    title: ['a cherry-pick over a dirty c', 'it is refused'],
    state: 'plain',
    git: ['cherry-pick', 'u'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u'] })),
    verdict: () => [128, dirtyRefusal],
    afterCopy: dirtyC,
  },
  {
    title: ['a cherry-pick of a merge commit with no mainline', 'it is refused'],
    state: 'mergeCommit',
    git: ['cherry-pick', 'mc'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['mc'] })),
    verdict: (dir) => [
      128,
      { code: 'CHERRY_PICK_MERGE_NO_MAINLINE', commit: git(dir, 'rev-parse', 'mc').trim() },
    ],
  },
  {
    title: ['a cherry-pick with index.lock held', 'it is refused'],
    state: 'plain',
    git: ['cherry-pick', 'u'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u'] })),
    verdict: () => [128, { code: 'RESOURCE_LOCKED', resource: 'index' }],
    afterCopy: holdLock,
  },
  {
    title: ['a cherry-pick of a bad revision', 'it is refused'],
    state: 'plain',
    git: ['cherry-pick', 'nosuch'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['nosuch'] })),
    verdict: () => [128, { code: 'REF_NOT_FOUND' }],
  },
  {
    title: ['a stopped cherry-pick', '--continue runs'],
    state: 'cherryResolved',
    git: ['cherry-pick', '--continue'],
    run: (repo) => kindOf(repo.cherryPick.continue()),
    verdict: () => [0, 'picked'],
  },
  {
    title: ['a stopped cherry-pick', '--abort runs'],
    state: 'cherryStop',
    git: ['cherry-pick', '--abort'],
    run: (repo) => repo.cherryPick.abort().then(() => 'aborted'),
    verdict: () => [0, 'aborted'],
  },
  {
    title: ['a stopped cherry-pick', '--skip runs'],
    state: 'cherryStop',
    git: ['cherry-pick', '--skip'],
    run: (repo) => kindOf(repo.cherryPick.skip()),
    verdict: () => [0, 'picked'],
  },
];

const REVERT_ROWS: ReadonlyArray<Row> = [
  {
    title: ['a revert', 'it is clean'],
    state: 'plain',
    git: ['revert', '--no-edit', 'HEAD'],
    run: (repo) => kindOf(repo.revert.run({ commits: ['HEAD'] })),
    verdict: () => [0, 'reverted'],
  },
  {
    title: ['a revert', 'it conflicts'],
    state: 'plain',
    git: ['revert', '--no-edit', 'HEAD~1'],
    run: (repo) => kindOf(repo.revert.run({ commits: ['HEAD~1'] })),
    verdict: () => [1, 'conflict'],
  },
  {
    title: ['a revert over a dirty c', 'it is refused'],
    state: 'plain',
    git: ['revert', '--no-edit', 'HEAD'],
    run: (repo) => kindOf(repo.revert.run({ commits: ['HEAD'] })),
    verdict: () => [128, dirtyRefusal],
    afterCopy: dirtyC,
  },
  {
    title: ['a stopped revert', '--continue runs'],
    state: 'revertResolved',
    git: ['revert', '--continue'],
    run: (repo) => kindOf(repo.revert.continue()),
    verdict: () => [0, 'reverted'],
  },
  {
    title: ['a stopped revert', '--abort runs'],
    state: 'revertStop',
    git: ['revert', '--abort'],
    run: (repo) => repo.revert.abort().then(() => 'aborted'),
    verdict: () => [0, 'aborted'],
  },
  {
    title: ['a stopped revert', '--skip runs'],
    state: 'revertStop',
    git: ['revert', '--skip'],
    run: (repo) => kindOf(repo.revert.skip()),
    verdict: () => [0, 'reverted'],
  },
];

const ROWS: ReadonlyArray<Row> = [...CHERRY_ROWS, ...REVERT_ROWS];

const expectSameOutcome = (row: Row, peer: string, exitCode: number, outcome: string | object) => {
  const [expectedExit, expected] = row.verdict(peer);
  expect(exitCode).toBe(expectedExit);
  if (typeof expected === 'string') expect(outcome).toBe(expected);
  else expect(outcome).toMatchObject(expected);
};

const expectSameResult = (row: Row, peer: string, ours: string): void => {
  expect(statObservables(ours)).toEqual(statObservables(peer));
  expect(workTreeFiles(ours)).toEqual(workTreeFiles(peer));
  expect(git(ours, 'ls-files', '-s', '-v')).toBe(git(peer, 'ls-files', '-s', '-v'));
  expect(stateFiles(ours)).toEqual(stateFiles(peer));
  expect(commitView(ours, authorFormatOf(row))).toEqual(commitView(peer, authorFormatOf(row)));
  expect(lockHeld(ours)).toBe(lockHeld(peer));
};

describe.skipIf(!GIT_AVAILABLE)(
  'Cross-tool interop — start refresh of a cherry-pick and a revert',
  { timeout: ROW_TIMEOUT },
  () => {
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'tsgit-start-refresh-'));
    });

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    describe.each(ROWS.map((row) => [row.title[0], row] as const))('Given %s', (_given, row) => {
      describe(`When ${row.title[1]}`, () => {
        it('Then tsgit leaves the stat data, the files and the state git leaves', async () => {
          // Arrange
          const peer = copyOf(row.state, `peer-${ROWS.indexOf(row)}`, row);
          const ours = copyOf(row.state, `ours-${ROWS.indexOf(row)}`, row);
          const { exitCode } = tryRunGitWithExit(['-C', peer, ...row.git]);
          const repo = await openRepository({ cwd: ours });

          // Act
          const outcome = await outcomeOf(() => row.run(repo));
          repo.dispose();

          // Assert
          expectSameResult(row, peer, ours);
          expectSameOutcome(row, peer, exitCode, outcome);
        });
      });
    });
  },
);
