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
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MergeRunInput } from '../../src/application/commands/merge.js';
import type { ResetOptions } from '../../src/application/commands/reset.js';
import { TsgitError } from '../../src/domain/error.js';
import { type OpenNodeRepositoryOptions, openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, runGit, tryRunGit, tryRunGitWithExit } from './interop-helpers.js';
import { withMergeFileLabelsNamed } from './merge-file-labels.js';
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
  | 'plain'
  | 'mergeCommit'
  | 'cherryStop'
  | 'cherryResolved'
  | 'revertStop'
  | 'revertResolved'
  | 'mergeStop'
  | 'mergeResolved'
  | 'sequenceStop'
  | 'cherryLeftover'
  | 'revertLeftover'
  | 'mergeLeftover'
  | 'sequenceLeftover'
  | 'sequenceAlone'
  | 'stashStop'
  | 'pulled'
  | 'virtualBase'
  | 'super';

type Verdict = readonly [exitCode: number, outcome: string | object];

interface Row {
  readonly title: readonly [string, string];
  readonly state: StateName;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<string>;
  readonly verdict: (dir: string) => Verdict;
  readonly afterCopy?: (dir: string) => void;
  /** The repository inside the copy that is drifted, run and compared; the copy itself by default. */
  readonly within?: string;
  readonly open?: (dir: string) => OpenNodeRepositoryOptions;
  /** git names the markers of a one-file merge with random temporary-file names. */
  readonly labelled?: boolean;
  /** The row's git prints the unstaged list, which tsgit's status must rebuild. */
  readonly listsUnstaged?: boolean;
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
  git(dir, 'checkout', '-q', '-b', 'ff');
  put(dir, { f: 'f\n' });
  commitAll(dir, 'ff');
  git(dir, 'checkout', '-q', 'main');
};

const stopAndResolve = (dir: string, stop: ReadonlyArray<string>, resolved: boolean): void => {
  tryRunGit(['-C', dir, ...stop]);
  if (!resolved) return;
  put(dir, { c: 'resolved\n' });
  git(dir, 'add', 'c');
};

const PULLED = 'pulled.git';
const PULLED_URL = `https://example.com/${PULLED}`;
const PULL_CONFIG = [
  ['remote.origin.url', PULLED_URL],
  ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
  ['branch.main.remote', 'origin'],
  ['branch.main.merge', 'refs/heads/u3'],
] as const;
const SUBMODULE = 'sub';
/** A pulled merge names the remote in its message: git the rewritten address, tsgit the configured one. */
const PULLED_REMOTE = / of \S*pulled\S*/;

/** The markers, message and sequencer files of a stop stay while the index and the work tree go back to HEAD. */
const leftoverOf =
  (stop: (dir: string) => void) =>
  (dir: string): void => {
    stop(dir);
    git(dir, 'read-tree', '--reset', '-u', 'HEAD');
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
  mergeStop: (dir) => stopAndResolve(dir, ['merge', '--no-edit', 'u'], false),
  mergeResolved: (dir) => stopAndResolve(dir, ['merge', '--no-edit', 'u'], true),
  sequenceStop: (dir) => stopAndResolve(dir, ['cherry-pick', 'u', 'u3'], false),
  cherryLeftover: (dir) => leftoverOf(PREPARE.cherryStop)(dir),
  revertLeftover: (dir) => leftoverOf(PREPARE.revertStop)(dir),
  mergeLeftover: (dir) => leftoverOf(PREPARE.mergeStop)(dir),
  sequenceLeftover: (dir) => leftoverOf(PREPARE.sequenceStop)(dir),
  sequenceAlone: (dir) => {
    PREPARE.sequenceLeftover(dir);
    git(dir, 'update-ref', '-d', 'CHERRY_PICK_HEAD');
    rmSync(join(dir, '.git', 'MERGE_MSG'));
  },
  stashStop: (dir) => {
    put(dir, { c: 'st\n' });
    git(dir, 'stash', '-q');
    put(dir, { c: 'later2\n' });
    git(dir, 'commit', '-q', '-am', 'later2');
    tryRunGit(['-C', dir, 'stash', 'apply']);
  },
  pulled: (dir) => {
    git(dir, 'clone', '-q', '--bare', '.', join('.git', PULLED));
    for (const [key, value] of PULL_CONFIG) git(dir, 'config', key, value);
  },
  virtualBase: (dir) => {
    git(dir, 'checkout', '-q', '-b', 'vb', 'base');
    put(dir, { zb: 'zb\n' });
    commitAll(dir, 'zb');
    git(dir, 'checkout', '-q', '-b', 'x1', 'main');
    git(dir, 'merge', '-q', '--no-edit', 'vb');
    git(dir, 'checkout', '-q', 'vb');
    git(dir, 'merge', '-q', '--no-edit', 'main');
    git(dir, 'checkout', '-q', '-b', 'vu');
    put(dir, { c: 'theirs\n', m: '1\n2\n3\n4\n5u\n', n: 'n\n' });
    commitAll(dir, 'theirs');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '-q', '--ff-only', 'x1');
    put(dir, { c: 'ours2\n' });
    commitAll(dir, 'ours2');
  },
  super: () => undefined,
};

const initRepository = (dir: string): void => {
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
};

/** A superproject whose gitlink names `u3` while the submodule checkout stays on `main`. */
const buildSuperproject = (dir: string, child: string): void => {
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, SUBMODULE);
  commitAll(dir, 'add the submodule');
  const u3 = git(child, 'rev-parse', 'u3').trim();
  git(dir, 'update-index', '--cacheinfo', `160000,${u3},${SUBMODULE}`);
  git(dir, 'commit', '-q', '-m', 'point at u3');
  for (const [key, value] of [
    ['user.name', 'a'],
    ['user.email', 'a@a'],
    ['core.editor', 'true'],
  ] as const) {
    git(join(dir, SUBMODULE), 'config', key, value);
  }
};

/** A copy of the superproject whose submodule keeps its git directory inside its checkout, so the checkout alone is a repository. */
const standAloneCopy = (dir: string): string => {
  const alone = `${dir}-alone`;
  cpSync(dir, alone, { recursive: true });
  const checkout = join(alone, SUBMODULE);
  rmSync(join(checkout, '.git'));
  renameSync(join(alone, '.git', 'modules', SUBMODULE), join(checkout, '.git'));
  git(alone, 'config', '--file', join(checkout, '.git', 'config'), '--unset', 'core.worktree');
  return alone;
};

const seedFor = (state: StateName): string => {
  const cached = seeds.get(state);
  if (cached !== undefined) return cached;
  const dir = join(root, `seed-${state}`);
  initRepository(dir);
  if (state === 'super') buildSuperproject(dir, seedFor('plain'));
  else {
    buildBranches(dir);
    PREPARE[state](dir);
  }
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

/** The stop files; one that names HEAD says so, since the id of a commit just made holds its second. */
const stateFiles = (dir: string): Record<string, string> => {
  const gitDir = join(dir, '.git');
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  const present = STATE_FILES.filter((name) => existsSync(join(gitDir, name)));
  return {
    ...Object.fromEntries(present.map((name) => [name, readFileSync(join(gitDir, name), 'utf8')])),
    ...Object.fromEntries(
      Object.entries(filesUnder(join(gitDir, 'sequencer'))).map(([k, v]) => [
        `sequencer/${k}`,
        v.replace(head, 'HEAD'),
      ]),
    ),
  };
};

const commitView = (dir: string, authorFormat: string): object => {
  const parents = git(dir, 'log', '-1', '--format=%P').trim().split(' ').filter(Boolean);
  return {
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    count: git(dir, 'rev-list', '--count', 'HEAD'),
    head: git(dir, 'log', '-1', `--format=${authorFormat}`).replace(PULLED_REMOTE, ' of <remote>'),
    parentTrees: parents.map((parent) => git(dir, 'rev-parse', `${parent}^{tree}`)),
    parentCount: parents.length,
    refs: git(dir, 'for-each-ref', '--format=%(refname)'),
  };
};

/** A revert and a merge commit are authored now, so only a pick keeps a date to compare. */
const authorFormatOf = (row: Row): string =>
  row.git[0] === 'cherry-pick' ? '%an%n%ae%n%at%n%B' : '%an%n%ae%n%B';

const observedDir = (dir: string, row: Row): string =>
  row.within === undefined ? dir : join(dir, row.within);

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
  settleThenDrift(observedDir(dir, row));
  row.afterCopy?.(observedDir(dir, row));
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

const UNMERGED_FILES = ['c', 'm', 'n'];
const unmergedRefusal = (localChanges: ReadonlyArray<string>) => ({
  code: 'WORKING_TREE_DIRTY',
  localChanges,
  untracked: [],
});

const unmergedRow = (
  title: readonly [string, string],
  state: StateName,
  git: ReadonlyArray<string>,
  run: Row['run'],
  localChanges: ReadonlyArray<string>,
): Row => ({
  title,
  state,
  git,
  run,
  verdict: () => [128, unmergedRefusal(localChanges)],
});

const pickU3: Row['run'] = (repo) => kindOf(repo.cherryPick.run({ commits: ['u3'] }));
const pickU3NoCommit: Row['run'] = (repo) =>
  kindOf(repo.cherryPick.run({ commits: ['u3'], noCommit: true }));
const revertHead: Row['run'] = (repo) => kindOf(repo.revert.run({ commits: ['HEAD'] }));
const REVERT_HEAD_GIT = ['revert', '--no-edit', 'HEAD'];

const PICK_PAIR_GIT = ['cherry-pick', 'u3', 'u2'];
const pickTwo: Row['run'] = (repo) => kindOf(repo.cherryPick.run({ commits: ['u3', 'u2'] }));

const UNMERGED_ROWS: ReadonlyArray<Row> = [
  unmergedRow(
    ['a stopped cherry-pick', 'a pick runs over its unmerged files'],
    'cherryStop',
    ['cherry-pick', 'u3'],
    pickU3,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped revert', 'a pick runs over its unmerged files'],
    'revertStop',
    ['cherry-pick', 'u3'],
    pickU3,
    ['c', 'm'],
  ),
  unmergedRow(
    ['a stopped merge', 'a pick runs over its unmerged files'],
    'mergeStop',
    ['cherry-pick', 'u3'],
    pickU3,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped cherry-pick', 'a revert runs over its unmerged files'],
    'cherryStop',
    REVERT_HEAD_GIT,
    revertHead,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped revert', 'a revert runs over its unmerged files'],
    'revertStop',
    REVERT_HEAD_GIT,
    revertHead,
    ['c', 'm'],
  ),
  unmergedRow(
    ['a stopped merge', 'a revert runs over its unmerged files'],
    'mergeStop',
    REVERT_HEAD_GIT,
    revertHead,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped cherry-pick', 'a no-commit pick runs over its unmerged files'],
    'cherryStop',
    ['cherry-pick', '-n', 'u3'],
    pickU3NoCommit,
    ['c'],
  ),
  unmergedRow(
    ['a stopped sequence', 'a pick runs over its unmerged files'],
    'sequenceStop',
    ['cherry-pick', 'u3'],
    pickU3,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped sequence', 'a revert runs over its unmerged files'],
    'sequenceStop',
    REVERT_HEAD_GIT,
    revertHead,
    UNMERGED_FILES,
  ),
  {
    title: ['a stopped sequence', 'a sequence of picks starts'],
    state: 'sequenceStop',
    git: ['cherry-pick', 'u3', 'u2'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u3', 'u2'] })),
    verdict: () => [128, { code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' }],
  },
  unmergedRow(
    ['a stash apply that conflicts', 'a pick runs over its unmerged file'],
    'stashStop',
    ['cherry-pick', 'u3'],
    pickU3,
    ['c'],
  ),
  unmergedRow(
    ['a stash apply that conflicts', 'a revert runs over its unmerged file'],
    'stashStop',
    REVERT_HEAD_GIT,
    revertHead,
    ['c'],
  ),
  unmergedRow(
    ['a stash apply that conflicts', 'a no-commit pick runs over its unmerged file'],
    'stashStop',
    ['cherry-pick', '-n', 'u3'],
    pickU3NoCommit,
    ['c'],
  ),
  unmergedRow(
    ['a stopped cherry-pick', 'a sequence of picks runs over its unmerged files'],
    'cherryStop',
    PICK_PAIR_GIT,
    pickTwo,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stopped revert', 'a sequence of picks runs over its unmerged files'],
    'revertStop',
    PICK_PAIR_GIT,
    pickTwo,
    ['c', 'm'],
  ),
  unmergedRow(
    ['a stopped merge', 'a sequence of picks runs over its unmerged files'],
    'mergeStop',
    PICK_PAIR_GIT,
    pickTwo,
    UNMERGED_FILES,
  ),
  unmergedRow(
    ['a stash apply that conflicts', 'a sequence of picks runs over its unmerged file'],
    'stashStop',
    PICK_PAIR_GIT,
    pickTwo,
    ['c'],
  ),
];

const untrackedF = (dir: string): void => writeFileSync(join(dir, 'f'), 'untracked\n');

const mergeRow = (
  title: readonly [string, string],
  state: StateName,
  args: ReadonlyArray<string>,
  input: MergeRunInput,
  verdict: Row['verdict'],
  afterCopy?: Row['afterCopy'],
): Row => ({
  title,
  state,
  git: ['merge', ...args],
  run: (repo) => kindOf(repo.merge.run(input)),
  verdict,
  ...(afterCopy === undefined ? {} : { afterCopy }),
});

const MERGE_ROWS: ReadonlyArray<Row> = [
  mergeRow(['a merge', 'it fast-forwards'], 'plain', ['--no-edit', 'ff'], { rev: 'ff' }, () => [
    0,
    'fast-forward',
  ]),
  mergeRow(['a merge', 'it is clean'], 'plain', ['--no-edit', 'u3'], { rev: 'u3' }, () => [
    0,
    'merge',
  ]),
  mergeRow(
    ['a merge with no fast-forward of a fast-forwardable head', 'it is clean'],
    'plain',
    ['--no-edit', '--no-ff', 'ff'],
    { rev: 'ff', fastForward: 'never' },
    () => [0, 'merge'],
  ),
  mergeRow(
    ['an octopus merge', 'it is clean'],
    'plain',
    ['--no-edit', 'u2', 'u3'],
    { rev: ['u2', 'u3'] },
    () => [0, 'merge'],
  ),
  mergeRow(
    ['a squash merge', 'it is clean'],
    'plain',
    ['--squash', 'u3'],
    { rev: 'u3', squash: true },
    () => [0, 'squashed'],
  ),
  mergeRow(
    ['a merge with no commit', 'it is clean'],
    'plain',
    ['--no-commit', 'u3'],
    { rev: 'u3', commit: false },
    () => [0, 'stopped'],
  ),
  mergeRow(
    ['a merge of an ancestor', 'it is up to date'],
    'plain',
    ['--no-edit', 'base'],
    { rev: 'base' },
    () => [0, 'up-to-date'],
  ),
  mergeRow(
    ['a fast-forward over an untracked file in the way', 'it is refused'],
    'plain',
    ['--no-edit', 'ff'],
    { rev: 'ff' },
    () => [1, { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['f'] }],
    untrackedF,
  ),
  mergeRow(
    ['a merge of a diverged head with only fast-forward', 'it is refused'],
    'plain',
    ['--ff-only', 'u3'],
    { rev: 'u3', fastForward: 'only' },
    () => [128, { code: 'NON_FAST_FORWARD' }],
  ),
  mergeRow(
    ['a merge with index.lock held', 'it is refused'],
    'plain',
    ['--no-edit', 'u3'],
    { rev: 'u3' },
    () => [128, { code: 'RESOURCE_LOCKED', resource: 'index' }],
    holdLock,
  ),
  {
    title: ['a stopped merge', '--abort runs'],
    state: 'mergeStop',
    git: ['merge', '--abort'],
    run: (repo) => repo.merge.abort().then(() => 'aborted'),
    verdict: () => [0, 'aborted'],
  },
  {
    title: ['a stopped merge', '--continue runs'],
    state: 'mergeResolved',
    git: ['merge', '--continue'],
    run: (repo) => repo.merge.continue().then(() => 'continued'),
    verdict: () => [0, 'continued'],
  },
];

const CONFLICT_STOP_ROWS: ReadonlyArray<Row> = [
  mergeRow(['a merge', 'it stops on c'], 'plain', ['--no-edit', 'u'], { rev: 'u' }, () => [
    1,
    'conflict',
  ]),
  mergeRow(
    ['a merge over a virtual base', 'it stops on c'],
    'virtualBase',
    ['--no-edit', 'vu'],
    { rev: 'vu' },
    () => [1, 'conflict'],
  ),
  {
    ...mergeRow(
      ['an octopus merge', 'it stops on c'],
      'plain',
      ['--no-edit', 'u2', 'u'],
      { rev: ['u2', 'u'] },
      () => [1, 'conflict'],
    ),
    labelled: true,
  },
  mergeRow(
    ['a squash merge', 'it stops on c'],
    'plain',
    ['--squash', 'u'],
    { rev: 'u', squash: true },
    () => [1, 'squashed'],
  ),
];

const PULL_GIT = ['-c', `url..git/${PULLED}.insteadOf=${PULLED_URL}`, 'pull'];

const openPulled = (dir: string): OpenNodeRepositoryOptions => ({
  transport: backendTransport(join(dir, '.git')),
  config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] },
});

const integrationKind = (pulling: ReturnType<Repository['pull']>): Promise<string> =>
  pulling.then((result) =>
    result.integration === 'merge' ? result.merge.kind : result.rebase.kind,
  );

const PULL_AND_SUBMODULE_ROWS: ReadonlyArray<Row> = [
  {
    title: ['a pull that merges', 'it is clean'],
    state: 'pulled',
    git: [...PULL_GIT, '--no-rebase', '--no-edit'],
    run: (repo) => integrationKind(repo.pull({ rebase: false })),
    verdict: () => [0, 'merge'],
    open: openPulled,
  },
  {
    title: ['a pull that rebases', 'it is clean'],
    state: 'pulled',
    git: [...PULL_GIT, '--rebase'],
    run: (repo) => integrationKind(repo.pull({ rebase: true })),
    verdict: () => [0, 'rebased'],
    open: openPulled,
  },
  {
    title: ['a submodule update that merges', 'it is clean'],
    state: 'super',
    git: ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--merge'],
    run: (repo) =>
      repo.submodule
        .update({ mode: 'merge' })
        .then((result) => result.entries.map((entry) => entry.mode).join(',')),
    verdict: () => [0, 'merge'],
    within: SUBMODULE,
  },
];

const UNSTAGED_LETTER: Readonly<Record<string, string>> = {
  modified: 'M',
  deleted: 'D',
  'type-changed': 'T',
};

const unstagedListing = async (repo: Repository): Promise<string> => {
  const { changes } = await repo.status({ refresh: false });
  const lines = changes.flatMap((change) =>
    change.unstaged === undefined
      ? []
      : [`${UNSTAGED_LETTER[change.unstaged] ?? change.unstaged}\t${change.path}\n`],
  );
  return `Unstaged changes after reset:\n${lines.join('')}`;
};

const resetRow = (
  title: readonly [string, string],
  state: StateName,
  args: ReadonlyArray<string>,
  input: ResetOptions,
  verdict: Row['verdict'],
  extra: Partial<Row> = {},
): Row => ({
  title,
  state,
  git: ['reset', ...args],
  run: (repo) => repo.reset(input).then((result) => result.mode),
  verdict,
  ...extra,
});

const RESET_ROWS: ReadonlyArray<Row> = [
  resetRow(
    ['a mixed reset to HEAD~1', 'the unstaged list is rebuilt'],
    'plain',
    ['--mixed', 'HEAD~1'],
    { mode: 'mixed', rev: 'HEAD~1' },
    () => [0, 'mixed'],
    { listsUnstaged: true },
  ),
  resetRow(
    ['a mixed reset to HEAD', 'it runs'],
    'plain',
    ['-q'],
    { mode: 'mixed', rev: 'HEAD' },
    () => [0, 'mixed'],
  ),
  resetRow(
    ['a mixed reset to HEAD over a stopped merge', 'it runs'],
    'mergeStop',
    ['-q', '--mixed', 'HEAD'],
    { mode: 'mixed', rev: 'HEAD' },
    () => [0, 'mixed'],
  ),
  resetRow(
    ['a soft reset to HEAD~1', 'it runs'],
    'plain',
    ['-q', '--soft', 'HEAD~1'],
    { mode: 'soft', rev: 'HEAD~1' },
    () => [0, 'soft'],
  ),
  resetRow(
    ['a hard reset to HEAD~1', 'it runs'],
    'plain',
    ['-q', '--hard', 'HEAD~1'],
    { mode: 'hard', rev: 'HEAD~1' },
    () => [0, 'hard'],
  ),
  resetRow(
    ['a mixed reset to HEAD~1 with index.lock held', 'it is refused'],
    'plain',
    ['-q', '--mixed', 'HEAD~1'],
    { mode: 'mixed', rev: 'HEAD~1' },
    () => [128, { code: 'RESOURCE_LOCKED', resource: 'index' }],
    { afterCopy: holdLock },
  ),
];

const IN_PROGRESS_PICK = { code: 'OPERATION_IN_PROGRESS', operation: 'cherry-pick' };

interface LeftoverCommand {
  readonly name: string;
  readonly git: ReadonlyArray<string>;
  readonly run: Row['run'];
  readonly committed: string;
  readonly refusedByTodo: boolean;
}

const LEFTOVER_COMMANDS: ReadonlyArray<LeftoverCommand> = [
  {
    name: 'a pick',
    git: ['cherry-pick', 'u3'],
    run: pickU3,
    committed: 'picked',
    refusedByTodo: false,
  },
  {
    name: 'a sequence of picks',
    git: ['cherry-pick', 'u3', 'u2'],
    run: pickTwo,
    committed: 'picked',
    refusedByTodo: true,
  },
  {
    name: 'a revert',
    git: REVERT_HEAD_GIT,
    run: revertHead,
    committed: 'reverted',
    refusedByTodo: false,
  },
  {
    name: 'a no-commit pick',
    git: ['cherry-pick', '-n', 'u3'],
    run: pickU3NoCommit,
    committed: 'no-commit',
    refusedByTodo: false,
  },
];

const LEFTOVER_STATES: ReadonlyArray<readonly [string, StateName, boolean]> = [
  ['a leftover cherry-pick stop on a clean index', 'cherryLeftover', false],
  ['a leftover revert stop on a clean index', 'revertLeftover', false],
  ['a leftover merge stop on a clean index', 'mergeLeftover', false],
  ['a leftover sequence stop on a clean index', 'sequenceLeftover', true],
  ['a leftover sequencer directory alone', 'sequenceAlone', true],
  ['a clean start', 'plain', false],
];

const LEFTOVER_ROWS: ReadonlyArray<Row> = LEFTOVER_STATES.flatMap(([given, state, hasTodo]) =>
  LEFTOVER_COMMANDS.map(
    (command): Row => ({
      title: [given, `${command.name} runs`],
      state,
      git: command.git,
      run: command.run,
      verdict: () =>
        hasTodo && command.refusedByTodo ? [128, IN_PROGRESS_PICK] : [0, command.committed],
    }),
  ),
);

const ROWS: ReadonlyArray<Row> = [
  ...CHERRY_ROWS,
  ...REVERT_ROWS,
  ...UNMERGED_ROWS,
  ...MERGE_ROWS,
  ...CONFLICT_STOP_ROWS,
  ...PULL_AND_SUBMODULE_ROWS,
  ...RESET_ROWS,
  ...LEFTOVER_ROWS,
];

const expectSameOutcome = (row: Row, peer: string, exitCode: number, outcome: string | object) => {
  const [expectedExit, expected] = row.verdict(peer);
  expect(exitCode).toBe(expectedExit);
  if (typeof expected === 'string') expect(outcome).toBe(expected);
  else expect(outcome).toMatchObject(expected);
};

const textOfHex = (hex: string): string => Buffer.from(hex, 'hex').toString('utf8');

/** The work tree as hex bytes; a labelled row's files as text, their random marker suffixes normalised. */
const workTreeView = (dir: string, row: Row): object => {
  const files = workTreeFiles(dir);
  if (row.labelled !== true) return files;
  const texts = Object.fromEntries(Object.entries(files).map(([k, hex]) => [k, textOfHex(hex)]));
  return withMergeFileLabelsNamed(texts).files;
};

const comparedDir = (dir: string, row: Row): string =>
  row.within === undefined ? dir : join(standAloneCopy(dir), row.within);

const expectSameResult = (row: Row, peerRoot: string, oursRoot: string): void => {
  const peer = comparedDir(peerRoot, row);
  const ours = comparedDir(oursRoot, row);
  expect(statObservables(ours)).toEqual(statObservables(peer));
  expect(workTreeView(ours, row)).toEqual(workTreeView(peer, row));
  expect(git(ours, 'ls-files', '-s', '-v')).toBe(git(peer, 'ls-files', '-s', '-v'));
  expect(stateFiles(ours)).toEqual(stateFiles(peer));
  expect(commitView(ours, authorFormatOf(row))).toEqual(commitView(peer, authorFormatOf(row)));
  expect(lockHeld(ours)).toBe(lockHeld(peer));
};

describe.skipIf(!GIT_AVAILABLE)(
  'Cross-tool interop — start refresh of a merge, a cherry-pick and a revert',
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
          const { exitCode, stdout } = tryRunGitWithExit(['-C', peer, ...row.git]);
          const repo = await openRepository({ cwd: ours, ...row.open?.(ours) });

          // Act
          const outcome = await outcomeOf(() => row.run(repo));

          // Assert
          expectSameResult(row, peer, ours);
          expectSameOutcome(row, peer, exitCode, outcome);
          if (row.listsUnstaged === true) expect(await unstagedListing(repo)).toBe(stdout);
          repo.dispose();
        });
      });
    });
  },
);
