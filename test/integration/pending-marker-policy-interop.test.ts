/**
 * Cross-tool interop — each guarded command under each operation's leftover or stopped
 * markers: it runs or refuses exactly where git does, and a run keeps every stage.
 *
 * @proves
 *   surface:        mv, sparseCheckout, add, commit, reset, cherryPick, revert
 *   bucket:         cross-tool-interop
 *   unique:         a command under an operation's markers runs or refuses where git does and keeps every unmerged stage
 *   interopSurface: index
 */

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import type { Repository } from '../../src/index.node.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { trackedRepositories } from './repository-lifecycle.js';
import {
  createStateRoot,
  EPOCH,
  gitRun,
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

const pickVerdict = (state: StateName) =>
  ['amr', 'bis', 'asr'].includes(state) ? RUNS_OVER() : { exitCode: 128, outcome: LOCAL_CHANGES };

const COMMANDS: ReadonlyArray<PolicyCommand> = [
  {
    label: 'sparse-checkout set dir',
    git: ['sparse-checkout', 'set', 'dir'],
    run: (repo) => repo.sparseCheckout.set({ patterns: ['dir'] }),
    states: ['st', 'am'],
    verdict: RUNS_OVER,
  },
  {
    label: 'sparse-checkout disable',
    git: ['sparse-checkout', 'disable'],
    run: (repo) => repo.sparseCheckout.disable({}),
    states: ['st', 'am'],
    verdict: RUNS_OVER,
  },
  {
    label: 'mv keep keep2',
    git: ['mv', 'keep', 'keep2'],
    run: (repo) => repo.mv(['keep'], 'keep2', {}),
    states: ['st', 'am'],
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
          expect(stateDump(tsDir)).toEqual(stateDump(gitDir));
        });
      });
    });
  },
);
