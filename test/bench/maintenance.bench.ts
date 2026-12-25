/**
 * Bench: the `maintenance` command's two tasks.
 *
 * `commit-graph` is measured over the medium scaled fixture's commit count
 * (the shared fixture generator's own scale driver). `gc` gets three
 * scenarios: a plain write over freshly seeded reachable loose objects
 * (fresh-per-iteration, `write-scratch.ts`'s model — a gc mutates the store,
 * so it cannot loop in place any more than `commit` can); a REPEAT run over
 * unreachable loose objects already folded
 * into a cruft pack (the carry-forward cost a first-run number would hide);
 * and a REPEAT run over the deep-delta-chain fixture — there is still no
 * "already consolidated, skip it" branch, so every run re-walks the
 * window and re-selects delta bases from scratch, but that search now
 * FINDS deltas under git's own depth-scaled bound rather than mostly
 * failing to find a base, as it did before ordering and the bound landed.
 *
 * The OPPOSITE cost ceiling — the window search's wasted-encode overhead
 * when every candidate loses (unrelated blob content, none of them beats
 * its own base entry) — is priced separately in `deltify.bench.ts` as a
 * direct micro-bench over `deltifyEntries`, not a full gc: a full-gc
 * version of that scenario over the medium fixture's 35 003 objects ran
 * ~7-8 minutes for tinybench's default 5 warmup + 10 measured iterations,
 * against `bench.yml`'s 30-minute budget for the WHOLE suite, and mixed
 * enumerate/read/deflate/pack-write cost into the search signal it meant
 * to isolate.
 *
 * The two REPEAT scenarios remaining here build their fixture, and any
 * pre-existing cruft pack, ONCE and then let `bench()`'s own repeated `sut`
 * calls exercise the steady state — resetting between iterations would
 * measure the reset, not gc. Both scaled scenarios (`commit-graph`,
 * delta-chain) copy the SHARED, cached fixture into a scratch directory
 * first: `gc` retires and rewrites packs in place, and the cache is reused,
 * byte-for-byte, by every other bench file that resolves the same spec.
 * Cleanup rides on the scenario's `teardown`, the one hook `vitest bench`
 * actually runs — an `afterAll` here never fires.
 */
import { mkdtemp } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { maintenance } from '../../src/application/commands/maintenance.js';
import { disposePackRegistry } from '../../src/application/primitives/read-object.js';
import { writeObject } from '../../src/application/primitives/write-object.js';
import { encode } from '../../src/domain/objects/encoding.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import type { Context } from '../../src/ports/context.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import {
  DELTA_CHAIN_FIXTURE,
  MEDIUM_FIXTURE_WITH_COMMIT_GRAPH,
} from './support/fixture-generator.js';
import { copyFixtureToScratch, removeSync } from './support/fixture-scratch.js';
import { resolveScaledContext, scaledScenario } from './support/scaled-bench.js';
import { buildManyLooseObjectsScratch } from './support/write-scratch.js';

const enc = new TextEncoder();

/** The scratch directory goes first and synchronously; only the handle close may float. */
const releaseScratch = async ({
  scratch,
  ctx,
}: {
  readonly scratch: { readonly disposeSync: () => void };
  readonly ctx: Context;
}): Promise<void> => {
  scratch.disposeSync();
  await disposePackRegistry(ctx);
};

// ---------------------------------------------------------------------
// Scenario 1 — commit-graph write, over the medium fixture's commit count
// ---------------------------------------------------------------------

const commitGraphCtx = await resolveScaledContext(MEDIUM_FIXTURE_WITH_COMMIT_GRAPH);

scaledScenario(
  commitGraphCtx,
  "When maintenance({tasks:['commit-graph']}) writes the graph, Then measure tsgit",
  (fixture) => {
    const opened = prepared(async () => {
      const scratch = await copyFixtureToScratch(fixture.cwd);
      const ctx = createNodeContext({
        workDir: scratch.cwd,
        hooks: false,
        command: false,
        ssh: false,
      });
      return { scratch, ctx };
    });

    const sut = async (): Promise<void> => {
      await maintenance(opened.get().ctx, { tasks: ['commit-graph'] });
    };
    return {
      setup: opened.setup,
      sut,
      teardown: opened.release(releaseScratch),
    };
  },
);

// ---------------------------------------------------------------------
// Scenario 2 — gc over freshly seeded reachable loose objects (fresh
// per-iteration; a gc mutates the store, so it cannot loop in place)
// ---------------------------------------------------------------------

const MANY_LOOSE_OBJECT_COUNT = 3_000;

benchScenario(
  `Given a freshly built scratch repo with ${MANY_LOOSE_OBJECT_COUNT} reachable loose objects`,
  "When maintenance({tasks:['gc']}) repacks them, Then measure tsgit",
  () => {
    const scratchDirs: string[] = [];

    const sut = async (): Promise<void> => {
      const scratch = await buildManyLooseObjectsScratch(MANY_LOOSE_OBJECT_COUNT);
      scratchDirs.push(scratch.cwd);
      await scratch.repo.maintenance({ tasks: ['gc'] });
      await scratch.repo.dispose();
    };
    return {
      sut,
      teardown: (): void => {
        for (const dir of scratchDirs) removeSync(dir);
      },
    };
  },
);

// ---------------------------------------------------------------------
// Scenario 3 — REPEAT gc over unreachable loose objects already folded
// into an existing cruft pack
// ---------------------------------------------------------------------

const MANY_UNREACHABLE_OBJECT_COUNT = 3_000;

benchScenario(
  `Given ${MANY_UNREACHABLE_OBJECT_COUNT} unreachable loose objects already folded into an existing cruft pack`,
  "When maintenance({tasks:['gc']}) repeats, Then measure tsgit",
  () => {
    const seeded = prepared(async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'tsgit-bench-maintenance-cruft-'));
      const { openRepository } = await import('../../src/index.node.js');
      const bootstrap = await openRepository({ cwd });
      await bootstrap.init();
      await bootstrap.dispose();

      const ctx = createNodeContext({ workDir: cwd, hooks: false, command: false, ssh: false });
      await ctx.fs.append(`${ctx.layout.gitDir}/config`, encode('\n[gc]\n\tpruneExpire = never\n'));
      for (let i = 0; i < MANY_UNREACHABLE_OBJECT_COUNT; i += 1) {
        await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: enc.encode(`garbage payload ${i}`),
        });
      }
      // Folds every unreachable blob into one cruft pack — the "existing cruft
      // pack" precondition; every later sut() call is then a genuine repeat.
      await maintenance(ctx, { tasks: ['gc'] });
      return { cwd, ctx };
    });

    const sut = async (): Promise<void> => {
      await maintenance(seeded.get().ctx, { tasks: ['gc'] });
    };
    return {
      setup: seeded.setup,
      sut,
      teardown: seeded.release(async ({ cwd, ctx }) => {
        removeSync(cwd);
        await disposePackRegistry(ctx);
      }),
    };
  },
);

// ---------------------------------------------------------------------
// Scenario 4 — REPEAT gc over the deep-delta-chain fixture; the design's
// cost ceiling now that `buildPack` deltifies (no skip branch, the window
// re-walks and re-selects delta bases every run)
// ---------------------------------------------------------------------

const deltaChainCtx = await resolveScaledContext(DELTA_CHAIN_FIXTURE);

scaledScenario(
  deltaChainCtx,
  "When maintenance({tasks:['gc']}) repeats over an already-consolidated repository, Then measure tsgit and report the size-trade ratio",
  (fixture) => {
    const opened = prepared(async () => {
      const scratch = await copyFixtureToScratch(fixture.cwd);
      const ctx = createNodeContext({
        workDir: scratch.cwd,
        hooks: false,
        command: false,
        ssh: false,
      });

      // First run: consolidates the fixture's git-deltified pack(s) into
      // tsgit's own deltified one, and is the one place this budget is
      // reported — a console line, never a threshold: the ratio moves
      // with the corpus, so asserting it here would be a flake generator.
      const first = await maintenance(ctx, { tasks: ['gc'] });
      if (first.packBytesBefore > 0) {
        const ratio = first.packBytesAfter / first.packBytesBefore;
        console.log(
          `[maintenance.bench] delta-chain size-trade (packBytesAfter / packBytesBefore): ${ratio.toFixed(2)}x`,
        );
      }
      return { scratch, ctx };
    });

    const sut = async (): Promise<void> => {
      await maintenance(opened.get().ctx, { tasks: ['gc'] });
    };
    return {
      setup: opened.setup,
      sut,
      teardown: opened.release(releaseScratch),
    };
  },
);
