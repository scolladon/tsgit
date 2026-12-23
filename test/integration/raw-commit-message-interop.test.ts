/**
 * Cross-tool interop — what a replay writes for a commit whose message no `git commit` would have
 * cleaned: no final LF, leading blank lines, CRLF, U+2028. Such messages reach a repository through
 * imports and plumbing. Every row stops git and tsgit on the same conflict.
 *
 * @proves
 *   surface:        cherryPick
 *   bucket:         cross-tool-interop
 *   unique:         the labels, the draft message and the sequencer todo of a replayed commit whose message was never cleaned up
 *   interopSurface: cherryPick
 */

import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const ROW_TIMEOUT = 60_000;
const ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_EDITOR: 'true',
};

const MESSAGES = [
  { label: 'has no final LF', message: 's' },
  { label: 'opens with empty lines', message: '\n\ns\n' },
  { label: 'opens with a line of whitespace', message: ' \t\ns\n\nbody\n' },
  { label: 'ends its lines with CRLF', message: 's\r\n\r\nbody\r\n' },
  { label: 'opens with a form feed', message: '\f\ns\n' },
  { label: 'opens with a vertical tab', message: '\v\ns\n' },
  { label: 'holds U+2028 in its subject', message: 's\u2028t\n' },
  { label: 'ends with blank lines', message: 's\n\n\n' },
  { label: 'ends its subject with spaces', message: 's  \n' },
  { label: 'is empty', message: '' },
];

type Step = (repo: Repository) => Promise<{ readonly kind: string }>;

interface Replay {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly from: string;
  readonly run: Step;
}

const COMMITS = ['side~1', 'side'];

const PICK: Replay = {
  command: 'cherry-pick',
  args: COMMITS,
  from: 'main',
  run: (repo) => repo.cherryPick.run({ commits: COMMITS }),
};
const REVERT: Replay = {
  command: 'revert',
  args: ['--no-edit', ...COMMITS],
  from: 'main',
  run: (repo) => repo.revert.run({ commits: COMMITS }),
};
const SKIP_PICK: Step = (repo) => repo.cherryPick.skip();
const SKIP_REVERT: Step = (repo) => repo.revert.skip();

const REPLAYS: ReadonlyArray<Replay> = [
  PICK,
  REVERT,
  {
    command: 'cherry-pick -n',
    args: ['side~1'],
    from: 'main',
    run: (repo) => repo.cherryPick.run({ commits: ['side~1'], noCommit: true }),
  },
  {
    command: 'rebase',
    args: ['main'],
    from: 'side',
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
];

const ROWS = MESSAGES.flatMap(({ label, message }) =>
  REPLAYS.map((replay) => ({ label, message, replay })),
);

let root = '';
let rows = 0;

const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: ENV });

interface ImportedCommit {
  readonly branch: string;
  readonly message: string;
  readonly file: string;
  readonly content: string;
  readonly from?: string;
}

const importCommit = ({ branch, message, file, content, from }: ImportedCommit): string =>
  [
    `commit refs/heads/${branch}\ncommitter A <a@x> 1700000000 +0000\n`,
    `data ${Buffer.byteLength(message)}\n${message}\n`,
    from === undefined ? '' : `from refs/heads/${from}\n`,
    `M 100644 inline ${file}\ndata ${content.length}\n${content}\n\n`,
  ].join('');

/** `side` holds two commits with the message; the first one clashes with `main`. */
const seedTwins = (message: string, from: string): { theirs: string; ours: string } => {
  rows += 1;
  const theirs = path.join(root, `git-${rows}`);
  runGit(['init', '-q', '-b', 'main', theirs]);
  git(theirs, 'config', 'user.name', 'A');
  git(theirs, 'config', 'user.email', 'a@x');
  git(theirs, 'config', 'commit.gpgsign', 'false');
  runGit(['-C', theirs, 'fast-import', '--quiet'], {
    input: [
      { branch: 'main', message: 'base\n', file: 'f', content: 'base\n' },
      { branch: 'side', message, file: 'f', content: 'side\n', from: 'main' },
      { branch: 'side', message, file: 'g', content: 'g\n' },
      { branch: 'main', message: 'ours\n', file: 'f', content: 'ours\n' },
    ]
      .map(importCommit)
      .join(''),
  });
  git(theirs, 'reset', '-q', '--hard');
  git(theirs, 'checkout', '-q', from);
  const ours = `${theirs}-ts`;
  cpSync(theirs, ours, { recursive: true });
  return { theirs, ours };
};

const readOrUndefined = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, 'utf8') : undefined;

const textsOf = (dir: string) => ({
  labels: readFileSync(path.join(dir, 'f'), 'utf8'),
  draft: readOrUndefined(path.join(dir, '.git/MERGE_MSG')),
  todo: readOrUndefined(path.join(dir, '.git/sequencer/todo')),
});

const withRepo = async <T>(dir: string, step: (repo: Repository) => Promise<T>): Promise<T> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await step(repo);
  } finally {
    await repo.dispose();
  }
};

describe.skipIf(!GIT_AVAILABLE)('raw commit message interop', () => {
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-message-')));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe.each(ROWS)(
    'Given a clashing commit whose message $label',
    ({ message, replay: { command, args, from, run } }) => {
      describe(`When both tools run ${command} over it`, () => {
        it(
          'Then the labels, the draft and the todo are the same',
          async () => {
            // Arrange
            const { theirs, ours } = seedTwins(message, from);
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', theirs, ...command.split(' '), ...args], {
              env: ENV,
            });
            const result = await sut(ours, run);

            // Assert
            expect(peer.exitCode).toBe(1);
            expect(result.kind).toBe('conflict');
            expect(textsOf(ours)).toEqual(textsOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each(MESSAGES)(
    'Given a commit that applies cleanly, whose message $label',
    ({ message }) => {
      describe.each([
        {
          title: 'cherry-pick -n it',
          applied: [],
          args: ['-n', 'side'],
          run: (repo: Repository) => repo.cherryPick.run({ commits: ['side'], noCommit: true }),
        },
        {
          title: 'cherry-pick it once more, to no effect',
          applied: ['side'],
          args: ['side'],
          run: (repo: Repository) => repo.cherryPick.run({ commits: ['side'] }),
        },
      ])('When both tools $title', ({ applied, args, run }) => {
        it(
          'Then the draft is the same',
          async () => {
            // Arrange
            const { theirs, ours } = seedTwins(message, 'main');
            for (const rev of applied) {
              for (const dir of [theirs, ours])
                git(dir, 'cherry-pick', '--allow-empty-message', rev);
            }
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', theirs, 'cherry-pick', ...args], { env: ENV });
            await sut(ours, run);

            // Assert
            expect(textsOf(theirs).draft).toBeDefined();
            expect(textsOf(ours)).toEqual(textsOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    { subject: 'a CR', message: 's\r\n', replay: PICK, skip: SKIP_PICK },
    { subject: 'U+2028', message: 's\u2028t\n', replay: PICK, skip: SKIP_PICK },
    { subject: 'a CR', message: 's\r\n', replay: REVERT, skip: SKIP_REVERT },
    { subject: 'U+2028', message: 's\u2028t\n', replay: REVERT, skip: SKIP_REVERT },
  ])(
    'Given a stopped $replay.command whose todo subjects hold $subject',
    ({ message, replay: { command, args, from, run }, skip }) => {
      describe(`When both tools run ${command} --skip`, () => {
        it(
          'Then both read the todo and go on to the second commit',
          async () => {
            // Arrange
            const { theirs, ours } = seedTwins(message, from);
            tryRunGitWithExit(['-C', theirs, command, ...args], { env: ENV });
            await withRepo(ours, run);
            const sut = withRepo;

            // Act
            const peer = tryRunGitWithExit(['-C', theirs, command, '--skip'], { env: ENV });
            const result = await sut(ours, skip);

            // Assert
            expect(result.kind === 'picked').toBe(peer.exitCode === 0);
            expect(textsOf(ours)).toEqual(textsOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});
