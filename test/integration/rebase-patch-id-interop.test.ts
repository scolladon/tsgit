/**
 * Cross-tool interop — which commits a rebase finds already upstream. git compares patch ids over
 * the exact bytes of each change, ignoring only space, TAB, LF, CR and the no-newline marker. Every
 * row builds one history, copies it, and rebases it with git and with tsgit: plain, with
 * `--rebase-merges`, and interactively, where only the todo backup shows the list the tool
 * generated.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         rebase drops a commit as already upstream exactly when git's patch id says so, down to the byte
 *   interopSurface: rebaseMerge
 */

import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { computePatchId } from '../../src/application/primitives/patch-id.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { readDirBytes } from './rebase-hook-log.js';
import { trackedRepositories } from './repository-lifecycle.js';

const openTrackedRepository = trackedRepositories();

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const TODO_FILES = ['done', 'git-rebase-todo', 'git-rebase-todo.backup'];
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
};

/** What git does with side's commit. */
type Fate = 'stopped' | 'dropped' | 'replayed';

interface Row {
  readonly label: string;
  readonly fate: Fate;
  /** `f` as main leaves it, and as side does; both start at `x\n`. */
  readonly main: Buffer;
  readonly side: Buffer;
  readonly isExecutableOnSide?: true;
  /** Set on a stopping row: the line of side's content that git's patch file must hold raw. */
  readonly patchLine?: Buffer;
}

const text = (content: string): Buffer => Buffer.from(content, 'latin1');

/** `y` on main against `y` led by one character git does not count as whitespace. */
const ledBy = (label: string, ...bytes: ReadonlyArray<number>): Row => ({
  label: `a ${label} on one side only`,
  fate: 'stopped',
  main: text('y\n'),
  side: Buffer.concat([Buffer.from(bytes), text('y\n')]),
});

const ROWS: ReadonlyArray<Row> = [
  {
    label: 'different Latin-1 edits',
    fate: 'stopped',
    main: text('\xe9\n'),
    side: text('\xe8\n'),
    patchLine: text('\n+\xe8\n'),
  },
  ledBy('no-break space', 0xc2, 0xa0),
  { ...ledBy('byte order mark', 0xef, 0xbb, 0xbf), patchLine: text('\n+\xef\xbb\xbfy\n') },
  ledBy('vertical tab', 0x0b),
  ledBy('form feed', 0x0c),
  ledBy('line separator', 0xe2, 0x80, 0xa8),
  {
    label: 'a final newline on one side only',
    fate: 'dropped',
    main: text('y\n'),
    side: text('y'),
  },
  { label: 'the same Latin-1 edit', fate: 'dropped', main: text('\xe9\n'), side: text('\xe9\n') },
  { label: 'a TAB against a space', fate: 'dropped', main: text('a b\n'), side: text('a\tb\n') },
  { label: 'a CR on one side only', fate: 'dropped', main: text('y\n'), side: text('y\r\n') },
];

const EXECUTABLE_ROW: Row = {
  label: 'the same edit plus an executable bit',
  fate: 'replayed',
  main: text('y\n'),
  side: text('y\n'),
  isExecutableOnSide: true,
};

let root: string;
let seed: string;
let rows = 0;

const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitBytes = (dir: string, file: string, content: Buffer, message: string): void => {
  writeFileSync(path.join(dir, file), content);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', message);
};

const buildSeed = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'merge.conflictStyle', 'merge');
  writeFileSync(path.join(dir, 'g'), 'g\n');
  git(dir, 'add', 'g');
  commitBytes(dir, 'f', text('x\n'), 'base');
};

/** main edits `f`; side, from the base, edits `f` its own way and is checked out. */
const buildRow = (dir: string, row: Row): void => {
  git(dir, 'checkout', '-q', '-b', 'side');
  git(dir, 'checkout', '-q', 'main');
  commitBytes(dir, 'f', row.main, 'main f');
  git(dir, 'checkout', '-q', 'side');
  if (row.isExecutableOnSide) chmodSync(path.join(dir, 'f'), 0o755);
  commitBytes(dir, 'f', row.side, 'side f');
};

/** A pair of commits on `g` that conflict: the stop that keeps the backup on disk. */
const addStopper = (dir: string): void => {
  git(dir, 'checkout', '-q', 'main');
  commitBytes(dir, 'g', text('main\n'), 'main g');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 'g', text('side\n'), 'side g');
};

const twin = async (...steps: ReadonlyArray<(dir: string) => void>) => {
  rows += 1;
  const theirs = path.join(root, `git-${rows}`);
  cpSync(seed, theirs, { recursive: true, verbatimSymlinks: true });
  for (const step of steps) step(theirs);
  const ours = `${theirs}-ts`;
  cpSync(theirs, ours, { recursive: true, verbatimSymlinks: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return { theirs, ours, repo: await openTrackedRepository({ cwd: ours }) };
};

const todoFiles = (dir: string): ReadonlyArray<readonly [string, string | undefined]> => {
  const files = readDirBytes(dir, 'rebase-merge');
  return TODO_FILES.map((name) => [name, files[name]]);
};

const stateOf = (dir: string) => ({
  index: git(dir, 'ls-files', '--stage'),
  head: git(dir, 'rev-parse', 'HEAD'),
  todo: todoFiles(dir),
});

const gitFate = (dir: string, exitCode: number): Fate => {
  if (exitCode !== 0) return 'stopped';
  const isOnMain = git(dir, 'rev-parse', 'HEAD') === git(dir, 'rev-parse', 'main');
  return isOnMain ? 'dropped' : 'replayed';
};

const answerOf = (result: Awaited<ReturnType<Repository['rebase']['run']>>) => ({
  kind: result.kind,
  commits: result.kind === 'rebased' ? result.commits.length : undefined,
});

const ANSWERS: Readonly<Record<Fate, ReturnType<typeof answerOf>>> = {
  stopped: { kind: 'conflict', commits: undefined },
  dropped: { kind: 'rebased', commits: 0 },
  replayed: { kind: 'rebased', commits: 1 },
};

const patchOf = (dir: string): Buffer =>
  readFileSync(path.join(dir, '.git', 'rebase-merge', 'patch'));

const expectSamePatchFile = ({ theirs, ours }: { theirs: string; ours: string }): void => {
  expect(Buffer.compare(patchOf(ours), patchOf(theirs))).toBe(0);
};

const titleOf = (fate: Fate, compared: string): string =>
  fate === 'stopped'
    ? `Then git stops and tsgit matches its ${compared}`
    : `Then git has the commit ${fate} and tsgit matches its ${compared}`;

const rebaseTitleOf = ({ fate }: Pick<Row, 'fate'>): string => {
  const title = titleOf(fate, 'answer, index, HEAD and todo files');
  return fate === 'stopped' ? `${title} and patch file` : title;
};

const FORMS = [
  { form: 'a plain rebase', flags: [], options: {} },
  { form: 'a --rebase-merges rebase', flags: ['--rebase-merges'], options: { rebaseMerges: true } },
] as const;

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-patch-id-')));
  seed = path.join(root, 'seed');
  buildSeed(seed);
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A history to rebase: side's commit of interest has the subject `side f`. */
interface History {
  readonly label: string;
  readonly fate: Fate;
  readonly build: (dir: string) => void;
  /** Set on a stopping history: the line git's patch file must hold raw. */
  readonly patchLine?: Buffer;
}

const describeRow = (row: Row): void => {
  describeHistory({ ...row, build: (dir) => buildRow(dir, row) });
};

const describeHistory = (history: History): void => {
  describe(`Given main and side with ${history.label}`, () => {
    describe.each(FORMS)('When both tools run $form onto main', ({ flags, options }) => {
      it(
        rebaseTitleOf(history),
        async () => {
          // Arrange
          const fixture = await twin(history.build);
          const sut = fixture.repo.rebase;

          // Act
          const { exitCode } = tryRunGitWithExit(
            ['-C', fixture.theirs, 'rebase', ...flags, 'main'],
            { env: DATED_ENV },
          );
          const result = await sut.run({ upstream: 'main', ...options });

          // Assert
          expect(gitFate(fixture.theirs, exitCode)).toBe(history.fate);
          expect(answerOf(result)).toEqual(ANSWERS[history.fate]);
          expect(stateOf(fixture.ours)).toEqual(stateOf(fixture.theirs));
          if (history.fate === 'stopped') {
            const theirPatch = patchOf(fixture.theirs);
            expect(theirPatch.includes(history.patchLine ?? '')).toBe(true);
            expectSamePatchFile(fixture);
          }
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools run an interactive rebase onto main', () => {
      it(
        history.fate === 'stopped'
          ? `${titleOf(history.fate, 'todo backup')} and patch file`
          : titleOf(history.fate, 'todo backup'),
        async () => {
          // Arrange
          const fixture = await twin(history.build, addStopper);
          const [subject = '', stopper = ''] = git(fixture.ours, 'rev-parse', 'side~1', 'side')
            .trim()
            .split('\n');
          const sut = fixture.repo.rebase;

          // Act
          tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '-i', 'main'], { env: DATED_ENV });
          // tsgit runs the todo it is handed, so it is handed the picks git generates.
          const picked = history.fate === 'dropped' ? [stopper] : [subject, stopper];
          await sut.run({
            upstream: 'main',
            interactive: picked.map((oid) => ({ action: 'pick' as const, oid })),
          });

          // Assert
          const backupOf = (dir: string): string =>
            readFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo.backup'), 'utf8');
          const theirBackup = backupOf(fixture.theirs);
          expect(theirBackup.includes('side f')).toBe(history.fate !== 'dropped');
          expect(backupOf(fixture.ours)).toBe(theirBackup);
          if (history.fate === 'stopped') expectSamePatchFile(fixture);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

describe.skipIf(!GIT_AVAILABLE)('rebase patch id interop', () => {
  for (const row of ROWS) describeRow(row);
});

const LINK_BASE = '1'.repeat(40);
const LINK_MAIN = '2'.repeat(40);
const LINK_SIDE = '3'.repeat(40);

/** Stages a gitlink at `name`; the empty directory keeps the work tree clean. */
const stageLink = (dir: string, name: string, oid: string): void => {
  mkdirSync(path.join(dir, name), { recursive: true });
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${oid},${name}`);
};

const ignoredRow = (name: string): string =>
  `[submodule "n${name}"]\n\tpath = ${name}\n\turl = ./x\n\tignore = all\n`;

/** The base holds the ignored gitlinks `s` and `t`; side bumps `s` and main does `main`. */
const buildLinks = (dir: string, main: (dir: string) => void): void => {
  stageLink(dir, 's', LINK_BASE);
  stageLink(dir, 't', LINK_BASE);
  commitBytes(dir, '.gitmodules', text(`${ignoredRow('s')}${ignoredRow('t')}`), 'links');
  git(dir, 'branch', 'side');
  main(dir);
  git(dir, 'checkout', '-q', 'side');
  stageLink(dir, 's', LINK_SIDE);
  git(dir, 'commit', '-q', '-m', 'side f');
};

const bumpOnMain =
  (name: string) =>
  (dir: string): void => {
    stageLink(dir, name, LINK_MAIN);
    git(dir, 'commit', '-q', '-m', 'main link');
  };

const IGNORED_LINK_HISTORIES: ReadonlyArray<History> = [
  {
    label: 'bumps of one ignored submodule to different commits',
    fate: 'dropped',
    build: (dir) => buildLinks(dir, bumpOnMain('s')),
  },
  {
    label: 'bumps of two different ignored submodules',
    fate: 'dropped',
    build: (dir) => buildLinks(dir, bumpOnMain('t')),
  },
  {
    label: 'a bump of an ignored submodule against an empty commit',
    fate: 'dropped',
    build: (dir) =>
      buildLinks(dir, (main) => {
        git(main, 'commit', '-q', '--allow-empty', '-m', 'main empty');
      }),
  },
  {
    label: 'a bump of an ignored submodule against a file edit',
    fate: 'replayed',
    build: (dir) => buildLinks(dir, (main) => commitBytes(main, 'f', text('y\n'), 'main f')),
  },
];

describe.skipIf(!GIT_AVAILABLE)('rebase patch id ignored submodule interop', () => {
  for (const history of IGNORED_LINK_HISTORIES) describeHistory(history);
});

/** One file of a commit built by `fast-import`, which takes a name no work tree could hold. */
interface ImportedFile {
  readonly name: string;
  readonly content: string;
}

const LATIN1_E_ACUTE = '\xe9';
const LATIN1_E_GRAVE = '\xe8';

const IMPORTED_BASE: ReadonlyArray<ImportedFile> = [
  { name: LATIN1_E_ACUTE, content: 'x\n' },
  { name: LATIN1_E_GRAVE, content: 'x\n' },
];

const IMPORTED_PAIRS: ReadonlyArray<{
  readonly label: string;
  readonly areEquivalent: boolean;
  readonly one: ImportedFile;
  readonly other: ImportedFile;
}> = [
  {
    label: 'the same edit of two files whose names differ by a byte that is not UTF-8',
    areEquivalent: false,
    one: { name: LATIN1_E_ACUTE, content: 'y\n' },
    other: { name: LATIN1_E_GRAVE, content: 'y\n' },
  },
  {
    label: 'the same edit of one file whose name is not UTF-8',
    areEquivalent: true,
    one: { name: LATIN1_E_ACUTE, content: 'y\n' },
    other: { name: LATIN1_E_ACUTE, content: 'y\n' },
  },
  {
    label: 'equal files added in a directory, at names that differ by a byte that is not UTF-8',
    areEquivalent: false,
    one: { name: `dir/${LATIN1_E_ACUTE}`, content: 'y\n' },
    other: { name: `dir/${LATIN1_E_GRAVE}`, content: 'y\n' },
  },
  {
    label: 'equal files added at a name holding a TAB and at the name without it',
    areEquivalent: true,
    one: { name: 'a\tb', content: 'y\n' },
    other: { name: 'ab', content: 'y\n' },
  },
];

const importCommit = (branch: string, files: ReadonlyArray<ImportedFile>, from: string): string =>
  [
    `commit refs/heads/${branch}\ncommitter A <a@x> ${EPOCH} +0000\ndata ${branch.length}\n${branch}\n${from}`,
    ...files.map(
      ({ name, content }) => `M 100644 inline ${name}\ndata ${content.length}\n${content}\n`,
    ),
  ].join('');

describe.skipIf(!GIT_AVAILABLE)('patch id of commits built without a work tree interop', () => {
  describe.each(IMPORTED_PAIRS)(
    'Given two commits making $label',
    ({ areEquivalent, one, other }) => {
      describe('When both tools compare their patch ids', () => {
        it('Then they agree on whether the commits are equivalent', async () => {
          // Arrange
          const fixture = await twin((dir) => {
            const stream = [
              importCommit('one', IMPORTED_BASE, ''),
              'reset refs/heads/other\nfrom refs/heads/one\n\n',
              importCommit('one', [one], ''),
              importCommit('other', [other], ''),
            ].join('');
            runGit(['-C', dir, 'fast-import', '--quiet'], { input: text(stream) });
          });
          const [first = '', second = ''] = git(fixture.theirs, 'rev-parse', 'one', 'other')
            .trim()
            .split('\n');
          const sut = computePatchId;

          // Act
          const marked = git(fixture.theirs, 'rev-list', '--cherry-mark', 'one...other');
          const result = await sut(fixture.repo.ctx, first as ObjectId);
          const rival = await sut(fixture.repo.ctx, second as ObjectId);

          // Assert
          expect(marked.includes('=')).toBe(areEquivalent);
          expect(result === rival).toBe(areEquivalent);
        });
      });
    },
  );
});

// An executable bit is a POSIX file mode.
describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'rebase patch id mode interop',
  () => {
    describeRow(EXECUTABLE_ROW);
  },
);

/** A path git quotes in every header of its patch file. */
const NEWLINE_PATH = 'a\nb';

/**
 * side holds one commit of its own; other, from the base and outside the todo git generates, adds
 * `name`. For a conflict, main adds it first, below the fork of side, so that no commit of the
 * rebased range or of its upstream side names it.
 */
const buildPicked = (dir: string, name: string, clash: 'clean' | 'conflicting'): void => {
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  if (clash === 'conflicting') commitBytes(dir, name, text('ours\n'), 'main adds');
  git(dir, 'branch', 'side');
  commitBytes(dir, 'g', text('main\n'), 'main g');
  git(dir, 'checkout', '-q', '-b', 'other', base);
  commitBytes(dir, name, text('theirs\n'), 'other adds');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 's', text('s\n'), 'side s');
};

const LINE_FORMAT = '--format=pick %H # %s';

/** Both tools rebase onto main with a todo that picks side's commit, then other's. */
const pickBoth = async (name: string, clash: 'clean' | 'conflicting') => {
  const fixture = await twin((dir) => buildPicked(dir, name, clash));
  const oids = git(fixture.theirs, 'rev-parse', 'side', 'other').trim().split('\n');
  const interactive = oids.map((oid) => ({ action: 'pick' as const, oid }));
  const todoFile = `${fixture.theirs}.todo`;
  // tsgit's todo lines carry their subject, so git is handed them in the same form.
  writeFileSync(todoFile, git(fixture.theirs, 'log', '--no-walk=unsorted', LINE_FORMAT, ...oids));
  const { exitCode } = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '-i', 'main'], {
    env: { ...DATED_ENV, GIT_SEQUENCE_EDITOR: `cp ${todoFile}` },
  });
  const run = () => fixture.repo.rebase.run({ upstream: 'main', interactive });
  return { ...fixture, exitCode, run };
};

const conflictStateOf = (dir: string, name: string) => ({
  ...stateOf(dir),
  file: readFileSync(path.join(dir, name)),
  mergeMsg: readFileSync(path.join(dir, '.git', 'MERGE_MSG'), 'utf8'),
  message: readFileSync(path.join(dir, '.git', 'rebase-merge', 'message'), 'utf8'),
  rebaseHead: readFileSync(path.join(dir, '.git', 'REBASE_HEAD'), 'utf8'),
});

const stagesOf = (dir: string): ReadonlyArray<string> =>
  git(dir, 'ls-files', '--stage', '-z')
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => entry.replace(/^\d+ [0-9a-f]+ /, ''));

// A newline is a legal byte of a POSIX file name only.
describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'rebase picked newline path interop',
  () => {
    describe('Given a todo picking a commit that adds a path holding a newline', () => {
      describe('When the pick applies cleanly', () => {
        it(
          'Then git finishes and tsgit matches its HEAD and tree',
          async () => {
            // Arrange
            const fixture = await pickBoth(NEWLINE_PATH, 'clean');
            const sut = fixture.run;

            // Act
            const result = await sut();

            // Assert
            expect(fixture.exitCode).toBe(0);
            expect(
              git(fixture.theirs, 'ls-tree', '-z', '--name-only', 'HEAD').split('\0'),
            ).toContain(NEWLINE_PATH);
            expect(result.kind).toBe('rebased');
            expect(git(fixture.ours, 'rev-parse', 'HEAD', 'HEAD^{tree}')).toBe(
              git(fixture.theirs, 'rev-parse', 'HEAD', 'HEAD^{tree}'),
            );
          },
          ROW_TIMEOUT,
        );
      });

      describe('When the pick conflicts', () => {
        it(
          'Then git stops and tsgit matches its index, conflicted file, messages, todo and patch files',
          async () => {
            // Arrange
            const fixture = await pickBoth(NEWLINE_PATH, 'conflicting');
            const sut = fixture.run;

            // Act
            const result = await sut();

            // Assert
            expect(fixture.exitCode).toBe(1);
            expect(stagesOf(fixture.theirs)).toEqual(
              expect.arrayContaining([`2\t${NEWLINE_PATH}`, `3\t${NEWLINE_PATH}`]),
            );
            expect(result.kind).toBe('conflict');
            expect(conflictStateOf(fixture.ours, NEWLINE_PATH)).toEqual(
              conflictStateOf(fixture.theirs, NEWLINE_PATH),
            );
            expectSamePatchFile(fixture);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a todo picking a commit that adds a plain path', () => {
      describe('When the pick conflicts', () => {
        it(
          'Then git stops and tsgit matches its patch file',
          async () => {
            // Arrange
            const fixture = await pickBoth('plain', 'conflicting');
            const sut = fixture.run;

            // Act
            const result = await sut();

            // Assert
            expect(fixture.exitCode).toBe(1);
            expect(result.kind).toBe('conflict');
            expectSamePatchFile(fixture);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

const BASE_LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** The base content with the line at `index` replaced. */
const editedAt = (index: number, line: string): Buffer =>
  text(`${BASE_LINES.map((base, at) => (at === index ? line : base)).join('\n')}\n`);

interface NewlineRow {
  readonly label: string;
  readonly fate: Exclude<Fate, 'stopped'>;
  readonly main: Buffer;
  readonly side: Buffer;
}

const NEWLINE_ROWS: ReadonlyArray<NewlineRow> = [
  { label: 'another edit', fate: 'replayed', main: editedAt(0, 'main'), side: editedAt(8, 'side') },
  { label: 'the same edit', fate: 'dropped', main: editedAt(0, 'same'), side: editedAt(0, 'same') },
];

const CONFLICTING = { main: editedAt(0, 'main'), side: editedAt(0, 'side') };

/** Both sides edit the newline path of a shared base, side last and checked out. */
const buildNewlineEdits = (dir: string, main: Buffer, side: Buffer): void => {
  commitBytes(dir, NEWLINE_PATH, text(`${BASE_LINES.join('\n')}\n`), 'base newline');
  git(dir, 'checkout', '-q', '-b', 'side');
  git(dir, 'checkout', '-q', 'main');
  commitBytes(dir, NEWLINE_PATH, main, 'main edits');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, NEWLINE_PATH, side, 'side edits');
};

/** Both tools stop on side's conflicting edit, in the given form. */
const stopOnNewlinePath = async (
  flags: ReadonlyArray<string>,
  optionsFor: (subject: string) => Parameters<Repository['rebase']['run']>[0],
) => {
  const fixture = await twin((dir) => buildNewlineEdits(dir, CONFLICTING.main, CONFLICTING.side));
  const options = optionsFor(git(fixture.ours, 'rev-parse', 'side').trim());
  const { exitCode } = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', ...flags, 'main'], {
    env: DATED_ENV,
  });
  const run = () => fixture.repo.rebase.run(options);
  return { ...fixture, exitCode, run };
};

const STOPPING_FORMS = [
  ...FORMS.map(({ form, flags, options }) => ({
    form,
    flags,
    optionsFor: (_subject: string) => ({ upstream: 'main', ...options }),
  })),
  {
    form: 'an interactive rebase',
    flags: ['-i'],
    optionsFor: (subject: string) => ({
      upstream: 'main',
      interactive: [{ action: 'pick' as const, oid: subject }],
    }),
  },
];

const resolveNewlinePath = (dir: string): void => {
  writeFileSync(path.join(dir, NEWLINE_PATH), 'resolved\n');
  git(dir, 'add', NEWLINE_PATH);
};

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'rebase edited newline path interop',
  () => {
    describe.each(NEWLINE_ROWS)('Given main and side editing a newline path with $label', (row) => {
      describe.each(FORMS)('When both tools run $form onto main', ({ flags, options }) => {
        it(
          titleOf(row.fate, 'answer, index, HEAD and todo files'),
          async () => {
            // Arrange
            const fixture = await twin((dir) => buildNewlineEdits(dir, row.main, row.side));
            const sut = fixture.repo.rebase;

            // Act
            const { exitCode } = tryRunGitWithExit(
              ['-C', fixture.theirs, 'rebase', ...flags, 'main'],
              { env: DATED_ENV },
            );
            const result = await sut.run({ upstream: 'main', ...options });

            // Assert
            expect(gitFate(fixture.theirs, exitCode)).toBe(row.fate);
            expect(answerOf(result)).toEqual(ANSWERS[row.fate]);
            expect(stateOf(fixture.ours)).toEqual(stateOf(fixture.theirs));
          },
          ROW_TIMEOUT,
        );
      });

      describe('When both tools run an interactive rebase onto main', () => {
        it(
          titleOf(row.fate, 'todo backup'),
          async () => {
            // Arrange
            const fixture = await twin(
              (dir) => buildNewlineEdits(dir, row.main, row.side),
              addStopper,
            );
            const [subject = '', stopper = ''] = git(fixture.ours, 'rev-parse', 'side~1', 'side')
              .trim()
              .split('\n');
            const sut = fixture.repo.rebase;

            // Act
            tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '-i', 'main'], { env: DATED_ENV });
            await sut.run({
              upstream: 'main',
              interactive: [
                { action: 'pick', oid: subject },
                { action: 'pick', oid: stopper },
              ],
            });

            // Assert
            const theirBackup = readDirBytes(fixture.theirs, 'rebase-merge')[
              'git-rebase-todo.backup'
            ];
            expect(String(theirBackup).includes('side edits')).toBe(row.fate !== 'dropped');
            expect(readDirBytes(fixture.ours, 'rebase-merge')['git-rebase-todo.backup']).toEqual(
              theirBackup,
            );
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given main and side editing a newline path with a conflicting edit', () => {
      describe.each(STOPPING_FORMS)('When both tools run $form onto main', (stopping) => {
        it(
          'Then git stops and tsgit matches its index, conflicted file, messages, todo and patch files',
          async () => {
            // Arrange
            const fixture = await stopOnNewlinePath(stopping.flags, stopping.optionsFor);
            const sut = fixture.run;

            // Act
            const result = await sut();

            // Assert
            expect(fixture.exitCode).toBe(1);
            expect(stagesOf(fixture.theirs)).toEqual(
              expect.arrayContaining(['1', '2', '3'].map((stage) => `${stage}\t${NEWLINE_PATH}`)),
            );
            expect(result.kind).toBe('conflict');
            expect(conflictStateOf(fixture.ours, NEWLINE_PATH)).toEqual(
              conflictStateOf(fixture.theirs, NEWLINE_PATH),
            );
            expectSamePatchFile(fixture);
          },
          ROW_TIMEOUT,
        );
      });

      describe.each(STOPPING_FORMS)('When $form is resolved and continued', (stopping) => {
        it(
          'Then git finishes and tsgit matches its HEAD',
          async () => {
            // Arrange
            const fixture = await stopOnNewlinePath(stopping.flags, stopping.optionsFor);
            await fixture.run();
            resolveNewlinePath(fixture.theirs);
            resolveNewlinePath(fixture.ours);
            const sut = fixture.repo.rebase;

            // Act
            const { exitCode } = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '--continue'], {
              env: DATED_ENV,
            });
            const result = await sut.continue();

            // Assert
            expect(fixture.exitCode).toBe(1);
            expect(exitCode).toBe(0);
            expect(result.kind).toBe('rebased');
            expect(git(fixture.ours, 'rev-parse', 'HEAD')).toBe(
              git(fixture.theirs, 'rev-parse', 'HEAD'),
            );
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);

/** One edit of `f`'s last line on side, and on main the same edit above another first line. */
interface VerdictRow {
  readonly label: string;
  /** Git finds a `dropped` commit already upstream; a `replayed` one only once it is replayed. */
  readonly fate: 'dropped' | 'replayed';
  readonly attributes?: string;
  readonly threshold?: string;
  /** The second line of `f`, outside the context of the edit. */
  readonly secondLine: string;
}

const VERDICT_ROWS: ReadonlyArray<VerdictRow> = [
  {
    label: 'a NUL under the attribute diff',
    fate: 'dropped',
    attributes: 'f diff',
    secondLine: '2\0',
  },
  { label: 'the attribute -diff', fate: 'replayed', attributes: 'f -diff', secondLine: '2' },
  {
    label: 'a size above core.bigFileThreshold',
    fate: 'replayed',
    threshold: '4',
    secondLine: '2',
  },
];

const buildVerdictEdits = (dir: string, row: VerdictRow): void => {
  const content = (first: string, last: string): Buffer =>
    text(`${[first, row.secondLine, '3', '4', '5', '6', last].join('\n')}\n`);
  if (row.attributes !== undefined) {
    writeFileSync(path.join(dir, '.git', 'info', 'attributes'), `${row.attributes}\n`);
  }
  if (row.threshold !== undefined) git(dir, 'config', 'core.bigFileThreshold', row.threshold);
  commitBytes(dir, 'f', content('1', '7'), 'base lines');
  git(dir, 'checkout', '-q', '-b', 'side');
  git(dir, 'checkout', '-q', 'main');
  commitBytes(dir, 'f', content('moved', '7'), 'main moves');
  commitBytes(dir, 'f', content('moved', 'edit'), 'main f');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 'f', content('1', 'edit'), 'side f');
};

describe.skipIf(!GIT_AVAILABLE)('rebase patch id verdict interop', () => {
  describe.each(VERDICT_ROWS)(
    'Given main and side making one edit of a file with $label',
    (row) => {
      describe.each(FORMS)('When both tools run $form onto main', ({ flags, options }) => {
        it(
          'Then git ends on main and tsgit matches its answer, index, HEAD and todo files',
          async () => {
            // Arrange
            const fixture = await twin((dir) => buildVerdictEdits(dir, row));
            const sut = fixture.repo.rebase;

            // Act
            const { exitCode } = tryRunGitWithExit(
              ['-C', fixture.theirs, 'rebase', ...flags, 'main'],
              { env: DATED_ENV },
            );
            const result = await sut.run({ upstream: 'main', ...options });

            // Assert
            expect(gitFate(fixture.theirs, exitCode)).toBe('dropped');
            expect(answerOf(result)).toEqual(ANSWERS.dropped);
            expect(stateOf(fixture.ours)).toEqual(stateOf(fixture.theirs));
          },
          ROW_TIMEOUT,
        );
      });

      describe('When both tools run an interactive rebase onto main', () => {
        it(
          `Then git has the commit ${row.fate} and tsgit matches its todo backup`,
          async () => {
            // Arrange
            const fixture = await twin((dir) => buildVerdictEdits(dir, row), addStopper);
            const [subject = '', stopper = ''] = git(fixture.ours, 'rev-parse', 'side~1', 'side')
              .trim()
              .split('\n');
            const sut = fixture.repo.rebase;

            // Act
            tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '-i', 'main'], { env: DATED_ENV });
            await sut.run({
              upstream: 'main',
              interactive: [
                { action: 'pick', oid: subject },
                { action: 'pick', oid: stopper },
              ],
            });

            // Assert
            const backupOf = (dir: string): string =>
              readFileSync(
                path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo.backup'),
                'utf8',
              );
            const theirBackup = backupOf(fixture.theirs);
            expect(theirBackup.includes('side f')).toBe(row.fate !== 'dropped');
            expect(backupOf(fixture.ours)).toBe(theirBackup);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});

/** Both sides add `n`, their contents differing only in space git ignores in a patch id. */
const buildVerdictAdds = (dir: string): void => {
  writeFileSync(path.join(dir, '.git', 'info', 'attributes'), 'n diff=python\n');
  git(dir, 'config', 'diff.default.binary', 'true');
  git(dir, 'branch', 'side');
  commitBytes(dir, 'n', text('a b\n'), 'main n');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 'n', text('a\tb\n'), 'side n');
};

// The side an add lacks has no driver of its own, so it takes diff.default.binary.
describe.skipIf(!GIT_AVAILABLE)('rebase patch id absent side interop', () => {
  describe('Given main and side adding one file under diff.default.binary', () => {
    describe.each(FORMS)('When both tools run $form onto main', ({ flags, options }) => {
      it(
        'Then git stops and tsgit matches its answer, index, HEAD, todo files and patch file',
        async () => {
          // Arrange
          const fixture = await twin(buildVerdictAdds);
          const sut = fixture.repo.rebase;

          // Act
          const { exitCode } = tryRunGitWithExit(
            ['-C', fixture.theirs, 'rebase', ...flags, 'main'],
            { env: DATED_ENV },
          );
          const result = await sut.run({ upstream: 'main', ...options });

          // Assert
          expect(gitFate(fixture.theirs, exitCode)).toBe('stopped');
          expect(answerOf(result)).toEqual(ANSWERS.stopped);
          expect(stateOf(fixture.ours)).toEqual(stateOf(fixture.theirs));
          expectSamePatchFile(fixture);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const commitLink = (dir: string, target: string, message: string): void => {
  rmSync(path.join(dir, 'e'));
  symlinkSync(target, path.join(dir, 'e'));
  git(dir, 'add', 'e');
  git(dir, 'commit', '-q', '-m', message);
};

/** Both sides turn the empty file `e` into a link, their targets differing only in a space. */
const buildLinksOverEmpty =
  (attributes: string) =>
  (dir: string): void => {
    writeFileSync(path.join(dir, '.git', 'info', 'attributes'), attributes);
    commitBytes(dir, 'e', text(''), 'empty e');
    git(dir, 'branch', 'side');
    commitLink(dir, 'a b', 'main e');
    git(dir, 'checkout', '-q', 'side');
    commitLink(dir, 'ab', 'side f');
  };

describe.skipIf(!GIT_AVAILABLE)('rebase patch id empty file turned link interop', () => {
  describeHistory({
    label: 'an empty file turned into two links, under the attribute -diff',
    fate: 'stopped',
    build: buildLinksOverEmpty('e -diff\n'),
  });
  describeHistory({
    label: 'an empty file turned into two links, under no attribute',
    fate: 'dropped',
    build: buildLinksOverEmpty(''),
  });
});

/** `f` edited twice over on main, first its indentation alone, and once on side, from `base`. */
interface Twins {
  readonly base: string;
  readonly side: string;
  readonly indented: string;
  readonly main: string;
}

const buildTwins = (dir: string, { base, side, indented, main }: Twins): void => {
  commitBytes(dir, 'f', text(base), 'twin base');
  git(dir, 'branch', 'side');
  commitBytes(dir, 'f', text(indented), 'main indent');
  commitBytes(dir, 'f', text(main), 'main change');
  git(dir, 'checkout', '-q', 'side');
  commitBytes(dir, 'f', text(side), 'side change');
};

const PLACED_BY_INDENT: Twins = {
  base: '}\n{\n}\na\n}\nb\na\n',
  side: '}\n}\n{\n}\na\n}\nb\na\n',
  indented: '  }\n    {\n  }\n    a\n  }\n    b\n    a\n',
  main: '  }\n  }\n    {\n  }\n    a\n  }\n    b\n    a\n',
};

const MATCHED_BY_HISTOGRAM: Twins = {
  base: '{\nd\nb\n{\n{\nb\na\n}\n}\nd\n}\n',
  side: 'c\nb\nd\n}\nb\nd\na\n',
  indented: '  {\nd\nb\n{\n{\nb\na\n}\n}\nd\n}\n',
  main: 'c\n  b\nd\n}\nb\nd\na\n',
};

const driveByHistogram = (dir: string): void => {
  writeFileSync(path.join(dir, '.git', 'info', 'attributes'), 'f diff=d\n');
  git(dir, 'config', 'diff.d.algorithm', 'histogram');
};

describe.skipIf(!GIT_AVAILABLE)('rebase patch id line matching interop', () => {
  describe('Given main holding the change side makes, placed by another indentation', () => {
    describe('When both tools rebase side onto main', () => {
      it(
        'Then both drop it, as git takes an id without the indent heuristic',
        async () => {
          // Arrange
          const fixture = await twin((dir) => buildTwins(dir, PLACED_BY_INDENT));
          const sut = fixture.repo.rebase;

          // Act
          const { exitCode } = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', 'main'], {
            env: DATED_ENV,
          });
          const result = await sut.run({ upstream: 'main' });

          // Assert
          expect(gitFate(fixture.theirs, exitCode)).toBe('dropped');
          expect(answerOf(result)).toEqual(ANSWERS.dropped);
          expect(stateOf(fixture.ours)).toEqual(stateOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given two changes only a driver of histogram matches alike', () => {
    describe('When both tools rebase side onto main', () => {
      it(
        'Then neither drops it, as git takes an id by no driver’s algorithm',
        async () => {
          // Arrange
          const fixture = await twin(
            (dir) => buildTwins(dir, MATCHED_BY_HISTOGRAM),
            driveByHistogram,
          );
          const sut = fixture.repo.rebase;

          // Act
          const { exitCode } = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', 'main'], {
            env: DATED_ENV,
          });
          const result = await sut.run({ upstream: 'main' });

          // Assert
          const fate = gitFate(fixture.theirs, exitCode);
          expect(fate).not.toBe('dropped');
          expect(result.kind).toBe(ANSWERS[fate].kind);
          expect(stateOf(fixture.ours).index).toBe(stateOf(fixture.theirs).index);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
