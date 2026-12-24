/**
 * What a rebase leaves behind when git dies while it makes a stop's patch, or when a hook refuses
 * a reworded message: the state files, and what a later `--continue` makes of them.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a rebase stop git dies over leaves git's state files and resumes as git's does
 *   interopSurface: rebaseMerge
 */
import { appendFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GIT_AVAILABLE } from './interop-helpers.js';
import {
  clearHookFlags,
  installHookLog,
  installPostRewriteLog,
  rewriteGroups,
  setHookFlag,
} from './rebase-hook-log.js';
import {
  disposeStops,
  EDIT,
  EDIT_REPLAYED,
  EDIT_TWICE,
  expectSamePatch,
  expectSameState,
  GIT_FATAL,
  git,
  gitlink,
  headOf,
  type Line,
  type PatchRow,
  patchOf,
  resolveConflict,
  resumeBoth,
  STOPS,
  type Stop,
  type StopRun,
  stopBoth,
  write,
} from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

const inBoth = (run: StopRun, step: (dir: string) => void): void => {
  for (const dir of [run.theirs, run.ours]) step(dir);
};

const appendIgnore =
  (line: string) =>
  (dir: string): void =>
    appendFileSync(path.join(dir, '.git', 'config'), `[submodule "ns"]\n\t${line}\n`);

const VALUES = [
  { line: 'ignore = bogus', code: 'CONFIG_INVALID_ENUM_VALUE' },
  { line: 'ignore', code: 'CONFIG_MISSING_VALUE' },
];

const MODULES = '[submodule "ns"]\n\tpath = s\n\turl = ./x\n';

/** Two commits that conflict, the second one adding the gitlink. */
const LATER_LINK: PatchRow = {
  label: 'a link the second commit adds',
  base: (dir) => write(dir, '.gitmodules', MODULES),
  side: () => {},
  next: (dir) => {
    write(dir, 'c', 'next\n');
    gitlink(dir, 's', '1'.repeat(40));
  },
};

const MOVED_LINK: PatchRow = {
  label: 'a link the only commit moves',
  base: (dir) => {
    write(dir, '.gitmodules', MODULES);
    gitlink(dir, 's', '1'.repeat(40));
  },
  side: (dir) => gitlink(dir, 's', '2'.repeat(40)),
};

const logOf = (dir: string): string => git(dir, 'log', '--format=%s', 'HEAD');

/** A reword of side's commit a commit-msg hook refuses, over what `arrange` lays out. */
const refusedReword = (name: string, over: Stop): Stop => ({
  name,
  arrange: (dir) => {
    const { upstream } = over.arrange(dir);
    installHookLog(dir, ['commit-msg']);
    setHookFlag(dir, 'fail', 'commit-msg');
    return { upstream, todo: [{ action: 'reword', rev: 'side' }] };
  },
});

const REWORDS = [
  refusedReword('a fast-forwarded reword', EDIT),
  refusedReword('a replayed reword', EDIT_REPLAYED),
];

const HEADED: PatchRow = { label: 'a file', side: () => {} };

const HEADED_INVALID: PatchRow = { ...HEADED, config: [['diff.default.xfuncname', '(']] };

/** An `edit` of side's commit that fast-forwards, then `after` over a second commit. */
const editBefore = (after: ReadonlyArray<Line['action']>): Stop => ({
  name: 'an edit before other lines',
  arrange: (dir) => {
    write(dir, 'later', 'later\n');
    git(dir, 'add', 'later');
    git(dir, 'commit', '-q', '-m', 'later');
    return {
      upstream: 'main~1',
      todo: [
        { action: 'edit', rev: 'side~1' },
        ...after.map((action) => ({ action, rev: 'side' })),
      ],
    };
  },
});

const LINES_AFTER_AN_EDIT: ReadonlyArray<{
  readonly label: string;
  readonly after: ReadonlyArray<Line['action']>;
}> = [
  { label: 'no line', after: [] },
  { label: 'a pick', after: ['pick'] },
  { label: 'a squash', after: ['squash'] },
  { label: 'a fixup', after: ['fixup'] },
];

describe.skipIf(!GIT_AVAILABLE)('rebase stops git dies over', () => {
  afterEach(() => vi.useRealTimers());
  afterAll(disposeStops);

  describe.each(VALUES)('Given "$line" added at a stop before a link is met', ({ line, code }) => {
    describe.each(STOPS)('When both tools resolve and continue $name', (stop) => {
      it(
        "Then both refuse and leave git's state",
        async () => {
          // Arrange
          const run = await stopBoth(LATER_LINK, stop);
          inBoth(run, resolveConflict);
          inBoth(run, appendIgnore(line));
          const sut = resumeBoth;

          // Act
          const result = await sut(run, 'continue');

          // Assert
          expect(result).toEqual({ exitCode: GIT_FATAL, outcome: code });
          expect(patchOf(run.theirs).length).toBe(0);
          expectSamePatch(run);
          expectSameState(run);
        },
        ROW_TIMEOUT,
      );

      it(
        'Then both finish on the same commits once the value is good',
        async () => {
          // Arrange
          const run = await stopBoth(LATER_LINK, stop);
          inBoth(run, resolveConflict);
          inBoth(run, appendIgnore(line));
          await resumeBoth(run, 'continue');
          inBoth(run, (dir) => {
            git(dir, 'config', '--replace-all', 'submodule.ns.ignore', 'none');
            write(dir, 'c', 'resolved again\n');
            git(dir, 'add', 'c');
          });
          const sut = resumeBoth;

          // Act
          const result = await sut(run, 'continue');

          // Assert
          expect(result).toEqual({ exitCode: 0, outcome: 'rebased' });
          expect(logOf(run.theirs)).toBe('next\nside\nmain\nbase\n');
          expect(headOf(run.ours)).toBe(headOf(run.theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools edit the commit that moves the link', () => {
      it(
        "Then both refuse at the stop and leave git's state",
        async () => {
          // Arrange
          const row: PatchRow = { ...MOVED_LINK, main: appendIgnore(line) };
          const sut = stopBoth;

          // Act
          const result = await sut(row, EDIT);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([GIT_FATAL, code]);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a second edit whose parent-side blob is missing', () => {
    describe('When both tools continue into it', () => {
      it(
        "Then both refuse and leave git's state",
        async () => {
          // Arrange
          const row: PatchRow = {
            label: 'a file each commit rewrites',
            side: (dir) => write(dir, 't', 'parent side\n'),
            next: (dir) => write(dir, 't', 'picked\n'),
          };
          const run = await stopBoth(row, EDIT_TWICE);
          inBoth(run, (dir) => {
            const blob = git(dir, 'rev-parse', 'side~1:t').trim();
            rmSync(path.join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
          });
          const sut = resumeBoth;

          // Act
          const result = await sut(run, 'continue');

          // Assert
          expect(result).toEqual({ exitCode: GIT_FATAL, outcome: 'OBJECT_NOT_FOUND' });
          expectSameState(run);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(LINES_AFTER_AN_EDIT)('Given a refused edit before $label', ({ after }) => {
    describe.each(['continue', 'skip'] as const)('When both tools mend it and %s', (step) => {
      it(
        'Then both tell post-rewrite the same commits',
        async () => {
          // Arrange
          const run = await stopBoth(HEADED_INVALID, editBefore(after));
          inBoth(run, installPostRewriteLog);
          inBoth(run, (dir) => git(dir, 'config', 'diff.default.xfuncname', '^x'));
          const sut = resumeBoth;

          // Act
          const result = await sut(run, step);

          // Assert
          expect(result).toEqual({ exitCode: 0, outcome: 'rebased' });
          expect(headOf(run.ours)).toBe(headOf(run.theirs));
          expect(rewriteGroups(run.ours)).toEqual(rewriteGroups(run.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([EDIT, EDIT_REPLAYED])('Given $name over a valid patch', (stop) => {
    describe('When both tools stop on it', () => {
      it(
        "Then both leave git's state",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(HEADED, stop);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([0, 'stopped']);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(REWORDS)('Given $name a commit-msg hook refuses', (stop) => {
    describe('When both tools stop on it', () => {
      it(
        "Then both leave git's state",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(HEADED, stop);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([1, 'HOOK_FAILED']);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools stage a file and continue', () => {
      it(
        'Then both finish on the same HEAD',
        async () => {
          // Arrange
          const run = await stopBoth(HEADED, stop);
          inBoth(run, clearHookFlags);
          inBoth(run, (dir) => {
            write(dir, 'extra', 'extra\n');
            git(dir, 'add', 'extra');
          });
          const sut = resumeBoth;

          // Act
          const result = await sut(run, 'continue');

          // Assert
          expect(result).toEqual({ exitCode: 0, outcome: 'rebased' });
          expect(headOf(run.ours)).toBe(headOf(run.theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When its heading pattern does not compile either', () => {
      it(
        "Then both refuse the pattern and leave git's state",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(HEADED_INVALID, stop);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([
            GIT_FATAL,
            'INVALID_HUNK_HEADING_PATTERN',
          ]);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
