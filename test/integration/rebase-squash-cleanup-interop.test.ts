/**
 * Cross-tool interop — the message of a squash group under `commit.cleanup`. git commits it with
 * `git commit`, so the mode cleans what the editor left, `strip` when the mode is unset. Every row
 * replays the same history in a git repository and a tsgit repository, on every path that commits
 * the group: the last meld, `--continue` after a clash and `--skip` of a member.
 *
 * tsgit writes no editor help, which git leaves in the commit under `whitespace` and `verbatim`:
 * `withoutEditorHelp` takes that one block out of git's side, and nothing else.
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.skip
 *   bucket:         cross-tool-interop
 *   unique:         commit.cleanup cleans the message of a squash group on every path that commits it
 *   interopSurface: rebaseMerge
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import {
  GIT_AVAILABLE,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { trackedRepositories } from './repository-lifecycle.js';

const EPOCH_SECONDS = 1_700_000_000;
const STEP_SECONDS = 60;
const CLASH = 'clash';
const CUT = '# ------------------------ >8 ------------------------\n';
const SEMICOLON_CUT = CUT.replace('#', ';');
const EDITOR_HELP =
  /\n# Please enter the commit message for your changes\.[^\n]*\n(?:#[^\n]*(?:\n|$))*/g;

/** git's message without the help block its editor template adds: `#` lines from `Please enter` on. */
const withoutEditorHelp = (message: string): string => message.replace(EDITOR_HELP, '');

interface Line {
  readonly action: 'pick' | 'squash' | 'fixup';
  readonly message: string;
  readonly file: string;
  /** The text the editor leaves for this line. */
  readonly own?: string;
}

const line = (action: Line['action'], message: string, file: string, own?: string): Line => ({
  action,
  message,
  file,
  ...(own === undefined ? {} : { own }),
});

type Resume = 'continue' | 'skip';
const MODES = [undefined, 'strip', 'whitespace', 'verbatim', 'scissors'] as const;
const KEEPING_MODES = ['whitespace', 'verbatim', 'scissors'] as const;
const DROPPING_MODES = [undefined, 'strip'] as const;

const cleanupConfig = (mode: string | undefined): string =>
  mode === undefined ? '' : `[commit]\n\tcleanup = ${mode}\n`;

/** Each step of a row has its own second, so a commit made again never equals the one it replaces. */
const secondsOf = (step: number): number => EPOCH_SECONDS + step * STEP_SECONDS;

const envAt = (step: number): NodeJS.ProcessEnv => ({
  ...runGitEnv(),
  GIT_AUTHOR_DATE: `${secondsOf(step)} +0000`,
  GIT_COMMITTER_DATE: `${secondsOf(step)} +0000`,
});

const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: envAt(0) });

const commitText = (dir: string, file: string, content: string, message: string): void => {
  const text = path.join(dir, '.git', 'raw-message');
  writeFileSync(path.join(dir, file), content);
  writeFileSync(text, message);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '--cleanup=verbatim', '-F', text);
};

/** One commit per line on `topic`; `main` is one commit ahead and changes the file `clash` too. */
const buildHistory = (dir: string, lines: ReadonlyArray<Line>, config: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: envAt(0) });
  git(dir, 'config', 'user.name', 'A');
  git(dir, 'config', 'user.email', 'a@x');
  commitText(dir, 'base', 'base\n', 'base\n');
  git(dir, 'checkout', '-q', '-b', 'topic');
  for (const { file, message } of lines) commitText(dir, file, 'topic\n', message);
  git(dir, 'checkout', '-q', 'main');
  commitText(dir, CLASH, 'main\n', 'advance\n');
  git(dir, 'checkout', '-q', 'topic');
  appendFileSync(path.join(dir, '.git', 'config'), config);
};

const resolveClash = (dir: string): void => {
  if (git(dir, 'ls-files', '-u') === '') return;
  writeFileSync(path.join(dir, CLASH), 'resolved\n');
  git(dir, 'add', CLASH);
};

describe.skipIf(!GIT_AVAILABLE)('the message of a squash group under commit.cleanup', () => {
  const open = trackedRepositories();
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('squash-cleanup');
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await pair.dispose();
  });

  const gitRebase = (step: number, lines: ReadonlyArray<Line>, args: ReadonlyArray<string>) => {
    const todo = path.join(pair.peer, '.git', 'raw-todo');
    const own = path.join(pair.peer, '.git', 'raw-own');
    const text = lines.find((each) => each.own !== undefined)?.own;
    const count = lines.length;
    if (args[0] === '-i') {
      const oids = lines.map((_, index) =>
        git(pair.peer, 'rev-parse', `topic~${count - 1 - index}`).trim(),
      );
      writeFileSync(todo, lines.map(({ action }, i) => `${action} ${oids[i]}\n`).join(''));
    }
    if (text !== undefined) writeFileSync(own, text);
    return tryRunGitWithExit(['-C', pair.peer, 'rebase', ...args], {
      env: {
        ...envAt(step),
        GIT_SEQUENCE_EDITOR: `cp '${todo}'`,
        GIT_EDITOR: text === undefined ? 'true' : `cp '${own}'`,
      },
    }).exitCode;
  };

  const refusalOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
    try {
      await run();
      return undefined;
    } catch (err) {
      if (err instanceof TsgitError) return err.data.code;
      throw err;
    }
  };

  /** Both tools run the todo; with `resume`, they then go on from the clash that stops it. */
  const rebaseBoth = async (config: string, lines: ReadonlyArray<Line>, resume?: Resume) => {
    for (const dir of [pair.peer, pair.ours]) buildHistory(dir, lines, config);
    const count = lines.length;
    const interactive = lines.map(({ action, own }, index) => ({
      action,
      oid: git(pair.ours, 'rev-parse', `topic~${count - 1 - index}`).trim() as ObjectId,
      ...(own === undefined ? {} : { message: own }),
    }));
    const repo = await open({ cwd: pair.ours });
    let peerExit = gitRebase(1, lines, ['-i', 'main']);
    vi.setSystemTime(secondsOf(1) * 1000);
    let refusal = await refusalOf(() => repo.rebase.run({ upstream: 'main', interactive }));
    if (resume !== undefined) {
      if (resume === 'continue') for (const dir of [pair.peer, pair.ours]) resolveClash(dir);
      peerExit = gitRebase(2, lines, [`--${resume}`]);
      vi.setSystemTime(secondsOf(2) * 1000);
      refusal = await refusalOf(() => repo.rebase[resume]());
    }
    return { peerExit, refusal };
  };

  const rawMessages = (dir: string): ReadonlyArray<string> =>
    git(dir, 'rev-list', '--reverse', 'main..HEAD')
      .split('\n')
      .filter((oid) => oid !== '')
      .map((oid) => {
        const raw = git(dir, 'cat-file', 'commit', oid);
        return raw.slice(raw.indexOf('\n\n') + 2);
      });

  const stateFile = (dir: string, name: string): string => {
    const file = path.join(dir, '.git', 'rebase-merge', name);
    return existsSync(file) ? readFileSync(file, 'utf8') : '<absent>';
  };

  /** What the rebase left: every message it made, the subjects it logged, and its open group. */
  const outcomeOf = (dir: string) => ({
    messages: rawMessages(dir).map(withoutEditorHelp),
    reflog: git(dir, 'reflog', '--format=%gs', 'HEAD').split('\n').slice(0, -1),
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    openGroup: stateFile(dir, 'current-fixups'),
  });

  const ISSUE = line('pick', '#12 fix\n', 'a');
  const NEXT = line('pick', 'next\n\n# kept\n', 'z');
  const PATHS: ReadonlyArray<{
    readonly label: string;
    readonly lines: ReadonlyArray<Line>;
    readonly resume?: Resume;
  }> = [
    { label: 'the last meld', lines: [ISSUE, line('squash', 'squash! #12 fix\n', 'b'), NEXT] },
    {
      label: 'a continued clash of the last squash',
      lines: [ISSUE, line('squash', 'squash! #12 fix\n', CLASH), NEXT],
      resume: 'continue',
    },
  ];

  describe.each(PATHS)('Given only comment lines and $label', ({ lines, resume }) => {
    describe('When commit.cleanup keeps comment lines', () => {
      it.each(KEEPING_MODES)('Then %s finishes the rebase as git does', async (mode) => {
        // Arrange
        const sut = rebaseBoth;

        // Act
        const result = await sut(cleanupConfig(mode), lines, resume);

        // Assert
        expect(result).toEqual({ peerExit: 0, refusal: undefined });
        const expected = outcomeOf(pair.peer);
        expect(expected.messages).toHaveLength(2);
        expect(expected.messages[0]).toContain('\n# squash! #12 fix\n');
        expect(outcomeOf(pair.ours)).toEqual(expected);
      });
    });

    describe('When commit.cleanup drops comment lines', () => {
      it.each(DROPPING_MODES)('Then %s refuses the empty message as git does', async (mode) => {
        // Arrange
        const sut = rebaseBoth;

        // Act
        const result = await sut(cleanupConfig(mode), lines, resume);

        // Assert
        expect(result).toEqual({ peerExit: 1, refusal: 'EMPTY_COMMIT_MESSAGE' });
        const expected = outcomeOf(pair.peer);
        expect(expected.openGroup).toMatch(/^squash [0-9a-f]{40}$/);
        expect(outcomeOf(pair.ours)).toEqual(expected);
      });
    });
  });

  const BASE = line('pick', 'one\n\n# h\n', 'a');
  const CUT_SQUASH = `two  \n\n\n\nthree\n# c\n${CUT}below\n`;
  const OWN = `\n\nmine  \n# c\n\n\n\nend\n${CUT}below\n\n\n`;

  describe.each([
    { label: 'a plain squash', lines: [BASE, line('squash', 'two\n', 'b')] },
    { label: 'a squash with a cut line', lines: [BASE, line('squash', CUT_SQUASH, 'b'), NEXT] },
    { label: 'a squash with its own text', lines: [BASE, line('squash', 'two\n', 'b', OWN), NEXT] },
    {
      label: 'a continued clash of the last squash',
      lines: [BASE, line('squash', CUT_SQUASH, CLASH), NEXT],
      resume: 'continue',
    },
    {
      label: 'a continued clash of a squash before another',
      lines: [BASE, line('squash', 'two\n', CLASH), line('squash', 'three\n', 'c')],
      resume: 'continue',
    },
    {
      label: 'a continued clash of a fixup after a squash',
      lines: [BASE, line('squash', CUT_SQUASH, 'b'), line('fixup', 'three\n', CLASH), NEXT],
      resume: 'continue',
    },
    {
      label: 'a continued clash of a fixup alone',
      lines: [BASE, line('fixup', 'two\n', CLASH), NEXT],
      resume: 'continue',
    },
    {
      label: 'a skipped squash after a squash',
      lines: [BASE, line('squash', CUT_SQUASH, 'b'), line('squash', 'three\n', CLASH), NEXT],
      resume: 'skip',
    },
    {
      label: 'a skipped squash after a squash and a fixup',
      lines: [
        BASE,
        line('squash', CUT_SQUASH, 'b'),
        line('fixup', 'three\n', 'c'),
        line('squash', 'four\n', CLASH),
        NEXT,
      ],
      resume: 'skip',
    },
    {
      label: 'a skipped squash after a fixup',
      lines: [BASE, line('fixup', 'two\n', 'b'), line('squash', 'three\n', CLASH), NEXT],
      resume: 'skip',
    },
  ] as const)('Given a group with $label', ({ lines, ...rest }) => {
    describe('When both tools rebase it', () => {
      it.each(MODES)('Then %s cleans its message as git does', async (mode) => {
        // Arrange
        const sut = rebaseBoth;

        // Act
        const result = await sut(
          cleanupConfig(mode),
          lines,
          'resume' in rest ? rest.resume : undefined,
        );

        // Assert
        expect(result).toEqual({ peerExit: 0, refusal: undefined });
        expect(outcomeOf(pair.ours)).toEqual(outcomeOf(pair.peer));
      });
    });
  });

  describe('Given core.commentChar `;` and commit.cleanup scissors', () => {
    describe('When the text of the last squash holds a cut line', () => {
      it.each([
        ['`;`', `keep\n${SEMICOLON_CUT}below\n`, 'keep\n'],
        ['`#`', `keep\n${CUT}below\n`, `keep\n${CUT}below\n`],
      ])('Then only one that opens with the comment string cuts, here %s', async (_, own, kept) => {
        // Arrange
        const config = `[core]\n\tcommentChar = ";"\n${cleanupConfig('scissors')}`;
        const sut = rebaseBoth;

        // Act
        const result = await sut(config, [BASE, line('squash', 'two\n', 'b', own)]);

        // Assert
        expect(result).toEqual({ peerExit: 0, refusal: undefined });
        expect(rawMessages(pair.peer)).toEqual([kept]);
        expect(outcomeOf(pair.ours)).toEqual(outcomeOf(pair.peer));
      });
    });
  });

  describe('Given commit.cleanup scissors and a text that opens with the cut line', () => {
    describe('When the last squash takes it', () => {
      it('Then the empty message is refused as git refuses it', async () => {
        // Arrange
        const sut = rebaseBoth;

        // Act
        const result = await sut(cleanupConfig('scissors'), [
          BASE,
          line('squash', 'two\n', 'b', `${CUT}below\n`),
        ]);

        // Assert
        expect(result).toEqual({ peerExit: 1, refusal: 'EMPTY_COMMIT_MESSAGE' });
        expect(outcomeOf(pair.ours)).toEqual(outcomeOf(pair.peer));
      });
    });
  });
});
