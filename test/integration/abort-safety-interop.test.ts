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
import type { RebaseInstruction, Repository } from '../../src/index.node.js';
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

const untrackedInTheWayOfFirstPick = (dir: string): void => {
  pastTheStaleHead(dir);
  startTopic(dir);
  commitFile(dir, 'gone', 'one\n', 'p1');
  gitRun(dir, ['rm', '-q', 'gone']);
  gitRun(dir, ['commit', '-qm', 'p2']);
  write(dir, 'gone', 'untracked\n');
};

const untrackedInTheWayOfAPick = (dir: string): void => {
  pastTheStaleHead(dir);
  gitRun(dir, ['checkout', '-q', '-f', '-B', 'adds', 'base']);
  commitFile(dir, 'gone', 'one\n', 'adds');
  gitRun(dir, ['checkout', '-q', '-f', 'main']);
  write(dir, 'gone', 'untracked\n');
};

const untrackedInTheWayOfARevert = (dir: string): void => {
  pastTheStaleHead(dir);
  commitFile(dir, 'gone', 'one\n', 'adds');
  gitRun(dir, ['rm', '-q', 'gone']);
  gitRun(dir, ['commit', '-qm', 'removes']);
  write(dir, 'gone', 'untracked\n');
};

const dirtyFileUnderAPick = (dir: string): void => {
  pastTheStaleHead(dir);
  gitRun(dir, ['checkout', '-q', '-f', '-B', 'edits', 'main']);
  commitFile(dir, 'extra', 'edited\n', 'edits');
  gitRun(dir, ['checkout', '-q', '-f', 'main']);
  write(dir, 'extra', 'extra\ndirty\n');
};

const alreadyPicked = (dir: string): void => {
  gitRun(dir, ['checkout', '-q', '-f', '-B', 'dup', 'base']);
  commitFile(dir, 'c', 'main2\n', 'dup');
  gitRun(dir, ['checkout', '-q', '-f', 'main']);
  pastTheStaleHead(dir);
};

const INTERACTIVE_REBASE = ['-c', 'sequence.editor=true', 'rebase', '-i', 'main'];

const picks = (...commits: ReadonlyArray<string>): ReadonlyArray<RebaseInstruction> =>
  commits.map((oid) => ({ action: 'pick', oid }));

/** `rebase -i main` with every line after the first turned into `action`. */
const meldingRebase = (action: 'squash' | 'fixup'): ReadonlyArray<string> => [
  '-c',
  'core.editor=true',
  '-c',
  `sequence.editor=perl -pi -e 's/^pick/${action}/ if $. > 1'`,
  'rebase',
  '-i',
  'main',
];

const melds = (
  action: 'squash' | 'fixup',
  first: string,
  ...members: ReadonlyArray<string>
): ReadonlyArray<RebaseInstruction> => [
  { action: 'pick', oid: first },
  ...members.map((oid) => ({ action, oid })),
];

interface Scenario {
  readonly label: string;
  readonly prepare: (dir: string) => void;
  readonly git: ReadonlyArray<ReadonlyArray<string>>;
  readonly run: (repo: Repository, dir: string) => Promise<unknown>;
  /** The run ends in a refusal, which git reports by exiting non-zero. */
  readonly refused?: true;
  /** The files the refusal names as dirty; the refusal names `gone` when absent. */
  readonly dirty?: ReadonlyArray<string>;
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
    label: 'a rebase refused at its first pick over an untracked file',
    prepare: untrackedInTheWayOfFirstPick,
    git: [['rebase', 'main']],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
    refused: true,
  },
  {
    label: 'an interactive rebase refused at its first pick over an untracked file',
    prepare: untrackedInTheWayOfFirstPick,
    git: [INTERACTIVE_REBASE],
    run: (repo) => repo.rebase.run({ upstream: 'main', interactive: picks('topic~1', 'topic') }),
    refused: true,
  },
  {
    label: 'an interactive rebase replaying two picks and finishing',
    prepare: twoCleanPicks,
    git: [INTERACTIVE_REBASE],
    run: (repo) => repo.rebase.run({ upstream: 'main', interactive: picks('topic~1', 'topic') }),
  },
  {
    label: 'an interactive rebase stopping on a conflict at its second pick',
    prepare: conflictAtSecondPick,
    git: [INTERACTIVE_REBASE],
    run: (repo) => repo.rebase.run({ upstream: 'main', interactive: picks('topic~1', 'topic') }),
  },
  {
    label: 'an interactive rebase stopping to edit its first pick',
    prepare: twoCleanPicks,
    git: [['-c', `sequence.editor=perl -pi -e 's/^pick/edit/ if $. == 1'`, 'rebase', '-i', 'main']],
    run: (repo) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [
          { action: 'edit', oid: 'topic~1' },
          { action: 'pick', oid: 'topic' },
        ],
      }),
  },
  {
    label: 'an interactive rebase stopping on its only pick, empty',
    prepare: dropAfterOnto,
    git: [['-c', 'sequence.editor=true', 'rebase', '-i', '--onto', 'twin', 'base']],
    run: (repo) =>
      repo.rebase.run({
        upstream: 'base',
        onto: 'twin',
        interactive: picks('topic'),
      }),
  },
  {
    label: 'an interactive rebase melding a fixup and finishing',
    prepare: twoCleanPicks,
    git: [meldingRebase('fixup')],
    run: (repo) =>
      repo.rebase.run({ upstream: 'main', interactive: melds('fixup', 'topic~1', 'topic') }),
  },
  {
    label: 'an interactive rebase melding a squash and finishing',
    prepare: twoCleanPicks,
    git: [meldingRebase('squash')],
    run: (repo) =>
      repo.rebase.run({ upstream: 'main', interactive: melds('squash', 'topic~1', 'topic') }),
  },
  {
    label: 'an interactive rebase stopping to edit a pick after a squash',
    prepare: (dir) => {
      twoCleanPicks(dir);
      commitFile(dir, 'p3', 'three\n', 'p3');
    },
    git: [
      [
        '-c',
        'core.editor=true',
        '-c',
        `sequence.editor=perl -pi -e 's/^pick/squash/ if $. == 2; s/^pick/edit/ if $. == 3'`,
        'rebase',
        '-i',
        'main',
      ],
    ],
    run: (repo) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [...melds('squash', 'topic~2', 'topic~1'), { action: 'edit', oid: 'topic' }],
      }),
  },
  {
    label: 'an interactive rebase dropping its last line after two reordered picks',
    prepare: (dir) => {
      twoCleanPicks(dir);
      commitFile(dir, 'p3', 'three\n', 'p3');
    },
    git: [
      [
        '-c',
        `sequence.editor=perl -0777 -pi -e 's/^(pick.*\\n)(pick.*\\n)pick/$2$1drop/'`,
        'rebase',
        '-i',
        'main',
      ],
    ],
    run: (repo) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [...picks('topic~1', 'topic~2'), { action: 'drop', oid: 'topic' }],
      }),
  },
  {
    label: 'an interactive rebase stopping on a conflict at its fixup',
    prepare: conflictAtSecondPick,
    git: [meldingRebase('fixup')],
    run: (repo) =>
      repo.rebase.run({ upstream: 'main', interactive: melds('fixup', 'topic~1', 'topic') }),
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
  {
    label: 'a lone cherry-pick refused over an untracked file',
    prepare: untrackedInTheWayOfAPick,
    git: [['cherry-pick', 'adds']],
    run: (repo) => repo.cherryPick.run({ commits: ['adds'] }),
    refused: true,
  },
  {
    label: 'a lone revert refused over an untracked file',
    prepare: untrackedInTheWayOfARevert,
    git: [['revert', '--no-edit', 'HEAD']],
    run: (repo) => repo.revert.run({ commits: ['HEAD'] }),
    refused: true,
  },
  {
    label: 'a lone no-commit cherry-pick refused over a dirty tracked file',
    prepare: dirtyFileUnderAPick,
    git: [['cherry-pick', '--no-commit', 'edits']],
    run: (repo) => repo.cherryPick.run({ commits: ['edits'], noCommit: true }),
    refused: true,
    dirty: ['extra'],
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
        const ran = sut.run(await open({ cwd: tsDir }), tsDir);
        if (sut.refused)
          await expect(ran).rejects.toMatchObject({
            data: sut.dirty
              ? { code: 'WORKING_TREE_DIRTY', localChanges: sut.dirty }
              : { code: 'WORKING_TREE_DIRTY', untracked: ['gone'] },
          });
        else await ran;

        // Assert
        expect(stateDump(tsDir)).toEqual(stateDump(gitDir));
        expect(existsSync(path.join(tsDir, '.git', 'sequencer'))).toBe(row.state !== 'none');
      });
    });
  });
});
