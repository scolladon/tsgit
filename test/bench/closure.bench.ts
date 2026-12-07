/**
 * Bench: the bitmap closure a caller actually pays for through each
 * command's own default — `revList()` walks (git's own default for
 * `rev-list`), `packObjects()` prefers a usable bitmap (git's own default
 * for `pack-objects --revs`) — over the SAME bitmap-covered repository.
 * Neither call forces the other command's tier onto itself: each
 * scenario's number is what a caller pays by choosing that command, not
 * the closure engine's two tiers measured in isolation.
 *
 * The `.rev` accelerator itself is not measured here — its own bench, added
 * immediately after it landed, already prices it.
 */
import { rm } from 'node:fs/promises';
import * as path from 'node:path';

import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  type ClosureTier,
  computeClosure,
} from '../../src/application/primitives/internal/closure-engine.js';
import { disposePackRegistry } from '../../src/application/primitives/read-object.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import type { Repository } from '../../src/index.node.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import { type BitmapClosureFixture, setupBitmapClosureFixture } from './fixtures.js';
import type { BenchComparison } from './support/bench-dsl.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { MEDIUM_FIXTURE, MEDIUM_FIXTURE_WITH_COMMIT_GRAPH } from './support/fixture-generator.js';
import { removeSync } from './support/fixture-scratch.js';
import { resolveScaledContext, scaledScenario } from './support/scaled-bench.js';

/** Comfortably at-or-above the closure design's own 400-commit pinning scale. */
const CLOSURE_FIXTURE_COMMITS = 500;

/** The one `Context` construction every direct engine call below shares. */
const openBenchContext = (fixture: BitmapClosureFixture): Context =>
  createNodeContext({ workDir: fixture.cwd, hooks: false, command: false, ssh: false });

/**
 * Confirms, from `computeClosure`'s own tier report — the one observable
 * that distinguishes "answered by the bitmap" from "silently fell back to
 * the walk" — that the bitmap tier truly answers this fixture's closure.
 * Runs once at fixture setup, never inside a measured `sut`: a fixture
 * whose bitmap silently degrades to the walk would make both scenarios
 * below measure the identical code path, turning the comparison into a
 * tautology. `objects: true` mirrors `packObjects`' own request shape —
 * tier selection does not depend on `objects`, so this single check covers
 * `revList`'s narrower default too.
 */
async function assertClosureAnsweredByBitmap(fixture: BitmapClosureFixture): Promise<void> {
  const ctx = openBenchContext(fixture);
  try {
    const result = await computeClosure(ctx, {
      wants: [fixture.headCommitId as ObjectId],
      not: [],
      objects: true,
      tier: 'bitmap',
    });
    if (result.tier !== 'bitmap') {
      throw new Error(
        'bitmap-closure fixture: the bitmap tier fell back to the walk — both scenarios would measure the same code',
      );
    }
  } finally {
    await disposePackRegistry(ctx);
  }
}

const closureComparison =
  (buildSut: (repo: Repository, headCommitId: string, cwd: string) => () => Promise<void>) =>
  (): BenchComparison => {
    const opened = prepared(async () => {
      const fixture = await setupBitmapClosureFixture(CLOSURE_FIXTURE_COMMITS);
      await assertClosureAnsweredByBitmap(fixture);
      const repo = await openRepository({ cwd: fixture.cwd });
      return { fixture, repo, run: buildSut(repo, fixture.headCommitId, fixture.cwd) };
    });

    return {
      setup: opened.setup,
      teardown: opened.release(async ({ fixture, repo }) => {
        removeSync(fixture.cwd);
        await repo.dispose();
      }),
      sut: async (): Promise<void> => {
        await opened.get().run();
      },
    };
  };

/**
 * The two engine tiers priced directly, on the SAME fixture and the SAME
 * built `Context` (built once here, never per iteration) — isolates the
 * tier's own cost from either command's surrounding work.
 */
const directTierComparison = (tier: ClosureTier) => (): BenchComparison => {
  const opened = prepared(async () => {
    const fixture = await setupBitmapClosureFixture(CLOSURE_FIXTURE_COMMITS);
    await assertClosureAnsweredByBitmap(fixture);
    return {
      fixture,
      ctx: openBenchContext(fixture),
      wants: [fixture.headCommitId as ObjectId],
    };
  });

  return {
    setup: opened.setup,
    teardown: opened.release(async ({ fixture, ctx }) => {
      removeSync(fixture.cwd);
      await disposePackRegistry(ctx);
    }),
    sut: async (): Promise<void> => {
      const { ctx, wants } = opened.get();
      await computeClosure(ctx, { wants, not: [], objects: true, tier });
    },
  };
};

benchScenario(
  `Given a ${CLOSURE_FIXTURE_COMMITS}-commit repository with a healthy bitmap`,
  'When revList() walks the commits-only closure at its own default tier, Then measure tsgit',
  closureComparison((repo, headCommitId) => async () => {
    await repo.revList({ wants: [headCommitId] });
  }),
);

benchScenario(
  `Given a ${CLOSURE_FIXTURE_COMMITS}-commit repository with a healthy bitmap`,
  'When packObjects() answers the objects closure from its default bitmap tier, deltifies and writes the pack, Then measure tsgit',
  closureComparison((repo, headCommitId, cwd) => {
    // packObjects writes a content-addressed `.pack`/`.idx` pair and refuses
    // to overwrite an existing one — same wants, same tier, same bytes, same
    // name every call. Clearing the output directory first (mirroring
    // commit.bench.ts's own accepted "mutate, so build inside sut" model)
    // keeps every measured call identical instead of only the first one
    // succeeding and every later one refusing on FILE_EXISTS.
    const outputDirectory = path.join(cwd, 'bench-pack-out');
    return async () => {
      await rm(outputDirectory, { recursive: true, force: true });
      await repo.packObjects({ wants: [headCommitId], outputDirectory });
    };
  }),
);

benchScenario(
  `Given a ${CLOSURE_FIXTURE_COMMITS}-commit repository with a healthy bitmap`,
  "When computeClosure({ objects: true, tier: 'walk' }) walks the full objects closure, Then measure tsgit",
  directTierComparison('walk'),
);

benchScenario(
  `Given a ${CLOSURE_FIXTURE_COMMITS}-commit repository with a healthy bitmap`,
  "When computeClosure({ objects: true, tier: 'bitmap' }) answers the full objects closure from the bitmap, Then measure tsgit",
  directTierComparison('bitmap'),
);

// ---------------------------------------------------------------------------
// The not side: the same one-commit exclusion on the plain medium fixture and
// on its commit-graph twin, so the marker's graph-first ancestry walk has a
// row that prices it (every other closure row here passes `not: []`).
// ---------------------------------------------------------------------------

const notSideScaled = [
  await resolveScaledContext(MEDIUM_FIXTURE),
  await resolveScaledContext(MEDIUM_FIXTURE_WITH_COMMIT_GRAPH),
];

for (const scaled of notSideScaled) {
  scaledScenario(
    scaled,
    'When revList() excludes HEAD~1 from HEAD, Then measure tsgit',
    async (fixture) => {
      const repo = await openRepository({ cwd: fixture.cwd });
      const tips = await repo.revList({ wants: ['HEAD'], maxCount: 2 });
      const head = tips.entries[0]!.id;
      const parent = tips.entries[1]!.id;
      const sut = async (): Promise<void> => {
        await repo.revList({ wants: [head], not: [parent] });
      };
      return { teardown: () => repo.dispose(), sut };
    },
  );
}
