/**
 * Cross-tool interop — a merge or a pull over an index with unmerged entries. git refuses
 * before any write, with or without an operation's marker, and pull refuses before it
 * fetches; the conflicted file and its three stages survive.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge or a pull over unmerged files refuses before any write and keeps the conflicted file and its stages, as git does
 *   interopSurface: merge
 */

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import type { MergeRunInput } from '../../src/application/commands/merge.js';
import { pull } from '../../src/application/commands/pull.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { trackedContexts, trackedRepositories } from './repository-lifecycle.js';
import {
  createStateRoot,
  EPOCH,
  gitRun,
  type StateName,
  type StateRoot,
  stateDump,
  twinsOf,
} from './unmerged-state-fixtures.js';

const createTrackedNodeContext = trackedContexts(createNodeContext);
const open = trackedRepositories();

interface MergeRow {
  readonly label: string;
  readonly git: ReadonlyArray<string>;
  readonly input: MergeRunInput;
}

const MERGES: ReadonlyArray<MergeRow> = [
  { label: 'merge u3', git: ['merge', '--no-edit', 'u3'], input: { rev: 'u3' } },
  { label: 'merge u5', git: ['merge', '--no-edit', 'u5'], input: { rev: 'u5' } },
  { label: 'merge ff', git: ['merge', '--no-edit', 'ff'], input: { rev: 'ff' } },
  { label: 'merge u3 u4', git: ['merge', '--no-edit', 'u3', 'u4'], input: { rev: ['u3', 'u4'] } },
  {
    label: 'merge --squash u3',
    git: ['merge', '--squash', 'u3'],
    input: { rev: 'u3', squash: true },
  },
  {
    label: 'merge --no-commit u3',
    git: ['merge', '--no-commit', 'u3'],
    input: { rev: 'u3', commit: false },
  },
  {
    label: 'merge --autostash u3',
    git: ['merge', '--autostash', '--no-edit', 'u3'],
    input: { rev: 'u3', autostash: true },
  },
  { label: 'merge base', git: ['merge', '--no-edit', 'base'], input: { rev: 'base' } },
  {
    label: 'merge --ff-only u3',
    git: ['merge', '--ff-only', 'u3'],
    input: { rev: 'u3', fastForward: 'only' },
  },
  {
    label: 'merge --ff-only ff',
    git: ['merge', '--ff-only', 'ff'],
    input: { rev: 'ff', fastForward: 'only' },
  },
];

interface PullRow {
  readonly label: string;
  readonly git: ReadonlyArray<string>;
  readonly rebase: boolean;
}

const PULLS: ReadonlyArray<PullRow> = [
  {
    label: 'pull merging',
    git: ['pull', '--no-rebase', '--no-edit', 'origin', 'u3'],
    rebase: false,
  },
  { label: 'pull rebasing', git: ['pull', '--rebase', 'origin', 'u3'], rebase: true },
];

const STATES: ReadonlyArray<StateName> = ['st', 'co', 'cp', 'rv', 'mg', 'rb'];

type Refusal = {
  readonly git: ReadonlyArray<string>;
  readonly run: (dir: string) => Promise<void>;
};

let stateRoot: StateRoot;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  stateRoot = createStateRoot('merge-unmerged-refusal', 'flat');
});

afterAll(() => {
  if (stateRoot !== undefined) rmSync(stateRoot.root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const mergeRefusal = (row: MergeRow): Refusal => ({
  git: row.git,
  run: async (dir) => {
    const repo = await open({ cwd: dir });
    await repo.merge.run(row.input);
  },
});

const pullRefusal = (row: PullRow): Refusal => ({
  git: row.git,
  run: async (dir) => {
    const ctx = {
      ...createTrackedNodeContext({ workDir: dir }),
      transport: backendTransport(stateRoot.peerRoot),
    };
    await pull(ctx, { remote: 'origin', ref: 'u3', rebase: row.rebase });
  },
});

const caughtData = async (run: () => Promise<void>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return (error as { readonly data?: unknown }).data;
  }
  return 'returned';
};

const ROWS = STATES.flatMap((state) => [
  ...MERGES.map((row) => ({ state, label: row.label, refusal: mergeRefusal(row) })),
  ...PULLS.map((row) => ({ state, label: row.label, refusal: pullRefusal(row) })),
]);

describe.skipIf(!GIT_AVAILABLE)(
  'merge and pull over unmerged files interop',
  { timeout: 60_000 },
  () => {
    describe.each(ROWS)('Given $state holds c at stages 1, 2 and 3, and $label runs', (row) => {
      describe('When both tools run it', () => {
        it('Then both refuse before any write and the conflicted file and its stages survive', async () => {
          // Arrange
          const { gitDir, tsDir } = twinsOf(stateRoot, row.state, `${row.state}-${row.label}`);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const sut = row.refusal;

          // Act
          const peer = gitRun(gitDir, sut.git);
          const caught = await caughtData(() => sut.run(tsDir));

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toMatch(
            /(Merging|Pulling) is not possible because you have unmerged files/,
          );
          expect(caught).toEqual({
            code: 'WORKING_TREE_DIRTY',
            localChanges: ['c'],
            untracked: [],
          });
          expect(stateDump(tsDir)).toEqual(stateDump(gitDir));
        });
      });
    });
  },
);
