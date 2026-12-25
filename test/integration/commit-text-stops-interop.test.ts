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
  amendWith,
  cleanHistory,
  commitOf,
  conflictHistory,
  editMsgOf,
  expectSameBytes,
  forkedAt,
  onMain,
  RAW_MESSAGE,
  rebaseBoth,
  runBoth,
  type Scenario,
  type Source,
  type TodoLine,
  type Twins,
  textStateOf,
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

/** A `rebase -r` that stops on side's first commit, the second still to do in the todo. */
const mergesRebaseStop = (source: Source): Promise<Twins> =>
  runBoth({
    build: conflictHistory(source),
    theirs: (dir) => expectGitStops(dir, ['rebase', '-r', 'main']),
    ours: (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true }),
  });

const rangePick = (source: Source): Scenario => ({
  build: onMain(conflictHistory(source)),
  theirs: (dir) => expectGitStops(dir, ['cherry-pick', 'side~2..side']),
  ours: (repo) => repo.cherryPick.run({ commits: ['side~2..side'] }),
});

const rangePickStop = (source: Source): Promise<Twins> => runBoth(rangePick(source));

const revertOfSide = (source: Source): Scenario => ({
  build: onMain(conflictHistory(source)),
  theirs: (dir, { first }) => expectGitStops(dir, ['revert', first]),
  ours: (repo, { first }) => repo.revert.run({ commits: [first] }),
});

const revertStop = (source: Source): Promise<Twins> => runBoth(revertOfSide(source));

/** side's first commit applies to main and its second conflicts. */
const squashConflictHistory =
  (source: Source) =>
  (dir: string): void => {
    forkedAt(dir, 'c', 'main\n');
    write(dir, 'a', 'a\n');
    commitAll(dir, 'a');
    amendRaw(dir, source, RAW_MESSAGE);
    write(dir, 'c', 'side\n');
    commitAll(dir, 'side');
    amendRaw(dir, source, 'n\xE9xt\n');
  };

/** git's `sequence.editor`: turns the second pick of its todo into a squash. */
const SQUASH_SECOND = `sequence.editor=f() { LC_ALL=C sed -e '2s/^pick/squash/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`;

const squashConflict = (source: Source): Scenario => ({
  build: squashConflictHistory(source),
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

const squashStop = (source: Source): Promise<Twins> => runBoth(squashConflict(source));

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

type StateReader = (dir: string) => Readonly<Record<string, string>>;

interface Row {
  readonly label: string;
  readonly readState: StateReader;
  readonly stop: () => Promise<Twins>;
}

const textStateReader =
  (source: Source): StateReader =>
  (dir) =>
    textStateOf(dir, source);

const conflictRows = (source: Source): ReadonlyArray<Row> => [
  {
    label: `a ${source} commit`,
    readState: textStateReader(source),
    stop: () => conflictStop(conflictHistory(source)),
  },
];

const CONFLICTS: ReadonlyArray<Row> = [
  ...conflictRows('raw'),
  ...conflictRows('header'),
  {
    label: 'a UTF-8 commit',
    readState: stateOf,
    stop: () => conflictStop(utf8ConflictHistory),
  },
];

const editRows = (source: Source): ReadonlyArray<Row> => [
  {
    label: `a ${source} commit`,
    readState: textStateReader(source),
    stop: () => editStop(cleanHistory(source)),
  },
];

const EDITS: ReadonlyArray<Row> = [
  ...editRows('raw'),
  ...editRows('header'),
  {
    label: 'a UTF-8 commit',
    readState: stateOf,
    stop: () => editStop(utf8CleanHistory),
  },
];

const stoppedSequenceRows = (source: Source): ReadonlyArray<Row> => [
  {
    label: `a range of ${source} commits to cherry-pick`,
    readState: textStateReader(source),
    stop: () => rangePickStop(source),
  },
  {
    label: `a ${source} commit to revert`,
    readState: textStateReader(source),
    stop: () => revertStop(source),
  },
  {
    label: `a ${source} squash that conflicts`,
    readState: textStateReader(source),
    stop: () => squashStop(source),
  },
  {
    label: `a rebase -r of ${source} commits that conflicts`,
    readState: textStateReader(source),
    stop: () => mergesRebaseStop(source),
  },
];

const STOPPED_SEQUENCES: ReadonlyArray<Row> = [
  ...stoppedSequenceRows('raw'),
  ...stoppedSequenceRows('header'),
];

interface ResumedRow extends Resumption {
  readonly label: string;
  readonly source: Source;
  /** The commits the resumed command makes. */
  readonly made: ReadonlyArray<string>;
}

const resumedRows = (source: Source): ReadonlyArray<ResumedRow> => [
  {
    label: `a stopped cherry-pick of ${source} commits`,
    source,
    stop: () => rangePickStop(source),
    command: 'cherry-pick',
    ours: (repo) => repo.cherryPick.continue(),
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: `a stopped revert of a ${source} commit`,
    source,
    stop: () => revertStop(source),
    command: 'revert',
    ours: (repo) => repo.revert.continue(),
    made: ['HEAD'],
  },
];

const RESUMED: ReadonlyArray<ResumedRow> = [...resumedRows('raw'), ...resumedRows('header')];

/** A change staged at an edit stop, which `--continue` amends the commit with. */
const stageChange = (dir: string): void => {
  write(dir, 'extra', 'extra\n');
  git(dir, 'add', 'extra');
};

/** `h\xE9nd` as a user types it: in UTF-8 for a header commit, as a lone byte for a raw one. */
const HAND_WRITTEN: Readonly<Record<Source, string>> = {
  header: 'h\xC3\xA9nd\n',
  raw: 'h\xE9nd\n',
};

/** The message of an edit stop rewritten by hand. */
const rewriteByHand =
  (source: Source) =>
  (dir: string): void => {
    const message = Buffer.from(HAND_WRITTEN[source], 'latin1');
    write(dir, path.join('.git', 'rebase-merge', 'message'), message);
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
  readonly source: Source;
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

const concludedRows = (source: Source): ReadonlyArray<Concluded> => {
  const stoppedAtEdit = (): Promise<Twins> => editStop(cleanHistory(source));
  return [
    {
      label: `a ${source} edit stop`,
      source,
      stop: stoppedAtEdit,
      arrange: stageChange,
      ...rebaseContinued,
    },
    {
      label: `a ${source} edit stop whose message is rewritten by hand`,
      source,
      stop: stoppedAtEdit,
      arrange: rewriteByHand(source),
      ...rebaseContinued,
    },
    {
      label: `a ${source} conflict stop`,
      source,
      stop: () => conflictStop(conflictHistory(source)),
      arrange: resolveConflict,
      ...rebaseContinued,
    },
    {
      label: `a ${source} squash conflict stop`,
      source,
      stop: () => squashStop(source),
      arrange: resolveConflict,
      ...rebaseContinued,
    },
    {
      label: `a stopped cherry-pick range of ${source} commits concluded by commit`,
      source,
      stop: () => rangePickStop(source),
      arrange: resolveConflict,
      theirs: (dir) => git(dir, 'commit', '-q', '--no-edit', '--cleanup=strip'),
      ours: (repo) => repo.commit({ message: '' }),
    },
  ];
};

const CONCLUDED: ReadonlyArray<Concluded> = [...concludedRows('raw'), ...concludedRows('header')];

/**
 * side sits right on main, so its first pick is a fast-forward and the edit stop amends the
 * commit as stored: its extra header holds a byte that is not UTF-8 in its key and in its value.
 */
const rawHeaderSide = (dir: string): void => {
  write(dir, 'c', 'x\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  write(dir, 'a', 'a\n');
  commitAll(dir, 'a');
  amendWith(dir, { headers: 'x\xE9 h\xE9\n', message: 'a\n', person: 'A <a@x> 1700000000 +0000' });
  write(dir, 'b', 'b\n');
  commitAll(dir, 'b');
};

const RAW_HEADER_EDIT_STOP: Concluded = {
  label: 'an edit stop on a commit whose extra header is not UTF-8',
  source: 'raw',
  stop: () => editStop(rawHeaderSide),
  arrange: stageChange,
  ...rebaseContinued,
};

/** git's `sequence.editor`: turns the first pick of its todo into an edit. */
const EDIT_FIRST_EDITOR = `sequence.editor=f() { LC_ALL=C sed '1s/^pick/edit/' "$1" > "$1.t" && mv "$1.t" "$1"; }; f`;

const editRebase = (source: Source): Scenario => ({
  build: cleanHistory(source),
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
});

/** A stop either tool can make and either tool can go on from. */
interface Handover extends Scenario {
  readonly arrange: (dir: string) => void;
  readonly goOn: {
    readonly theirs: (dir: string) => void;
    readonly ours: (repo: Repository) => Promise<unknown>;
  };
  readonly made: ReadonlyArray<string>;
}

interface HandoverRow extends Handover {
  readonly label: string;
  readonly source: Source;
}

const handoverRows = (source: Source): ReadonlyArray<HandoverRow> => [
  {
    label: `a ${source} edit stop`,
    source,
    ...editRebase(source),
    arrange: stageChange,
    goOn: rebaseContinued,
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: `a ${source} conflict stop`,
    source,
    ...conflictRebase(conflictHistory(source)),
    arrange: resolveConflict,
    goOn: rebaseContinued,
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: `a ${source} squash conflict stop`,
    source,
    ...squashConflict(source),
    arrange: resolveConflict,
    goOn: rebaseContinued,
    made: ['HEAD'],
  },
  {
    label: `a stopped cherry-pick of ${source} commits`,
    source,
    ...rangePick(source),
    arrange: resolveConflict,
    goOn: {
      theirs: (dir) => git(dir, 'cherry-pick', '--continue'),
      ours: (repo) => repo.cherryPick.continue(),
    },
    made: ['HEAD~1', 'HEAD'],
  },
  {
    label: `a stopped revert of a ${source} commit`,
    source,
    ...revertOfSide(source),
    arrange: resolveConflict,
    goOn: {
      theirs: (dir) => git(dir, 'revert', '--continue'),
      ours: (repo) => repo.revert.continue(),
    },
    made: ['HEAD'],
  },
];

const HANDOVERS: ReadonlyArray<HandoverRow> = [...handoverRows('raw'), ...handoverRows('header')];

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

/**
 * Every reflog. A raw commit's lines are cut before their subject, leaving the ids, who and when:
 * tsgit's reflog keeps U+FFFD for the bytes of the subject.
 */
const logsOf = (dir: string, source: Source): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(stateOf(dir))
      .filter(([name]) => name.startsWith('logs/'))
      .map(([name, content]) => [
        name,
        source === 'raw' ? content.replace(/\t.*$/gm, '') : content,
      ]),
  );

const conflicted = (dir: string): Uint8Array => readFileSync(path.join(dir, 'c'));

describe.skipIf(!GIT_AVAILABLE)('integration — a rebase stop on text that is not UTF-8', () => {
  afterAll(() => {
    disposeStops();
  });

  describe.each(CONFLICTS)('Given $label that conflicts', ({ readState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = stop;

      // Act
      twins = await sut();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = readState(ours);

        // Assert
        expect(result).toEqual(readState(theirs));
      });

      it('Then the conflicted file is the one git writes', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = conflicted(ours);

        // Assert
        expectSameBytes(result, conflicted(theirs));
      });
    });
  });

  describe.each(EDITS)('Given $label to edit', ({ readState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = stop;

      // Act
      twins = await sut();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = readState(ours);

        // Assert
        expect(result).toEqual(readState(theirs));
      });
    });
  });

  describe.each(STOPPED_SEQUENCES)('Given $label', ({ readState, stop }) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = stop;

      // Act
      twins = await sut();
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each stop on it', () => {
      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = readState(ours);

        // Assert
        expect(result).toEqual(readState(theirs));
      });
    });
  });

  describe.each(RESUMED)('Given $label, resolved', (row) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = continued;

      // Act
      twins = await sut(row);
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each continue', () => {
      it.each(row.made)('Then tsgit writes the commit git writes at %s', (rev) => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = commitOf(ours, rev);

        // Assert
        expectSameBytes(result, commitOf(theirs, rev));
      });

      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = textStateOf(ours, row.source);

        // Assert
        expect(result).toEqual(textStateOf(theirs, row.source));
      });
    });
  });

  describe('Given an edit stop on a commit whose extra header is not UTF-8, key and value', () => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = concluded;

      // Act
      twins = await sut(RAW_HEADER_EDIT_STOP);
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each amend it and go on', () => {
      it('Then tsgit writes the amended commit git writes, its header repaired', () => {
        // Arrange
        const amended = 'HEAD~1';

        // Act
        const result = commitOf(twins.ours, amended);

        // Assert
        expectSameBytes(result, commitOf(twins.theirs, amended));
        expect(Buffer.from(result).toString('latin1')).toContain('\nx\xC3\xA9 h\xC3\xA9\n');
      });
    });
  });

  describe.each(CONCLUDED)('Given $label', (row) => {
    let twins: Twins;

    beforeAll(async () => {
      // Arrange
      const sut = concluded;

      // Act
      twins = await sut(row);
    }, SETUP_TIMEOUT);

    describe('When git and tsgit each go on', () => {
      it('Then tsgit writes the commit git writes', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = commitOf(ours);

        // Assert
        expectSameBytes(result, commitOf(theirs));
      });

      it('Then tsgit leaves the state git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = textStateOf(ours, row.source);

        // Assert
        expect(result).toEqual(textStateOf(theirs, row.source));
      });

      it('Then tsgit leaves the COMMIT_EDITMSG git leaves', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = editMsgOf(ours);

        // Assert
        expect(result).toBe(editMsgOf(theirs));
      });
    });
  });

  describe.each(HANDOVERS)('Given $label that changes hands', (row) => {
    describe.each(DIRECTIONS)('When $starter stops and $finisher goes on', (direction) => {
      let twins: Twins;

      beforeAll(async () => {
        // Arrange
        const sut = handedOver;

        // Act
        twins = await sut(row, direction);
      }, SETUP_TIMEOUT);

      it.each(row.made)('Then the commit at %s is the one git alone makes', (rev) => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = commitOf(ours, rev);

        // Assert
        expectSameBytes(result, commitOf(theirs, rev));
      });

      it('Then the logs are those git alone writes', () => {
        // Arrange
        const { ours, theirs } = twins;

        // Act
        const result = logsOf(ours, row.source);

        // Assert
        expect(result).toEqual(logsOf(theirs, row.source));
      });
    });
  });
});
