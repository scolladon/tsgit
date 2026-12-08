/**
 * Cross-tool interop — sparse patterns govern every merge-driven work-tree write.
 * Each row seeds two identical repositories, runs one operation in canonical git
 * and in tsgit, and compares the index tags, the work tree and the outcome.
 *
 * @proves
 *   surface:        repo.checkout, repo.reset, repo.merge.run, pull, repo.stash.apply, repo.stash.pop, repo.cherryPick.run, repo.revert.run, repo.rebase.run
 *   bucket:         cross-tool-interop
 *   unique:         sparse patterns govern every merge-driven work-tree write, case-folded under core.ignorecase, as canonical git applies them
 *   interopSurface: sequencer, stash, checkout, merge
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { pull } from '../../src/application/commands/pull.js';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { backendTransport } from './http-backend-transport.js';
import {
  GIT_AVAILABLE,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import {
  COMMIT_ENV,
  commitOn,
  gitlink,
  listing,
  regular,
  symlink,
  type TreeEntry,
} from './occupant-displacement-fixtures.js';
import { trackedContexts } from './repository-lifecycle.js';

const CONE_FILE = '/*\n!/*/\n/b/\n';
const NON_CONE_FILE = '/top\n/b/\n';
const ORIGIN_URL = 'https://example.com/origin.git';
const ROW_TIMEOUT = 60_000;
const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;
const LEFT_HEADER = 'The following paths are not up to date and were left despite sparse patterns:';

const createTrackedNodeContext = trackedContexts(createNodeContext);

interface Seed {
  readonly main: ReadonlyArray<TreeEntry>;
  readonly other: ReadonlyArray<TreeEntry>;
}

const CASE_SEED: Seed = {
  main: [regular('B/f', 'f1\n'), regular('x/y', 'y1\n'), regular('top', 't\n')],
  other: [regular('B/f', 'f2\n'), regular('x/y', 'y2\n'), regular('top', 't\n')],
};

const seedTwin = (dir: string, ignoreCase: string, seed: Seed): void => {
  runGit(['-C', dir, 'config', 'core.ignorecase', ignoreCase]);
  const main = commitOn(dir, seed.main);
  const other = commitOn(dir, seed.other, main);
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', main]);
  runGit(['-C', dir, 'update-ref', 'refs/heads/other', other]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
};

const enableSparse = (dir: string, { cone }: { readonly cone: boolean }): void => {
  runGit(['-C', dir, 'config', 'core.sparseCheckout', 'true']);
  runGit(['-C', dir, 'config', 'core.sparseCheckoutCone', String(cone)]);
  mkdirSync(join(dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), cone ? CONE_FILE : NON_CONE_FILE);
  runGit(['-C', dir, 'read-tree', '-mu', 'HEAD']);
};

// git clears the skip-worktree bit of a present file when it reads the index unless told to
// expect files outside the patterns, which would hide an `S` entry whose file is on disk.
const tagged = (dir: string): string =>
  runGit(['-C', dir, '-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-t', '-s']);

const STOP_FILES = [
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'refs/stash',
];

/** What HEAD holds and what a stopped operation left to resume from. */
const stopState = (dir: string) => {
  const [headTree, gitDir = ''] = runGit([
    '-C',
    dir,
    'rev-parse',
    'HEAD^{tree}',
    '--absolute-git-dir',
  ]).split('\n');
  const textOf = (name: string): string | undefined =>
    existsSync(join(gitDir, name)) ? readFileSync(join(gitDir, name), 'utf8') : undefined;
  return {
    headTree,
    autoMerge: textOf('AUTO_MERGE'),
    message: textOf('MERGE_MSG'),
    stopFiles: STOP_FILES.filter((name) => existsSync(join(gitDir, name))),
  };
};

type Outcome = { readonly kind: 'ok' } | { readonly kind: 'error'; readonly code: string };

const outcomeOf = async (run: () => Promise<unknown>): Promise<Outcome> => {
  try {
    await run();
    return { kind: 'ok' };
  } catch (error) {
    if (error instanceof TsgitError) return { kind: 'error', code: error.data.code };
    throw error;
  }
};

const leftWarning = (stderr: string): ReadonlyArray<string> =>
  stderr.split('\n').filter((line) => line.includes(LEFT_HEADER));
const GITLINK_RMDIR_WARNING = "unable to rmdir 'a/sub': Directory not empty";
const warnsGitlinkRmdir = (lines: ReadonlyArray<string>): boolean =>
  lines.some((line) => line.includes(GITLINK_RMDIR_WARNING));
const leftWarnings = (warnings: ReadonlyArray<string>): ReadonlyArray<string> =>
  warnings.filter((warning) => warning.startsWith(LEFT_HEADER));

const skippedPaths = (dir: string): ReadonlyArray<string> =>
  tagged(dir)
    .split('\n')
    .filter((line) => line.startsWith('S '))
    .map((line) => line.split('\t')[1] ?? '');

const gitExitOf = (dir: string, args: ReadonlyArray<string>) =>
  tryRunGitWithExit(['-C', dir, ...args], { env: COMMIT_ENV });

interface TsgitRun {
  readonly outcome: Outcome;
  readonly warnings: ReadonlyArray<string>;
}

const runTsgit = async (
  dir: string,
  operation: (repo: Repository) => Promise<unknown>,
): Promise<TsgitRun> => {
  const warnings: string[] = [];
  const repo = await openRepository({
    cwd: dir,
    logger: { warn: (message: string) => warnings.push(message) },
  });
  try {
    return { outcome: await outcomeOf(() => operation(repo)), warnings };
  } finally {
    await repo.dispose();
  }
};

interface CaseRow {
  readonly id: string;
  readonly gitArgs: ReadonlyArray<string>;
  readonly operation: (repo: Repository) => Promise<unknown>;
}

const CASE_ROWS: ReadonlyArray<CaseRow> = [
  {
    id: 'case-checkout',
    gitArgs: ['checkout', '-q', 'other'],
    operation: (repo) => repo.checkout({ rev: 'other' }),
  },
  {
    id: 'case-reset',
    gitArgs: ['reset', '-q', '--hard', 'other'],
    operation: (repo) => repo.reset({ mode: 'hard', rev: 'other' }),
  },
  {
    id: 'case-merge',
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: (repo) => repo.merge.run({ rev: 'other', message: 'm', author: AUTHOR }),
  },
];

const BASE_SEED: Seed = {
  main: [
    regular('a/f', 'f1\n'),
    regular('a/g', 'g1\n'),
    regular('b/f', 'f1\n'),
    regular('top', 't\n'),
  ],
  other: [
    regular('a/f', 'f2\n'),
    regular('a/g', 'g1\n'),
    regular('b/f', 'f2\n'),
    regular('top', 't\n'),
  ],
};

const SYMLINK_MOVER_SEED: Seed = {
  main: [
    regular('a/f', 'f1\n'),
    symlink('a/g', 'target'),
    regular('b/f', 'f1\n'),
    regular('top', 't\n'),
  ],
  other: [
    regular('a/f', 'f2\n'),
    symlink('a/g', 'target'),
    regular('b/f', 'f2\n'),
    regular('top', 't\n'),
  ],
};

// Only a/g lies outside the cone: git clears the skip-worktree bit of a present file when it
// reads the index, so a second out-of-pattern path would be reported on the git side alone.
const BACKDATED_SECONDS = 1_000_000_000;

const SOLE_MOVER_SEED: Seed = {
  main: [regular('a/g', 'g1\n'), regular('b/f', 'f1\n'), regular('top', 't\n')],
  other: [regular('a/g', 'g1\n'), regular('b/f', 'f2\n'), regular('top', 't\n')],
};

interface MoverRow {
  readonly id: string;
  readonly seed: Seed;
  readonly posixOnly: boolean;
  readonly edit: (dir: string) => void;
  readonly expectedListing: ReadonlyArray<string>;
  readonly expectedWarning: string | undefined;
}

const REAPPLY_HINT =
  '\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.';

const MOVER_WARNING = `${LEFT_HEADER}\n\ta/g\n${REAPPLY_HINT}`;

const moverRow = (
  row: Partial<MoverRow> & Pick<MoverRow, 'id' | 'edit' | 'expectedListing' | 'expectedWarning'>,
): MoverRow => ({ seed: BASE_SEED, posixOnly: false, ...row });

const MOVER_ROWS: ReadonlyArray<MoverRow> = [
  moverRow({
    id: 'dirty-mover-kept',
    edit: (dir) => writeFileSync(join(dir, 'a', 'g'), 'dirty\n'),
    expectedListing: ['a/', 'a/g=dirty\n', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
  }),
  moverRow({
    id: 'clean-mover-removed',
    edit: () => undefined,
    expectedListing: ['b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: undefined,
  }),
  moverRow({
    id: 'executable-mover-kept',
    edit: (dir) => chmodSync(join(dir, 'a', 'g'), 0o755),
    expectedListing: ['a/', 'a/g=g1\n', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
    posixOnly: true,
  }),
  moverRow({
    id: 'symlink-replaced-by-file-mover-kept',
    seed: SYMLINK_MOVER_SEED,
    edit: (dir) => {
      rmSync(join(dir, 'a', 'g'));
      writeFileSync(join(dir, 'a', 'g'), 'target');
    },
    expectedListing: ['a/', 'a/g=target', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
    posixOnly: true,
  }),
  moverRow({
    id: 'mover-through-symlinked-directory-kept',
    seed: SOLE_MOVER_SEED,
    edit: (dir) => {
      // b/g is written before a/ is freed and backdated, so its stat never matches a/g's
      // cached one: on ext4 a recycled inode with a same-second mtime would make git retire it.
      writeFileSync(join(dir, 'b', 'g'), 'g1\n');
      utimesSync(join(dir, 'b', 'g'), BACKDATED_SECONDS, BACKDATED_SECONDS);
      rmSync(join(dir, 'a'), { recursive: true });
      symlinkSync('b', join(dir, 'a'));
    },
    // readdir walks the link, so a/ lists what b/ holds.
    expectedListing: ['a/f=f2\n', 'a/g=g1\n', 'a@->b', 'b/', 'b/f=f2\n', 'b/g=g1\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
    posixOnly: true,
  }),
  moverRow({
    id: 'executable-mover-removed-when-filemode-off',
    edit: (dir) => {
      chmodSync(join(dir, 'a', 'g'), 0o755);
      runGit(['-C', dir, 'config', 'core.filemode', 'false']);
    },
    expectedListing: ['b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: undefined,
    posixOnly: true,
  }),
  moverRow({
    id: 'mover-behind-symlink-to-empty-directory-retired',
    seed: SOLE_MOVER_SEED,
    edit: (dir) => {
      rmSync(join(dir, 'a'), { recursive: true });
      mkdirSync(join(dir, 'e'));
      symlinkSync('e', join(dir, 'a'));
    },
    expectedListing: ['a@->e', 'b/', 'b/f=f2\n', 'e/', 'top=t\n'],
    expectedWarning: undefined,
    posixOnly: true,
  }),
  moverRow({
    id: 'mover-behind-dangling-symlink-retired',
    seed: SOLE_MOVER_SEED,
    edit: (dir) => {
      rmSync(join(dir, 'a'), { recursive: true });
      symlinkSync('nowhere', join(dir, 'a'));
    },
    expectedListing: ['a@->nowhere', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: undefined,
    posixOnly: true,
  }),
  moverRow({
    id: 'mover-under-a-file-kept',
    seed: SOLE_MOVER_SEED,
    edit: (dir) => {
      rmSync(join(dir, 'a'), { recursive: true });
      writeFileSync(join(dir, 'a'), 'junk\n');
    },
    expectedListing: ['a=junk\n', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
  }),
  moverRow({
    id: 'symlink-mover-as-file-removed-when-symlinks-off',
    seed: SYMLINK_MOVER_SEED,
    edit: (dir) => {
      rmSync(join(dir, 'a', 'g'));
      writeFileSync(join(dir, 'a', 'g'), 'target');
      runGit(['-C', dir, 'config', 'core.symlinks', 'false']);
    },
    expectedListing: ['b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: undefined,
    posixOnly: true,
  }),
  moverRow({
    id: 'directory-at-mover-path-kept',
    edit: (dir) => {
      rmSync(join(dir, 'a', 'g'));
      mkdirSync(join(dir, 'a', 'g'));
      writeFileSync(join(dir, 'a', 'g', 'x'), 'untracked\n');
    },
    expectedListing: ['a/', 'a/g/', 'a/g/x=untracked\n', 'b/', 'b/f=f2\n', 'top=t\n'],
    expectedWarning: MOVER_WARNING,
  }),
];

interface StashRow {
  readonly id: string;
  readonly stashed: (dir: string) => void;
  readonly afterSparse: (dir: string) => void;
  readonly gitExit: number;
  readonly outcome: Outcome;
  readonly expectedListing: ReadonlyArray<string>;
  readonly tagsOf?: (dir: string) => string;
}

const stashEdits = (dir: string): void => {
  writeFileSync(join(dir, 'a', 'f'), 'f2\n');
  writeFileSync(join(dir, 'b', 'f'), 'f2\n');
};

const STASH_ROWS: ReadonlyArray<StashRow> = [
  {
    id: 'stash-skipped-change',
    stashed: stashEdits,
    afterSparse: () => undefined,
    gitExit: 0,
    outcome: { kind: 'ok' },
    expectedListing: ['a/', 'a/f=f2\n', 'b/', 'b/f=f2\n', 'top=t\n'],
  },
  {
    id: 'stash-skipped-addition',
    stashed: (dir) => {
      writeFileSync(join(dir, 'a', 'n'), 'n1\n');
      runGit(['-C', dir, 'add', 'a/n']);
      writeFileSync(join(dir, 'b', 'f'), 'f2\n');
    },
    afterSparse: () => undefined,
    gitExit: 0,
    outcome: { kind: 'ok' },
    expectedListing: ['a/', 'a/n=n1\n', 'b/', 'b/f=f2\n', 'top=t\n'],
  },
  {
    id: 'stash-skipped-untracked-blocker',
    stashed: stashEdits,
    afterSparse: (dir) => {
      mkdirSync(join(dir, 'a'), { recursive: true });
      writeFileSync(join(dir, 'a', 'f'), 'junk\n');
    },
    gitExit: 128,
    outcome: { kind: 'error', code: 'STASH_APPLY_WOULD_OVERWRITE' },
    expectedListing: ['a/', 'a/f=junk\n', 'b/', 'b/f=f1\n', 'top=t\n'],
    // git clears the bit of a present file on every index read and writes that back even
    // when the apply refuses; tsgit keeps the bit, so only the read-side view is compared.
    tagsOf: (dir) => runGit(['-C', dir, 'ls-files', '-t', '-s']),
  },
];

const presentMover = (dir: string): void => {
  runGit(['-C', dir, 'update-index', '--no-skip-worktree', 'a/g']);
  runGit(['-C', dir, 'checkout', '--', 'a/g']);
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

const commitFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  writeFiles(dir, files);
  runGit(['-C', dir, 'add', '-A']);
  runGit(['-C', dir, 'commit', '-q', '-m', 'step'], { env: COMMIT_ENV });
};

const switchTo = (dir: string, args: ReadonlyArray<string>): void => {
  runGit(['-C', dir, ...args], { env: COMMIT_ENV });
};

const RENAME_SEED: Seed = {
  main: [
    regular('a/f', 'af\n'),
    regular('a/g', 'g1\n'),
    regular('b/f', 'f1\n'),
    regular('top', 't\n'),
  ],
  other: [
    regular('a/f', 'af\n'),
    regular('a/h', 'f1\n'),
    regular('b/g', 'g1\n'),
    regular('top', 't\n'),
  ],
};

const ADD_SEED: Seed = {
  main: BASE_SEED.main,
  other: [...BASE_SEED.main, regular('a/n', 'n1\n'), regular('b/n', 'n1\n')],
};

const DELETE_SEED: Seed = {
  main: BASE_SEED.main,
  other: [regular('a/g', 'g1\n'), regular('b/f', 'f1\n'), regular('top', 't\n')],
};

const SECOND_PICK = [
  regular('a/f', 'f3\n'),
  regular('a/g', 'g1\n'),
  regular('b/f', 'f3\n'),
  regular('top', 't\n'),
];

interface ReplayRow {
  readonly id: string;
  readonly seed: Seed;
  readonly cone: boolean | undefined;
  readonly prepare: (dir: string) => void;
  readonly afterSparse: (dir: string) => void;
  readonly target: (dir: string) => string;
  readonly gitArgs: ReadonlyArray<string>;
  readonly operation: (repo: Repository) => Promise<unknown>;
  readonly skipped: ReadonlyArray<string> | undefined;
  /** Whether a file stands at a/f after git's own run, when the row puts one there. */
  readonly fileKept?: boolean;
  readonly posixOnly?: boolean;
}

const nothing = (): void => undefined;
const here = (dir: string): string => dir;

const replayRow = (
  row: Partial<ReplayRow> & Pick<ReplayRow, 'id' | 'gitArgs' | 'operation'>,
): ReplayRow => ({
  seed: BASE_SEED,
  cone: true,
  prepare: nothing,
  afterSparse: nothing,
  target: here,
  skipped: ['a/f', 'a/g'],
  ...row,
});

const pick = (commits: ReadonlyArray<string>) => (repo: Repository) =>
  repo.cherryPick.run({ commits });

const checkoutOther = (dir: string): void => switchTo(dir, ['checkout', '-q', 'other']);

const prepareRebase = (dir: string): void => {
  const main = runGit(['-C', dir, 'rev-parse', 'main']).trim();
  checkoutOther(dir);
  switchTo(dir, ['checkout', '-q', '-b', 'tip', main]);
  commitFiles(dir, { top: 't2\n' });
  switchTo(dir, ['branch', '-f', 'main', 'tip']);
  switchTo(dir, ['checkout', '-q', 'other']);
};

const prepareRebaseMerges = (dir: string): void => {
  switchTo(dir, ['checkout', '-q', '-b', 'side', 'main']);
  commitFiles(dir, { 'a/f': 'f2\n' });
  switchTo(dir, ['checkout', '-q', '-b', 'topic', 'main']);
  commitFiles(dir, { 'b/f': 'f2\n' });
  switchTo(dir, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  switchTo(dir, ['checkout', '-q', 'main']);
  commitFiles(dir, { top: 't2\n' });
  switchTo(dir, ['checkout', '-q', 'topic']);
};

const prepareWorktree = (dir: string): void => {
  switchTo(dir, ['worktree', 'add', '-q', `${dir}-wt`, '-b', 'wt', 'main']);
  switchTo(`${dir}-wt`, ['sparse-checkout', 'set', 'b']);
};

const REPLAY_ROWS: ReadonlyArray<ReplayRow> = [
  replayRow({
    id: 'pick-outside-cone',
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'revert-outside-cone',
    prepare: checkoutOther,
    gitArgs: ['revert', '--no-edit', 'HEAD'],
    operation: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  }),
  replayRow({
    id: 'pick-non-cone',
    cone: false,
    skipped: ['a/f', 'a/g'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'pick-rename-leaving-cone',
    seed: RENAME_SEED,
    skipped: ['a/f', 'a/h'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'pick-addition-outside-cone',
    seed: ADD_SEED,
    skipped: ['a/f', 'a/g', 'a/n'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'pick-deletion-outside-cone',
    seed: DELETE_SEED,
    skipped: ['a/g'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'rebase-outside-cone',
    prepare: prepareRebase,
    gitArgs: ['rebase', '-q', 'main'],
    operation: (repo) => repo.rebase.run({ upstream: 'main' }),
  }),
  replayRow({
    id: 'rebase-merges-outside-cone',
    prepare: prepareRebaseMerges,
    gitArgs: ['rebase', '-q', '--rebase-merges', 'main'],
    operation: (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true }),
  }),
  replayRow({
    id: 'pick-in-linked-worktree',
    cone: undefined,
    prepare: prepareWorktree,
    target: (dir) => `${dir}-wt`,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'pick-range-outside-cone',
    prepare: (dir) => {
      const other = runGit(['-C', dir, 'rev-parse', 'other']).trim();
      const second = commitOn(dir, SECOND_PICK, other);
      runGit(['-C', dir, 'update-ref', 'refs/heads/second', second]);
      runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
    },
    gitArgs: ['cherry-pick', 'other', 'second'],
    operation: pick(['other', 'second']),
  }),
  replayRow({
    id: 'stash-apply-present-clean-mover',
    prepare: (dir) => {
      writeFileSync(join(dir, 'a', 'f'), 'f2\n');
      switchTo(dir, ['stash', 'push', '-q']);
    },
    afterSparse: presentMover,
    skipped: ['a/g'],
    gitArgs: ['stash', 'apply', '-q'],
    operation: (repo) => repo.stash.apply(),
  }),
  replayRow({
    id: 'stash-pop-index-outside-cone',
    prepare: (dir) => {
      writeFileSync(join(dir, 'a', 'f'), 'f2\n');
      switchTo(dir, ['add', 'a/f']);
      writeFileSync(join(dir, 'a', 'f'), 'f3\n');
      writeFileSync(join(dir, 'b', 'f'), 'f2\n');
      switchTo(dir, ['stash', 'push', '-q']);
    },
    gitArgs: ['stash', 'pop', '--index', '-q'],
    operation: (repo) => repo.stash.pop({ restoreIndex: true }),
  }),
  ...(['apply', 'pop'] as const).map((verb) =>
    replayRow({
      id: `stash-${verb}-index-keeps-dirty-mover`,
      prepare: (dir) => {
        writeFileSync(join(dir, 'b', 'f'), 'f2\n');
        switchTo(dir, ['add', 'b/f']);
        switchTo(dir, ['stash', 'push', '-q']);
      },
      afterSparse: (dir) => {
        presentMover(dir);
        writeFileSync(join(dir, 'a', 'g'), 'dirty\n');
      },
      skipped: ['a/f'],
      gitArgs: ['stash', verb, '--index', '-q'],
      operation: (repo) =>
        verb === 'apply'
          ? repo.stash.apply({ restoreIndex: true })
          : repo.stash.pop({ restoreIndex: true }),
    }),
  ),
  replayRow({
    id: 'pick-present-clean-mover',
    afterSparse: presentMover,
    skipped: ['a/f', 'a/g'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'pick-present-dirty-mover',
    afterSparse: (dir) => {
      presentMover(dir);
      writeFileSync(join(dir, 'a', 'g'), 'dirty\n');
    },
    skipped: ['a/f'],
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'merge-clean-present-clean-mover',
    afterSparse: presentMover,
    skipped: ['a/f', 'a/g'],
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: (repo) => repo.merge.run({ rev: 'other', message: 'm', author: AUTHOR }),
  }),
  replayRow({
    id: 'case-pick',
    seed: CASE_SEED,
    skipped: undefined,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  replayRow({
    id: 'case-pick-non-cone',
    seed: CASE_SEED,
    cone: false,
    skipped: undefined,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
];

const mergeOther = (repo: Repository) =>
  repo.merge.run({ rev: 'other', message: 'm', author: AUTHOR });

const FIVE_LINES = '1\n2\n3\n4\n5\n';
const OURS_EDITS_FIRST = '1x\n2\n3\n4\n5\n';
const THEIRS_EDITS_LAST = '1\n2\n3\n4\n5x\n';

const TAKE_THEIRS_SEED: Seed = {
  main: [regular('a/f', 'f1\n'), regular('b/f', 'f1\n'), regular('top', 't\n')],
  other: [regular('a/f', 'f2\n'), regular('b/f', 'f2\n'), regular('top', 't\n')],
};

const LINE_MERGE_SEED: Seed = {
  main: [regular('a/f', FIVE_LINES), regular('b/f', 'f1\n'), regular('top', 't\n')],
  other: [regular('a/f', THEIRS_EDITS_LAST), regular('b/f', 'f2\n'), regular('top', 't\n')],
};

const SYMLINK_SEED: Seed = {
  main: [regular('a/f', 'f1\n'), regular('b/f', 'f1\n'), regular('top', 't\n')],
  other: [symlink('a/f', 'elsewhere'), regular('b/f', 'f2\n'), regular('top', 't\n')],
};

const SYMLINKED_DIR_SEED: Seed = {
  main: [regular('d/file', 'secret\n'), regular('b/file', 'secret\n'), regular('top', 't\n')],
  other: [regular('b/file', 'secret\n'), symlink('d', 'b'), regular('top', 'o\n')],
};
const SYMLINKED_DIR_VS_EDIT = [
  regular('d/file', 'secret\n'),
  regular('b/file', 'secret\n'),
  regular('top', 'm\n'),
];
const presentOutsideFile = (dir: string): void => {
  runGit(['-C', dir, 'update-index', '--no-skip-worktree', 'd/file']);
  runGit(['-C', dir, 'checkout', '--', 'd/file']);
};

const advancedMain = (dir: string, entries: ReadonlyArray<TreeEntry>): string => {
  const main = runGit(['-C', dir, 'rev-parse', 'main']).trim();
  const advanced = commitOn(dir, entries, main);
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', advanced]);
  return advanced;
};

const advanceAndReset = (entries: ReadonlyArray<TreeEntry>) => (dir: string) => {
  advancedMain(dir, entries);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
};

const advanceBesideOther = (entries: ReadonlyArray<TreeEntry>) => (dir: string) => {
  checkoutOther(dir);
  advancedMain(dir, entries);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'HEAD']);
};

const stashThenAdvance = (entries: ReadonlyArray<TreeEntry>) => (dir: string) => {
  writeFileSync(join(dir, 'a', 'f'), THEIRS_EDITS_LAST);
  writeFileSync(join(dir, 'b', 'f'), 'f2\n');
  switchTo(dir, ['stash', 'push', '-q']);
  advanceAndReset(entries)(dir);
};

const BOTH_CONFLICT = [regular('a/f', 'm\n'), regular('b/f', 'm\n'), regular('top', 't\n')];
const IN_CONE_CONFLICT = [regular('a/f', 'f1\n'), regular('b/f', 'm\n'), regular('top', 't\n')];
const LINE_MERGED = [
  regular('a/f', OURS_EDITS_FIRST),
  regular('b/f', 'm\n'),
  regular('top', 't\n'),
];
const CONE_CONFLICT = [
  regular('a/f', 'f1\n'),
  regular('a/g', 'g1\n'),
  regular('b/f', 'm\n'),
  regular('top', 't\n'),
];
const GITLINK_SEED: Seed = {
  main: [regular('a/f', 'f1\n'), regular('b/f', 'f1\n'), regular('top', 't\n'), gitlink('a/sub')],
  other: [regular('a/f', 'f2\n'), regular('b/f', 'f3\n'), regular('top', 't\n'), gitlink('a/sub')],
};
const GITLINK_CONFLICT = [
  regular('a/f', 'f1\n'),
  regular('b/f', 'f4\n'),
  regular('top', 't\n'),
  gitlink('a/sub'),
];
const presentGitlink =
  (populated: boolean) =>
  (dir: string): void => {
    runGit(['-C', dir, 'update-index', '--no-skip-worktree', 'a/sub']);
    mkdirSync(join(dir, 'a', 'sub'), { recursive: true });
    if (populated) writeFileSync(join(dir, 'a', 'sub', 'inner'), 'x\n');
  };
const SYMLINK_VS_EDIT = [regular('a/f', 'm\n'), regular('b/f', 'f1\n'), regular('top', 't\n')];

interface ConflictRow {
  readonly id: string;
  readonly seed: Seed;
  readonly prepare: (dir: string) => void;
  /** Hides files from the work tree; by default all outside the cone of `b/`. */
  readonly hide: (dir: string) => void;
  readonly afterSparse: (dir: string) => void;
  readonly gitArgs: ReadonlyArray<string>;
  readonly operation: (repo: Repository) => Promise<unknown>;
  readonly skipOnWindows: boolean;
  /** The lines both listings must hold, when the row states them itself. */
  readonly listed?: ReadonlyArray<string>;
  /** Whether the local edit of a/f outlives git's stop, when the row makes one. */
  readonly editKept?: boolean;
  /** Whether the user's directory at a/f outlives git's stop, when the row makes one. */
  readonly directoryKept?: boolean;
  /** What the directory beside each repository holds after the stop, when the row links to it. */
  readonly behind?: ReadonlyArray<string>;
}

const hideOutsideCone = (dir: string): void => enableSparse(dir, { cone: true });

const conflictRow = (
  row: Partial<ConflictRow> & Pick<ConflictRow, 'id' | 'prepare' | 'gitArgs' | 'operation'>,
): ConflictRow => ({
  seed: BASE_SEED,
  hide: hideOutsideCone,
  afterSparse: nothing,
  skipOnWindows: false,
  ...row,
});

const OURS_KEPT = [regular('a/f', 'ours\n'), regular('b/f', 'f1\n'), regular('top', 't\n')];
const BASE_OF_KEPT = [regular('b/f', 'f1\n'), regular('top', 't\n')];

const MERGE_VERB = {
  verb: 'merge',
  gitArgs: ['merge', '-q', '-m', 'm', 'other'],
  operation: mergeOther,
};
const PICK_VERB = { verb: 'pick', gitArgs: ['cherry-pick', 'other'], operation: pick(['other']) };
const KEPT_VERBS = [MERGE_VERB, PICK_VERB];

const markedByHand = (dir: string): void => {
  runGit(['-C', dir, 'update-index', '--skip-worktree', 'a/f']);
};

const removeDirectoryA = (dir: string): void =>
  rmSync(join(dir, 'a'), { recursive: true, force: true });

const expectingFilesOutside = (dir: string): void => {
  hideOutsideCone(dir);
  runGit(['-C', dir, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
};

const selectedAgain = (dir: string): void => {
  expectingFilesOutside(dir);
  writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), `${CONE_FILE}/a/\n`);
};

// Another size than our blob: an equal one can pass for clean when the index is racy.
const editedKept = (dir: string): void => writeFiles(dir, { 'a/f': 'edited\n' });

const CHECKED_OUT = ['a/', 'a/f=ours\n', 'b/', 'b/f=f1\n', 'top=t\n'];
const EDIT_KEPT = ['a/', 'a/f=edited\n', 'b/', 'b/f=f1\n', 'top=t\n'];

interface KeptState {
  readonly state: string;
  readonly hide: (dir: string) => void;
  readonly afterSparse: (dir: string) => void;
  readonly listed: ReadonlyArray<string>;
  readonly skipOnWindows?: boolean;
}

const KEPT_STATES: ReadonlyArray<KeptState> = [
  {
    state: 'absent-by-hand',
    hide: markedByHand,
    afterSparse: removeDirectoryA,
    listed: CHECKED_OUT,
  },
  {
    state: 'absent-outside',
    hide: hideOutsideCone,
    afterSparse: nothing,
    listed: CHECKED_OUT,
  },
  {
    state: 'edit-lost-by-hand',
    hide: markedByHand,
    afterSparse: editedKept,
    listed: CHECKED_OUT,
  },
  {
    state: 'edit-lost-outside',
    hide: expectingFilesOutside,
    afterSparse: editedKept,
    listed: CHECKED_OUT,
  },
  {
    state: 'absent-inside',
    hide: selectedAgain,
    afterSparse: nothing,
    listed: CHECKED_OUT,
  },
  {
    state: 'edit-kept-inside',
    hide: selectedAgain,
    afterSparse: editedKept,
    listed: EDIT_KEPT,
  },
  {
    state: 'under-file-inside',
    hide: selectedAgain,
    afterSparse: (dir) => writeFiles(dir, { a: 'mine\n' }),
    listed: ['a=mine\n', 'b/', 'b/f=f1\n', 'top=t\n'],
  },
  {
    state: 'under-link-inside',
    hide: selectedAgain,
    afterSparse: (dir) => symlinkSync('nowhere', join(dir, 'a')),
    listed: ['a@->nowhere', 'b/', 'b/f=f1\n', 'top=t\n'],
    skipOnWindows: true,
  },
  {
    state: 'under-link-outside',
    hide: expectingFilesOutside,
    afterSparse: (dir) => {
      writeFiles(dir, { 'e/f': 'behind\n' });
      symlinkSync('e', join(dir, 'a'));
    },
    listed: ['a/', 'a/f=ours\n', 'b/', 'b/f=f1\n', 'e/', 'e/f=behind\n', 'top=t\n'],
    skipOnWindows: true,
  },
];

const RETIRED = ['b/', 'b/f=f1\n', 'top=t\n'];

/** A file outside the patterns with no bit, as an edit or a checkout of the path leaves it. */
const presentKept = (dir: string): void => {
  runGit(['-C', dir, 'update-index', '--no-skip-worktree', 'a/f']);
  runGit(['-C', dir, 'checkout', '--', 'a/f']);
};

const unlinkBlob = (dir: string, content: string): void => {
  const id = runGit(['-C', dir, 'hash-object', '--stdin'], { input: content }).trim();
  unlinkSync(join(dir, '.git', 'objects', id.slice(0, 2), id.slice(2)));
};

// A stat match settles the file as clean, so nothing has to read the blob that is gone; a file
// backdated before the index is written is never racy.
const presentKeptWithoutBlob = (dir: string): void => {
  presentKept(dir);
  utimesSync(join(dir, 'a', 'f'), BACKDATED_SECONDS, BACKDATED_SECONDS);
  runGit(['-C', dir, 'update-index', '--refresh']);
  unlinkBlob(dir, 'ours\n');
};

const UNSELECTED_STATES: ReadonlyArray<KeptState> = [
  {
    state: 'clean-outside-removed',
    hide: hideOutsideCone,
    afterSparse: presentKept,
    listed: RETIRED,
  },
  {
    state: 'clean-outside-removed-without-its-blob',
    hide: hideOutsideCone,
    afterSparse: presentKeptWithoutBlob,
    listed: RETIRED,
  },
  {
    state: 'edited-outside-kept',
    hide: hideOutsideCone,
    afterSparse: (dir) => {
      presentKept(dir);
      editedKept(dir);
    },
    listed: EDIT_KEPT,
  },
  {
    state: 'deleted-outside',
    hide: hideOutsideCone,
    afterSparse: (dir) => {
      presentKept(dir);
      removeDirectoryA(dir);
    },
    listed: RETIRED,
  },
  {
    state: 'deleted-outside-beside-untracked',
    hide: hideOutsideCone,
    afterSparse: (dir) => {
      presentKept(dir);
      rmSync(join(dir, 'a', 'f'));
      writeFiles(dir, { 'a/mine': 'mine\n' });
    },
    listed: ['a/', 'a/mine=mine\n', ...RETIRED],
  },
  {
    state: 'directory-outside-kept',
    hide: hideOutsideCone,
    afterSparse: (dir) => {
      presentKept(dir);
      rmSync(join(dir, 'a', 'f'));
      writeFiles(dir, { 'a/f/mine': 'mine\n' });
    },
    listed: ['a/', 'a/f/', 'a/f/mine=mine\n', ...RETIRED],
  },
  {
    state: 'clean-outside-marked-removed',
    hide: hideOutsideCone,
    afterSparse: (dir) => writeFiles(dir, { 'a/f': 'ours\n' }),
    listed: RETIRED,
  },
  {
    state: 'edited-outside-marked-kept',
    hide: hideOutsideCone,
    afterSparse: editedKept,
    listed: EDIT_KEPT,
  },
];

const behindOf = (dir: string): string => `${dir}-behind`;

const directoryAtKept = (dir: string): void => {
  rmSync(join(dir, 'a', 'f'), { force: true });
  writeFiles(dir, { 'a/f/u': 'mine\n' });
};

const repositoryAtKept = (dir: string): void => {
  directoryAtKept(dir);
  const inner = join(dir, 'a', 'f');
  runGit(['init', '-q', inner]);
  runGit(['-C', inner, 'add', 'u']);
  runGit(['-C', inner, 'commit', '-q', '-m', 'mine'], { env: COMMIT_ENV });
};

const linkedWorktreeAtKept = (dir: string): void => {
  removeDirectoryA(dir);
  runGit(['-C', dir, 'worktree', 'add', '-q', '--detach', join(dir, 'a', 'f'), 'main']);
};

const ignoredFilesAtKept = (dir: string): void => {
  directoryAtKept(dir);
  writeFiles(dir, { '.git/info/exclude': 'u\n' });
};

const emptyDirectoryAtKept = (dir: string): void => {
  mkdirSync(join(dir, 'a', 'f'), { recursive: true });
};

const linkInsideDirectoryAtKept = (dir: string): void => {
  directoryAtKept(dir);
  writeFiles(behindOf(dir), { keep: 'keep\n' });
  symlinkSync(behindOf(dir), join(dir, 'a', 'f', 'ln'));
};

const linkAboveDirectoryAtKept = (dir: string): void => {
  writeFiles(behindOf(dir), { 'f/keep': 'keep\n' });
  symlinkSync(behindOf(dir), join(dir, 'a'));
};

const MODIFY_DELETE_SEED: Seed = {
  main: [regular('a/f', 'base\n'), ...BASE_OF_KEPT],
  other: BASE_OF_KEPT,
};

const BINARY_SEED: Seed = {
  main: [regular('a/f', 'base\0'), ...BASE_OF_KEPT],
  other: [regular('a/f', 'theirs\0'), ...BASE_OF_KEPT],
};

const DIRECTORY_KEPT = ['a/', 'a/f/', 'a/f/u=mine\n', 'b/', 'b/f=f1\n', 'top=t\n'];

/** Where git deletes the user's directory, with all it holds, and checks our file out instead. */
const DIRECTORY_LOST_STATES: ReadonlyArray<KeptState> = [
  {
    state: 'directory-lost-outside',
    hide: expectingFilesOutside,
    afterSparse: directoryAtKept,
    listed: CHECKED_OUT,
  },
  {
    state: 'directory-lost-by-hand',
    hide: markedByHand,
    afterSparse: directoryAtKept,
    listed: CHECKED_OUT,
  },
];

const DIRECTORY_STATES: ReadonlyArray<KeptState> = [
  ...DIRECTORY_LOST_STATES,
  {
    state: 'repository-lost-outside',
    hide: expectingFilesOutside,
    afterSparse: repositoryAtKept,
    listed: CHECKED_OUT,
    skipOnWindows: true,
  },
  {
    state: 'empty-directory-replaced-inside',
    hide: selectedAgain,
    afterSparse: emptyDirectoryAtKept,
    listed: CHECKED_OUT,
  },
  {
    state: 'ignored-files-lost-inside',
    hide: selectedAgain,
    afterSparse: ignoredFilesAtKept,
    listed: CHECKED_OUT,
  },
  {
    state: 'directory-kept-inside',
    hide: selectedAgain,
    afterSparse: directoryAtKept,
    listed: DIRECTORY_KEPT,
  },
  {
    state: 'directory-kept-outside-without-the-option',
    hide: hideOutsideCone,
    afterSparse: directoryAtKept,
    listed: DIRECTORY_KEPT,
  },
];

const DIRECTORY_ROWS: ReadonlyArray<ConflictRow> = [
  { type: 'modify-delete', seed: MODIFY_DELETE_SEED, states: DIRECTORY_STATES },
  { type: 'binary', seed: BINARY_SEED, states: DIRECTORY_LOST_STATES },
].flatMap(({ type, seed, states }) =>
  KEPT_VERBS.flatMap(({ verb, gitArgs, operation }) =>
    states.map(({ state, ...row }) =>
      conflictRow({
        id: `${verb}-${type}-${state}`,
        seed,
        prepare: advanceAndReset(OURS_KEPT),
        gitArgs,
        operation,
        ...row,
      }),
    ),
  ),
);

/** A link to a directory outside the repository, in or above the directory git deletes. */
const LINKED_DIRECTORY_ROWS: ReadonlyArray<ConflictRow> = [
  { state: 'inside', afterSparse: linkInsideDirectoryAtKept, behind: ['keep=keep\n'] },
  { state: 'above', afterSparse: linkAboveDirectoryAtKept, behind: ['f/', 'f/keep=keep\n'] },
].map(({ state, ...row }) =>
  conflictRow({
    id: `pick-modify-delete-link-${state}-the-directory-outside`,
    seed: MODIFY_DELETE_SEED,
    prepare: advanceAndReset(OURS_KEPT),
    hide: expectingFilesOutside,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    listed: CHECKED_OUT,
    skipOnWindows: true,
    ...row,
  }),
);

const KEPT_GITLINK_ROWS: ReadonlyArray<ConflictRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      { state: 'absent', occupy: nothing },
      { state: 'file-lost', occupy: editedKept },
      { state: 'directory-kept', occupy: directoryAtKept },
    ].map(({ state, occupy }) =>
      conflictRow({
        id: `${verb}-gitlink-${state}-by-hand`,
        seed: { main: BASE_OF_KEPT, other: [regular('a/f', 'theirs\n'), ...BASE_OF_KEPT] },
        prepare: advanceAndReset([gitlink('a/f'), ...BASE_OF_KEPT]),
        hide: markedByHand,
        afterSparse: (dir) => {
          removeDirectoryA(dir);
          occupy(dir);
        },
        gitArgs,
        operation,
      }),
    ),
);

const UNSELECTED_GITLINK_ROWS: ReadonlyArray<ConflictRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      { state: 'empty-removed', inside: {} },
      { state: 'populated-kept', inside: { 'a/f/mine': 'mine\n' } },
    ].map(({ state, inside }) =>
      conflictRow({
        id: `${verb}-gitlink-${state}-outside`,
        seed: { main: BASE_OF_KEPT, other: [regular('a/f', 'theirs\n'), ...BASE_OF_KEPT] },
        prepare: advanceAndReset([gitlink('a/f'), ...BASE_OF_KEPT]),
        afterSparse: (dir) => {
          runGit(['-C', dir, 'update-index', '--no-skip-worktree', 'a/f']);
          mkdirSync(join(dir, 'a', 'f'), { recursive: true });
          writeFiles(dir, inside);
        },
        gitArgs,
        operation,
      }),
    ),
);

const MODE_CLASH_SEED: Seed = {
  main: BASE_OF_KEPT,
  other: [{ ...regular('a/f', 'ours\n'), mode: '100755' }, ...BASE_OF_KEPT],
};

const MODE_CLASH_STATES = ['absent-by-hand', 'edit-lost-outside', 'edit-kept-inside'];

/** Each conflict stops at a/f alone and its result there is our entry. */
const KEPT_ROWS: ReadonlyArray<ConflictRow> = [
  {
    type: 'modify-delete',
    seed: MODIFY_DELETE_SEED,
    states: [...KEPT_STATES, ...UNSELECTED_STATES],
  },
  {
    type: 'mode-clash',
    seed: MODE_CLASH_SEED,
    states: KEPT_STATES.filter(({ state }) => MODE_CLASH_STATES.includes(state)),
  },
].flatMap(({ type, seed, states }) =>
  KEPT_VERBS.flatMap(({ verb, gitArgs, operation }) =>
    states.map(({ state, ...row }) =>
      conflictRow({
        id: `${verb}-${type}-${state}`,
        seed,
        prepare: advanceAndReset(OURS_KEPT),
        gitArgs,
        operation,
        ...row,
      }),
    ),
  ),
);

const FILE_DIRECTORY_SEED: Seed = {
  main: [regular('a/f', 'base\n'), ...BASE_OF_KEPT],
  other: [regular('a/f/x', 'theirs\n'), ...BASE_OF_KEPT],
};

/** Each conflict stops at a/f, where our file holds `ours` and the merge result is another entry. */
const CHANGED_SEEDS: ReadonlyArray<{
  readonly type: string;
  readonly seed: Seed;
  readonly skipOnWindows?: boolean;
}> = [
  {
    type: 'content',
    seed: {
      main: [regular('a/f', 'base\n'), ...BASE_OF_KEPT],
      other: [regular('a/f', 'theirs\n'), ...BASE_OF_KEPT],
    },
  },
  {
    type: 'distinct-types',
    seed: { main: BASE_OF_KEPT, other: [symlink('a/f', 'elsewhere'), ...BASE_OF_KEPT] },
    skipOnWindows: true,
  },
  {
    type: 'gitlink',
    seed: { main: BASE_OF_KEPT, other: [gitlink('a/f'), ...BASE_OF_KEPT] },
  },
  {
    type: 'split-rename',
    seed: {
      main: [regular('a/source', 'ours\n'), ...BASE_OF_KEPT],
      other: [{ ...regular('a/theirs', 'ours\n'), mode: '100755' }, ...BASE_OF_KEPT],
    },
    skipOnWindows: true,
  },
  {
    type: 'file-directory',
    seed: FILE_DIRECTORY_SEED,
  },
];

interface ChangedState {
  readonly state: string;
  readonly hide?: (dir: string) => void;
  readonly afterSparse: (dir: string) => void;
}

const CHANGED_STATES: ReadonlyArray<ChangedState> = [
  { state: 'clean-outside', afterSparse: presentKept },
  {
    state: 'clean-outside-marked',
    afterSparse: (dir) => writeFiles(dir, { 'a/f': 'ours\n' }),
  },
  {
    state: 'clean-outside-beside-untracked',
    afterSparse: (dir) => {
      presentKept(dir);
      writeFiles(dir, { 'a/mine': 'mine\n' });
    },
  },
  {
    state: 'deleted-outside',
    afterSparse: (dir) => {
      presentKept(dir);
      removeDirectoryA(dir);
    },
  },
  {
    state: 'deleted-outside-beside-untracked',
    afterSparse: (dir) => {
      presentKept(dir);
      rmSync(join(dir, 'a', 'f'));
      writeFiles(dir, { 'a/mine': 'mine\n' });
    },
  },
  { state: 'absent-outside-hidden', afterSparse: nothing },
  {
    state: 'clean-outside-hidden',
    hide: expectingFilesOutside,
    afterSparse: (dir) => writeFiles(dir, { 'a/f': 'ours\n' }),
  },
];

const STATES_OF_EVERY_TYPE = ['clean-outside', 'deleted-outside', 'absent-outside-hidden'];

const CHANGED_ROWS: ReadonlyArray<ConflictRow> = CHANGED_SEEDS.flatMap(
  ({ type, seed, skipOnWindows = false }) =>
    KEPT_VERBS.flatMap(({ verb, gitArgs, operation }) =>
      CHANGED_STATES.filter(
        ({ state }) => type === 'content' || STATES_OF_EVERY_TYPE.includes(state),
      ).map(({ state, ...row }) =>
        conflictRow({
          id: `${verb}-changed-${type}-${state}`,
          seed,
          prepare: advanceAndReset(OURS_KEPT),
          gitArgs,
          operation,
          skipOnWindows,
          ...row,
        }),
      ),
    ),
);

/** The edit of a hidden file at which the merge itself conflicts. */
const HIDDEN_CONTENT_SEED: Seed = {
  main: [regular('a/f', 'base\n'), ...BASE_OF_KEPT],
  other: [regular('a/f', 'theirs\n'), ...BASE_OF_KEPT],
};

/** Theirs changes, deletes or renames a/f, and the merge conflicts at b/f alone. */
const besideConflict = (theirs: ReadonlyArray<TreeEntry>): Seed => ({
  main: [regular('a/f', 'f1\n'), ...BASE_OF_KEPT],
  other: [...theirs, regular('b/f', 'f2\n'), regular('top', 't\n')],
});

const BESIDE_SEEDS = [
  { theirs: 'changed', seed: besideConflict([regular('a/f', 'f2\n')]), editKept: true },
  { theirs: 'deleted', seed: besideConflict([]), editKept: false },
  { theirs: 'renamed', seed: besideConflict([regular('a/g', 'f1\n')]), editKept: false },
];

/** Their entry at a/f moves our file aside, and git takes the file to move from our commit. */
const MOVED_ASIDE_SEEDS: ReadonlyArray<{ readonly by: string; readonly seed: Seed }> = [
  { by: 'gitlink', seed: { main: BASE_OF_KEPT, other: [gitlink('a/f'), ...BASE_OF_KEPT] } },
  { by: 'directory', seed: FILE_DIRECTORY_SEED },
];

const EDITED_HIDDEN_ROWS: ReadonlyArray<ConflictRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      {
        id: `${verb}-edited-hidden-conflicted`,
        seed: HIDDEN_CONTENT_SEED,
        prepare: advanceAndReset(OURS_KEPT),
        editKept: false,
      },
      ...MOVED_ASIDE_SEEDS.map(({ by, seed }) => ({
        id: `${verb}-edited-hidden-moved-aside-by-a-${by}`,
        seed,
        prepare: advanceAndReset(OURS_KEPT),
        editKept: false,
      })),
      ...BESIDE_SEEDS.map(({ theirs, seed, editKept }) => ({
        id: `${verb}-edited-hidden-${theirs}-beside-a-conflict`,
        seed,
        prepare: advanceAndReset(IN_CONE_CONFLICT),
        editKept,
      })),
    ].map((row) =>
      conflictRow({
        ...row,
        hide: expectingFilesOutside,
        afterSparse: editedKept,
        gitArgs,
        operation,
      }),
    ),
);

/** The merge conflicts at a hidden a/f itself, so git deletes the user's directory and writes the result. */
const HIDDEN_DIRECTORY_LOST_ROWS: ReadonlyArray<ConflictRow> = [
  ...KEPT_VERBS.map(({ verb, gitArgs, operation }) => ({
    id: `${verb}-hidden-directory-lost-at-a-content-conflict`,
    afterSparse: directoryAtKept,
    gitArgs,
    operation,
  })),
  ...[
    { state: 'repository', afterSparse: repositoryAtKept },
    { state: 'linked-worktree', afterSparse: linkedWorktreeAtKept },
    {
      state: 'directory-beside-a-link',
      afterSparse: linkInsideDirectoryAtKept,
      behind: ['keep=keep\n'],
    },
    {
      state: 'link-above-a-directory',
      afterSparse: linkAboveDirectoryAtKept,
      behind: ['f/', 'f/keep=keep\n'],
    },
  ].map(({ state, ...row }) => ({
    id: `pick-hidden-${state}-lost-at-a-content-conflict`,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
    ...row,
  })),
].map((row) =>
  conflictRow({
    seed: TAKE_THEIRS_SEED,
    prepare: advanceAndReset(BOTH_CONFLICT),
    hide: expectingFilesOutside,
    directoryKept: false,
    ...row,
  }),
);

/** Theirs changes, deletes or renames a hidden a/f beside a conflict: git leaves a directory there alone. */
const HIDDEN_DIRECTORY_KEPT_ROWS: ReadonlyArray<ConflictRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      { theirs: 'changed', state: 'directory', afterSparse: directoryAtKept },
      { theirs: 'deleted', state: 'directory-of-ignored-files', afterSparse: ignoredFilesAtKept },
      { theirs: 'deleted', state: 'empty-directory', afterSparse: emptyDirectoryAtKept },
      { theirs: 'renamed', state: 'directory-of-ignored-files', afterSparse: ignoredFilesAtKept },
    ].flatMap(({ theirs, state, afterSparse }) =>
      BESIDE_SEEDS.filter((beside) => beside.theirs === theirs).map(({ seed }) =>
        conflictRow({
          id: `${verb}-hidden-${state}-kept-${theirs}-beside-a-conflict`,
          seed,
          prepare: advanceAndReset(IN_CONE_CONFLICT),
          hide: expectingFilesOutside,
          afterSparse,
          gitArgs,
          operation,
          directoryKept: true,
        }),
      ),
    ),
);

/** Our hidden a/f moves aside for a link, which takes the directory's place, or for a submodule, which keeps it. */
const HIDDEN_DIRECTORY_TYPE_ROWS: ReadonlyArray<ConflictRow> = [
  { type: 'distinct-types', outcome: 'lost', directoryKept: false, skipOnWindows: true },
  { type: 'gitlink', outcome: 'kept', directoryKept: true, skipOnWindows: false },
].flatMap(({ type, outcome, ...row }) =>
  CHANGED_SEEDS.filter((changed) => changed.type === type).map(({ seed }) =>
    conflictRow({
      id: `pick-hidden-directory-${outcome}-at-a-${type}-conflict`,
      seed,
      prepare: advanceAndReset(OURS_KEPT),
      hide: expectingFilesOutside,
      afterSparse: directoryAtKept,
      gitArgs: ['cherry-pick', 'other'],
      operation: pick(['other']),
      ...row,
    }),
  ),
);

/** The conflict moves our hidden a/f aside and leaves no file there, so a directory stays as at a deletion. */
const HIDDEN_DIRECTORY_VACATED_ROWS: ReadonlyArray<ConflictRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      { state: 'directory-of-ignored-files', afterSparse: ignoredFilesAtKept },
      { state: 'empty-directory', afterSparse: emptyDirectoryAtKept },
    ].map(({ state, afterSparse }) =>
      conflictRow({
        id: `${verb}-hidden-${state}-kept-at-a-file-moved-aside`,
        seed: FILE_DIRECTORY_SEED,
        prepare: advanceAndReset(OURS_KEPT),
        hide: expectingFilesOutside,
        afterSparse,
        gitArgs,
        operation,
        directoryKept: true,
      }),
    ),
);

const DELETED_SEED: Seed = {
  main: [regular('a/f', 'f1\n'), ...BASE_OF_KEPT],
  other: BASE_OF_KEPT,
};

/** Theirs deletes or renames a/f and nothing conflicts. */
const CLEAN_SEEDS: ReadonlyArray<{ readonly theirs: string; readonly seed: Seed }> = [
  { theirs: 'deleted', seed: DELETED_SEED },
  {
    theirs: 'renamed',
    seed: { ...DELETED_SEED, other: [regular('a/g', 'f1\n'), ...BASE_OF_KEPT] },
  },
];

const editedHidden = (dir: string): void => {
  expectingFilesOutside(dir);
  editedKept(dir);
};

const hiddenDeletionRow = (
  row: Partial<ReplayRow> & Pick<ReplayRow, 'id' | 'seed' | 'gitArgs' | 'operation'>,
): ReplayRow =>
  replayRow({
    cone: undefined,
    prepare: advanceAndReset(IN_CONE_CONFLICT),
    afterSparse: editedHidden,
    skipped: undefined,
    ...row,
  });

const FAST_FORWARD = { ...MERGE_VERB, verb: 'fast-forward', prepare: nothing };

/** Where git deletes a hidden file the other side deleted or renamed, with the user's edit of it. */
const HIDDEN_DELETION_ROWS: ReadonlyArray<ReplayRow> = CLEAN_SEEDS.flatMap(({ theirs, seed }) =>
  [...KEPT_VERBS, FAST_FORWARD].map(({ verb, ...row }) =>
    hiddenDeletionRow({ id: `${verb}-edited-hidden-${theirs}`, seed, fileKept: false, ...row }),
  ),
);

const ADDED_BY_REVERTED: Seed = { main: DELETED_SEED.other, other: DELETED_SEED.main };

/** The other ways git reaches the deletion of a hidden file, with the user's edit of it. */
const HIDDEN_DELETION_ROUTE_ROWS: ReadonlyArray<ReplayRow> = [
  hiddenDeletionRow({
    id: 'squash-edited-hidden-deleted',
    seed: DELETED_SEED,
    fileKept: false,
    gitArgs: ['merge', '-q', '--squash', 'other'],
    operation: (repo) => repo.merge.run({ rev: 'other', squash: true, author: AUTHOR }),
  }),
  hiddenDeletionRow({
    id: 'fast-forward-squash-edited-hidden-deleted',
    seed: DELETED_SEED,
    prepare: nothing,
    fileKept: false,
    gitArgs: ['merge', '-q', '--squash', 'other'],
    operation: (repo) => repo.merge.run({ rev: 'other', squash: true, author: AUTHOR }),
  }),
  hiddenDeletionRow({
    id: 'revert-edited-hidden-deleted',
    seed: ADDED_BY_REVERTED,
    prepare: checkoutOther,
    fileKept: false,
    gitArgs: ['revert', '--no-edit', 'HEAD'],
    operation: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  }),
  hiddenDeletionRow({
    id: 'stash-apply-edited-hidden-deleted',
    seed: DELETED_SEED,
    prepare: (dir) => {
      rmSync(join(dir, 'a', 'f'));
      switchTo(dir, ['stash', 'push', '-q']);
    },
    fileKept: false,
    gitArgs: ['stash', 'apply', '-q'],
    operation: (repo) => repo.stash.apply(),
  }),
];

const REBASE_VERB = {
  verb: 'rebase',
  gitArgs: ['rebase', '-q', 'other'],
  operation: (repo: Repository) => repo.rebase.run({ upstream: 'other' }),
};

/** Where a rebase moves onto an upstream that deletes a hidden file, with the user's edit of it. */
const REBASE_HIDDEN_DELETION_ROWS: ReadonlyArray<ReplayRow> = [
  REBASE_VERB,
  { ...REBASE_VERB, verb: 'rebase-fast-forward', prepare: nothing },
].map(({ verb, ...row }) =>
  hiddenDeletionRow({
    id: `${verb}-edited-hidden-deleted`,
    seed: DELETED_SEED,
    fileKept: false,
    ...row,
  }),
);

/** `other` changes b/f, then deletes a/f. */
const deletedLast = (dir: string): void => {
  const main = runGit(['-C', dir, 'rev-parse', 'main']).trim();
  const changed = commitOn(dir, IN_CONE_CONFLICT, main);
  const deleted = commitOn(
    dir,
    IN_CONE_CONFLICT.filter(({ path }) => path !== 'a/f'),
    changed,
  );
  runGit(['-C', dir, 'update-ref', 'refs/heads/other', deleted]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'HEAD']);
  checkoutOther(dir);
};

/** Stops before the deletion, so that the next pick is a fast-forward over the edit made here. */
const stoppedBeforeDeletion = (dir: string): void => {
  expectingFilesOutside(dir);
  const todo = join(dir, '.git', 'planned-todo');
  const oids = runGit(['-C', dir, 'rev-list', '--reverse', 'main..other']).trim().split('\n');
  writeFileSync(todo, `edit ${oids[0]}\npick ${oids[1]}\n`);
  tryRunGitWithExit(['-C', dir, 'rebase', '-q', '-i', 'main'], {
    env: { ...COMMIT_ENV, GIT_SEQUENCE_EDITOR: `cp '${todo.replaceAll('\\', '/')}'` },
  });
  editedKept(dir);
};

const PICK_FAST_FORWARD_DELETION_ROW = hiddenDeletionRow({
  id: 'rebase-pick-fast-forward-edited-hidden-deleted',
  seed: DELETED_SEED,
  prepare: deletedLast,
  afterSparse: stoppedBeforeDeletion,
  fileKept: false,
  gitArgs: ['rebase', '--continue'],
  operation: (repo) => repo.rebase.continue(),
});

const ABORT_LEAVES_HIDDEN_ROW = hiddenDeletionRow({
  id: 'rebase-abort-edited-hidden-deleted-left',
  seed: DELETED_SEED,
  prepare: deletedLast,
  afterSparse: stoppedBeforeDeletion,
  fileKept: true,
  gitArgs: ['rebase', '--abort'],
  operation: (repo) => repo.rebase.abort(),
});

const cleanHidden = (dir: string): void => {
  expectingFilesOutside(dir);
  writeFiles(dir, { 'a/f': 'f1\n' });
};

const withThirdHead = (dir: string): void => {
  const main = runGit(['-C', dir, 'rev-parse', 'main']).trim();
  const third = commitOn(dir, [...DELETED_SEED.main, regular('b/third', '3\n')], main);
  runGit(['-C', dir, 'update-ref', 'refs/heads/third', third]);
  advanceAndReset(IN_CONE_CONFLICT)(dir);
};

/** The strategies that leave a hidden file they delete where it stands. */
const HIDDEN_LEFT_ROWS: ReadonlyArray<ReplayRow> = [
  hiddenDeletionRow({
    id: 'resolve-hidden-deleted-left',
    seed: DELETED_SEED,
    afterSparse: cleanHidden,
    fileKept: true,
    gitArgs: ['merge', '-q', '-m', 'm', '-s', 'resolve', 'other'],
    operation: (repo) =>
      repo.merge.run({ rev: 'other', strategy: 'resolve', message: 'm', author: AUTHOR }),
  }),
  hiddenDeletionRow({
    id: 'octopus-hidden-deleted-left',
    seed: DELETED_SEED,
    prepare: withThirdHead,
    afterSparse: cleanHidden,
    fileKept: true,
    gitArgs: ['merge', '-q', '-m', 'm', '-s', 'octopus', 'other', 'third'],
    operation: (repo) =>
      repo.merge.run({
        rev: ['other', 'third'],
        strategy: 'octopus',
        message: 'm',
        author: AUTHOR,
      }),
  }),
];

const editedBeyondLink = (dir: string): void => {
  expectingFilesOutside(dir);
  writeFiles(dir, { '.git/behind/f': 'edited\n' });
  symlinkSync(join('.git', 'behind'), join(dir, 'a'));
};

/** Nothing is deleted through a link standing at a leading directory of the hidden file. */
const HIDDEN_BEYOND_LINK_ROWS: ReadonlyArray<ReplayRow> = [
  PICK_VERB,
  FAST_FORWARD,
  REBASE_VERB,
].map(({ verb, ...row }) =>
  hiddenDeletionRow({
    id: `${verb}-hidden-deleted-beyond-a-link`,
    seed: DELETED_SEED,
    afterSparse: editedBeyondLink,
    fileKept: true,
    posixOnly: true,
    ...row,
  }),
);

/** A directory holding only ignored files at a hidden file the other side deleted: git leaves it. */
const HIDDEN_IGNORED_DIRECTORY_ROWS: ReadonlyArray<ReplayRow> = [MERGE_VERB, REBASE_VERB].map(
  ({ verb, ...row }) =>
    hiddenDeletionRow({
      id: `${verb}-hidden-deleted-at-ignored-files`,
      seed: DELETED_SEED,
      afterSparse: (dir) => {
        expectingFilesOutside(dir);
        ignoredFilesAtKept(dir);
      },
      ...row,
    }),
);

const HIDDEN_REPLAY_ROWS = [
  ...HIDDEN_DELETION_ROWS,
  ...HIDDEN_DELETION_ROUTE_ROWS,
  ...REBASE_HIDDEN_DELETION_ROWS,
  PICK_FAST_FORWARD_DELETION_ROW,
  ABORT_LEAVES_HIDDEN_ROW,
  ...HIDDEN_LEFT_ROWS,
  ...HIDDEN_BEYOND_LINK_ROWS,
  ...HIDDEN_IGNORED_DIRECTORY_ROWS,
];

type LocalWork = 'kept' | 'lost';

interface RefusedRow {
  readonly id: string;
  readonly seed: Seed;
  readonly prepare: (dir: string) => void;
  readonly occupy: (dir: string) => void;
  /** What becomes of the local work at a/f in git's own refusal. */
  readonly localWork: LocalWork;
  readonly gitArgs: ReadonlyArray<string>;
  readonly operation: (repo: Repository) => Promise<unknown>;
  readonly skipOnWindows: boolean;
}

/**
 * git's merge undoes a refusal with a hard reset, which writes over what stands at a path the
 * patterns select again although its entry is hidden. Its cherry-pick undoes nothing.
 */
const localWorkAfter = (verb: string, state: string): LocalWork =>
  verb === 'merge' && state === 'inside' ? 'lost' : 'kept';

/** Theirs deletes or renames an edited a/f that the patterns do not hide, whatever its bit says. */
const NOT_HIDDEN_REFUSALS: ReadonlyArray<RefusedRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) =>
    [
      { state: 'by-hand', hide: markedByHand, seeds: BESIDE_SEEDS },
      {
        state: 'inside',
        hide: selectedAgain,
        seeds: BESIDE_SEEDS.filter(({ theirs }) => theirs === 'deleted'),
      },
      {
        state: 'outside-without-the-option',
        hide: hideOutsideCone,
        seeds: BESIDE_SEEDS.filter(({ theirs }) => theirs === 'deleted'),
      },
    ].flatMap(({ state, hide, seeds }) =>
      seeds
        .filter(({ editKept }) => !editKept)
        .map(({ theirs, seed }) => ({
          id: `${verb}-edited-${theirs}-${state}`,
          seed,
          prepare: advanceAndReset(IN_CONE_CONFLICT),
          occupy: (dir: string) => {
            hide(dir);
            editedKept(dir);
          },
          localWork: localWorkAfter(verb, state),
          gitArgs,
          operation,
          skipOnWindows: false,
        })),
    ),
);

/** Theirs deletes or renames an edited a/f that is not hidden, or a directory stands there, and nothing conflicts. */
const CLEAN_REFUSALS: ReadonlyArray<RefusedRow> = [
  ...KEPT_VERBS.flatMap((verb) => [
    ...CLEAN_SEEDS.map((seeded) => ({ ...verb, ...seeded, state: 'by-hand', hide: markedByHand })),
    {
      ...verb,
      theirs: 'deleted',
      seed: DELETED_SEED,
      state: 'outside-without-the-option',
      hide: hideOutsideCone,
    },
  ]).map((row) => ({ ...row, place: editedKept })),
  {
    ...PICK_VERB,
    theirs: 'deleted',
    seed: DELETED_SEED,
    state: 'inside',
    hide: selectedAgain,
    place: editedKept,
  },
  {
    ...PICK_VERB,
    theirs: 'deleted',
    seed: DELETED_SEED,
    state: 'hidden-directory',
    hide: expectingFilesOutside,
    place: directoryAtKept,
  },
].map(({ verb, theirs, state, hide, place, seed, gitArgs, operation }) => ({
  id: `${verb}-clean-${theirs}-${state}`,
  seed,
  prepare: advanceAndReset(IN_CONE_CONFLICT),
  occupy: (dir: string) => {
    hide(dir);
    place(dir);
  },
  localWork: localWorkAfter(verb, state),
  gitArgs,
  operation,
  skipOnWindows: false,
}));

/** Local work at the path of a conflict that changes it: the merge is refused before it writes. */
const CHANGED_REFUSALS: ReadonlyArray<RefusedRow> = CHANGED_SEEDS.flatMap(
  ({ type, seed, skipOnWindows = false }) =>
    KEPT_VERBS.flatMap(({ verb, gitArgs, operation }) =>
      [
        { state: 'edited', occupy: editedKept },
        {
          state: 'directory',
          occupy: (dir: string) => {
            rmSync(join(dir, 'a', 'f'));
            writeFiles(dir, { 'a/f/mine': 'mine\n' });
          },
        },
      ].map(({ state, occupy }) => ({
        id: `${verb}-changed-${type}-${state}`,
        seed,
        prepare: advanceAndReset(OURS_KEPT),
        occupy: (dir: string) => {
          hideOutsideCone(dir);
          presentKept(dir);
          occupy(dir);
        },
        localWork: 'kept' as const,
        gitArgs,
        operation,
        skipOnWindows,
      })),
    ),
);

const DELETED_BESIDE = besideConflict([]);

/** The user's directory at a/f, hidden and deleted or not hidden at all: git refuses, but not always in time to keep it. */
const DIRECTORY_REFUSALS: ReadonlyArray<RefusedRow> = KEPT_VERBS.flatMap(
  ({ verb, gitArgs, operation }) => [
    ...[
      {
        state: 'directory-deleted-beside-a-conflict',
        seed: DELETED_BESIDE,
        ours: IN_CONE_CONFLICT,
        occupy: directoryAtKept,
      },
      {
        state: 'repository-deleted-beside-a-conflict',
        seed: DELETED_BESIDE,
        ours: IN_CONE_CONFLICT,
        occupy: repositoryAtKept,
        skipOnWindows: true,
      },
      {
        state: 'directory-at-a-file-moved-aside',
        seed: FILE_DIRECTORY_SEED,
        ours: OURS_KEPT,
        occupy: directoryAtKept,
      },
    ].map(({ state, seed, ours, occupy, skipOnWindows = false }) => ({
      id: `${verb}-hidden-${state}`,
      seed,
      prepare: advanceAndReset(ours),
      occupy: (dir: string) => {
        expectingFilesOutside(dir);
        occupy(dir);
      },
      localWork: 'kept' as const,
      gitArgs,
      operation,
      skipOnWindows,
    })),
    ...[
      { state: 'by-hand', hide: markedByHand },
      { state: 'inside', hide: selectedAgain },
      { state: 'outside-without-the-option', hide: hideOutsideCone },
    ].flatMap(({ state, hide }) =>
      [
        { theirs: 'conflicted', seed: TAKE_THEIRS_SEED, ours: BOTH_CONFLICT },
        { theirs: 'deleted', seed: DELETED_BESIDE, ours: IN_CONE_CONFLICT },
      ].map(({ theirs, seed, ours }) => ({
        id: `${verb}-directory-${theirs}-${state}`,
        seed,
        prepare: advanceAndReset(ours),
        occupy: (dir: string) => {
          hide(dir);
          directoryAtKept(dir);
        },
        localWork: localWorkAfter(verb, state),
        gitArgs,
        operation,
        skipOnWindows: false,
      })),
    ),
  ],
);

const SQUASH = {
  ...MERGE_VERB,
  verb: 'squash',
  gitArgs: ['merge', '-q', '--squash', 'other'],
  operation: (repo: Repository) => repo.merge.run({ rev: 'other', squash: true, author: AUTHOR }),
};

/** The user's files in a directory at a hidden file the other side deleted: git refuses to lose them. */
const HIDDEN_DELETION_REFUSALS: ReadonlyArray<RefusedRow> = [
  { ...MERGE_VERB, state: 'directory', place: directoryAtKept },
  { ...MERGE_VERB, state: 'repository', place: repositoryAtKept, skipOnWindows: true },
  { ...MERGE_VERB, state: 'linked-worktree', place: linkedWorktreeAtKept, skipOnWindows: true },
  { ...FAST_FORWARD, state: 'directory', place: directoryAtKept },
  { ...SQUASH, state: 'directory', place: directoryAtKept },
  { ...REBASE_VERB, state: 'directory', place: directoryAtKept },
].map(({ verb, state, place, gitArgs, operation, ...row }) => ({
  id: `${verb}-hidden-deleted-${state}`,
  seed: DELETED_SEED,
  prepare: advanceAndReset(IN_CONE_CONFLICT),
  skipOnWindows: false,
  occupy: (dir: string) => {
    expectingFilesOutside(dir);
    place(dir);
  },
  localWork: 'kept' as const,
  gitArgs,
  operation,
  ...row,
}));

const REFUSED_ROWS = [
  ...CHANGED_REFUSALS,
  ...NOT_HIDDEN_REFUSALS,
  ...CLEAN_REFUSALS,
  ...DIRECTORY_REFUSALS,
  ...HIDDEN_DELETION_REFUSALS,
];

const HIDDEN_CONFLICT_ROWS: ReadonlyArray<ConflictRow> = [
  ...CHANGED_ROWS,
  ...EDITED_HIDDEN_ROWS,
  ...HIDDEN_DIRECTORY_LOST_ROWS,
  ...HIDDEN_DIRECTORY_KEPT_ROWS,
  ...HIDDEN_DIRECTORY_TYPE_ROWS,
  ...HIDDEN_DIRECTORY_VACATED_ROWS,
  conflictRow({
    id: 'pick-hidden-content-under-link-outside',
    seed: HIDDEN_CONTENT_SEED,
    prepare: advanceAndReset(OURS_KEPT),
    hide: expectingFilesOutside,
    afterSparse: (dir) => {
      writeFiles(dir, { 'e/f': 'behind\n' });
      symlinkSync('e', join(dir, 'a'));
    },
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
  }),
  conflictRow({
    id: 'pick-changed-content-under-link-outside',
    seed: {
      main: [regular('a/f', 'base\n'), ...BASE_OF_KEPT],
      other: [regular('a/f', 'theirs\n'), ...BASE_OF_KEPT],
    },
    prepare: advanceAndReset(OURS_KEPT),
    afterSparse: (dir) => {
      presentKept(dir);
      removeDirectoryA(dir);
      writeFiles(dir, { 'e/mine': 'mine\n' });
      symlinkSync('e', join(dir, 'a'));
    },
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
  }),
  ...KEPT_ROWS,
  ...DIRECTORY_ROWS,
  ...LINKED_DIRECTORY_ROWS,
  ...KEPT_GITLINK_ROWS,
  ...UNSELECTED_GITLINK_ROWS,
];

const CONFLICT_ROWS: ReadonlyArray<ConflictRow> = [
  conflictRow({
    id: 'pick-conflict-take-theirs-outside-cone',
    seed: TAKE_THEIRS_SEED,
    prepare: advanceAndReset(IN_CONE_CONFLICT),
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  conflictRow({
    id: 'pick-conflict-line-merged-outside-cone',
    seed: LINE_MERGE_SEED,
    prepare: advanceAndReset(LINE_MERGED),
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  conflictRow({
    id: 'rebase-conflict-line-merged-outside-cone',
    seed: LINE_MERGE_SEED,
    prepare: advanceBesideOther(LINE_MERGED),
    gitArgs: ['rebase', '-q', 'main'],
    operation: (repo) => repo.rebase.run({ upstream: 'main' }),
  }),
  conflictRow({
    id: 'stash-apply-conflict-line-merged-outside-cone',
    seed: LINE_MERGE_SEED,
    prepare: stashThenAdvance(LINE_MERGED),
    gitArgs: ['stash', 'apply', '-q'],
    operation: (repo) => repo.stash.apply(),
  }),
  conflictRow({
    id: 'pick-conflict-on-outside-path',
    seed: TAKE_THEIRS_SEED,
    prepare: advanceAndReset(BOTH_CONFLICT),
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  conflictRow({
    id: 'pick-conflict-distinct-types-outside-cone',
    seed: SYMLINK_SEED,
    prepare: advanceAndReset(SYMLINK_VS_EDIT),
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
  }),
  conflictRow({
    id: 'pick-conflict-symlink-replaces-outside-directory',
    seed: SYMLINKED_DIR_SEED,
    prepare: advanceAndReset(SYMLINKED_DIR_VS_EDIT),
    afterSparse: presentOutsideFile,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
  }),
  conflictRow({
    id: 'merge-conflict-symlink-replaces-outside-directory',
    seed: SYMLINKED_DIR_SEED,
    prepare: advanceAndReset(SYMLINKED_DIR_VS_EDIT),
    afterSparse: presentOutsideFile,
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: mergeOther,
    skipOnWindows: true,
  }),
  conflictRow({
    id: 'pick-conflict-retires-clean-mover',
    prepare: advanceAndReset(CONE_CONFLICT),
    afterSparse: presentMover,
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  conflictRow({
    id: 'pick-conflict-keeps-dirty-mover',
    prepare: advanceAndReset(CONE_CONFLICT),
    afterSparse: (dir) => {
      presentMover(dir);
      writeFileSync(join(dir, 'a', 'g'), 'dirty\n');
    },
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
  }),
  conflictRow({
    id: 'pick-conflict-keeps-executable-mover',
    prepare: advanceAndReset(CONE_CONFLICT),
    afterSparse: (dir) => {
      presentMover(dir);
      chmodSync(join(dir, 'a', 'g'), 0o755);
    },
    gitArgs: ['cherry-pick', 'other'],
    operation: pick(['other']),
    skipOnWindows: true,
  }),
  conflictRow({
    id: 'merge-conflict-line-merged-outside-cone',
    seed: LINE_MERGE_SEED,
    prepare: advanceAndReset(LINE_MERGED),
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: mergeOther,
  }),
  conflictRow({
    id: 'merge-conflict-take-theirs-outside-cone',
    seed: TAKE_THEIRS_SEED,
    prepare: advanceAndReset(IN_CONE_CONFLICT),
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: mergeOther,
  }),
  conflictRow({
    id: 'merge-conflict-retires-clean-mover',
    prepare: advanceAndReset(CONE_CONFLICT),
    afterSparse: presentMover,
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: mergeOther,
  }),
  conflictRow({
    id: 'merge-conflict-keeps-dirty-mover',
    prepare: advanceAndReset(CONE_CONFLICT),
    afterSparse: (dir) => {
      presentMover(dir);
      writeFileSync(join(dir, 'a', 'g'), 'dirty\n');
    },
    gitArgs: ['merge', '-q', '-m', 'm', 'other'],
    operation: mergeOther,
  }),
  ...([true, false] as const).flatMap((populated) => {
    const kind = populated ? 'populated' : 'empty';
    return [
      conflictRow({
        id: `pick-conflict-retires-${kind}-gitlink`,
        seed: GITLINK_SEED,
        prepare: advanceAndReset(GITLINK_CONFLICT),
        afterSparse: presentGitlink(populated),
        gitArgs: ['cherry-pick', 'other'],
        operation: pick(['other']),
      }),
      conflictRow({
        id: `merge-conflict-retires-${kind}-gitlink`,
        seed: GITLINK_SEED,
        prepare: advanceAndReset(GITLINK_CONFLICT),
        afterSparse: presentGitlink(populated),
        gitArgs: ['merge', '-q', '-m', 'm', 'other'],
        operation: mergeOther,
      }),
    ];
  }),
  conflictRow({
    id: 'octopus-conflict-retires-clean-mover',
    prepare: (dir) => {
      const base = runGit(['-C', dir, 'rev-parse', 'main']).trim();
      const first = commitOn(
        dir,
        [...BASE_SEED.main.filter((e) => e.path !== 'top'), regular('top', 't2\n')],
        base,
      );
      const last = commitOn(
        dir,
        BASE_SEED.main.filter((e) => e.path !== 'b/f'),
        base,
      );
      runGit(['-C', dir, 'update-ref', 'refs/heads/first', first]);
      runGit(['-C', dir, 'update-ref', 'refs/heads/last', last]);
      advanceAndReset(CONE_CONFLICT)(dir);
    },
    afterSparse: presentMover,
    gitArgs: ['merge', '-q', '-m', 'm', 'first', 'last'],
    operation: (repo) => repo.merge.run({ rev: ['first', 'last'], message: 'm', author: AUTHOR }),
  }),
];

/** The rows whose paths `core.ignorecase` cannot fold run under one of its values. */
const rowsUnder = <Row>(
  ignoreCase: 'false' | 'true',
  rows: ReadonlyArray<Row>,
  unfolded: ReadonlyArray<Row>,
): ReadonlyArray<Row> => (ignoreCase === 'false' ? [...rows, ...unfolded] : rows);

const localWorkAt = (dir: string): ReadonlyArray<string> =>
  listing(dir).filter((line) => line.startsWith('a/f'));

const expectedCaseListing = (ignoreCase: string): ReadonlyArray<string> =>
  ignoreCase === 'true' ? ['B/', 'B/f=f2\n', 'top=t\n'] : ['top=t\n'];

describe.skipIf(!GIT_AVAILABLE)('sequencer sparse cone writes interop', () => {
  let pair: PeerPair;
  const extraDirs: string[] = [];

  beforeEach(async () => {
    pair = await makePeerPair('sequencer-sparse');
    initBothRepos(pair.peer, pair.ours);
    for (const dir of [pair.peer, pair.ours]) {
      runGit(['-C', dir, 'config', 'user.name', 'Ada']);
      runGit(['-C', dir, 'config', 'user.email', 'ada@example.com']);
    }
  });

  afterEach(async () => {
    await pair.dispose();
    for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  describe('Given local work in both twins', () => {
    describe('When a merge would change a path that holds local work', () => {
      const refusedRow = async ({
        seed,
        prepare,
        occupy,
        localWork,
        gitArgs,
        operation,
      }: RefusedRow) => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          seedTwin(dir, 'false', seed);
          prepare(dir);
          occupy(dir);
        }
        const work = localWorkAt(pair.peer);

        // Act
        const git = gitExitOf(pair.peer, gitArgs);
        const run = await runTsgit(pair.ours, operation);

        // Assert
        expect(git.exitCode).not.toBe(0);
        expect(runGit(['-C', pair.peer, 'ls-files', '-u'])).toBe('');
        expect(run.outcome).toEqual({ kind: 'error', code: 'WORKING_TREE_DIRTY' });
        expect(tagged(pair.ours)).toBe(tagged(pair.peer));
        const left = listing(pair.peer);
        expect(work.every((line) => left.includes(line)) ? 'kept' : 'lost').toBe(localWork);
        expect(listing(pair.ours)).toEqual(left);
        expect(stopState(pair.ours)).toEqual(stopState(pair.peer));
      };

      it.skipIf(!GIT_AVAILABLE).each(REFUSED_ROWS.filter((row) => !row.skipOnWindows))(
        'Then $id is refused and leaves the same index tags and work tree as git',
        refusedRow,
        ROW_TIMEOUT,
      );

      it
        .skipIf(!GIT_AVAILABLE || process.platform === 'win32')
        .each(REFUSED_ROWS.filter((row) => row.skipOnWindows))(
        'Then $id is refused and leaves the same index tags and work tree as git',
        refusedRow,
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['false', 'true'] as const)(
    'Given core.ignorecase=%s in both twins',
    (ignoreCase) => {
      describe('When a cone-mode operation brings in a differently cased cone directory', () => {
        it.skipIf(!GIT_AVAILABLE).each(CASE_ROWS)(
          'Then $id leaves the same index tags and work tree as git',
          async ({ gitArgs, operation }) => {
            // Arrange
            for (const dir of [pair.peer, pair.ours]) {
              seedTwin(dir, ignoreCase, CASE_SEED);
              enableSparse(dir, { cone: true });
            }

            // Act
            const git = gitExitOf(pair.peer, gitArgs);
            const run = await runTsgit(pair.ours, operation);

            // Assert
            expect(git.exitCode).toBe(0);
            expect(run.outcome).toEqual({ kind: 'ok' });
            expect(tagged(pair.ours)).toBe(tagged(pair.peer));
            expect(listing(pair.ours)).toEqual(listing(pair.peer));
            expect(listing(pair.ours)).toEqual(expectedCaseListing(ignoreCase));
            expect(leftWarnings(run.warnings)).toEqual(leftWarning(git.stderr));
          },
        );
      });

      describe('When checkout switches over an out-of-pattern file that is present', () => {
        const checkoutMoverRow = async ({
          seed,
          edit,
          expectedListing,
          expectedWarning,
        }: MoverRow) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            seedTwin(dir, ignoreCase, seed);
            enableSparse(dir, { cone: true });
            presentMover(dir);
            edit(dir);
          }

          // Act
          const git = gitExitOf(pair.peer, ['checkout', '-q', 'other']);
          const run = await runTsgit(pair.ours, (repo) => repo.checkout({ rev: 'other' }));

          // Assert
          expect(git.exitCode).toBe(0);
          expect(run.outcome).toEqual({ kind: 'ok' });
          expect(tagged(pair.ours)).toBe(tagged(pair.peer));
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
          expect(listing(pair.ours)).toEqual(expectedListing);
          expect(leftWarnings(run.warnings)).toEqual(
            expectedWarning === undefined ? [] : [expectedWarning],
          );
          expect(leftWarning(git.stderr)).toHaveLength(expectedWarning === undefined ? 0 : 1);
          expect(git.stderr.includes(`warning: ${expectedWarning}\n`)).toBe(
            expectedWarning !== undefined,
          );
        };

        it.skipIf(!GIT_AVAILABLE).each(MOVER_ROWS.filter((row) => !row.posixOnly))(
          'Then $id leaves the same index tags, work tree and warning as git',
          checkoutMoverRow,
        );

        it
          .skipIf(!GIT_AVAILABLE || process.platform === 'win32')
          .each(MOVER_ROWS.filter((row) => row.posixOnly))(
          'Then $id leaves the same index tags, work tree and warning as git',
          checkoutMoverRow,
        );
      });

      describe('When stash apply brings back a change to an out-of-pattern path', () => {
        it.skipIf(!GIT_AVAILABLE).each(STASH_ROWS)(
          'Then $id leaves the same index tags, work tree and outcome as git',
          async ({ stashed, afterSparse, gitExit, outcome, expectedListing, tagsOf = tagged }) => {
            // Arrange
            for (const dir of [pair.peer, pair.ours]) {
              seedTwin(dir, ignoreCase, BASE_SEED);
              stashed(dir);
              runGit(['-C', dir, 'stash', 'push', '-q'], { env: COMMIT_ENV });
              enableSparse(dir, { cone: true });
              afterSparse(dir);
            }

            // Act
            const git = gitExitOf(pair.peer, ['stash', 'apply', '-q']);
            const run = await runTsgit(pair.ours, (repo) => repo.stash.apply());

            // Assert
            expect(git.exitCode).toBe(gitExit);
            expect(run.outcome).toEqual(outcome);
            expect(tagsOf(pair.ours)).toBe(tagsOf(pair.peer));
            expect(listing(pair.ours)).toEqual(listing(pair.peer));
            expect(listing(pair.ours)).toEqual(expectedListing);
          },
        );
      });

      describe('When a sequencer or stash replay brings changes outside the cone', () => {
        const cleanReplayRow = async ({
          seed,
          cone,
          prepare,
          afterSparse,
          target,
          gitArgs,
          operation,
          skipped,
          fileKept,
        }: ReplayRow) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            extraDirs.push(`${dir}-wt`);
            seedTwin(dir, ignoreCase, seed);
            prepare(dir);
            if (cone !== undefined) enableSparse(dir, { cone });
            afterSparse(dir);
          }

          // Act
          const git = gitExitOf(target(pair.peer), gitArgs);
          const run = await runTsgit(target(pair.ours), operation);

          // Assert
          expect(git.exitCode).toBe(0);
          expect(run.outcome).toEqual({ kind: 'ok' });
          expect(tagged(target(pair.ours))).toBe(tagged(target(pair.peer)));
          expect(listing(target(pair.ours))).toEqual(listing(target(pair.peer)));
          expect(stopState(target(pair.ours))).toEqual(stopState(target(pair.peer)));
          if (skipped !== undefined) expect(skippedPaths(target(pair.peer))).toEqual(skipped);
          if (fileKept !== undefined) {
            const kept = listing(pair.peer).some((line) => line.startsWith('a/f='));
            expect(kept).toBe(fileKept);
          }
          const warned = leftWarnings(run.warnings);
          expect(warned).toHaveLength(leftWarning(git.stderr).length);
          for (const warning of warned) expect(git.stderr).toContain(`warning: ${warning}\n`);
        };

        const rows = rowsUnder(ignoreCase, REPLAY_ROWS, HIDDEN_REPLAY_ROWS);

        it.skipIf(!GIT_AVAILABLE).each(rows.filter((row) => !row.posixOnly))(
          'Then $id leaves the same index tags, work tree and warning as git',
          cleanReplayRow,
          ROW_TIMEOUT,
        );

        it
          .skipIf(!GIT_AVAILABLE || process.platform === 'win32')
          .each(rows.filter((row) => row.posixOnly))(
          'Then $id leaves the same index tags, work tree and warning as git',
          cleanReplayRow,
          ROW_TIMEOUT,
        );
      });

      describe('When a replay stops on a conflict with changes outside the cone', () => {
        const conflictRow = async ({
          seed,
          prepare,
          hide,
          afterSparse,
          gitArgs,
          operation,
          listed,
          editKept,
          directoryKept,
          behind,
        }: ConflictRow) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            extraDirs.push(behindOf(dir));
            seedTwin(dir, ignoreCase, seed);
            prepare(dir);
            hide(dir);
            afterSparse(dir);
          }

          // Act
          const git = gitExitOf(pair.peer, gitArgs);
          const run = await runTsgit(pair.ours, operation);

          // Assert
          expect(git.exitCode).toBe(1);
          expect(run.outcome).toEqual({ kind: 'ok' });
          expect(tagged(pair.ours)).toBe(tagged(pair.peer));
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
          expect(stopState(pair.ours)).toEqual(stopState(pair.peer));
          if (listed !== undefined) expect(listing(pair.peer)).toEqual(listed);
          if (editKept !== undefined) {
            expect(listing(pair.peer).some((line) => line.endsWith('=edited\n'))).toBe(editKept);
          }
          if (directoryKept !== undefined) {
            expect(listing(pair.peer).includes('a/f/')).toBe(directoryKept);
          }
          if (behind !== undefined) {
            expect(listing(behindOf(pair.peer))).toEqual(behind);
            expect(listing(behindOf(pair.ours))).toEqual(behind);
          }
          const warned = leftWarnings(run.warnings);
          expect(warned).toHaveLength(leftWarning(git.stderr).length);
          for (const warning of warned) expect(git.stderr).toContain(`warning: ${warning}\n`);
          expect(warnsGitlinkRmdir(run.warnings)).toBe(warnsGitlinkRmdir(git.stderr.split('\n')));
        };

        const rows = rowsUnder(ignoreCase, CONFLICT_ROWS, HIDDEN_CONFLICT_ROWS);

        it.skipIf(!GIT_AVAILABLE).each(rows.filter((row) => !row.skipOnWindows))(
          'Then $id leaves the same index tags and work tree as git',
          conflictRow,
          ROW_TIMEOUT,
        );

        it
          .skipIf(!GIT_AVAILABLE || process.platform === 'win32')
          .each(rows.filter((row) => row.skipOnWindows))(
          'Then $id leaves the same index tags and work tree as git',
          conflictRow,
          ROW_TIMEOUT,
        );
      });

      describe('When pull fast-forwards onto a differently cased cone directory', () => {
        it(
          'Then case-pull leaves the same index tags and work tree as git',
          async () => {
            // Arrange
            const originRoot = mkdtempSync(
              join(os.tmpdir(), 'tsgit-interop-sequencer-sparse-origin-'),
            );
            extraDirs.push(originRoot);
            const originPath = join(originRoot, 'origin.git');
            runGit(['init', '-q', '--bare', '-b', 'main', originPath]);
            for (const dir of [pair.peer, pair.ours]) {
              seedTwin(dir, ignoreCase, CASE_SEED);
              enableSparse(dir, { cone: true });
            }
            runGit(['-C', pair.peer, 'push', '-q', originPath, 'refs/heads/other:refs/heads/main']);
            runGit(['-C', pair.peer, 'remote', 'add', 'origin', originPath]);
            runGit(['-C', pair.ours, 'remote', 'add', 'origin', ORIGIN_URL]);
            const warnings: string[] = [];
            const ctx = {
              ...createTrackedNodeContext({ workDir: pair.ours }),
              transport: backendTransport(originRoot),
              logger: { warn: (message: string) => warnings.push(message) },
            };

            // Act
            const git = gitExitOf(pair.peer, ['pull', '-q', 'origin', 'main']);
            const outcome = await outcomeOf(() => pull(ctx, { remote: 'origin', ref: 'main' }));

            // Assert
            expect(git.exitCode).toBe(0);
            expect(outcome).toEqual({ kind: 'ok' });
            expect(tagged(pair.ours)).toBe(tagged(pair.peer));
            expect(listing(pair.ours)).toEqual(listing(pair.peer));
            expect(listing(pair.ours)).toEqual(expectedCaseListing(ignoreCase));
            expect(leftWarnings(warnings)).toEqual(leftWarning(git.stderr));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});
