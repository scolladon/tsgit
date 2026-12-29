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
import {
  GIT_AVAILABLE,
  runGit,
  runGitBytes,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { withFixedClock } from './no-commit-state-fixtures.js';
import { trackedRepositories } from './repository-lifecycle.js';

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

const CLEAN_PICK_MESSAGES = [
  ...MESSAGES,
  { label: 'is one subject with a number', message: 'feat: add g (#12)' },
  { label: 'holds several blank lines', message: 's\n\n\n\nb\n' },
  { label: 'ends its lines with a form feed and a vertical tab', message: 's\f\n\nb\v\n' },
  { label: 'is two line feeds', message: '\n\n' },
  { label: 'is two spaces', message: '  ' },
];

const CUT_LINE = '# ------------------------ >8 ------------------------\n';
const EARLIER_FOOTER = `(cherry picked from commit ${'a'.repeat(40)})\n`;

/** Held one code unit per byte, so a row can carry a byte no UTF-8 text holds. */
const FOOTER_MESSAGES = [
  ...[
    'Signed-off-by: a <a@x>\n',
    'Co-authored-by: b\n',
    'Note: something\n',
    EARLIER_FOOTER,
    'Foo: a',
    'Foo: a\n  \n',
    'Foo: a\n\n',
    'Foo: a\n\n\n',
    'Foo: a\n# note\n',
    'Foo: a\n\n# note\n',
    'Foo: a\n# note\nBar: b\n',
    'p\np\np\nSigned-off-by: a\n',
    'p\np\np\np\nSigned-off-by: a\n',
    'Co-authored-by: b\nplain\n',
    'Acked: b\nplain\n',
    'Foo: a\n  more\n',
    'plain\n  more\nSigned-off-by: a\n',
    '  more\nSigned-off-by: a\n',
    'b\n---\n\nFoo: a\n',
    'Foo: a\n---\n',
    'Foo: a\n\n---\n',
    `Foo: a\n${CUT_LINE}text\n`,
    'Foo: a\n\nConflicts:\n\tf\n',
    'Foo: a\n\n# Conflicts:\n#\tf\n',
    `${CUT_LINE}Foo: a\n`,
    `b\n${CUT_LINE}Foo: a\n`,
    'Bug #42',
    'https://x.y/z',
    'https://x.y/z\nZed: 1\n',
    'Foo ://x',
    '\f\nFoo: a\n',
    'Foo: a\n\fbar\n',
    'Foo: caf\xe9\n',
    'F\xe9: a\n',
  ].map((paragraph) => `s\n\n${paragraph}`),
  's\r\n\r\nFoo: a\r\n',
  's\n',
  'fix: x\n',
  'Signed-off-by: a\n',
  EARLIER_FOOTER,
].map((message) => ({ label: JSON.stringify(message), message }));

/** Endings `whitespace` would rewrite and `verbatim` keeps. */
const VERBATIM_MESSAGES = [
  ...CLEAN_PICK_MESSAGES,
  { label: 'ends with spaces and tabs', message: 's \t \n' },
  { label: 'ends with a tab and no final LF', message: 's\t' },
  { label: 'ends with several line feeds', message: 's\n\n\n\n' },
  { label: 'ends a trailer with blanks and line feeds', message: 's\n\nFoo: a \t\n\n\n' },
];

/**
 * The `whitespace` cleanup `-x` commits through drops a form feed or a vertical tab that ends a
 * line, where git keeps it: such a message is compared as a draft and under `verbatim` only.
 */
const CONTROL_ENDS_A_LINE = /[\f\v]\n/;
const cleansAsGit = ({ message }: { readonly message: string }): boolean =>
  !CONTROL_ENDS_A_LINE.test(message);

const PICK_ENV = { ...ENV, GIT_COMMITTER_DATE: '1700000000 +0000' };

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
    command: 'cherry-pick -x',
    args: COMMITS,
    from: 'main',
    run: (repo) => repo.cherryPick.run({ commits: COMMITS, recordOrigin: true }),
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

/** Twins whose `side` commit holds `message`, one code unit per byte. */
const seedFooterTwins = (message: string) => {
  const twins = seedTwins('s\n', 'main');
  const bytes = Buffer.from(message, 'latin1');
  const rev = rewriteSide(twins.theirs, bytes);
  rewriteSide(twins.ours, bytes);
  return { ...twins, rev };
};

const headCommitOf = (dir: string): Uint8Array =>
  runGitBytes(['-C', dir, 'cat-file', 'commit', 'HEAD'], { env: ENV });

const draftBytesOf = (dir: string): Uint8Array => readFileSync(path.join(dir, '.git/MERGE_MSG'));

const statusOf = (dir: string): string => git(dir, 'status', '--porcelain');

/** Writes `side` again as a commit holding `message` byte for byte, and returns its id. */
const rewriteSide = (dir: string, message: Buffer): string => {
  const source = Buffer.from(runGitBytes(['-C', dir, 'cat-file', 'commit', 'side'], { env: ENV }));
  const headers = source.subarray(0, source.indexOf('\n\n') + 2);
  return runGit(['-C', dir, 'hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
    env: ENV,
    input: Buffer.concat([headers, message]),
  }).trim();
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

  const open = trackedRepositories();

  const pickBoth = async (theirs: string, ours: string, rev: string, recordOrigin = false) => {
    const flags = recordOrigin ? ['-x'] : [];
    const peer = tryRunGitWithExit(['-C', theirs, 'cherry-pick', ...flags, rev], { env: PICK_ENV });
    const repo = await open({ cwd: ours });
    const result = await withFixedClock(() =>
      repo.cherryPick.run({ commits: [rev], recordOrigin }),
    );
    return { peer, result };
  };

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
          title: 'cherry-pick -n -x it',
          applied: [],
          args: ['-n', '-x', 'side'],
          run: (repo: Repository) =>
            repo.cherryPick.run({ commits: ['side'], noCommit: true, recordOrigin: true }),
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

  describe.each(CLEAN_PICK_MESSAGES)(
    'Given a commit that applies cleanly, holding a message that $label',
    ({ message }) => {
      describe('When both tools pick it', () => {
        it(
          'Then the commit is the same byte for byte',
          async () => {
            // Arrange
            const { theirs, ours } = seedTwins(message, 'main');
            const sut = pickBoth;

            // Act
            const { peer, result } = await sut(theirs, ours, 'side');

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(result.kind).toBe('picked');
            expect(headCommitOf(ours)).toEqual(headCommitOf(theirs));
            expect(statusOf(ours)).toBe(statusOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe.each([
    {
      setting: 'commit.cleanup unset',
      cleanup: undefined,
      messages: CLEAN_PICK_MESSAGES.filter(cleansAsGit),
    },
    { setting: 'commit.cleanup verbatim', cleanup: 'verbatim', messages: VERBATIM_MESSAGES },
  ])('Given $setting', ({ cleanup, messages }) => {
    describe.each(messages)('When both tools pick -x a commit whose message $label', (row) => {
      it(
        'Then the commit is the same byte for byte',
        async () => {
          // Arrange
          const { theirs, ours } = seedTwins(row.message, 'main');
          if (cleanup !== undefined) {
            for (const dir of [theirs, ours]) git(dir, 'config', 'commit.cleanup', cleanup);
          }
          const sut = pickBoth;

          // Act
          const { peer, result } = await sut(theirs, ours, 'side', true);

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(result.kind).toBe('picked');
          expect(headCommitOf(ours)).toEqual(headCommitOf(theirs));
          expect(statusOf(ours)).toBe(statusOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(FOOTER_MESSAGES)('Given a commit whose message is $label', ({ message }) => {
    describe('When both tools cherry-pick -n -x it', () => {
      it(
        'Then the draft is the same byte for byte',
        async () => {
          // Arrange
          const { theirs, ours, rev } = seedFooterTwins(message);
          const sut = withRepo;

          // Act
          tryRunGitWithExit(['-C', theirs, 'cherry-pick', '-n', '-x', rev], { env: ENV });
          await sut(ours, (repo) =>
            repo.cherryPick.run({ commits: [rev], noCommit: true, recordOrigin: true }),
          );

          // Assert
          expect(draftBytesOf(ours)).toEqual(draftBytesOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(FOOTER_MESSAGES.filter(cleansAsGit))(
    'Given a commit whose message is $label',
    ({ message }) => {
      describe('When both tools pick -x it', () => {
        it(
          'Then the commit is the same byte for byte',
          async () => {
            // Arrange
            const { theirs, ours, rev } = seedFooterTwins(message);
            const sut = pickBoth;

            // Act
            const { peer, result } = await sut(theirs, ours, rev, true);

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(result.kind).toBe('picked');
            expect(headCommitOf(ours)).toEqual(headCommitOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given a commit that applies cleanly, whose message is not UTF-8', () => {
    describe('When both tools pick it', () => {
      it(
        'Then the commit is the same byte for byte',
        async () => {
          // Arrange
          const { theirs, ours } = seedTwins('s\n', 'main');
          const message = Buffer.from('caf\xe9', 'latin1');
          const rev = rewriteSide(theirs, message);
          rewriteSide(ours, message);
          const sut = pickBoth;

          // Act
          const { peer, result } = await sut(theirs, ours, rev);

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(result.kind).toBe('picked');
          expect(headCommitOf(ours)).toEqual(headCommitOf(theirs));
          expect(statusOf(ours)).toBe(statusOf(theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
