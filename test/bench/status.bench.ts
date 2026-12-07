/**
 * Tiered bench: `repo.status()` scanning the clean working tree at each
 * fixture tier (small, medium — plus large under `TSGIT_BENCH_LARGE`), in two
 * shapes. `status` writes the refreshed index back, so each tier runs on a
 * disposable copy of the cached fixture.
 *
 * - settled: the refresh write already happened, every entry is stat-valid.
 * - stat-invalid: `refresh: false` keeps the copied tree stat-invalid on
 *   every call — the shape of a freshly restored CI checkout.
 *
 * Staged renames: the `status.renames = true` row pairs every staged exact rename of shard
 * `d0` (all of it, up to `RENAME_COUNT`); its floor twin sets `status.renames = false` on the
 * same fixture, so the pairing pass is the only difference. Gate, checked by hand from the
 * bench output (no tooling reads a ratio between two rows): pair mean / twin mean <= 1.6 on
 * every tier.
 *
 * Measured pair/twin mean ratios, three runs (small tier; medium tier), load average 4.4-6.4,
 * Node v22.22.3, git 2.56.1:
 *   run 1: 0.98; 0.84    run 2: 1.17; 0.99    run 3: 1.37; 1.13
 * Defect ratio, a one-off variant that overwrites each destination's first byte before
 * `repo.add` so every pair goes inexact: 16.2 (small); 2.65 (medium). The gate sits between.
 */
import * as fs from 'node:fs';
import { statSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import * as git from 'isomorphic-git';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { type BenchComparison, prepared } from './support/bench-dsl.js';
import type { ScaledFixture } from './support/fixture-generator.js';
import { copyFixtureToScratch, type FixtureScratch } from './support/fixture-scratch.js';
import { MULTI_TIERS, tieredScenario } from './support/tiered-bench.js';

// The copy's mtimes must leave the index's second, or the refresh write is
// skipped as racily clean.
const SETTLE_DELAY_MS = 1_100;

type StatusMatrixOptions = Pick<Parameters<typeof git.statusMatrix>[0], 'refresh'>;

const RENAME_COUNT = 512;
const RENAME_SHARD = 'd0';

type RenameMode = 'true' | 'false';

const indexInode = (cwd: string): number => statSync(path.join(cwd, '.git', 'index')).ino;

const assertIndexUntouched = async (
  cwd: string,
  scenario: string,
  run: () => Promise<unknown>,
): Promise<void> => {
  const before = indexInode(cwd);
  await run();
  if (indexInode(cwd) !== before) throw new Error(`${scenario}: status rewrote the index`);
};

interface StatusFixture {
  readonly scratch: FixtureScratch;
  readonly repo: Repository;
}

const releaseStatusFixture = async ({ scratch, repo }: StatusFixture): Promise<void> => {
  scratch.disposeSync();
  await repo.dispose();
};

const buildTierScenario = (
  fixture: ScaledFixture,
  scenario: string,
  prepare: (repo: Repository) => Promise<void>,
  measured: (repo: Repository) => Promise<unknown>,
  baselineOptions: StatusMatrixOptions = {},
): BenchComparison => {
  const built = prepared(async () => {
    const scratch = await copyFixtureToScratch(fixture.cwd);
    const repo = await openRepository({ cwd: scratch.cwd });
    await prepare(repo);
    await assertIndexUntouched(scratch.cwd, scenario, () => measured(repo));
    return { scratch, repo };
  });
  return {
    setup: built.setup,
    teardown: built.release(releaseStatusFixture),
    sut: async (): Promise<void> => {
      await measured(built.get().repo);
    },
    baseline: async (): Promise<void> => {
      await git.statusMatrix({ fs, dir: built.get().scratch.cwd, ...baselineOptions });
    },
  };
};

await tieredScenario(
  MULTI_TIERS,
  'When status() scans the settled clean tree, Then compare tsgit against isomorphic-git',
  (fixture) =>
    buildTierScenario(
      fixture,
      'settled',
      async (repo) => {
        await sleep(SETTLE_DELAY_MS);
        await repo.status();
      },
      (repo) => repo.status(),
    ),
);

await tieredScenario(
  MULTI_TIERS,
  'When status() scans the stat-invalid clean tree without refresh, Then compare tsgit against isomorphic-git',
  (fixture) =>
    buildTierScenario(
      fixture,
      'stat-invalid',
      async () => {},
      (repo) => repo.status({ refresh: false }),
      { refresh: false },
    ),
);

/** Stages `RENAME_COUNT` exact renames inside one shard on a fresh copy, then settles the index. */
const buildRenameFixture = async (
  fixture: ScaledFixture,
  renames: RenameMode,
): Promise<StatusFixture> => {
  const scratch = await copyFixtureToScratch(fixture.cwd);
  const staging = await openRepository({ cwd: scratch.cwd });
  await staging.config.set({ key: 'status.renames', value: renames, scope: 'local' });
  const names = fs.readdirSync(path.join(scratch.cwd, RENAME_SHARD)).sort();
  for (const name of names.slice(0, RENAME_COUNT)) {
    await staging.mv([`${RENAME_SHARD}/${name}`], `${RENAME_SHARD}/renamed-${name}`);
  }
  await sleep(SETTLE_DELAY_MS);
  await staging.status();
  await staging.dispose();
  const repo = await openRepository({ cwd: scratch.cwd });
  await assertIndexUntouched(scratch.cwd, `renames-${renames}`, () => repo.status());
  return { scratch, repo };
};

/** `RENAME_COUNT` staged exact renames inside one shard, with pairing steered by `status.renames`. */
const buildRenameScenario = (fixture: ScaledFixture, renames: RenameMode): BenchComparison => {
  const built = prepared(() => buildRenameFixture(fixture, renames));
  return {
    setup: built.setup,
    teardown: built.release(releaseStatusFixture),
    sut: async (): Promise<void> => {
      await built.get().repo.status();
    },
  };
};

await tieredScenario(
  MULTI_TIERS,
  'When status() reports staged exact renames with status.renames = true, Then compare tsgit against its floor twin',
  (fixture) => buildRenameScenario(fixture, 'true'),
);

await tieredScenario(
  MULTI_TIERS,
  'When status() reports staged exact renames with status.renames = false (the floor twin), Then compare tsgit against its floor twin',
  (fixture) => buildRenameScenario(fixture, 'false'),
);
