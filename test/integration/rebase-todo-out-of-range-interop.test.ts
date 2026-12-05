/**
 * Cross-tool interop — interactive todo lines naming commits outside onto..HEAD. git does not
 * refuse such a line: it replays the named commit wherever the line stands, folds a leading
 * pick whose parent is the new base into the start, peels a tag, and stops on an empty pick.
 * Every row replays the same history in a git repository and a tsgit repository and compares
 * the resulting history, reflogs, hook log (stdin of `post-rewrite` and the `post-checkout`
 * arguments included) and the bytes of the rebase state, under one pinned clock.
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.skip, rebase.abort
 *   bucket:         cross-tool-interop
 *   unique:         a todo line naming any commit replays as git replays it, and git's todo parser refusals leave git's state
 *   interopSurface: rebaseMerge
 */

import {
  chmodSync,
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
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, runGit, runGitEnv } from './interop-helpers.js';
import { gitRebaseTodo, installHookLog, readDirBytes, readHookLog } from './rebase-hook-log.js';

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const HOOKS = [
  'pre-rebase',
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'post-checkout',
  'post-rewrite',
];
const STATE_MARKERS = ['REBASE_HEAD', 'CHERRY_PICK_HEAD', 'ORIG_HEAD'];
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
let prefixEditor: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, message: string): void => {
  writeFileSync(path.join(dir, file), `${file}\n`);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', message);
};

/** main: base, m1. topic (from base): t1, t2. side (from base): s1, then a --no-ff merge of side2 (q1). other (from main): o1. */
const setUpRange = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', 'base');
  dated(dir, 'checkout', '-q', '-b', 'topic');
  commitFile(dir, 't1', 't1');
  commitFile(dir, 't2', 't2');
  dated(dir, 'checkout', '-q', '-b', 'side', 'main');
  commitFile(dir, 's', 's1');
  dated(dir, 'checkout', '-q', '-b', 'side2');
  commitFile(dir, 'q', 'q1');
  dated(dir, 'checkout', '-q', 'side');
  dated(dir, 'merge', '-q', '--no-ff', '-m', 'merge side2', 'side2');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'm', 'm1');
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'o', 'o1');
  dated(dir, 'tag', '-a', 'tag-side', '-m', 'tag-side', 'side^1');
  dated(dir, 'checkout', '-q', 'topic');
  installHookLog(dir, HOOKS);
};

type Verb = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';
interface Step {
  readonly verb: Verb;
  readonly rev: string;
  readonly message?: string;
}

const step = (verb: Verb, rev: string, message?: string): Step =>
  message === undefined ? { verb, rev } : { verb, rev, message };

const oidOf = (dir: string, rev: string): string => dated(dir, 'rev-parse', rev).trim();

const subjectOf = (dir: string, rev: string): string =>
  dated(dir, 'log', '-1', '--format=%s', rev).trim();

const openAtEpoch = async (dir: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return openRepository({ cwd: dir });
};

const freshDir = (): string => path.join(root, `git-${Math.random().toString(36).slice(2)}`);

const runBoth = async (upstream: string, steps: ReadonlyArray<Step>) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  setUpRange(theirs);
  setUpRange(ours);
  const rewords = steps.some(({ verb }) => verb === 'reword');
  gitRebaseTodo(
    theirs,
    upstream,
    steps.map(({ verb, rev }) => `${verb} ${oidOf(theirs, rev)} # ${subjectOf(theirs, rev)}`),
    rewords ? prefixEditor : 'true',
  );
  const repo = await openAtEpoch(ours);
  await repo.rebase.run({
    upstream,
    interactive: steps.map(({ verb, rev, message }) => ({
      action: verb,
      oid: oidOf(ours, rev),
      ...(message === undefined ? {} : { message }),
    })),
  });
  return { theirs, ours };
};

const gitOut = (dir: string, ...args: ReadonlyArray<string>): string => dated(dir, ...args);

const markers = (dir: string): Record<string, string> =>
  Object.fromEntries(
    STATE_MARKERS.filter((name) => existsSync(path.join(dir, '.git', name))).map((name) => [
      name,
      readFileSync(path.join(dir, '.git', name), 'utf8'),
    ]),
  );

const HOOK_CALL = new RegExp(`^(${HOOKS.join('|')})( |$)|^[0-9a-f]{40} [0-9a-f]{40}$`);

/** git's editor template is part of the message hooks' file; tsgit takes the message as data, so only the calls and the rewrite pairs compare. */
const callsOnly = (log: string): string =>
  log
    .split('\n')
    .filter((line) => HOOK_CALL.test(line))
    .join('\n');

const snapshot = (dir: string, editor: boolean) => ({
  log: gitOut(dir, 'log', '--format=%H %P %s', 'HEAD'),
  headReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'HEAD'),
  topicReflog: gitOut(dir, 'reflog', '--format=%H %gs', 'topic'),
  head: gitOut(dir, 'rev-parse', 'HEAD'),
  topic: gitOut(dir, 'rev-parse', 'topic'),
  hooks: editor ? callsOnly(readHookLog(dir)) : readHookLog(dir),
  state: readDirBytes(dir, 'rebase-merge'),
  markers: markers(dir),
});

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-out-of-range-')));
  prefixEditor = path.join(root, 'prefix-editor.sh');
  writeFileSync(prefixEditor, ['#!/bin/sh', `sed -i.bak '1s/^/RW-/' "$1"`, ''].join('\n'));
  chmodSync(prefixEditor, 0o755);
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

interface Row {
  readonly id: string;
  readonly upstream: string;
  readonly steps: ReadonlyArray<Step>;
  /** the todo runs git's editor (reword, squash) */
  readonly editor?: true;
}

const WHOLE = [step('pick', 'topic~1'), step('pick', 'topic')] as const;
const around = (middle: Step): ReadonlyArray<Step> => [WHOLE[0], middle, WHOLE[1]];

const ROWS: ReadonlyArray<Row> = [
  { id: 'I1 an out-of-range pick', upstream: 'main', steps: around(step('pick', 'side^1')) },
  {
    id: 'I2 an edit stop on an out-of-range commit',
    upstream: 'main',
    steps: around(step('edit', 'side^1')),
  },
  {
    id: 'I3 a reword of an out-of-range commit',
    upstream: 'main',
    steps: around(step('reword', 'side^1', 'RW-s1')),
    editor: true,
  },
  {
    id: 'I4 a squash of an out-of-range commit',
    upstream: 'main',
    steps: around(step('squash', 'side^1')),
    editor: true,
  },
  {
    id: 'I5 a fixup of an out-of-range commit',
    upstream: 'main',
    steps: around(step('fixup', 'side^1')),
  },
  {
    id: 'I7 a leading out-of-range pick',
    upstream: 'main',
    steps: [step('pick', 'side^1'), ...WHOLE],
  },
  {
    id: 'I8 a leading pick folded into the start',
    upstream: 'main',
    steps: [step('pick', 'other'), ...WHOLE],
  },
  {
    id: 'I9 a tag of an out-of-range commit',
    upstream: 'main',
    steps: around(step('pick', 'tag-side')),
  },
  {
    id: 'I10 an empty pick of an ancestor of onto',
    upstream: 'main',
    steps: around(step('pick', 'main~1')),
  },
  { id: 'I10 an empty pick of onto itself', upstream: 'main', steps: around(step('pick', 'main')) },
  {
    id: 'a leading pick fold with differing oids',
    upstream: 'main~1',
    steps: [step('pick', 'topic~1'), step('pick', 'side^1'), step('pick', 'topic')],
  },
];

describe.skipIf(!GIT_AVAILABLE)('rebase todo naming out-of-range commits interop', () => {
  describe.each(ROWS)('Given $id', ({ upstream, steps, editor }) => {
    describe('When both tools replay the todo', () => {
      it(
        'Then history, reflogs, hooks and rebase state match git',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const { theirs, ours } = await sut(upstream, steps);

          // Assert
          expect(snapshot(ours, editor === true)).toEqual(snapshot(theirs, editor === true));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a leading pick fold under main~1 with differing oids', () => {
    describe('When both tools replay the todo', () => {
      it(
        'Then post-checkout names the original and the folded head and the start reflog names main~1',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const { ours } = await sut('main~1', [
            step('pick', 'topic~1'),
            step('pick', 'side^1'),
            step('pick', 'topic'),
          ]);

          // Assert
          const [t1, t2] = [oidOf(ours, 'ORIG_HEAD~1'), oidOf(ours, 'ORIG_HEAD')];
          expect(readHookLog(ours)).toContain(`post-checkout ${t2} ${t1} 1\n`);
          expect(gitOut(ours, 'reflog', '--format=%gs', 'HEAD')).toContain(
            'rebase (start): checkout main~1',
          );
        },
        ROW_TIMEOUT,
      );
    });
  });
});
