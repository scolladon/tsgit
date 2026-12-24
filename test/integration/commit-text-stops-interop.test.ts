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
import type { ObjectId } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  amendRaw,
  cleanHistory,
  commitOf,
  conflictHistory,
  editMsgOf,
  expectSameBytes,
  expectSameTextState,
  forkedAt,
  onMain,
  RAW_MESSAGE,
  rebaseBoth,
  runBoth,
  type Scenario,
  type TodoLine,
  type Twins,
  utf8CleanHistory,
  utf8ConflictHistory,
} from './commit-text-fixtures.js';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import { gitRebaseStep } from './rebase-hook-log.js';
import {
  buildTwins,
  commitAll,
  DATED_ENV,
  disposeStops,
  expectSameState,
  git,
  resolveConflict,
  stateOf,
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

const conflictRebase = (build: (dir: string) => void): Scenario => ({
  build,
  theirs: (dir) => expectGitStops(dir, ['rebase', 'main']),
  ours: (repo) => repo.rebase.run({ upstream: 'main' }),
});

const conflictStop = (build: (dir: string) => void): Promise<Twins> =>
  runBoth(conflictRebase(build));

const RANGE_PICK: Scenario = {
  build: onMain(conflictHistory('raw')),
  theirs: (dir) => expectGitStops(dir, ['cherry-pick', 'side~2..side']),
  ours: (repo) => repo.cherryPick.run({ commits: ['side~2..side'] }),
};

const rangePickStop = (): Promise<Twins> => runBoth(RANGE_PICK);

const REVERT: Scenario = {
  build: onMain(conflictHistory('raw')),
  theirs: (dir, { first }) => expectGitStops(dir, ['revert', first]),
  ours: (repo, { first }) => repo.revert.run({ commits: [first] }),
};

const revertStop = (): Promise<Twins> => runBoth(REVERT);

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

const SQUASH_CONFLICT: Scenario = {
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
};

const squashStop = (): Promise<Twins> => runBoth(SQUASH_CONFLICT);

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

/** A change staged at an edit stop, which `--continue` amends the commit with. */
const stageChange = (dir: string): void => {
  write(dir, 'extra', 'extra\n');
  git(dir, 'add', 'extra');
};

/** The message of an edit stop rewritten by hand, with a byte outside UTF-8. */
const rewriteByHand = (dir: string): void => {
  write(dir, path.join('.git', 'rebase-merge', 'message'), Buffer.from('h\xE9nd\n', 'latin1'));
  stageChange(dir);
};

/** Runs `act` under the clock the stops were made with. */
const underOneClock = async (act: () => Promise<void>): Promise<void> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH_MILLIS);
  try {
    await act();
  } finally {
    vi.useRealTimers();
  }
};

const withRepository = async (
  dir: string,
  act: (repo: Repository) => Promise<unknown>,
): Promise<void> => {
  const repo = await openRepository({ cwd: dir });
  try {
    await act(repo);
  } finally {
    await repo.dispose();
  }
};

interface Concluded {
  readonly label: string;
  readonly stop: () => Promise<Twins>;
  /** What the caller does at the stop, on each copy. */
  readonly arrange: (dir: string) => void;
  readonly theirs: (dir: string) => void;
  readonly ours: (repo: Repository) => Promise<unknown>;
}

const concluded = async ({ stop, arrange, theirs, ours }: Concluded): Promise<Twins> => {
  const twins = await stop();
  arrange(twins.theirs);
  arrange(twins.ours);
  await underOneClock(async () => {
    theirs(twins.theirs);
    await withRepository(twins.ours, ours);
  });
  return twins;
};

const gitContinuesRebase = (dir: string): void => {
  expect(gitRebaseStep(dir, '--continue').exitCode).toBe(0);
};

const rebaseContinued = {
  theirs: gitContinuesRebase,
  ours: (repo: Repository) => repo.rebase.continue(),
};

const rawEditStop = (): Promise<Twins> => editStop(cleanHistory('raw'));

const CONCLUDED: ReadonlyArray<Concluded> = [
  { label: 'a raw edit stop', stop: rawEditStop, arrange: stageChange, ...rebaseContinued },
  {
    label: 'an edit stop whose message is rewritten by hand',
    stop: rawEditStop,
    arrange: rewriteByHand,
    ...rebaseContinued,
  },
  {
    label: 'a raw conflict stop',
    stop: () => conflictStop(conflictHistory('raw')),
    arrange: resolveConflict,
    ...rebaseContinued,
  },
  {
    label: 'a raw squash conflict stop',
    stop: squashStop,
    arrange: resolveConflict,
    ...rebaseContinued,
  },
  {
    label: 'a stopped cherry-pick range concluded by commit',
    stop: rangePickStop,
    arrange: resolveConflict,
    theirs: (dir) => git(dir, 'commit', '-q', '--no-edit', '--cleanup=strip'),
    ours: (repo) => repo.commit({ message: '' }),
  },
];

/** git's `sequence.editor`: turns the first pick of its todo into an edit. */
const EDIT_FIRST_EDITOR = `sequence.editor=f() { LC_ALL=C sed '1s/^pick/edit/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`;

const EDIT_REBASE: Scenario = {
  build: cleanHistory('raw'),
  theirs: (dir) => {
    const { GIT_SEQUENCE_EDITOR: _ignored, ...env } = DATED_ENV;
    expect(
      tryRunGitWithExit(['-C', dir, '-c', EDIT_FIRST_EDITOR, 'rebase', '-i', 'main'], { env }),
    ).toMatchObject({ exitCode: 0 });
  },
  ours: (repo, { first, second }) =>
    repo.rebase.run({
      upstream: 'main',
      interactive: [
        { action: 'edit', oid: first },
        { action: 'pick', oid: second },
      ],
    }),
};

/** A stop either tool can make and either tool can go on from. */
interface Handover extends Scenario {
  readonly arrange: (dir: string) => void;
  readonly goOn: {
    readonly theirs: (dir: string) => void;
    readonly ours: (repo: Repository) => Promise<unknown>;
  };
  readonly made: ReadonlyArray<string>;
}

const HANDOVERS: ReadonlyArray<Handover & { readonly label: string }> = [
  {
    label: 'a raw edit stop',
    ...EDIT_REBASE,
    arrange: stageChange,
    goOn: rebaseContinued,
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: 'a raw conflict stop',
    ...conflictRebase(conflictHistory('raw')),
    arrange: resolveConflict,
    goOn: rebaseContinued,
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: 'a raw squash conflict stop',
    ...SQUASH_CONFLICT,
    arrange: resolveConflict,
    goOn: rebaseContinued,
    made: ['HEAD'],
  },
  {
    label: 'a stopped cherry-pick of raw commits',
    ...RANGE_PICK,
    arrange: resolveConflict,
    goOn: {
      theirs: (dir) => git(dir, 'cherry-pick', '--continue'),
      ours: (repo) => repo.cherryPick.continue(),
    },
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: 'a stopped revert of a raw commit',
    ...REVERT,
    arrange: resolveConflict,
    goOn: {
      theirs: (dir) => git(dir, 'revert', '--continue'),
      ours: (repo) => repo.revert.continue(),
    },
    made: ['HEAD'],
  },
];

type Tool = 'git' | 'tsgit';

interface Direction {
  readonly starter: Tool;
  readonly finisher: Tool;
}

const DIRECTIONS: ReadonlyArray<Direction> = [
  { starter: 'git', finisher: 'tsgit' },
  { starter: 'tsgit', finisher: 'git' },
];

/** git alone on one copy; on the other, `starter` stops and `finisher` goes on. */
const handedOver = async (handover: Handover, { starter, finisher }: Direction): Promise<Twins> => {
  const { build, theirs, ours, arrange, goOn } = handover;
  const twins = buildTwins(build);
  const picked = {
    first: git(twins.theirs, 'rev-parse', 'side~1').trim() as ObjectId,
    second: git(twins.theirs, 'rev-parse', 'side').trim() as ObjectId,
  };
  await underOneClock(async () => {
    theirs(twins.theirs, picked);
    if (starter === 'git') theirs(twins.ours, picked);
    else await withRepository(twins.ours, (repo) => ours(repo, picked));
    arrange(twins.theirs);
    arrange(twins.ours);
    goOn.theirs(twins.theirs);
    if (finisher === 'git') goOn.theirs(twins.ours);
    else await withRepository(twins.ours, goOn.ours);
  });
  return twins;
};

/** Every reflog, each line cut before its subject: the ids, who and when. */
const loggedIds = (dir: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(stateOf(dir))
      .filter(([name]) => name.startsWith('logs/'))
      .map(([name, content]) => [name, content.replace(/\t.*$/gm, '')]),
  );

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

  describe.each(CONCLUDED)('Given $label', (row) => {
    let twins: Twins;

    beforeAll(async () => {
      twins = await concluded(row);
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each go on', () => {
      it('Then tsgit writes the commit git writes', () => {
        // Arrange
        const sut = commitOf;

        // Act
        const result = sut(twins.ours);

        // Assert
        expectSameBytes(result, sut(twins.theirs));
      });

      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const sut = expectRawState;

        // Act + Assert
        sut(twins);
      });

      it('Then tsgit leaves the COMMIT_EDITMSG git leaves', () => {
        // Arrange
        const sut = editMsgOf;

        // Act
        const result = sut(twins.ours);

        // Assert
        expect(result).toBe(sut(twins.theirs));
      });
    });
  });

  describe.each(HANDOVERS)('Given $label that changes hands', (row) => {
    describe.each(DIRECTIONS)('When $starter stops and $finisher goes on', (direction) => {
      let twins: Twins;

      beforeAll(async () => {
        twins = await handedOver(row, direction);
      }, SETUP_TIMEOUT);

      it.each(row.made)('Then the commit at %s is the one git alone makes', (rev) => {
        // Arrange
        const sut = commitOf;

        // Act
        const result = sut(twins.ours, rev);

        // Assert
        expectSameBytes(result, sut(twins.theirs, rev));
      });

      it('Then the logs name the ids git alone logs', () => {
        // Arrange
        const sut = loggedIds;

        // Act
        const result = sut(twins.ours);

        // Assert
        expect(result).toEqual(sut(twins.theirs));
      });
    });
  });
});
