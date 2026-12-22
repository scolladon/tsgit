/**
 * Cross-tool interop — the index stat data a merge leaves when it stops on a conflict: an entry
 * the stop wrote carries its file's stat, an entry it left keeps its prior stat, conflict stages
 * stay zero, for every merge path that stops through the conflict writer.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge conflict stop keeps the index stat data git keeps for written and untouched entries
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
import { type OpenNodeRepositoryOptions, openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, runGit, tryRunGitWithExit } from './interop-helpers.js';
import { withMergeFileLabelsNamed } from './merge-file-labels.js';
import { gitPorcelain, porcelainOf } from './skip-worktree-present-files-fixtures.js';
import { statObservables } from './stat-observables.js';

const ROW_TIMEOUT = 60_000;
const SETTLED_AGE_MS = 60_000;
const STATE_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'SQUASH_MSG',
  'AUTO_MERGE',
  'ORIG_HEAD',
];
const PULLED = 'pulled.git';
const PULLED_URL = `https://example.com/${PULLED}`;
const PULLED_REMOTE = / of \S*pulled\S*/;
const PULL_GIT = ['-c', `url..git/${PULLED}.insteadOf=${PULLED_URL}`, 'pull'];

type StateName =
  | 'plain'
  | 'reverting'
  | 'rebasing'
  | 'stashing'
  | 'virtualBase'
  | 'cone'
  | 'coneCleared'
  | 'pulled';

interface Row {
  readonly title: readonly [string, string];
  readonly state: StateName;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<string>;
  readonly exitCode: number;
  readonly kind: string;
  readonly labelled?: boolean;
  readonly open?: (dir: string) => OpenNodeRepositoryOptions;
  /** Both tools rewrite `keep` and `t` to the same size right after the command. */
  readonly racy?: boolean;
}

let root: string;
const seeds = new Map<StateName, string>();

const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
};

const put = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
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

const BASE = {
  keep: 'k\n',
  a: 'a\n',
  s: 's\n',
  sa: 'sa\n',
  gone: 'g\n',
  m: '1\n2\n3\n4\n5\n',
  c: 'c\n',
  t: 't\n',
};

const buildBranches = (dir: string): void => {
  put(dir, BASE);
  commitAll(dir, 'base');
  git(dir, 'branch', 'base');
  git(dir, 'checkout', '-q', '-b', 'u');
  put(dir, { c: 'theirs\n', m: '1\n2\n3\n4\n5u\n', t: 't2\n', n: 'n\n' });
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
};

/** The hand-set flags and the absent files every seed ends with; a rebase keeps `gone`, its clean-tree check would refuse. */
const flagAndRemove = (dir: string, removed: ReadonlyArray<string>): void => {
  git(dir, 'update-index', '--assume-unchanged', 'a');
  git(dir, 'update-index', '--skip-worktree', 's', 'sa');
  for (const name of removed) rmSync(join(dir, name));
};

const buildVirtualBase = (dir: string): void => {
  git(dir, 'checkout', '-q', '-b', 'vb', 'base');
  put(dir, { zb: 'zb\n' });
  commitAll(dir, 'zb');
  git(dir, 'checkout', '-q', '-b', 'x1', 'main');
  git(dir, 'merge', '-q', '--no-edit', 'vb');
  git(dir, 'checkout', '-q', 'vb');
  git(dir, 'merge', '-q', '--no-edit', 'main');
  git(dir, 'checkout', '-q', '-b', 'vu');
  put(dir, { c: 'theirs\n', m: '1\n2\n3\n4\n5u\n', t: 't2\n', n: 'n\n' });
  commitAll(dir, 'theirs');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--ff-only', 'x1');
  put(dir, { c: 'ours2\n' });
  commitAll(dir, 'ours2');
};

const buildStashed = (dir: string): void => {
  put(dir, { c: 'stash\n', m: '1\n2\n3\n4\n5u\n', t: 't2\n', n: 'n\n' });
  git(dir, 'add', '.');
  git(dir, 'stash', '-q');
  put(dir, { c: 'later\n' });
  commitAll(dir, 'later');
};

const buildCone = (dir: string, cleared: boolean): void => {
  put(dir, { keep: 'k\n', c: 'c\n', 's/x': 'x\n', 'd/y': 'y\n' });
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'u');
  put(dir, { c: 'theirs\n', n: 'n\n' });
  commitAll(dir, 'theirs');
  git(dir, 'checkout', '-q', 'main');
  put(dir, { c: 'ours\n' });
  commitAll(dir, 'ours');
  git(dir, 'sparse-checkout', 'set', '--cone', 'd');
  if (cleared) git(dir, 'update-index', '--no-skip-worktree', 's/x');
};

const PULL_CONFIG = [
  ['remote.origin.url', PULLED_URL],
  ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
  ['branch.main.remote', 'origin'],
  ['branch.main.merge', 'refs/heads/u'],
] as const;

const BUILDERS: Readonly<Record<StateName, (dir: string) => void>> = {
  plain: (dir) => {
    buildBranches(dir);
    flagAndRemove(dir, ['sa', 'gone']);
  },
  reverting: (dir) => {
    buildBranches(dir);
    put(dir, { c: 'later\n' });
    commitAll(dir, 'later');
    flagAndRemove(dir, ['sa', 'gone']);
  },
  rebasing: (dir) => {
    buildBranches(dir);
    flagAndRemove(dir, ['sa']);
  },
  stashing: (dir) => {
    buildBranches(dir);
    buildStashed(dir);
    flagAndRemove(dir, ['sa', 'gone']);
  },
  virtualBase: (dir) => {
    buildBranches(dir);
    buildVirtualBase(dir);
    flagAndRemove(dir, ['sa', 'gone']);
  },
  cone: (dir) => buildCone(dir, false),
  coneCleared: (dir) => buildCone(dir, true),
  pulled: (dir) => {
    BUILDERS.plain(dir);
    git(dir, 'clone', '-q', '--bare', '.', join('.git', PULLED));
    for (const [key, value] of PULL_CONFIG) git(dir, 'config', key, value);
  },
};

const seedFor = (state: StateName): string => {
  const cached = seeds.get(state);
  if (cached !== undefined) return cached;
  const dir = join(root, `seed-${state}`);
  initRepository(dir);
  BUILDERS[state](dir);
  seeds.set(state, dir);
  return dir;
};

/** Ages every tracked file that is present, with no refresh: the copy's stat data has drifted for both tools. */
const age = (dir: string): void => {
  const aged = new Date(Date.now() - SETTLED_AGE_MS);
  for (const tracked of git(dir, 'ls-files').split('\n').filter(Boolean)) {
    if (existsSync(join(dir, tracked))) utimesSync(join(dir, tracked), aged, aged);
  }
};

let copies = 0;

const copyOf = (state: StateName, name: string): string => {
  copies += 1;
  const dir = join(root, `${name}-${copies}`);
  cpSync(seedFor(state), dir, { recursive: true });
  age(dir);
  return dir;
};

const workTreeTexts = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => !name.startsWith('.git') && statSync(join(dir, name)).isFile())
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );

const workTreeView = (dir: string, row: Row): object => {
  const files = workTreeTexts(dir);
  return row.labelled === true ? withMergeFileLabelsNamed(files).files : files;
};

const stateFiles = (dir: string): Record<string, string> => {
  const gitDir = join(dir, '.git');
  return Object.fromEntries(
    STATE_FILES.filter((name) => existsSync(join(gitDir, name))).map((name) => [
      name,
      readFileSync(join(gitDir, name), 'utf8').replace(PULLED_REMOTE, ' of <remote>'),
    ]),
  );
};

const kindOf = (pending: Promise<{ readonly kind: string }>): Promise<string> =>
  pending.then((result) => result.kind);

const integrationKind = (pulling: ReturnType<Repository['pull']>): Promise<string> =>
  pulling.then((result) =>
    result.integration === 'merge' ? result.merge.kind : result.rebase.kind,
  );

const mergeRow = (
  title: readonly [string, string],
  state: StateName,
  args: ReadonlyArray<string>,
  input: Parameters<Repository['merge']['run']>[0],
  extra: Partial<Row> = {},
): Row => ({
  title,
  state,
  git: ['merge', ...args],
  run: (repo) => kindOf(repo.merge.run(input)),
  exitCode: 1,
  kind: 'conflict',
  ...extra,
});

const openPulled = (dir: string): OpenNodeRepositoryOptions => ({
  transport: backendTransport(join(dir, '.git')),
  config: { allowPrivateNetworks: true, dnsResolver: async () => ['127.0.0.1'] },
});

const MERGE_STOPS: ReadonlyArray<Row> = [
  mergeRow(['a merge', 'it stops on c'], 'plain', ['--no-edit', 'u'], { rev: 'u' }),
  mergeRow(['a merge over a virtual base', 'it stops on c'], 'virtualBase', ['--no-edit', 'vu'], {
    rev: 'vu',
  }),
  {
    title: ['a pull that merges', 'it stops on c'],
    state: 'pulled',
    git: [...PULL_GIT, '--no-rebase', '--no-edit'],
    run: (repo) => integrationKind(repo.pull({ rebase: false })),
    exitCode: 1,
    kind: 'conflict',
    open: openPulled,
  },
  mergeRow(
    ['a squash merge', 'it stops on c'],
    'plain',
    ['--squash', 'u'],
    {
      rev: 'u',
      squash: true,
    },
    { kind: 'squashed' },
  ),
  mergeRow(['a merge in a cone', 'it stops on c with s/x flagged'], 'cone', ['--no-edit', 'u'], {
    rev: 'u',
  }),
  mergeRow(
    ['a merge in a cone', 'it stops on c with the bit of s/x cleared by hand'],
    'coneCleared',
    ['--no-edit', 'u'],
    { rev: 'u' },
  ),
  mergeRow(
    ['a merge', 'it stops on c and keep and t are rewritten at once'],
    'plain',
    ['--no-edit', 'u'],
    {
      rev: 'u',
    },
    { racy: true },
  ),
  mergeRow(
    ['an octopus merge', 'it stops on c'],
    'plain',
    ['--no-edit', 'u2', 'u'],
    { rev: ['u2', 'u'] },
    { labelled: true },
  ),
];

const GUARD_ROWS: ReadonlyArray<Row> = [
  mergeRow(
    ['a clean merge', 'it succeeds'],
    'plain',
    ['--no-edit', 'u3'],
    { rev: 'u3' },
    {
      exitCode: 0,
      kind: 'merge',
    },
  ),
  {
    title: ['a cherry-pick', 'it stops on c'],
    state: 'plain',
    git: ['cherry-pick', 'u'],
    run: (repo) => kindOf(repo.cherryPick.run({ commits: ['u'] })),
    exitCode: 1,
    kind: 'conflict',
  },
  {
    title: ['a revert', 'it stops on c'],
    state: 'reverting',
    git: ['revert', '--no-edit', 'HEAD~1'],
    run: (repo) => kindOf(repo.revert.run({ commits: ['HEAD~1'] })),
    exitCode: 1,
    kind: 'conflict',
  },
  {
    title: ['a rebase', 'it stops on the first pick'],
    state: 'rebasing',
    git: ['rebase', 'u'],
    run: (repo) => kindOf(repo.rebase.run({ upstream: 'u' })),
    exitCode: 1,
    kind: 'conflict',
  },
  {
    title: ['a stash apply', 'it stops on c'],
    state: 'stashing',
    git: ['stash', 'apply'],
    run: (repo) => kindOf(repo.stash.apply({})),
    exitCode: 1,
    kind: 'conflict',
  },
];

const ROWS: ReadonlyArray<Row> = [...MERGE_STOPS, ...GUARD_ROWS];

const secondOf = (path: string): number => Math.floor(statSync(path).mtimeMs / 1000);

const rewriteSameSize = (dir: string): void => {
  put(dir, { keep: 'K\n', t: 'T2\n' });
};

/** tsgit's status rebuild lists the conflicted path in its own field, not as a change. */
const withoutUnmerged = (dir: string): string =>
  gitPorcelain(dir)
    .split('\n')
    .filter((line) => !line.startsWith('UU '))
    .join('\n');

const expectRacy = (dir: string): void => {
  expect(secondOf(join(dir, '.git', 'index'))).toBe(secondOf(join(dir, 'keep')));
  const dirty = statObservables(dir).dirty.split('\n');
  expect(dirty).toContain('keep');
  expect(dirty).toContain('t');
};

const expectSameResult = (row: Row, peer: string, ours: string): void => {
  expect(statObservables(ours)).toEqual(statObservables(peer));
  expect(workTreeView(ours, row)).toEqual(workTreeView(peer, row));
  expect(git(ours, 'ls-files', '-s', '-v')).toBe(git(peer, 'ls-files', '-s', '-v'));
  expect(stateFiles(ours)).toEqual(stateFiles(peer));
  expect(git(ours, 'stash', 'list')).toBe(git(peer, 'stash', 'list'));
  expect(git(ours, 'rev-parse', 'HEAD^{tree}')).toBe(git(peer, 'rev-parse', 'HEAD^{tree}'));
};

describe.skipIf(!GIT_AVAILABLE)(
  'Cross-tool interop — index stat data at a merge conflict stop',
  { timeout: ROW_TIMEOUT },
  () => {
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'tsgit-stop-stat-'));
    });

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    describe.each(ROWS.map((row) => [row.title[0], row] as const))('Given %s', (_given, row) => {
      describe(`When ${row.title[1]}`, () => {
        it('Then tsgit leaves the stat data, the files and the state git leaves', {
          retry: row.racy === true ? 1 : 0,
        }, async () => {
          // Arrange
          const index = ROWS.indexOf(row);
          const peer = copyOf(row.state, `peer-${index}`);
          const ours = copyOf(row.state, `ours-${index}`);
          const { exitCode } = tryRunGitWithExit(['-C', peer, ...row.git]);
          if (row.racy === true) rewriteSameSize(peer);
          const repo = await openRepository({ cwd: ours, ...row.open?.(ours) });

          // Act
          const kind = await row.run(repo);
          if (row.racy === true) rewriteSameSize(ours);

          // Assert
          expect({ exitCode, kind }).toEqual({ exitCode: row.exitCode, kind: row.kind });
          if (row.racy === true) {
            expectRacy(peer);
            expectRacy(ours);
          }
          expectSameResult(row, peer, ours);
          if (row.racy === true) expect(await porcelainOf(ours)).toBe(withoutUnmerged(peer));
          repo.dispose();
        });
      });
    });
  },
);
