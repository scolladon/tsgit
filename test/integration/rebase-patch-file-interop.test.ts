/**
 * Cross-tool interop — the `rebase-merge/patch` file a stopping rebase leaves. Every row builds one
 * history, stops git on it and tsgit on a copy, and compares the two files byte for byte.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         the patch file of a stopped rebase holds the same bytes as git's
 *   interopSurface: rebaseMerge
 */

import { chmodSync, existsSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import {
  commitAll,
  DATED_ENV,
  disposeStops,
  EDIT,
  EMPTY_PICK,
  expectSamePatch,
  FIXUP,
  git,
  gitlink,
  HOOK_REFUSAL,
  outcomeOf,
  type PatchRow,
  PLAIN,
  patchOf,
  patchPathOf,
  REBASE_MERGES,
  remove,
  SQUASH,
  STOPS,
  type Stop,
  type StopRun,
  stopBoth,
  stopBothOver,
  text,
  write,
} from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

interface NestedRow extends PatchRow {
  /** git's header line of each block it keeps beside `c`. */
  readonly listed: ReadonlyArray<string>;
}

const NESTED_ROWS: ReadonlyArray<NestedRow> = [
  {
    label: 'a change inside a directory',
    base: (dir) => write(dir, 'd/y', '1\n'),
    side: (dir) => write(dir, 'd/y', '2\n'),
    listed: [],
  },
  {
    label: 'a file turned into a directory',
    base: (dir) => write(dir, 'f', 'file\n'),
    side: (dir) => {
      remove(dir, 'f');
      write(dir, 'f/x', 'x\n');
    },
    listed: ['diff --git a/f b/f'],
  },
  {
    label: 'a directory turned into a file',
    base: (dir) => write(dir, 'f/x', 'x\n'),
    side: (dir) => {
      remove(dir, 'f');
      write(dir, 'f', 'file\n');
    },
    listed: ['diff --git a/f b/f'],
  },
  {
    label: 'a rename into a directory',
    base: (dir) => write(dir, 'q', 'content\n'),
    side: (dir) => {
      remove(dir, 'q');
      write(dir, 'n/q', 'content\n');
    },
    listed: ['diff --git a/q b/q'],
  },
];

interface ShownRow extends PatchRow {
  /** Bytes git's patch must hold, so that the row shows what it names. */
  readonly shows: string;
  /** Symlinks and mode bits need a POSIX work tree. */
  readonly posixOnly?: true;
}

const OID_ONE = '1'.repeat(40);
const OID_TWO = '2'.repeat(40);
// No line starts like a function name, so git prints no hunk heading.
const LINES = Array.from({ length: 12 }, (_, i) => `${i} line\n`).join('');

const link = (dir: string, name: string, target: string): void => {
  remove(dir, name);
  symlinkSync(target, path.join(dir, name));
};

const binary = (last: number): Buffer => Buffer.from([0, 1, 2, last]);

const TOP_LEVEL_ROWS: ReadonlyArray<ShownRow> = [
  {
    label: 'a modified file',
    base: (dir) => write(dir, 't', '1\n'),
    side: (dir) => write(dir, 't', '2\n'),
    shows: '--- a/t\n+++ b/t\n',
  },
  { label: 'an added file', side: (dir) => write(dir, 't', '1\n'), shows: 'new file mode 100644' },
  {
    label: 'a deleted file',
    base: (dir) => write(dir, 't', '1\n'),
    side: (dir) => remove(dir, 't'),
    shows: 'deleted file mode 100644',
  },
  {
    label: 'a retargeted symlink',
    base: (dir) => link(dir, 'l', 'one'),
    side: (dir) => link(dir, 'l', 'two'),
    shows: ' 120000\n',
    posixOnly: true,
  },
  {
    label: 'a file turned into a symlink',
    base: (dir) => write(dir, 'l', '1\n'),
    side: (dir) => link(dir, 'l', 'one'),
    shows: 'new file mode 120000',
    posixOnly: true,
  },
  {
    label: 'a symlink turned into a file',
    base: (dir) => link(dir, 'l', 'one'),
    side: (dir) => {
      remove(dir, 'l');
      write(dir, 'l', '1\n');
    },
    shows: 'deleted file mode 120000',
    posixOnly: true,
  },
  {
    label: 'a mode and content change',
    base: (dir) => write(dir, 't', '1\n'),
    side: (dir) => {
      write(dir, 't', '2\n');
      chmodSync(path.join(dir, 't'), 0o755);
    },
    shows: 'old mode 100644\nnew mode 100755\n',
    posixOnly: true,
  },
  {
    label: 'a bumped gitlink',
    base: (dir) => gitlink(dir, 'sub', OID_ONE),
    side: (dir) => gitlink(dir, 'sub', OID_TWO),
    shows: `+Subproject commit ${OID_TWO}`,
  },
  {
    label: 'an added gitlink',
    side: (dir) => gitlink(dir, 'sub', OID_ONE),
    shows: 'new file mode 160000',
  },
  {
    label: 'a deleted gitlink',
    base: (dir) => gitlink(dir, 'sub', OID_ONE),
    side: (dir) => {
      git(dir, 'rm', '-q', '--cached', 'sub');
      remove(dir, 'sub');
    },
    shows: 'deleted file mode 160000',
  },
  {
    label: 'a file turned into a gitlink',
    base: (dir) => write(dir, 'sub', '1\n'),
    side: (dir) => gitlink(dir, 'sub', OID_ONE),
    shows: 'new file mode 160000',
  },
  {
    label: 'a gitlink turned into a file',
    base: (dir) => gitlink(dir, 'sub', OID_ONE),
    side: (dir) => {
      git(dir, 'rm', '-q', '--cached', 'sub');
      remove(dir, 'sub');
      write(dir, 'sub', '1\n');
    },
    shows: 'deleted file mode 160000',
  },
  {
    label: 'a modified binary file',
    base: (dir) => write(dir, 'b', binary(1)),
    side: (dir) => write(dir, 'b', binary(2)),
    shows: 'Binary files a/b and b/b differ',
  },
  {
    label: 'an added binary file',
    side: (dir) => write(dir, 'b', binary(1)),
    shows: 'Binary files /dev/null and b/b differ',
  },
  {
    label: 'a deleted binary file',
    base: (dir) => write(dir, 'b', binary(1)),
    side: (dir) => remove(dir, 'b'),
    shows: 'Binary files a/b and /dev/null differ',
  },
  {
    label: 'no newline at the end',
    base: (dir) => write(dir, 't', '1\n'),
    side: (dir) => write(dir, 't', '2'),
    shows: '\\ No newline at end of file',
  },
  {
    label: 'CRLF content',
    base: (dir) => write(dir, 't', '1\r\n'),
    side: (dir) => write(dir, 't', '2\r\n'),
    shows: '+2\r\n',
  },
  {
    label: 'Latin-1 content',
    base: (dir) => write(dir, 't', text('\xe8\n')),
    side: (dir) => write(dir, 't', text('\xe9\n')),
    shows: '+\xe9\n',
  },
];

/** git detects neither renames nor copies for this file, whatever `diff.renames` says. */
const RENAMES_SETTINGS = [undefined, 'true', 'false', 'copies'] as const;

const detectionRows = (value: (typeof RENAMES_SETTINGS)[number]): ReadonlyArray<ShownRow> => {
  const config = value === undefined ? [] : [['diff.renames', value] as const];
  const setting = value === undefined ? 'unset' : `set to ${value}`;
  return [
    {
      label: `a rename with diff.renames ${setting}`,
      base: (dir) => write(dir, 'old', LINES),
      side: (dir) => {
        remove(dir, 'old');
        write(dir, 'new', LINES);
      },
      config,
      shows: 'deleted file mode 100644',
    },
    {
      label: `a copy with diff.renames ${setting}`,
      base: (dir) => write(dir, 'old', LINES),
      side: (dir) => {
        write(dir, 'old', `${LINES}more\n`);
        write(dir, 'copy', LINES);
      },
      config,
      shows: 'new file mode 100644',
    },
  ];
};

/** One change each config key below would print differently in `git diff`. */
const configured = (key: string, value: string): ShownRow => ({
  label: `${key} set to ${value}`,
  base: (dir) => {
    write(dir, 't', LINES);
    write(dir, 'old', 'renamed\n');
    write(dir, '.git/order', 't\nc\n');
    gitlink(dir, 'sub', OID_ONE);
  },
  side: (dir) => {
    const edited = LINES.replace('1 line\n', '1 line one \n').replace('9 line\n', '9 line nine\n');
    write(dir, 't', edited.replace('4 line\n', '').concat('4 line\n'));
    remove(dir, 'old');
    write(dir, 'new', 'renamed\n');
    gitlink(dir, 'sub', OID_TWO);
  },
  config: [[key, value]],
  shows: `diff --git a/sub b/sub`,
});

const CONFIG_ROWS: ReadonlyArray<ShownRow> = (
  [
    ['diff.context', '1'],
    ['diff.interHunkContext', '10'],
    ['diff.noprefix', 'true'],
    ['diff.mnemonicPrefix', 'true'],
    ['diff.srcPrefix', 'from/'],
    ['diff.dstPrefix', 'to/'],
    ['diff.algorithm', 'patience'],
    ['diff.orderFile', '.git/order'],
    ['diff.external', 'false'],
    ['diff.renames', 'copies'],
    ['diff.submodule', 'log'],
    ['diff.ignoreSubmodules', 'all'],
    ['diff.wsErrorHighlight', 'all'],
    ['diff.colorMoved', 'zebra'],
    ['diff.relative', 'true'],
    ['diff.wordRegex', '.'],
    ['diff.dirstat', 'lines'],
    ['diff.statGraphWidth', '10'],
    ['color.ui', 'always'],
    ['color.diff', 'always'],
    ['core.whitespace', 'tab-in-indent'],
    ['log.abbrevCommit', 'true'],
    ['log.diffMerges', 'on'],
    ['format.pretty', 'oneline'],
  ] as const
).map(([key, value]) => configured(key, value));

/** `t` and `b` go through a driver that git does not consult for this file. */
const driven = (
  label: string,
  shows: string,
  ...config: ReadonlyArray<readonly [string, string]>
): ShownRow => ({
  label,
  base: (dir) => {
    write(dir, '.gitattributes', 't diff=drv\nb diff=drv\n');
    write(dir, 't', '1\n');
    write(dir, 'b', binary(1));
  },
  side: (dir) => {
    write(dir, 't', '2\n');
    write(dir, 'b', binary(2));
  },
  config,
  shows,
});

const DRIVER_ROWS: ReadonlyArray<ShownRow> = [
  driven('a driver with a textconv', '-1\n+2\n', ['diff.drv.textconv', 'cat -n']),
  driven(
    'a driver with a cached textconv',
    '-1\n+2\n',
    ['diff.drv.textconv', 'cat -n'],
    ['diff.drv.cachetextconv', 'true'],
  ),
  driven('a driver with a command', '-1\n+2\n', ['diff.drv.command', 'false']),
  driven('a driver with a wordRegex', '-1\n+2\n', ['diff.drv.wordRegex', '.']),
  driven('a binary file with a textconv', 'Binary files a/b and b/b differ', [
    'diff.drv.textconv',
    'cat -v',
  ]),
];

const describeShownRow = (row: ShownRow): void => {
  describe(`Given side making ${row.label}`, () => {
    describe('When both tools stop a plain rebase on it', () => {
      it.skipIf(row.posixOnly === true && process.platform === 'win32')(
        'Then tsgit writes the patch git does',
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect(result.outcome).toBe('conflict');
          expect(patchOf(result.theirs).includes(text(row.shows))).toBe(true);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

/** side starts its own history, so its only commit has no parent. */
const buildRootSide = (dir: string): void => {
  write(dir, 'c', 'base\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '--orphan', 'side');
  write(dir, 'c', 'side\n');
  commitAll(dir, 'side root');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'c', 'main\n');
  commitAll(dir, 'main');
  git(dir, 'checkout', '-q', 'side');
};

/** side merges two branches that edit `m` apart, so redoing the merge conflicts. */
const buildMergeSide = (dir: string): void => {
  write(dir, 'm', 'base\n');
  commitAll(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  write(dir, 'm', 'one\n');
  commitAll(dir, 'one');
  git(dir, 'checkout', '-q', '-b', 'two', 'main');
  write(dir, 'm', 'two\n');
  commitAll(dir, 'two');
  git(dir, 'checkout', '-q', 'side');
  tryRunGitWithExit(['-C', dir, 'merge', '-q', '--no-ff', 'two'], { env: DATED_ENV });
  write(dir, 'm', 'both\n');
  commitAll(dir, 'merge two');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'c', 'main\n');
  commitAll(dir, 'main');
  git(dir, 'checkout', '-q', 'side');
};

// git rebases a root commit without stopping under --rebase-merges, so only a plain rebase stops on one.
const NO_DIFF_STOPS = [
  { label: 'a root commit', build: buildRootSide, stop: PLAIN },
  { label: 'a merge commit', build: buildMergeSide, stop: REBASE_MERGES },
] as const;

/** A change at the top level and one inside a directory, both beside `c`. */
const BESIDE_NESTED: PatchRow = {
  label: 'a change inside a directory beside a top-level one',
  base: (dir) => {
    write(dir, 't', '1\n');
    write(dir, 'd/y', '1\n');
  },
  side: (dir) => {
    write(dir, 't', '2\n');
    write(dir, 'd/y', '2\n');
  },
};

interface StopKind {
  readonly stop: Stop;
  readonly exitCode: number;
  readonly outcome: string;
}

const STOP_KINDS: ReadonlyArray<StopKind> = [
  ...STOPS.map((stop) => ({ stop, exitCode: 1, outcome: 'conflict' })),
  { stop: EDIT, exitCode: 0, outcome: 'stopped' },
  { stop: EMPTY_PICK, exitCode: 1, outcome: 'empty' },
  { stop: SQUASH, exitCode: 1, outcome: 'conflict' },
  { stop: FIXUP, exitCode: 1, outcome: 'conflict' },
  { stop: HOOK_REFUSAL, exitCode: 1, outcome: 'HOOK_FAILED' },
];

const headersOf = (patch: Buffer): ReadonlyArray<string> =>
  patch
    .toString('latin1')
    .split('\n')
    .filter((line) => line.startsWith('diff --git '));

afterAll(disposeStops);

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('rebase patch file interop', () => {
  describe.each(NESTED_ROWS)('Given side making $label', (row) => {
    describe('When both tools stop a plain rebase on it', () => {
      it(
        'Then tsgit writes the patch git does, with top-level files only',
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect(result.outcome).toBe('conflict');
          expect(headersOf(patchOf(result.theirs))).toEqual(['diff --git a/c b/c', ...row.listed]);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  for (const row of TOP_LEVEL_ROWS) describeShownRow(row);
  for (const value of RENAMES_SETTINGS) {
    for (const row of detectionRows(value)) describeShownRow(row);
  }
  for (const row of CONFIG_ROWS) describeShownRow(row);
  for (const row of DRIVER_ROWS) describeShownRow(row);

  describe.each(NO_DIFF_STOPS)('Given side holding $label that conflicts', ({ build, stop }) => {
    describe(`When both tools stop ${stop.name} on it`, () => {
      it(
        'Then both write an empty patch',
        async () => {
          // Arrange
          const sut = stopBothOver;

          // Act
          const result = await sut(build, stop);

          // Assert
          expect(result.outcome).toBe('conflict');
          expect(patchOf(result.theirs).length).toBe(0);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(STOP_KINDS)(
    'Given a stopped commit changing files at two depths, at $stop.name',
    ({ stop, exitCode, outcome }) => {
      describe('When both tools stop there', () => {
        it(
          'Then tsgit writes the patch git does',
          async () => {
            // Arrange
            const sut = stopBoth;

            // Act
            const result = await sut(BESIDE_NESTED, stop);

            // Assert
            expect(result.exitCode).toBe(exitCode);
            expect(result.outcome).toBe(outcome);
            expect(headersOf(patchOf(result.theirs))).toContain('diff --git a/t b/t');
            expectSamePatch(result);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a stop that wrote a patch and a next line an untracked file occupies', () => {
    describe('When both tools continue', () => {
      it(
        'Then both refuse the line and leave no patch file',
        async () => {
          // Arrange
          const row: PatchRow = {
            ...BESIDE_NESTED,
            next: (dir) => write(dir, 'occ', 'committed\n'),
          };
          const stopped: StopRun = await stopBoth(row, EDIT);
          const written = [stopped.theirs, stopped.ours].map((dir) => existsSync(patchPathOf(dir)));
          for (const dir of [stopped.theirs, stopped.ours]) write(dir, 'occ', 'untracked\n');
          const repo = await openRepository({ cwd: stopped.ours });
          const sut = repo.rebase.continue;

          // Act
          const { exitCode, stderr } = tryRunGitWithExit(
            ['-C', stopped.theirs, 'rebase', '--continue'],
            {
              env: DATED_ENV,
            },
          );
          const result = await outcomeOf(sut);

          // Assert
          expect(written).toEqual([true, true]);
          expect(exitCode).toBe(1);
          expect(stderr).toContain('untracked working tree files would be overwritten');
          expect(result).toBe('WORKING_TREE_DIRTY');
          expect(existsSync(patchPathOf(stopped.theirs))).toBe(false);
          expect(existsSync(patchPathOf(stopped.ours))).toBe(false);
          await repo.dispose();
        },
        ROW_TIMEOUT,
      );
    });
  });
});
