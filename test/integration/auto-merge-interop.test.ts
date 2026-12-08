/**
 * Cross-tool interop — `AUTO_MERGE` after a conflicted ort merge. git's
 * `merge_switch_to_result` records the conflicted result tree (clean entries
 * plus each conflicted file's marked bytes) in `AUTO_MERGE`. Every row builds
 * the same history in two repositories, stops one operation on a conflict in
 * each tool, and compares the tree `AUTO_MERGE` names.
 *
 * @proves
 *   surface:        merge, cherryPick, revert, rebase
 *   bucket:         cross-tool-interop
 *   unique:         a conflicted ort merge records git's result tree in AUTO_MERGE
 *   interopSurface: merge
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openRepository, type Repository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
};

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commit = (dir: string, content: string, message: string): void => {
  writeFileSync(path.join(dir, 'f'), `${content}\n`);
  writeFileSync(path.join(dir, `${message}.txt`), `${message}\n`);
  dated(dir, 'add', '.');
  dated(dir, 'commit', '-q', '-m', message);
};

/** base → side changes f one way, main another; main then gains m2. */
const setUp = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commit(dir, 'base', 'base');
  dated(dir, 'checkout', '-q', '-b', 'side');
  commit(dir, 'side', 'side');
  dated(dir, 'checkout', '-q', 'main');
  commit(dir, 'main', 'main');
  commit(dir, 'm2', 'm2');
};

interface Row {
  readonly label: string;
  readonly gitArgs: ReadonlyArray<string>;
  readonly prepare?: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
}

const ROWS: ReadonlyArray<Row> = [
  { label: 'merge', gitArgs: ['merge', 'side'], run: (repo) => repo.merge.run({ rev: 'side' }) },
  {
    label: 'cherry-pick',
    gitArgs: ['cherry-pick', 'side'],
    run: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  {
    label: 'revert',
    gitArgs: ['revert', '--no-edit', 'HEAD~1'],
    run: (repo) => repo.revert.run({ commits: ['HEAD~1'] }),
  },
  {
    label: 'rebase',
    prepare: ['checkout', '-q', 'side'],
    gitArgs: ['rebase', 'main'],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
];

const autoMerge = (dir: string): string =>
  readFileSync(path.join(dir, '.git', 'AUTO_MERGE'), 'utf8');

const write = (dir: string, name: string, content: string): void => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), content);
};

const errorCodeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'data' in error
    ? (error.data as { code: unknown }).code
    : error;

/** base holds f, keep, gone, other and q; side edits them, main edits other and, conflicting, keep and gone. */
const setUpFailing = (dir: string, conflicting: boolean): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  const files = { f: 'base', keep: 'k0', gone: 'g0', other: 'o0', q: 'q0' };
  for (const [name, content] of Object.entries(files)) write(dir, name, `${content}\n`);
  dated(dir, 'add', '.');
  dated(dir, 'commit', '-q', '-m', 'base');
  dated(dir, 'checkout', '-q', '-b', 'side');
  write(dir, 'n', 'side-n\n');
  if (conflicting) {
    write(dir, 'keep', 'kT\n');
    write(dir, 'gone', 'gT\n');
  } else {
    write(dir, 'f', 'side-f\n');
  }
  dated(dir, 'add', '.');
  dated(dir, 'commit', '-q', '-m', 'side');
  dated(dir, 'checkout', '-q', 'main');
  write(dir, 'other', 'o1\n');
  if (conflicting) {
    write(dir, 'keep', 'kM\n');
    unlinkSync(path.join(dir, 'gone'));
  }
  dated(dir, 'add', '-A');
  dated(dir, 'commit', '-q', '-m', 'main');
};

/** Removes the one loose object `revision` names, as a store that lost it. */
const dropLooseBlob = (dir: string, revision: string): void => {
  const id = dated(dir, 'rev-parse', revision).trim();
  unlinkSync(path.join(dir, '.git', 'objects', id.slice(0, 2), id.slice(2)));
};

const workTreeOf = (dir: string, relative = ''): ReadonlyArray<string> =>
  readdirSync(path.join(dir, relative), { withFileTypes: true })
    .filter((entry) => entry.name !== '.git')
    .flatMap((entry) => {
      const name = path.posix.join(relative, entry.name);
      return entry.isDirectory()
        ? workTreeOf(dir, name)
        : [`${name}=${readFileSync(path.join(dir, name), 'utf8')}`];
    });

const stateOf = (dir: string): unknown => ({
  work: workTreeOf(dir),
  index: dated(dir, 'ls-files', '-s'),
  autoMerge: existsSync(path.join(dir, '.git', 'AUTO_MERGE')) ? autoMerge(dir) : undefined,
  mergeHead: existsSync(path.join(dir, '.git', 'MERGE_HEAD')),
});

interface FailingRow {
  readonly label: string;
  readonly conflicting: boolean;
  readonly dropsBlob: boolean;
  readonly local: (dir: string) => void;
  readonly outcome: { readonly code: string; readonly gitExit: number };
  /** Whether git's run leaves the untracked files of `q`, when the row puts them there. */
  readonly untrackedKept?: boolean;
}

const NOT_FOUND = { code: 'OBJECT_NOT_FOUND', gitExit: 2 };
const noLocalChange = (): void => undefined;
const directoryOverQ = (dir: string): void => {
  unlinkSync(path.join(dir, 'q'));
  write(dir, 'q/a', 'untracked-a\n');
  write(dir, 'q/b', 'untracked-b\n');
};

const UNTRACKED_IN_Q = ['q/a=untracked-a\n', 'q/b=untracked-b\n'];

const FAILING_ROWS: ReadonlyArray<FailingRow> = [
  {
    label: 'clean',
    conflicting: false,
    dropsBlob: true,
    local: noLocalChange,
    outcome: NOT_FOUND,
  },
  {
    label: 'conflict',
    conflicting: true,
    dropsBlob: true,
    local: noLocalChange,
    outcome: NOT_FOUND,
  },
  {
    label: 'an AUTO_MERGE an earlier pick left',
    conflicting: false,
    dropsBlob: true,
    local: (dir) => {
      dated(dir, 'update-ref', 'AUTO_MERGE', 'main');
    },
    outcome: NOT_FOUND,
  },
  {
    label: 'local edit and deletion beside a conflict',
    conflicting: true,
    dropsBlob: true,
    local: (dir) => {
      write(dir, 'other', 'edited\n');
      unlinkSync(path.join(dir, 'q'));
    },
    outcome: NOT_FOUND,
  },
  {
    label: 'refused for an untracked file',
    conflicting: false,
    dropsBlob: false,
    local: (dir) => {
      write(dir, 'n', 'mine\n');
    },
    outcome: { code: 'WORKING_TREE_DIRTY', gitExit: 2 },
  },
  {
    label: 'a directory of untracked files over a tracked path the merge leaves alone',
    conflicting: false,
    dropsBlob: true,
    local: directoryOverQ,
    outcome: NOT_FOUND,
    untrackedKept: false,
  },
  {
    label: 'a directory of untracked files over a tracked path, merge succeeds',
    conflicting: false,
    dropsBlob: false,
    local: directoryOverQ,
    outcome: { code: 'merged', gitExit: 0 },
    untrackedKept: true,
  },
];

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-auto-merge-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('AUTO_MERGE interop', () => {
  describe.each(ROWS)('Given a $label that conflicts', ({ label, gitArgs, prepare, run }) => {
    describe('When both tools stop on the conflict', () => {
      it(
        'Then AUTO_MERGE names the same conflicted result tree',
        async () => {
          // Arrange
          const theirs = path.join(root, `${label}-git`);
          const ours = path.join(root, `${label}-ts`);
          for (const dir of [theirs, ours]) {
            setUp(dir);
            if (prepare !== undefined) dated(dir, ...prepare);
          }
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const repo = await openRepository({ cwd: ours });
          const sut = run;

          // Act
          const gitResult = tryRunGitWithExit(['-C', theirs, ...gitArgs], { env: DATED_ENV });
          await sut(repo);

          // Assert
          expect(gitResult.exitCode).not.toBe(0);
          expect(autoMerge(ours)).toBe(autoMerge(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(FAILING_ROWS)(
    'Given a merge whose write fails part-way: $label',
    ({ label, conflicting, dropsBlob, local, outcome, untrackedKept }) => {
      describe('When both tools run it', () => {
        it(
          'Then work tree, index, AUTO_MERGE and merge state are alike',
          async () => {
            // Arrange
            const theirs = path.join(root, `failing-${label}-git`);
            const ours = path.join(root, `failing-${label}-ts`);
            for (const dir of [theirs, ours]) {
              setUpFailing(dir, conflicting);
              if (dropsBlob) dropLooseBlob(dir, conflicting ? 'side:gone' : 'side:f');
              local(dir);
            }
            const repo = await openRepository({ cwd: ours });
            const sut = (): Promise<unknown> => repo.merge.run({ rev: 'side' });

            // Act
            const gitResult = tryRunGitWithExit(['-C', theirs, 'merge', 'side'], {
              env: DATED_ENV,
            });
            const tsCode = await sut().then(
              () => 'merged',
              (error: unknown) => errorCodeOf(error),
            );

            // Assert
            expect(tsCode).toBe(outcome.code);
            expect(gitResult.exitCode).toBe(outcome.gitExit);
            expect(stateOf(ours)).toEqual(stateOf(theirs));
            if (untrackedKept !== undefined) {
              const left = UNTRACKED_IN_Q.filter((line) => workTreeOf(theirs).includes(line));
              expect(left).toEqual(untrackedKept ? UNTRACKED_IN_Q : []);
            }
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});
