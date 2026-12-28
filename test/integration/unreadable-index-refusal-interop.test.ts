/**
 * Cross-tool interop — a command that rewrites the index refuses an index it cannot read, instead
 * of taking it for an empty one: a damaged index is refused as git refuses it, an index form only
 * git reads is refused with the code `status` gives, and neither call leaves a trace.
 *
 * @proves
 *   surface:        add, rm, mv
 *   bucket:         cross-tool-interop
 *   unique:         an index that cannot be read is refused and kept, never replaced
 *   interopSurface: add, rm, mv
 */
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm as removeTree,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { add } from '../../src/application/commands/add.js';
import { mv } from '../../src/application/commands/mv.js';
import { rm } from '../../src/application/commands/rm.js';
import { status } from '../../src/application/commands/status.js';
import { TsgitError } from '../../src/domain/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const PINNED_DATE = '@1700000000 +0000';
const GIT_REFUSAL = 128;
const GIT_USAGE = 129;
const GIT_TOO_SHORT = 'index file smaller than expected';
const TOO_SHORT = 'file is shorter than the hash trailer';
const CHECKSUM_MISMATCH = 'index trailer checksum mismatch';
const VERSION_OFFSET = 4;
const UNKNOWN_VERSION = 5;
const MAX_BYTE = 0xff;

type Files = Readonly<Record<string, string>>;
type Setup = (repo: string) => Promise<void>;
type Run = (ctx: Context) => Promise<unknown>;

/** One command, as git spells it and as the library is called. */
interface Operation {
  readonly args: ReadonlyArray<string>;
  readonly run: Run;
}

const TRACKED: Files = { 'd/x': 'x\n', 'e/z': 'z\n', t: 't\n', '.gitignore': '*.log\n' };
const UNTRACKED: Files = {
  'd/n': 'n\n',
  'x.log': 'l\n',
  '.git/info/attributes': 'd/n filter=mark\n',
};

const indexOf = (repo: string): string => path.join(repo, '.git', 'index');
const lockOf = (repo: string): string => path.join(repo, '.git', 'index.lock');
const markOf = (repo: string): string => path.join(repo, '.git', 'filter-ran');

const writeFiles = async (repo: string, files: Files): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), body);
  }
};

const commitAll = (repo: string): void => {
  runGit(['-C', repo, 'add', '-A']);
  runGit(['-C', repo, 'commit', '-qm', 'c'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: PINNED_DATE, GIT_COMMITTER_DATE: PINNED_DATE },
  });
};

/** Three tracked files, and beside them an untracked one whose clean filter leaves a mark. */
const seed: Setup = async (repo) => {
  runGit(['init', '-q', '-b', 'main', repo]);
  await writeFiles(repo, TRACKED);
  commitAll(repo);
  await writeFiles(repo, UNTRACKED);
  await symlink('e', path.join(repo, 'link'));
  runGit(['-C', repo, 'config', 'filter.mark.clean', 'echo run >> .git/filter-ran; cat']);
};

const withGit =
  (...commands: ReadonlyArray<ReadonlyArray<string>>): Setup =>
  async (repo) => {
    for (const command of commands) runGit(['-C', repo, ...command]);
  };

const withIndexBytes =
  (bytesFrom: (current: Buffer) => string | Uint8Array): Setup =>
  async (repo) =>
    writeFile(indexOf(repo), bytesFrom(await readFile(indexOf(repo))));

const patched = (current: Buffer, offset: number, bytes: ReadonlyArray<number>): Buffer => {
  const copy = Buffer.from(current);
  copy.set(bytes, offset);
  return copy;
};

const moveIndexAway: Setup = (repo) => rename(indexOf(repo), path.join(repo, '.git', 'moved'));
const linkIndexThroughFile: Setup = (repo) => symlink('HEAD/x', indexOf(repo));
const holdLock: Setup = (repo) => writeFile(lockOf(repo), '');
const makeBare: Setup = withGit(['config', 'core.bare', 'true']);

/** Each damaged shape, what git says of it, and the reason of the refusal. */
const DAMAGED = [
  {
    shape: 'an empty file',
    setup: withIndexBytes(() => ''),
    report: GIT_TOO_SHORT,
    reason: TOO_SHORT,
  },
  {
    shape: 'a header cut short',
    setup: withIndexBytes(() => 'DIRC\0'),
    report: GIT_TOO_SHORT,
    reason: TOO_SHORT,
  },
  {
    shape: 'a bad signature',
    setup: withIndexBytes((current) => patched(current, 0, [...Buffer.from('XXXX')])),
    report: 'bad signature 0x58585858',
    reason: CHECKSUM_MISMATCH,
  },
  {
    shape: 'an unknown version',
    setup: withIndexBytes((current) =>
      patched(current, VERSION_OFFSET, [0, 0, 0, UNKNOWN_VERSION]),
    ),
    report: 'bad index version 5',
    reason: CHECKSUM_MISMATCH,
  },
  {
    shape: 'plain text',
    setup: withIndexBytes(() => 'not an index at all, only some text that is long enough\n'),
    report: 'bad signature 0x20746f6e',
    reason: CHECKSUM_MISMATCH,
  },
];
const [EMPTY_FILE] = DAMAGED as [(typeof DAMAGED)[number]];

const FORMS_GIT_READS = [
  {
    shape: 'the many-files form',
    setup: withGit(['config', 'feature.manyFiles', 'true'], ['update-index', '--force-write']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'no trailer hash',
    setup: withGit(['config', 'index.skipHash', 'true'], ['update-index', '--force-write']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'version 4',
    setup: withGit(['update-index', '--index-version', '4']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'a sparse index',
    setup: withGit(['sparse-checkout', 'set', '--cone', '--sparse-index', 'd']),
    code: 'INVALID_INDEX_ENTRY',
  },
  {
    // The complement always differs from the byte it replaces.
    shape: 'a wrong trailer hash',
    setup: withIndexBytes((current) =>
      patched(current, current.length - 1, [MAX_BYTE - (current.at(-1) as number)]),
    ),
    code: 'INVALID_INDEX_HEADER',
  },
];

const ADD_OPERATIONS: ReadonlyArray<Operation> = [
  { args: ['add', 'd/n'], run: (ctx) => add(ctx, ['d/n']) },
  { args: ['add', '-f', 'd/n'], run: (ctx) => add(ctx, ['d/n'], { force: true }) },
  { args: ['add', '-A'], run: (ctx) => add(ctx, [], { all: true }) },
  { args: ['add', 'd/*'], run: (ctx) => add(ctx, ['d/*']) },
  { args: ['add', '--renormalize', '.'], run: (ctx) => add(ctx, ['.'], { renormalize: true }) },
];

const RM_OPERATIONS: ReadonlyArray<Operation> = [
  { args: ['rm', 't'], run: (ctx) => rm(ctx, ['t']) },
  { args: ['rm', '--cached', 't'], run: (ctx) => rm(ctx, ['t'], { cached: true }) },
];

const STATUS: Operation = { args: ['status'], run: status };

const MV_OPERATIONS: ReadonlyArray<Operation> = [
  { args: ['mv', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u') },
  { args: ['mv', '-n', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u', { dryRun: true }) },
  { args: ['mv', '-k', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u', { skipErrors: true }) },
  {
    args: ['mv', '-n', '-k', 't', 'u'],
    run: (ctx) => mv(ctx, ['t'], 'u', { dryRun: true, skipErrors: true }),
  },
];

const OPERATIONS: ReadonlyArray<Operation> = [
  ...ADD_OPERATIONS,
  ...RM_OPERATIONS,
  ...MV_OPERATIONS,
];

/** Over a link through a file, git's lock follows the link and fails first; `status` reads. */
const THROUGH_A_FILE = [
  ...OPERATIONS.map((operation) => ({
    ...operation,
    report: "index.lock': Not a directory",
  })),
  { ...STATUS, report: '.git/index: index file open failed' },
];

/** What each tool reports when a second fault stands beside the index. */
interface Verdict {
  readonly report: string;
  readonly refusal: Readonly<Record<string, unknown>>;
}

/** A second fault: the call that carries it, what else sets it up, and the refusal that wins. */
interface SecondFault extends Operation {
  readonly fault: string;
  readonly setup?: Setup;
  readonly wins: Verdict;
  readonly exitCode?: number;
}

const INDEX: Verdict = {
  report: GIT_TOO_SHORT,
  refusal: { code: 'INVALID_INDEX_HEADER', reason: TOO_SHORT },
};
const LOCK: Verdict = {
  report: 'index.lock',
  refusal: { code: 'RESOURCE_LOCKED', resource: 'index' },
};
const OUTSIDE: Verdict = {
  report: "'../x' is outside repository",
  refusal: { code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' },
};
const EMPTY_STRING: Verdict = {
  report: 'empty string is not a valid pathspec',
  refusal: { code: 'EMPTY_PATHSPEC' },
};
const BEYOND_LINK: Verdict = {
  report: "'link/z' is beyond a symbolic link",
  refusal: { code: 'PATHSPEC_BEYOND_SYMLINK', path: 'link/z' },
};
const NO_WORK_TREE: Verdict = {
  report: 'must be run in a work tree',
  refusal: { code: 'WORK_TREE_REQUIRED' },
};

const adding = (...paths: ReadonlyArray<string>): Operation => ({
  args: ['add', '--', ...paths],
  run: (ctx) => add(ctx, paths),
});
const renormalizing = (...paths: ReadonlyArray<string>): Operation => ({
  args: ['add', '--renormalize', '--', ...paths],
  run: (ctx) => add(ctx, paths, { renormalize: true }),
});
const ADDING_ALL: Operation = { args: ['add', '-A'], run: (ctx) => add(ctx, [], { all: true }) };

const ADD_FAULTS: ReadonlyArray<SecondFault> = [
  { fault: 'an empty string', ...adding(''), wins: EMPTY_STRING },
  { fault: 'a path outside', ...adding('../x'), wins: OUTSIDE },
  { fault: 'a path beyond a link', ...adding('link/z'), wins: BEYOND_LINK },
  {
    fault: 'no path',
    ...adding(),
    wins: { report: 'Nothing specified, nothing added.', refusal: { code: 'EMPTY_PATHSPEC' } },
    exitCode: 0,
  },
  { fault: 'an unmatched path', ...adding('nope'), wins: INDEX },
  { fault: 'an unmatched wildcard', ...adding('*.nope'), wins: INDEX },
  { fault: 'an ignored path', ...adding('x.log'), wins: INDEX },
  {
    fault: 'a bad core.autocrlf',
    ...adding('d/n'),
    setup: withGit(['config', 'core.autocrlf', 'nonsense']),
    wins: {
      report: "bad boolean config value 'nonsense' for 'core.autocrlf'",
      refusal: { code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'core.autocrlf', value: 'nonsense' },
    },
  },
  { fault: 'a held lock', ...adding('d/n'), setup: holdLock, wins: LOCK },
  { fault: 'a held lock and a path outside', ...adding('../x'), setup: holdLock, wins: LOCK },
  { fault: 'a held lock', ...ADDING_ALL, setup: holdLock, wins: LOCK },
  { fault: 'no work tree', ...adding('d/n'), setup: makeBare, wins: NO_WORK_TREE },
  { fault: 'no work tree', ...ADDING_ALL, setup: makeBare, wins: NO_WORK_TREE },
  { fault: 'an empty string', ...renormalizing(''), wins: EMPTY_STRING },
  { fault: 'a path outside', ...renormalizing('../x'), wins: OUTSIDE },
  { fault: 'a path beyond a link', ...renormalizing('link/z'), wins: BEYOND_LINK },
  { fault: 'an unmatched path', ...renormalizing('nope'), wins: INDEX },
  { fault: 'a held lock', ...renormalizing('.'), setup: holdLock, wins: LOCK },
];

const removing = (...paths: ReadonlyArray<string>): Operation => ({
  args: ['rm', '--', ...paths],
  run: (ctx) => rm(ctx, paths),
});

const RM_FAULTS: ReadonlyArray<SecondFault> = [
  {
    fault: 'no path',
    ...removing(),
    wins: { report: 'No pathspec was given', refusal: { code: 'EMPTY_PATHSPEC' } },
  },
  { fault: 'an empty string', ...removing(''), wins: EMPTY_STRING },
  { fault: 'a path outside', ...removing('../x'), wins: OUTSIDE },
  { fault: 'an unmatched path', ...removing('nope'), wins: INDEX },
  { fault: 'a path beyond a link', ...removing('link/z'), wins: INDEX },
  { fault: 'a directory without -r', ...removing('d'), wins: INDEX },
  { fault: 'a held lock', ...removing('t'), setup: holdLock, wins: LOCK },
  { fault: 'a held lock and a path outside', ...removing('../x'), setup: holdLock, wins: OUTSIDE },
  { fault: 'no work tree', ...removing('t'), setup: makeBare, wins: NO_WORK_TREE },
];

const moving = (sources: ReadonlyArray<string>, destination: string): Operation => ({
  args: ['mv', '--', ...sources, destination],
  run: (ctx) => mv(ctx, sources, destination),
});
const movingOrSkipping = (sources: ReadonlyArray<string>, destination: string): Operation => ({
  args: ['mv', '-k', '--', ...sources, destination],
  run: (ctx) => mv(ctx, sources, destination, { skipErrors: true }),
});

const MV_FAULTS: ReadonlyArray<SecondFault> = [
  { fault: 'a missing source', ...moving(['nope'], 'u'), wins: INDEX },
  { fault: 'an untracked source', ...moving(['d/n'], 'u'), wins: INDEX },
  { fault: 'a source beyond a link', ...moving(['link/z'], 'u'), wins: INDEX },
  { fault: 'an existing destination', ...moving(['t'], 'e/z'), wins: INDEX },
  { fault: 'a destination beyond a link', ...moving(['t'], 'link/u'), wins: INDEX },
  { fault: 'a source moved to itself', ...moving(['t'], 't'), wins: INDEX },
  { fault: 'several sources to a file', ...moving(['t', 'e/z'], 'u'), wins: INDEX },
  { fault: 'a missing destination directory', ...moving(['t'], 'none/'), wins: INDEX },
  { fault: 'a skipped missing source', ...movingOrSkipping(['nope'], 'u'), wins: INDEX },
  { fault: 'a source outside', ...moving(['../x'], 'u'), wins: INDEX },
  { fault: 'a destination outside', ...moving(['t'], '../u'), wins: INDEX },
  { fault: 'an empty source', ...moving([''], 'u'), wins: INDEX },
  { fault: 'an empty destination', ...moving(['t'], ''), wins: INDEX },
  { fault: 'overlapping sources', ...moving(['d', 'd/x'], 'e'), wins: INDEX },
  { fault: 'a source outside with -k', ...movingOrSkipping(['../x'], 'u'), wins: INDEX },
  { fault: 'a held lock', ...moving(['t'], 'u'), setup: holdLock, wins: LOCK },
  { fault: 'no work tree', ...moving(['t'], 'u'), setup: makeBare, wins: NO_WORK_TREE },
  {
    fault: 'a held lock and a source outside',
    ...moving(['../x'], 'u'),
    setup: holdLock,
    wins: LOCK,
  },
  {
    fault: 'a held lock and no source',
    ...moving([], 'u'),
    setup: holdLock,
    wins: { report: 'usage: git mv', refusal: { code: 'EMPTY_PATHSPEC' } },
    exitCode: GIT_USAGE,
  },
];

const SECOND_FAULTS: ReadonlyArray<SecondFault> = [...ADD_FAULTS, ...RM_FAULTS, ...MV_FAULTS];

const UNTRACKED_WITHOUT_INDEX = [
  {
    ...removing('t'),
    report: "pathspec 't' did not match any files",
    refusal: { code: 'PATHSPEC_NO_MATCH', pattern: 't' },
  },
  {
    ...moving(['t'], 'u'),
    report: 'not under version control, source=t, destination=u',
    refusal: { code: 'MV_SOURCE_NOT_TRACKED', source: 't', destination: 'u' },
  },
];

const looseObjectCount = async (repo: string): Promise<number> => {
  const objects = path.join(repo, '.git', 'objects');
  const fanoutDirs = (await readdir(objects)).filter((name) => /^[0-9a-f]{2}$/.test(name));
  const counts = await Promise.all(
    fanoutDirs.map(async (fanout) => (await readdir(path.join(objects, fanout))).length),
  );
  return counts.reduce((sum, count) => sum + count, 0);
};

/** The bytes of a file, or the reason it has none: absent and a directory are states to compare. */
const contentOf = (file: string): Promise<string> =>
  readFile(file).then(
    (bytes) => bytes.toString('hex'),
    (error: NodeJS.ErrnoException) => String(error.code),
  );

const workTreeOf = async (repo: string): Promise<ReadonlyArray<string>> =>
  (await readdir(repo, { recursive: true }))
    .filter((name) => name !== '.git' && !name.startsWith(`.git${path.sep}`))
    .sort();

const snapshotOf = async (repo: string) => ({
  index: await contentOf(indexOf(repo)),
  loose: await looseObjectCount(repo),
  workTree: await workTreeOf(repo),
  mark: await contentOf(markOf(repo)),
  lock: await contentOf(lockOf(repo)),
});

const onRepository = async (repo: string, run: Run): Promise<void> => {
  const repository = await openRepository({ cwd: repo });
  try {
    await run(repository.ctx);
  } finally {
    await repository.dispose();
  }
};

/** The data of the refusal, or `undefined` when the call returns. */
const refusalOf = async (repo: string, run: Run) => {
  try {
    await onRepository(repo, run);
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
};

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'commands over an index that cannot be read',
  () => {
    let root = '';
    let counter = 0;

    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-unreadable-index-')));
      await seed(path.join(root, 'seed'));
    });

    afterAll(async () => {
      await removeTree(root, { recursive: true, force: true });
    });

    /** Two copies of the seed, each changed by every setup in turn. */
    const twins = async (...setups: ReadonlyArray<Setup>) => {
      counter += 1;
      const gitRepo = path.join(root, `git-${counter}`);
      const tsgitRepo = path.join(root, `tsgit-${counter}`);
      for (const repo of [gitRepo, tsgitRepo]) {
        await cp(path.join(root, 'seed'), repo, { recursive: true, verbatimSymlinks: true });
        for (const setup of setups) await setup(repo);
      }
      return { gitRepo, tsgitRepo };
    };

    describe.each(DAMAGED)('Given an index holding $shape', ({ setup, report, reason }) => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both refuse at the read and leave no trace', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(setup);
          const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(gitRun.stderr).toContain(report);
          expect(refusal).toEqual({ code: 'INVALID_INDEX_HEADER', reason });
          expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
        });
      });
    });

    describe.each(FORMS_GIT_READS)('Given an index holding $shape', ({ setup, code }) => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then git does the work, and tsgit refuses as status does and keeps the index', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(setup);
          const before = await snapshotOf(tsgitRepo);
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(refusal?.code).toBe(code);
          expect(refusal).toEqual(await refusalOf(tsgitRepo, status));
          expect(await snapshotOf(tsgitRepo)).toEqual(before);
          expect(
            runGit(['-C', tsgitRepo, 'diff', '--no-ext-diff', '--cached', '--name-status', 'HEAD']),
          ).toBe('');
        });
      });
    });

    describe.each(SECOND_FAULTS)(
      'Given an empty index file and $fault',
      ({ args, run, setup, wins, exitCode }) => {
        describe(`When git and tsgit run ${JSON.stringify(args)}`, () => {
          it('Then both report the same fault and leave no trace', async () => {
            // Arrange
            const setups = setup === undefined ? [] : [setup];
            const { gitRepo, tsgitRepo } = await twins(EMPTY_FILE.setup, ...setups);
            const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
            const sut = run;

            // Act
            const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
            const refusal = await refusalOf(tsgitRepo, sut);

            // Assert
            expect(gitRun.exitCode).toBe(exitCode ?? GIT_REFUSAL);
            expect(gitRun.stderr).toContain(wins.report);
            expect(refusal).toMatchObject(wins.refusal);
            expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
          });
        });
      },
    );

    describe('Given a directory where the index should be', () => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both refuse and leave no trace', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(moveIndexAway, (repo) => mkdir(indexOf(repo)));
          const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(gitRun.stderr).toContain('.git/index: ');
          expect(refusal?.code).toBe('PERMISSION_DENIED');
          expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
        });
      });
    });

    describe('Given an index that is a link to a path through a file', () => {
      describe.each(THROUGH_A_FILE)('When git and tsgit run $args', ({ args, run, report }) => {
        it('Then both refuse and leave no trace', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(moveIndexAway, linkIndexThroughFile);
          const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(gitRun.stderr).toContain(report);
          expect(refusal?.code).toBe('NOT_A_DIRECTORY');
          expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
        });
      });
    });

    describe('Given the first half of an index', () => {
      describe.each(OPERATIONS)('When tsgit runs $args', ({ run }) => {
        it('Then it refuses at the read and leaves no trace', async () => {
          // Arrange
          const { tsgitRepo } = await twins(
            withIndexBytes((current) => current.subarray(0, Math.floor(current.length / 2))),
          );
          const before = await snapshotOf(tsgitRepo);
          const sut = run;

          // Act
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(refusal).toEqual({ code: 'INVALID_INDEX_HEADER', reason: CHECKSUM_MISMATCH });
          expect(await snapshotOf(tsgitRepo)).toEqual(before);
        });
      });
    });

    describe('Given a readable index, a held lock and a source outside', () => {
      describe('When git and tsgit mv it', () => {
        it('Then both report the lock', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(holdLock);
          const { args, run } = moving(['../x'], 'u');
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(gitRun.stderr).toContain(LOCK.report);
          expect(refusal).toMatchObject(LOCK.refusal);
        });
      });
    });

    describe('Given no index', () => {
      describe.each(UNTRACKED_WITHOUT_INDEX)(
        'When git and tsgit run $args',
        ({ args, run, report, refusal: expected }) => {
          it('Then both take the path for an untracked one', async () => {
            // Arrange
            const { gitRepo, tsgitRepo } = await twins(moveIndexAway);
            const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
            const sut = run;

            // Act
            const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
            const refusal = await refusalOf(tsgitRepo, sut);

            // Assert
            expect(gitRun.exitCode).toBe(GIT_REFUSAL);
            expect(gitRun.stderr).toContain(report);
            expect(refusal).toMatchObject(expected);
            expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
          });
        },
      );

      describe.each(ADD_OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both stage the same entries and run the same filter', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(moveIndexAway);
          const traceOf = async (repo: string) => ({
            ...(await snapshotOf(repo)),
            index: runGit(['-C', repo, 'ls-files', '-s']),
          });
          const sut = run;

          // Act
          runGit(['-C', gitRepo, ...args]);
          await onRepository(tsgitRepo, sut);

          // Assert
          expect(await traceOf(tsgitRepo)).toEqual(await traceOf(gitRepo));
        });
      });
    });
  },
);
