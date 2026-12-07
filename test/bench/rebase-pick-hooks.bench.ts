/**
 * Bench scenario: `rebase.run()` replaying 200 picks with the node hook runner wired and no
 * hook installed, against the same rebase with hooks off plus the two hook-file lookups git
 * makes per pick — the floor the per-pick lookup cannot beat. tsgit-only: no comparable
 * baseline. The gate between this ratio and a per-pick `COMMIT_EDITMSG` write + read is in
 * the design record.
 */
import { statSync } from 'node:fs';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openRepository, type Repository } from '../../src/index.node.js';
import { benchScenario, prepared } from './support/bench-dsl.js';
import { removeSync } from './support/fixture-scratch.js';

const PICK_COUNT = 200;
const TIMESTAMP = 1_700_000_000;
const HOOK_NAMES = ['prepare-commit-msg', 'post-commit'] as const;
const AUTHOR = {
  name: 'Bench',
  email: 'bench@tsgit.dev',
  timestamp: TIMESTAMP,
  timezoneOffset: '+0000',
} as const;

interface PickFixture {
  readonly cwd: string;
  readonly gitDir: string;
  readonly topicTip: string;
  readonly repo: Repository;
}

const commitFile = async (repo: Repository, cwd: string, name: string): Promise<string> => {
  await writeFile(path.join(cwd, name), `${name}\n`);
  await repo.add([name]);
  const result = await repo.commit({ message: name, author: AUTHOR });
  return result.id;
};

const buildFixture = async (hooks: boolean): Promise<PickFixture> => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tsgit-bench-rebase-pick-hooks-'));
  const repo = await openRepository(hooks ? { cwd } : { cwd, hooks: false });
  await repo.init();
  await appendFile(
    path.join(cwd, '.git', 'config'),
    `[user]\n\tname = ${AUTHOR.name}\n\temail = ${AUTHOR.email}\n`,
  );
  await commitFile(repo, cwd, 'root');
  await repo.checkout({ createBranch: { name: 'topic' } });
  let topicTip = '';
  for (let index = 0; index < PICK_COUNT; index += 1) {
    topicTip = await commitFile(repo, cwd, `topic-${String(index)}.txt`);
  }
  await repo.checkout({ rev: 'main' });
  await commitFile(repo, cwd, 'main-extra.txt');
  await repo.checkout({ rev: 'topic' });
  return { cwd, gitDir: path.join(cwd, '.git'), topicTip, repo };
};

/** The rebase moves `topic`; every sample starts it from its original tip again. */
const restoreTopic = async ({ repo, topicTip }: PickFixture): Promise<void> => {
  await repo.checkout({ rev: topicTip, detach: true, force: true });
  await repo.branch.create({ name: 'topic', startPoint: topicTip, force: true });
  await repo.checkout({ rev: 'topic', force: true });
};

/** The two lookups git makes per pick, as synchronous stats of files that do not exist. */
const probeHookFiles = ({ gitDir }: PickFixture): void => {
  for (let pick = 0; pick < PICK_COUNT; pick += 1) {
    for (const name of HOOK_NAMES) {
      statSync(path.join(gitDir, 'hooks', name), { throwIfNoEntry: false });
    }
  }
};

type Replay = (fixture: PickFixture) => Promise<void>;

const hooked: Replay = async (fixture) => {
  await restoreTopic(fixture);
  await fixture.repo.rebase.run({ upstream: 'main' });
};

const floor: Replay = async (fixture) => {
  await restoreTopic(fixture);
  await fixture.repo.rebase.run({ upstream: 'main' });
  probeHookFiles(fixture);
};

const pickHooksScenario = (
  given: string,
  whenThen: string,
  hooks: boolean,
  replay: Replay,
): void => {
  benchScenario(given, whenThen, () => {
    const fixture = prepared(() => buildFixture(hooks));
    let lastCall: Promise<unknown> = Promise.resolve();
    return {
      setup: fixture.setup,
      // A rebase still in flight would recreate files under the directory being removed.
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

pickHooksScenario(
  'Given 200 picks and a wired node hook runner with no hook installed',
  'When rebase.run() replays them, Then measure tsgit alone',
  true,
  hooked,
);
pickHooksScenario(
  'Given 200 picks and hooks off',
  'When rebase.run() replays them and the two hook files are probed per pick, Then measure tsgit alone',
  false,
  floor,
);
