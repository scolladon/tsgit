/**
 * Cross-tool interop — each guarded command under each operation's leftover or stopped
 * markers: it runs or refuses exactly where git does, and a run keeps every stage.
 *
 * @proves
 *   surface:        mv, sparseCheckout, add, commit, reset, cherryPick, revert, merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a command under an operation's markers runs or refuses where git does and keeps every unmerged stage
 *   interopSurface: index
 */

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pull } from '../../src/application/commands/pull.js';
import { TsgitError } from '../../src/domain/error.js';
import type { Repository } from '../../src/index.node.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git } from './interop-helpers.js';
import { trackedRepositories } from './repository-lifecycle.js';
import {
  createStateRoot,
  EPOCH,
  gitRun,
  PEER_URL,
  type StateName,
  type StateRoot,
  stateDump,
  twinsOf,
} from './unmerged-state-fixtures.js';

const open = trackedRepositories();

type Verdict = 'returned' | Readonly<Record<string, unknown>>;

interface PolicyCommand {
  readonly label: string;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
  readonly states: ReadonlyArray<StateName>;
  readonly verdict: (state: StateName) => { readonly exitCode: number; readonly outcome: Verdict };
}

const UNMERGED: ReadonlyArray<StateName> = [
  'st',
  'cp',
  'rv',
  'mg',
  'rb',
  'seq',
  'rba',
  'am',
  'mas',
];
const EVERY_STATE: ReadonlyArray<StateName> = [
  'none',
  ...UNMERGED,
  'cpr',
  'rvr',
  'mgr',
  'rbr',
  'sequenceDone',
  'applyDone',
  'amr',
  'sequenceBare',
  'bis',
  'asr',
];

const RUNS: Verdict = 'returned';
const RUNS_OVER = (): { readonly exitCode: number; readonly outcome: Verdict } => ({
  exitCode: 0,
  outcome: RUNS,
});
const MERGE_HAS_CONFLICTS: Verdict = { code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['c'] };
const NOTHING_TO_COMMIT: Verdict = { code: 'NOTHING_TO_COMMIT' };
const MERGE_IN_PROGRESS: Verdict = { code: 'OPERATION_IN_PROGRESS', operation: 'merge' };
const LOCAL_CHANGES: Verdict = { code: 'WORKING_TREE_DIRTY', localChanges: ['c'], untracked: [] };

const commitVerdict = (state: StateName) => {
  if (UNMERGED.includes(state)) return { exitCode: 128, outcome: MERGE_HAS_CONFLICTS };
  if (state === 'mgr') return RUNS_OVER();
  return { exitCode: 1, outcome: NOTHING_TO_COMMIT };
};

const resetSoftVerdict = (state: StateName) =>
  state === 'mgr' || UNMERGED.includes(state)
    ? { exitCode: 128, outcome: MERGE_IN_PROGRESS }
    : RUNS_OVER();

const CHERRY_PICK_IN_PROGRESS: Verdict = {
  code: 'OPERATION_IN_PROGRESS',
  operation: 'cherry-pick',
};
const REBASE_IN_PROGRESS: Verdict = { code: 'OPERATION_IN_PROGRESS', operation: 'rebase' };
const AM_IN_PROGRESS: Verdict = { code: 'OPERATION_IN_PROGRESS', operation: 'am' };

const refusing = (outcome: Verdict) => ({ exitCode: 128, outcome });

/** merge refuses over MERGE_HEAD and CHERRY_PICK_HEAD only, after the unmerged files. */
const mergeVerdict = (state: StateName) => {
  if (UNMERGED.includes(state)) return refusing(LOCAL_CHANGES);
  if (state === 'mgr') return refusing(MERGE_IN_PROGRESS);
  if (state === 'cpr' || state === 'sequenceDone') return refusing(CHERRY_PICK_IN_PROGRESS);
  return RUNS_OVER();
};

/** pull rebasing refuses over MERGE_HEAD before it fetches, over a rebase or am after. */
const pullRebaseVerdict = (state: StateName) => {
  if (UNMERGED.includes(state)) return refusing(LOCAL_CHANGES);
  if (state === 'mgr') return refusing(MERGE_IN_PROGRESS);
  if (state === 'amr') return refusing(AM_IN_PROGRESS);
  if (state === 'rbr' || state === 'applyDone') return refusing(REBASE_IN_PROGRESS);
  return RUNS_OVER();
};

/** rebase refuses over an am or a rebase, and over unmerged files as unstaged changes. */
const rebaseVerdict = (state: StateName) => {
  if (state === 'amr' || state === 'am') return refusing(AM_IN_PROGRESS);
  if (['rbr', 'applyDone', 'rb', 'rba'].includes(state)) return refusing(REBASE_IN_PROGRESS);
  if (UNMERGED.includes(state)) return { exitCode: 1, outcome: LOCAL_CHANGES };
  return RUNS_OVER();
};

const pickVerdict = (state: StateName) =>
  ['amr', 'bis', 'asr'].includes(state) ? RUNS_OVER() : { exitCode: 128, outcome: LOCAL_CHANGES };

const MERGE_STATES: ReadonlyArray<StateName> = [
  'none',
  'sequenceBare',
  'amr',
  'bis',
  'asr',
  'rvr',
  'rbr',
  'applyDone',
  'mgr',
  'cpr',
  'sequenceDone',
  'seq',
  'rba',
  'am',
  'mas',
];
const PULL_REBASE_STATES = MERGE_STATES.filter(
  (state) => state !== 'cpr' && state !== 'sequenceDone',
);
const REBASE_STATES: ReadonlyArray<StateName> = [
  ...(['none', 'sequenceBare', 'bis', 'asr', 'rvr', 'rbr', 'applyDone'] as const),
  ...(['rb', 'rba', 'amr', 'am', 'st', 'cp', 'rv', 'mg', 'seq', 'mas'] as const),
];

const pullPeer = (repo: Repository, rebase: boolean) =>
  pull(
    { ...repo.ctx, transport: backendTransport(stateRoot.peerRoot) },
    { remote: 'origin', ref: 'u3', rebase },
  );

const COMMANDS: ReadonlyArray<PolicyCommand> = [
  {
    label: 'sparse-checkout set dir',
    git: ['sparse-checkout', 'set', 'dir'],
    run: (repo) => repo.sparseCheckout.set({ patterns: ['dir'] }),
    states: EVERY_STATE,
    verdict: RUNS_OVER,
  },
  {
    label: 'sparse-checkout disable',
    git: ['sparse-checkout', 'disable'],
    run: (repo) => repo.sparseCheckout.disable({}),
    states: EVERY_STATE,
    verdict: RUNS_OVER,
  },
  {
    label: 'mv keep keep2',
    git: ['mv', 'keep', 'keep2'],
    run: (repo) => repo.mv(['keep'], 'keep2', {}),
    states: EVERY_STATE,
    verdict: RUNS_OVER,
  },
  {
    label: 'add keep',
    git: ['add', 'keep'],
    run: (repo) => repo.add(['keep']),
    states: EVERY_STATE,
    verdict: RUNS_OVER,
  },
  {
    label: 'commit -m x',
    git: ['commit', '-qm', 'x'],
    run: (repo) => repo.commit({ message: 'x' }),
    states: EVERY_STATE,
    verdict: commitVerdict,
  },
  {
    label: 'reset --soft HEAD',
    git: ['reset', '-q', '--soft', 'HEAD'],
    run: (repo) => repo.reset({ mode: 'soft', rev: 'HEAD' }),
    states: EVERY_STATE,
    verdict: resetSoftVerdict,
  },
  {
    label: 'cherry-pick u3',
    git: ['cherry-pick', 'u3'],
    run: (repo) => repo.cherryPick.run({ commits: ['u3'] }),
    states: [...UNMERGED.filter((state) => state !== 'rb' && state !== 'rba'), 'amr', 'bis', 'asr'],
    verdict: pickVerdict,
  },
  {
    label: 'revert HEAD',
    git: ['revert', '--no-edit', 'HEAD'],
    run: (repo) => repo.revert.run({ commits: ['HEAD'] }),
    states: [...UNMERGED.filter((state) => state !== 'rb' && state !== 'rba'), 'amr', 'bis', 'asr'],
    verdict: pickVerdict,
  },
  {
    label: 'merge u3',
    git: ['merge', '--no-edit', 'u3'],
    run: (repo) => repo.merge.run({ rev: 'u3' }),
    states: MERGE_STATES,
    verdict: mergeVerdict,
  },
  {
    label: 'merge ff',
    git: ['merge', '--no-edit', 'ff'],
    run: (repo) => repo.merge.run({ rev: 'ff' }),
    states: MERGE_STATES,
    verdict: mergeVerdict,
  },
  {
    label: 'pull merging',
    git: ['pull', '--no-rebase', '--no-edit', 'origin', 'u3'],
    run: (repo) => pullPeer(repo, false),
    states: MERGE_STATES,
    verdict: mergeVerdict,
  },
  {
    label: 'pull rebasing',
    git: ['pull', '--rebase', 'origin', 'u3'],
    run: (repo) => pullPeer(repo, true),
    states: PULL_REBASE_STATES,
    verdict: pullRebaseVerdict,
  },
  {
    label: 'rebase u3',
    git: ['rebase', 'u3'],
    run: (repo) => repo.rebase.run({ upstream: 'u3' }),
    states: REBASE_STATES,
    verdict: rebaseVerdict,
  },
];

const ROWS = COMMANDS.flatMap((command) =>
  command.states.map((state) => ({ state, ...command, ...command.verdict(state) })),
);

let stateRoot: StateRoot;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  stateRoot = createStateRoot('pending-marker-policy', 'flat');
});

afterAll(() => {
  if (stateRoot !== undefined) rmSync(stateRoot.root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const outcomeOf = async (run: () => Promise<unknown>): Promise<Verdict> => {
  try {
    await run();
  } catch (err) {
    if (err instanceof TsgitError) return err.data;
    throw err;
  }
  return 'returned';
};

const STEM = (url: string): string => url.slice(0, -'.git'.length);

/** The dump with the peer's URL, and the id of a merge commit that names it, replaced by tokens. */
const comparable = (dir: string, peerUrl: string): string => {
  const dump = stateDump(dir);
  const stem = STEM(peerUrl);
  const text = JSON.stringify(dump).replaceAll(stem, '<peer>');
  if (!dump.commit.includes(stem)) return text;
  return text.replaceAll(dump.head.trim(), '<merge>');
};

describe.skipIf(!GIT_AVAILABLE)(
  'commands under pending operation markers interop',
  { timeout: 60_000 },
  () => {
    describe.each(ROWS)('Given $state holds its markers, and $label runs', (row) => {
      describe('When both tools run it', () => {
        it('Then tsgit settles as git does and leaves the same index, files and markers', async () => {
          // Arrange
          const { gitDir, tsDir } = twinsOf(stateRoot, row.state, `${row.state}-${row.label}`);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const sut = row;

          // Act
          const peer = gitRun(gitDir, sut.git);
          const outcome = await outcomeOf(async () => sut.run(await open({ cwd: tsDir })));

          // Assert
          expect(peer.exitCode).toBe(sut.exitCode);
          expect(outcome).toEqual(sut.outcome);
          expect(comparable(tsDir, PEER_URL)).toBe(comparable(gitDir, stateRoot.peerPath));
        });
      });
    });
  },
);

interface PickRow {
  readonly state: StateName;
  readonly label: string;
  readonly peer: (dir: string) => number;
  readonly act: (repo: Repository, dir: string) => Promise<unknown>;
}

interface PickCommand {
  readonly label: string;
  readonly peer: (dir: string) => number;
  readonly act: (repo: Repository, dir: string) => Promise<unknown>;
}

const lastExit = (dir: string, ...steps: ReadonlyArray<ReadonlyArray<string>>): number =>
  steps.reduce((_, args) => gitRun(dir, args).exitCode, 0);

const PICK_STATES: ReadonlyArray<StateName> = [
  'none',
  'mgr',
  'cpr',
  'rvr',
  'sequenceDone',
  'squashDone',
];

const REBASE_CLEAN: PickCommand = {
  label: 'rebase clean',
  peer: (dir) => lastExit(dir, ['rebase', 'u3']),
  act: (repo) => repo.rebase.run({ upstream: 'u3' }),
};

const REBASE_CONTINUED: PickCommand = {
  label: 'rebase stopping then continued',
  peer: (dir) => {
    gitRun(dir, ['rebase', 'x']);
    writeFileSync(join(dir, 'c'), 'r\n');
    return lastExit(dir, ['add', 'c'], ['rebase', '--continue']);
  },
  act: async (repo, dir) => {
    await repo.rebase.run({ upstream: 'x' });
    writeFileSync(join(dir, 'c'), 'r\n');
    await repo.add(['c'], {});
    return repo.rebase.continue();
  },
};

const PICK_COMMANDS: ReadonlyArray<PickCommand> = [
  REBASE_CLEAN,
  {
    label: 'rebase up to date',
    peer: (dir) => lastExit(dir, ['rebase', 'base']),
    act: (repo) => repo.rebase.run({ upstream: 'base' }),
  },
  {
    label: 'rebase empty todo',
    peer: (dir) => lastExit(dir, ['rebase', 'ff']),
    act: (repo) => repo.rebase.run({ upstream: 'ff' }),
  },
  {
    label: 'rebase stopping',
    peer: (dir) => lastExit(dir, ['rebase', 'x']),
    act: (repo) => repo.rebase.run({ upstream: 'x' }),
  },
  {
    label: 'rebase stopping then aborted',
    peer: (dir) => lastExit(dir, ['rebase', 'x'], ['rebase', '--abort']),
    act: async (repo) => {
      await repo.rebase.run({ upstream: 'x' });
      return repo.rebase.abort();
    },
  },
  REBASE_CONTINUED,
  {
    label: 'rebase interactive with two picks',
    peer: (dir) => lastExit(dir, ['-c', 'sequence.editor=true', 'rebase', '-i', 'u3']),
    act: (repo) =>
      repo.rebase.run({
        upstream: 'u3',
        interactive: [
          { action: 'pick', oid: 'HEAD~1' },
          { action: 'pick', oid: 'HEAD' },
        ],
      }),
  },
];

const CLEAN_ROW_ON_PICKING_STATES = (row: PickRow): boolean =>
  !(row.label === 'rebase clean' && ['mgr', 'cpr', 'sequenceDone'].includes(row.state));

const PICK_MARKER_ROWS: ReadonlyArray<PickRow> = PICK_STATES.flatMap((state) =>
  PICK_COMMANDS.map((command) => ({ state, ...command })),
).filter(CLEAN_ROW_ON_PICKING_STATES);

const LEFTOVER_PICK_ROWS: ReadonlyArray<PickRow> = [
  ...(['mgr', 'cpr', 'sequenceDone'] as const).map((state) => ({
    state,
    ...REBASE_CLEAN,
  })),
  ...(['cpr', 'sequenceDone'] as const).map((state) => ({
    state,
    label: 'pull rebasing',
    peer: (dir: string) => lastExit(dir, ['pull', '--rebase', 'origin', 'u3']),
    act: (repo: Repository) => pullPeer(repo, true),
  })),
];

const stoppedOf = async (run: () => Promise<unknown>): Promise<boolean> => {
  try {
    const result = await run();
    return typeof result === 'object' && result !== null && 'kind' in result
      ? result.kind === 'conflict'
      : false;
  } catch (err) {
    if (err instanceof TsgitError) return true;
    throw err;
  }
};

/** The editor rewrites the todo through a temporary file, so no backup lands in the rebase directory. */
const REWRITE_TODO = (script: string): ReadonlyArray<string> => [
  '-c',
  `sequence.editor=sh -c 'sed -e "${script}" "$0" >"$0.edit" && mv "$0.edit" "$0"'`,
];

const KEPT_AUTO_MERGE_COMMANDS: ReadonlyArray<PickCommand> = [
  {
    label: 'interactive todo of drops only',
    peer: (dir) => lastExit(dir, [...REWRITE_TODO('s/^pick/drop/'), 'rebase', '-i', 'u3']),
    act: (repo) =>
      repo.rebase.run({
        upstream: 'u3',
        interactive: [
          { action: 'drop', oid: 'HEAD~1' },
          { action: 'drop', oid: 'HEAD' },
        ],
      }),
  },
  {
    label: 'interactive todo of a drop then a pick',
    peer: (dir) => lastExit(dir, [...REWRITE_TODO('1s/^pick/drop/'), 'rebase', '-i', 'u3']),
    act: (repo) =>
      repo.rebase.run({
        upstream: 'u3',
        interactive: [
          { action: 'drop', oid: 'HEAD~1' },
          { action: 'pick', oid: 'HEAD' },
        ],
      }),
  },
  {
    label: 'interactive empty todo',
    peer: (dir) => lastExit(dir, [...REWRITE_TODO('d'), 'rebase', '-i', 'u3']),
    act: (repo) => repo.rebase.run({ upstream: 'u3', interactive: [] }),
  },
  {
    label: 'rebase stopping then skipped',
    peer: (dir) => lastExit(dir, ['rebase', 'x'], ['rebase', '--skip']),
    act: async (repo) => {
      await repo.rebase.run({ upstream: 'x' });
      return repo.rebase.skip();
    },
  },
];

const KEPT_AUTO_MERGE_STATES: ReadonlyArray<StateName> = [
  'mgr',
  'cpr',
  'rvr',
  'sequenceDone',
  'squashDone',
  'autoMergeLeft',
];

const KEPT_AUTO_MERGE_ROWS: ReadonlyArray<PickRow> = KEPT_AUTO_MERGE_STATES.flatMap((state) =>
  KEPT_AUTO_MERGE_COMMANDS.map((command) => ({ state, ...command })),
);

const AUTO_MERGE_REMOVER_COMMANDS: ReadonlyArray<PickCommand> = [
  {
    label: 'merge of an ancestor',
    peer: (dir) => lastExit(dir, ['merge', 'base']),
    act: (repo) => repo.merge.run({ rev: 'base' }),
  },
  {
    label: 'cherry-pick',
    peer: (dir) => lastExit(dir, ['cherry-pick', 'u3']),
    act: (repo) => repo.cherryPick.run({ commits: ['u3'] }),
  },
  {
    label: 'revert',
    peer: (dir) => lastExit(dir, ['revert', '--no-edit', 'HEAD']),
    act: (repo) => repo.revert.run({ commits: ['HEAD'] }),
  },
  {
    label: 'stash push with nothing to save',
    peer: (dir) => lastExit(dir, ['stash', 'push']),
    act: (repo) => repo.stash.push({}),
  },
  {
    label: 'reset --hard',
    peer: (dir) => lastExit(dir, ['reset', '-q', '--hard']),
    act: (repo) => repo.reset({ mode: 'hard', rev: 'HEAD' }),
  },
  {
    label: 'reset --mixed',
    peer: (dir) => lastExit(dir, ['reset', '-q']),
    act: (repo) => repo.reset({ mode: 'mixed', rev: 'HEAD' }),
  },
  {
    label: 'reset --soft',
    peer: (dir) => lastExit(dir, ['reset', '-q', '--soft', 'HEAD']),
    act: (repo) => repo.reset({ mode: 'soft', rev: 'HEAD' }),
  },
  {
    label: 'checkout of a branch',
    peer: (dir) => lastExit(dir, ['checkout', '-q', 'ff']),
    act: (repo) => repo.checkout({ rev: 'ff' }),
  },
  {
    label: 'commit with nothing staged',
    peer: (dir) => lastExit(dir, ['commit', '-m', 'given']),
    act: (repo) => repo.commit({ message: 'given' }),
  },
];

const AUTO_MERGE_REMOVER_ROWS: ReadonlyArray<PickRow> = AUTO_MERGE_REMOVER_COMMANDS.map(
  (command) => ({ state: 'autoMergeLeft', ...command }),
);

describe.skipIf(!GIT_AVAILABLE)(
  'rebase picks over leftover merge and cherry-pick markers interop',
  { timeout: 60_000 },
  () => {
    describe.each([
      ...LEFTOVER_PICK_ROWS,
      ...PICK_MARKER_ROWS,
      ...KEPT_AUTO_MERGE_ROWS,
      ...AUTO_MERGE_REMOVER_ROWS,
    ])('Given $state holds its markers, and $label runs', (row) => {
      describe('When both tools run it', () => {
        it('Then tsgit leaves the same files, history and markers as git', async () => {
          // Arrange
          const { gitDir, tsDir } = twinsOf(stateRoot, row.state, `pick-${row.state}-${row.label}`);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const sut = row;

          // Act
          const exitCode = sut.peer(gitDir);
          const stopped = await stoppedOf(async () => sut.act(await open({ cwd: tsDir }), tsDir));

          // Assert
          expect(stopped).toBe(exitCode !== 0);
          expect(comparable(tsDir, PEER_URL)).toBe(comparable(gitDir, stateRoot.peerPath));
        });
      });
    });

    describe('Given a leftover MERGE_HEAD, and a rebase stopped then continued', () => {
      describe('When the resolution commit is made', () => {
        it('Then it has one parent, as in git', async () => {
          // Arrange
          const { gitDir, tsDir } = twinsOf(stateRoot, 'mgr', 'pick-parents');
          const sut = REBASE_CONTINUED;
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);

          // Act
          sut.peer(gitDir);
          await sut.act(await open({ cwd: tsDir }), tsDir);

          // Assert
          const parents = git(tsDir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' ');
          expect(parents).toHaveLength(2);
          expect(parents).toEqual(
            git(gitDir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' '),
          );
        });
      });
    });
  },
);
