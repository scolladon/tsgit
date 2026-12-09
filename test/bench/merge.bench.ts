/**
 * Bench: a non-fast-forward `merge` between two branches diverging by one
 * disjoint-file commit each — the profiled `merge` write workload. Builds
 * inside `sut` (a merge mutates state, so it cannot loop in place); the
 * reported median therefore includes the per-iteration scratch build.
 * Accepted as advisory, non-gated coverage, faithful to the profiling
 * factory's own fresh-per-iteration model.
 */
import { benchScenario } from './support/bench-dsl.js';
import {
  buildCrissCrossMergeScratch,
  buildMergeScratch,
  buildSingleBaseMergeScratch,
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
 * Every-base merge walk: the new-work row merges a criss-cross (two bases, so
 * the walk and a virtual base are paid); its floor twin, in the same process,
 * merges a single-base scratch of the same depth and files and then runs the
 * read-only every-base walk once over a criss-cross built a single time. Each
 * `sut` builds exactly one fresh scratch, so the build cost cancels in the
 * ratio. The gate is recorded in the design doc, not asserted here.
 */
const GIVEN_CRISS_CROSS = 'Given two branches that merged each other over a deep shared history';

benchScenario(
  GIVEN_CRISS_CROSS,
  'When merge.run() merges the two-base criss-cross, Then measure tsgit alone',
  () => {
    const scratches: ScratchRepo[] = [];
    return {
      teardown: (): void => {
        for (const scratch of scratches) scratch.disposeSync();
      },
      sut: async (): Promise<void> => {
        const { scratch } = await buildCrissCrossMergeScratch();
        scratches.push(scratch);
        await mergeSide(scratch);
      },
    };
  },
);

benchScenario(
  GIVEN_CRISS_CROSS,
  'When merge.run() merges a single base then one every-base walk runs, Then measure tsgit alone',
  async () => {
    const scratches: ScratchRepo[] = [];
    const walked = await buildCrissCrossMergeScratch();
    scratches.push(walked.scratch);
    return {
      teardown: (): void => {
        for (const scratch of scratches) scratch.disposeSync();
      },
      sut: async (): Promise<void> => {
        const { scratch } = await buildSingleBaseMergeScratch();
        scratches.push(scratch);
        await mergeSide(scratch);
        await walked.scratch.repo.primitives.mergeBase([walked.mainTip, walked.sideTip], {
          all: true,
        });
      },
    };
  },
);
