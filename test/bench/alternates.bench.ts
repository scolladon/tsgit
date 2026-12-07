/**
 * Bench: reads through a `git clone --shared` borrower — informational. Its
 * objects live behind `objects/info/alternates`, so these rows price the
 * alternates lookup. They are kept out of the files the A/B shares with the
 * base ref: a tree that cannot follow alternates would fail them rather than
 * measure them.
 */
import * as path from 'node:path';

import type { ObjectId } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import { type BenchRepo, setupSharedBorrower, setupSmallRepo } from './fixtures.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { removeSync } from './support/fixture-scratch.js';

const buildLenderAndBorrower = async (): Promise<{
  readonly source: BenchRepo;
  readonly borrower: BenchRepo;
}> => {
  const source = await setupSmallRepo({ commits: 50 });
  return { source, borrower: await setupSharedBorrower(source) };
};

const removeLenderAndBorrower = ({
  source,
  borrower,
}: {
  readonly source: BenchRepo;
  readonly borrower: BenchRepo;
}): void => {
  removeSync(path.dirname(borrower.cwd));
  removeSync(source.cwd);
};

const openBorrower = async () => {
  const fixtures = await buildLenderAndBorrower();
  return { fixtures, repo: await openRepository({ cwd: fixtures.borrower.cwd }) };
};

const releaseBorrower = async ({
  fixtures,
  repo,
}: Awaited<ReturnType<typeof openBorrower>>): Promise<void> => {
  removeLenderAndBorrower(fixtures);
  await repo.dispose();
};

benchScenario(
  'Given a --shared borrower repository opened per call',
  'When readBlob() reads a blob owned by the lender, Then measure tsgit',
  () => {
    const fixtures = prepared(buildLenderAndBorrower);
    return {
      setup: fixtures.setup,
      teardown: fixtures.release(removeLenderAndBorrower),
      sut: async (): Promise<void> => {
        const { borrower } = fixtures.get();
        const repo = await openRepository({ cwd: borrower.cwd });
        try {
          await repo.primitives.readBlob(borrower.firstBlobId as ObjectId);
        } finally {
          await repo.dispose();
        }
      },
    };
  },
);

benchScenario(
  'Given a --shared borrower repository opened once',
  'When catFile() reads the HEAD commit, Then measure tsgit',
  () => {
    const opened = prepared(openBorrower);
    return {
      setup: opened.setup,
      teardown: opened.release(releaseBorrower),
      sut: async (): Promise<void> => {
        const { repo, fixtures } = opened.get();
        await repo.catFile({ ids: [fixtures.borrower.headCommitId as ObjectId] });
      },
    };
  },
);

benchScenario(
  'Given a --shared borrower repository opened once and every commit lent',
  'When log() walks every commit, Then measure tsgit',
  () => {
    const opened = prepared(openBorrower);
    return {
      setup: opened.setup,
      teardown: opened.release(releaseBorrower),
      sut: async (): Promise<void> => {
        await opened.get().repo.log();
      },
    };
  },
);
