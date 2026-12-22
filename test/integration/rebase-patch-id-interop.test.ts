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
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { readDirBytes } from './rebase-hook-log.js';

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
  return { theirs, ours, repo: await openRepository({ cwd: ours }) };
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

const titleOf = (fate: Fate, compared: string): string =>
  fate === 'stopped'
    ? `Then git stops and tsgit matches its ${compared}`
    : `Then git has the commit ${fate} and tsgit matches its ${compared}`;

const rebaseTitleOf = ({ fate, patchLine }: Row): string => {
  const title = titleOf(fate, 'answer, index, HEAD and todo files');
  if (fate !== 'stopped') return title;
  return patchLine === undefined ? `${title} (patch file not compared)` : `${title} and patch file`;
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

const describeRow = (row: Row): void => {
  describe(`Given main and side with ${row.label}`, () => {
    describe.each(FORMS)('When both tools run $form onto main', ({ flags, options }) => {
      it(
        rebaseTitleOf(row),
        async () => {
          // Arrange
          const fixture = await twin((dir) => buildRow(dir, row));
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
          if (row.patchLine !== undefined) {
            const theirPatch = patchOf(fixture.theirs);
            expect(theirPatch.includes(row.patchLine)).toBe(true);
            expect(patchOf(fixture.ours)).toEqual(theirPatch);
          }
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools run an interactive rebase onto main', () => {
      it(
        row.fate === 'stopped'
          ? `${titleOf(row.fate, 'todo backup')} (patch file not compared)`
          : titleOf(row.fate, 'todo backup'),
        async () => {
          // Arrange
          const fixture = await twin((dir) => buildRow(dir, row), addStopper);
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
            readFileSync(path.join(dir, '.git', 'rebase-merge', 'git-rebase-todo.backup'), 'utf8');
          const theirBackup = backupOf(fixture.theirs);
          expect(theirBackup.includes('side f')).toBe(row.fate !== 'dropped');
          expect(backupOf(fixture.ours)).toBe(theirBackup);
        },
        ROW_TIMEOUT,
      );
    });
  });
};

describe.skipIf(!GIT_AVAILABLE)('rebase patch id interop', () => {
  for (const row of ROWS) describeRow(row);
});

// An executable bit is a POSIX file mode.
describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'rebase patch id mode interop',
  () => {
    describeRow(EXECUTABLE_ROW);
  },
);
