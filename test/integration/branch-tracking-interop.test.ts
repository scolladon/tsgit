/**
 * Cross-tool interop — the upstream `branch` records for a new branch. Every
 * row builds two repositories of the same shape (an `origin` remote with
 * `origin/main` and `origin/z`, `main` tracking `origin/main`, a tag `t`),
 * runs canonical git's `branch` against one and tsgit's `branchCreate`
 * against the other, and compares the `branch.z.*` config both write. git's
 * `branch 'z' set up to track '…'` line is rebuilt from the structured
 * `upstream` field and compared to git's stdout. Further rows cover the config
 * section a delete drops and a rename moves, and the writes of these commands
 * over a held config lock.
 *
 * @proves
 *   surface:        branch.create
 *   bucket:         cross-tool-interop
 *   unique:         branch.create records the same branch.<n>.remote/merge/rebase
 *                    git's setup_tracking writes, for every track mode
 *   interopSurface: branch
 */
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  type BranchCreateInput,
  type BranchUpstream,
  branchCreate,
  branchDelete,
  branchRename,
} from '../../src/application/commands/branch.js';
import { checkout } from '../../src/application/commands/checkout.js';
import { worktreeAdd } from '../../src/application/commands/worktree.js';
import type { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import {
  disableAutoMaintenance,
  GIT_AVAILABLE,
  git,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const HEADS = 'refs/heads/';

type Config = ReadonlyArray<readonly [string, string]>;

interface Row {
  readonly label: string;
  readonly config: Config;
  readonly args: ReadonlyArray<string>;
  readonly input: BranchCreateInput;
}

const z = (input: Omit<BranchCreateInput, 'name'>): BranchCreateInput => ({ name: 'z', ...input });

const ROWS: ReadonlyArray<Row> = [
  {
    label: 'a remote start',
    config: [],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  { label: 'a local start', config: [], args: ['z', 'main'], input: z({ startPoint: 'main' }) },
  {
    label: '--track from a local start',
    config: [],
    args: ['--track', 'z', 'main'],
    input: z({ startPoint: 'main', track: 'direct' }),
  },
  {
    label: '--track with no start',
    config: [],
    args: ['--track', 'z'],
    input: z({ track: 'direct' }),
  },
  {
    label: '--track=inherit from a local start',
    config: [],
    args: ['--track=inherit', 'z', 'main'],
    input: z({ startPoint: 'main', track: 'inherit' }),
  },
  {
    label: '--no-track from a remote start',
    config: [],
    args: ['--no-track', 'z', 'origin/main'],
    input: z({ startPoint: 'origin/main', noTrack: true }),
  },
  {
    label: 'autoSetupMerge=always from a local start',
    config: [['branch.autoSetupMerge', 'always']],
    args: ['z', 'main'],
    input: z({ startPoint: 'main' }),
  },
  {
    label: 'autoSetupMerge=inherit from a local start',
    config: [['branch.autoSetupMerge', 'inherit']],
    args: ['z', 'main'],
    input: z({ startPoint: 'main' }),
  },
  {
    label: 'autoSetupMerge=simple from a differently named remote start',
    config: [['branch.autoSetupMerge', 'simple']],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'autoSetupMerge=simple from a same-named remote start',
    config: [['branch.autoSetupMerge', 'simple']],
    args: ['z', 'origin/z'],
    input: z({ startPoint: 'origin/z' }),
  },
  {
    label: '--track under autoSetupMerge=false',
    config: [['branch.autoSetupMerge', 'false']],
    args: ['--track', 'z', 'origin/main'],
    input: z({ startPoint: 'origin/main', track: 'direct' }),
  },
  {
    label: 'autoSetupRebase=always from a remote start',
    config: [['branch.autoSetupRebase', 'always']],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'autoSetupRebase=local with --track from a local start',
    config: [['branch.autoSetupRebase', 'local']],
    args: ['--track', 'z', 'main'],
    input: z({ startPoint: 'main', track: 'direct' }),
  },
  {
    label: 'autoSetupRebase=remote from a remote start',
    config: [['branch.autoSetupRebase', 'remote']],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'a revision expression start',
    config: [],
    args: ['z', 'HEAD~0'],
    input: z({ startPoint: 'HEAD~0' }),
  },
  {
    label: 'a remote expression start',
    config: [],
    args: ['z', 'origin/main~0'],
    input: z({ startPoint: 'origin/main~0' }),
  },
  {
    label: '--track=inherit from a start merging two refs',
    config: [['branch.main.merge', 'refs/heads/z']],
    args: ['--track=inherit', 'z', 'main'],
    input: z({ startPoint: 'main', track: 'inherit' }),
  },
  {
    label: 'a remote start a negative refspec excludes',
    config: [['remote.origin.fetch', '^refs/heads/main']],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'a remote start a negative pattern refspec leaves alone',
    config: [['remote.origin.fetch', '^refs/heads/m*']],
    args: ['z', 'origin/z'],
    input: z({ startPoint: 'origin/z' }),
  },
  {
    label: 'branch.z.remote held twice before z exists',
    config: [
      ['branch.z.remote', 'a'],
      ['branch.z.remote', 'b'],
    ],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'branch.z.merge held twice before z exists',
    config: [
      ['branch.z.merge', 'refs/heads/a'],
      ['branch.z.merge', 'refs/heads/b'],
    ],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
  {
    label: 'branch.z.rebase held twice before z exists',
    config: [
      ['branch.autoSetupRebase', 'always'],
      ['branch.z.rebase', 'false'],
      ['branch.z.rebase', 'false'],
    ],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
  },
];

interface RefusalRow {
  readonly label: string;
  readonly config: Config;
  readonly args: ReadonlyArray<string>;
  readonly input: BranchCreateInput;
  readonly fatal: string;
  readonly data: unknown;
  readonly created: boolean;
}

const REFUSALS: ReadonlyArray<RefusalRow> = [
  {
    label: '--track from a tag',
    config: [],
    args: ['--track', 'z', 't'],
    input: z({ startPoint: 't', track: 'direct' }),
    fatal: "fatal: cannot set up tracking information; starting point 't' is not a branch",
    data: { code: 'UPSTREAM_NOT_BRANCH', startPoint: 't' },
    created: false,
  },
  {
    label: '--track from a missing name',
    config: [],
    args: ['--track', 'z', 'absent'],
    input: z({ startPoint: 'absent', track: 'direct' }),
    fatal: "fatal: the requested upstream branch 'absent' does not exist",
    data: { code: 'UPSTREAM_MISSING', startPoint: 'absent' },
    created: false,
  },
  {
    label: '--track from a revision expression',
    config: [],
    args: ['--track', 'z', 'main~0'],
    input: z({ startPoint: 'main~0', track: 'direct' }),
    fatal: "fatal: cannot set up tracking information; starting point 'main~0' is not a branch",
    data: { code: 'UPSTREAM_NOT_BRANCH', startPoint: 'main~0' },
    created: false,
  },
  {
    label: '--track from a remote ref a negative refspec excludes',
    config: [['remote.origin.fetch', '^refs/heads/main']],
    args: ['--track', 'z', 'origin/main'],
    input: z({ startPoint: 'origin/main', track: 'direct' }),
    fatal:
      "fatal: cannot set up tracking information; starting point 'origin/main' is not a branch",
    data: { code: 'UPSTREAM_NOT_BRANCH', startPoint: 'origin/main' },
    created: false,
  },
  {
    label: '--track=inherit of two merges under autoSetupRebase=always',
    config: [
      ['branch.main.merge', 'refs/heads/z'],
      ['branch.autoSetupRebase', 'always'],
    ],
    args: ['--track=inherit', 'z', 'main'],
    input: z({ startPoint: 'main', track: 'inherit' }),
    fatal:
      'fatal: cannot inherit upstream tracking configuration of multiple refs when rebasing is requested',
    data: {
      code: 'TRACKING_INHERIT_REBASE_MULTIPLE',
      merges: ['refs/heads/main', 'refs/heads/z'],
    },
    created: true,
  },
  {
    label: 'two remotes fetching into the start ref',
    config: [
      ['remote.o2.url', '/nowhere'],
      ['remote.o2.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ],
    args: ['z', 'origin/main'],
    input: z({ startPoint: 'origin/main' }),
    fatal: "fatal: not tracking: ambiguous information for ref 'refs/remotes/origin/main'",
    data: {
      code: 'TRACKING_AMBIGUOUS',
      ref: 'refs/remotes/origin/main',
      remotes: ['origin', 'o2'],
    },
    created: true,
  },
];

/** One upstream as git's tracking line names it: `<remote>/<branch>`, or the bare branch locally. */
const friendlyName = (remote: string, merge: string): string => {
  const short = merge.startsWith(HEADS) ? merge.slice(HEADS.length) : merge;
  return remote === '.' ? short : `${remote}/${short}`;
};

/** git's `branch '<n>' set up to track …` lines, rebuilt from the structured result. */
const trackingLine = (name: string, upstream: BranchUpstream | undefined): string => {
  if (upstream === undefined) return '';
  const friendly = upstream.merges.map((merge) => friendlyName(upstream.remote, merge));
  if (friendly.length > 1) {
    return `branch '${name}' set up to track:\n${friendly.map((f) => `  ${f}\n`).join('')}`;
  }
  const suffix = upstream.rebase ? ' by rebasing' : '';
  return `branch '${name}' set up to track '${friendly[0]}'${suffix}.\n`;
};

const branchConfig = (dir: string): string =>
  tryRunGitWithExit(['-C', dir, 'config', '--get-regexp', '^branch\\.z\\.']).stdout;

const branchExists = (dir: string): boolean =>
  tryRunGitWithExit(['-C', dir, 'rev-parse', '-q', '--verify', 'refs/heads/z']).exitCode === 0;

const TR_FIRST = '[branch "tr"]\n\tremote = o\n';
const TR_DOTTED = '[branch "tr.y"]\n\tremote = y\n';
const TR_SECOND = '[branch "tr"]\n\tmerge = refs/heads/x\n';
const DOUBLED = `${TR_FIRST}${TR_DOTTED}${TR_SECOND}`;
const ONTO = `[branch "n"]\n\tremote = n\n${TR_FIRST}`;
/** One attempt at a held config lock, no wait. */
const NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';
const BAD_TIMEOUT = '[core]\n\tconfigLockTimeout = abc\n';

interface SectionRow {
  readonly label: string;
  readonly sections: string;
  readonly branches: ReadonlyArray<string>;
  readonly args: ReadonlyArray<string>;
  readonly run: (ctx: Context) => Promise<unknown>;
}

const deleteTr = (ctx: Context): Promise<unknown> => branchDelete(ctx, { name: 'tr' });
const renameTr =
  (to: string, force = false) =>
  (ctx: Context): Promise<unknown> =>
    branchRename(ctx, { from: 'tr', to, force });

const SECTION_ROWS: ReadonlyArray<SectionRow> = [
  {
    label: 'a delete of a branch with two sections beside a dotted namesake',
    sections: DOUBLED,
    branches: ['tr'],
    args: ['-d', 'tr'],
    run: deleteTr,
  },
  {
    label: 'a rename of a branch with two sections beside a dotted namesake',
    sections: DOUBLED,
    branches: ['tr'],
    args: ['-m', 'tr', 'n'],
    run: renameTr('n'),
  },
  {
    label: 'a rename of a branch with no section',
    sections: TR_DOTTED,
    branches: ['tr'],
    args: ['-m', 'tr', 'n'],
    run: renameTr('n'),
  },
  {
    label: 'a forced rename onto a branch that has a section',
    sections: ONTO,
    branches: ['tr', 'n'],
    args: ['-M', 'tr', 'n'],
    run: renameTr('n', true),
  },
  {
    label: 'a rename of a branch onto itself',
    sections: DOUBLED,
    branches: ['tr'],
    args: ['-m', 'tr', 'tr'],
    run: renameTr('tr'),
  },
];

interface LockedRow extends SectionRow {
  readonly exitCode: number;
  readonly refusal: string | undefined;
  readonly warnings: number;
}

const LOCKED_ROWS: ReadonlyArray<LockedRow> = [
  {
    label: 'a held lock and a delete',
    sections: `${NO_WAIT}${TR_FIRST}`,
    branches: ['tr'],
    args: ['-d', 'tr'],
    run: deleteTr,
    exitCode: 0,
    refusal: undefined,
    warnings: 1,
  },
  {
    label: 'a held lock and a rename',
    sections: `${NO_WAIT}${TR_FIRST}`,
    branches: ['tr'],
    args: ['-m', 'tr', 'n'],
    run: renameTr('n'),
    exitCode: 128,
    refusal: 'RESOURCE_LOCKED',
    warnings: 0,
  },
  {
    label: 'a held lock and a rename onto itself',
    sections: `${NO_WAIT}${TR_FIRST}`,
    branches: ['tr'],
    args: ['-m', 'tr', 'tr'],
    run: renameTr('tr'),
    exitCode: 128,
    refusal: 'RESOURCE_LOCKED',
    warnings: 0,
  },
  {
    label: 'a lock timeout that is not a number and a delete',
    sections: `${BAD_TIMEOUT}${TR_FIRST}`,
    branches: ['tr'],
    args: ['-d', 'tr'],
    run: deleteTr,
    exitCode: 128,
    refusal: 'CONFIG_BAD_NUMERIC_VALUE',
    warnings: 0,
  },
];

interface CreateRow {
  readonly label: string;
  readonly args: ReadonlyArray<string>;
  readonly run: (ctx: Context) => Promise<unknown>;
}

const CREATE_ROWS: ReadonlyArray<CreateRow> = [
  {
    label: 'git branch and tsgit branchCreate',
    args: ['branch', 'z', 'origin/main'],
    run: (ctx) => branchCreate(ctx, { name: 'z', startPoint: 'origin/main' }),
  },
  {
    label: 'git worktree add and tsgit worktreeAdd',
    args: ['worktree', 'add', '-q', '-b', 'z', '../wt', 'origin/main'],
    run: (ctx) => worktreeAdd(ctx, { path: '../wt', branch: 'z', commitish: 'origin/main' }),
  },
];

const SWITCH_ROWS: ReadonlyArray<CreateRow> = [
  {
    label: 'git checkout -b and tsgit checkout with createBranch',
    args: ['checkout', '-q', '-b', 'other', 'origin/other'],
    run: (ctx) => checkout(ctx, { rev: 'origin/other', createBranch: { name: 'other' } }),
  },
  {
    label: 'git checkout and tsgit checkout guessing the branch',
    args: ['checkout', '-q', 'other'],
    run: (ctx) => checkout(ctx, { rev: 'other' }),
  },
];

const configText = (dir: string): Promise<string> =>
  readFile(path.join(dir, '.git', 'config'), 'utf8');

const refNames = (dir: string): string => git(dir, 'for-each-ref', '--format=%(refname)');

const headRef = (dir: string): string => git(dir, 'symbolic-ref', 'HEAD');

/** Index and work tree against `HEAD`, and the bytes of the file the other branch changes. */
const workState = async (dir: string) => ({
  status: git(dir, 'status', '--porcelain'),
  index: git(dir, 'ls-files', '-s'),
  file: await readFile(path.join(dir, 'file'), 'utf8').catch(() => undefined),
});

/** Runs tsgit on `dir` and gives what it refused on and what it warned. */
const outcomeOf = async (dir: string, run: (ctx: Context) => Promise<unknown>) => {
  const warnings: string[] = [];
  const repo = await openRepository({ cwd: dir });
  try {
    await run({ ...repo.ctx, logger: { warn: (message) => warnings.push(message) } });
    return { refusal: undefined, warnings: warnings.length };
  } catch (error) {
    return { refusal: (error as TsgitError).data.code, warnings: warnings.length };
  }
};

describe.skipIf(!GIT_AVAILABLE)('branch create — upstream tracking interop', () => {
  const caseRoots: string[] = [];

  const caseRepo = async (slug: string, config: Config): Promise<string> => {
    const root = await realpath(
      await mkdtemp(path.join(os.tmpdir(), `tsgit-branch-track-${slug}-`)),
    );
    caseRoots.push(root);
    const dir = path.join(root, 'repo');
    runGit(['init', '-q', '-b', 'main', dir]);
    git(dir, 'config', 'user.name', 'Ada');
    git(dir, 'config', 'user.email', 'ada@example.com');
    disableAutoMaintenance(dir);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'root');
    git(dir, 'tag', 't');
    git(dir, 'config', 'remote.origin.url', '/nowhere');
    git(dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/z', 'main');
    git(dir, 'config', 'branch.main.remote', 'origin');
    git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    for (const [key, value] of config) git(dir, 'config', '--add', key, value);
    return dir;
  };

  const createWithTsgit = async (dir: string, input: BranchCreateInput) => {
    const repo = await openRepository({ cwd: dir });
    return branchCreate(repo.ctx, input);
  };

  afterAll(async () => {
    await Promise.all(caseRoots.map((root) => rm(root, { recursive: true, force: true })));
  });

  describe.each(ROWS)('Given $label', ({ label, config, args, input }) => {
    describe('When git branch and tsgit branchCreate run', () => {
      it(
        'Then both record the same branch.z config and the same tracking line',
        async () => {
          // Arrange
          const slug = label.replace(/[^a-z]+/gi, '-');
          const peer = await caseRepo(`${slug}-git`, config);
          const ours = await caseRepo(`${slug}-ts`, config);
          const expected = tryRunGitWithExit(['-C', peer, 'branch', ...args]);

          // Act
          const result = await createWithTsgit(ours, input);

          // Assert
          expect(expected.exitCode).toBe(0);
          expect(branchConfig(ours)).toBe(branchConfig(peer));
          expect(trackingLine('z', result.upstream)).toBe(expected.stdout);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given branch.z.merge held twice before checkout creates z', () => {
    describe('When git checkout -b and tsgit checkout run', () => {
      it(
        'Then both keep the two values and add the new one',
        async () => {
          // Arrange
          const config: Config = [
            ['branch.z.merge', 'refs/heads/a'],
            ['branch.z.merge', 'refs/heads/b'],
          ];
          const peer = await caseRepo('checkout-doubled-git', config);
          const ours = await caseRepo('checkout-doubled-ts', config);
          const expected = tryRunGitWithExit(['-C', peer, 'checkout', '-b', 'z', 'origin/main']);
          const repo = await openRepository({ cwd: ours });
          const sut = checkout;

          // Act
          await sut(repo.ctx, { rev: 'origin/main', createBranch: { name: 'z' } });

          // Assert
          expect(expected.exitCode).toBe(0);
          expect(branchConfig(ours)).toBe(branchConfig(peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(REFUSALS)(
    'Given $label',
    ({ label, config, args, input, fatal, data, created }) => {
      describe('When git branch and tsgit branchCreate run', () => {
        it(
          'Then both refuse at the same point',
          async () => {
            // Arrange
            const slug = label.replace(/[^a-z]+/gi, '-');
            const peer = await caseRepo(`${slug}-git`, config);
            const ours = await caseRepo(`${slug}-ts`, config);
            const expected = tryRunGitWithExit(['-C', peer, 'branch', ...args]);

            // Act
            let caught: unknown;
            try {
              await createWithTsgit(ours, input);
            } catch (error) {
              caught = error;
            }

            // Assert
            expect(expected.exitCode).toBe(128);
            expect(expected.stderr.split('\n')[0]).toBe(fatal);
            expect((caught as TsgitError).data).toEqual(data);
            expect(branchExists(peer)).toBe(created);
            expect(branchExists(ours)).toBe(created);
            expect(branchConfig(ours)).toBe(branchConfig(peer));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  const sectionRepo = async (slug: string, row: SectionRow): Promise<string> => {
    const dir = await caseRepo(slug, []);
    for (const branch of row.branches) git(dir, 'branch', '--no-track', branch);
    await appendFile(path.join(dir, '.git', 'config'), row.sections);
    return dir;
  };

  describe.each(SECTION_ROWS)('Given $label', (row) => {
    describe('When git branch and tsgit run', () => {
      it(
        'Then both leave the same config bytes and refs',
        async () => {
          // Arrange
          const slug = row.label.replace(/[^a-z]+/gi, '-');
          const peer = await sectionRepo(`${slug}-git`, row);
          const ours = await sectionRepo(`${slug}-ts`, row);
          const expected = tryRunGitWithExit(['-C', peer, 'branch', ...row.args]);
          const sut = row.run;

          // Act
          const result = await outcomeOf(ours, sut);

          // Assert
          expect(expected.exitCode).toBe(0);
          expect(result).toEqual({ refusal: undefined, warnings: 0 });
          expect(await configText(ours)).toBe(await configText(peer));
          expect(refNames(ours)).toBe(refNames(peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(LOCKED_ROWS)('Given $label', (row) => {
    describe('When git branch and tsgit run', () => {
      it(
        'Then both end the same way and leave the same config and refs',
        async () => {
          // Arrange
          const slug = row.label.replace(/[^a-z]+/gi, '-');
          const peer = await sectionRepo(`${slug}-git`, row);
          const ours = await sectionRepo(`${slug}-ts`, row);
          for (const dir of [peer, ours])
            await writeFile(path.join(dir, '.git', 'config.lock'), '');
          const expected = tryRunGitWithExit(['-C', peer, 'branch', ...row.args]);
          const sut = row.run;

          // Act
          const result = await outcomeOf(ours, sut);

          // Assert
          expect(expected.exitCode).toBe(row.exitCode);
          expect(result).toEqual({ refusal: row.refusal, warnings: row.warnings });
          expect(await configText(ours)).toBe(await configText(peer));
          expect(refNames(ours)).toBe(refNames(peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  /** `origin/other` differs from `HEAD` by one file, and the config is locked. */
  const lockedRepo = async (slug: string): Promise<string> => {
    const dir = await caseRepo(slug, []);
    git(dir, 'checkout', '-q', '--detach');
    await writeFile(path.join(dir, 'file'), 'other\n');
    git(dir, 'add', 'file');
    git(dir, 'commit', '-q', '-m', 'other');
    git(dir, 'update-ref', 'refs/remotes/origin/other', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    await appendFile(path.join(dir, '.git', 'config'), NO_WAIT);
    await writeFile(path.join(dir, '.git', 'config.lock'), '');
    return dir;
  };

  describe.each([...CREATE_ROWS, ...SWITCH_ROWS])('Given a held lock over $label', (row) => {
    describe('When both create a tracking branch', () => {
      it(
        'Then both refuse with the branch created, no tracking and HEAD where it was',
        async () => {
          // Arrange
          const slug = row.label.replace(/[^a-z]+/gi, '-');
          const peer = await lockedRepo(`${slug}-git`);
          const ours = await lockedRepo(`${slug}-ts`);
          const expected = tryRunGitWithExit(['-C', peer, ...row.args]);
          const sut = row.run;

          // Act
          const result = await outcomeOf(ours, sut);

          // Assert
          expect(expected.exitCode).not.toBe(0);
          expect(result.refusal).toBe('RESOURCE_LOCKED');
          expect(await configText(ours)).toBe(await configText(peer));
          expect(refNames(ours)).toBe(refNames(peer));
          expect(headRef(ours)).toBe(headRef(peer));
          expect(await workState(ours)).toEqual(await workState(peer));
          expect(existsSync(path.join(ours, '..', 'wt'))).toBe(
            existsSync(path.join(peer, '..', 'wt')),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});
