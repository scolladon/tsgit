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

import { chmodSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { gitRebaseStep, installHookLog, setHookFlag } from './rebase-hook-log.js';
import {
  commitAll,
  disposeStops,
  EDIT,
  EMPTY_PICK,
  expectSamePatch,
  FIXUP,
  git,
  HOOK_REFUSAL,
  outcomeOf,
  type PatchRow,
  PLAIN,
  patchOf,
  remove,
  SQUASH,
  STOPS,
  type Stop,
  type StopRun,
  stopBoth,
  text,
  write,
} from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

/** `lines` stand above the hunk; only the last line of `d` changes. */
const bodyOf = (
  lines: ReadonlyArray<string>,
  last: string,
  filler: ReadonlyArray<string> = ['1', '2', '3', '4', '5'],
): Buffer => text(`${[...lines, ...filler, last].join('\n')}\n`);

interface HeadingRow {
  readonly label: string;
  /** The `diff` attribute line of `d`; empty for none. */
  readonly attributes: string;
  readonly config: ReadonlyArray<readonly [key: string, value: string]>;
  readonly lines: ReadonlyArray<string>;
  /** What follows the second `@@` of git's hunk header of `d`. */
  readonly heading: string;
  /** The five lines between `lines` and the changed one; digits unless a driver reads them. */
  readonly filler?: ReadonlyArray<string>;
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

/** No built-in pattern takes `;`. */
const INERT_FILLER = [';', ';', ';', ';', ';'];

/** `sample` is the driver's own line; the default rule would take `ignored`, which stands below it. */
const builtin = (
  driver: string,
  sample: string,
  ignored: string,
  heading: string = sample,
): HeadingRow => ({
  label: `the built-in ${driver} driver`,
  attributes: `d diff=${driver}`,
  config: [],
  lines: [sample, ignored],
  filler: INERT_FILLER,
  heading: ` ${heading}`,
});

const PYTHON_LINES = ['async def f(a):', 'return a'] as const;

const BUILTIN_ROWS: ReadonlyArray<HeadingRow> = [
  builtin('ada', 'procedure Foo is', 'type T is'),
  builtin('bash', 'foo() {', 'zzz=1'),
  builtin('bibtex', '@article{key,', 'title = x', '@article{key'),
  builtin('css', '.nav {', 'color: red;'),
  builtin('dts', '&uart0 {', 'status = "okay";'),
  builtin('elixir', 'def f(x) do', 'defstruct [:a]'),
  builtin('fortran', 'subroutine foo(a)', 'x = 1'),
  builtin('fountain', 'INT. HOUSE', 'action'),
  builtin('golang', 'func f(a int) {', 'return a'),
  {
    ...builtin('golang', 'type A struct { x int }', 'return a', 'type A struct {'),
    label: 'the built-in golang driver on a type',
  },
  builtin('html', '<h2 id="a">T</h2>', 'text'),
  builtin('ini', '[core]', 'name = x'),
  builtin('kotlin', 'fun f(a: Int) {', 'return a'),
  builtin('markdown', '## Title', 'body'),
  builtin('matlab', 'function y = f(x)', 'y = x;'),
  builtin('pascal', 'procedure Foo;', 'begin'),
  builtin('python', ...PYTHON_LINES),
  builtin('ruby', 'def f(a)', 'end'),
  builtin('scheme', '(define (f x)', 'x'),
  builtin('tex', '\\section{Intro}', 'text'),
  builtin('cpp', 'int f(void)', 'label:'),
  builtin('csharp', 'public int F(int a)', 'return F(a)'),
  builtin('java', 'public int f(int a) {', 'return a'),
  builtin('objc', '- (void)foo:(int)a', 'return a'),
  builtin('perl', 'sub foo {', 'return $a'),
  {
    ...builtin('perl', 'sub max($$) {', 'return $a', '($$)'),
    label: 'the built-in perl driver on a prototype',
  },
  {
    ...builtin('perl', 'BEGIN {', 'x = 1', 'BEGIN'),
    label: 'the built-in perl driver on a block',
  },
  builtin('php', 'public function f($a)', 'return $a'),
  builtin('r', 'f <- function(x) {', 'return(x)'),
  builtin('rust', 'pub fn f(a: u8) {', 'let x = a'),
  builtin('swift', 'public func f(a: Int) {', 'return a'),
  {
    ...builtin('python', ...PYTHON_LINES),
    label: 'a configured pattern over the built-in one',
    config: [['diff.python.xfuncname', '^(return.*)$']],
    heading: ' return a',
  },
  {
    ...builtin('python', ...PYTHON_LINES),
    label: 'a built-in driver configured for binary only, under diff.default.xfuncname',
    config: [
      ['diff.python.binary', 'false'],
      ['diff.default.xfuncname', '^(return.*)$'],
    ],
  },
];

const patchRowOf = (row: HeadingRow): PatchRow => ({
  label: row.label,
  base: (dir) => {
    write(dir, 'd', bodyOf(row.lines, 'x', row.filler));
    write(dir, '.gitattributes', `${row.attributes}\n`);
  },
  side: (dir) => write(dir, 'd', bodyOf(row.lines, 'y', row.filler)),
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

  describe.each([...ROWS, ...BUILTIN_ROWS])('Given $label', (row) => {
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

const REFUSED = 'INVALID_HUNK_HEADING_PATTERN';
const GIT_FATAL = 128;

/** What is left aside: the object store, what a stop never writes, and the editor template git
 *  writes into `COMMIT_EDITMSG`, which the suite's hook log copies. */
const NOT_STATE = new Set([
  'objects',
  'hooks',
  'info',
  'config',
  'description',
  'index',
  'COMMIT_EDITMSG',
  'hook.log',
]);

/** git copies a hand-written todo line as typed, without the subject tsgit's own lines carry. */
const withoutSubjects = (todo: string): string => todo.replace(/^(\w+ [0-9a-f]+) # .*$/gm, '$1');

const filesUnder = (dir: string, prefix: string): ReadonlyArray<string> =>
  readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (NOT_STATE.has(name)) return [];
    return entry.isDirectory() ? filesUnder(dir, name) : [name];
  });

const stateOf = (dir: string): Readonly<Record<string, string>> => {
  const gitDir = path.join(dir, '.git');
  const files = filesUnder(gitDir, '').map((name) => {
    const content = readFileSync(path.join(gitDir, name), 'latin1');
    return [name, name === 'rebase-merge/done' ? withoutSubjects(content) : content] as const;
  });
  return { ...Object.fromEntries(files), 'index stages': git(dir, 'ls-files', '--stage') };
};

const expectSameState = (run: Pick<StopRun, 'theirs' | 'ours'>): void => {
  expect(stateOf(run.ours)).toEqual(stateOf(run.theirs));
};

/** Onto a commit beside the base, so the picked `edit` applies cleanly and is not a fast-forward. */
const EDIT_REPLAYED: Stop = {
  name: 'an interactive edit of a replayed commit',
  arrange: (dir) => {
    git(dir, 'checkout', '-q', '-b', 'beside', 'main~1');
    write(dir, 'beside', 'beside\n');
    commitAll(dir, 'beside');
    git(dir, 'checkout', '-q', 'side');
    return { upstream: 'beside', todo: [{ action: 'edit', rev: 'side' }] };
  },
};

/** The same, with no todo: a plain rebase whose pick a hook refuses. */
const PLAIN_HOOK_REFUSAL: Stop = {
  name: 'a plain rebase whose pick a hook refuses',
  arrange: (dir) => {
    EDIT_REPLAYED.arrange(dir);
    installHookLog(dir, ['prepare-commit-msg']);
    setHookFlag(dir, 'fail', 'prepare-commit-msg');
    return { upstream: 'beside' };
  },
};

/** Onto the base under the lead commit, so the squash applies cleanly and the hook refuses it. */
const SQUASH_HOOK_REFUSAL: Stop = {
  name: 'a squash a hook refuses',
  arrange: (dir) => {
    const onto = SQUASH.arrange(dir);
    installHookLog(dir, ['prepare-commit-msg']);
    setHookFlag(dir, 'fail', 'prepare-commit-msg');
    return { ...onto, upstream: 'main~1' };
  },
};

const INVALID = ['diff.a.xfuncname', '('] as const;

/** `c` conflicts and heads the patch; `d`, of driver `a`, comes after it. */
const invalidRow = (
  label: string,
  changes: Pick<PatchRow, 'base' | 'side'>,
  config: PatchRow['config'] = [INVALID],
): PatchRow => ({
  label,
  base: (dir) => {
    write(dir, '.gitattributes', 'd diff=a\n');
    changes.base?.(dir);
  },
  side: changes.side,
  config,
});

const MODIFIED = invalidRow('a modified file', {
  base: (dir) => write(dir, 'd', bodyOf(PLAIN_LINES, 'x')),
  side: (dir) => write(dir, 'd', bodyOf(PLAIN_LINES, 'y')),
});

const added = (label: string, content: Buffer, config?: PatchRow['config']): PatchRow =>
  invalidRow(label, { side: (dir) => write(dir, 'd', content) }, config);

const FAILING_BLOCKS: ReadonlyArray<PatchRow> = [
  MODIFIED,
  added('an added file', bodyOf(PLAIN_LINES, 'y')),
  added('an added empty file', text('')),
  added('an added file under diff.default.xfuncname only', bodyOf(PLAIN_LINES, 'y'), [
    ['diff.default.xfuncname', '('],
  ]),
  invalidRow('a deleted file', {
    base: (dir) => write(dir, 'd', bodyOf(PLAIN_LINES, 'x')),
    side: (dir) => remove(dir, 'd'),
  }),
  invalidRow('a negated last pattern', MODIFIED, [['diff.a.xfuncname', '!^D']]),
];

const executable = (dir: string): void => chmodSync(path.join(dir, 'd'), 0o755);

const MODE_BLOCKS: ReadonlyArray<PatchRow> = [
  invalidRow('a modified file that turns executable', {
    base: (dir) => write(dir, 'd', bodyOf(PLAIN_LINES, 'x')),
    side: (dir) => {
      write(dir, 'd', bodyOf(PLAIN_LINES, 'y'));
      executable(dir);
    },
  }),
  invalidRow('a mode change alone', {
    base: (dir) => write(dir, 'd', bodyOf(PLAIN_LINES, 'x')),
    side: executable,
  }),
];

const UNREACHED: ReadonlyArray<PatchRow> = [
  {
    ...MODIFIED,
    label: 'a -diff file under an invalid diff.default.xfuncname',
    base: (dir) => {
      write(dir, '.gitattributes', 'c diff=ok\nd -diff\n');
      write(dir, 'd', bodyOf(PLAIN_LINES, 'x'));
    },
    config: [
      ['diff.default.xfuncname', '('],
      ['diff.ok.xfuncname', '^x'],
    ],
  },
  {
    ...MODIFIED,
    label: 'an invalid pattern of a driver no changed file uses',
    config: [['diff.unused.xfuncname', '(']],
  },
  added('an added file whose own driver is invalid and default is valid', bodyOf([], 'y'), [
    INVALID,
    ['diff.default.xfuncname', '^x'],
  ]),
];

const EVERY_STOP: ReadonlyArray<Stop> = [
  ...STOPS,
  SQUASH,
  FIXUP,
  EDIT,
  EDIT_REPLAYED,
  EMPTY_PICK,
  HOOK_REFUSAL,
  PLAIN_HOOK_REFUSAL,
  SQUASH_HOOK_REFUSAL,
];

/** A side of two commits: the first leaves `d` alone, the second changes it and `c` again. */
const laterRow: PatchRow = {
  label: 'a pattern only the second commit meets',
  base: (dir) => {
    write(dir, '.gitattributes', 'd diff=a\n');
    write(dir, 'd', bodyOf(PLAIN_LINES, 'x'));
  },
  side: () => {},
  next: (dir) => {
    write(dir, 'c', 'next\n');
    write(dir, 'd', bodyOf(PLAIN_LINES, 'y'));
  },
  config: [INVALID],
};

const resolveConflict = (dir: string): void => {
  write(dir, 'c', 'resolved\n');
  git(dir, 'add', 'c');
};

interface Resume {
  readonly label: string;
  readonly stop: Stop;
  readonly step: 'continue' | 'skip';
  readonly prepare: (dir: string) => void;
}

/** Both lines `edit`, onto the base: each fast-forwards, and the first leaves its `message`. */
const EDIT_TWICE: Stop = {
  name: 'two fast-forwarded edits',
  arrange: () => ({
    upstream: 'main~1',
    todo: [
      { action: 'edit', rev: 'side~1' },
      { action: 'edit', rev: 'side' },
    ],
  }),
};

const INTERACTIVE_PICK = STOPS[2] as Stop;

const RESUMES: ReadonlyArray<Resume> = [
  { label: 'a plain --continue', stop: PLAIN, step: 'continue', prepare: resolveConflict },
  { label: 'a plain --skip', stop: PLAIN, step: 'skip', prepare: () => {} },
  {
    label: 'an interactive --continue',
    stop: INTERACTIVE_PICK,
    step: 'continue',
    prepare: resolveConflict,
  },
  { label: 'an interactive --skip', stop: INTERACTIVE_PICK, step: 'skip', prepare: () => {} },
  { label: 'a --continue into an edit', stop: EDIT_TWICE, step: 'continue', prepare: () => {} },
];

const resumeOurs = async (dir: string, step: Resume['step']): Promise<string> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await outcomeOf(() => repo.rebase[step]() as ReturnType<Repository['rebase']['run']>);
  } finally {
    await repo.dispose();
  }
};

const resumeBoth = async (run: StopRun, step: Resume['step']) => ({
  exitCode: gitRebaseStep(run.theirs, `--${step}`).exitCode,
  outcome: await resumeOurs(run.ours, step),
});

const headOf = (dir: string): string => git(dir, 'rev-parse', 'HEAD').trim();

describe.skipIf(!GIT_AVAILABLE)('rebase patch file with an invalid heading pattern', () => {
  afterEach(() => vi.useRealTimers());
  afterAll(disposeStops);

  describe.each(EVERY_STOP)('Given $name', (stop) => {
    describe('When both tools reach the pattern', () => {
      it(
        "Then both refuse and leave git's state",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(MODIFIED, stop);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([GIT_FATAL, REFUSED]);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(FAILING_BLOCKS)('Given the pattern fails on $label', (row) => {
    describe('When both tools stop on the commit', () => {
      it(
        "Then both refuse and leave git's state",
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([GIT_FATAL, REFUSED]);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(process.platform === 'win32')('where files have an executable bit', () => {
    describe.each(MODE_BLOCKS)('Given the pattern fails on $label', (row) => {
      describe('When both tools stop on the commit', () => {
        it(
          "Then both refuse and leave git's state",
          async () => {
            // Arrange
            const sut = stopBoth;

            // Act
            const result = await sut(row, PLAIN);

            // Assert
            expect([result.exitCode, result.outcome]).toEqual([GIT_FATAL, REFUSED]);
            expectSameState(result);
          },
          ROW_TIMEOUT,
        );
      });
    });
  });

  describe.each(UNREACHED)('Given $label', (row) => {
    describe('When both tools stop on the commit', () => {
      it(
        'Then both report the conflict',
        async () => {
          // Arrange
          const sut = stopBoth;

          // Act
          const result = await sut(row, PLAIN);

          // Assert
          expect([result.exitCode, result.outcome]).toEqual([1, 'conflict']);
          expectSameState(result);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(RESUMES)('Given a later commit reached through $label', (resume) => {
    describe('When both tools resume', () => {
      it(
        "Then both refuse and leave git's state",
        async () => {
          // Arrange
          const run = await stopBoth(laterRow, resume.stop);
          resume.prepare(run.theirs);
          resume.prepare(run.ours);
          const sut = resumeBoth;

          // Act
          const result = await sut(run, resume.step);

          // Assert
          expect(result).toEqual({ exitCode: GIT_FATAL, outcome: REFUSED });
          expectSameState(run);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a rebase the pattern refused', () => {
    describe('When both tools resolve and continue', () => {
      it(
        'Then both finish on the same HEAD',
        async () => {
          // Arrange
          const run = await stopBoth(MODIFIED, PLAIN);
          resolveConflict(run.theirs);
          resolveConflict(run.ours);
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
  });
});
