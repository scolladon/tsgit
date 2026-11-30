/**
 * Cross-tool interop — REBASE_HEAD across a rebase finish. git unlinks REBASE_HEAD as each
 * todo line starts and never at the finish, so a stop on the last line leaves it behind while
 * a stop on an earlier line does not. Every row replays the same history in a git repository
 * and a tsgit repository, drives both through the same stop, and compares the file's bytes.
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.skip, rebase.abort, commit
 *   bucket:         cross-tool-interop
 *   unique:         REBASE_HEAD is deleted per todo line, outlives the finish and blocks no later command, as in git
 *   interopSurface: rebaseMerge, reflog
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Repository } from '../../src/index.node.js';
import { openRepository } from '../../src/index.node.js';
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

const rebaseHead = (dir: string): string | undefined => {
  const file = path.join(dir, '.git', 'REBASE_HEAD');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

/** main: base. other: oa rewrites a's first line. side: s. topic: [mid,] oc rewrites it too, then
 *  optionally e (a clean file) after it. */
const setUp = (dir: string, extraLines: ReadonlyArray<string>): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'a', 'A\n2\n3\n', 'oa');
  dated(dir, 'checkout', '-q', '-b', 'side', 'main');
  commitFile(dir, 's', 's\n', 's');
  dated(dir, 'checkout', '-q', '-b', 'topic', 'main');
  commitFile(dir, 'a', 'C\n2\n3\n', 'oc');
  for (const file of extraLines) commitFile(dir, file, `${file}\n`, file);
};

const twin = async (extraLines: ReadonlyArray<string>) => {
  const theirs = path.join(root, `git-${extraLines.length}-${Math.random().toString(36).slice(2)}`);
  const ours = `${theirs}-ts`;
  setUp(theirs, extraLines);
  setUp(ours, extraLines);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: ours });
  return { theirs, ours, repo };
};

const resolveConflict = (dirs: ReadonlyArray<string>): void => {
  for (const dir of dirs) {
    writeFileSync(path.join(dir, 'a'), 'R\n2\n3\n');
    dated(dir, 'add', 'a');
  }
};

const todoOf = (dir: string, actions: ReadonlyArray<string>): string =>
  dated(dir, 'rev-list', '--reverse', 'other..topic')
    .trim()
    .split('\n')
    .map((oid, i) => `${actions[i] ?? 'pick'} ${oid} x\n`)
    .join('');

const startGitInteractive = (dir: string, actions: ReadonlyArray<string>): void => {
  const todoFile = `${dir}.todo`;
  writeFileSync(todoFile, todoOf(dir, actions));
  tryRunGitWithExit(['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'other'], {
    env: DATED_ENV,
  });
};

const startTsgitInteractive = async (
  repo: Repository,
  dir: string,
  actions: ReadonlyArray<string>,
): Promise<void> => {
  const oids = dated(dir, 'rev-list', '--reverse', 'other..topic').trim().split('\n');
  const interactive = oids.map((oid, i) => ({
    action: (actions[i] ?? 'pick') as 'pick' | 'edit',
    oid,
  }));
  await repo.rebase.run({ upstream: 'other', interactive });
};

const startBoth = async (
  scenario: Scenario,
  { theirs, ours, repo }: Awaited<ReturnType<typeof twin>>,
): Promise<void> => {
  if (scenario.interactive) {
    startGitInteractive(theirs, scenario.actions);
    await startTsgitInteractive(repo, ours, scenario.actions);
    return;
  }
  tryRunGitWithExit(['-C', theirs, 'rebase', 'other'], { env: DATED_ENV });
  await repo.rebase.run({ upstream: 'other' });
};

interface Scenario {
  readonly label: string;
  readonly interactive: boolean;
  readonly actions: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
  readonly finish: 'continue' | 'skip';
  readonly conflicts: boolean;
}

const LAST_LINE_ROWS: ReadonlyArray<Scenario> = [
  {
    label: 'a flat continue',
    interactive: false,
    actions: [],
    extra: [],
    finish: 'continue',
    conflicts: true,
  },
  {
    label: 'an interactive continue',
    interactive: true,
    actions: ['pick'],
    extra: [],
    finish: 'continue',
    conflicts: true,
  },
  {
    label: 'a flat skip',
    interactive: false,
    actions: [],
    extra: [],
    finish: 'skip',
    conflicts: true,
  },
  {
    label: 'an edit continue',
    interactive: true,
    actions: ['pick', 'edit'],
    extra: ['e'],
    finish: 'continue',
    conflicts: true,
  },
];

const finishBoth = async (scenario: Scenario, theirs: string, ours: string, repo: Repository) => {
  if (scenario.conflicts && scenario.finish === 'continue') resolveConflict([theirs, ours]);
  if (scenario.finish === 'skip') {
    dated(theirs, 'rebase', '--skip');
    await repo.rebase.skip();
    return;
  }
  dated(theirs, 'rebase', '--continue');
  await repo.rebase.continue();
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-rebase-head-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('rebase REBASE_HEAD lifetime interop', () => {
  describe.each(LAST_LINE_ROWS)('Given a last-line stop finished by $label', (scenario) => {
    describe('When both tools finish it', () => {
      it(
        'Then REBASE_HEAD bytes match git and both tools then merge a branch',
        async () => {
          // Arrange
          const fixture = await twin(scenario.extra);
          const { theirs, ours, repo } = fixture;
          await startBoth(scenario, fixture);
          const edit = scenario.actions.includes('edit');
          if (edit) {
            // the conflict stop precedes the edit stop: resolve and continue to reach it
            resolveConflict([theirs, ours]);
            dated(theirs, 'rebase', '--continue');
            await repo.rebase.continue();
          }

          // Act
          await finishBoth({ ...scenario, conflicts: !edit }, theirs, ours, repo);
          const merged = tryRunGitWithExit(['-C', theirs, 'merge', '-q', '--no-edit', 'side'], {
            env: DATED_ENV,
          });
          const result = await repo.merge.run({ rev: 'side' });

          // Assert
          expect(rebaseHead(ours)).toBe(rebaseHead(theirs));
          expect(merged.exitCode).toBe(0);
          expect(result.kind).not.toBe('conflict');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a conflict stop on a middle line', () => {
    describe('When both tools continue to the end', () => {
      it(
        'Then neither has REBASE_HEAD',
        async () => {
          // Arrange
          const fixture = await twin(['e']);
          const { theirs, ours, repo } = fixture;
          await startBoth(
            {
              label: 'mid',
              interactive: false,
              actions: [],
              extra: ['e'],
              finish: 'continue',
              conflicts: true,
            },
            fixture,
          );
          resolveConflict([theirs, ours]);

          // Act
          dated(theirs, 'rebase', '--continue');
          await repo.rebase.continue();

          // Assert
          expect(rebaseHead(theirs)).toBeUndefined();
          expect(rebaseHead(ours)).toBeUndefined();
        },
        ROW_TIMEOUT,
      );
    });
  });
});
