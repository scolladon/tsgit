/**
 * Bench scenario: `status()` on a working tree with modified files — the
 * dirty counterpart to `status.bench.ts`'s clean-tree tiers. The cached tier
 * fixtures are read-only shared caches and cannot be dirtied, so this stays
 * on its own mutable small repo, out of the `status` registry op (its
 * basename is not a registry op).
 */
import * as fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import * as git from 'isomorphic-git';
import { openRepository, type Repository } from '../../src/index.node.js';
import { setupDirtyWorkingTree, setupSmallRepo } from './fixtures.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { removeSync } from './support/fixture-scratch.js';

// The dirty files' mtimes must leave the index's second, or the refresh write
// is skipped as racily clean and every measured call keeps paying for it.
const SETTLE_DELAY_MS = 1_100;

interface DirtyFixture {
  readonly cwd: string;
  readonly repo: Repository;
}

const buildDirtyFixture = async (): Promise<DirtyFixture> => {
  const fixture = await setupSmallRepo({ commits: 50 });
  await setupDirtyWorkingTree(fixture, 25);
  const repo = await openRepository({ cwd: fixture.cwd });
  await sleep(SETTLE_DELAY_MS);
  await repo.status();
  return { cwd: fixture.cwd, repo };
};

benchScenario(
  'Given a 50-commit working tree with 25 modified files',
  'When status() scans it, Then compare tsgit against isomorphic-git',
  () => {
    const fixture = prepared(buildDirtyFixture);
    return {
      setup: fixture.setup,
      teardown: fixture.release(async ({ cwd, repo }) => {
        removeSync(cwd);
        await repo.dispose();
      }),
      sut: async (): Promise<void> => {
        await fixture.get().repo.status();
      },
      baseline: async (): Promise<void> => {
        await git.statusMatrix({ fs, dir: fixture.get().cwd });
      },
    };
  },
);
