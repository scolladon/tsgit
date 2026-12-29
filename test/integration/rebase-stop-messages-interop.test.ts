/**
 * Cross-tool interop — the messages a conflicted rebase stop leaves behind.
 * git writes the stop message to `MERGE_MSG` as well as `rebase-merge/message`;
 * a squash/fixup meld stop keeps the combined message (`message-squash`) with
 * no conflicts list, and `message-fixup` holds the group base's message while
 * every melded member is a plain fixup. Every row replays the same todo in two
 * repositories, stops each tool on the same conflict, and compares the files.
 *
 * @proves
 *   surface:        rebase
 *   bucket:         cross-tool-interop
 *   unique:         a rebase conflict stop writes MERGE_MSG, message and message-fixup as git does
 *   interopSurface: rebase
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
import type { RebaseInstruction } from '../../src/index.node.js';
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

const STOP_FILES = [
  'MERGE_MSG',
  'SQUASH_MSG',
  'rebase-merge/message',
  'rebase-merge/message-squash',
  'rebase-merge/message-fixup',
] as const;

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, message: ReadonlyArray<string>): void => {
  writeFileSync(path.join(dir, file), `${file}-${message[0]}\n`);
  dated(dir, 'add', file);
  const paragraphs = message.flatMap((paragraph) => ['-m', paragraph]);
  dated(dir, 'commit', '-q', '--cleanup=verbatim', ...paragraphs);
};

/** The message of every member a test does not name. */
type MemberMessages = Readonly<Record<'c1' | 'c2' | 'c3', ReadonlyArray<string>>>;
const PLAIN_MEMBERS: MemberMessages = { c1: ['c1'], c2: ['c2'], c3: ['c3'] };

/** base → side: c0 (a), c1 (b), c2 (f, conflicting with main's f), c3 (d), c4 (removes a). */
const setUp = (dir: string, members: MemberMessages): ReadonlyArray<string> => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'f', ['base']);
  dated(dir, 'checkout', '-q', '-b', 'side');
  commitFile(dir, 'a', ['c0', 'c0 body']);
  commitFile(dir, 'b', members.c1);
  commitFile(dir, 'f', members.c2);
  commitFile(dir, 'd', members.c3);
  dated(dir, 'rm', '-q', 'a');
  dated(dir, 'commit', '-q', '-m', 'c4');
  dated(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'f', ['main']);
  dated(dir, 'checkout', '-q', 'side');
  return ['side~4', 'side~3', 'side~2', 'side~1', 'side'].map((rev) =>
    dated(dir, 'rev-parse', rev).trim(),
  );
};

type Action = RebaseInstruction['action'];

const ROWS: ReadonlyArray<{
  readonly label: string;
  readonly actions: ReadonlyArray<Action>;
  readonly order?: ReadonlyArray<number>;
}> = [
  { label: 'a pick', actions: ['pick', 'pick', 'pick'] },
  { label: 'a fixup after its pick', actions: ['pick', 'pick', 'fixup'] },
  { label: 'a second fixup', actions: ['pick', 'fixup', 'fixup'] },
  { label: 'a squash', actions: ['pick', 'pick', 'squash'] },
  { label: 'a fixup after a squash', actions: ['pick', 'squash', 'fixup'] },
  { label: 'a squash after a squash', actions: ['pick', 'squash', 'squash'] },
  {
    label: 'a squash with a squash after it',
    actions: ['pick', 'squash', 'squash'],
    order: [0, 2, 1],
  },
  {
    label: 'a fixup with a fixup after it',
    actions: ['pick', 'squash', 'fixup', 'fixup'],
    order: [0, 1, 2, 3],
  },
];

/** A meld stopped by something other than a conflict, on c1's message (the hook) or c4's removal. */
const REFUSED_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly actions: ReadonlyArray<Action>;
  readonly order: ReadonlyArray<number>;
  readonly hook: boolean;
}> = [
  {
    label: 'a last squash the hook refuses',
    actions: ['pick', 'squash'],
    order: [0, 1],
    hook: true,
  },
  {
    label: 'a last fixup the hook refuses after a squash',
    actions: ['pick', 'squash', 'fixup'],
    order: [0, 3, 1],
    hook: true,
  },
  {
    label: 'a last squash the hook refuses after a fixup',
    actions: ['pick', 'fixup', 'squash'],
    order: [0, 3, 1],
    hook: true,
  },
  {
    label: 'a squash the hook refuses before another squash',
    actions: ['pick', 'squash', 'squash'],
    order: [0, 1, 3],
    hook: true,
  },
  { label: 'a last squash that empties', actions: ['pick', 'squash'], order: [0, 4], hook: false },
  {
    label: 'a squash that empties before another squash',
    actions: ['pick', 'squash', 'squash'],
    order: [0, 4, 3],
    hook: false,
  },
];

/** Members git reads for a commented-out subject, and the text its last squash keeps. */
const OPENING_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly message: ReadonlyArray<string>;
  readonly kept: string;
}> = [
  { label: 'a squash! subject', message: ['squash! c0', 'more'], kept: 'more\n' },
  { label: 'a fixup! subject', message: ['fixup! c0', 'more'], kept: 'more\n' },
  { label: 'an amend! subject', message: ['amend! c0', 'more'], kept: 'more\n' },
  { label: 'a squash! no space follows', message: ['squash!c0', 'more'], kept: 'more\n' },
  {
    label: 'a squash! subject over several lines',
    message: ['squash! c0\ntwo\n\tthree', 'more'],
    kept: 'more\n',
  },
  {
    label: 'a squash! subject under blank lines',
    message: ['\n \nsquash! c0', 'more'],
    kept: 'more\n',
  },
  {
    label: 'a squash! after a space',
    message: [' squash! c0', 'more'],
    kept: ' squash! c0\n\nmore\n',
  },
  { label: 'a squash! in its body', message: ['c', 'squash! c0'], kept: 'c\n\nsquash! c0\n' },
];

const FOLLOW_UPS: ReadonlyArray<{
  readonly label: string;
  readonly run: (dir: string) => void;
}> = [
  {
    label: 'continues after the conflict is resolved',
    run: (dir) => {
      writeFileSync(path.join(dir, 'f'), 'resolved\n');
      dated(dir, 'add', 'f');
      dated(dir, 'rebase', '--continue');
    },
  },
  { label: 'skips the conflicted step', run: (dir) => void dated(dir, 'rebase', '--skip') },
  { label: 'aborts', run: (dir) => void dated(dir, 'rebase', '--abort') },
];

const stopFiles = (dir: string): ReadonlyArray<string> =>
  STOP_FILES.map((file) => {
    const full = path.join(dir, '.git', file);
    return existsSync(full) ? `${file}:\n${readFileSync(full, 'utf8')}` : `${file}: absent`;
  });

const gitRebase = (dir: string, todoFile: string) =>
  tryRunGitWithExit(['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'main'], {
    env: DATED_ENV,
  });

const rawHead = (dir: string): string => dated(dir, 'cat-file', 'commit', 'HEAD');

const headReflog = (dir: string): string => dated(dir, 'reflog', '--format=%H %gs', 'HEAD');

/** Refuses a message holding c1, the subject the hook rows name last. */
const installRefusingHook = (dir: string): void => {
  const hook = path.join(dir, '.git', 'hooks', 'prepare-commit-msg');
  writeFileSync(hook, '#!/bin/sh\nif grep -q c1 "$1"; then exit 1; fi\nexit 0\n', { mode: 0o755 });
};

const twin = async (
  label: string,
  actions: ReadonlyArray<Action>,
  order: ReadonlyArray<number> = [0, 1, 2, 3],
  members: MemberMessages = PLAIN_MEMBERS,
) => {
  const slug = label.replaceAll(/\W+/g, '-');
  const theirs = path.join(root, `${slug}-git`);
  const ours = path.join(root, `${slug}-ts`);
  const oids = setUp(theirs, members);
  setUp(ours, members);
  const todo = actions.map((action, i) => `${action} ${oids[order[i] ?? i]} x\n`).join('');
  const todoFile = path.join(root, `${slug}.todo`);
  writeFileSync(todoFile, todo);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: ours });
  const interactive = actions.map((action, i) => ({ action, oid: oids[order[i] ?? i] ?? '' }));
  return { theirs, ours, todoFile, repo, interactive };
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-rebase-stop-msg-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(!GIT_AVAILABLE)('rebase stop messages interop', () => {
  describe.each(ROWS)('Given $label that conflicts', ({ label, actions, order }) => {
    describe('When both tools stop on it', () => {
      it(
        'Then MERGE_MSG, SQUASH_MSG, message, message-squash and message-fixup match git',
        async () => {
          // Arrange
          const { theirs, ours, todoFile, repo, interactive } = await twin(label, actions, order);

          // Act
          const sequenceEditor = `cp ${todoFile}`;
          tryRunGitWithExit(
            ['-C', theirs, '-c', `sequence.editor=${sequenceEditor}`, 'rebase', '-i', 'main'],
            {
              env: DATED_ENV,
            },
          );
          await repo.rebase.run({ upstream: 'main', interactive });

          // Assert
          expect(stopFiles(ours)).toEqual(stopFiles(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(REFUSED_ROWS)('Given $label', ({ label, actions, order, hook }) => {
    describe('When both tools stop on it', () => {
      it(
        'Then SQUASH_MSG and the stop files match git',
        async () => {
          // Arrange
          const { theirs, ours, todoFile, repo, interactive } = await twin(label, actions, order);
          if (hook) for (const dir of [theirs, ours]) installRefusingHook(dir);

          // Act
          tryRunGitWithExit(
            ['-C', theirs, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'main'],
            { env: DATED_ENV },
          );
          const outcome = repo.rebase.run({ upstream: 'main', interactive });
          if (hook) await expect(outcome).rejects.toMatchObject({ data: { code: 'HOOK_FAILED' } });
          else await expect(outcome).resolves.toMatchObject({ kind: 'empty' });

          // Assert
          expect(stopFiles(ours)).toEqual(stopFiles(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(OPENING_ROWS)('Given a member that holds $label', ({ label, message, kept }) => {
    const members = { c1: message, c2: message, c3: message };

    describe('When both tools end a group on its squash', () => {
      it(
        'Then the commit and the reflog match git',
        async () => {
          // Arrange
          const { theirs, ours, todoFile, repo, interactive } = await twin(
            `ends ${label}`,
            ['pick', 'fixup', 'squash'],
            [0, 1, 3],
            members,
          );
          const sut = repo.rebase.run;

          // Act
          const peer = gitRebase(theirs, todoFile);
          await sut({ upstream: 'main', interactive });

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(rawHead(theirs).endsWith(`\n\nc0\n\nc0 body\n\n${kept}`)).toBe(true);
          expect(rawHead(ours)).toBe(rawHead(theirs));
          expect(headReflog(ours)).toBe(headReflog(theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe.each([
      { stop: 'a squash', actions: ['pick', 'squash', 'squash'] as const },
      { stop: 'a fixup', actions: ['pick', 'squash', 'fixup'] as const },
    ])('When both tools stop a group on $stop', ({ stop, actions }) => {
      it(
        'Then the running commit and the stop files match git',
        async () => {
          // Arrange
          const { theirs, ours, todoFile, repo, interactive } = await twin(
            `${stop} ${label}`,
            actions,
            [0, 1, 2],
            members,
          );
          const sut = repo.rebase.run;

          // Act
          const peer = gitRebase(theirs, todoFile);
          await sut({ upstream: 'main', interactive });

          // Assert
          expect(peer.exitCode).toBe(1);
          expect(rawHead(ours)).toBe(rawHead(theirs));
          expect(headReflog(ours)).toBe(headReflog(theirs));
          expect(stopFiles(ours)).toEqual(stopFiles(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a stop on a squash whose subject opens with squash!', () => {
    describe('When both tools resolve it and continue into the next one', () => {
      it(
        'Then the commit and the reflog match git',
        async () => {
          // Arrange
          const message = ['squash! c0', 'more'];
          const { theirs, ours, todoFile, repo, interactive } = await twin(
            'resumed squash word',
            ['pick', 'squash', 'squash'],
            [0, 2, 1],
            { c1: message, c2: message, c3: message },
          );
          gitRebase(theirs, todoFile);
          await repo.rebase.run({ upstream: 'main', interactive });
          for (const dir of [theirs, ours]) {
            writeFileSync(path.join(dir, 'f'), 'resolved\n');
            dated(dir, 'add', 'f');
          }
          const sut = repo.rebase.continue;

          // Act
          dated(theirs, 'rebase', '--continue');
          await sut();

          // Assert
          expect(rawHead(theirs).endsWith('\n\nc0\n\nc0 body\n\nmore\n\nmore\n')).toBe(true);
          expect(rawHead(ours)).toBe(rawHead(theirs));
          expect(headReflog(ours)).toBe(headReflog(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(FOLLOW_UPS)('Given a squash that conflicted', ({ label, run }) => {
    describe(`When git ${label}`, () => {
      it(
        'Then SQUASH_MSG is left as it is after the same step in git',
        async () => {
          // Arrange
          const { theirs, ours, todoFile, repo, interactive } = await twin(
            `follow ${label}`,
            ['pick', 'squash', 'pick'],
            [0, 2, 1],
          );
          tryRunGitWithExit(
            ['-C', theirs, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', 'main'],
            { env: DATED_ENV },
          );
          await repo.rebase.run({ upstream: 'main', interactive });

          // Act
          run(theirs);
          run(ours);

          // Assert
          expect(existsSync(path.join(ours, '.git', 'SQUASH_MSG'))).toBe(
            existsSync(path.join(theirs, '.git', 'SQUASH_MSG')),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a tsgit stop on a fixup after its pick', () => {
    describe('When git continues it', () => {
      it(
        'Then git folds the fixup into its pick, as it does from its own stop',
        async () => {
          // Arrange
          const label = 'continued fixup';
          const { theirs, ours, todoFile, repo, interactive } = await twin(label, [
            'pick',
            'pick',
            'fixup',
          ]);
          const sequenceEditor = `cp ${todoFile}`;
          tryRunGitWithExit(
            ['-C', theirs, '-c', `sequence.editor=${sequenceEditor}`, 'rebase', '-i', 'main'],
            {
              env: DATED_ENV,
            },
          );
          await repo.rebase.run({ upstream: 'main', interactive });
          for (const dir of [theirs, ours]) {
            writeFileSync(path.join(dir, 'f'), 'resolved\n');
            dated(dir, 'add', 'f');
          }

          // Act
          for (const dir of [theirs, ours]) dated(dir, 'rebase', '--continue');

          // Assert
          const history = (dir: string) => dated(dir, 'log', '--format=%s%n%b%T', 'main..');
          expect(history(ours)).toBe(history(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
