/**
 * Cross-tool interop — a rebase, a cherry-pick or a revert run beside a sequencer directory it did
 * not write. git moves the sequencer's abort-safety file to HEAD after each pick it makes there:
 * one that commits, one that fast-forwards, one that drops an empty change and one that stops on a
 * conflict. The commit a resolved stop makes on `--continue` does not move it. tsgit must leave
 * the same state.
 *
 * @proves
 *   surface:        rebase, rebase.continue, cherryPick, revert
 *   bucket:         cross-tool-interop
 *   unique:         a rebase beside a leftover sequencer moves its abort-safety file after each pick as git does
 *   interopSurface: rebaseMerge
 */

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Repository } from '../../src/index.node.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { trackedRepositories } from './repository-lifecycle.js';
import {
  createStateRoot,
  EPOCH,
  gitRun,
  type StateName,
  type StateRoot,
  stateDump,
  twinsOf,
} from './unmerged-state-fixtures.js';

const open = trackedRepositories();

const write = (dir: string, file: string, text: string): void =>
  writeFileSync(path.join(dir, file), text);

const commitFile = (dir: string, file: string, text: string, subject: string): void => {
  write(dir, file, text);
  gitRun(dir, ['add', file]);
  gitRun(dir, ['commit', '-qm', subject]);
};

const startTopic = (dir: string): void => {
  gitRun(dir, ['checkout', '-q', '-f', '-B', 'topic', 'base']);
};

const twoCleanPicks = (dir: string): void => {
  startTopic(dir);
  commitFile(dir, 'p1', 'one\n', 'p1');
  commitFile(dir, 'p2', 'two\n', 'p2');
};

const conflictAtSecondPick = (dir: string): void => {
  startTopic(dir);
  commitFile(dir, 'p1', 'one\n', 'p1');
  commitFile(dir, 'c', 'topic\n', 'p2');
};

const conflictAtFirstPick = (dir: string): void => {
  startTopic(dir);
  commitFile(dir, 'c', 'topic\n', 'p1');
};

const conflictBeforeAThirdPick = (dir: string): void => {
  conflictAtSecondPick(dir);
  commitFile(dir, 'p3', 'three\n', 'p3');
};

const resolveStop = (dir: string): void => {
  write(dir, 'c', 'resolved\n');
  gitRun(dir, ['add', 'c']);
};

const dropAfterOnto = (dir: string): void => {
  startTopic(dir);
  commitFile(dir, 'p1', 'one\n', 'p1');
  gitRun(dir, ['branch', '-f', 'twin', 'base']);
  gitRun(dir, ['checkout', '-q', 'twin']);
  commitFile(dir, 'p1', 'one\n', 'twin');
  gitRun(dir, ['checkout', '-q', 'topic']);
};

const pastTheStaleHead = (dir: string): void => {
  commitFile(dir, 'extra', 'extra\n', 'extra');
};

const alreadyPicked = (dir: string): void => {
  gitRun(dir, ['checkout', '-q', '-f', '-B', 'dup', 'base']);
  commitFile(dir, 'c', 'main2\n', 'dup');
  gitRun(dir, ['checkout', '-q', '-f', 'main']);
  pastTheStaleHead(dir);
};

interface Scenario {
  readonly label: string;
  readonly prepare: (dir: string) => void;
  readonly git: ReadonlyArray<ReadonlyArray<string>>;
  readonly run: (repo: Repository, dir: string) => Promise<unknown>;
}

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    label: 'a rebase replaying two picks and finishing',
    prepare: twoCleanPicks,
    git: [['rebase', 'main']],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    label: 'a rebase stopping on a conflict at its second pick',
    prepare: conflictAtSecondPick,
    git: [['rebase', 'main']],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    label: 'a rebase stopping on a conflict at its first pick',
    prepare: conflictAtFirstPick,
    git: [['rebase', 'u5']],
    run: (repo) => repo.rebase.run({ upstream: 'u5' }),
  },
  {
    label: 'a rebase continued after resolving its stop',
    prepare: (dir) => {
      conflictBeforeAThirdPick(dir);
      gitRun(dir, ['rebase', 'main']);
      resolveStop(dir);
    },
    git: [['rebase', '--continue']],
    run: (repo) => repo.rebase.continue(),
  },
  {
    label: 'a rebase whose second pick fast-forwards',
    prepare: twoCleanPicks,
    git: [['rebase', '--onto', 'topic~1', 'main']],
    run: (repo) => repo.rebase.run({ upstream: 'main', onto: 'topic~1' }),
  },
  {
    label: 'a rebase dropping its only pick as empty',
    prepare: dropAfterOnto,
    git: [['rebase', '--onto', 'twin', 'base']],
    run: (repo) => repo.rebase.run({ upstream: 'base', onto: 'twin' }),
  },
  {
    label: 'a lone cherry-pick stopping on a conflict',
    prepare: pastTheStaleHead,
    git: [['cherry-pick', 'u5']],
    run: (repo) => repo.cherryPick.run({ commits: ['u5'] }),
  },
  {
    label: 'a lone cherry-pick ending empty',
    prepare: alreadyPicked,
    git: [['cherry-pick', 'dup']],
    run: (repo) => repo.cherryPick.run({ commits: ['dup'] }),
  },
  {
    label: 'a lone revert stopping on a conflict',
    prepare: pastTheStaleHead,
    git: [['revert', '--no-edit', 'HEAD~2']],
    run: (repo) => repo.revert.run({ commits: ['HEAD~2'] }),
  },
];

const STATES: ReadonlyArray<StateName> = ['sequenceBare', 'sequenceDone', 'none'];

const ROWS = SCENARIOS.flatMap((scenario) =>
  STATES.map((state) => ({ ...scenario, state, label: `${state} ${scenario.label}` })),
);

let stateRoot: StateRoot;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  stateRoot = createStateRoot('abort-safety', 'flat');
});

afterAll(() => {
  if (stateRoot !== undefined) rmSync(stateRoot.root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('abort-safety beside a foreign sequencer interop', () => {
  describe.each(ROWS)('Given $state holds a sequencer, and $label runs', (row) => {
    describe('When both tools run it', () => {
      it('Then tsgit leaves the same state as git, abort-safety included', async () => {
        // Arrange
        const { gitDir, tsDir } = twinsOf(stateRoot, row.state, row.label);
        for (const dir of [gitDir, tsDir]) row.prepare(dir);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(EPOCH * 1000);
        const sut = row;

        // Act
        for (const args of sut.git) gitRun(gitDir, args);
        await sut.run(await open({ cwd: tsDir }), tsDir);

        // Assert
        expect(stateDump(tsDir)).toEqual(stateDump(gitDir));
        expect(existsSync(path.join(tsDir, '.git', 'sequencer'))).toBe(row.state !== 'none');
      });
    });
  });
});
