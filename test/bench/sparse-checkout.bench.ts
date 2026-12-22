/**
 * Bench: `sparseCheckout.reapply()` on a cone sparse checkout of 20,000 skip-worktree files whose
 * 200 directories are gone from the work tree. A cone verb also cleans the directories outside the
 * cone, so it pays one `lstat` per candidate directory on top of the engine. Each row owns one
 * fixture, settled by one warm `reapply()` so samples start from the settled state.
 *
 * - new work: `reapply()` (the engine plus the cleanup pass).
 * - floor twin: the engine alone (no cone directory to clean), plus one bare `lstat` per top-level
 *   directory: the work no implementation can avoid.
 * - defect twin: the floor, then one `lstat` per index entry, as if the cleanup probed each entry
 *   instead of each directory.
 *
 * Gate, checked by hand from the bench output (no tooling reads a ratio between two rows): it sits
 * between the highest new/floor mean ratio and the lowest defect/floor mean ratio. Nine runs on
 * Node v22.22.3, 1-minute load 2.3 to 3.8 at the run starts:
 *
 * - new/floor: 0.862 1.066 1.118 0.982 1.076 1.000 1.021 1.008 1.002
 * - defect/floor: 2.448 2.936 3.460 2.784 2.867 2.911 2.913 2.922 2.918
 *
 * The gate sits between 1.118 and 2.448: a reapply whose new/floor ratio reaches 2.448 probes each
 * entry instead of each directory.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { applySparseCheckout } from '../../src/application/commands/internal/apply-sparse-checkout.js';
import { lstatIfReachable } from '../../src/application/primitives/internal/fs-probes.js';
import { joinPath } from '../../src/application/primitives/internal/join-working-tree-path.js';
import { requireWorkTree } from '../../src/application/primitives/internal/repo-state.js';
import { readIndex } from '../../src/application/primitives/read-index.js';
import { loadSparseMatcher } from '../../src/application/primitives/read-sparse-checkout.js';
import { openRepository, type Repository } from '../../src/index.node.js';
import { setupSparseStatusFixture } from './fixtures.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { removeSync } from './support/fixture-scratch.js';

const GIVEN =
  'Given a cone sparse checkout of 20000 skip-worktree files whose directories are removed';
const WHEN_THEN = 'When reapply() runs, Then measure tsgit alone';

// Lets the index's second pass so the warm call's refresh write is not racily clean.
const SETTLE_DELAY_MS = 1_100;

interface ConeFixture {
  readonly cwd: string;
  readonly repo: Repository;
}

const buildConeFixture = async (): Promise<ConeFixture> => {
  const fixture = await setupSparseStatusFixture('absent-directories');
  const repo = await openRepository({ cwd: fixture.cwd });
  await sleep(SETTLE_DELAY_MS);
  await repo.sparseCheckout.reapply({});
  return { cwd: fixture.cwd, repo };
};

const engineAlone = async ({ repo }: ConeFixture): Promise<void> => {
  await applySparseCheckout(repo.ctx, { matcher: await loadSparseMatcher(repo.ctx) });
};

const probe = ({ repo }: ConeFixture, path: string): Promise<unknown> =>
  lstatIfReachable(repo.ctx.fs, joinPath(requireWorkTree(repo.ctx, 'bench'), path));

const topLevelDirectories = async (fixture: ConeFixture): Promise<ReadonlyArray<string>> => {
  const { entries } = await readIndex(fixture.repo.ctx);
  const directories = entries.flatMap((entry) => {
    const slash = entry.path.indexOf('/');
    return slash < 0 ? [] : [entry.path.slice(0, slash)];
  });
  return [...new Set(directories)];
};

type Replay = (fixture: ConeFixture) => Promise<unknown>;

const scenario = (suffix: string, replay: Replay): void => {
  benchScenario(GIVEN, `${WHEN_THEN} (${suffix})`, () => {
    const fixture = prepared(buildConeFixture);
    let lastCall: Promise<unknown> = Promise.resolve();
    return {
      setup: fixture.setup,
      // The removal stays sync because tinybench does not await teardown.
      teardown: fixture.release(async ({ cwd, repo }) => {
        await lastCall;
        removeSync(cwd);
        await repo.dispose();
      }),
      sut: async (): Promise<void> => {
        lastCall = replay(fixture.get());
        await lastCall;
      },
    };
  });
};

scenario('new work', ({ repo }) => repo.sparseCheckout.reapply({}));

scenario('floor twin', async (fixture) => {
  await engineAlone(fixture);
  const directories = await topLevelDirectories(fixture);
  await Promise.all(directories.map((directory) => probe(fixture, directory)));
});

scenario('defect twin', async (fixture) => {
  await engineAlone(fixture);
  const { entries } = await readIndex(fixture.repo.ctx);
  await Promise.all(entries.map((entry) => probe(fixture, entry.path)));
});
