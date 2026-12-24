/**
 * Cross-tool interop — a rebase, cherry-pick or revert that stops on a commit whose text is not
 * UTF-8. git and tsgit each stop on their copy of one history, and the state they leave is compared
 * byte for byte, as are the commits they make when told to go on.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a stopped rebase, cherry-pick or revert keeps the bytes of the commit text
 *   interopSurface: rebase
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  amendRaw,
  cleanHistory,
  commitOf,
  conflictHistory,
  expectSameBytes,
  expectSameTextState,
  forkedAt,
  onMain,
  RAW_MESSAGE,
  rebaseBoth,
  runBoth,
  type TodoLine,
  type Twins,
  utf8CleanHistory,
  utf8ConflictHistory,
} from './commit-text-fixtures.js';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import {
  buildTwins,
  commitAll,
  DATED_ENV,
  disposeStops,
  expectSameState,
  git,
  resolveConflict,
  write,
} from './rebase-patch-fixtures.js';

const SETUP_TIMEOUT = 60_000;
const EPOCH_MILLIS = 1_700_000_000_000;

const EDIT_FIRST: ReadonlyArray<TodoLine> = [
  { action: 'edit', rev: 'side~1' },
  { action: 'pick', rev: 'side' },
];

const expectGitStops = (
  dir: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = DATED_ENV,
): void => {
  const { exitCode } = tryRunGitWithExit(['-C', dir, ...args], { env });
  expect(exitCode).not.toBe(0);
};

const conflictStop = (build: (dir: string) => void): Promise<Twins> =>
  runBoth({
    build,
    theirs: (dir) => expectGitStops(dir, ['rebase', 'main']),
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
  });

const rangePickStop = (): Promise<Twins> =>
  runBoth({
    build: onMain(conflictHistory('raw')),
    theirs: (dir) => expectGitStops(dir, ['cherry-pick', 'side~2..side']),
    ours: (repo) => repo.cherryPick.run({ commits: ['side~2..side'] }),
  });

const revertStop = (): Promise<Twins> =>
  runBoth({
    build: onMain(conflictHistory('raw')),
    theirs: (dir, { first }) => expectGitStops(dir, ['revert', first]),
    ours: (repo, { first }) => repo.revert.run({ commits: [first] }),
  });

/** side's first commit applies to main and its second conflicts. */
const squashConflictHistory = (dir: string): void => {
  forkedAt(dir, 'c', 'main\n');
  write(dir, 'a', 'a\n');
  commitAll(dir, 'a');
  amendRaw(dir, 'raw', RAW_MESSAGE);
  write(dir, 'c', 'side\n');
  commitAll(dir, 'side');
  amendRaw(dir, 'raw', 'n\xE9xt\n');
};

/** git's `sequence.editor`: turns the second pick of its todo into a squash. */
const SQUASH_SECOND = `sequence.editor=f() { LC_ALL=C sed -e '2s/^pick/squash/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`;

const squashStop = (): Promise<Twins> =>
  runBoth({
    build: squashConflictHistory,
    theirs: (dir) => {
      const { GIT_SEQUENCE_EDITOR: _ignored, ...env } = DATED_ENV;
      expectGitStops(dir, ['-c', SQUASH_SECOND, 'rebase', '-i', 'main'], env);
    },
    ours: (repo, { first, second }) =>
      repo.rebase.run({
        upstream: 'main',
        interactive: [
          { action: 'pick', oid: first },
          { action: 'squash', oid: second },
        ],
      }),
  });

interface Resumption {
  readonly stop: () => Promise<Twins>;
  readonly command: 'cherry-pick' | 'revert';
  readonly ours: (repo: Repository) => Promise<unknown>;
}

/** Resolves the conflict of a stop on both copies and lets each tool go on, under one clock. */
const continued = async ({ stop, command, ours }: Resumption): Promise<Twins> => {
  const twins = await stop();
  resolveConflict(twins.theirs);
  resolveConflict(twins.ours);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLIS);
  try {
    git(twins.theirs, command, '--continue');
    const repo = await openRepository({ cwd: twins.ours });
    try {
      await ours(repo);
    } finally {
      await repo.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
  return twins;
};

const editStop = async (build: (dir: string) => void): Promise<Twins> => {
  const twins = buildTwins(build);
  await rebaseBoth(twins, EDIT_FIRST);
  return twins;
};

interface Row {
  readonly label: string;
  readonly expectState: (twins: Twins) => void;
  readonly stop: () => Promise<Twins>;
}

const expectRawState = (twins: Twins): void => expectSameTextState(twins, 'raw');

const CONFLICTS: ReadonlyArray<Row> = [
  {
    label: 'a raw commit',
    expectState: expectRawState,
    stop: () => conflictStop(conflictHistory('raw')),
  },
  {
    label: 'a UTF-8 commit',
    expectState: expectSameState,
    stop: () => conflictStop(utf8ConflictHistory),
  },
];

const EDITS: ReadonlyArray<Row> = [
  {
    label: 'a raw commit',
    expectState: expectRawState,
    stop: () => editStop(cleanHistory('raw')),
  },
  {
    label: 'a UTF-8 commit',
    expectState: expectSameState,
    stop: () => editStop(utf8CleanHistory),
  },
];

const STOPPED_SEQUENCES: ReadonlyArray<Row> = [
  {
    label: 'a range of raw commits to cherry-pick',
    expectState: expectRawState,
    stop: rangePickStop,
  },
  { label: 'a raw commit to revert', expectState: expectRawState, stop: revertStop },
  { label: 'a raw squash that conflicts', expectState: expectRawState, stop: squashStop },
];

interface ResumedRow extends Resumption {
  readonly label: string;
  /** The commits the resumed command makes. */
  readonly made: ReadonlyArray<string>;
}

const RESUMED: ReadonlyArray<ResumedRow> = [
  {
    label: 'a stopped cherry-pick of raw commits',
    stop: rangePickStop,
    command: 'cherry-pick',
    ours: (repo) => repo.cherryPick.continue(),
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: 'a stopped revert of a raw commit',
    stop: revertStop,
    command: 'revert',
    ours: (repo) => repo.revert.continue(),
    made: ['HEAD'],
  },
];

const conflicted = (dir: string): Uint8Array => readFileSync(path.join(dir, 'c'));

describe.skipIf(!GIT_AVAILABLE)('integration — a rebase stop on text that is not UTF-8', () => {
  afterAll(() => {
    disposeStops();
  });

  describe.each(CONFLICTS)('Given $label that conflicts', ({ expectState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      twins = await stop();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const sut = expectState;

        // Act + Assert
        sut(twins);
      });

      it('Then the conflicted file is the one git writes', () => {
        // Arrange
        const sut = conflicted;

        // Act
        const result = sut(twins.ours);

        // Assert
        expectSameBytes(result, sut(twins.theirs));
      });
    });
  });

  describe.each(EDITS)('Given $label to edit', ({ expectState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      twins = await stop();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const sut = expectState;

        // Act + Assert
        sut(twins);
      });
    });
  });

  describe.each(STOPPED_SEQUENCES)('Given $label', ({ expectState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      twins = await stop();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const sut = expectState;

        // Act + Assert
        sut(twins);
      });
    });
  });

  describe.each(RESUMED)('Given $label, resolved', (row) => {
    let twins: Twins;

    beforeAll(async () => {
      twins = await continued(row);
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each continue', () => {
      it.each(row.made)('Then tsgit writes the commit git writes at %s', (rev) => {
        // Arrange
        const sut = commitOf;

        // Act
        const result = sut(twins.ours, rev);

        // Assert
        expectSameBytes(result, sut(twins.theirs, rev));
      });

      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const sut = expectRawState;

        // Act + Assert
        sut(twins);
      });
    });
  });
});
