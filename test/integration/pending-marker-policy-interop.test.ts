/**
 * Cross-tool interop — each guarded command under each operation's leftover or stopped
 * markers: it runs or refuses exactly where git does, and a run keeps every stage.
 *
 * @proves
 *   surface:        mv, sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a command under an operation's markers runs or refuses where git does and keeps every unmerged stage
 *   interopSurface: index
 */

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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

interface PolicyCommand {
  readonly label: string;
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
}

const COMMANDS: ReadonlyArray<PolicyCommand> = [
  {
    label: 'sparse-checkout set dir',
    git: ['sparse-checkout', 'set', 'dir'],
    run: (repo) => repo.sparseCheckout.set({ patterns: ['dir'] }),
  },
  {
    label: 'sparse-checkout disable',
    git: ['sparse-checkout', 'disable'],
    run: (repo) => repo.sparseCheckout.disable({}),
  },
  {
    label: 'mv keep keep2',
    git: ['mv', 'keep', 'keep2'],
    run: (repo) => repo.mv(['keep'], 'keep2', {}),
  },
];

const STATES: ReadonlyArray<StateName> = ['st', 'am'];

const ROWS = STATES.flatMap((state) => COMMANDS.map((command) => ({ state, ...command })));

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

const returned = async (run: () => Promise<unknown>): Promise<boolean> => {
  try {
    await run();
  } catch {
    return false;
  }
  return true;
};

describe.skipIf(!GIT_AVAILABLE)(
  'commands under pending operation markers interop',
  { timeout: 60_000 },
  () => {
    describe.each(ROWS)('Given $state holds markers and c unmerged, and $label runs', (row) => {
      describe('When both tools run it', () => {
        it('Then tsgit runs where git runs and leaves the same index, files and markers', async () => {
          // Arrange
          const { gitDir, tsDir } = twinsOf(stateRoot, row.state, `${row.state}-${row.label}`);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const sut = row;

          // Act
          const peer = gitRun(gitDir, sut.git);
          const ran = await returned(async () => sut.run(await open({ cwd: tsDir })));

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(ran).toBe(true);
          expect(stateDump(tsDir)).toEqual(stateDump(gitDir));
        });
      });
    });
  },
);
