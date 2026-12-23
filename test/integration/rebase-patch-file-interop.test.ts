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

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, symlinkSync, utimesSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import {
  findObjectWithPrefix,
  GIT_AVAILABLE,
  packTinyBlobs,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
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

/** git's 7-character id of the empty blob. */
const EMPTY_ID = 'e69de29';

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
  {
    label: 'an added empty file',
    side: (dir) => write(dir, 'e', ''),
    shows: `new file mode 100644\nindex 0000000..${EMPTY_ID}\n`,
  },
  {
    label: 'a deleted empty file',
    base: (dir) => write(dir, 'e', ''),
    side: (dir) => remove(dir, 'e'),
    shows: `deleted file mode 100644\nindex ${EMPTY_ID}..0000000\n`,
  },
  {
    label: 'a mode change alone',
    base: (dir) => write(dir, 't', '1\n'),
    side: (dir) => chmodSync(path.join(dir, 't'), 0o755),
    shows: 'old mode 100644\nnew mode 100755\n',
    posixOnly: true,
  },
  {
    label: 'an empty file turned binary',
    base: (dir) => write(dir, 'b', ''),
    side: (dir) => write(dir, 'b', binary(1)),
    shows: 'Binary files a/b and b/b differ',
  },
  {
    label: 'a binary file turned empty',
    base: (dir) => write(dir, 'b', binary(1)),
    side: (dir) => write(dir, 'b', ''),
    shows: 'Binary files a/b and b/b differ',
  },
];

/** A modified, an added and a deleted file, each named after `stem`. */
const named = (label: string, stem: string, shows: string): ShownRow => ({
  label,
  base: (dir) => {
    write(dir, `m${stem}`, '1\n');
    write(dir, `d${stem}`, '1\n');
  },
  side: (dir) => {
    write(dir, `m${stem}`, '2\n');
    write(dir, `a${stem}`, '3\n');
    remove(dir, `d${stem}`);
  },
  shows,
});

/** Windows refuses these characters in a file name. */
const posixNamed = (label: string, stem: string, shows: string): ShownRow => ({
  ...named(label, stem, shows),
  posixOnly: true,
});

// `\u00e9` is the composed character, so that no file system hands back another form of it.
const NAME_ROWS: ReadonlyArray<ShownRow> = [
  named('files whose names hold a space', ' b', '--- a/m b\t\n+++ b/m b\t\n'),
  named('files whose names hold a high byte', '\u00e9', '--- "a/m\\303\\251"\n'),
  named('files whose names hold a high byte and a space', '\u00e9 b', '--- "a/m\\303\\251 b"\t\n'),
  posixNamed('files whose names hold a tab', '\tb', '--- "a/m\\tb"\n'),
  posixNamed('files whose names hold a double quote', '"b', '--- "a/m\\"b"\n'),
  posixNamed('files whose names hold a newline', '\nb', '--- "a/m\\nb"\n'),
  {
    label: 'binary files whose names hold a high byte and a space',
    base: (dir) => {
      write(dir, 'bin \u00e9 b', binary(1));
      write(dir, 'gone \u00e9 b', binary(3));
    },
    side: (dir) => {
      write(dir, 'bin \u00e9 b', binary(2));
      write(dir, 'new \u00e9 b', binary(4));
      remove(dir, 'gone \u00e9 b');
    },
    shows: 'Binary files "a/bin \\303\\251 b" and "b/bin \\303\\251 b" differ\n',
  },
];

const quotePathSet = (row: ShownRow, value: string): ShownRow => ({
  ...row,
  label: `${row.label}, core.quotePath = ${value}`,
  config: [['core.quotePath', value]],
});

/** `git config` cannot write a key with no value. */
const quotePathValueless = (row: ShownRow): ShownRow => ({
  ...row,
  label: `${row.label}, core.quotePath valueless`,
  base: (dir) => {
    row.base?.(dir);
    appendFileSync(path.join(dir, '.git', 'config'), '[core]\n\tquotePath\n');
  },
});

const HIGH_BYTE = named('files whose names hold a high byte', '\u00e9', '--- "a/m\\303\\251"\n');

// The expected bytes are read as latin1: a raw `\u00e9` shows as its two UTF-8 bytes.
const QUOTE_PATH_ROWS: ReadonlyArray<ShownRow> = [
  quotePathSet(
    named('files whose names hold a high byte', '\u00e9', '--- a/m\u00c3\u00a9\n'),
    'false',
  ),
  quotePathSet(
    named('files whose names hold a space', ' b', '--- a/m b\t\n+++ b/m b\t\n'),
    'false',
  ),
  quotePathSet(posixNamed('files whose names hold a tab', '\tb', '--- "a/m\\tb"\n'), 'false'),
  quotePathSet(
    posixNamed(
      'files whose names hold a high byte, a space and a tab',
      '\u00e9 \tb',
      '--- "a/m\u00c3\u00a9 \\tb"\t\n',
    ),
    'false',
  ),
  quotePathSet(HIGH_BYTE, 'true'),
  quotePathValueless(HIGH_BYTE),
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

/** One change, with a config key `git diff` reads or colors by and the patch file does not. */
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
    ['diff.noprefix', 'true'],
    ['diff.mnemonicPrefix', 'true'],
    ['diff.srcPrefix', 'from/'],
    ['diff.dstPrefix', 'to/'],
    ['diff.orderFile', '.git/order'],
    ['diff.external', 'false'],
    ['diff.renames', 'copies'],
    ['diff.submodule', 'log'],
    ['diff.ignoreSubmodules', 'all'],
    ['diff.wsErrorHighlight', 'all'],
    ['diff.colorMoved', 'zebra'],
    ['diff.relative', 'true'],
    ['diff.wordRegex', '.'],
    ['color.ui', 'always'],
    ['color.diff', 'always'],
    ['core.whitespace', 'tab-in-indent'],
  ] as const
).map(([key, value]) => configured(key, value));

const twentyLines = (edited: Readonly<Record<number, string>> = {}): string =>
  Array.from({ length: 20 }, (_, index) => `${edited[index] ?? index} line\n`).join('');

/** Two edits eight lines apart, which `git diff` shows in one hunk under this key. */
const INTER_HUNK_ROW: ShownRow = {
  label: 'two near hunks with diff.interHunkContext set to 10',
  base: (dir) => write(dir, 't', twentyLines()),
  side: (dir) => write(dir, 't', twentyLines({ 4: 'four', 13: 'thirteen' })),
  config: [['diff.interHunkContext', '10']],
  shows: '@@ -11,7 +11,7 @@',
};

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

/** Nine lines under `head`, none of which starts like a function name. */
const under = (head: string, last: string): Buffer =>
  text(`${head}\n1\n2\n3\n4\n5\n6\n7\n8\n${last}\n`);

const headingRow = (label: string, head: string, shows: string): ShownRow => ({
  label,
  base: (dir) => write(dir, 't', under(head, '9')),
  side: (dir) => write(dir, 't', under(head, 'nine')),
  shows,
});

const TWO_HUNKS = `int f(void)\n${LINES}`;

const HEADING_ROWS: ReadonlyArray<ShownRow> = [
  headingRow('a change under a function line', 'int main(void)', ' @@ int main(void)\n'),
  headingRow(
    'a change under a function line longer than 80 bytes',
    `f${'x'.repeat(100)}`,
    ` @@ f${'x'.repeat(79)}\n`,
  ),
  headingRow('a change under a Latin-1 function line', 'caf\xe9 foo()', ' @@ caf\n'),
  {
    label: 'two hunks where the second finds no function line',
    base: (dir) => write(dir, 't', TWO_HUNKS),
    side: (dir) =>
      write(dir, 't', TWO_HUNKS.replace('0 line', '0 LINE').replace('11 line', '11 LINE')),
    shows: '@@ -10,4 +10,4 @@ int f(void)\n',
  },
  headingRow('a change under no function line', '0', '@@ -7,4 +7,4 @@\n'),
  headingRow(
    'a change under a function line ending with a vertical tab and a form feed',
    'int main(void)\v\f \t',
    ' @@ int main(void)\v\f\n',
  ),
];

/** `t` changes beside a blank line, which both hunks hold as context. */
const blankRow = (
  label: string,
  [before, after]: readonly [before: string, after: string],
  shows: string,
  ...config: ReadonlyArray<readonly [string, string]>
): ShownRow => ({
  label,
  base: (dir) => write(dir, 't', before),
  side: (dir) => write(dir, 't', after),
  config,
  shows,
});

const BLANK_BETWEEN = ['1\n\n2\n', '1\n\n3\n'] as const;
const EMPTY_BLANK = ' 1\n\n-2\n+3\n';
const KEPT_BLANK = ' 1\n \n-2\n+3\n';
const BLANK_ON = ['diff.suppressBlankEmpty', 'true'] as const;

const SUPPRESS_BLANK_ROWS: ReadonlyArray<ShownRow> = [
  blankRow('a blank context line, the key true', BLANK_BETWEEN, EMPTY_BLANK, BLANK_ON),
  blankRow('a blank context line, the key false', BLANK_BETWEEN, KEPT_BLANK, [
    'diff.suppressBlankEmpty',
    'false',
  ]),
  blankRow('a blank context line, the alias true', BLANK_BETWEEN, EMPTY_BLANK, [
    'diff.suppress-blank-empty',
    'true',
  ]),
  blankRow(
    'a blank context line, the alias false after the key true',
    BLANK_BETWEEN,
    KEPT_BLANK,
    BLANK_ON,
    ['diff.suppress-blank-empty', 'false'],
  ),
  blankRow(
    'a blank context line, the key true after the alias false',
    BLANK_BETWEEN,
    EMPTY_BLANK,
    ['diff.suppress-blank-empty', 'false'],
    BLANK_ON,
  ),
  {
    ...blankRow('a blank context line, the key valueless', BLANK_BETWEEN, EMPTY_BLANK),
    main: (dir) =>
      appendFileSync(path.join(dir, '.git', 'config'), '[diff]\n\tsuppressBlankEmpty\n'),
  },
  blankRow('a blank last line', ['1\n2\n\n', '1\n3\n\n'], '+3\n\n', BLANK_ON),
  blankRow(
    'a blank line before a last line with no final newline',
    ['1\n\n2', '3\n\n2'],
    '+3\n\n 2\n\\ No newline at end of file\n',
    BLANK_ON,
  ),
  blankRow(
    'a last line of one space with no final newline',
    ['1\n ', '3\n '],
    '+3\n  \n\\ No newline at end of file\n',
    BLANK_ON,
  ),
  blankRow(
    'a context line holding only a carriage return',
    ['1\r\n\r\n2\r\n', '1\r\n\r\n3\r\n'],
    ' 1\r\n \r\n-2\r\n',
    BLANK_ON,
  ),
];

const oneCharacterALine = (content: string): string => `${content.split('').join('\n')}\n`;

/** `t`, one character a line, which `myers`, `patience` and `histogram` all match differently. */
const algorithmRow = (
  label: string,
  attributes: string,
  shows: string,
  ...config: ReadonlyArray<readonly [string, string]>
): ShownRow => ({
  label,
  base: (dir) => {
    write(dir, '.gitattributes', attributes);
    write(dir, 't', oneCharacterALine('b{{bc{d}{a'));
  },
  side: (dir) => write(dir, 't', oneCharacterALine('{adc{bb}d{')),
  config,
  shows,
});

const MYERS_BODY = '-b\n-{\n {\n-b\n+a\n';
const PATIENCE_BODY = '-b\n {\n-{\n-b\n+a\n';
const HISTOGRAM_BODY = '-b\n-{\n-{\n-b\n-c\n';
const NAMED = 't diff=d\n';
const DEFAULT_PATIENCE = ['diff.default.algorithm', 'patience'] as const;
const driverAlgorithm = (value: string) => ['diff.d.algorithm', value] as const;

/** `a` comes before `t`, which names no driver of its own. */
const carriedRow = (label: string, base: string | Buffer, side: string | Buffer): ShownRow => {
  const row = algorithmRow(
    label,
    'a diff=d\nb diff=u\n',
    PATIENCE_BODY,
    driverAlgorithm('patience'),
  );
  const put = (dir: string, content: string | Buffer): void => {
    if (content.length > 0) write(dir, 'a', content);
    else remove(dir, 'a');
  };
  return {
    ...row,
    config: [...(row.config ?? []), ['diff.u.algorithm', 'nosuch']],
    base: (dir) => {
      row.base?.(dir);
      write(dir, 'b', '1\n');
      put(dir, base);
    },
    side: (dir) => {
      row.side(dir);
      write(dir, 'b', '2\n');
      put(dir, side);
    },
  };
};

/** The path alone names the driver, so a gitlink at `a` does too. */
const carriedLinkRow = (label: string, base: (dir: string) => void): ShownRow => {
  const row = carriedRow(`${label} driven with patience before a file of no driver`, '', '');
  return {
    ...row,
    base: (dir) => {
      row.base?.(dir);
      base(dir);
    },
    side: (dir) => {
      row.side(dir);
      gitlink(dir, 'a', OID_TWO);
    },
  };
};

const CARRIED_ROWS: ReadonlyArray<ShownRow> = [
  carriedRow('an edit driven with patience before a file of no driver', '1\n', '2\n'),
  carriedRow('an add driven with patience before a file of no driver', '', '2\n'),
  carriedRow('a delete driven with patience before a file of no driver', '1\n', ''),
  carriedRow('a binary edit driven with patience before a file of no driver', binary(1), binary(2)),
  carriedLinkRow('a gitlink bump', (dir) => gitlink(dir, 'a', OID_ONE)),
  carriedLinkRow('a gitlink add', () => {}),
];

const ALGORITHM_ROWS: ReadonlyArray<ShownRow> = [
  algorithmRow('diff.algorithm', '', MYERS_BODY, ['diff.algorithm', 'patience']),
  algorithmRow('a driver of patience', NAMED, PATIENCE_BODY, driverAlgorithm('patience')),
  algorithmRow('a driver of histogram', NAMED, HISTOGRAM_BODY, driverAlgorithm('Histogram')),
  algorithmRow('a driver of an unknown algorithm', NAMED, MYERS_BODY, driverAlgorithm('nosuch')),
  {
    ...algorithmRow('a driver of patience, then of an unknown algorithm', NAMED, MYERS_BODY),
    main: (dir) =>
      appendFileSync(
        path.join(dir, '.git', 'config'),
        '[diff "d"]\n\talgorithm = patience\n\talgorithm = nosuch\n',
      ),
  },
  algorithmRow(
    'diff.default.algorithm and the attribute diff=default',
    't diff=default\n',
    PATIENCE_BODY,
    DEFAULT_PATIENCE,
  ),
  algorithmRow('diff.default.algorithm and no attribute', '', MYERS_BODY, DEFAULT_PATIENCE),
  algorithmRow('diff.default.algorithm and a bare diff', 't diff\n', MYERS_BODY, DEFAULT_PATIENCE),
  algorithmRow('diff.default.algorithm and an unknown driver', NAMED, MYERS_BODY, DEFAULT_PATIENCE),
  algorithmRow('a built-in driver given an algorithm', 't diff=python\n', PATIENCE_BODY, [
    'diff.python.algorithm',
    'patience',
  ]),
];

/** A block added above its twin, which the indent heuristic slides up. */
const heuristicRow = (label: string, shows: string, config: string): ShownRow => ({
  label,
  base: (dir) => write(dir, 't', '1\n\n2 {\n3\n}\n'),
  main: (dir) => appendFileSync(path.join(dir, '.git', 'config'), config),
  side: (dir) => write(dir, 't', '1\n\n2 {\n4\n}\n\n2 {\n3\n}\n'),
  shows,
});

const SLID_UP = '+2 {\n+4\n+}\n+\n 2 {\n';
const KEPT_DOWN = ' 2 {\n+4\n+}\n+\n+2 {\n';

const HEURISTIC_ROWS: ReadonlyArray<ShownRow> = [
  heuristicRow('diff.indentHeuristic unset', SLID_UP, ''),
  heuristicRow('diff.indentHeuristic false', KEPT_DOWN, '[diff]\n\tindentHeuristic = false\n'),
  heuristicRow('diff.indentHeuristic valueless', SLID_UP, '[diff]\n\tindentHeuristic\n'),
  heuristicRow(
    'diff.indentHeuristic false, then true',
    SLID_UP,
    '[diff]\n\tindentHeuristic = false\n\tindentHeuristic = true\n',
  ),
];

/** `n` holds a NUL byte, `s` is plain text; side rewrites both. */
const attributed = (
  label: string,
  attributes: string,
  shows: string,
  ...config: ReadonlyArray<readonly [string, string]>
): ShownRow => ({
  label,
  base: (dir) => {
    write(dir, '.gitattributes', attributes);
    write(dir, 'n', binary(1));
    write(dir, 's', '1\n');
  },
  side: (dir) => {
    write(dir, 'n', binary(2));
    write(dir, 's', '2\n');
  },
  config,
  shows,
});

/** The same, with the attributes in `.git/info/attributes`. */
const attributedByInfo = (row: ShownRow, attributes: string): ShownRow => ({
  ...row,
  label: `${row.label}, from info/attributes`,
  base: (dir) => {
    row.base?.(dir);
    write(dir, '.git/info/attributes', attributes);
  },
});

const BINARY_S = 'Binary files a/s and b/s differ';
const TEXT_N = '--- a/n\n';
const DEFAULT_BINARY = ['diff.default.binary', 'true'] as const;

const ATTRIBUTE_ROWS: ReadonlyArray<ShownRow> = [
  attributed('a text file marked -diff', 's -diff\n', BINARY_S),
  attributed('a text file marked binary', 's binary\n', BINARY_S),
  attributed('a NUL file marked diff', 'n diff\n', TEXT_N),
  attributed('a text file under a binary driver', 's diff=d\n', BINARY_S, [
    'diff.d.binary',
    'true',
  ]),
  attributed('a NUL file under a text driver', 'n diff=d\n', TEXT_N, ['diff.d.binary', 'false']),
  attributedByInfo(attributed('a text file marked -diff', '', BINARY_S), 's -diff\n'),
  attributedByInfo(attributed('a NUL file marked diff', '', TEXT_N), 'n diff\n'),
  attributed('a file with no attribute under diff.default.binary', '', BINARY_S, DEFAULT_BINARY),
  attributed(
    'a file under an unknown driver with diff.default.binary',
    's diff=nosuch\n',
    BINARY_S,
    DEFAULT_BINARY,
  ),
  attributed(
    'a file under a builtin driver with diff.default.binary',
    's diff=python\n',
    '--- a/s\n',
    DEFAULT_BINARY,
  ),
  {
    ...attributed('a file under an empty driver section', 's diff=x\n', BINARY_S, DEFAULT_BINARY),
    base: (dir) => {
      write(dir, '.gitattributes', 's diff=x\n');
      write(dir, 's', '1\n');
      write(dir, 'n', binary(1));
      appendFileSync(path.join(dir, '.git', 'config'), '[diff "x"]\n');
    },
  },
  {
    label: 'a text file added under diff.default.binary and marked diff',
    base: (dir) => write(dir, '.gitattributes', 't diff\n'),
    side: (dir) => write(dir, 't', '1\n'),
    config: [DEFAULT_BINARY],
    shows: 'Binary files /dev/null and b/t differ',
  },
  {
    label: 'a text file deleted under diff.default.binary and marked diff',
    base: (dir) => {
      write(dir, '.gitattributes', 't diff\n');
      write(dir, 't', '1\n');
    },
    side: (dir) => remove(dir, 't'),
    config: [DEFAULT_BINARY],
    shows: 'Binary files a/t and /dev/null differ',
  },
  {
    label: 'empty files added and deleted under -diff',
    base: (dir) => {
      write(dir, '.gitattributes', 'e f -diff\n');
      write(dir, 'e', '');
    },
    side: (dir) => {
      remove(dir, 'e');
      write(dir, 'f', '');
    },
    shows: `index 0000000..${EMPTY_ID}\n`,
  },
  {
    label: 'a gitlink bumped under diff.default.binary',
    base: (dir) => gitlink(dir, 'sub', OID_ONE),
    side: (dir) => gitlink(dir, 'sub', OID_TWO),
    config: [DEFAULT_BINARY],
    shows: 'Binary files a/sub and b/sub differ',
  },
  {
    label: 'a symlink retargeted under diff.default.binary',
    base: (dir) => link(dir, 'l', 'one'),
    side: (dir) => link(dir, 'l', 'two'),
    config: [DEFAULT_BINARY],
    shows: 'Binary files a/l and b/l differ',
    posixOnly: true,
  },
  {
    label: 'a symlink retargeted under -diff',
    base: (dir) => {
      write(dir, '.gitattributes', 'l -diff\n');
      link(dir, 'l', 'one');
    },
    side: (dir) => link(dir, 'l', 'two'),
    shows: '--- a/l\n',
    posixOnly: true,
  },
  {
    label: 'a file turned into a symlink under -diff',
    base: (dir) => {
      write(dir, '.gitattributes', 'l -diff\n');
      write(dir, 'l', 'file\n');
    },
    side: (dir) => link(dir, 'l', 'one'),
    shows: '+++ b/l\n',
    posixOnly: true,
  },
  {
    label: 'attributes changed in the stopped commit',
    base: (dir) => write(dir, 's', '1\n'),
    side: (dir) => {
      write(dir, '.gitattributes', 's -diff\n');
      write(dir, 's', '2\n');
    },
    shows: BINARY_S,
  },
  {
    label: 'attributes left in conflict by the stopped commit',
    base: (dir) => {
      write(dir, '.gitattributes', '# base\n');
      write(dir, 's', '1\n');
    },
    main: (dir) => write(dir, '.gitattributes', '# main\n'),
    side: (dir) => {
      write(dir, '.gitattributes', 's -diff\n');
      write(dir, 's', '2\n');
    },
    shows: BINARY_S,
  },
];

const THRESHOLD = 10;

/** Set once the base is staged, so the seed's own objects stay loose. */
const lowThreshold = (dir: string, value = THRESHOLD): void => {
  git(dir, 'config', 'core.bigFileThreshold', String(value));
};

/** `b` rewritten by side from `before` to `after`, weighed against a threshold set afterwards. */
const weighed = (
  label: string,
  before: string,
  after: string,
  shows: string,
  attributes = '',
  ...config: ReadonlyArray<readonly [string, string]>
): ShownRow => ({
  label,
  base: (dir) => {
    write(dir, '.gitattributes', attributes);
    write(dir, 'b', before);
  },
  side: (dir) => {
    write(dir, 'b', after);
    lowThreshold(dir);
  },
  config,
  shows,
});

const SMALL = '123456789\n';
const LARGE = '1234567890\n';
const BINARY_B = 'Binary files a/b and b/b differ';

const THRESHOLD_ROWS: ReadonlyArray<ShownRow> = [
  weighed('a file of exactly the threshold', SMALL, SMALL.replace('1', '0'), '--- a/b\n'),
  weighed('a file one byte above the threshold', SMALL, LARGE, BINARY_B),
  {
    label: 'a file under a threshold of 0',
    base: (dir) => write(dir, 'b', '1\n'),
    side: (dir) => {
      write(dir, 'b', '2\n');
      lowThreshold(dir, 0);
    },
    shows: BINARY_B,
  },
  weighed('a large file marked diff', SMALL, LARGE, '--- a/b\n', 'b diff\n'),
  weighed('a large file under a text driver', SMALL, LARGE, '--- a/b\n', 'b diff=d\n', [
    'diff.d.binary',
    'false',
  ]),
  {
    label: 'a large file added',
    side: (dir) => {
      write(dir, 't', LARGE);
      lowThreshold(dir);
    },
    shows: 'Binary files /dev/null and b/t differ',
  },
  {
    label: 'a large file deleted',
    base: (dir) => write(dir, 't', LARGE),
    side: (dir) => {
      remove(dir, 't');
      lowThreshold(dir);
    },
    shows: 'Binary files a/t and /dev/null differ',
  },
  {
    label: 'a large file turned into a symlink',
    base: (dir) => write(dir, 'l', LARGE),
    side: (dir) => {
      link(dir, 'l', 'one');
      lowThreshold(dir);
    },
    shows: 'Binary files a/l and /dev/null differ',
    posixOnly: true,
  },
  {
    label: 'a symlink with a large target retargeted',
    base: (dir) => link(dir, 'l', 'a-long-target-1'),
    side: (dir) => {
      link(dir, 'l', 'a-long-target-2');
      lowThreshold(dir);
    },
    shows: 'Binary files a/l and b/l differ',
    posixOnly: true,
  },
  {
    label: 'a large gitlink bumped',
    base: (dir) => gitlink(dir, 'sub', OID_ONE),
    side: (dir) => {
      gitlink(dir, 'sub', OID_TWO);
      lowThreshold(dir);
    },
    shows: `+Subproject commit ${OID_TWO}\n`,
  },
  {
    label: 'a large file whose mode alone changes',
    base: (dir) => write(dir, 'x', LARGE),
    side: (dir) => {
      chmodSync(path.join(dir, 'x'), 0o755);
      lowThreshold(dir);
    },
    shows: 'diff --git a/x b/x\nold mode 100644\nnew mode 100755\n',
    posixOnly: true,
  },
];

const MALFORMED_THRESHOLDS = ['abc', '-1', ''] as const;

/** A file whose time no longer matches the index: the pre-flight has to hash it, and git reads the
 *  threshold there. Left alone, its time matches or not with the clock. */
const PLAIN_OVER_TOUCHED: Stop = {
  ...PLAIN,
  arrange: (dir) => {
    utimesSync(path.join(dir, 't'), 1, 1);
    return PLAIN.arrange(dir);
  },
};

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

/** The id git gives a blob of `body`. */
const blobId = (body: string): string =>
  createHash('sha1')
    .update(`blob ${Buffer.byteLength(body)}\0${body}`)
    .digest('hex');

/** A modified, an added and a deleted file beside `c`. */
const EVERY_SIDE: PatchRow = {
  label: 'a modified, an added and a deleted file',
  base: (dir) => {
    write(dir, 't', '1\n');
    write(dir, 'gone', '1\n');
  },
  side: (dir) => {
    write(dir, 't', '2\n');
    write(dir, 'new', '3\n');
    remove(dir, 'gone');
  },
};

/** The two ids of each `index` line. */
const indexLinesOf = (patch: Buffer): ReadonlyArray<ReadonlyArray<string>> =>
  [...patch.toString('latin1').matchAll(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/gm)].map((found) =>
    found.slice(1),
  );

interface LengthRow {
  readonly label: string;
  readonly row: PatchRow;
  /** The one length every id of git's `index` lines has. */
  readonly length: number;
}

const configuredLength = (value: string, length: number): LengthRow => ({
  label: `core.abbrev set to ${value}`,
  row: { ...EVERY_SIDE, config: [['core.abbrev', value]] },
  length,
});

const packedLength = (count: number, length: number): LengthRow => ({
  label: `${count} packed objects`,
  row: {
    ...EVERY_SIDE,
    base: (dir) => {
      packTinyBlobs(dir, count);
      EVERY_SIDE.base?.(dir);
    },
  },
  length,
});

const LENGTH_ROWS: ReadonlyArray<LengthRow> = [
  configuredLength('12', 12),
  configuredLength('no', 40),
  configuredLength('40', 40),
  configuredLength('4', 4),
  configuredLength('auto', 7),
  { label: 'core.abbrev unset', row: EVERY_SIDE, length: 7 },
  packedLength(16_383, 7),
  packedLength(16_384, 8),
];

/** Five fixed digits take millions of tries, so the search for them starts beside the answer. */
const ZERO_RIVAL_COUNTER = 2_876_500;

/** Stores a loose blob, unreferenced, whose id starts with `prefix`. */
const writeRival = (dir: string, prefix: string, from: number): void => {
  const { body } = findObjectWithPrefix(prefix, (counter) => ({
    type: 'blob',
    body: `rival ${from + counter}\n`,
  }));
  runGit(['-C', dir, 'hash-object', '-w', '--stdin'], { input: body });
};

interface RivalRow {
  readonly label: string;
  readonly row: PatchRow;
  /** git's `index` line that the rival lengthens. */
  readonly line: string;
}

const short = (body: string, length = 4): string => blobId(body).slice(0, length);

const rivalRow = (label: string, prefix: string, line: string, from = 0): RivalRow => ({
  label,
  row: {
    ...EVERY_SIDE,
    base: (dir) => {
      writeRival(dir, prefix, from);
      EVERY_SIDE.base?.(dir);
    },
    config: [['core.abbrev', '4']],
  },
  line,
});

const NINE_LINES = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
const SIDE_MERGED = NINE_LINES.replace('9\n', 'nine\n');
const mergedWith = (counter: number): string => SIDE_MERGED.replace('1\n', `${counter}\n`);

/** A first line for main whose clean merge with side writes a blob sharing side's prefix.
 *  The count starts past 1, which would merge into side's own blob. */
const mergeRivalCounter = (): number => {
  const { body } = findObjectWithPrefix(short(SIDE_MERGED), (counter) => ({
    type: 'blob',
    body: mergedWith(counter + 2),
  }));
  return Number(body.slice(0, body.indexOf('\n')));
};

/** The rival is the blob the stopped merge itself writes for `m`, so it appears at the stop. */
const writtenByTheMerge = (): PatchRow => {
  const counter = mergeRivalCounter();
  return {
    label: 'a rival the stopped merge writes',
    base: (dir) => write(dir, 'm', NINE_LINES),
    main: (dir) => write(dir, 'm', NINE_LINES.replace('1\n', `${counter}\n`)),
    side: (dir) => write(dir, 'm', SIDE_MERGED),
    config: [['core.abbrev', '4']],
  };
};

const RIVAL_ROWS: ReadonlyArray<RivalRow> = [
  rivalRow('the new id', short('2\n'), `index ${short('1\n')}..${short('2\n', 5)} 100644`),
  rivalRow('the old id', short('1\n'), `index ${short('1\n', 5)}..${short('2\n')} 100644`),
  rivalRow('the zero id', '00004', `index 00000..${short('3\n')}\n`, ZERO_RIVAL_COUNTER),
];

afterAll(disposeStops);

afterEach(() => {
  vi.useRealTimers();
});

/** The byte of a Latin-1 `é`, which is no UTF-8 sequence. */
const RAW_NAME_BYTE = '\xe9';

interface RawNameRow {
  readonly label: string;
  readonly config: ReadonlyArray<readonly [key: string, value: string]>;
  /** git's `+++` line of the added file. */
  readonly header: string;
}

const RAW_NAME_ROWS: ReadonlyArray<RawNameRow> = [
  { label: 'core.quotePath unset', config: [], header: '+++ "b/a\\351"\n' },
  {
    label: 'core.quotePath = false',
    config: [['core.quotePath', 'false']],
    header: `+++ b/a${RAW_NAME_BYTE}\n`,
  },
];

/** One `fast-import` commit on `branch`: a name is taken byte for byte, with no work tree. */
const imported = (branch: string, from: string, changes: ReadonlyArray<string>): string =>
  [
    `commit refs/heads/${branch}\ncommitter A <a@x> 1700000000 +0000\ndata ${branch.length}\n${branch}\n`,
    from === '' ? '' : `from refs/heads/${from}\n`,
    ...changes,
    '\n',
  ].join('');

const fileLine = (name: string, content: string): string =>
  `M 100644 inline ${name}\ndata ${content.length}\n${content}\n`;

/** `picked` adds, edits and deletes such names; the branch checked out holds none of them. */
const buildRawNames = (dir: string, row: RawNameRow, byte: string): void => {
  const stream = [
    imported('start', '', [fileLine('c', 'x\n')]),
    imported('base', 'start', [fileLine(`d${byte}`, '1\n'), fileLine(`m${byte}`, '2\n')]),
    imported('main', 'base', [fileLine('c', 'main\n')]),
    imported('picked', 'base', [
      fileLine('c', 'side\n'),
      fileLine(`a${byte}`, '3\n'),
      `D d${byte}\n`,
      fileLine(`m${byte}`, '4\n'),
    ]),
  ].join('');
  runGit(['-C', dir, 'fast-import', '--quiet'], { input: text(stream) });
  git(dir, 'checkout', '-q', 'start');
  for (const [key, value] of row.config) git(dir, 'config', key, value);
};

const PICK_IMPORTED: Stop = {
  name: 'an interactive pick of an imported commit',
  arrange: () => ({ upstream: 'main', todo: [{ action: 'pick', rev: 'picked' }] }),
};

// Only Linux holds a file name that is not UTF-8.
describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'rebase patch file raw name interop',
  () => {
    describe.each(RAW_NAME_ROWS)('Given names that are not UTF-8 and $label', (row) => {
      describe('When both tools stop an interactive pick touching them', () => {
        it(
          'Then tsgit keeps the bytes of each name, as git does',
          async () => {
            // Arrange
            const sut = stopBothOver;

            // Act
            const result = await sut(
              (dir) => buildRawNames(dir, row, RAW_NAME_BYTE),
              PICK_IMPORTED,
            );
            // `rm` takes the names as bytes on every Node version the suite runs on.
            onTestFinished(() => {
              execFileSync('rm', ['-rf', result.theirs, result.ours]);
            });

            // Assert
            expect(result.outcome).toBe('conflict');
            expect(patchOf(result.theirs).includes(text(row.header))).toBe(true);
            expectSamePatch(result);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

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
  for (const row of [...CONFIG_ROWS, INTER_HUNK_ROW]) describeShownRow(row);
  for (const row of DRIVER_ROWS) describeShownRow(row);
  for (const row of NAME_ROWS) describeShownRow(row);
  for (const row of QUOTE_PATH_ROWS) describeShownRow(row);
  for (const row of HEADING_ROWS) describeShownRow(row);
  for (const row of ATTRIBUTE_ROWS) describeShownRow(row);
  for (const row of THRESHOLD_ROWS) describeShownRow(row);
  for (const row of SUPPRESS_BLANK_ROWS) describeShownRow(row);
  for (const row of ALGORITHM_ROWS) describeShownRow(row);
  for (const row of CARRIED_ROWS) describeShownRow(row);
  for (const row of HEURISTIC_ROWS) describeShownRow(row);

  describe.each(MALFORMED_THRESHOLDS)(
    'Given core.bigFileThreshold set to "%s" and a touched file',
    (value) => {
      describe('When both tools try a plain rebase', () => {
        it(
          'Then both refuse before writing the rebase state',
          async () => {
            // Arrange
            const row: PatchRow = { ...BESIDE_NESTED, config: [['core.bigFileThreshold', value]] };
            const sut = stopBoth;

            // Act
            const result = await sut(row, PLAIN_OVER_TOUCHED);

            // Assert
            expect(result.exitCode).toBe(128);
            expect(result.outcome).toBe('CONFIG_BAD_NUMERIC_VALUE');
            for (const dir of [result.theirs, result.ours]) {
              expect(existsSync(path.join(dir, '.git', 'rebase-merge'))).toBe(false);
            }
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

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

  describe.each(LENGTH_ROWS)('Given a repository with $label', ({ row, length }) => {
    describe('When both tools stop a plain rebase on it', () => {
      it(
        `Then every id on the index lines has ${length} characters, as git writes`,
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect(result.outcome).toBe('conflict');
          const widths = indexLinesOf(patchOf(result.theirs))
            .flat()
            .map((id) => id.length);
          expect(new Set(widths)).toEqual(new Set([length]));
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(RIVAL_ROWS)('Given a blob sharing four characters with $label', ({ row, line }) => {
    describe('When both tools stop a plain rebase with core.abbrev set to 4', () => {
      it(
        'Then tsgit lengthens that id alone, as git does',
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect(result.outcome).toBe('conflict');
          expect(patchOf(result.theirs).includes(text(line))).toBe(true);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a merged blob sharing four characters with a patch blob', () => {
    describe('When both tools stop a plain rebase whose merge writes it', () => {
      it(
        'Then tsgit sees it at the stop and lengthens the id, as git does',
        async () => {
          // Arrange
          const row = writtenByTheMerge();
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect(result.outcome).toBe('conflict');
          const lengthened = `..${short(SIDE_MERGED, 5)} 100644`;
          expect(patchOf(result.theirs).includes(text(lengthened))).toBe(true);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(STOP_KINDS.filter(({ stop }) => stop !== PLAIN && stop !== REBASE_MERGES))(
    'Given core.abbrev set to 12, at $stop.name',
    ({ stop, outcome }) => {
      describe('When both tools stop there', () => {
        it(
          'Then tsgit writes ids of 12 characters, as git does',
          async () => {
            // Arrange
            const row: PatchRow = { ...BESIDE_NESTED, config: [['core.abbrev', '12']] };
            const sut = stopBoth;

            // Act
            const result = await sut(row, stop);

            // Assert
            expect(result.outcome).toBe(outcome);
            const ids = indexLinesOf(patchOf(result.theirs)).flat();
            expect(new Set(ids.map((id) => id.length))).toEqual(new Set([12]));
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

/** A `.gitmodules` row named `n<path>`, with the value of its `ignore` key when it has one. */
const moduleRow = (name: string, ignore?: string): string =>
  `[submodule "n${name}"]\n\tpath = ${name}\n\turl = ./x\n${
    ignore === undefined ? '' : `\tignore = ${ignore}\n`
  }`;

const gitmodules = (dir: string, ...rows: ReadonlyArray<string>): void => {
  write(dir, '.gitmodules', rows.join(''));
};

/** The base records the gitlink `s` and the given `.gitmodules`; side bumps the link. */
const bumpUnder = (content: string): Pick<PatchRow, 'base' | 'side'> => ({
  base: (dir) => {
    gitlink(dir, 's', OID_ONE);
    gitmodules(dir, content);
  },
  side: (dir) => gitlink(dir, 's', OID_TWO),
});

interface GitlinkRow extends PatchRow {
  /** The paths of the blocks git keeps in its patch. */
  readonly listed: ReadonlyArray<string>;
}

const listedIn = (patch: Buffer): ReadonlyArray<string> =>
  [...patch.toString('latin1').matchAll(/^diff --git a\/(\S+) /gm)].map((match) =>
    String(match[1]),
  );

const ONLY_C = ['c'];
const C_AND_LINK = ['c', 's'];

const HIDDEN_GITLINK_ROWS: ReadonlyArray<GitlinkRow> = [
  {
    label: 'a bump, an add and a delete of links .gitmodules ignores',
    base: (dir) => {
      gitlink(dir, 's', OID_ONE);
      gitlink(dir, 't', OID_ONE);
      gitmodules(dir, moduleRow('s', 'all'), moduleRow('t', 'all'), moduleRow('u', 'all'));
    },
    side: (dir) => {
      gitlink(dir, 's', OID_TWO);
      gitlink(dir, 'u', OID_ONE);
      remove(dir, 't');
    },
    listed: ONLY_C,
  },
  {
    label: 'a bump the repository config ignores',
    ...bumpUnder(moduleRow('s')),
    config: [['submodule.ns.ignore', 'all']],
    listed: ONLY_C,
  },
  {
    label: 'a bump the repository config ignores over a row saying none',
    ...bumpUnder(moduleRow('s', 'none')),
    config: [['submodule.ns.ignore', 'all']],
    listed: ONLY_C,
  },
  {
    label: 'a bump ignored by the .gitmodules of the branch and not by the one of onto',
    ...bumpUnder(moduleRow('s', 'all')),
    main: (dir) => gitmodules(dir, moduleRow('s', 'none')),
    listed: ONLY_C,
  },
  {
    label: 'a bump with .gitmodules in conflict and no ignore value',
    base: (dir) => {
      gitlink(dir, 's', OID_ONE);
      gitmodules(dir, moduleRow('s'));
    },
    main: (dir) => gitmodules(dir, moduleRow('s'), '# main\n'),
    side: (dir) => {
      gitlink(dir, 's', OID_TWO);
      gitmodules(dir, moduleRow('s'), '# side\n');
    },
    listed: ['.gitmodules', 'c'],
  },
];

const LISTED_GITLINK_ROWS: ReadonlyArray<GitlinkRow> = [
  ...['none', 'dirty', 'untracked', 'All', 'bogus'].map((value) => ({
    label: `a bump under the .gitmodules value ${value}`,
    ...bumpUnder(moduleRow('s', value)),
    listed: C_AND_LINK,
  })),
  {
    label: 'a bump the repository config asks to see over a row saying all',
    ...bumpUnder(moduleRow('s', 'all')),
    config: [['submodule.ns.ignore', 'none']],
    listed: C_AND_LINK,
  },
  {
    label: 'a bump ignored by the .gitmodules of onto and not by the one of the branch',
    ...bumpUnder(moduleRow('s')),
    main: (dir) => gitmodules(dir, moduleRow('s', 'all')),
    listed: C_AND_LINK,
  },
  {
    label: 'a bump under diff.ignoreSubmodules = all',
    ...bumpUnder(moduleRow('s')),
    config: [['diff.ignoreSubmodules', 'all']],
    listed: C_AND_LINK,
  },
  {
    label: 'a bump of a submodule that submodule.active leaves out',
    ...bumpUnder(moduleRow('s')),
    config: [['submodule.active', 'elsewhere']],
    listed: C_AND_LINK,
  },
  {
    label: 'a repository value no row names',
    ...bumpUnder(moduleRow('other')),
    config: [['submodule.ns.ignore', 'bogus']],
    listed: C_AND_LINK,
  },
  {
    label: 'an ignored link turned into a file',
    base: (dir) => {
      gitlink(dir, 's', OID_ONE);
      gitmodules(dir, moduleRow('s', 'all'));
    },
    side: (dir) => {
      remove(dir, 's');
      write(dir, 's', 'file\n');
    },
    listed: ['c', 's', 's'],
  },
];

const PLAIN_AND_INTERACTIVE = STOPS.filter((stop) => stop !== REBASE_MERGES);

const describeGitlinkRow = (row: GitlinkRow): void => {
  describe.each(PLAIN_AND_INTERACTIVE)(`Given side making ${row.label} under $name`, (stop) => {
    describe('When both tools stop on it', () => {
      it(
        `Then both patches list ${row.listed.join(', ')} with the same bytes`,
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, stop);

          // Assert
          expect(result.outcome).toBe('conflict');
          expect(listedIn(patchOf(result.theirs))).toEqual(row.listed);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

/** A first pick that stops, then a second one that stops too and bumps the link again. */
const TWO_STOPS: PatchRow = {
  label: 'two bumps of an ignored link',
  ...bumpUnder(moduleRow('s', 'all')),
  next: (dir) => {
    gitlink(dir, 's', OID_ONE);
    write(dir, 'c', 'next\n');
  },
};

const EDIT_ONTO_MAIN: Stop = {
  name: 'an interactive rebase',
  arrange: () => ({
    upstream: 'main',
    todo: [
      { action: 'edit', rev: 'side~1' },
      { action: 'pick', rev: 'side' },
    ],
  }),
};

/** Side adds the gitlink `s` and drops it again, so only replayed commits hold it; its tip declares
 *  `branch` for it where the base, and so `onto`, declares `onto`. */
const passingLink = (branch: string, onto: string): PatchRow => ({
  label: `a passing link ignored as ${branch} by the branch and ${onto} by onto`,
  base: (dir) => gitmodules(dir, moduleRow('s', onto)),
  side: (dir) => gitlink(dir, 's', OID_ONE),
  next: (dir) => {
    remove(dir, 's');
    gitmodules(dir, moduleRow('s', branch));
  },
});

/** A link the branch tip holds as HEAD does: git's pre-flight has no need of its mode. */
const tipLink = (first: string, tip: string): PatchRow => ({
  label: `a link the tip holds, ignored as ${first} by the base and ${tip} by the tip`,
  ...bumpUnder(moduleRow('s', first)),
  next: (dir) => gitmodules(dir, moduleRow('s', tip)),
});

const besideStaged = (first: string, tip: string): PatchRow => {
  const rowsOf = (ignore: string): string => moduleRow('s', ignore) + moduleRow('p', 'all');
  return {
    label: `a link beside a staged one, ignored as ${first} by the base and ${tip} by the tip`,
    base: (dir) => {
      gitlink(dir, 's', OID_ONE);
      gitlink(dir, 'p', OID_ONE);
      gitmodules(dir, rowsOf(first));
    },
    side: (dir) => gitlink(dir, 's', OID_TWO),
    next: (dir) => gitmodules(dir, rowsOf(tip)),
  };
};

const EDIT_OVER_STAGED: Stop = {
  name: 'an interactive edit over a staged link',
  arrange: (dir) => {
    const onto = EDIT.arrange(dir);
    gitlink(dir, 'p', OID_TWO);
    return onto;
  },
};

const PASSING_LINKS = [
  { row: tipLink('none', 'all'), stops: [EDIT], listed: C_AND_LINK },
  { row: tipLink('all', 'none'), stops: [EDIT], listed: ONLY_C },
  // Another link staged apart from HEAD makes the pre-flight read the tip's rows, for `s` too.
  { row: besideStaged('none', 'all'), stops: [EDIT_OVER_STAGED], listed: ONLY_C },
  { row: besideStaged('all', 'none'), stops: [EDIT_OVER_STAGED], listed: C_AND_LINK },
  { row: passingLink('all', 'none'), stops: STOPS, listed: ONLY_C },
  { row: passingLink('none', 'all'), stops: [PLAIN], listed: C_AND_LINK },
  // Nothing upstream to compare with, so the first read is the stop's, past the checkout.
  { row: passingLink('all', 'none'), stops: [EDIT], listed: C_AND_LINK },
];

interface RefusedValue {
  readonly label: string;
  readonly section: string;
  readonly code: string;
}

const REFUSED_VALUES: ReadonlyArray<RefusedValue> = [
  { label: 'unknown', section: '\tignore = bogus\n', code: 'CONFIG_INVALID_ENUM_VALUE' },
  { label: 'valueless', section: '\tignore\n', code: 'CONFIG_MISSING_VALUE' },
];

describe.skipIf(!GIT_AVAILABLE)('rebase patch file interop, ignored submodules', () => {
  afterEach(() => vi.useRealTimers());
  afterAll(disposeStops);

  for (const row of [...HIDDEN_GITLINK_ROWS, ...LISTED_GITLINK_ROWS]) describeGitlinkRow(row);

  describe.each(PASSING_LINKS)('Given $row.label', ({ row, stops, listed }) => {
    describe.each(stops)('When both tools stop on it under $name', (stop) => {
      it(
        `Then both patches list ${listed.join(', ')} with the same bytes`,
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, stop);

          // Assert
          expect(listedIn(patchOf(result.theirs))).toEqual(listed);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([PLAIN, EDIT_ONTO_MAIN])(
    'Given two stops on an ignored link under $name',
    (stop) => {
      describe('When both tools resolve the first and continue', () => {
        it(
          'Then the second patch leaves the link out in both',
          async () => {
            // Arrange
            const stopped = await stopBoth(TWO_STOPS, stop);
            for (const dir of [stopped.theirs, stopped.ours]) {
              write(dir, 'c', 'resolved\n');
              git(dir, 'add', 'c');
            }
            const repo = await openRepository({ cwd: stopped.ours });
            onTestFinished(() => repo.dispose());
            const sut = repo.rebase.continue;

            // Act
            tryRunGitWithExit(['-C', stopped.theirs, 'rebase', '--continue'], { env: DATED_ENV });
            const result = await outcomeOf(sut);

            // Assert
            expect(result).toBe('conflict');
            expect(listedIn(patchOf(stopped.theirs))).toEqual(ONLY_C);
            expectSamePatch(stopped);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(REFUSED_VALUES)('Given an $label ignore value of a link nothing moves', (value) => {
    describe.each([...STOPS, EDIT])('When both tools run $name', (stop) => {
      it(
        'Then both stop as without the value',
        async () => {
          // Arrange
          const row: PatchRow = {
            label: value.label,
            base: (dir) => {
              gitlink(dir, 's', OID_ONE);
              gitmodules(dir, moduleRow('s'));
            },
            main: (dir) =>
              appendFileSync(
                path.join(dir, '.git', 'config'),
                `[submodule "ns"]\n${value.section}`,
              ),
            side: () => {},
          };
          const sut = stopBoth;

          // Act
          const result = await sut(row, stop);

          // Assert
          expect(result.outcome).toBe(stop === EDIT ? 'stopped' : 'conflict');
          expect(result.exitCode).toBe(stop === EDIT ? 0 : 1);
          expectSamePatch(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  const LINK_HOLDERS = [
    { held: 'the branch tip', history: bumpUnder(moduleRow('s')) },
    { held: 'replayed commits alone', history: passingLink('none', 'none') },
  ];

  describe.each(
    REFUSED_VALUES.flatMap((value) => LINK_HOLDERS.map((holder) => ({ ...value, ...holder }))),
  )('Given an $label ignore value in the repository and a link in $held', (value) => {
    describe.each(PLAIN_AND_INTERACTIVE)('When both tools run $name', (stop) => {
      it(
        'Then both refuse before any write',
        async () => {
          // Arrange
          const refusing: Stop = {
            ...stop,
            arrange: (dir) => {
              const onto = stop.arrange(dir);
              appendFileSync(
                path.join(dir, '.git', 'config'),
                `[submodule "ns"]\n${value.section}`,
              );
              return onto;
            },
          };
          const row: PatchRow = { ...value.history, label: value.label };
          const sut = stopBoth;

          // Act
          const result = await sut(row, refusing);

          // Assert
          expect(result.exitCode).toBe(128);
          expect(result.outcome).toBe(value.code);
          for (const dir of [result.theirs, result.ours]) {
            expect(existsSync(path.join(dir, '.git', 'rebase-merge'))).toBe(false);
            expect(git(dir, 'symbolic-ref', 'HEAD').trim()).toBe('refs/heads/side');
          }
        },
        ROW_TIMEOUT,
      );
    });
  });
});
