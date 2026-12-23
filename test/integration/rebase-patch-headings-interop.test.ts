/**
 * Cross-tool interop — the hunk headings of `rebase-merge/patch` under a configured diff driver.
 * Every row builds one history, stops git on it and tsgit on a copy, and compares the two files
 * byte for byte.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a stopped rebase heads its hunks by the diff driver's patterns, as git does
 *   interopSurface: rebaseMerge
 */

import { symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GIT_AVAILABLE } from './interop-helpers.js';
import {
  disposeStops,
  expectSamePatch,
  type PatchRow,
  PLAIN,
  patchOf,
  remove,
  stopBoth,
  text,
  write,
} from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

/** `lines` stand above the hunk; only the last line of `d` changes. */
const bodyOf = (lines: ReadonlyArray<string>, last: string): Buffer =>
  text(`${[...lines, '1', '2', '3', '4', '5', last].join('\n')}\n`);

interface HeadingRow {
  readonly label: string;
  /** The `diff` attribute line of `d`; empty for none. */
  readonly attributes: string;
  readonly config: ReadonlyArray<readonly [key: string, value: string]>;
  readonly lines: ReadonlyArray<string>;
  /** What follows the second `@@` of git's hunk header of `d`. */
  readonly heading: string;
}

const PLAIN_LINES = ['Alpha', 'Delta', 'Zulu'];
const DEFAULT_PATTERN = ['diff.default.xfuncname', '^(D.*)$'] as const;
const CUT_AT = 80;

const ROWS: ReadonlyArray<HeadingRow> = [
  {
    label: 'an xfuncname with a group',
    attributes: 'd diff=a',
    config: [['diff.a.xfuncname', '^def (.*)$']],
    lines: ['def one', 'Zulu'],
    heading: ' one',
  },
  {
    label: 'a group that takes no part',
    attributes: 'd diff=a',
    config: [['diff.a.xfuncname', '^def( x)?']],
    lines: ['def one', 'Zulu'],
    heading: ' def',
  },
  {
    label: 'two patterns, the first negated',
    attributes: 'd diff=a',
    config: [['diff.a.xfuncname', '!^def skip\n^def .*']],
    lines: ['def keep', 'def skip', 'Zulu'],
    heading: ' def keep',
  },
  {
    label: 'a funcname with a basic group',
    attributes: 'd diff=a',
    config: [['diff.a.funcname', '^def (\\(.*\\))$']],
    lines: ['def (one)', 'Zulu'],
    heading: ' one',
  },
  {
    label: 'a funcname after an xfuncname',
    attributes: 'd diff=a',
    config: [
      ['diff.a.xfuncname', '^(A.*)$'],
      ['diff.a.funcname', '^\\(D.*\\)$'],
    ],
    lines: PLAIN_LINES,
    heading: ' Delta',
  },
  {
    label: 'an xfuncname after a funcname',
    attributes: 'd diff=a',
    config: [
      ['diff.a.funcname', '^\\(D.*\\)$'],
      ['diff.a.xfuncname', '^(A.*)$'],
    ],
    lines: PLAIN_LINES,
    heading: ' Alpha',
  },
  {
    label: 'a heading longer than 80 bytes',
    attributes: 'd diff=a',
    config: [['diff.a.xfuncname', '^def (.*)$']],
    lines: [`def ${'w'.repeat(CUT_AT + 10)}`, 'Zulu'],
    heading: ` ${'w'.repeat(CUT_AT)}`,
  },
  {
    label: 'no attribute under diff.default.xfuncname',
    attributes: '',
    config: [DEFAULT_PATTERN],
    lines: PLAIN_LINES,
    heading: ' Delta',
  },
  {
    label: 'an unknown driver under diff.default.xfuncname',
    attributes: 'd diff=nosuch',
    config: [DEFAULT_PATTERN],
    lines: PLAIN_LINES,
    heading: ' Delta',
  },
  {
    label: 'diff=default',
    attributes: 'd diff=default',
    config: [DEFAULT_PATTERN],
    lines: PLAIN_LINES,
    heading: ' Delta',
  },
  {
    label: 'a bare diff under diff.default.xfuncname',
    attributes: 'd diff',
    config: [DEFAULT_PATTERN],
    lines: PLAIN_LINES,
    heading: ' Zulu',
  },
  {
    label: 'a driver with no pattern under diff.default.xfuncname',
    attributes: 'd diff=a',
    config: [['diff.a.binary', 'false'], DEFAULT_PATTERN],
    lines: PLAIN_LINES,
    heading: ' Zulu',
  },
];

const patchRowOf = (row: HeadingRow): PatchRow => ({
  label: row.label,
  base: (dir) => {
    write(dir, 'd', bodyOf(row.lines, 'x'));
    write(dir, '.gitattributes', `${row.attributes}\n`);
  },
  side: (dir) => write(dir, 'd', bodyOf(row.lines, 'y')),
  config: row.config,
});

const link = (dir: string, target: string): void => {
  remove(dir, 'd');
  symlinkSync(target, path.join(dir, 'd'));
};

/** Each side takes its own driver, and git prints it as a block that nothing heads. */
const TYPE_CHANGE_ROW: PatchRow = {
  label: 'a symlink turned into a file of a driver',
  base: (dir) => {
    link(dir, 'Delta');
    write(dir, '.gitattributes', 'd diff=a\n');
  },
  side: (dir) => {
    remove(dir, 'd');
    write(dir, 'd', bodyOf(PLAIN_LINES, 'y'));
  },
  config: [['diff.a.xfuncname', '^(A.*)$'], DEFAULT_PATTERN],
};

/** A link's hunk has no line above it, so no pattern can head it. */
const RETARGETED_ROW: PatchRow = {
  label: 'a retargeted symlink under diff.default.xfuncname',
  base: (dir) => link(dir, 'Alpha'),
  side: (dir) => link(dir, 'Delta'),
  config: [DEFAULT_PATTERN],
};

/** The hunk header of `d`, the only block of the patch beside the conflicting `c`. */
const headerOfD = (dir: string): string | undefined =>
  patchOf(dir)
    .toString('latin1')
    .split('diff --git ')
    .find((block) => block.startsWith('a/d '))
    ?.split('\n')
    .find((line) => line.startsWith('@@'));

describe.skipIf(!GIT_AVAILABLE)('rebase patch file headings by a configured diff driver', () => {
  afterEach(() => vi.useRealTimers());
  afterAll(disposeStops);

  describe.each(ROWS)('Given $label', (row) => {
    describe('When both tools stop on the commit', () => {
      it(
        "Then the patch holds git's heading",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(patchRowOf(row), PLAIN);

          // Assert
          expect(headerOfD(result.theirs)).toBe(
            `@@ -${row.lines.length + 3},4 +${row.lines.length + 3},4 @@${row.heading}`,
          );
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([TYPE_CHANGE_ROW, RETARGETED_ROW])('Given $label', (row) => {
    describe('When both tools stop on the commit', () => {
      it(
        "Then the patch holds git's bytes",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
