/**
 * Bench: a mixed `reset()` to HEAD on a 3,000-file repository whose `keep` file drifted. The reset
 * refreshes the rebuilt index before it writes it, so it pays one `lstat` per entry. Each
 * sample burns one settled copy from a pool built in setup, so nothing is restored.
 *
 * - new work: the reset on a copy whose stat data drifted (one refresh).
 * - floor twin: the reset on a copy whose every entry is assume-unchanged, so the refresh skips each
 *   entry with no `lstat`, plus one bare `lstat` per entry: the command as it ran before the refresh.
 *   The rebuilt index keeps the assume-unchanged flag, so the floor pays no refresh.
 * - defect twin: the new work, then a second refresh pass.
 *
 * Gate, checked by hand from the bench output (no tooling reads a ratio between two rows): it sits
 * between the highest new/floor mean ratio and the lowest defect/floor mean ratio. Nine runs on
 * Node v22.22.3, 1-minute load 3.6 to 4.4 at the run starts:
 *
 * - new/floor: 1.168 1.128 1.100 1.156 1.067 1.129 1.179 1.141 1.289
 * - defect/floor: 1.767 1.767 1.729 1.738 1.656 1.754 1.816 1.736 1.739
 *
 * The gate sits between 1.289 and 1.656: a reset above 1.656 of its floor pays a second refresh.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { refreshedIndex } from '../../src/application/commands/internal/refresh-index.js';
import { readIndex } from '../../src/application/primitives/read-index.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import {
  buildSettledPool,
  buildStartRefreshScratch,
  type PoolShape,
  type ScratchRepo,
  type SettledPool,
} from './support/write-scratch.js';

const GIVEN = 'Given a 3,000-file repository whose keep file drifted';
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

const mixedReset = (copy: ScratchRepo): Promise<unknown> =>
  copy.repo.reset({ mode: 'mixed', rev: 'HEAD' });

const statEachEntry = (copy: ScratchRepo, paths: ReadonlyArray<string>): Promise<unknown> =>
  Promise.all(paths.map((entry) => lstat(join(copy.cwd, entry))));

type Replay = (copy: ScratchRepo, paths: ReadonlyArray<string>) => Promise<unknown>;

const scenario = (whenThen: string, shape: PoolShape, replay: Replay): void => {
  benchScenario(
    GIVEN,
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

scenario(
  'When reset() runs mixed to HEAD, Then measure tsgit alone (new work)',
  'drifted',
  mixedReset,
);

scenario(
  'When reset() runs mixed to HEAD, Then measure tsgit alone (floor twin)',
  'flagged',
  async (copy, paths) => {
    await mixedReset(copy);
    await statEachEntry(copy, paths);
  },
);

scenario(
  'When reset() runs mixed to HEAD, Then measure tsgit alone (defect twin)',
  'drifted',
  async (copy) => {
    await mixedReset(copy);
    await refreshedIndex(copy.repo.ctx, await readIndex(copy.repo.ctx));
  },
);
