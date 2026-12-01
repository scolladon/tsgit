/**
 * Cross-tool interop — the interactive todo backup. git writes `git-rebase-todo.backup` once,
 * at the start of the run, from the todo it generated (one `pick` per commit, oldest first,
 * patch-identical commits left out), whatever the editor did to the todo afterwards. Every row
 * replays the same history in a git repository and a tsgit repository, drives both to the same
 * stop, and compares the backup's bytes, with the rest of the rebase-merge directory where the
 * two todos can agree.
 *
 * @proves
 *   surface:        rebase, rebase.continue
 *   bucket:         cross-tool-interop
 *   unique:         the interactive todo backup holds git's generated pick list on every stop and survives every resume
 *   interopSurface: rebaseMerge
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const BACKUP = 'git-rebase-todo.backup';
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
};

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, content: string, message: string): void => {
  writeFileSync(path.join(dir, file), content);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', message);
};

const initWithBase = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
};

const addOtherSide = (dir: string): void => {
  dated(dir, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(dir, 'x'), 'x\n');
  writeFileSync(path.join(dir, 'w'), 'w\n');
  dated(dir, 'add', 'x', 'w');
  dated(dir, 'commit', '-q', '-m', 'ox');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
};

/** main: base adds a. other: ox adds x and w. withO: o-y adds y, o-x adds x (empty on other), o-z adds z. */
const setUpS = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  for (const file of ['y', 'x', 'z']) commitFile(dir, file, `${file}\n`, `o-${file}`);
};

/** As S, but withO is o-y, o-f (adds f), o-unf (removes f), with an untracked f left in the worktree. */
const setUpR = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  commitFile(dir, 'y', 'y\n', 'o-y');
  commitFile(dir, 'f', 'f\n', 'o-f');
  dated(dir, 'rm', '-q', 'f');
  dated(dir, 'commit', '-q', '-m', 'o-unf');
  writeFileSync(path.join(dir, 'f'), 'untracked\n');
};

type TodoVerb = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';
/** `[verb, index into git's generated list]`: the editor changes verbs and order only. */
type Plan = ReadonlyArray<readonly [TodoVerb, number]>;

interface GeneratedLine {
  readonly oid: string;
  readonly subject: string;
}

const generatedLines = (dir: string, upstream: string): ReadonlyArray<GeneratedLine> =>
  dated(
    dir,
    'log',
    '--reverse',
    '--right-only',
    '--cherry-pick',
    '--no-merges',
    '--format=%H %s',
    `${upstream}...withO`,
  )
    .trim()
    .split('\n')
    .map((line) => ({ oid: line.slice(0, 40), subject: line.slice(41) }));

const todoFrom = (lines: ReadonlyArray<GeneratedLine>, plan: Plan): string =>
  plan
    .map(([verb, index]) => {
      const line = lines[index] as GeneratedLine;
      return `${verb} ${line.oid} # ${line.subject}\n`;
    })
    .join('');

const interactiveFrom = (lines: ReadonlyArray<GeneratedLine>, plan: Plan) =>
  plan.map(([action, index]) => {
    const { oid, subject } = lines[index] as GeneratedLine;
    return action === 'reword' ? { action, oid, message: subject } : { action, oid };
  });

const startGit = (dir: string, upstream: string, plan: Plan) => {
  const todoFile = `${dir}.todo`;
  writeFileSync(todoFile, todoFrom(generatedLines(dir, upstream), plan));
  return tryRunGitWithExit(
    ['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', upstream],
    { env: DATED_ENV },
  );
};

const walkFiles = (base: string, rel = ''): ReadonlyArray<string> =>
  readdirSync(path.join(base, rel), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walkFiles(base, path.join(rel, entry.name))
      : [path.join(rel, entry.name)],
  );

const readDirBytes = (dir: string, sub: string): Record<string, string> =>
  Object.fromEntries(
    existsSync(path.join(dir, '.git', sub))
      ? walkFiles(path.join(dir, '.git', sub)).map((f) => [
          f,
          readFileSync(path.join(dir, '.git', sub, f), 'utf8'),
        ])
      : [],
  );

const backupOf = (dir: string): string =>
  readFileSync(path.join(dir, '.git', 'rebase-merge', BACKUP), 'utf8');

const openAtEpoch = async (dir: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return openRepository({ cwd: dir });
};

const freshDir = (): string => path.join(root, `git-${Math.random().toString(36).slice(2)}`);

const twin = async (setUpDir: (dir: string) => void) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  setUpDir(theirs);
  setUpDir(ours);
  return { theirs, ours, repo: await openAtEpoch(ours) };
};

const startTsgit = (
  { ours, repo }: Awaited<ReturnType<typeof twin>>,
  upstream: string,
  plan: Plan,
) =>
  repo.rebase.run({ upstream, interactive: interactiveFrom(generatedLines(ours, upstream), plan) });

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-todo-backup-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const STOP_ROWS: ReadonlyArray<{ readonly label: string; readonly plan: Plan }> = [
  {
    label: 'a reword of the empty pick',
    plan: [
      ['pick', 0],
      ['reword', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'an edit of the empty pick',
    plan: [
      ['pick', 0],
      ['edit', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'a dropped first pick',
    plan: [
      ['drop', 0],
      ['pick', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'an edit of the first pick',
    plan: [
      ['edit', 0],
      ['pick', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'the reorder o-x, o-z, o-y',
    plan: [
      ['pick', 1],
      ['pick', 2],
      ['pick', 0],
    ],
  },
];

describe.skipIf(!GIT_AVAILABLE)('rebase interactive todo backup interop', () => {
  describe.each(STOP_ROWS)('Given S and $label', ({ plan }) => {
    describe('When both tools start the rebase', () => {
      it(
        'Then the rebase-merge directory and the backup match git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'other', plan);
          await sut(fixture, 'other', plan);

          // Assert
          expect(readDirBytes(fixture.ours, 'rebase-merge')).toEqual(
            readDirBytes(fixture.theirs, 'rebase-merge'),
          );
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['reword', 'edit', 'squash', 'fixup', 'drop'] as const)(
    'Given S stopped at an edit of o-y and %s on o-x',
    (verb) => {
      describe('When both tools start the rebase', () => {
        it(
          'Then the backup matches git byte for byte',
          async () => {
            // Arrange
            const fixture = await twin(setUpS);
            const plan: Plan = [
              ['edit', 0],
              [verb, 1],
              ['pick', 2],
            ];
            const sut = startTsgit;

            // Act
            startGit(fixture.theirs, 'other', plan);
            await sut(fixture, 'other', plan);

            // Assert
            expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given R whose o-f is refused by an untracked f', () => {
    describe('When both tools start reword o-y', () => {
      it(
        'Then git exits 1, tsgit refuses with the untracked f, and the backup matches byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpR);
          const plan: Plan = [
            ['reword', 0],
            ['pick', 1],
            ['pick', 2],
          ];
          const sut = startTsgit;

          // Act
          const git = startGit(fixture.theirs, 'other', plan);
          const attempt = sut(fixture, 'other', plan);

          // Assert
          await expect(attempt).rejects.toMatchObject({
            data: { code: 'WORKING_TREE_DIRTY', untracked: ['f'] },
          });
          expect(git.exitCode).toBe(1);
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given S rebased interactively onto main, where every pick fast-forwards', () => {
    describe('When both tools start with an edit of o-x', () => {
      it(
        'Then the backup matches git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['pick', 0],
            ['edit', 1],
            ['pick', 2],
          ];
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'main', plan);
          await sut(fixture, 'main', plan);

          // Assert
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given git stopped S at an edit of o-y', () => {
    describe('When tsgit continues to the next stop', () => {
      it(
        'Then the backup is unchanged byte for byte',
        async () => {
          // Arrange
          const dir = freshDir();
          setUpS(dir);
          const repo = await openAtEpoch(dir);
          startGit(dir, 'other', [
            ['edit', 0],
            ['pick', 1],
            ['edit', 2],
          ]);
          const before = backupOf(dir);
          const sut = repo.rebase.continue.bind(repo.rebase);

          // Act
          const result = await sut();

          // Assert
          expect(result.kind).toBe('empty');
          expect(backupOf(dir)).toBe(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given tsgit stopped S at an edit of o-y', () => {
    describe('When git continues to the next stop', () => {
      it(
        'Then the backup is unchanged byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['edit', 0],
            ['pick', 1],
            ['edit', 2],
          ];
          await startTsgit(fixture, 'other', plan);
          const before = backupOf(fixture.ours);
          const sut = tryRunGitWithExit;

          // Act
          const result = sut(['-C', fixture.ours, 'rebase', '--continue'], { env: DATED_ENV });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(backupOf(fixture.ours)).toBe(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given S stopped over a dropped o-y by each tool', () => {
    describe('When git edits the todo to drop o-z under missingCommitsCheck=error and continues', () => {
      it(
        'Then both twins give the same exit codes, dropped file and stderr',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['drop', 0],
            ['pick', 1],
            ['pick', 2],
          ];
          startGit(fixture.theirs, 'other', plan);
          await startTsgit(fixture, 'other', plan);
          const sut = (dir: string) => {
            const edited = `${dir}.edited`;
            writeFileSync(edited, '');
            const editTodo = tryRunGitWithExit(
              [
                '-C',
                dir,
                '-c',
                'rebase.missingCommitsCheck=error',
                '-c',
                `sequence.editor=cp ${edited}`,
                'rebase',
                '--edit-todo',
              ],
              { env: DATED_ENV },
            );
            const resumed = tryRunGitWithExit(['-C', dir, 'rebase', '--continue'], {
              env: DATED_ENV,
            });
            return { editTodo, resumed, dropped: readDirBytes(dir, 'rebase-merge')['dropped'] };
          };

          // Act
          const theirs = sut(fixture.theirs);
          const ours = sut(fixture.ours);

          // Assert
          expect(ours.editTodo.exitCode).toBe(theirs.editTodo.exitCode);
          expect(ours.resumed.exitCode).toBe(theirs.resumed.exitCode);
          expect(ours.dropped).toBe(theirs.dropped);
          expect(ours.editTodo.stderr.replaceAll(fixture.ours, '<dir>')).toBe(
            theirs.editTodo.stderr.replaceAll(fixture.theirs, '<dir>'),
          );
          expect(ours.resumed.stderr.replaceAll(fixture.ours, '<dir>')).toBe(
            theirs.resumed.stderr.replaceAll(fixture.theirs, '<dir>'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});
