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
const HOOK_OUT = 'post-rewrite-out';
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

/** main: base adds a. other: ox adds x and w. withO: o1 adds y, o2 adds x (empty on other), o3 adds z. */
const setUpEmptyPick = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
  dated(dir, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(dir, 'x'), 'x\n');
  writeFileSync(path.join(dir, 'w'), 'w\n');
  dated(dir, 'add', 'x', 'w');
  dated(dir, 'commit', '-q', '-m', 'ox');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
  for (const file of ['y', 'x', 'z']) commitFile(dir, file, `${file}\n`, `o-${file}`);
  const hook = path.join(dir, '.git', 'hooks', 'post-rewrite');
  writeFileSync(
    hook,
    `#!/bin/sh\n[ "$1" = rebase ] && cat >> "$(git rev-parse --git-dir)/${HOOK_OUT}"\n`,
    {
      mode: 0o755,
    },
  );
};

const gitMarker = (dir: string, name: string): boolean => existsSync(path.join(dir, '.git', name));

const hookOutput = (dir: string): string =>
  gitMarker(dir, HOOK_OUT) ? readFileSync(path.join(dir, '.git', HOOK_OUT), 'utf8') : '';

/** Both repositories are stopped by git; only the resume differs. */
const stopWithGit = (
  dir: string,
  upstream: string,
  setUpDir: (dir: string) => void,
  todoActions: ReadonlyArray<string>,
  range: string,
): void => {
  setUpDir(dir);
  const todoFile = `${dir}.todo`;
  const oids = dated(dir, 'rev-list', '--reverse', range).trim().split('\n');
  const todo = oids.map((oid, i) => `${todoActions[i] ?? 'pick'} ${oid} # x\n`).join('');
  writeFileSync(todoFile, todo);
  tryRunGitWithExit(['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', upstream], {
    env: DATED_ENV,
  });
};

type Resume = 'continue' | 'skip';

interface StopRow {
  readonly label: string;
  readonly setUpDir: (dir: string) => void;
  readonly upstream: string;
  readonly range: string;
  readonly actions: ReadonlyArray<string>;
  readonly prepare: (dir: string) => void;
  readonly resume: Resume;
}

const noPreparation = (): void => {};

const resolveToHead = (dir: string): void => {
  writeFileSync(path.join(dir, 'a'), 'A\n2\n3\n');
  dated(dir, 'add', 'a');
};

const stageQ = (dir: string): void => {
  writeFileSync(path.join(dir, 'q'), 'q\n');
  dated(dir, 'add', 'q');
};

const EMPTY_PICK = { setUpDir: setUpEmptyPick, upstream: 'other', range: 'other..withO' } as const;
const CONFLICT_LAST = {
  setUpDir: (dir: string) => setUp(dir, []),
  upstream: 'other',
  range: 'other..topic',
} as const;
const CONFLICT = {
  setUpDir: (dir: string) => setUp(dir, ['e']),
  upstream: 'other',
  range: 'other..topic',
} as const;

const STOP_ROWS: ReadonlyArray<StopRow> = [
  {
    ...EMPTY_PICK,
    label: 'an empty pick continued',
    actions: ['pick', 'pick', 'pick'],
    prepare: noPreparation,
    resume: 'continue',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty reword continued',
    actions: ['pick', 'reword', 'pick'],
    prepare: noPreparation,
    resume: 'continue',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty reword skipped',
    actions: ['pick', 'reword', 'pick'],
    prepare: noPreparation,
    resume: 'skip',
  },
  {
    ...EMPTY_PICK,
    label: 'an empty edit with a staged file continued',
    actions: ['pick', 'edit', 'pick'],
    prepare: stageQ,
    resume: 'continue',
  },
  {
    ...CONFLICT,
    label: 'a middle reword conflict resolved to HEAD',
    actions: ['reword', 'pick'],
    prepare: resolveToHead,
    resume: 'continue',
  },
  {
    ...CONFLICT,
    label: 'a middle reword conflict skipped',
    actions: ['reword', 'pick'],
    prepare: noPreparation,
    resume: 'skip',
  },
  {
    ...CONFLICT_LAST,
    label: 'a last-line pick conflict resolved to HEAD',
    actions: ['pick'],
    prepare: resolveToHead,
    resume: 'continue',
  },
];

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

  describe.each(STOP_ROWS)('Given a git stop on $label', (row) => {
    describe('When git resumes one copy and tsgit the other', () => {
      it(
        'Then the resumed state, tree and post-rewrite input match git and no stop marker stays',
        async () => {
          // Arrange
          const theirs = path.join(root, `git-${Math.random().toString(36).slice(2)}`);
          const ours = `${theirs}-ts`;
          for (const dir of [theirs, ours]) {
            stopWithGit(dir, row.upstream, row.setUpDir, row.actions, row.range);
            row.prepare(dir);
          }
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(EPOCH * 1000);
          const repo = await openRepository({ cwd: ours });

          // Act
          dated(theirs, 'rebase', `--${row.resume}`);
          await (row.resume === 'skip' ? repo.rebase.skip() : repo.rebase.continue());

          // Assert
          expect(gitMarker(ours, 'CHERRY_PICK_HEAD')).toBe(gitMarker(theirs, 'CHERRY_PICK_HEAD'));
          expect(gitMarker(ours, 'MERGE_MSG')).toBe(gitMarker(theirs, 'MERGE_MSG'));
          expect(gitMarker(ours, 'CHERRY_PICK_HEAD')).toBe(false);
          expect(gitMarker(ours, 'MERGE_MSG')).toBe(false);
          expect(dated(ours, 'rev-parse', 'HEAD^{tree}')).toBe(
            dated(theirs, 'rev-parse', 'HEAD^{tree}'),
          );
          expect(hookOutput(ours)).toBe(hookOutput(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
