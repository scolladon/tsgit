/**
 * Bench: a non-fast-forward `merge` between two branches diverging by one
 * disjoint-file commit each — the profiled `merge` write workload. Builds
 * inside `sut` (a merge mutates state, so it cannot loop in place); the
 * reported median therefore includes the per-iteration scratch build.
 * Accepted as advisory, non-gated coverage, faithful to the profiling
 * factory's own fresh-per-iteration model.
 */
import { resolveMergeBaseTree } from '../../src/application/primitives/virtual-merge-base.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import {
  buildCrissCrossMergeScratch,
  buildMergeScratch,
  buildSingleBaseMergeScratch,
  type MergeTips,
  SCRATCH_AUTHOR,
  type ScratchRepo,
} from './support/write-scratch.js';

const mergeSide = ({ repo }: ScratchRepo) =>
  repo.merge.run({
    rev: 'side',
    fastForward: 'never',
    author: SCRATCH_AUTHOR,
    committer: SCRATCH_AUTHOR,
  });

benchScenario(
  'Given two branches diverging by one disjoint-file commit each',
  'When merge.run() creates a non-fast-forward merge, Then measure tsgit',
  () => {
    const scratches: ScratchRepo[] = [];

    const sut = async (): Promise<void> => {
      const scratch = await buildMergeScratch();
      scratches.push(scratch);
      await scratch.repo.merge.run({
        rev: 'side',
        fastForward: 'never',
        author: SCRATCH_AUTHOR,
        committer: SCRATCH_AUTHOR,
      });
    };
    return {
      teardown: (): void => {
        for (const scratch of scratches) scratch.disposeSync();
      },
      sut,
    };
  },
);

/**
 * Advisory end-to-end rows, not the gated pair: the work the every-base walk adds is about
 * 0.15 ms, under 2% of a restore plus merge sample, so these rows cannot separate a defect
 * twin from the new work. The gated pair is the component rows further down.
 *
 * Every-base merge walk, three rows measured in one process. Both scratches (the criss-cross
 * with two merge bases and a single-base twin of the same depth, files and edits) are built
 * once in `setup`; a sample only restores `main` to its tip and merges, so the timed body
 * holds no history building.
 *
 * - new work: `merge.run` over the criss-cross (the walk and one virtual base).
 * - floor twin: `merge.run` over the single-base scratch, then one read-only every-base walk
 *   over the criss-cross.
 * - defect twin: the floor, then the virtual base resolved a second time, as if a merge paid
 *   it twice.
 *
 * No gate is read from these rows.
 */
const GIVEN_CRISS_CROSS = 'Given two branches that merged each other over a deep shared history';
const BASE_STRATEGY = { renames: {} } as const;

interface EveryBaseFixtures {
  readonly crissCross: MergeTips;
  readonly single: MergeTips;
}

/** A merge moves `main`; every sample starts it from its original tip again. */
const restoreMain = async ({ scratch: { repo }, mainTip }: MergeTips): Promise<void> => {
  await repo.checkout({ rev: mainTip, detach: true, force: true });
  await repo.branch.create({ name: 'main', startPoint: mainTip, force: true });
  await repo.checkout({ rev: 'main', force: true });
};

const mergeRestored = async (tips: MergeTips): Promise<void> => {
  await restoreMain(tips);
  await mergeSide(tips.scratch);
};

const walkBases = ({ scratch, mainTip, sideTip }: MergeTips) =>
  scratch.repo.primitives.mergeBase([mainTip, sideTip], { all: true });

type EveryBaseReplay = (fixtures: EveryBaseFixtures) => Promise<void>;

const newWork: EveryBaseReplay = ({ crissCross }) => mergeRestored(crissCross);

const floor: EveryBaseReplay = async ({ crissCross, single }) => {
  await mergeRestored(single);
  await walkBases(crissCross);
};

const virtualBasePaidTwice: EveryBaseReplay = async (fixtures) => {
  await floor(fixtures);
  const { crissCross } = fixtures;
  await resolveMergeBaseTree(
    crissCross.scratch.repo.ctx,
    await walkBases(crissCross),
    BASE_STRATEGY,
  );
};

const everyBaseScenario = (whenThen: string, replay: EveryBaseReplay): void => {
  benchScenario(GIVEN_CRISS_CROSS, whenThen, () => {
    const fixtures = prepared<EveryBaseFixtures>(async () => ({
      crissCross: await buildCrissCrossMergeScratch(),
      single: await buildSingleBaseMergeScratch(),
    }));
    let lastCall: Promise<unknown> = Promise.resolve();
    return {
      setup: fixtures.setup,
      // A merge still in flight would write under the directory being removed.
      teardown: fixtures.release(async ({ crissCross, single }) => {
        await lastCall;
        crissCross.scratch.disposeSync();
        single.scratch.disposeSync();
      }),
      sut: async (): Promise<void> => {
        lastCall = replay(fixtures.get());
        await lastCall;
      },
    };
  });
};

everyBaseScenario(
  'When merge.run() merges the two-base criss-cross, Then measure tsgit alone',
  newWork,
);
everyBaseScenario(
  'When merge.run() merges a single base then one every-base walk runs, Then measure tsgit alone',
  floor,
);
everyBaseScenario(
  'When the floor runs and the virtual base is resolved a second time, Then measure tsgit alone',
  virtualBasePaidTwice,
);

/**
 * The gated pair, at component level: the work under test is no longer buried in a restore plus
 * merge sample. One criss-cross scratch per row, built once in `setup`; the walk only reads, and
 * the virtual base writes its objects on the first sample and finds them stored after that.
 *
 * - floor: the every-base walk over the criss-cross.
 * - new work: one walk, then the virtual base of the bases it found.
 * - defect twin: the new work with the virtual base resolved a second time over the same bases.
 *
 * The gate sits between the measured new/floor ratio and the defect/floor ratio; it is
 * recorded in the design doc, not asserted here.
 */
type ComponentReplay = (tips: MergeTips) => Promise<void>;

const resolveVirtualBase = async (
  tips: MergeTips,
  bases: Awaited<ReturnType<typeof walkBases>>,
): Promise<void> => {
  await resolveMergeBaseTree(tips.scratch.repo.ctx, bases, BASE_STRATEGY);
};

const walkOnly: ComponentReplay = async (tips) => {
  await walkBases(tips);
};

const walkAndResolve: ComponentReplay = async (tips) => {
  await resolveVirtualBase(tips, await walkBases(tips));
};

const walkAndResolveTwice: ComponentReplay = async (tips) => {
  const bases = await walkBases(tips);
  await resolveVirtualBase(tips, bases);
  await resolveVirtualBase(tips, bases);
};

const componentScenario = (whenThen: string, replay: ComponentReplay): void => {
  benchScenario(GIVEN_CRISS_CROSS, whenThen, () => {
    const fixture = prepared<MergeTips>(buildCrissCrossMergeScratch);
    return {
      setup: fixture.setup,
      teardown: fixture.release((tips) => tips.scratch.disposeSync()),
      sut: () => replay(fixture.get()),
    };
  });
};

componentScenario(
  'When only the every-base walk runs, Then measure tsgit alone (component floor)',
  walkOnly,
);
componentScenario(
  'When the every-base walk and the virtual base run, Then measure tsgit alone (component new work)',
  walkAndResolve,
);
componentScenario(
  'When the walk runs and the virtual base is resolved twice, Then measure tsgit alone (component defect twin)',
  walkAndResolveTwice,
);
