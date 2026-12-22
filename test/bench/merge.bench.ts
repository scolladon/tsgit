/**
 * Bench: a non-fast-forward `merge` between two branches diverging by one
 * disjoint-file commit each — the profiled `merge` write workload. Builds
 * inside `sut` (a merge mutates state, so it cannot loop in place); the
 * reported median therefore includes the per-iteration scratch build.
 * Accepted as advisory, non-gated coverage, faithful to the profiling
 * factory's own fresh-per-iteration model.
 */
import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withConflictStopStatData } from '../../src/application/commands/internal/merge-worktree-write.js';
import { refreshedIndex } from '../../src/application/commands/internal/refresh-index.js';
import { joinPath } from '../../src/application/primitives/internal/join-working-tree-path.js';
import { requireWorkTree } from '../../src/application/primitives/internal/repo-state.js';
import { readIndex } from '../../src/application/primitives/read-index.js';
import { resolveMergeBaseTree } from '../../src/application/primitives/virtual-merge-base.js';
import type { GitIndex } from '../../src/domain/git-index/index.js';
import type { FilePath } from '../../src/domain/objects/index.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import {
  buildCommitScratch,
  buildCrissCrossMergeScratch,
  buildMergeScratch,
  buildSettledPool,
  buildSingleBaseMergeScratch,
  buildStartRefreshScratch,
  type MergeTips,
  type PoolShape,
  SCRATCH_AUTHOR,
  type ScratchRepo,
  type SettledPool,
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

/**
 * A fast-forward `merge.run()` of `ff` on a 3,000-file repository whose `keep` file drifted. The
 * fast-forward refreshes the index stat data in memory before its two-way write, so it pays one
 * `lstat` per entry. Each sample burns one settled copy from a pool built in setup, so nothing is
 * restored.
 *
 * - new work: the fast-forward on a copy whose stat data drifted (one refresh).
 * - floor twin: the fast-forward on a copy whose every entry is assume-unchanged, so the refresh
 *   skips each entry with no `lstat`, plus one bare `lstat` per entry: the command as it ran
 *   before the refresh.
 * - defect twin: the new work, then a second in-memory refresh pass.
 *
 * Gate, checked by hand from the bench output (no tooling reads a ratio between two rows): it sits
 * between the highest new/floor mean ratio and the lowest defect/floor mean ratio. Nine runs on
 * Node v22.22.3, 1-minute load 3.3 to 6.5 at the run starts:
 *
 * - new/floor: 1.013 1.082 1.022 1.076 1.048 1.159 1.076 1.044 1.069
 * - defect/floor: 1.555 1.520 1.589 1.541 1.538 1.496 1.553 1.506 1.556
 *
 * The gate sits between 1.159 and 1.496: a fast-forward above 1.496 of its floor pays a second
 * refresh.
 */
const GIVEN_DRIFTED = 'Given a 3,000-file repository whose keep file drifted';
const POOL_SIZE = 12;
const FIXED_ITERATIONS = { warmup: 2, measured: 10 };

interface Settled {
  readonly pool: SettledPool;
  readonly paths: ReadonlyArray<string>;
}

const buildSettled = async (shape: PoolShape): Promise<Settled> => {
  const source = await buildStartRefreshScratch();
  try {
    const { entries } = await readIndex(source.repo.ctx);
    const pool = await buildSettledPool(source, POOL_SIZE, shape);
    return { pool, paths: entries.map((entry) => entry.path) };
  } finally {
    source.disposeSync();
  }
};

const fastForward = ({ repo }: ScratchRepo): Promise<unknown> =>
  repo.merge.run({ rev: 'ff', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });

const statEachEntry = (copy: ScratchRepo, paths: ReadonlyArray<string>): Promise<unknown> =>
  Promise.all(paths.map((entry) => lstat(join(copy.cwd, entry))));

type FastForwardReplay = (copy: ScratchRepo, paths: ReadonlyArray<string>) => Promise<unknown>;

const fastForwardScenario = (
  whenThen: string,
  shape: PoolShape,
  replay: FastForwardReplay,
): void => {
  benchScenario(
    GIVEN_DRIFTED,
    whenThen,
    () => {
      const settled = prepared(() => buildSettled(shape));
      return {
        setup: settled.setup,
        teardown: settled.release(({ pool }) => pool.teardown()),
        sut: async () => {
          const { pool, paths } = settled.get();
          await replay(pool.next(), paths);
        },
      };
    },
    { fixedIterations: FIXED_ITERATIONS },
  );
};

fastForwardScenario(
  'When merge.run() fast-forwards to ff, Then measure tsgit alone (new work)',
  'drifted',
  fastForward,
);

fastForwardScenario(
  'When merge.run() fast-forwards to ff, Then measure tsgit alone (floor twin)',
  'flagged',
  async (copy, paths) => {
    await fastForward(copy);
    await statEachEntry(copy, paths);
  },
);

fastForwardScenario(
  'When merge.run() fast-forwards to ff, Then measure tsgit alone (defect twin)',
  'drifted',
  async (copy) => {
    await fastForward(copy);
    await refreshedIndex(copy.repo.ctx, await readIndex(copy.repo.ctx));
  },
);

/**
 * The stat pass of a merge that stops on one conflict after writing 2,000 files, at component
 * level. One stopped scratch per row, built once in `setup`: `side` changes `f0`..`f1999` and `c`,
 * `main` changes `c`, and the merge has run once so the files are on disk. Each sample works on
 * the stopped index only.
 *
 * - floor twin: one bare `lstat` per written path, the work no implementation can avoid.
 * - new work: the stat pass the conflict stop runs over the stopped entries.
 * - defect twin: the new work with the pass paid twice.
 *
 * The gate sits between the highest new/floor mean ratio and the lowest defect/floor mean ratio.
 * Nine runs on Node v22.22.3, 1-minute load 2.3 to 3.8 at the run starts:
 *
 * - new/floor: 1.534 1.447 1.461 1.247 1.445 1.404 1.468 1.446 1.415
 * - defect/floor: 3.115 2.938 2.897 3.346 2.893 2.959 2.910 2.947 2.823
 *
 * The gate sits between 1.534 and 2.823: a stop whose new/floor ratio reaches 2.823 takes its stat
 * data twice.
 */
const GIVEN_CONFLICT_STOP = 'Given a merge that stops on one conflict after writing 2,000 files';
const WRITTEN_COUNT = 2000;

interface ConflictStop {
  readonly scratch: ScratchRepo;
  readonly index: GitIndex;
  readonly written: ReadonlySet<FilePath>;
}

const commitAll = async (
  { repo, cwd }: ScratchRepo,
  files: ReadonlyArray<string>,
  message: string,
): Promise<void> => {
  await Promise.all(files.map((name) => writeFile(join(cwd, name), `${message} ${name}\n`)));
  await repo.add([...files]);
  await repo.commit({ message, author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });
};

const isWrittenName = (path: string): boolean => /^f\d+$/.test(path);

const buildConflictStop = async (): Promise<ConflictStop> => {
  const scratch = await buildCommitScratch();
  const { repo } = scratch;
  const names = Array.from({ length: WRITTEN_COUNT }, (_, at) => `f${String(at)}`);
  await commitAll(scratch, [...names, 'c'], 'base');
  await repo.checkout({ createBranch: { name: 'side' } });
  await commitAll(scratch, [...names, 'c'], 'side');
  await repo.checkout({ rev: 'main' });
  await commitAll(scratch, ['c'], 'main');
  await repo.merge.run({ rev: 'side', author: SCRATCH_AUTHOR, committer: SCRATCH_AUTHOR });
  const index = await readIndex(repo.ctx);
  const written = new Set(index.entries.map((entry) => entry.path).filter(isWrittenName));
  return { scratch, index, written };
};

const lstatEachWritten = async ({ scratch, written }: ConflictStop): Promise<void> => {
  const { ctx } = scratch.repo;
  const workDir = requireWorkTree(ctx, 'merge');
  for (const path of written) await ctx.fs.lstat(joinPath(workDir, path));
};

const statConflictStop = async ({ scratch, index, written }: ConflictStop): Promise<void> => {
  await withConflictStopStatData(scratch.repo.ctx, index.entries, index, written);
};

const statConflictStopTwice = async (stop: ConflictStop): Promise<void> => {
  await statConflictStop(stop);
  await statConflictStop(stop);
};

const conflictStopScenario = (
  whenThen: string,
  replay: (stop: ConflictStop) => Promise<void>,
): void => {
  benchScenario(GIVEN_CONFLICT_STOP, whenThen, () => {
    const fixture = prepared(buildConflictStop);
    return {
      setup: fixture.setup,
      teardown: fixture.release(({ scratch }) => scratch.disposeSync()),
      sut: () => replay(fixture.get()),
    };
  });
};

conflictStopScenario(
  'When each written path is lstat-ed, Then measure tsgit alone (floor twin)',
  lstatEachWritten,
);
conflictStopScenario(
  'When the conflict stop takes its stat data, Then measure tsgit alone (new work)',
  statConflictStop,
);
conflictStopScenario(
  'When the conflict stop takes its stat data twice, Then measure tsgit alone (defect twin)',
  statConflictStopTwice,
);
