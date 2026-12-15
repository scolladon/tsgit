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
import { mergeAbort } from '../../src/application/commands/abort-merge.js';
import { checkout } from '../../src/application/commands/checkout.js';
import { mergeRun } from '../../src/application/commands/merge.js';
import { pull } from '../../src/application/commands/pull.js';
import {
  rebaseAbort,
  rebaseContinue,
  rebaseRun,
  rebaseSkip,
} from '../../src/application/commands/rebase.js';
import { reset } from '../../src/application/commands/reset.js';
import { stashApply, stashPush } from '../../src/application/commands/stash.js';
import { TsgitError, type TsgitErrorData } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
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
  type OperationState,
  operationState,
  type Prepare,
  peerRootOf,
  resolveK,
  rewriteSame,
  type Snapshot,
  seedB,
  seedMergeStop,
  seedRebaseMergesStop,
  seedRebaseStop,
  seedRebaseStopOverAddedFile,
  seedSparseMerge,
  seedUp,
  seedUpWithRemote,
  sequence,
  servePeer,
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
  label: string,
  mutate: Mutation,
  targets: ReadonlyArray<string>,
  gitRefuses: boolean,
  rest: Partial<Row> = {},
): Row => ({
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
  skipRow('f edited', edit('f'), ['t1', 't2'], true),
  skipRow('f touched only', touch('f'), ['t1', 't2'], true),
  skipRow('f rewritten with the same bytes', rewriteSame('f'), ['t1', 't2'], true),
  skipRow('f a directory', toDirectory('f'), ['t1', 't2'], true),
  skipRow('f a symlink', toSymlink('f', 'g'), ['t1', 't2'], true),
  skipRow('f absent', absent('f'), ['t1', 't2'], false),
  skipRow('f and s/a clean', edit(), ['t1', 't2'], false),
  skipRow('f clean and s/a edited', edit('s/a'), ['t1'], true),
  skipRow('s replaced by a file', fileInPlaceOf('s'), ['t1'], true),
  skipRow('f edited and kept by the target', edit('f'), ['t3'], false),
];

const B_ROWS: ReadonlyArray<Row> = [
  skipRow(
    'racy entry with a same-size edit',
    sequence(editKeepingMtime('f'), (repo) => makeRacy(repo, 'f')),
    ['t1'],
    true,
    {
      commands: RESET_ONLY,
      config: { 'core.trustctime': 'false' },
    },
  ),
  skipRow('racy entry untouched', (repo) => makeRacy(repo, 'f'), ['t1'], false, {
    commands: RESET_ONLY,
  }),
  skipRow('ctime moved only', chmodRoundTrip('f'), ['t1'], true, {
    commands: RESET_ONLY,
    tick: true,
  }),
  skipRow('ctime moved only, trustctime off', chmodRoundTrip('f'), ['t1'], false, {
    commands: RESET_ONLY,
    config: { 'core.trustctime': 'false' },
  }),
  skipRow('inode moved only', copyRename('f'), ['t1'], true, { commands: RESET_ONLY }),
  skipRow('inode moved only, checkStat minimal', copyRename('f'), ['t1'], false, {
    commands: RESET_ONLY,
    config: { 'core.checkStat': 'minimal' },
  }),
  skipRow('f made executable', chmodTo('f', 0o755), ['t1'], true, {
    commands: RESET_ONLY,
  }),
  skipRow('f made executable, fileMode off', chmodTo('f', 0o755), ['t1'], true, {
    commands: RESET_ONLY,
    config: { 'core.fileMode': 'false' },
    tick: true,
  }),
  skipRow('f made executable, fileMode and trustctime off', chmodTo('f', 0o755), ['t1'], false, {
    commands: RESET_ONLY,
    config: { 'core.fileMode': 'false', 'core.trustctime': 'false' },
    tick: true,
  }),
];

const C_ROWS: ReadonlyArray<Row> = [
  skipRow('f, s/a and z edited', edit('f', 's/a', 'z'), ['t1'], true, {
    paths: ['f', 's/a', 'z'],
  }),
  skipRow(
    'f edited and an untracked n',
    sequence(edit('f'), untrackedFile('n', 'mine\n')),
    ['t4'],
    true,
    {
      commands: RESET_ONLY,
    },
  ),
];

const assumeRow = (label: string, mutate: Mutation, commands: ReadonlyArray<Command>): Row => ({
  label,
  flag: 'assume-unchanged',
  paths: ['f'],
  mutate,
  targets: ['t1'],
  gitRefuses: true,
  commands,
});

const D_ROWS: ReadonlyArray<Row> = [
  assumeRow('f assume-unchanged and edited', edit('f'), BOTH),
  assumeRow('f assume-unchanged and rewritten with the same bytes', rewriteSame('f'), RESET_ONLY),
];

const withoutSkipWorktree =
  (name: string): Mutation =>
  async (repo) => {
    gitIn(repo, ['update-index', '--no-skip-worktree', name]);
  };

const F_ROWS: ReadonlyArray<Row> = [
  {
    label: 'f assume-unchanged without skip-worktree outside the sparse patterns, and edited',
    flag: 'assume-unchanged',
    paths: ['f'],
    mutate: sequence(withoutSkipWorktree('f'), edit('f')),
    targets: ['t1'],
    gitRefuses: true,
    commands: BOTH,
    sparse: ['/*', '!/f'],
  },
];

const sparseRow = (label: string, rest: Partial<Row>): Row => ({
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
  sparseRow('sparse checkout with f inside, edited', {
    sparse: INSIDE,
    targets: ['t1', 't2'],
  }),
  sparseRow('sparse checkout with f outside, edited', {
    sparse: OUTSIDE,
    targets: ['t1', 't2'],
  }),
  sparseRow('sparse checkout with f outside, files expected there', {
    sparse: OUTSIDE,
    config: EXPECT_FILES,
  }),
  sparseRow('sparse checkout with f inside, flagged and edited, files expected outside', {
    sparse: INSIDE,
    config: EXPECT_FILES,
    paths: ['f'],
    gitRefuses: true,
  }),
  sparseRow('sparse checkout with f inside, flagged and clean, files expected outside', {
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

const CASES: ReadonlyArray<Case> = [
  ...A_ROWS,
  ...B_ROWS,
  ...C_ROWS,
  ...D_ROWS,
  ...E_ROWS,
  ...F_ROWS,
].flatMap((row) =>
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

    describe.each(CASES)('Given $row.label', ({ row, command, target }) => {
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

const FILES_OF_UP = ['f', 'k'];

type Compared = 'ids' | 'trees';
type Settling = 'settled' | 'as-seeded';

interface Consumer {
  readonly label: string;
  readonly seed: Prepare;
  readonly before?: Mutation;
  readonly settling?: Settling;
  readonly flag?: Flag;
  readonly paths?: ReadonlyArray<string>;
  readonly mutate?: Mutation;
  readonly git: ReadonlyArray<string>;
  readonly tsgit: (ctx: Context) => Promise<unknown>;
  readonly gitExit: number;
  readonly code?: string;
  readonly refusal?: Refusal;
  readonly refusalData?: (refusal: Refusal) => object;
  readonly remote?: 'peer';
  readonly compared?: Compared;
}

const prepareConsumer =
  (consumer: Consumer) =>
  async (repo: string): Promise<void> => {
    await consumer.seed(repo);
    await consumer.before?.(repo);
    if (consumer.settling === 'as-seeded') return;
    await settleNonRacy(repo);
    flagPaths(repo, consumer.flag ?? 'skip-worktree', consumer.paths ?? FILES_OF_UP);
    await consumer.mutate?.(repo);
  };

interface Refusal {
  readonly localChanges: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
}

const LOCAL_BLOCK = /^error: Your local changes to the following files would be overwritten by /;
const UNTRACKED_BLOCK =
  /^error: (The following untracked working tree files would be overwritten by |Updating the following directories would lose untracked files in them:)/;

const refusalOfStderr = (stderr: string): Refusal => {
  const single = gitRefusedPath(stderr);
  if (single !== undefined) return { localChanges: [single], untracked: [] };
  const groups: Record<'localChanges' | 'untracked', string[]> = {
    localChanges: [],
    untracked: [],
  };
  let current: string[] | undefined;
  for (const line of stderr.split('\n')) {
    if (LOCAL_BLOCK.test(line)) current = groups.localChanges;
    else if (UNTRACKED_BLOCK.test(line)) current = groups.untracked;
    else if (line.startsWith('\t')) current?.push(line.slice(1));
    else current = undefined;
  }
  return groups;
};

interface ConsumerOutcome {
  readonly gitExit: number;
  readonly gitRefusal: Refusal;
  readonly tsgitData: TsgitErrorData | undefined;
  readonly gitState: ConsumerState;
  readonly tsgitState: ConsumerState;
}

interface ConsumerState {
  readonly snapshot: Snapshot;
  readonly operation: OperationState;
}

const consumerStateOf = async (repo: string, compared: Compared): Promise<ConsumerState> => {
  const taken = await snapshot(repo);
  const operation = await operationState(repo);
  if (compared === 'ids') return { snapshot: taken, operation };
  return {
    snapshot: { ...taken, head: '', origHead: '' },
    operation: withRewrittenAsTrees(repo, operation),
  };
};

/** A rewritten commit's id differs between the tools like HEAD's does, so its tree stands in. */
const withRewrittenAsTrees = (repo: string, operation: OperationState): OperationState => {
  const name = 'rebase-merge/rewritten-list';
  const list = operation.files[name] ?? '';
  const pairs = list
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [previous, created] = line.split(' ') as [string, string];
      return `${previous} ${gitIn(repo, ['rev-parse', `${created}^{tree}`]).trim()}\n`;
    });
  return { ...operation, files: { ...operation.files, [name]: pairs.join('') } };
};

const contextOf = (repo: string, remote: Consumer['remote']): Context => {
  const ctx = createNodeContext({ workDir: repo });
  return remote === undefined ? ctx : { ...ctx, transport: backendTransport(peerRootOf(repo)) };
};

const tsgitDataOf = async (
  repo: string,
  act: (ctx: Context) => Promise<unknown>,
  remote: Consumer['remote'],
): Promise<TsgitErrorData | undefined> => {
  try {
    await act(contextOf(repo, remote));
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
};

const runConsumer = async (twins: TwinFactory, consumer: Consumer): Promise<ConsumerOutcome> => {
  const { gitRepo, tsgitRepo } = await twins.make(prepareConsumer(consumer));
  const compared = consumer.compared ?? 'ids';
  const gitResult = tryGitIn(gitRepo, consumer.git);
  if (consumer.remote === 'peer') servePeer(tsgitRepo);
  const tsgitData = await tsgitDataOf(tsgitRepo, consumer.tsgit, consumer.remote);
  return {
    gitExit: gitResult.exitCode,
    gitRefusal: consumer.refusal ?? refusalOfStderr(gitResult.stderr),
    tsgitData,
    gitState: await consumerStateOf(gitRepo, compared),
    tsgitState: await consumerStateOf(tsgitRepo, compared),
  };
};

const withPaths = (refusal: Refusal): object => ({ ...refusal, paths: refusal.localChanges });
const keep = (refusal: Refusal): object => refusal;
const CONTINUE = ['-c', 'core.editor=true', 'rebase', '--continue'];
const staged =
  (name: string): Mutation =>
  async (repo) => {
    await edit(name)(repo);
    gitIn(repo, ['add', name]);
  };
const BOTH_EDITED = edit('f', 'k');
const BOTH_REWRITTEN = sequence(rewriteSame('f'), rewriteSame('k'));
const STASHED: Prepare = async (repo) => {
  await seedUp('fast-forward')(repo);
  await edit('f')(repo);
  gitIn(repo, ['stash', 'push', '-q']);
};

const CONSUMERS: ReadonlyArray<Consumer> = [
  {
    label: 'rebase --abort over flagged edited files',
    seed: seedRebaseStop,
    mutate: BOTH_EDITED,
    git: ['rebase', '--abort'],
    tsgit: rebaseAbort,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'rebase --abort over flagged edited files and an untracked file',
    seed: seedRebaseStop,
    mutate: sequence(BOTH_EDITED, untrackedFile('g', 'mine\n')),
    git: ['rebase', '--abort'],
    tsgit: rebaseAbort,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'rebase --abort deleting a flagged path a directory with an untracked file now occupies',
    seed: seedRebaseStopOverAddedFile,
    paths: ['f'],
    mutate: toDirectory('f'),
    git: ['rebase', '--abort'],
    tsgit: rebaseAbort,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'rebase --skip over flagged edited files',
    seed: seedRebaseStop,
    mutate: BOTH_EDITED,
    git: ['rebase', '--skip'],
    tsgit: rebaseSkip,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'rebase --continue into a reset step over a flagged edited file',
    seed: seedRebaseMergesStop,
    paths: ['f'],
    mutate: sequence(resolveK, edit('f')),
    git: CONTINUE,
    tsgit: rebaseContinue,
    gitExit: 1,
    code: 'WORKING_TREE_DIRTY',
    refusal: { localChanges: ['f'], untracked: [] },
    compared: 'trees',
  },
  {
    label: 'stash push over a flagged staged edited file',
    seed: seedUp('fast-forward'),
    before: staged('f'),
    paths: FILES_OF_UP,
    mutate: edit('f', 'g'),
    git: ['stash', 'push'],
    tsgit: stashPush,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'reset --hard HEAD over a flagged staged edited file',
    seed: seedUp('fast-forward'),
    before: staged('f'),
    mutate: edit('f', 'g'),
    git: ['reset', '-q', '--hard', 'HEAD'],
    tsgit: (ctx) => reset(ctx, { mode: 'hard', rev: 'HEAD' }),
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'merge --abort over flagged edited files',
    seed: seedMergeStop,
    mutate: BOTH_EDITED,
    git: ['merge', '--abort'],
    tsgit: mergeAbort,
    gitExit: 128,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'true merge over flagged edited files',
    seed: seedUp('diverged'),
    mutate: BOTH_EDITED,
    git: ['merge', '-m', 'm', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up', message: 'm' }),
    gitExit: 2,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'true merge over flagged clean files',
    seed: seedUp('diverged'),
    git: ['merge', '-m', 'm', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up', message: 'm' }),
    gitExit: 0,
    compared: 'trees',
  },
  {
    label: 'fast-forward merge over flagged clean files',
    seed: seedUp('fast-forward'),
    git: ['merge', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up' }),
    gitExit: 0,
  },
  {
    label: 'checkout over flagged clean files',
    seed: seedUp('fast-forward'),
    git: ['checkout', '-q', 'up'],
    tsgit: (ctx) => checkout(ctx, { rev: 'up' }),
    gitExit: 0,
  },
  {
    label: 'checkout over flagged files rewritten with the same bytes',
    seed: seedUp('fast-forward'),
    mutate: BOTH_REWRITTEN,
    git: ['checkout', '-q', 'up'],
    tsgit: (ctx) => checkout(ctx, { rev: 'up' }),
    gitExit: 1,
    code: 'CHECKOUT_OVERWRITE_DIRTY',
  },
  {
    label: 'true merge over flagged files rewritten with the same bytes',
    seed: seedUp('diverged'),
    mutate: BOTH_REWRITTEN,
    git: ['merge', '-m', 'm', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up', message: 'm' }),
    gitExit: 2,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'fast-forward merge over flagged files rewritten with the same bytes',
    seed: seedUp('fast-forward'),
    mutate: BOTH_REWRITTEN,
    git: ['merge', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up' }),
    gitExit: 1,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'checkout over unflagged files rewritten with the same bytes',
    seed: seedUp('fast-forward'),
    paths: [],
    mutate: BOTH_REWRITTEN,
    git: ['checkout', '-q', 'up'],
    tsgit: (ctx) => checkout(ctx, { rev: 'up' }),
    gitExit: 0,
  },
  {
    label: 'checkout over flagged edited files',
    seed: seedUp('fast-forward'),
    mutate: BOTH_EDITED,
    git: ['checkout', '-q', 'up'],
    tsgit: (ctx) => checkout(ctx, { rev: 'up' }),
    gitExit: 1,
    code: 'CHECKOUT_OVERWRITE_DIRTY',
  },
  {
    label: 'stash apply over a flagged edited file',
    seed: STASHED,
    mutate: BOTH_EDITED,
    git: ['stash', 'apply'],
    tsgit: (ctx) => stashApply(ctx),
    gitExit: 128,
    code: 'STASH_APPLY_WOULD_OVERWRITE',
    refusalData: withPaths,
  },
  {
    label: 'stash apply over a flagged file rewritten with the same bytes',
    seed: STASHED,
    mutate: BOTH_REWRITTEN,
    git: ['stash', 'apply'],
    tsgit: (ctx) => stashApply(ctx),
    gitExit: 128,
    code: 'STASH_APPLY_WOULD_OVERWRITE',
    refusalData: withPaths,
  },
  {
    label: 'rebase --autostash over flagged edited files',
    seed: seedUp('diverged'),
    mutate: BOTH_EDITED,
    git: ['rebase', '--autostash', 'up'],
    tsgit: (ctx) => rebaseRun(ctx, { upstream: 'up', autostash: true }),
    gitExit: 1,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'merge --autostash over flagged edited files',
    seed: seedUp('diverged'),
    mutate: BOTH_EDITED,
    git: ['merge', '--autostash', '-m', 'm', 'up'],
    tsgit: (ctx) => mergeRun(ctx, { rev: 'up', message: 'm', autostash: true }),
    gitExit: 2,
    code: 'WORKING_TREE_DIRTY',
  },
  {
    label: 'pull fast-forward over flagged clean files',
    seed: seedUpWithRemote('fast-forward'),
    remote: 'peer',
    git: ['pull', '-q', 'o', 'up'],
    tsgit: (ctx) => pull(ctx, { remote: 'o', ref: 'up' }),
    gitExit: 0,
  },
  {
    label: 'pull fast-forward over flagged files rewritten with the same bytes',
    seed: seedUpWithRemote('fast-forward'),
    remote: 'peer',
    mutate: BOTH_REWRITTEN,
    git: ['pull', '-q', 'o', 'up'],
    tsgit: (ctx) => pull(ctx, { remote: 'o', ref: 'up' }),
    gitExit: 1,
    code: 'WORKING_TREE_DIRTY',
  },
  ...(['resolve', 'ort'] as const).flatMap((strategy) =>
    (['same', 'edited'] as const).map(
      (restored): Consumer => ({
        label: `${strategy} merge over a file outside the cone put back ${restored}`,
        seed: seedSparseMerge(restored),
        settling: 'as-seeded',
        git: ['merge', '-q', '-s', strategy, '-m', 'm', 'feature'],
        tsgit: (ctx) => mergeRun(ctx, { rev: 'feature', strategy, message: 'm' }),
        gitExit: 0,
        compared: 'trees',
      }),
    ),
  ),
];

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'the other consumers of a flagged entry',
  () => {
    let twins: TwinFactory;

    beforeAll(async () => {
      twins = await createTwinFactory('tsgit-uptodate-consumers-');
    });

    afterAll(async () => {
      await twins.dispose();
    });

    describe.each(CONSUMERS)('Given $label', (consumer) => {
      describe('When git and tsgit run it', () => {
        let outcome: Promise<ConsumerOutcome> | undefined;
        const outcomeOnce = (): Promise<ConsumerOutcome> => {
          outcome ??= runConsumer(twins, consumer);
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
            expect(result.gitExit).toBe(consumer.gitExit);
          },
          TWIN_TIMEOUT_MS,
        );

        it(
          'Then tsgit refuses with the paths git names, or does not refuse when git does not',
          async () => {
            // Arrange
            const sut = outcomeOnce;

            // Act
            const result = await sut();

            // Assert
            expect(result.tsgitData).toEqual(
              consumer.code === undefined
                ? undefined
                : { code: consumer.code, ...(consumer.refusalData ?? keep)(result.gitRefusal) },
            );
          },
          TWIN_TIMEOUT_MS,
        );

        it(
          'Then the index bits, work tree, refs and operation state end identical',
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
