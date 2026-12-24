/**
 * Cross-tool interop — a rebase that stops on a commit whose text is not UTF-8. git and tsgit each
 * stop on their copy of one history, and the state they leave is compared byte for byte.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a stopped rebase keeps the bytes of the commit text in its state files
 *   interopSurface: rebase
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanHistory,
  conflictHistory,
  expectSameBytes,
  expectSameTextState,
  rebaseBoth,
  runBoth,
  type TodoLine,
  type Twins,
  utf8CleanHistory,
  utf8ConflictHistory,
} from './commit-text-fixtures.js';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import { buildTwins, DATED_ENV, disposeStops, expectSameState } from './rebase-patch-fixtures.js';

const SETUP_TIMEOUT = 60_000;

const EDIT_FIRST: ReadonlyArray<TodoLine> = [
  { action: 'edit', rev: 'side~1' },
  { action: 'pick', rev: 'side' },
];

const conflictStop = (build: (dir: string) => void): Promise<Twins> =>
  runBoth({
    build,
    theirs: (dir) => {
      const { exitCode } = tryRunGitWithExit(['-C', dir, 'rebase', 'main'], { env: DATED_ENV });
      expect(exitCode).not.toBe(0);
    },
    ours: (repo) => repo.rebase.run({ upstream: 'main' }),
  });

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
});
