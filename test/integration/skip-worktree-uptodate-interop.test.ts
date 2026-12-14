/**
 * Cross-tool interop — `reset --hard` and `checkout -f` over an entry carrying the skip-worktree
 * or assume-unchanged flag. The flag stops the index from looking at the file, but a rewrite of
 * that entry looks again: any drift between the file and its recorded stat refuses the command,
 * naming the first such path, and leaves every byte of state alone.
 *
 * @proves
 *   surface:        reset
 *   bucket:         cross-tool-interop
 *   unique:         reset --hard and checkout -f refuse a flagged entry that is not up to date as git does
 *   interopSurface: reset
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/index.js';
import { checkout } from '../../src/application/commands/checkout.js';
import { reset } from '../../src/application/commands/reset.js';
import { TsgitError, type TsgitErrorData } from '../../src/domain/error.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import {
  absent,
  chmodRoundTrip,
  chmodTo,
  copyRename,
  createTwinFactory,
  edit,
  editKeepingMtime,
  type Flag,
  fileInPlaceOf,
  flagPaths,
  gitIn,
  type Mutation,
  makeRacy,
  rewriteSame,
  type Snapshot,
  seedB,
  sequence,
  settleNonRacy,
  snapshot,
  type TwinFactory,
  tickSecond,
  toDirectory,
  toSymlink,
  touch,
  tryGitIn,
  untrackedFile,
} from './skip-worktree-uptodate-fixtures.js';

type Command = 'reset --hard' | 'checkout -f';

interface Row {
  readonly id: string;
  readonly label: string;
  readonly flag: Flag;
  readonly paths: ReadonlyArray<string>;
  readonly mutate: Mutation;
  readonly targets: ReadonlyArray<string>;
  readonly gitRefuses: boolean;
  readonly commands?: ReadonlyArray<Command>;
  readonly config?: Readonly<Record<string, string>>;
  readonly sparse?: ReadonlyArray<string>;
  readonly tick?: boolean;
}

const BOTH: ReadonlyArray<Command> = ['reset --hard', 'checkout -f'];
const RESET_ONLY: ReadonlyArray<Command> = ['reset --hard'];
const FLAGGED = ['f', 's/a'];
const INSIDE = ['/f', '/g', '/s/'];
const OUTSIDE = ['/g', '/s/'];
const EXPECT_FILES = { 'sparse.expectFilesOutsideOfPatterns': 'true' };

const skipRow = (
  id: string,
  label: string,
  mutate: Mutation,
  targets: ReadonlyArray<string>,
  gitRefuses: boolean,
  rest: Partial<Row> = {},
): Row => ({
  id,
  label,
  flag: 'skip-worktree',
  paths: FLAGGED,
  mutate,
  targets,
  gitRefuses,
  commands: BOTH,
  ...rest,
});

const A_ROWS: ReadonlyArray<Row> = [
  skipRow('A1', 'f edited', edit('f'), ['t1', 't2'], true),
  skipRow('A2', 'f touched only', touch('f'), ['t1', 't2'], true),
  skipRow('A3', 'f rewritten with the same bytes', rewriteSame('f'), ['t1', 't2'], true),
  skipRow('A4', 'f a directory', toDirectory('f'), ['t1', 't2'], true),
  skipRow('A5', 'f a symlink', toSymlink('f', 'g'), ['t1', 't2'], true),
  skipRow('A6', 'f absent', absent('f'), ['t1', 't2'], false),
  skipRow('A7', 'f and s/a clean', edit(), ['t1', 't2'], false),
  skipRow('A8', 'f clean and s/a edited', edit('s/a'), ['t1'], true),
  skipRow('A9', 's replaced by a file', fileInPlaceOf('s'), ['t1'], true),
  skipRow('A10', 'f edited and kept by the target', edit('f'), ['t3'], false),
];

const B_ROWS: ReadonlyArray<Row> = [
  skipRow(
    'B1',
    'racy entry with a same-size edit',
    sequence(editKeepingMtime('f'), (repo) => makeRacy(repo, 'f')),
    ['t1'],
    true,
    {
      commands: RESET_ONLY,
      config: { 'core.trustctime': 'false' },
    },
  ),
  skipRow('B2', 'racy entry untouched', (repo) => makeRacy(repo, 'f'), ['t1'], false, {
    commands: RESET_ONLY,
  }),
  skipRow('B3', 'ctime moved only', chmodRoundTrip('f'), ['t1'], true, {
    commands: RESET_ONLY,
    tick: true,
  }),
  skipRow('B4', 'ctime moved only, trustctime off', chmodRoundTrip('f'), ['t1'], false, {
    commands: RESET_ONLY,
    config: { 'core.trustctime': 'false' },
  }),
  skipRow('B5', 'inode moved only', copyRename('f'), ['t1'], true, { commands: RESET_ONLY }),
  skipRow('B6', 'inode moved only, checkStat minimal', copyRename('f'), ['t1'], false, {
    commands: RESET_ONLY,
    config: { 'core.checkStat': 'minimal' },
  }),
  skipRow('B7', 'f made executable', chmodTo('f', 0o755), ['t1'], true, {
    commands: RESET_ONLY,
  }),
  skipRow('B8', 'f made executable, fileMode off', chmodTo('f', 0o755), ['t1'], true, {
    commands: RESET_ONLY,
    config: { 'core.fileMode': 'false' },
    tick: true,
  }),
  skipRow(
    'B9',
    'f made executable, fileMode and trustctime off',
    chmodTo('f', 0o755),
    ['t1'],
    false,
    {
      commands: RESET_ONLY,
      config: { 'core.fileMode': 'false', 'core.trustctime': 'false' },
      tick: true,
    },
  ),
];

const C_ROWS: ReadonlyArray<Row> = [
  skipRow('C1', 'f, s/a and z edited', edit('f', 's/a', 'z'), ['t1'], true, {
    paths: ['f', 's/a', 'z'],
  }),
  skipRow(
    'C3p',
    'f edited and an untracked n',
    sequence(edit('f'), untrackedFile('n', 'mine\n')),
    ['t4'],
    true,
    {
      commands: RESET_ONLY,
    },
  ),
];

const assumeRow = (
  id: string,
  label: string,
  mutate: Mutation,
  commands: ReadonlyArray<Command>,
): Row => ({
  id,
  label,
  flag: 'assume-unchanged',
  paths: ['f'],
  mutate,
  targets: ['t1'],
  gitRefuses: true,
  commands,
});

const D_ROWS: ReadonlyArray<Row> = [
  assumeRow('D1', 'f assume-unchanged and edited', edit('f'), BOTH),
  assumeRow(
    'D2',
    'f assume-unchanged and rewritten with the same bytes',
    rewriteSame('f'),
    RESET_ONLY,
  ),
];

const sparseRow = (id: string, label: string, rest: Partial<Row>): Row => ({
  id,
  label,
  flag: 'skip-worktree',
  paths: [],
  mutate: edit('f'),
  targets: ['t1'],
  gitRefuses: false,
  commands: BOTH,
  ...rest,
});

const E_ROWS: ReadonlyArray<Row> = [
  sparseRow('E1', 'sparse checkout with f inside, edited', {
    sparse: INSIDE,
    targets: ['t1', 't2'],
  }),
  sparseRow('E2', 'sparse checkout with f outside, edited', {
    sparse: OUTSIDE,
    targets: ['t1', 't2'],
  }),
  sparseRow('E3', 'sparse checkout with f outside, files expected there', {
    sparse: OUTSIDE,
    config: EXPECT_FILES,
  }),
  sparseRow('E4', 'sparse checkout with f inside, flagged and edited, files expected outside', {
    sparse: INSIDE,
    config: EXPECT_FILES,
    paths: ['f'],
    gitRefuses: true,
  }),
  sparseRow('E5', 'sparse checkout with f inside, flagged and clean, files expected outside', {
    sparse: INSIDE,
    config: EXPECT_FILES,
    paths: ['f'],
    mutate: edit(),
    commands: RESET_ONLY,
  }),
];

interface Case {
  readonly row: Row;
  readonly command: Command;
  readonly target: string;
}

const CASES: ReadonlyArray<Case> = [...A_ROWS, ...B_ROWS, ...C_ROWS, ...D_ROWS, ...E_ROWS].flatMap(
  (row) =>
    (row.commands ?? BOTH).flatMap((command) =>
      row.targets.map((target) => ({ row, command, target })),
    ),
);

const REFUSAL_CODE: Readonly<Record<Command, string>> = {
  'reset --hard': 'WORKING_TREE_DIRTY',
  'checkout -f': 'CHECKOUT_OVERWRITE_DIRTY',
};

const prepared =
  (row: Row) =>
  async (repo: string): Promise<void> => {
    await seedB(repo);
    for (const [key, value] of Object.entries(row.config ?? {})) {
      gitIn(repo, ['config', key, value]);
    }
    await settleNonRacy(repo);
    if (row.sparse !== undefined) {
      gitIn(repo, ['sparse-checkout', 'set', '--no-cone', ...row.sparse]);
    }
    flagPaths(repo, row.flag, row.paths);
    if (row.tick === true) await tickSecond();
    await row.mutate(repo);
  };

const runGitCommand = (repo: string, command: Command, target: string) =>
  tryGitIn(
    repo,
    command === 'reset --hard'
      ? ['reset', '-q', '--hard', target]
      : ['checkout', '-q', '-f', target],
  );

const runTsgitCommand = async (
  repo: string,
  command: Command,
  target: string,
): Promise<TsgitErrorData | undefined> => {
  const ctx = createNodeContext({ workDir: repo });
  try {
    if (command === 'reset --hard') await reset(ctx, { mode: 'hard', rev: target });
    else await checkout(ctx, { rev: target, force: true });
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
};

const NOT_UPTODATE = /^error: Entry '(.*)' not uptodate\. Cannot merge\.$/;

const gitRefusedPath = (stderr: string): string | undefined =>
  NOT_UPTODATE.exec(stderr.split('\n')[0] ?? '')?.[1];

const TWIN_TIMEOUT_MS = 60_000;

interface Outcome {
  readonly gitExit: number;
  readonly gitRefusal: string | undefined;
  readonly tsgitData: TsgitErrorData | undefined;
  readonly gitState: Snapshot;
  readonly tsgitState: Snapshot;
}

const runTwins = async (
  twins: TwinFactory,
  row: Row,
  command: Command,
  target: string,
): Promise<Outcome> => {
  const { gitRepo, tsgitRepo } = await twins.make(prepared(row));
  const gitResult = runGitCommand(gitRepo, command, target);
  const tsgitData = await runTsgitCommand(tsgitRepo, command, target);
  return {
    gitExit: gitResult.exitCode,
    gitRefusal: gitRefusedPath(gitResult.stderr),
    tsgitData,
    gitState: await snapshot(gitRepo),
    tsgitState: await snapshot(tsgitRepo),
  };
};

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'reset --hard and checkout -f over flagged entries',
  () => {
    let twins: TwinFactory;

    beforeAll(async () => {
      twins = await createTwinFactory('tsgit-uptodate-');
    });

    afterAll(async () => {
      await twins.dispose();
    });

    describe.each(CASES)('Given $row.id: $row.label', ({ row, command, target }) => {
      describe(`When git and tsgit run ${command} ${target}`, () => {
        let outcome: Promise<Outcome> | undefined;
        const outcomeOnce = (): Promise<Outcome> => {
          outcome ??= runTwins(twins, row, command, target);
          return outcome;
        };

        it(
          'Then git behaves as the row pins',
          async () => {
            // Arrange
            const sut = outcomeOnce;

            // Act
            const result = await sut();

            // Assert
            expect(result.gitExit !== 0).toBe(row.gitRefuses);
          },
          TWIN_TIMEOUT_MS,
        );

        it(
          'Then tsgit refuses exactly when git does, naming git first path',
          async () => {
            // Arrange
            const sut = outcomeOnce;

            // Act
            const result = await sut();

            // Assert
            expect(result.tsgitData).toEqual(
              row.gitRefuses
                ? { code: REFUSAL_CODE[command], localChanges: [result.gitRefusal], untracked: [] }
                : undefined,
            );
          },
          TWIN_TIMEOUT_MS,
        );

        it(
          'Then the index bits, work tree, HEAD, ORIG_HEAD and stash end identical',
          async () => {
            // Arrange
            const sut = outcomeOnce;

            // Act
            const result = await sut();

            // Assert
            expect(result.tsgitState).toEqual(result.gitState);
          },
          TWIN_TIMEOUT_MS,
        );
      });
    });
  },
);
