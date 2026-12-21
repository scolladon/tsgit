/**
 * Bench: a clean `cherryPick.run()` of `u3` on a 3,000-file repository whose `keep` file drifted.
 * The pick refreshes the index stat data when it starts, so it pays one `lstat` per entry. Each
 * sample burns one settled copy from a pool built in setup, so nothing is restored.
 *
 * - new work: the pick on a copy whose stat data drifted (one refresh).
 * - floor twin: the pick on a copy whose every entry is assume-unchanged, so the refresh skips each
 *   entry with no `lstat`, plus one bare `lstat` per entry: the command as it ran before the refresh.
 * - defect twin: the new work, then a second refresh pass.
 *
 * Gate, checked by hand from the bench output (no tooling reads a ratio between two rows): it sits
 * between the highest new/floor mean ratio and the lowest defect/floor mean ratio. No ratio is
 * recorded yet: the gate is open until the nine runs on a quiet machine are made.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { refreshIndexIfChanged } from '../../src/application/commands/internal/refresh-index.js';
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

const pick = (copy: ScratchRepo): Promise<unknown> => copy.repo.cherryPick.run({ commits: ['u3'] });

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

scenario('When cherryPick.run() picks u3, Then measure tsgit alone (new work)', 'drifted', pick);

scenario(
  'When cherryPick.run() picks u3, Then measure tsgit alone (floor twin)',
  'flagged',
  async (copy, paths) => {
    await pick(copy);
    await statEachEntry(copy, paths);
  },
);

scenario(
  'When cherryPick.run() picks u3, Then measure tsgit alone (defect twin)',
  'drifted',
  async (copy) => {
    await pick(copy);
    await refreshIndexIfChanged(copy.repo.ctx);
  },
);
