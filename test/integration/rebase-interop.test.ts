/**
 * Cross-tool rebase interop. Pins tsgit's `repo.rebase` against real `git rebase`
 * (the merge backend):
 *   - clean rebase: resulting tree + preserved author + single-parent parity;
 *   - bidirectional resume — a tsgit-started rebase finished by `git rebase
 *     --continue`, and a git-started rebase finished by `repo.rebase.continue` —
 *     the proof of a byte-faithful, cross-tool-resumable `.git/rebase-merge/`;
 *   - abort reflog parity (HEAD `rebase (abort): returning to …`; branch untouched);
 *   - drop-set parity (both tools drop the same cherry-pick-equivalent commit).
 *
 * Commit OIDs embed the committer timestamp, so equivalence is asserted via the
 * host-independent tree readback (`git write-tree`) plus the preserved author
 * line, not raw oids. The source author date is pinned on both sides.
 *
 * @writes
 *   surface: rebase
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 *
 * @proves
 *   surface:        rebase, rebase.continue, rebase.abort
 *   bucket:         cross-tool-interop
 *   unique:         a rebase either tool starts is resumable by the other, and both drop the same already-upstream commit
 *   interopSurface: rebaseMerge, reflog
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import type { ObjectId } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import {
  findObjectWithPrefix,
  GIT_AVAILABLE,
  git,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  topReflogSubject,
  tryRunGit,
  tryRunGitWithExit,
  writeTreeOf,
} from './interop-helpers.js';
import {
  buildTwins,
  entryIn,
  IDENTITY_CONFIG,
  MARKING_DRIVER,
  modeOnlyHistory,
  modeOnlySides,
  onDisk,
  POSIX,
  stagesOf,
  TEXTS,
  type TwinRuns,
  twinState,
  withRest,
} from './merge-twin-fixtures.js';
import { mutateMidxOrThrow } from './midx-fixture-helpers.js';
import { withFixedClock } from './no-commit-state-fixtures.js';
import { outcomeOfGitStderr } from './occupant-displacement-fixtures.js';
import {
  clearHookFlags,
  gitRebaseStep,
  gitRebaseTodo,
  rewriteGroups as groupsOf,
  installHookLog,
  installPostRewriteLog,
  readHookLog,
  setHookFlag,
  truncateHookLog,
} from './rebase-hook-log.js';
import { trackedRepositories } from './repository-lifecycle.js';

const FIXED_DATE = '1700000000 +0000';

/** A multi-pack-index whose signature git and tsgit both refuse to load. */
const flipSignature = (bytes: Buffer): Buffer => {
  bytes[3] = (bytes[3] ?? 0) ^ 0x01;
  return bytes;
};

const configGit = (dir: string): void => {
  git(dir, 'config', 'user.name', 'Ada');
  git(dir, 'config', 'user.email', 'ada@example.com');
};

const writeWork = (dir: string, rel: string, content: string): void => {
  writeFileSync(path.join(dir, rel), content);
};

const gitCommit = (dir: string, message: string): void => {
  runGit(['-C', dir, 'commit', '-q', '-m', message, '--author', 'Ada <ada@example.com>'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
};

const headAuthor = (dir: string): string =>
  git(dir, 'cat-file', 'commit', 'HEAD')
    .split('\n')
    .find((l) => l.startsWith('author ')) ?? '';

const headParents = (dir: string): number =>
  git(dir, 'cat-file', 'commit', 'HEAD')
    .split('\n')
    .filter((l) => l.startsWith('parent ')).length;

const headHasBlob = (dir: string, rel: string): boolean =>
  git(dir, 'cat-file', '-t', git(dir, 'rev-parse', `HEAD:${rel}`).trim()).trim() === 'blob';

const commitCount = (dir: string): number => Number(git(dir, 'rev-list', '--count', 'HEAD').trim());

describe.skipIf(!GIT_AVAILABLE)('rebase interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('rebase');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given a topic diverged from an advanced main, When the topic is rebased onto main', () => {
    it('Then a clean rebase matches git: resulting tree, preserved author, single parent', async () => {
      // Arrange — identical history in both repos
      buildClean(pair.peer);
      buildClean(pair.ours);
      git(pair.peer, 'rebase', 'main');
      const repo = await openRepository({ cwd: pair.ours });

      // Act
      const result = await repo.rebase.run({ upstream: 'main' });
      await repo.dispose();

      // Assert
      expect(result.kind).toBe('rebased');
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      expect(headAuthor(pair.ours)).toBe(headAuthor(pair.peer));
      expect(headParents(pair.ours)).toBe(1);
      expect(headParents(pair.peer)).toBe(1);
    });
  });

  describe('Given a tsgit-started rebase that conflicts, When the conflict is resolved and handed to git rebase --continue', () => {
    it('Then git rebase --continue finishes it (tsgit rebase-merge state is git-readable)', async () => {
      // Arrange — tsgit hits the conflict and persists `.git/rebase-merge/`
      const dir = pair.ours;
      buildConflict(dir);
      const repo = await openRepository({ cwd: dir });
      const stop = await repo.rebase.run({ upstream: 'main' });
      expect(stop.kind).toBe('conflict');
      await repo.dispose();

      // Resolve, then hand the rebase off to real git
      await writeFile(path.join(dir, 'f.txt'), 'l1\nRESOLVED\n');
      git(dir, 'add', 'f.txt');

      // Act
      runGit(['-C', dir, '-c', 'core.editor=true', 'rebase', '--continue']);

      // Assert — git committed the resolution; a.txt (the clean pick) survived
      expect(headHasBlob(dir, 'a.txt')).toBe(true);
      expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('topic');
    });
  });

  describe('Given a git-started rebase that conflicts, When the conflict is resolved and handed to repo.rebase.continue', () => {
    it('Then repo.rebase.continue finishes it (tsgit reads git rebase-merge state)', async () => {
      // Arrange — git starts the rebase and stops on the conflict
      const dir = pair.ours;
      buildConflict(dir);
      tryRunGit(['-C', dir, '-c', 'core.editor=true', 'rebase', 'main']);

      // Resolve, then hand the git-written rebase-merge off to tsgit
      await writeFile(path.join(dir, 'f.txt'), 'l1\nRESOLVED\n');
      git(dir, 'add', 'f.txt');
      const repo = await openRepository({ cwd: dir });

      // Act
      const done = await repo.rebase.continue();
      await repo.dispose();

      // Assert
      expect(done.kind).toBe('rebased');
      expect(headHasBlob(dir, 'a.txt')).toBe(true);
    });
  });

  describe('Given a rebase stopped on a conflict, When the resolution is committed by hand and the rebase continued', () => {
    it('Then tsgit keeps the hand-made commit like git, adding none of its own', async () => {
      // Arrange
      buildConflict(pair.peer);
      buildConflict(pair.ours);
      tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', 'main']);
      writeWork(pair.peer, 'f.txt', 'l1\nRESOLVED\n');
      git(pair.peer, 'add', 'f.txt');
      gitCommit(pair.peer, 'manual');
      runGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue']);
      const repo = await openRepository({ cwd: pair.ours });
      await repo.rebase.run({ upstream: 'main' });
      writeWork(pair.ours, 'f.txt', 'l1\nRESOLVED\n');
      git(pair.ours, 'add', 'f.txt');
      await repo.commit({ message: 'manual' });

      // Act
      const result = await repo.rebase.continue();
      await repo.dispose();

      // Assert
      expect(result).toEqual({ kind: 'rebased', commits: [] });
      const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'main..topic');
      expect(subjects(pair.ours)).toBe(subjects(pair.peer));
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      expect(git(pair.ours, 'symbolic-ref', 'HEAD').trim()).toBe('refs/heads/topic');
    });
  });

  describe('Given commit.cleanup scissors and a rebase that conflicts', () => {
    const open = trackedRepositories();
    const CUT_LINE = '# ------------------------ >8 ------------------------\n';

    const buildBoth = (): void => {
      for (const dir of [pair.peer, pair.ours]) {
        buildConflict(dir);
        git(dir, 'config', 'commit.cleanup', 'scissors');
      }
    };
    const stopTexts = (dir: string) => ({
      mergeMsg: readFileSync(path.join(dir, '.git', 'MERGE_MSG'), 'utf8'),
      message: readFileSync(path.join(dir, '.git', 'rebase-merge', 'message'), 'utf8'),
    });

    describe.each([
      { label: 'a plain rebase', flags: [], picked: [] },
      { label: 'an interactive rebase', flags: ['-i'], picked: ['topic~1', 'topic'] },
    ])('When both tools stop $label', ({ flags, picked }) => {
      it('Then MERGE_MSG and rebase-merge/message are the same', async () => {
        // Arrange
        buildBoth();
        const interactive = picked.map((rev) => ({
          action: 'pick' as const,
          oid: oidAt(pair.ours, rev) as ObjectId,
        }));
        const repo = await open({ cwd: pair.ours });
        const sut = repo.rebase.run;

        // Act
        tryRunGit(['-C', pair.peer, 'rebase', ...flags, 'main'], {
          env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: 'true' },
        });
        await sut(
          interactive.length > 0 ? { upstream: 'main', interactive } : { upstream: 'main' },
        );

        // Assert
        const expected = stopTexts(pair.peer);
        expect(expected.mergeMsg).toContain(CUT_LINE);
        expect(expected.message).toContain(CUT_LINE);
        expect(stopTexts(pair.ours)).toEqual(expected);
      });
    });
  });

  describe('Given a topic whose messages hold comment lines', () => {
    const open = trackedRepositories();
    type GroupAction = 'pick' | 'squash' | 'fixup';

    const COMMENTED = ['one\n\n# h\n; semi\n', 'two\n', 'three\n'];
    const PLAIN = ['one\n\nbody\n', 'two\n', 'three\n'];
    const SEMICOLON_STRIP = '[core]\n\tcommentChar = ";"\n[commit]\n\tcleanup = strip\n';

    /** One commit per message on `topic`, each adding its own file; the file `clash` is main's too. */
    const buildMessages = (
      dir: string,
      messages: ReadonlyArray<string>,
      files: ReadonlyArray<string>,
    ): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'base', 'base\n');
      git(dir, 'add', '.');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'topic');
      messages.forEach((message, index) => {
        writeWork(dir, files[index] as string, 'topic\n');
        git(dir, 'add', '.');
        const file = path.join(dir, '.git', 'raw-message');
        writeFileSync(file, message);
        runGit(['-C', dir, 'commit', '-q', '--cleanup=verbatim', '-F', file], {
          env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
        });
      });
      git(dir, 'checkout', '-q', 'main');
      writeWork(dir, 'clash', 'main\n');
      git(dir, 'add', '.');
      gitCommit(dir, 'advance');
      git(dir, 'checkout', '-q', 'topic');
    };

    const rebaseBoth = async (
      config: string,
      messages: ReadonlyArray<string>,
      actions: ReadonlyArray<GroupAction>,
      files: ReadonlyArray<string> = ['a', 'b', 'c'],
    ) => {
      for (const dir of [pair.peer, pair.ours]) {
        buildMessages(dir, messages, files);
        appendFileSync(path.join(dir, '.git', 'config'), config);
      }
      const oids = actions.map((_, index) => oidAt(pair.ours, `topic~${2 - index}`) as ObjectId);
      const lines = actions.map((action, index) => `${action} ${oids[index]}`);
      const todo = path.join(pair.peer, '.git', 'raw-todo');
      writeFileSync(todo, `${lines.join('\n')}\n`);
      const peer = tryRunGitWithExit(['-C', pair.peer, 'rebase', '-i', 'main'], {
        env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: `cp '${todo}'`, GIT_EDITOR: 'true' },
      });
      const repo = await open({ cwd: pair.ours });
      const result = await repo.rebase.run({
        upstream: 'main',
        interactive: actions.map((action, index) => ({ action, oid: oids[index] as ObjectId })),
      });
      return { peerExit: peer.exitCode, kind: result.kind };
    };

    const messageOf = (dir: string): string => {
      const raw = git(dir, 'cat-file', 'commit', 'HEAD');
      return raw.slice(raw.indexOf('\n\n') + 2);
    };
    /** Every commit HEAD went through, with the line that logged it. */
    const headLog = (dir: string): string =>
      git(dir, 'log', '-g', '--format=%gs%x01%B%x02', 'HEAD');
    const GROUPS: ReadonlyArray<ReadonlyArray<GroupAction>> = [
      ['pick', 'fixup', 'fixup'],
      ['pick', 'squash', 'squash'],
      ['pick', 'fixup', 'squash'],
    ];

    describe.each([
      { words: ['strip', 'bogus'] },
      { words: ['strip', '""'] },
      { words: ['bogus', 'strip'] },
    ])('Given commit.cleanup entries $words', ({ words }) => {
      describe('When both tools rebase it as picks', () => {
        it('Then the last mode git knows cleans every message', async () => {
          // Arrange
          const config = `[commit]\n${words.map((word) => `\tcleanup = ${word}\n`).join('')}`;
          const sut = rebaseBoth;

          // Act
          const result = await sut(config, COMMENTED, ['pick', 'pick', 'pick']);

          // Assert
          expect(result).toEqual({ peerExit: 0, kind: 'rebased' });
          expect(headLog(pair.peer)).toContain('one\n\n; semi\n');
          expect(headLog(pair.ours)).toBe(headLog(pair.peer));
        });
      });
    });

    describe.each(GROUPS)(
      'Given core.commentChar `;`, strip and the group %s %s %s',
      (...group) => {
        describe('When both tools rebase it', () => {
          it('Then no line of the template stays in a commit or in the reflog', async () => {
            // Arrange
            const sut = rebaseBoth;

            // Act
            const result = await sut(SEMICOLON_STRIP, PLAIN, group);

            // Assert
            expect(result).toEqual({ peerExit: 0, kind: 'rebased' });
            expect(headLog(pair.ours)).toBe(headLog(pair.peer));
          });
        });
      },
    );

    describe.each([
      ['pick', 'fixup', 'fixup'],
      ['pick', 'squash', 'fixup'],
    ] as const)(
      'Given core.commentChar `;`, strip and a group %s %s whose next %s conflicts',
      (...group) => {
        describe('When both tools stop on it', () => {
          it('Then HEAD holds the message git leaves there', async () => {
            // Arrange
            const sut = rebaseBoth;

            // Act
            const result = await sut(SEMICOLON_STRIP, PLAIN, group, ['a', 'b', 'clash']);

            // Assert
            expect(result).toEqual({ peerExit: 1, kind: 'conflict' });
            expect(headLog(pair.ours)).toBe(headLog(pair.peer));
          });
        });
      },
    );

    describe('Given core.commentChar `;`, strip and a group of fixups only', () => {
      describe('When both tools rebase it', () => {
        it('Then the last commit loses the `;` line and keeps the `#` line', async () => {
          // Arrange
          const sut = rebaseBoth;

          // Act
          const result = await sut(SEMICOLON_STRIP, COMMENTED, ['pick', 'fixup', 'fixup']);

          // Assert
          expect(result).toEqual({ peerExit: 0, kind: 'rebased' });
          expect(messageOf(pair.peer)).toBe('one\n\n# h\n');
          expect(messageOf(pair.ours)).toBe(messageOf(pair.peer));
        });
      });
    });
  });

  describe('Given a rebase aborted mid-conflict, When both tools abort', () => {
    it('Then tsgit and git write the same faithful abort reflog, branch untouched', async () => {
      // Arrange — identical conflict in both; run each to the stop.
      buildConflict(pair.peer);
      buildConflict(pair.ours);
      const branchTop = topReflogSubject(pair.peer, 'refs/heads/topic');
      tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', 'main']);
      const repo = await openRepository({ cwd: pair.ours });
      const stop = await repo.rebase.run({ upstream: 'main' });
      expect(stop.kind).toBe('conflict');

      // Act — abort on both tools
      runGit(['-C', pair.peer, 'rebase', '--abort']);
      await repo.rebase.abort();
      await repo.dispose();

      // Assert — HEAD records `rebase (abort): returning to refs/heads/topic`;
      // the branch never moved during the detached replay, so its reflog is unchanged.
      const peerHead = topReflogSubject(pair.peer, 'HEAD');
      expect(peerHead).toBe('rebase (abort): returning to refs/heads/topic');
      expect(topReflogSubject(pair.ours, 'HEAD')).toBe(peerHead);
      expect(topReflogSubject(pair.peer, 'refs/heads/topic')).toBe(branchTop);
      expect(topReflogSubject(pair.ours, 'refs/heads/topic')).toBe(branchTop);
    });
  });

  describe('Given a topic commit already present upstream, When the topic is rebased onto main', () => {
    it('Then tsgit and git drop the identical cherry-pick-equivalent commit', async () => {
      // Arrange — identical history where `dup` is patch-equivalent to a main commit
      buildCherryEquivalent(pair.peer);
      buildCherryEquivalent(pair.ours);
      git(pair.peer, 'rebase', 'main');
      const repo = await openRepository({ cwd: pair.ours });

      // Act
      const result = await repo.rebase.run({ upstream: 'main' });
      await repo.dispose();

      // Assert — both drop `dup`, leaving the same commit count and tree
      expect(result.kind).toBe('rebased');
      expect(commitCount(pair.ours)).toBe(commitCount(pair.peer));
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
    });
  });

  describe('Given a merge on main of a side branch forked at the base, When main is rebased onto the base', () => {
    it('Then tsgit, like git, replays the non-linear history rather than calling it up to date', async () => {
      // Arrange — identical history in both repos
      buildMergedSide(pair.peer);
      buildMergedSide(pair.ours);
      git(pair.peer, 'rebase', 'base');
      const repo = await openRepository({ cwd: pair.ours });

      // Act
      const result = await repo.rebase.run({ upstream: 'base' });
      await repo.dispose();

      // Assert
      expect(result.kind).toBe('rebased');
      expect(commitCount(pair.ours)).toBe(commitCount(pair.peer));
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      expect(headParents(pair.ours)).toBe(headParents(pair.peer));
    });
  });

  describe('Given two unrelated histories (no common ancestor), When the feature branch is rebased onto main', () => {
    it('Then tsgit matches git: same resulting tree, commit count, single-parent tip', async () => {
      // Arrange — identical orphan-branch history in both repos
      buildUnrelated(pair.peer);
      buildUnrelated(pair.ours);
      git(pair.peer, 'rebase', 'main');
      const repo = await openRepository({ cwd: pair.ours });

      // Act
      const result = await repo.rebase.run({ upstream: 'main' });
      await repo.dispose();

      // Assert — the whole feature branch replays onto main, identically to git
      expect(result.kind).toBe('rebased');
      expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
      expect(commitCount(pair.ours)).toBe(commitCount(pair.peer));
      expect(headParents(pair.ours)).toBe(1);
      expect(headParents(pair.peer)).toBe(1);
    });
  });

  describe('Given rebase sides spelt as revisions', () => {
    const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
      try {
        await run();
        return undefined;
      } catch (error) {
        return (error as TsgitError).data;
      }
    };

    describe.each([
      [['HEAD~1'], { upstream: 'HEAD~1' }],
      [['--onto', 'main~1...main', 'HEAD~1'], { upstream: 'HEAD~1', onto: 'main~1...main' }],
      [['@{u}'], { upstream: '@{u}' }],
    ])('When git rebase %j and tsgit rebase it', (args, input) => {
      it('Then both land on the same base with the same reflog', async () => {
        // Arrange
        buildRevisionSides(pair.peer);
        buildRevisionSides(pair.ours);
        tryRunGit(['-C', pair.peer, 'rebase', ...args]);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.rebase.run(input);
        await repo.dispose();

        // Assert
        expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
        expect(git(pair.ours, 'rev-parse', 'HEAD~1')).toBe(git(pair.peer, 'rev-parse', 'HEAD~1'));
        expect(topReflogSubject(pair.ours, 'HEAD')).toBe(topReflogSubject(pair.peer, 'HEAD'));
      });
    });

    describe.each([
      [['absent'], { upstream: 'absent' }, "invalid upstream 'absent'", 'invalid-upstream'],
      [
        ['HEAD^{tree}'],
        { upstream: 'HEAD^{tree}' },
        "invalid upstream 'HEAD^{tree}'",
        'invalid-upstream',
      ],
      [
        ['--onto', 'absent', 'HEAD~1'],
        { upstream: 'HEAD~1', onto: 'absent' },
        "Does not point to a valid commit 'absent'",
        'invalid-onto',
      ],
      [
        ['--onto', 'absent...main', 'HEAD~1'],
        { upstream: 'HEAD~1', onto: 'absent...main' },
        "'absent...main': need exactly one merge base",
        'onto-merge-base-not-unique',
      ],
    ])('When git rebase %j and tsgit rebase it', (args, input, message, reason) => {
      it('Then both refuse it', async () => {
        // Arrange
        buildRevisionSides(pair.peer);
        buildRevisionSides(pair.ours);
        const refused = tryRunGitWithExit(['-C', pair.peer, 'rebase', ...args]);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const result = await refusalOf(() => repo.rebase.run(input));
        await repo.dispose();

        // Assert
        expect(refused.stderr).toContain(`fatal: ${message}`);
        expect(result).toMatchObject({ code: 'REBASE_REVISION_INVALID', reason });
      });
    });
  });
});

// ── git-CLI scenario builders ───────────────────────────────────────────────

/** base; topic adds t1, t2; main advances with m1. HEAD left on topic. */
function buildClean(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'base.txt', 'base\n');
  git(dir, 'add', 'base.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'topic');
  writeWork(dir, 't1.txt', 't1\n');
  git(dir, 'add', 't1.txt');
  gitCommit(dir, 't1 subject');
  writeWork(dir, 't2.txt', 't2\n');
  git(dir, 'add', 't2.txt');
  gitCommit(dir, 't2 subject');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'm1.txt', 'm1\n');
  git(dir, 'add', 'm1.txt');
  gitCommit(dir, 'm1');
  git(dir, 'checkout', '-q', 'topic');
}

/** topic: t1 adds a.txt (clean), t2 edits f.txt; main edits f.txt conflictingly. */
function buildConflict(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'f.txt', 'l1\nl2\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'topic');
  writeWork(dir, 'a.txt', 'a\n');
  git(dir, 'add', 'a.txt');
  gitCommit(dir, 't1 clean');
  writeWork(dir, 'f.txt', 'l1\nTOPIC\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 't2 conflict');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'f.txt', 'l1\nMAIN\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'm1 conflict');
  git(dir, 'checkout', '-q', 'topic');
}

/** topic: `dup` edits f a->b then t2 adds t.txt; main applies the same a->b then b->c. */
function buildCherryEquivalent(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'f.txt', 'a\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'base');
  git(dir, 'checkout', '-q', '-b', 'topic');
  writeWork(dir, 'f.txt', 'b\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'dup');
  writeWork(dir, 't.txt', 't\n');
  git(dir, 'add', 't.txt');
  gitCommit(dir, 't2');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'f.txt', 'b\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'dup on main');
  writeWork(dir, 'f.txt', 'c\n');
  git(dir, 'add', 'f.txt');
  gitCommit(dir, 'm2 diverge');
  git(dir, 'checkout', '-q', 'topic');
}

/** main: base, m1; an ORPHAN feature: f0, f1 — no merge-base with main. HEAD on feature. */
function buildUnrelated(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'base.txt', 'base\n');
  git(dir, 'add', 'base.txt');
  gitCommit(dir, 'base');
  writeWork(dir, 'm1.txt', 'm1\n');
  git(dir, 'add', 'm1.txt');
  gitCommit(dir, 'm1');
  git(dir, 'checkout', '-q', '--orphan', 'feature');
  git(dir, 'rm', '-rf', '.');
  writeWork(dir, 'f0.txt', 'f0\n');
  git(dir, 'add', 'f0.txt');
  gitCommit(dir, 'feature root');
  writeWork(dir, 'f1.txt', 'f1\n');
  git(dir, 'add', 'f1.txt');
  gitCommit(dir, 'feature one');
}

/** base (branch `base`); side adds s.txt; main adds m1.txt, then merges side. HEAD on main. */
function buildMergedSide(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'base.txt', 'base\n');
  git(dir, 'add', 'base.txt');
  gitCommit(dir, 'base');
  git(dir, 'branch', 'base');
  git(dir, 'checkout', '-q', '-b', 'side');
  writeWork(dir, 's.txt', 's\n');
  git(dir, 'add', 's.txt');
  gitCommit(dir, 'side');
  git(dir, 'checkout', '-q', 'main');
  writeWork(dir, 'm1.txt', 'm1\n');
  git(dir, 'add', 'm1.txt');
  gitCommit(dir, 'm1');
  runGit(['-C', dir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
}

// ── interactive (`rebase -i`) ───────────────────────────────────────────────

/** base; c1, c2, c3 each adding an independent file. HEAD on main. */
function buildInteractiveLinear(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  writeWork(dir, 'base.txt', 'base\n');
  git(dir, 'add', 'base.txt');
  gitCommit(dir, 'base');
  for (const n of ['1', '2', '3']) {
    writeWork(dir, `${n}.txt`, `${n}\n`);
    git(dir, 'add', `${n}.txt`);
    gitCommit(dir, `c${n} subject`);
  }
}

/** Run git's interactive rebase with a scripted todo edit (and optional message editor). */
const gitRebaseInteractive = (dir: string, perlTodo: string, editor = 'true'): void => {
  runGit(['-C', dir, 'rebase', '-i', 'HEAD~3'], {
    env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: `perl -i -pe '${perlTodo}'`, GIT_EDITOR: editor },
  });
};

const oidAt = (dir: string, rev: string): string => git(dir, 'rev-parse', rev).trim();

/** The stop's `stopped-sha` and `REBASE_HEAD`, as written. */
const stopMarkers = (dir: string): string =>
  readFileSync(path.join(dir, '.git', 'rebase-merge', 'stopped-sha'), 'utf8') +
  readFileSync(path.join(dir, '.git', 'REBASE_HEAD'), 'utf8');

describe.skipIf(!GIT_AVAILABLE)('rebase interactive interop', () => {
  let pair: PeerPair;
  beforeEach(async () => {
    pair = await makePeerPair('rebase-i');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  describe('Given a linear history rebased interactively', () => {
    const REBASE_TODO_MATRIX: ReadonlyArray<{
      label: string;
      action: 'drop' | 'squash' | 'fixup';
      target: 'c2' | 'c3';
    }> = [
      { label: 'dropping a commit', action: 'drop', target: 'c2' },
      { label: 'squashing a commit', action: 'squash', target: 'c3' },
      { label: 'fixing up a commit', action: 'fixup', target: 'c3' },
    ];

    describe('When the interactive todo drops, squashes, or fixes up a commit', () => {
      it.each(REBASE_TODO_MATRIX)(
        'Then $label matches git: resulting tree + commit count',
        async ({ action, target }) => {
          // Arrange — identical history; git applies the scripted todo action
          buildInteractiveLinear(pair.peer);
          buildInteractiveLinear(pair.ours);
          gitRebaseInteractive(pair.peer, `s/^pick (.*${target} subject)/${action} $1/`);
          const base = oidAt(pair.ours, 'HEAD~3');
          const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(pair.ours, r));
          const repo = await openRepository({ cwd: pair.ours });
          const todo =
            target === 'c2'
              ? [
                  { action: 'pick' as const, oid: c1 as string },
                  { action, oid: c2 as string },
                  { action: 'pick' as const, oid: c3 as string },
                ]
              : [
                  { action: 'pick' as const, oid: c1 as string },
                  { action: 'pick' as const, oid: c2 as string },
                  { action, oid: c3 as string },
                ];

          // Act
          const result = await repo.rebase.run({ upstream: base, interactive: todo });
          await repo.dispose();

          // Assert
          expect(result.kind).toBe('rebased');
          expect(writeTreeOf(pair.ours)).toBe(writeTreeOf(pair.peer));
          expect(commitCount(pair.ours)).toBe(commitCount(pair.peer));
        },
      );
    });

    describe.each([
      ['reword', 'X', 'HEAD~1'],
      ['fixup', 'Y', 'HEAD'],
    ] as const)(
      'When the todo %ss %s over a commit carrying extra headers',
      (action, target, carrier) => {
        it('Then the amended commit keeps the same extra headers as git', async () => {
          // Arrange
          buildHeadered(pair.peer);
          buildHeadered(pair.ours);
          runGit(['-C', pair.peer, 'rebase', '-i', 'HEAD~2'], {
            env: {
              ...runGitEnv(),
              GIT_SEQUENCE_EDITOR: `perl -i -pe 's/^pick (.*${target} subject)/${action} $1/'`,
              GIT_EDITOR: "perl -i -pe 's/X subject/reworded/'",
            },
          });
          const x = oidAt(pair.ours, 'HEAD~1');
          const y = oidAt(pair.ours, 'HEAD');
          const repo = await openRepository({ cwd: pair.ours });
          const first =
            action === 'reword'
              ? { action, oid: x, message: 'reworded' }
              : { action: 'pick' as const, oid: x };
          const second =
            action === 'fixup' ? { action, oid: y } : { action: 'pick' as const, oid: y };

          // Act
          await repo.rebase.run({
            upstream: oidAt(pair.ours, 'HEAD~2'),
            interactive: [first, second],
          });
          await repo.dispose();

          // Assert
          expect(extraHeaderLines(pair.ours, carrier)).toBe(extraHeaderLines(pair.peer, carrier));
          expect(extraHeaderLines(pair.peer, carrier)).toContain('x-custom hello');
        });
      },
    );

    describe('When the todo drops c1 and stops to edit c2', () => {
      it('Then both name the picked commit in stopped-sha and REBASE_HEAD', async () => {
        // Arrange
        buildInteractiveLinear(pair.peer);
        buildInteractiveLinear(pair.ours);
        gitRebaseInteractive(
          pair.peer,
          's/^pick (.*c1 subject)/drop $1/; s/^pick (.*c2 subject)/edit $1/',
        );
        const base = oidAt(pair.ours, 'HEAD~3');
        const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(pair.ours, r));
        // Commit on git's second, so a run straddling a second boundary still compares oids.
        const committedAt = Number(git(pair.peer, 'log', '-1', '--format=%ct', 'HEAD').trim());
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(committedAt * 1000);
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.rebase.run;

        // Act
        await sut({
          upstream: base,
          interactive: [
            { action: 'drop', oid: c1 as string },
            { action: 'edit', oid: c2 as string },
            { action: 'pick', oid: c3 as string },
          ],
        });
        await repo.dispose();
        vi.useRealTimers();

        // Assert
        const result = stopMarkers(pair.ours);
        expect(result).toBe(stopMarkers(pair.peer));
        expect(oidAt(pair.ours, 'HEAD')).toBe(oidAt(pair.peer, 'HEAD'));
      });
    });

    describe('When the rebase stops to edit c1 and is then skipped', () => {
      it('Then both keep c1 and replay the rest on top of it', async () => {
        // Arrange
        buildInteractiveLinear(pair.peer);
        buildInteractiveLinear(pair.ours);
        gitRebaseInteractive(pair.peer, 's/^pick (.*c1 subject)/edit $1/');
        git(pair.peer, 'rebase', '--skip');
        const base = oidAt(pair.ours, 'HEAD~3');
        const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(pair.ours, r));
        const repo = await openRepository({ cwd: pair.ours });
        await repo.rebase.run({
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 as string },
            { action: 'pick', oid: c2 as string },
            { action: 'pick', oid: c3 as string },
          ],
        });
        const sut = repo.rebase.skip;

        // Act
        const result = await sut();
        await repo.dispose();

        // Assert
        expect(result.kind).toBe('rebased');
        expect(oidAt(pair.ours, 'main')).toBe(oidAt(pair.peer, 'main'));
        expect(commitCount(pair.ours)).toBe(commitCount(pair.peer));
      });
    });

    describe('When the edit stop has a tracked file changed but not staged', () => {
      it('Then both refuse to continue and keep the stop', async () => {
        // Arrange
        buildInteractiveLinear(pair.peer);
        buildInteractiveLinear(pair.ours);
        gitRebaseInteractive(pair.peer, 's/^pick (.*c1 subject)/edit $1/');
        const base = oidAt(pair.ours, 'HEAD~3');
        const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(pair.ours, r));
        const repo = await openRepository({ cwd: pair.ours });
        await repo.rebase.run({
          upstream: base,
          interactive: [
            { action: 'edit', oid: c1 as string },
            { action: 'pick', oid: c2 as string },
            { action: 'pick', oid: c3 as string },
          ],
        });
        writeWork(pair.peer, '1.txt', 'changed\n');
        writeWork(pair.ours, '1.txt', 'changed\n');
        const sut = repo.rebase.continue;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'rebase', '--continue']);
        const result = await sut().catch((error: unknown) => error);
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect((result as TsgitError).data).toMatchObject({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['1.txt'],
        });
        expect(oidAt(pair.ours, 'HEAD')).toBe(oidAt(pair.peer, 'HEAD'));
        expect(stopMarkers(pair.ours)).toBe(stopMarkers(pair.peer));
      });
    });

    describe('When the interactive todo is an all-pick no-op', () => {
      it('Then an all-pick edit is a byte-identical no-op (HEAD oid unchanged)', async () => {
        // Arrange — both repos identical; git rebases -i with no edits
        buildInteractiveLinear(pair.peer);
        buildInteractiveLinear(pair.ours);
        const before = oidAt(pair.ours, 'HEAD');
        gitRebaseInteractive(pair.peer, 's/^x//'); // no-op edit
        const base = oidAt(pair.ours, 'HEAD~3');
        const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(pair.ours, r));
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.rebase.run({
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 as string },
            { action: 'pick', oid: c2 as string },
            { action: 'pick', oid: c3 as string },
          ],
        });
        await repo.dispose();

        // Assert — HEAD unchanged on tsgit, and equal to git's (identical history)
        expect(oidAt(pair.ours, 'HEAD')).toBe(before);
        expect(oidAt(pair.ours, 'HEAD')).toBe(oidAt(pair.peer, 'HEAD'));
      });
    });
  });

  describe('Given an `edit` stop', () => {
    describe('When a tsgit-started rebase stops at `edit` and git finishes it', () => {
      it('Then a tsgit edit stop is finished by git rebase --continue', async () => {
        // Arrange — tsgit stops at `edit c2`
        const dir = pair.ours;
        buildInteractiveLinear(dir);
        const base = oidAt(dir, 'HEAD~3');
        const [c1, c2, c3] = ['HEAD~2', 'HEAD~1', 'HEAD'].map((r) => oidAt(dir, r));
        const repo = await openRepository({ cwd: dir });
        const stop = await repo.rebase.run({
          upstream: base,
          interactive: [
            { action: 'pick', oid: c1 as string },
            { action: 'edit', oid: c2 as string },
            { action: 'pick', oid: c3 as string },
          ],
        });
        expect(stop.kind).toBe('stopped');
        await repo.dispose();

        // Act — hand the edit stop to real git
        runGit(['-C', dir, '-c', 'core.editor=true', 'rebase', '--continue']);

        // Assert — git finished onto main with all three files
        expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
        expect(commitCount(dir)).toBe(4); // base + c1 + c2 + c3
      });
    });

    describe('When a git-started rebase stops at `edit` and tsgit finishes it', () => {
      it('Then a git edit stop is finished by repo.rebase.continue', async () => {
        // Arrange — git stops at `edit c2`
        const dir = pair.ours;
        buildInteractiveLinear(dir);
        tryRunGit(['-C', dir, 'rebase', '-i', 'HEAD~3'], {
          env: {
            ...runGitEnv(),
            GIT_SEQUENCE_EDITOR: "perl -i -pe 's/^pick (.*c2 subject)/edit $1/'",
            GIT_EDITOR: 'true',
          },
        });
        const repo = await openRepository({ cwd: dir });

        // Act — tsgit reads git's `amend` state and finishes
        const done = await repo.rebase.continue();
        await repo.dispose();

        // Assert
        expect(done.kind).toBe('rebased');
        expect(commitCount(dir)).toBe(4);
      });
    });
  });

  describe('Given a topic whose conflicting commit is followed by a commit main already has', () => {
    /** base f; main U sets f and adds g; topic W sets f, E adds g as main does, Y adds h. HEAD on topic. */
    const buildEmptiedTopic = (dir: string): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'f.txt', 'base\n');
      git(dir, 'add', 'f.txt');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'topic');
      for (const [rel, body, title] of [
        ['f.txt', 'TOPIC\n', 'W'],
        ['g.txt', 'g\n', 'E'],
        ['h.txt', 'h\n', 'Y'],
      ] as const) {
        writeWork(dir, rel, body);
        git(dir, 'add', rel);
        gitCommit(dir, title);
      }
      git(dir, 'checkout', '-q', 'main');
      writeWork(dir, 'f.txt', 'MAIN\n');
      writeWork(dir, 'g.txt', 'g\n');
      git(dir, 'add', 'f.txt', 'g.txt');
      gitCommit(dir, 'U');
      git(dir, 'checkout', '-q', 'topic');
    };
    const listing = (dir: string): ReadonlyArray<string> =>
      readdirSync(path.join(dir, '.git', 'rebase-merge')).sort();
    const POLICY = 'drop_redundant_commits';
    const resolveF = (dir: string): void => {
      writeWork(dir, 'f.txt', 'RESOLVED\n');
      git(dir, 'add', 'f.txt');
    };
    const gitContinue = (dir: string) =>
      tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', '--continue'], {
        env: runGitEnv(),
      });
    const startGit = (dir: string, interactive: boolean, editW = false): void => {
      tryRunGit(['-C', dir, 'rebase', ...(interactive ? ['-i'] : []), 'main'], {
        env: {
          ...runGitEnv(),
          GIT_SEQUENCE_EDITOR: editW ? "perl -i -pe 's/^pick (.* W)$/edit $1/'" : 'true',
          GIT_EDITOR: 'true',
        },
      });
    };
    const startTsgit = async (dir: string, interactive: boolean, editW = false): Promise<void> => {
      const [w, e, y] = ['topic~2', 'topic~1', 'topic'].map((r) => oidAt(dir, r));
      const repo = await openRepository({ cwd: dir });
      await repo.rebase.run({
        upstream: 'main',
        ...(interactive
          ? {
              interactive: [
                { action: editW ? 'edit' : 'pick', oid: w as string },
                { action: 'pick', oid: e as string },
                { action: 'pick', oid: y as string },
              ] as const,
            }
          : {}),
      });
      await repo.dispose();
    };
    const subjectsOf = (dir: string): string => git(dir, 'log', '--format=%s', 'HEAD').trim();

    describe('When a flat rebase stops on the conflict', () => {
      it('Then tsgit writes the files git does, the policy file included and no rewritten-list', async () => {
        // Arrange
        buildEmptiedTopic(pair.peer);
        buildEmptiedTopic(pair.ours);
        startGit(pair.peer, false);

        // Act
        await startTsgit(pair.ours, false);

        // Assert
        expect(listing(pair.peer)).toContain(POLICY);
        expect(listing(pair.peer)).not.toContain('rewritten-list');
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
      });

      it('Then git continuing the tsgit stop drops the emptied commit, as it does its own', async () => {
        // Arrange
        buildEmptiedTopic(pair.peer);
        buildEmptiedTopic(pair.ours);
        startGit(pair.peer, false);
        await startTsgit(pair.ours, false);
        resolveF(pair.peer);
        resolveF(pair.ours);

        // Act
        const ours = gitContinue(pair.ours);
        const peer = gitContinue(pair.peer);

        // Assert
        expect([ours.exitCode, subjectsOf(pair.ours)]).toEqual([0, 'Y\nW\nU\nbase']);
        expect([peer.exitCode, subjectsOf(pair.peer)]).toEqual([0, 'Y\nW\nU\nbase']);
      });
    });

    describe('When an interactive rebase stops on the conflict', () => {
      it('Then tsgit writes the files git does, with neither policy file nor rewritten-list', async () => {
        // Arrange
        buildEmptiedTopic(pair.peer);
        buildEmptiedTopic(pair.ours);
        startGit(pair.peer, true);

        // Act
        await startTsgit(pair.ours, true);

        // Assert
        expect(listing(pair.peer)).not.toContain(POLICY);
        expect(listing(pair.peer)).not.toContain('rewritten-list');
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
      });

      it('Then git continuing the tsgit stop stops on the emptied commit, as it does its own', async () => {
        // Arrange
        buildEmptiedTopic(pair.peer);
        buildEmptiedTopic(pair.ours);
        startGit(pair.peer, true);
        await startTsgit(pair.ours, true);
        resolveF(pair.peer);
        resolveF(pair.ours);

        // Act
        const ours = gitContinue(pair.ours);
        const peer = gitContinue(pair.peer);

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours.exitCode).toBe(1);
        expect(
          readFileSync(path.join(pair.ours, '.git', 'rebase-merge', 'stopped-sha'), 'utf8'),
        ).toBe(readFileSync(path.join(pair.peer, '.git', 'rebase-merge', 'stopped-sha'), 'utf8'));
      });

      it('Then git reads the policy file back: with it the emptied commit is dropped', async () => {
        // Arrange
        buildEmptiedTopic(pair.ours);
        await startTsgit(pair.ours, true);
        resolveF(pair.ours);
        writeFileSync(path.join(pair.ours, '.git', 'rebase-merge', POLICY), '');

        // Act
        const result = gitContinue(pair.ours);

        // Assert
        expect([result.exitCode, subjectsOf(pair.ours)]).toEqual([0, 'Y\nW\nU\nbase']);
      });
    });

    describe('When an interactive rebase stops at `edit` on the first commit and is continued', () => {
      it('Then the stop has no policy file and the continue stops on the emptied commit, as git', async () => {
        // Arrange
        buildEmptiedTopic(pair.peer);
        buildEmptiedTopic(pair.ours);
        startGit(pair.peer, true, true);
        await startTsgit(pair.ours, true, true);
        for (const dir of [pair.peer, pair.ours]) {
          resolveF(dir);
          runGit(['-C', dir, 'commit', '-q', '-a', '--amend', '--no-edit']);
        }

        // Act
        const ours = gitContinue(pair.ours);
        const peer = gitContinue(pair.peer);

        // Assert
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
        expect([ours.exitCode, peer.exitCode]).toEqual([1, 1]);
      });
    });
  });

  describe('Given a topic whose second commit conflicts with main', () => {
    /** base f; topic c1 adds a, c2 sets f, c3 adds c; main sets f. HEAD on topic. */
    const buildConflictingTopic = (dir: string): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'f.txt', 'base\n');
      git(dir, 'add', 'f.txt');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'topic');
      for (const [rel, body, title] of [
        ['a.txt', 'a\n', 'c1'],
        ['f.txt', 'TOPIC\n', 'c2'],
        ['c.txt', 'c\n', 'c3'],
      ] as const) {
        writeWork(dir, rel, body);
        git(dir, 'add', rel);
        gitCommit(dir, title);
      }
      git(dir, 'checkout', '-q', 'main');
      writeWork(dir, 'f.txt', 'MAIN\n');
      git(dir, 'add', 'f.txt');
      gitCommit(dir, 'main');
      git(dir, 'checkout', '-q', 'topic');
    };
    const MARKERS = ['amend', 'current-fixups', 'rewritten-pending', 'message-squash'];
    const markersOf = (dir: string): ReadonlyArray<string> =>
      MARKERS.filter((name) => existsSync(path.join(dir, '.git', 'rebase-merge', name)));
    const gitRebaseOntoMain = (dir: string, perlTodo: string): void => {
      tryRunGit(['-C', dir, 'rebase', '-i', 'main'], {
        env: {
          ...runGitEnv(),
          GIT_SEQUENCE_EDITOR: `perl -i -pe '${perlTodo}'`,
          GIT_EDITOR: 'true',
        },
      });
    };
    const runTodo = async (dir: string, verbs: readonly [string, string]): Promise<void> => {
      const [c1, c2, c3] = ['topic~2', 'topic~1', 'topic'].map((r) => oidAt(dir, r) as string);
      const repo = await openRepository({ cwd: dir });
      await repo.rebase.run({
        upstream: 'main',
        interactive: [
          { action: verbs[0] as 'edit', oid: c1 as string },
          { action: verbs[1] as 'pick', oid: c2 as string },
          { action: 'pick', oid: c3 as string },
        ],
      });
      await repo.dispose();
    };
    const resolveF = (dir: string): void => {
      writeWork(dir, 'f.txt', 'RESOLVED\n');
      git(dir, 'add', 'f.txt');
    };
    const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'HEAD');

    describe('When `edit c1, pick c2` stops on c2 and is continued', () => {
      it('Then the stop carries no stale amend and c2 stays its own commit, as git', async () => {
        // Arrange
        buildConflictingTopic(pair.peer);
        buildConflictingTopic(pair.ours);
        gitRebaseOntoMain(pair.peer, 's/^pick (.* c1)$/edit $1/');
        tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue']);
        await runTodo(pair.ours, ['edit', 'pick']);
        const repo = await openRepository({ cwd: pair.ours });
        await repo.rebase.continue();
        const sut = repo.rebase;

        // Act
        const ourMarkers = markersOf(pair.ours);
        resolveF(pair.ours);
        resolveF(pair.peer);
        const result = await sut.continue();
        await repo.dispose();

        // Assert
        expect(ourMarkers).toEqual(markersOf(pair.peer));
        runGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue']);
        expect(result.kind).toBe('rebased');
        expect(subjects(pair.ours)).toBe(subjects(pair.peer));
      });
    });

    describe('When `pick c1, squash c2` stops on the squash', () => {
      it('Then the stop writes the same markers as git, amend included', async () => {
        // Arrange
        buildConflictingTopic(pair.peer);
        buildConflictingTopic(pair.ours);
        gitRebaseOntoMain(pair.peer, 's/^pick (.* c2)$/squash $1/');
        const sut = runTodo;

        // Act
        await sut(pair.ours, ['pick', 'squash']);

        // Assert
        expect(markersOf(pair.ours)).toEqual(markersOf(pair.peer));
        const amendOf = (dir: string) =>
          readFileSync(path.join(dir, '.git', 'rebase-merge', 'amend'), 'utf8');
        expect(amendOf(pair.ours)).toBe(`${oidAt(pair.ours, 'HEAD')}\n`);
        expect(amendOf(pair.peer)).toBe(`${oidAt(pair.peer, 'HEAD')}\n`);
      });
    });
  });

  describe.each(['fixup', 'squash'])(
    'Given a %s that conflicts, amended into its group by hand',
    (verb) => {
      /** base f=L; topic t1 adds a, t2 sets f, t3 adds c; main sets f too. Stops on t2. */
      const stopOnGroup = (dir: string): void => {
        runGit(['init', '-q', '-b', 'main', dir]);
        configGit(dir);
        writeWork(dir, 'f.txt', 'L\n');
        git(dir, 'add', 'f.txt');
        gitCommit(dir, 'base');
        git(dir, 'checkout', '-q', '-b', 'topic');
        for (const [rel, body, title] of [
          ['a.txt', 'a\n', 't1 subject'],
          ['f.txt', 'TOPIC\n', 't2 subject'],
          ['c.txt', 'c\n', 't3 subject'],
        ] as const) {
          writeWork(dir, rel, body);
          git(dir, 'add', rel);
          gitCommit(dir, title);
        }
        git(dir, 'checkout', '-q', 'main');
        writeWork(dir, 'f.txt', 'MAIN\n');
        git(dir, 'add', 'f.txt');
        gitCommit(dir, 'm1');
        git(dir, 'checkout', '-q', 'topic');
        tryRunGit(['-C', dir, 'rebase', '-i', 'main'], {
          env: {
            ...runGitEnv(),
            GIT_SEQUENCE_EDITOR: `perl -i -pe 's/^pick (.*t2 subject)/${verb} $1/'`,
            GIT_EDITOR: 'true',
          },
        });
        writeWork(dir, 'f.txt', 'RESOLVED\n');
        git(dir, 'add', 'f.txt');
        git(dir, 'reset', '-q', '--soft', 'HEAD~1');
        gitCommit(dir, 't1 by hand');
      };

      describe('When git and tsgit each continue it', () => {
        it('Then both keep the hand-made commit and replay the rest alike', async () => {
          // Arrange
          stopOnGroup(pair.peer);
          stopOnGroup(pair.ours);
          runGit(['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue']);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.rebase;

          // Act
          const result = await sut.continue();
          await repo.dispose();

          // Assert
          expect(result.kind).toBe('rebased');
          expect(oidAt(pair.ours, 'HEAD~1')).toBe(oidAt(pair.peer, 'HEAD~1'));
          expect(oidAt(pair.ours, 'HEAD^{tree}')).toBe(oidAt(pair.peer, 'HEAD^{tree}'));
          const headMessage = (dir: string) => git(dir, 'log', '-1', '--format=%B', 'HEAD');
          expect(headMessage(pair.ours)).toBe(headMessage(pair.peer));
        });
      });
    },
  );

  describe('Given a fixup group whose members two untracked occupants refuse in turn', () => {
    const HOOK_OUT = 'post-rewrite.out';
    const MEMBERS = ['b', 'c', 'd'] as const;

    /** base(keep); u: U; main: A (with a body), then b, c, d each adding its file, then E deleting c and d. */
    const buildGroup = (dir: string): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'keep', 'keep\n');
      git(dir, 'add', 'keep');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'u');
      writeWork(dir, 'uu', 'u\n');
      git(dir, 'add', 'uu');
      gitCommit(dir, 'U');
      git(dir, 'checkout', '-q', 'main');
      for (const name of ['a', ...MEMBERS]) {
        writeWork(dir, name, `${name}\n`);
        git(dir, 'add', name);
        gitCommit(dir, `${name} subject\n\n${name} body`);
      }
      git(dir, 'rm', '-q', 'c', 'd');
      gitCommit(dir, 'E');
      const hook = path.join(dir, '.git', 'hooks', 'post-rewrite');
      writeFileSync(
        hook,
        `#!/bin/sh\n[ "$1" = rebase ] && cat >> "$(git rev-parse --git-dir)/${HOOK_OUT}"\n`,
        {
          mode: 0o755,
        },
      );
      for (const name of ['c', 'd']) writeWork(dir, name, 'occupant\n');
    };

    const gitRebaseIFixups = (dir: string) => {
      const edit = MEMBERS.map((name) => `s/^pick (\\S+ # ${name} subject)$/fixup $1/`).join(';');
      return tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', '-i', 'u'], {
        env: {
          ...runGitEnv(),
          GIT_AUTHOR_DATE: FIXED_DATE,
          GIT_COMMITTER_DATE: FIXED_DATE,
          GIT_SEQUENCE_EDITOR: `perl -i -pe '${edit}'`,
          GIT_EDITOR: 'true',
        },
      });
    };

    const gitRebaseStep = (dir: string, step: '--continue' | '--skip') =>
      tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', step], {
        env: {
          ...runGitEnv(),
          GIT_AUTHOR_DATE: FIXED_DATE,
          GIT_COMMITTER_DATE: FIXED_DATE,
          GIT_EDITOR: 'true',
        },
      });

    const tsgitStep = async (
      dir: string,
      step: (repo: Awaited<ReturnType<typeof openRepository>>) => Promise<unknown>,
    ): Promise<void> => {
      const repo = await openRepository({ cwd: dir });
      try {
        await step(repo);
      } catch (err) {
        if ((err as TsgitError).data?.code !== 'WORKING_TREE_DIRTY') throw err;
      } finally {
        await repo.dispose();
      }
    };

    /** The post-rewrite mapping with each created commit named by the order it first appears in. */
    const rewriteGroups = (dir: string): ReadonlyArray<string> => {
      const lines = readFileSync(path.join(dir, '.git', HOOK_OUT), 'utf8')
        .trim()
        .split('\n');
      const created = [...new Set(lines.map((line) => line.split(' ')[1]))];
      return lines.map((line) => {
        const [source, target] = line.split(' ');
        return `${source} -> ${created.indexOf(target as string)}`;
      });
    };

    const startBoth = async (): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) buildGroup(dir);
      gitRebaseIFixups(pair.peer);
      await tsgitStep(pair.ours, (repo) =>
        repo.rebase.run({
          upstream: 'u',
          interactive: ['a', ...MEMBERS, 'E'].map((_name, i) => ({
            action: i >= 1 && i <= 3 ? ('fixup' as const) : ('pick' as const),
            oid: oidAt(pair.ours, `main~${4 - i}`),
          })),
        }),
      );
      for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'c'));
      gitRebaseStep(pair.peer, '--continue');
      await tsgitStep(pair.ours, (repo) => repo.rebase.continue());
      for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'd'));
    };

    describe('When the second refusal is left standing', () => {
      it('Then the reopened group leaves the message-fixup bytes git leaves', async () => {
        // Arrange / Act
        await startBoth();

        // Assert
        const stateFile = (dir: string): string =>
          readFileSync(path.join(dir, '.git', 'rebase-merge', 'message-fixup'), 'utf8');
        expect(stateFile(pair.ours)).toBe(stateFile(pair.peer));
      });
    });

    describe('When the rebase continues', () => {
      it('Then continuing maps every member to the final group commit, as git does', async () => {
        // Arrange
        await startBoth();

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        await tsgitStep(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(rewriteGroups(pair.ours)).toEqual(rewriteGroups(pair.peer));
        expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
      });
    });

    describe('When the rebase skips', () => {
      it('Then skipping maps every member to the kept group commit, as git does', async () => {
        // Arrange
        await startBoth();

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await tsgitStep(pair.ours, (repo) => repo.rebase.skip());

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(rewriteGroups(pair.ours)).toEqual(rewriteGroups(pair.peer));
        expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
      });
    });
  });

  describe('Given a squash and fixup group rebased with a post-rewrite hook', () => {
    const HOOK_OUT = 'post-rewrite-calls.out';
    const NAMES = ['a', 'b', 'c', 'd', 'e'] as const;
    type Verb = 'pick' | 'squash' | 'fixup' | 'drop' | 'edit';
    const MELD_VERBS: ReadonlyArray<Verb> = ['pick', 'squash', 'fixup', 'drop', 'pick'];
    const EDIT_VERBS: ReadonlyArray<Verb> = ['edit', 'pick', 'pick', 'pick', 'pick'];
    const OID_LENGTH = 40;

    /** base; u adds `upstreamFile`; main: a, b, c, d, e, each adding its own file. */
    const buildGroup = (dir: string, upstreamFile: 'uu' | 'b'): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'keep', 'keep\n');
      git(dir, 'add', 'keep');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'u');
      writeWork(dir, upstreamFile, 'UP\n');
      git(dir, 'add', upstreamFile);
      gitCommit(dir, 'U');
      git(dir, 'checkout', '-q', 'main');
      for (const name of NAMES) {
        writeWork(dir, name, `${name}\n`);
        git(dir, 'add', name);
        gitCommit(dir, `${name} subject`);
      }
      const hook = path.join(dir, '.git', 'hooks', 'post-rewrite');
      writeFileSync(
        hook,
        `#!/bin/sh\n{ echo "== $1"; cat; } >> "$(git rev-parse --git-dir)/${HOOK_OUT}"\n`,
        { mode: 0o755 },
      );
    };

    const gitRebaseGroup = (dir: string, verbs: ReadonlyArray<Verb>) => {
      const edit = NAMES.map((name, i) => `s/^pick (\\S+ # ${name} subject)$/${verbs[i]} $1/`).join(
        ';',
      );
      return tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', '-i', 'u'], {
        env: {
          ...runGitEnv(),
          GIT_AUTHOR_DATE: FIXED_DATE,
          GIT_COMMITTER_DATE: FIXED_DATE,
          GIT_SEQUENCE_EDITOR: `perl -i -pe '${edit}'`,
          GIT_EDITOR: 'true',
        },
      });
    };

    const tsgitRebaseGroup = async (dir: string, verbs: ReadonlyArray<Verb>) => {
      const repo = await openRepository({ cwd: dir });
      try {
        return await repo.rebase.run({
          upstream: 'u',
          interactive: NAMES.map((_name, i) => ({
            action: verbs[i] as 'pick',
            oid: oidAt(dir, `main~${NAMES.length - 1 - i}`),
          })),
        });
      } finally {
        await repo.dispose();
      }
    };

    /** The hook's calls with each object id named by the order it first appears in. */
    const hookCalls = (dir: string): string => {
      const text = readFileSync(path.join(dir, '.git', HOOK_OUT), 'utf8');
      const seen: string[] = [];
      return text.replace(new RegExp(`[0-9a-f]{${OID_LENGTH}}`, 'g'), (oid) => {
        if (!seen.includes(oid)) seen.push(oid);
        return `<${seen.indexOf(oid)}>`;
      });
    };

    const argvOf = (dir: string): ReadonlyArray<string> =>
      hookCalls(dir)
        .split('\n')
        .filter((line) => line.startsWith('== '));

    describe('When nothing stops the rebase', () => {
      it('Then post-rewrite amend fires for each meld before the rebase call, as git does', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildGroup(dir, 'uu');
        const peer = gitRebaseGroup(pair.peer, MELD_VERBS);

        // Act
        const result = await tsgitRebaseGroup(pair.ours, MELD_VERBS);

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(result.kind).toBe('rebased');
        expect(argvOf(pair.peer)).toEqual(['== amend', '== amend', '== rebase']);
        expect(hookCalls(pair.ours)).toBe(hookCalls(pair.peer));
      });
    });

    describe('When the squash conflicts and the rebase continues', () => {
      it('Then post-rewrite amend fires for the resolution and the fixup before the rebase call', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildGroup(dir, 'b');
        gitRebaseGroup(pair.peer, MELD_VERBS);
        const stop = await tsgitRebaseGroup(pair.ours, MELD_VERBS);
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'b', 'b\n');
          git(dir, 'add', 'b');
        }
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const peer = tryRunGitWithExit(
          ['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue'],
          {
            env: {
              ...runGitEnv(),
              GIT_AUTHOR_DATE: FIXED_DATE,
              GIT_COMMITTER_DATE: FIXED_DATE,
              GIT_EDITOR: 'true',
            },
          },
        );
        const result = await repo.rebase.continue();
        await repo.dispose();

        // Assert
        expect(stop.kind).toBe('conflict');
        expect(peer.exitCode).toBe(0);
        expect(result.kind).toBe('rebased');
        expect(argvOf(pair.peer)).toEqual(['== amend', '== amend', '== rebase']);
        expect(hookCalls(pair.ours)).toBe(hookCalls(pair.peer));
      });
    });
    describe('When an edit stop is amended with a staged change and continued', () => {
      it('Then post-rewrite amend fires for the amended commit before the rebase call, as git does', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildGroup(dir, 'uu');
        gitRebaseGroup(pair.peer, EDIT_VERBS);
        const stop = await tsgitRebaseGroup(pair.ours, EDIT_VERBS);
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'extra', 'extra\n');
          git(dir, 'add', 'extra');
        }
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const peer = tryRunGitWithExit(
          ['-C', pair.peer, '-c', 'core.editor=true', 'rebase', '--continue'],
          { env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE } },
        );
        const result = await repo.rebase.continue();
        await repo.dispose();

        // Assert
        expect(stop.kind).toBe('stopped');
        expect(peer.exitCode).toBe(0);
        expect(result.kind).toBe('rebased');
        expect(argvOf(pair.peer)).toEqual(['== amend', '== rebase']);
        expect(hookCalls(pair.ours)).toBe(hookCalls(pair.peer));
      });
    });
  });

  describe('Given a flat rebase line refused by an untracked occupant', () => {
    const REBASE_FILES = [
      'done',
      'git-rebase-todo',
      'end',
      'msgnum',
      'author-script',
      'rewritten-list',
    ] as const;
    const XAVIER_ENV = { GIT_AUTHOR_DATE: '1700000500 +0000' };
    const commitAs = (dir: string, title: string, env: NodeJS.ProcessEnv = {}): void => {
      runGit(['-C', dir, 'commit', '-q', '-m', title, '--author', 'Xavier <xavier@y>'], {
        env: {
          ...runGitEnv(),
          GIT_AUTHOR_DATE: FIXED_DATE,
          GIT_COMMITTER_DATE: FIXED_DATE,
          ...env,
        },
      });
    };

    /** base(keep); u: U; main: W, X (adds n, by Xavier), Z (deletes n). `conflict` makes W and U both set keep. */
    const buildOccupied = (dir: string, conflict: boolean): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'keep', 'keep\n');
      git(dir, 'add', 'keep');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'u');
      writeWork(dir, conflict ? 'keep' : 'uu', 'u\n');
      git(dir, 'add', '.');
      gitCommit(dir, 'U');
      git(dir, 'checkout', '-q', 'main');
      writeWork(dir, conflict ? 'keep' : 'w', 'w\n');
      git(dir, 'add', '.');
      gitCommit(dir, 'W');
      writeWork(dir, 'n', 'n\n');
      git(dir, 'add', 'n');
      commitAs(dir, 'X', XAVIER_ENV);
      git(dir, 'rm', '-q', 'n');
      gitCommit(dir, 'Z');
    };

    const plantOccupant = (dir: string): void => writeWork(dir, 'n', 'occ\n');

    const snapshot = (dir: string): ReadonlyArray<unknown> => {
      const head = oidAt(dir, 'HEAD');
      const state = path.join(dir, '.git', 'rebase-merge');
      const read = (file: string): string | undefined =>
        existsSync(file) ? readFileSync(file, 'utf8').replaceAll(head, '<HEAD>') : undefined;
      return [
        head === oidAt(dir, 'main') ? 'main' : 'moved',
        existsSync(state) ? readdirSync(state).sort() : undefined,
        ...REBASE_FILES.map((name) => read(path.join(state, name))),
        read(path.join(dir, '.git', 'REBASE_HEAD')),
        readFileSync(path.join(dir, 'n'), 'utf8'),
        git(dir, 'ls-files', '--stage'),
      ];
    };

    const gitRebase = (dir: string, ...args: ReadonlyArray<string>) =>
      tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', ...args], {
        env: {
          ...runGitEnv(),
          GIT_AUTHOR_DATE: FIXED_DATE,
          GIT_COMMITTER_DATE: FIXED_DATE,
        },
      });

    const tsgitRebase = async (
      dir: string,
      step: (repo: Awaited<ReturnType<typeof openRepository>>) => Promise<unknown>,
    ): Promise<unknown> => {
      const repo = await openRepository({ cwd: dir });
      try {
        await step(repo);
        return 'ok';
      } catch (err) {
        return (err as TsgitError).data;
      } finally {
        await repo.dispose();
      }
    };

    const REFUSED = { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['n'] };

    describe('When the refused line is the second pick of a start', () => {
      it('Then tsgit leaves the state git leaves', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }

        // Act
        const peer = gitRebase(pair.peer, 'u');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      it('Then the retry with the occupant kept leaves the state git leaves', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }
        gitRebase(pair.peer, 'u');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      it('Then continuing once the occupant is gone finishes on the same history', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }
        gitRebase(pair.peer, 'u');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));
        for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(ours).toBe('ok');
        const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'main').trim();
        expect(subjects(pair.ours)).toBe(subjects(pair.peer));
        expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
      });

      it('Then skipping once the occupant is gone finishes on the same history', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }
        gitRebase(pair.peer, 'u');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));
        for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));

        // Act
        const peer = gitRebase(pair.peer, '--skip');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.skip());

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(ours).toBe('ok');
        expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
      });
    });

    describe('When the refused line follows a resolved conflict', () => {
      it('Then tsgit leaves the state git leaves and none of the conflict stop', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildOccupied(dir, true);
        gitRebase(pair.peer, 'u');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'keep', 'resolved\n');
          git(dir, 'add', 'keep');
          plantOccupant(dir);
        }

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      it('Then skipping once the occupant is gone finishes on the same history', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildOccupied(dir, true);
        gitRebase(pair.peer, 'u');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.run({ upstream: 'u' }));
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'keep', 'resolved\n');
          git(dir, 'add', 'keep');
          plantOccupant(dir);
        }
        gitRebase(pair.peer, '--continue');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());
        for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));

        // Act
        const peer = gitRebase(pair.peer, '--skip');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.skip());

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(ours).toBe('ok');
        const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'main').trim();
        expect(subjects(pair.ours)).toBe(subjects(pair.peer));
        expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
      });
    });

    describe('When a fast-forward pick is the refused line', () => {
      it('Then HEAD stays and the dropped pick is not recorded as rewritten', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }
        const [base, w] = ['main~3', 'main~2'].map((rev) => oidAt(pair.ours, rev)) as [
          string,
          string,
        ];

        // Act
        const peer = gitRebase(pair.peer, '--onto', w, base);
        const ours = await tsgitRebase(pair.ours, (repo) =>
          repo.rebase.run({ upstream: base, onto: w }),
        );

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(oidAt(pair.ours, 'HEAD')).toBe(w);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });
    });

    describe('When the refused line is interactive', () => {
      type Verb = 'pick' | 'edit' | 'reword' | 'squash' | 'fixup' | 'drop';
      const TITLES = ['W', 'X', 'Z'] as const;

      const gitRebaseI = (dir: string, upstream: string, verbs: ReadonlyArray<Verb>) => {
        const edit = TITLES.map((title, i) => `s/^pick (\\S+ # ${title})$/${verbs[i]} $1/`).join(
          ';',
        );
        return tryRunGitWithExit(['-C', dir, '-c', 'core.editor=true', 'rebase', '-i', upstream], {
          env: {
            ...runGitEnv(),
            GIT_AUTHOR_DATE: FIXED_DATE,
            GIT_COMMITTER_DATE: FIXED_DATE,
            GIT_SEQUENCE_EDITOR: `perl -i -pe '${edit}'`,
            GIT_EDITOR: 'true',
          },
        });
      };

      const tsgitRebaseI = (dir: string, upstream: string, verbs: ReadonlyArray<Verb>) =>
        tsgitRebase(dir, (repo) =>
          repo.rebase.run({
            upstream,
            interactive: verbs.map((action, i) => {
              const oid = oidAt(dir, `main~${2 - i}`);
              return action === 'reword' ? { action, oid, message: 'X' } : { action, oid };
            }),
          }),
        );

      /** Both tools stopped on `edit W`, the occupant planted, `--continue` refused. */
      const refusedAfterEditStop = async (): Promise<void> => {
        for (const dir of [pair.peer, pair.ours]) buildOccupied(dir, false);
        gitRebaseI(pair.peer, 'u', ['edit', 'pick', 'pick']);
        await tsgitRebaseI(pair.ours, 'u', ['edit', 'pick', 'pick']);
        for (const dir of [pair.peer, pair.ours]) plantOccupant(dir);
        gitRebase(pair.peer, '--continue');
        await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());
      };

      it.each(['pick', 'edit', 'reword', 'squash', 'fixup'] as const)(
        'Then a refused %s line at the start leaves the state git leaves',
        async (verb) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            buildOccupied(dir, false);
            plantOccupant(dir);
          }
          const verbs = ['pick', verb, 'pick'] as const;

          // Act
          const peer = gitRebaseI(pair.peer, 'u', verbs);
          const ours = await tsgitRebaseI(pair.ours, 'u', verbs);

          // Assert
          expect(peer.exitCode).toBe(1);
          expect(ours).toEqual(REFUSED);
          expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        },
      );

      it('Then a dropped line before the refused line is not recorded as rewritten', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) {
          buildOccupied(dir, false);
          plantOccupant(dir);
        }
        const verbs = ['drop', 'pick', 'pick'] as const;

        // Act
        const peer = gitRebaseI(pair.peer, 'u', verbs);
        const ours = await tsgitRebaseI(pair.ours, 'u', verbs);

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      it.each(['squash', 'fixup'] as const)(
        'Then %s refused again by the kept occupant leaves the state git leaves',
        async (verb) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            buildOccupied(dir, false);
            plantOccupant(dir);
          }
          const verbs = ['pick', verb, 'pick'] as const;
          gitRebaseI(pair.peer, 'u', verbs);
          await tsgitRebaseI(pair.ours, 'u', verbs);

          // Act
          const peer = gitRebase(pair.peer, '--continue');
          const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

          // Assert
          expect(peer.exitCode).toBe(1);
          expect(ours).toEqual(REFUSED);
          expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        },
      );

      it.each(['squash', 'fixup'] as const)(
        'Then a refused %s member reopens its group once the occupant is gone',
        async (verb) => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            buildOccupied(dir, false);
            plantOccupant(dir);
          }
          const verbs = ['pick', verb, 'pick'] as const;
          gitRebaseI(pair.peer, 'u', verbs);
          await tsgitRebaseI(pair.ours, 'u', verbs);
          for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));

          // Act
          const peer = gitRebase(pair.peer, '--continue');
          const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(ours).toBe('ok');
          const history = (dir: string): string => git(dir, 'log', '--format=%an|%B', 'main');
          expect(history(pair.ours)).toBe(history(pair.peer));
          expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
        },
      );

      it('Then an edit stop continued into the occupant leaves the state git leaves', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildOccupied(dir, false);
        gitRebaseI(pair.peer, 'u', ['edit', 'pick', 'pick']);
        await tsgitRebaseI(pair.ours, 'u', ['edit', 'pick', 'pick']);
        for (const dir of [pair.peer, pair.ours]) plantOccupant(dir);

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      it.each(['--continue', '--skip'] as const)(
        'Then %s with the occupant kept leaves the state git leaves',
        async (flag) => {
          // Arrange
          await refusedAfterEditStop();

          // Act
          const peer = gitRebase(pair.peer, flag);
          const ours = await tsgitRebase(pair.ours, (repo) =>
            flag === '--skip' ? repo.rebase.skip() : repo.rebase.continue(),
          );

          // Assert
          expect(peer.exitCode).toBe(1);
          expect(ours).toEqual(REFUSED);
          expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        },
      );

      it.each(['--continue', '--skip'] as const)(
        'Then %s once the occupant is gone finishes on the same history',
        async (flag) => {
          // Arrange
          await refusedAfterEditStop();
          for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));

          // Act
          const peer = gitRebase(pair.peer, flag);
          const ours = await tsgitRebase(pair.ours, (repo) =>
            flag === '--skip' ? repo.rebase.skip() : repo.rebase.continue(),
          );

          // Assert
          expect(peer.exitCode).toBe(0);
          expect(ours).toBe('ok');
          const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'main').trim();
          expect(subjects(pair.ours)).toBe(subjects(pair.peer));
          expect(oidAt(pair.ours, 'main^{tree}')).toBe(oidAt(pair.peer, 'main^{tree}'));
        },
      );

      it('Then --skip under a valueless commit.cleanup resets and refuses, leaving the state git leaves', async () => {
        // Arrange
        await refusedAfterEditStop();
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'z', 'z\n');
          git(dir, 'add', 'z');
          appendFileSync(path.join(dir, '.git', 'config'), '[commit]\n\tcleanup\n');
        }
        const markersOf = (dir: string): ReadonlyArray<string | undefined> =>
          ['MERGE_MSG', 'AUTO_MERGE', 'CHERRY_PICK_HEAD'].map((name) => {
            const file = path.join(dir, '.git', name);
            return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
          });

        // Act
        const peer = gitRebase(pair.peer, '--skip');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.skip());

        // Assert
        expect(peer.exitCode).toBe(128);
        expect(ours).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(markersOf(pair.ours)).toEqual(markersOf(pair.peer));
        expect(git(pair.ours, 'status', '--porcelain')).toBe(
          git(pair.peer, 'status', '--porcelain'),
        );
      });

      it('Then a staged change still refuses the retry and end is re-counted', async () => {
        // Arrange
        await refusedAfterEditStop();
        for (const dir of [pair.peer, pair.ours]) {
          rmSync(path.join(dir, 'n'));
          writeWork(dir, 'z', 'z\n');
          git(dir, 'add', 'z');
        }

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['z'], untracked: [] });
        const end = (dir: string): string =>
          readFileSync(path.join(dir, '.git', 'rebase-merge', 'end'), 'utf8');
        expect(end(pair.ours)).toBe(end(pair.peer));
      });

      it('Then a fast-forwarded edit followed by an occupied pick leaves the state git leaves', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildOccupied(dir, false);
        const base = oidAt(pair.ours, 'main~3');
        gitRebaseI(pair.peer, base, ['edit', 'pick', 'pick']);
        await tsgitRebaseI(pair.ours, base, ['edit', 'pick', 'pick']);
        for (const dir of [pair.peer, pair.ours]) plantOccupant(dir);

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });

      describe.each([
        {
          title: 'a directory would replace a removed tracked file',
          gitClass: /would lose untracked files/,
          prepare: (dir: string): void => {
            git(dir, 'rm', '-q', 'keep');
            mkdirSync(path.join(dir, 'keep'));
            writeWork(dir, 'keep/u', 'u\n');
          },
        },
        {
          title: 'an untracked file stands where an unstaged tracked file was',
          gitClass: /untracked working tree files would be overwritten/,
          prepare: (dir: string): void => {
            git(dir, 'rm', '-q', '--cached', 'keep');
            writeWork(dir, 'keep', 'occ\n');
          },
        },
      ])('the skip of a rescheduled pick meets $title', ({ gitClass, prepare }) => {
        it('Then it refuses as git does and keeps the state', async () => {
          // Arrange
          await refusedAfterEditStop();
          for (const dir of [pair.peer, pair.ours]) {
            rmSync(path.join(dir, 'n'));
            prepare(dir);
          }
          const stateOf = (dir: string): ReadonlyArray<unknown> => [
            readdirSync(path.join(dir, '.git', 'rebase-merge')).sort(),
            readFileSync(path.join(dir, '.git', 'rebase-merge', 'done'), 'utf8'),
            git(dir, 'ls-files', '--stage'),
          ];

          // Act
          const peer = gitRebase(pair.peer, '--skip');
          const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.skip());

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toMatch(gitClass);
          expect(outcomeOfGitStderr(peer.stderr)).toEqual({
            refused: true,
            localChanges: [],
            untracked: ['keep'],
          });
          expect(ours).toEqual({
            code: 'WORKING_TREE_DIRTY',
            localChanges: [],
            untracked: ['keep'],
          });
          expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
        });
      });

      it('Then a refusal at a later line after a successful retry leaves the state git leaves', async () => {
        // Arrange
        const buildLater = (dir: string): void => {
          runGit(['init', '-q', '-b', 'main', dir]);
          configGit(dir);
          for (const [file, title] of [
            ['keep', 'base'],
            ['uu', 'U'],
          ] as const) {
            if (title === 'U') git(dir, 'checkout', '-q', '-b', 'u');
            writeWork(dir, file, `${file}\n`);
            git(dir, 'add', file);
            gitCommit(dir, title);
          }
          git(dir, 'checkout', '-q', 'main');
          for (const [file, title] of [
            ['w', 'W'],
            ['x', 'X'],
            ['n', 'Z'],
          ] as const) {
            writeWork(dir, file, `${file}\n`);
            git(dir, 'add', file);
            gitCommit(dir, title);
          }
        };
        for (const dir of [pair.peer, pair.ours]) buildLater(dir);
        gitRebaseI(pair.peer, 'u', ['edit', 'pick', 'pick']);
        await tsgitRebaseI(pair.ours, 'u', ['edit', 'pick', 'pick']);
        for (const dir of [pair.peer, pair.ours]) plantOccupant(dir);

        // Act
        const peer = gitRebase(pair.peer, '--continue');
        const ours = await tsgitRebase(pair.ours, (repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(ours).toEqual(REFUSED);
        // tsgit's committer date differs from git's pinned one, so rewritten commits differ in oid.
        const unnamed = (dir: string): string =>
          JSON.stringify(snapshot(dir)).replace(/([0-9a-f]{40}) [0-9a-f]{40}/g, '$1 <rewritten>');
        expect(unnamed(pair.ours)).toEqual(unnamed(pair.peer));
        for (const dir of [pair.peer, pair.ours]) rmSync(path.join(dir, 'n'));
        expect(gitRebase(pair.peer, '--continue').exitCode).toBe(0);
        expect(await tsgitRebase(pair.ours, (repo) => repo.rebase.continue())).toBe('ok');
        const subjects = (dir: string): string => git(dir, 'log', '--format=%s', 'main').trim();
        expect(subjects(pair.ours)).toBe(subjects(pair.peer));
      });
    });
  });

  describe('Given a topic whose conflicting commit is skipped or grouped', () => {
    type Verb = 'pick' | 'squash' | 'fixup' | 'drop' | 'edit' | 'reword';
    type Line = readonly [Verb, number];
    type Repo = Awaited<ReturnType<typeof openRepository>>;
    type Step = (repo: Repo) => Promise<unknown>;
    /** A topic commit: its file, its body, and its subject (default `t-<file>`). */
    type FileSpec = readonly [file: string, body: string, title?: string];

    /** main: base (f=L), m1 (f=MAIN); topic off base: t1 adds a, then T3 t2 sets f and t3 adds c, or T4 t2 adds b, t3 sets f, t4 adds c. */
    const buildTopic = (dir: string, files: ReadonlyArray<FileSpec>): void => {
      runGit(['init', '-q', '-b', 'main', dir]);
      configGit(dir);
      writeWork(dir, 'f', 'L\n');
      git(dir, 'add', 'f');
      gitCommit(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'topic');
      for (const [file, body, title] of files) {
        writeWork(dir, file, body);
        git(dir, 'add', file);
        gitCommit(dir, title ?? `t-${file}`);
      }
      git(dir, 'checkout', '-q', 'main');
      writeWork(dir, 'f', 'MAIN\n');
      git(dir, 'add', 'f');
      gitCommit(dir, 'm1');
      git(dir, 'checkout', '-q', 'topic');
      installPostRewriteLog(dir);
    };
    const T3: ReadonlyArray<FileSpec> = [
      ['a', 'a\n'],
      ['f', 'TOPIC\n'],
      ['c', 'c\n'],
    ];
    const T4: ReadonlyArray<FileSpec> = [
      ['a', 'a\n'],
      ['b', 'b\n'],
      ['f', 'TOPIC\n'],
      ['c', 'c\n'],
    ];

    const commitOid = (dir: string, count: number, nth: number): string =>
      oidAt(dir, `topic~${count - nth}`);

    const instructions = (dir: string, count: number, lines: ReadonlyArray<Line>) =>
      lines.map(([action, nth]) => {
        const oid = commitOid(dir, count, nth);
        return action === 'reword'
          ? { action, oid, message: git(dir, 'log', '-1', '--format=%s', oid).trim() }
          : { action, oid };
      });

    const withRepo = async (dir: string, ...steps: ReadonlyArray<Step>): Promise<void> => {
      const repo = await openRepository({ cwd: dir });
      try {
        for (const step of steps) await step(repo);
      } finally {
        await repo.dispose();
      }
    };

    const tsgitStep = (dir: string, step: '--continue' | '--skip'): Promise<void> =>
      withRepo(dir, (repo) => (step === '--skip' ? repo.rebase.skip() : repo.rebase.continue()));

    const startBoth = async (
      files: ReadonlyArray<FileSpec>,
      lines: ReadonlyArray<Line>,
    ): Promise<void> => {
      for (const dir of [pair.peer, pair.ours]) buildTopic(dir, files);
      const todo = instructions(pair.peer, files.length, lines).map(
        ({ action, oid }) => `${action} ${oid}`,
      );
      gitRebaseTodo(pair.peer, 'main', todo);
      await withRepo(pair.ours, (repo) =>
        repo.rebase.run({
          upstream: 'main',
          interactive: instructions(pair.ours, files.length, lines),
        }),
      );
    };

    const stateFile = (dir: string, name: string): string =>
      readFileSync(path.join(dir, '.git', 'rebase-merge', name), 'utf8');

    /** Each group's created commits, named by the order they first appear. */
    const targets = (dir: string): ReadonlyArray<ReadonlyArray<string>> => {
      const created: string[] = [];
      return groupsOf(dir).map((group) =>
        group.slice(1).map((line) => {
          const target = line.split(' -> ')[1] as string;
          if (!created.includes(target)) created.push(target);
          return `<${created.indexOf(target)}>`;
        }),
      );
    };

    const PINNED_CLOCK_MS = 1_700_000_000_000;

    /** Git runs under FIXED_DATE; tsgit's committer date is pinned to it so a byte-identical amend maps an oid to itself on both. */
    const pinTsgitClock = (): void => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(PINNED_CLOCK_MS);
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    const T3_ROWS: ReadonlyArray<{
      readonly row: string;
      readonly lines: ReadonlyArray<Line>;
      readonly continues: boolean;
    }> = [
      {
        row: 'A3',
        lines: [
          ['pick', 1],
          ['pick', 2],
        ],
        continues: false,
      },
      {
        row: 'A4',
        lines: [
          ['pick', 1],
          ['pick', 2],
          ['pick', 3],
        ],
        continues: false,
      },
      {
        row: 'A5',
        lines: [
          ['pick', 1],
          ['pick', 2],
          ['squash', 3],
        ],
        continues: false,
      },
      {
        row: 'A6',
        lines: [
          ['pick', 1],
          ['pick', 2],
          ['fixup', 3],
        ],
        continues: false,
      },
      {
        row: 'A8',
        lines: [
          ['pick', 1],
          ['pick', 2],
          ['edit', 3],
        ],
        continues: true,
      },
      {
        row: 'A9 squash',
        lines: [
          ['pick', 1],
          ['squash', 2],
        ],
        continues: false,
      },
      {
        row: 'A9 fixup',
        lines: [
          ['pick', 1],
          ['fixup', 2],
        ],
        continues: false,
      },
      {
        row: 'A9 squash then drop',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['drop', 3],
        ],
        continues: false,
      },
      {
        row: 'A9 fixup then drop',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['drop', 3],
        ],
        continues: false,
      },
      {
        row: 'A10 squash squash',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
        ],
        continues: false,
      },
      {
        row: 'A10 fixup fixup',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['fixup', 3],
        ],
        continues: false,
      },
      {
        row: 'A10 squash fixup',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['fixup', 3],
        ],
        continues: false,
      },
      {
        row: 'A11 squash',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['edit', 3],
        ],
        continues: true,
      },
      {
        row: 'A11 fixup',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['edit', 3],
        ],
        continues: true,
      },
    ];

    describe.each([
      {
        row: 'A1',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['pick', 3],
        ] as ReadonlyArray<Line>,
        expected: [['<0>', '<0>', '<1>']],
      },
      {
        row: 'A2',
        lines: [
          ['pick', 1],
          ['pick', 2],
          ['drop', 3],
        ] as ReadonlyArray<Line>,
        expected: [['<0>', '<0>']],
      },
    ])('When $row is skipped at its second line', ({ lines, expected }) => {
      it('Then post-rewrite maps as git does', async () => {
        // Arrange
        await startBoth(T3, lines);
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(targets(pair.ours)).toEqual(expected);
      });
    });

    describe.each(T3_ROWS)('When $row is skipped at its second line', ({ lines, continues }) => {
      it('Then post-rewrite maps as git does', async () => {
        // Arrange
        await startBoth(T3, lines);
        const sut = tsgitStep;

        // Act
        const peerSteps = [
          gitRebaseStep(pair.peer, '--skip'),
          ...(continues ? [gitRebaseStep(pair.peer, '--continue')] : []),
        ];
        await sut(pair.ours, '--skip');
        if (continues) await sut(pair.ours, '--continue');

        // Assert
        expect(peerSteps.map((step) => step.exitCode)).toEqual(peerSteps.map(() => 0));
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(existsSync(path.join(pair.ours, '.git', 'rebase-merge'))).toBe(false);
      });
    });

    /** t3 and t4 both conflict with main, so a skip at t3 stops again at t4. */
    const T4_BOTH_CONFLICT: ReadonlyArray<FileSpec> = [
      ['a', 'a\n', 't1'],
      ['b', 'b\n', 't2'],
      ['f', 'TOPIC\n', 't3'],
      ['f', 'T4\n', 't4'],
    ];

    describe.each([
      {
        row: 'a squash then a fixup follow the skipped member',
        lines: [
          ['pick', 1],
          ['squash', 3],
          ['fixup', 4],
        ] as ReadonlyArray<Line>,
      },
      {
        row: 'squash members surround the skipped member',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['squash', 4],
        ] as ReadonlyArray<Line>,
      },
      {
        row: 'fixup members surround the skipped member',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['squash', 3],
          ['fixup', 4],
        ] as ReadonlyArray<Line>,
      },
    ])('When $row and it is skipped at its stop', ({ lines }) => {
      it('Then the group files hold git bytes and the continued group ends with git message', async () => {
        // Arrange
        await startBoth(T4_BOTH_CONFLICT, lines);
        const sut = tsgitStep;

        // Act
        const peerSkip = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');
        const stopped = ['current-fixups', 'message-squash', 'rewritten-pending'].map((name) => [
          stateFile(pair.ours, name),
          stateFile(pair.peer, name),
        ]);
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'f', 'RESOLVED\n');
          git(dir, 'add', 'f');
        }
        const peerContinue = gitRebaseStep(pair.peer, '--continue');
        await sut(pair.ours, '--continue');

        // Assert
        expect([peerSkip.exitCode, peerContinue.exitCode]).toEqual([1, 0]);
        for (const [ours, theirs] of stopped) expect(ours).toBe(theirs);
        expect(git(pair.ours, 'log', '-1', '--format=%B')).toBe(
          git(pair.peer, 'log', '-1', '--format=%B'),
        );
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
      });
    });

    describe('When squash t2 stops the group (S1)', () => {
      it('Then current-fixups and rewritten-pending hold git bytes', async () => {
        // Arrange
        const sut = startBoth;

        // Act
        await sut(T3, [
          ['pick', 1],
          ['squash', 2],
        ]);

        // Assert
        const t1 = commitOid(pair.ours, 3, 1);
        const t2 = commitOid(pair.ours, 3, 2);
        for (const dir of [pair.peer, pair.ours]) {
          expect(stateFile(dir, 'current-fixups')).toBe(`squash ${t2}`);
          expect(stateFile(dir, 'rewritten-pending')).toBe(`${t1}\n`);
        }
      });
    });

    describe('When squash t2, squash t3 stops on the last (S2)', () => {
      it('Then both group files hold git bytes', async () => {
        // Arrange
        const sut = startBoth;

        // Act
        await sut(T4, [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
        ]);

        // Assert
        const [t1, t2, t3] = [1, 2, 3].map((nth) => commitOid(pair.ours, 4, nth));
        for (const dir of [pair.peer, pair.ours]) {
          expect(stateFile(dir, 'current-fixups')).toBe(`squash ${t2}\nsquash ${t3}`);
          expect(stateFile(dir, 'rewritten-pending')).toBe(`${t1}\n${t2}\n`);
        }
      });
    });

    describe('When reword t1, squash t3 stops on the rebased base (S3)', () => {
      it('Then rewritten-pending names the original t1', async () => {
        // Arrange
        const sut = startBoth;

        // Act
        await sut(T4, [
          ['reword', 1],
          ['squash', 3],
        ]);

        // Assert
        const t1 = commitOid(pair.ours, 4, 1);
        for (const dir of [pair.peer, pair.ours]) {
          expect(stateFile(dir, 'rewritten-pending')).toBe(`${t1}\n`);
        }
      });
    });

    describe('When edit t1, squash t3 stops on the squash after the edit was continued (S4)', () => {
      it('Then rewritten-pending names the original t1', async () => {
        // Arrange
        await startBoth(T4, [
          ['edit', 1],
          ['squash', 3],
        ]);
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        await sut(pair.ours, '--continue');

        // Assert
        const t1 = commitOid(pair.ours, 4, 1);
        expect(peer.exitCode).toBe(1);
        for (const dir of [pair.peer, pair.ours]) {
          expect(stateFile(dir, 'rewritten-pending')).toBe(`${t1}\n`);
        }
      });
    });

    describe('When the stopped group was committed by hand and the stop is skipped (S5)', () => {
      it('Then no amend follows the one before the stop and every member maps to the hand commit', async () => {
        // Arrange
        await startBoth(T4, [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
        ]);
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'f', 'RESOLVED\n');
          git(dir, 'add', 'f');
          git(dir, 'reset', '-q', '--soft', 'HEAD~1');
          gitCommit(dir, 'by hand');
        }
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(targets(pair.ours)).toEqual([['<0>'], ['<1>', '<1>', '<1>']]);
      });
    });

    describe.each([
      {
        row: 'G1 the group ends the todo',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
        ] as ReadonlyArray<Line>,
        groupBack: 0,
        continues: false,
      },
      {
        row: 'G2 a drop follows',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['drop', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 0,
        continues: false,
      },
      {
        row: 'G3 a pick follows',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['pick', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: false,
      },
      {
        row: 'G4 an edit follows',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['edit', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: true,
      },
      {
        row: 'G4 a reword follows',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['reword', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: false,
      },
      {
        row: 'G5 a fixup chain',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['fixup', 3],
          ['pick', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: false,
      },
      {
        row: 'G6 a squash then a fixup',
        lines: [
          ['pick', 1],
          ['squash', 2],
          ['fixup', 3],
          ['pick', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: false,
      },
      {
        row: 'G6 a fixup then a squash',
        lines: [
          ['pick', 1],
          ['fixup', 2],
          ['squash', 3],
          ['pick', 4],
        ] as ReadonlyArray<Line>,
        groupBack: 1,
        continues: false,
      },
    ])('When $row and the conflicted member is skipped', ({ lines, groupBack, continues }) => {
      it('Then the re-committed group holds git message, tree, reflog subjects and post-rewrite maps', async () => {
        // Arrange
        pinTsgitClock();
        await startBoth(T4, lines);
        const sut = tsgitStep;

        // Act
        const peerSteps = [
          gitRebaseStep(pair.peer, '--skip'),
          ...(continues ? [gitRebaseStep(pair.peer, '--continue')] : []),
        ];
        await sut(pair.ours, '--skip');
        if (continues) await sut(pair.ours, '--continue');

        // Assert
        expect(peerSteps.map((step) => step.exitCode)).toEqual(peerSteps.map(() => 0));
        const group = `HEAD~${groupBack}`;
        expect(git(pair.ours, 'log', '-1', '--format=%B', group)).toBe(
          git(pair.peer, 'log', '-1', '--format=%B', group),
        );
        expect(git(pair.ours, 'rev-parse', `${group}^{tree}`)).toBe(
          git(pair.peer, 'rev-parse', `${group}^{tree}`),
        );
        expect(git(pair.ours, 'reflog', '--format=%gs', 'HEAD')).toBe(
          git(pair.peer, 'reflog', '--format=%gs', 'HEAD'),
        );
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
      });
    });

    describe('When the skipped member ends a group under logging commit hooks', () => {
      const COMMIT_HOOKS = [
        'pre-commit',
        'prepare-commit-msg',
        'commit-msg',
        'post-commit',
        'post-rewrite',
      ];
      const GROUP: ReadonlyArray<Line> = [
        ['pick', 1],
        ['squash', 2],
        ['squash', 3],
      ];

      const startHooked = async (hooks: ReadonlyArray<string>): Promise<void> => {
        await startBoth(T4, GROUP);
        for (const dir of [pair.peer, pair.ours]) {
          installHookLog(dir, hooks);
          truncateHookLog(dir);
        }
      };

      /** The hook log with ids named by first appearance; git's editor template (comment lines, sizes, blanks) is the only difference. */
      const hookLog = (dir: string): ReadonlyArray<string> => {
        const seen: string[] = [];
        const named = (oid: string): string => {
          if (!seen.includes(oid)) seen.push(oid);
          return `<${seen.indexOf(oid)}>`;
        };
        return readHookLog(dir)
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line))
          .map((line) => line.replace(/[0-9a-f]{40}/g, named));
      };

      const skipBoth = async (): Promise<number> => {
        const peer = gitRebaseStep(pair.peer, '--skip');
        await withRepo(pair.ours, (repo) => repo.rebase.skip());
        return peer.exitCode;
      };

      it('Then the hooks fire in git order with git arguments and message bytes (K1, K2)', async () => {
        // Arrange
        await startHooked(COMMIT_HOOKS);
        const sut = skipBoth;

        // Act
        const exitCode = await sut();

        // Assert
        expect(exitCode).toBe(0);
        expect(hookLog(pair.ours)).toEqual(hookLog(pair.peer));
        expect(hookLog(pair.ours).slice(0, 3)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG commit HEAD',
          't-a',
          't-b',
        ]);
        expect(hookLog(pair.ours).filter((line) => line === 'pre-commit')).toEqual([]);
        expect(hookLog(pair.ours).filter((line) => line.startsWith('commit-msg'))).toEqual([]);
      });

      it('Then a rewriting prepare-commit-msg lands with git message and reflog subject (K3)', async () => {
        // Arrange
        await startHooked(['prepare-commit-msg']);
        for (const dir of [pair.peer, pair.ours]) {
          setHookFlag(dir, 'rewrite', 'prepare-commit-msg');
        }
        const sut = skipBoth;

        // Act
        await sut();

        // Assert
        const group = 'HEAD';
        expect(git(pair.ours, 'log', '-1', '--format=%B', group)).toBe(
          git(pair.peer, 'log', '-1', '--format=%B', group),
        );
        expect(git(pair.ours, 'reflog', '--format=%gs', 'HEAD')).toBe(
          git(pair.peer, 'reflog', '--format=%gs', 'HEAD'),
        );
      });

      describe('and prepare-commit-msg refuses (K4)', () => {
        const refuse = async (): Promise<TsgitError['data'] | undefined> => {
          await startHooked(['prepare-commit-msg']);
          for (const dir of [pair.peer, pair.ours]) {
            setHookFlag(dir, 'fail', 'prepare-commit-msg');
          }
          const peer = gitRebaseStep(pair.peer, '--skip');
          expect(peer.exitCode).toBe(1);
          try {
            await withRepo(pair.ours, (repo) => repo.rebase.skip());
          } catch (err) {
            return (err as TsgitError).data;
          }
          return undefined;
        };

        const markers = (dir: string): ReadonlyArray<string> => [
          stateFile(dir, 'current-fixups'),
          stateFile(dir, 'rewritten-pending'),
          String(stateFile(dir, 'amend') === `${oidAt(dir, 'HEAD')}\n`),
          String(existsSync(path.join(dir, '.git', 'REBASE_HEAD'))),
          String(existsSync(path.join(dir, '.git', 'MERGE_MSG'))),
          String(existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD'))),
          git(dir, 'status', '--porcelain'),
        ];

        it('Then the stop keeps git bytes and HEAD stays the group commit', async () => {
          // Arrange
          const sut = refuse;

          // Act
          const data = await sut();

          // Assert
          expect(data).toMatchObject({
            code: 'HOOK_FAILED',
            hook: 'prepare-commit-msg',
            exitCode: 1,
          });
          expect(markers(pair.ours)).toEqual(markers(pair.peer));
          expect(git(pair.ours, 'log', '-1', '--format=%B')).toBe(
            git(pair.peer, 'log', '-1', '--format=%B'),
          );
        });

        it.each(['--continue', '--skip'] as const)(
          'Then %s ends at the group commit with git maps',
          async (step) => {
            // Arrange
            await refuse();
            for (const dir of [pair.peer, pair.ours]) clearHookFlags(dir);
            const sut = tsgitStep;

            // Act
            const peer = gitRebaseStep(pair.peer, step);
            await sut(pair.ours, step);

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
            expect(git(pair.ours, 'log', '-1', '--format=%B')).toBe(
              git(pair.peer, 'log', '-1', '--format=%B'),
            );
          },
        );
      });
    });

    describe('When the skipped member ends a fixup-only group followed by a pick under logging commit hooks (K2)', () => {
      const FIXUP_CHAIN: ReadonlyArray<Line> = [
        ['pick', 1],
        ['fixup', 2],
        ['fixup', 3],
        ['pick', 4],
      ];

      it('Then the whole hook log, message sizes and bytes included, is git byte for byte', async () => {
        // Arrange
        pinTsgitClock();
        await startBoth(T4, FIXUP_CHAIN);
        for (const dir of [pair.peer, pair.ours]) {
          installHookLog(dir, ['prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite']);
          truncateHookLog(dir);
        }
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(readHookLog(pair.ours)).toBe(readHookLog(pair.peer));
        expect(readHookLog(pair.ours)).toContain(
          'prepare-commit-msg COMMIT_EDITMSG commit HEAD\n126\n',
        );
      });
    });

    describe('When the skipped member ends a group under a prepare-commit-msg that empties the message', () => {
      const GROUP: ReadonlyArray<Line> = [
        ['pick', 1],
        ['squash', 2],
        ['squash', 3],
      ];

      const arrangeEmptiedSkip = async (): Promise<number> => {
        await startBoth(T4, GROUP);
        for (const dir of [pair.peer, pair.ours]) {
          installHookLog(dir, ['prepare-commit-msg']);
          setHookFlag(dir, 'empty', 'prepare-commit-msg');
        }
        return gitRebaseStep(pair.peer, '--skip').exitCode;
      };

      const emptiedSkip = async (): Promise<TsgitError['data'] | undefined> => {
        try {
          await withRepo(pair.ours, (repo) => repo.rebase.skip());
        } catch (err) {
          return (err as TsgitError).data;
        }
        return undefined;
      };

      /** tsgit annotates each todo line with its subject; git keeps the supplied text. */
      const bare = (text: string): string => text.replace(/ # .*$/gm, '');

      const stopOf = (dir: string): ReadonlyArray<string> => [
        git(dir, 'log', '-1', '--format=%s'),
        bare(stateFile(dir, 'done')),
        bare(stateFile(dir, 'git-rebase-todo')),
        existsSync(path.join(dir, '.git', 'MERGE_MSG')).toString(),
      ];

      it('Then both keep the stop and tsgit throws EMPTY_COMMIT_MESSAGE', async () => {
        // Arrange
        const peerExit = await arrangeEmptiedSkip();
        const sut = emptiedSkip;

        // Act
        const data = await sut();

        // Assert
        expect(peerExit).toBe(1);
        expect(data).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      });
    });

    describe('When an edit stop is continued over a staged change under logging commit hooks', () => {
      /** git's editor template (comment lines, sizes, blanks) is the only difference between the logs. */
      const commitHookLog = (dir: string): ReadonlyArray<string> =>
        readHookLog(dir)
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line));

      it('Then prepare-commit-msg and post-commit fire with git arguments and message bytes', async () => {
        // Arrange
        await startBoth(T4, [
          ['pick', 1],
          ['edit', 2],
        ]);
        for (const dir of [pair.peer, pair.ours]) {
          installHookLog(dir, ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']);
          truncateHookLog(dir);
          writeFileSync(path.join(dir, 'extra'), 'extra\n');
          git(dir, 'add', 'extra');
        }
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        await sut(pair.ours, '--continue');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(commitHookLog(pair.ours)).toEqual(commitHookLog(pair.peer));
        expect(commitHookLog(pair.ours).slice(0, 2)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          't-b',
        ]);
      });
    });

    describe('When a fixup-only group loses its conflicting member and another fixup follows', () => {
      it('Then both skip into the same group with the same messages and maps', async () => {
        // Arrange
        await startBoth(T4, [
          ['pick', 1],
          ['fixup', 2],
          ['fixup', 3],
          ['fixup', 4],
        ]);
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(git(pair.ours, 'log', '--format=%B', 'main..HEAD')).toBe(
          git(pair.peer, 'log', '--format=%B', 'main..HEAD'),
        );
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(git(pair.ours, 'rev-parse', 'HEAD^{tree}')).toBe(
          git(pair.peer, 'rev-parse', 'HEAD^{tree}'),
        );
      });
    });

    describe('When git stops and tsgit skips, and the reverse (X1)', () => {
      it('Then both end with the same messages and tree', async () => {
        // Arrange
        const lines: ReadonlyArray<Line> = [
          ['pick', 1],
          ['squash', 2],
          ['squash', 3],
          ['pick', 4],
        ];
        for (const dir of [pair.peer, pair.ours]) buildTopic(dir, T4);
        const subjects = ['t-a', 't-b', 't-f', 't-c'];
        gitRebaseTodo(
          pair.peer,
          'main',
          lines.map(
            ([action, nth]) => `${action} ${commitOid(pair.peer, 4, nth)} # ${subjects[nth - 1]}`,
          ),
        );
        await withRepo(pair.ours, (repo) =>
          repo.rebase.run({ upstream: 'main', interactive: instructions(pair.ours, 4, lines) }),
        );
        const sut = tsgitStep;

        // Act
        const crossed = gitRebaseStep(pair.ours, '--skip');
        await sut(pair.peer, '--skip');

        // Assert
        expect(crossed.exitCode).toBe(0);
        expect(git(pair.ours, 'log', '-2', '--format=%B')).toBe(
          git(pair.peer, 'log', '-2', '--format=%B'),
        );
        expect(git(pair.ours, 'rev-parse', 'HEAD^{tree}')).toBe(
          git(pair.peer, 'rev-parse', 'HEAD^{tree}'),
        );
      });
    });

    describe('When a reword keeps the message between two picks', () => {
      it('Then post-rewrite amend maps the picked commit to the amended one, as git does', async () => {
        // Arrange
        pinTsgitClock();
        const sut = startBoth;

        // Act
        await sut(T4, [
          ['pick', 1],
          ['reword', 2],
          ['pick', 4],
        ]);

        // Assert
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(groupsOf(pair.peer).map((group) => group[0])).toEqual(['== amend', '== rebase']);
      });
    });

    describe('When a reword supplies a new subject', () => {
      it('Then the reflog and post-rewrite amend match git', async () => {
        // Arrange
        const T2 = T3.slice(0, 1).concat([['b', 'b\n']]);
        for (const dir of [pair.peer, pair.ours]) buildTopic(dir, T2);
        const todo = [1, 2].map(
          (nth) => `${nth === 1 ? 'pick' : 'reword'} ${commitOid(pair.peer, 2, nth)}`,
        );
        gitRebaseTodo(pair.peer, 'main', todo, `sh -c 'echo "new subject" > "$0"'`);
        pinTsgitClock();
        const sut = withRepo;

        // Act
        await sut(pair.ours, (repo) =>
          repo.rebase.run({
            upstream: 'main',
            interactive: [
              { action: 'pick', oid: commitOid(pair.ours, 2, 1) },
              { action: 'reword', oid: commitOid(pair.ours, 2, 2), message: 'new subject' },
            ],
          }),
        );

        // Assert
        const subjects = (dir: string): string =>
          git(dir, 'reflog', '-n', '3', '--format=%gs', 'HEAD').trim();
        expect(subjects(pair.ours)).toBe(subjects(pair.peer));
        expect(subjects(pair.peer).split('\n')[1]).toBe('rebase (reword): new subject');
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(groupsOf(pair.peer).map((group) => group[0])).toEqual(['== amend', '== rebase']);
      });
    });

    describe('When a reword is amended under a commit-msg hook that empties the message', () => {
      const arrangeRewordEmptied = (): number => {
        const T2 = T3.slice(0, 1).concat([['b', 'b\n']]);
        for (const dir of [pair.peer, pair.ours]) {
          buildTopic(dir, T2);
          installHookLog(dir, ['commit-msg']);
          setHookFlag(dir, 'empty', 'commit-msg');
        }
        const todo = [1, 2].map(
          (nth) => `${nth === 1 ? 'pick' : 'reword'} ${commitOid(pair.peer, 2, nth)}`,
        );
        return gitRebaseTodo(pair.peer, 'main', todo, `sh -c 'echo "new subject" > "$0"'`).exitCode;
      };

      const rewordEmptied = async (): Promise<TsgitError['data'] | undefined> => {
        try {
          await withRepo(pair.ours, (repo) =>
            repo.rebase.run({
              upstream: 'main',
              interactive: [
                { action: 'pick', oid: commitOid(pair.ours, 2, 1) },
                { action: 'reword', oid: commitOid(pair.ours, 2, 2), message: 'new subject' },
              ],
            }),
          );
        } catch (err) {
          return (err as TsgitError).data;
        }
        return undefined;
      };

      /** git keeps the supplied todo verbatim; tsgit annotates each line with its subject. */
      const bare = (text: string): string => text.replace(/ # .*$/gm, '');

      const stopOf = (dir: string): ReadonlyArray<string> => [
        git(dir, 'log', '-1', '--format=%s'),
        bare(stateFile(dir, 'done')),
        bare(stateFile(dir, 'git-rebase-todo')),
        stateFile(dir, 'stopped-sha'),
        readFileSync(path.join(dir, '.git', 'REBASE_HEAD'), 'utf8'),
      ];

      it('Then both stop on the picked commit with the same resumable state', async () => {
        // Arrange
        const peerExit = arrangeRewordEmptied();
        const sut = rewordEmptied;

        // Act
        const data = await sut();

        // Assert
        expect(peerExit).toBe(1);
        expect(data).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
      });
    });

    describe.each([
      { member: 'pick' as const },
      { member: 'squash' as const },
      { member: 'fixup' as const },
    ])('When a conflicting $member is skipped before a reword', ({ member }) => {
      it('Then post-rewrite fires amend for the reword after the skip, as git does', async () => {
        // Arrange
        pinTsgitClock();
        await startBoth(T3, [
          ['pick', 1],
          [member, 2],
          ['reword', 3],
        ]);
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut(pair.ours, '--skip');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(groupsOf(pair.peer).map((group) => group[0])).toContain('== amend');
      });
    });

    describe('When a flat rebase is skipped at its third commit (A14)', () => {
      it('Then post-rewrite maps the skipped commit to the previous rewrite, as git does', async () => {
        // Arrange
        for (const dir of [pair.peer, pair.ours]) buildTopic(dir, T4);
        tryRunGitWithExit(['-C', pair.peer, 'rebase', 'main'], {
          env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
        });
        const repo = await openRepository({ cwd: pair.ours });
        await repo.rebase.run({ upstream: 'main' });
        const sut = repo.rebase;

        // Act
        const peer = gitRebaseStep(pair.peer, '--skip');
        await sut.skip();
        await repo.dispose();

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(groupsOf(pair.ours)).toEqual(groupsOf(pair.peer));
        expect(targets(pair.ours)).toEqual([['<0>', '<1>', '<1>', '<2>']]);
      });
    });

    describe('When an interactive rebase picks onto a moved upstream under logging commit hooks (J3, J4, J13)', () => {
      const COMMIT_HOOKS = [
        'pre-commit',
        'prepare-commit-msg',
        'commit-msg',
        'post-commit',
        'post-rewrite',
      ];
      const J_TOPIC: ReadonlyArray<FileSpec> = [
        ['a', 'a\n'],
        ['b', 'b\n'],
        ['c', 'c\n'],
      ];
      const NEW_SUBJECT = 'new subject';
      const NEW_SUBJECT_EDITOR = `sh -c 'echo "${NEW_SUBJECT}" > "$0"'`;
      const LINE_2_SUBJECT = 't-b';
      const KEEP_MESSAGE = 'true';
      const EDITOR_TEMPLATE = '\n# Please enter the commit message';

      const prepare = (): void => {
        pinTsgitClock();
        for (const dir of [pair.peer, pair.ours]) {
          buildTopic(dir, J_TOPIC);
          installHookLog(dir, COMMIT_HOOKS);
          truncateHookLog(dir);
        }
      };

      const gitTodo = (dir: string, verbs: ReadonlyArray<Verb>): ReadonlyArray<string> =>
        verbs.map((verb, index) => {
          const oid = commitOid(dir, 3, index + 1);
          return `${verb} ${oid} # ${git(dir, 'log', '-1', '--format=%s', oid).trim()}`;
        });

      /** tsgit's todo; `squashMessage` is the text git's editor writes on the last squash. */
      const tsgitTodo = (dir: string, verbs: ReadonlyArray<Verb>, squashMessage?: string) =>
        verbs.map((verb, index) => {
          const oid = commitOid(dir, 3, index + 1);
          if (verb === 'reword') return { action: verb, oid, message: NEW_SUBJECT };
          if (verb === 'squash' && squashMessage !== undefined) {
            return { action: verb, oid, message: squashMessage };
          }
          return { action: verb, oid };
        });

      const startBothHooked = async (
        upstream: string,
        verbs: ReadonlyArray<Verb>,
        editor = NEW_SUBJECT_EDITOR,
        squashMessage?: string,
      ): Promise<{ peerExit: number; error: TsgitError['data'] | undefined }> => {
        const peer = gitRebaseTodo(pair.peer, upstream, gitTodo(pair.peer, verbs), editor);
        try {
          await withRepo(pair.ours, (repo) =>
            repo.rebase.run({
              upstream,
              interactive: tsgitTodo(pair.ours, verbs, squashMessage),
            }),
          );
          return { peerExit: peer.exitCode, error: undefined };
        } catch (err) {
          return { peerExit: peer.exitCode, error: (err as TsgitError).data };
        }
      };

      const hookNames = (dir: string): ReadonlyArray<string> =>
        readHookLog(dir)
          .split('\n')
          .filter((line) => /^[a-z-]+( |$)/.test(line) && !line.startsWith('#'))
          .map((line) => line.split(' ')[0] as string);

      const fullLog = (dir: string): ReadonlyArray<string> => {
        const seen: string[] = [];
        const named = (oid: string): string => {
          if (!seen.includes(oid)) seen.push(oid);
          return `<${seen.indexOf(oid)}>`;
        };
        return readHookLog(dir)
          .split('\n')
          .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line))
          .map((line) => line.replace(/[0-9a-f]{40}/g, named));
      };

      it('Then all-pick, reword and edit lines fire the same hook log as git (J3)', async () => {
        // Arrange
        prepare();
        const sut = startBothHooked;

        // Act
        const started = await sut('main', ['pick', 'reword', 'edit']);

        // Assert
        expect(started.peerExit).toBe(0);
        expect(started.error).toBeUndefined();
        expect(fullLog(pair.ours)).toEqual(fullLog(pair.peer));
        expect(hookNames(pair.ours)).toEqual(hookNames(pair.peer));
        expect(git(pair.ours, 'reflog', '--format=%gs', 'HEAD')).toBe(
          git(pair.peer, 'reflog', '--format=%gs', 'HEAD'),
        );
      });

      it('Then an edit stop continues with the same hook log as git (J3)', async () => {
        // Arrange
        prepare();
        await startBothHooked('main', ['pick', 'edit', 'pick']);
        for (const dir of [pair.peer, pair.ours]) truncateHookLog(dir);
        const sut = tsgitStep;

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        await sut(pair.ours, '--continue');

        // Assert
        expect(peer.exitCode).toBe(0);
        expect(fullLog(pair.ours)).toEqual(fullLog(pair.peer));
        expect(git(pair.ours, 'reflog', '--format=%gs', 'HEAD')).toBe(
          git(pair.peer, 'reflog', '--format=%gs', 'HEAD'),
        );
      });

      it('Then picks that fast-forward fire no hook and leave COMMIT_EDITMSG alone (J4)', async () => {
        // Arrange
        prepare();
        const fork = oidAt(pair.ours, 'main~1');
        const editMsg = (dir: string): string =>
          readFileSync(path.join(dir, '.git', 'COMMIT_EDITMSG'), 'utf8');
        const before = editMsg(pair.ours);
        const sut = startBothHooked;

        // Act
        const started = await sut(fork, ['pick', 'pick', 'pick']);

        // Assert
        expect(started.peerExit).toBe(0);
        expect(started.error).toBeUndefined();
        expect(readHookLog(pair.ours)).toBe('');
        expect(readHookLog(pair.peer)).toBe('');
        expect(editMsg(pair.ours)).toBe(before);
        expect(editMsg(pair.peer)).toBe(before);
      });

      const STOP_STATE_FILES: ReadonlyArray<string> = [
        'message',
        'done',
        'git-rebase-todo',
        'git-rebase-todo.backup',
        'amend',
        'stopped-sha',
        'author-script',
        'patch',
        'rewritten-list',
        'msgnum',
        'end',
      ];
      const STOP_MARKERS: ReadonlyArray<string> = [
        'CHERRY_PICK_HEAD',
        'MERGE_MSG',
        'COMMIT_EDITMSG',
        'REBASE_HEAD',
        'AUTO_MERGE',
        'ORIG_HEAD',
      ];
      const oidFree = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
        lines.map((text) => text.replace(/[0-9a-f]{40}/g, '<oid>'));

      const fileOrAbsent = (file: string): string =>
        existsSync(file) ? readFileSync(file, 'utf8') : '<absent>';

      const stopState = (dir: string): ReadonlyArray<string> => [
        ...STOP_STATE_FILES.map((name) =>
          fileOrAbsent(path.join(dir, '.git', 'rebase-merge', name)),
        ),
        git(dir, 'rev-parse', 'HEAD'),
        git(dir, 'ls-files', '-s'),
        git(dir, 'status', '--porcelain'),
        ...STOP_MARKERS.map((name) => fileOrAbsent(path.join(dir, '.git', name))),
      ];

      it.each(['pick', 'edit', 'reword'] as const)(
        'Then a refusing hook on the %s line stops with git state files (J13)',
        async (verb) => {
          // Arrange
          prepare();
          for (const dir of [pair.peer, pair.ours]) {
            setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', LINE_2_SUBJECT);
          }
          const sut = startBothHooked;

          // Act
          const started = await sut('main', ['pick', verb, 'pick']);

          // Assert
          expect(started.peerExit).toBe(1);
          expect(started.error).toMatchObject({
            code: 'HOOK_FAILED',
            hook: 'prepare-commit-msg',
            exitCode: 1,
          });
          expect(
            stopState(pair.ours).map((text) => text.replace(/[0-9a-f]{40}/g, '<oid>')),
          ).toEqual(stopState(pair.peer).map((text) => text.replace(/[0-9a-f]{40}/g, '<oid>')));
          expect(git(pair.ours, 'rev-parse', 'HEAD')).toBe(git(pair.peer, 'rev-parse', 'HEAD'));
        },
      );

      const VALUELESS_CLEANUP = '[commit]\n\tcleanup\n';
      const addValuelessCleanup = (): void => {
        for (const dir of [pair.peer, pair.ours]) {
          appendFileSync(path.join(dir, '.git', 'config'), VALUELESS_CLEANUP);
        }
      };
      const tsgitRefusal = async (step: Step): Promise<TsgitError['data'] | undefined> => {
        try {
          await withRepo(pair.ours, step);
          return undefined;
        } catch (err) {
          return (err as TsgitError).data;
        }
      };
      const sameStop = (): void => {
        expect(oidFree(stopState(pair.ours))).toEqual(oidFree(stopState(pair.peer)));
        expect(git(pair.ours, 'rev-parse', 'HEAD')).toBe(git(pair.peer, 'rev-parse', 'HEAD'));
      };
      /** A flat `git rebase main` whose second pick the hook refuses. */
      const refusedPlainStop = async (): Promise<void> => {
        prepare();
        for (const dir of [pair.peer, pair.ours]) {
          setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', LINE_2_SUBJECT);
        }
        tryRunGitWithExit(['-C', pair.peer, 'rebase', 'main'], {
          env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
        });
        await tsgitRefusal((repo) => repo.rebase.run({ upstream: 'main' }));
        for (const dir of [pair.peer, pair.ours]) clearHookFlags(dir);
      };
      const refusedInteractiveStop = async (verb: Verb): Promise<void> => {
        prepare();
        for (const dir of [pair.peer, pair.ours]) {
          setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', LINE_2_SUBJECT);
        }
        await startBothHooked('main', ['pick', verb, 'pick']);
        for (const dir of [pair.peer, pair.ours]) clearHookFlags(dir);
      };
      const editStop = async (): Promise<void> => {
        prepare();
        await startBothHooked('main', ['pick', 'edit', 'pick']);
      };
      /** T3's second pick conflicts on `f`; git's todo carries the subjects tsgit writes. */
      const conflictStop = async (): Promise<void> => {
        pinTsgitClock();
        for (const dir of [pair.peer, pair.ours]) buildTopic(dir, T3);
        await startBothHooked('main', ['pick', 'pick', 'pick']);
      };

      it.each([
        ['plain', []],
        ['interactive', ['-i']],
      ] as const)(
        'Then a valueless commit.cleanup refuses a %s autostash run with the autostash kept, as git does',
        async (_mode, flags) => {
          // Arrange
          prepare();
          addValuelessCleanup();
          for (const dir of [pair.peer, pair.ours]) writeWork(dir, 'f', 'dirty\n');
          const interactive =
            flags.length === 0
              ? {}
              : { interactive: tsgitTodo(pair.ours, ['pick', 'pick', 'pick']) };
          const sut = tsgitRefusal;

          // Act
          const peer = tryRunGitWithExit(
            ['-C', pair.peer, 'rebase', ...flags, '--autostash', 'main'],
            { env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: 'true' } },
          );
          const error = await sut((repo) =>
            repo.rebase.run({ upstream: 'main', autostash: true, ...interactive }),
          );

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
          const autostashOf = (dir: string): string =>
            readFileSync(path.join(dir, '.git', 'rebase-merge', 'autostash'), 'utf8').trim();
          for (const dir of [pair.peer, pair.ours]) {
            expect(readdirSync(path.join(dir, '.git', 'rebase-merge'))).toEqual(['autostash']);
          }
          const stashShape = (dir: string): ReadonlyArray<string> => [
            git(dir, 'rev-parse', `${autostashOf(dir)}^1`, `${autostashOf(dir)}^{tree}`),
            git(dir, 'status', '--porcelain'),
            git(dir, 'stash', 'list'),
            readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8'),
            fileOrAbsent(path.join(dir, '.git', 'ORIG_HEAD')),
            fileOrAbsent(path.join(dir, '.git', 'REBASE_HEAD')),
          ];
          expect(stashShape(pair.ours)).toEqual(stashShape(pair.peer));
        },
      );

      it.each([
        ['diff.x.textconv', '[diff "x"]\n\ttextconv\n', 'CONFIG_MISSING_VALUE', []],
        ['diff.x.textconv', '[diff "x"]\n\ttextconv\n', 'CONFIG_MISSING_VALUE', ['-i']],
        ['diff.renamelimit', '[diff]\n\trenameLimit = bogus\n', 'CONFIG_BAD_NUMERIC_VALUE', []],
        ['diff.renamelimit', '[diff]\n\trenameLimit = bogus\n', 'CONFIG_BAD_NUMERIC_VALUE', ['-i']],
      ] as const)(
        'Then a broken %s refuses an autostash run over a dirty tree before stashing, as git does',
        async (key, config, code, flags) => {
          // Arrange
          prepare();
          for (const dir of [pair.peer, pair.ours]) {
            appendFileSync(path.join(dir, '.git', 'config'), config);
            writeWork(dir, 'a', 'dirty\n');
          }
          const interactive =
            flags.length === 0
              ? {}
              : { interactive: tsgitTodo(pair.ours, ['pick', 'pick', 'pick']) };
          const sut = tsgitRefusal;

          // Act
          const peer = tryRunGitWithExit(
            ['-C', pair.peer, 'rebase', ...flags, '--autostash', 'main'],
            { env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: 'true' } },
          );
          const error = await sut((repo) =>
            repo.rebase.run({ upstream: 'main', autostash: true, ...interactive }),
          );

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(peer.stderr).toContain('Cannot autostash');
          expect(error).toMatchObject({ code, key });
          const refusedShape = (dir: string): ReadonlyArray<string> => [
            readFileSync(path.join(dir, 'a'), 'utf8'),
            readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8'),
            String(existsSync(path.join(dir, '.git', 'rebase-merge'))),
            String(tryRunGit(['-C', dir, 'rev-parse', '-q', '--verify', 'refs/stash']).ok),
          ];
          expect(refusedShape(pair.ours)).toEqual(refusedShape(pair.peer));
          expect(refusedShape(pair.peer)).toEqual([
            'dirty\n',
            'ref: refs/heads/topic\n',
            'false',
            'false',
          ]);
        },
      );

      /** Packs `dir`'s objects behind a multi-pack-index whose signature git and tsgit both refuse. */
      const corruptPrimaryMidx = (dir: string): void => {
        git(dir, 'repack', '-q', '-a', '-d');
        git(dir, 'multi-pack-index', 'write');
        mutateMidxOrThrow(
          path.join(dir, '.git', 'objects', 'pack', 'multi-pack-index'),
          flipSignature,
        );
      };
      /** Lists a packed copy of `dir` as an alternate whose multi-pack-index is refused. */
      const corruptAlternateMidx = (dir: string): void => {
        const alternate = path.join(dir, '.git', 'alternate.git');
        runGit(['clone', '-q', '--no-local', '--bare', dir, alternate]);
        git(alternate, 'multi-pack-index', 'write');
        mutateMidxOrThrow(
          path.join(alternate, 'objects', 'pack', 'multi-pack-index'),
          flipSignature,
        );
        writeFileSync(
          path.join(dir, '.git', 'objects', 'info', 'alternates'),
          `${path.join(alternate, 'objects')}\n`,
        );
      };
      const dropCorruptMidx = (dir: string): void => {
        for (const objects of [
          path.join(dir, '.git', 'objects'),
          path.join(dir, '.git', 'alternate.git', 'objects'),
        ]) {
          rmSync(path.join(objects, 'pack', 'multi-pack-index'), { force: true });
        }
      };
      const resolveF = (): void => {
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'f', 'RESOLVED\n');
          git(dir, 'add', 'f');
        }
      };

      it.each([
        {
          stop: 'an unresolved conflict',
          store: 'primary',
          resolve: (): void => {},
          corrupt: corruptPrimaryMidx,
          exit: 1,
          refusal: { code: 'MERGE_HAS_CONFLICTS', paths: ['f'] },
        },
        {
          stop: 'a resolved conflict',
          store: 'primary',
          resolve: resolveF,
          corrupt: corruptPrimaryMidx,
          exit: 128,
          refusal: { code: 'INVALID_MULTI_PACK_INDEX', check: 'signature' },
        },
        {
          stop: 'a resolved conflict',
          store: 'alternate',
          resolve: resolveF,
          corrupt: corruptAlternateMidx,
          exit: 128,
          refusal: { code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' },
        },
      ])(
        'Then --continue of $stop over a broken $store store and a valueless commit.cleanup refuses as git does',
        async ({ resolve, corrupt, exit, refusal }) => {
          // Arrange
          await conflictStop();
          resolve();
          for (const dir of [pair.peer, pair.ours]) corrupt(dir);
          addValuelessCleanup();
          const sut = tsgitRefusal;

          // Act
          const peer = gitRebaseStep(pair.peer, '--continue');
          const error = await sut((repo) => repo.rebase.continue());

          // Assert
          expect(peer.exitCode).toBe(exit);
          expect(error).toMatchObject(refusal);
          // git itself cannot read the stop's status over the refused multi-pack-index
          for (const dir of [pair.peer, pair.ours]) dropCorruptMidx(dir);
          sameStop();
        },
      );

      it('Then a valueless commit.cleanup lets an unstaged change refuse --continue first, as git does', async () => {
        // Arrange
        await refusedInteractiveStop('pick');
        addValuelessCleanup();
        for (const dir of [pair.peer, pair.ours]) writeWork(dir, 'a', 'changed\n');
        const sut = tsgitRefusal;

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        const error = await sut((repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(error).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['a'], untracked: [] });
        sameStop();
      });

      it('Then a valueless commit.cleanup lets an unresolved conflict refuse --continue first, as git does', async () => {
        // Arrange
        await conflictStop();
        addValuelessCleanup();
        const sut = tsgitRefusal;

        // Act
        const peer = gitRebaseStep(pair.peer, '--continue');
        const error = await sut((repo) => repo.rebase.continue());

        // Assert
        expect(peer.exitCode).toBe(1);
        expect(error).toMatchObject({ code: 'MERGE_HAS_CONFLICTS', paths: ['f'] });
        sameStop();
      });

      it.each([
        ['a flat hook-refused pick', refusedPlainStop],
        ['an interactive hook-refused pick', () => refusedInteractiveStop('pick')],
        ['an edit', editStop],
        ['an interactive conflict', conflictStop],
      ] as const)(
        'Then a valueless commit.cleanup refuses --skip of %s stop after the reset, as git does',
        async (_stop, stopOn) => {
          // Arrange
          await stopOn();
          addValuelessCleanup();
          const sut = tsgitRefusal;

          // Act
          const peer = gitRebaseStep(pair.peer, '--skip');
          const error = await sut((repo) => repo.rebase.skip());

          // Assert
          expect(peer.exitCode).toBe(128);
          expect(error).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'commit.cleanup' });
          sameStop();
        },
      );

      const bodyOf = (dir: string): string => git(dir, 'log', '-1', '--format=%B');
      const reflogOf = (dir: string): string => git(dir, 'reflog', '--format=%gs', 'HEAD');
      const fork = (): string => oidAt(pair.ours, 'main~1');

      it.each([
        ['fixup', ['pick', 'fixup']],
        ['squash', ['pick', 'squash']],
        ['fixup then squash', ['pick', 'fixup', 'squash']],
      ] as const)(
        'Then a hook appending a comment on a %s group fires the same pairs and commits the same bytes (J18)',
        async (_title, verbs) => {
          // Arrange
          prepare();
          for (const dir of [pair.peer, pair.ours])
            setHookFlag(dir, 'append', 'prepare-commit-msg');
          const sut = startBothHooked;

          // Act
          const started = await sut(fork(), verbs, KEEP_MESSAGE);

          // Assert
          expect(started.peerExit).toBe(0);
          expect(started.error).toBeUndefined();
          expect(fullLog(pair.ours)).toEqual(fullLog(pair.peer));
          expect(bodyOf(pair.ours)).toBe(bodyOf(pair.peer));
          expect(reflogOf(pair.ours)).toBe(reflogOf(pair.peer));
        },
      );

      it.each([
        ['fixup-only', ['pick', 'fixup', 'fixup']],
        ['squash then fixup', ['pick', 'squash', 'fixup']],
        ['fixup then squash', ['pick', 'fixup', 'squash']],
      ] as const)(
        'Then a %s group closing the todo leaves the REBASE_HEAD git leaves',
        async (_title, verbs) => {
          // Arrange
          prepare();
          const rebaseHeadOf = (dir: string): string =>
            fileOrAbsent(path.join(dir, '.git', 'REBASE_HEAD'));
          const sut = startBothHooked;

          // Act
          const started = await sut('main', verbs, KEEP_MESSAGE);

          // Assert
          expect(started.peerExit).toBe(0);
          expect(started.error).toBeUndefined();
          expect(rebaseHeadOf(pair.ours)).toBe(rebaseHeadOf(pair.peer));
        },
      );

      it('Then a last squash given its own message hands the hook the template and commits that message, as git does with an editor (J18)', async () => {
        // Arrange
        prepare();
        for (const dir of [pair.peer, pair.ours]) setHookFlag(dir, 'append', 'prepare-commit-msg');
        const sut = startBothHooked;

        // Act
        const started = await sut(
          fork(),
          ['pick', 'squash'],
          NEW_SUBJECT_EDITOR,
          `${NEW_SUBJECT}\n`,
        );

        // Assert
        expect(started.peerExit).toBe(0);
        expect(started.error).toBeUndefined();
        expect(fullLog(pair.ours)).toEqual(fullLog(pair.peer));
        expect(bodyOf(pair.ours)).toBe(bodyOf(pair.peer));
        expect(reflogOf(pair.ours)).toBe(reflogOf(pair.peer));
        expect(readFileSync(path.join(pair.ours, '.git', 'COMMIT_EDITMSG'), 'utf8')).toBe(
          readFileSync(path.join(pair.peer, '.git', 'COMMIT_EDITMSG'), 'utf8'),
        );
      });

      it.each([
        ['fixup', ['pick', 'fixup']],
        ['fixup then squash', ['pick', 'fixup', 'squash']],
      ] as const)(
        'Then commit.cleanup=strip cleans every meld of a %s group as git does (J18)',
        async (_title, verbs) => {
          // Arrange
          prepare();
          for (const dir of [pair.peer, pair.ours]) {
            git(dir, 'config', 'commit.cleanup', 'strip');
            setHookFlag(dir, 'append', 'prepare-commit-msg');
          }
          const sut = startBothHooked;

          // Act
          const started = await sut(fork(), verbs, KEEP_MESSAGE);

          // Assert
          expect(started.peerExit).toBe(0);
          expect(bodyOf(pair.ours)).toBe(bodyOf(pair.peer));
          expect(reflogOf(pair.ours)).toBe(reflogOf(pair.peer));
        },
      );

      const meldStopState = (dir: string): ReadonlyArray<string> => [
        ...[
          'message',
          'done',
          'git-rebase-todo',
          'current-fixups',
          'message-squash',
          'message-fixup',
          'rewritten-pending',
          'rewritten-list',
          'amend',
          'stopped-sha',
          'author-script',
          'patch',
          'msgnum',
          'end',
          'git-rebase-todo.backup',
        ].map((name) => {
          const file = path.join(dir, '.git', 'rebase-merge', name);
          return existsSync(file) ? readFileSync(file, 'utf8') : '<absent>';
        }),
        git(dir, 'rev-parse', 'HEAD'),
        git(dir, 'ls-files', '-s'),
        ...[
          'REBASE_HEAD',
          'MERGE_MSG',
          'COMMIT_EDITMSG',
          'CHERRY_PICK_HEAD',
          'AUTO_MERGE',
          'ORIG_HEAD',
        ].map((name) => {
          const file = path.join(dir, '.git', name);
          // git appends its editor template to the message; tsgit writes the message only
          return existsSync(file)
            ? (readFileSync(file, 'utf8').split(EDITOR_TEMPLATE)[0] as string)
            : '<absent>';
        }),
      ];

      it.each([
        ['fixup', 'fixup', 't-a'],
        ['squash', 'squash', '# This is a combination of 2 commits.'],
      ] as const)(
        'Then a refusing hook on the last %s meld stops with git state files, and continuing matches (J18)',
        async (_title, verb, firstLine) => {
          // Arrange
          prepare();
          for (const dir of [pair.peer, pair.ours]) {
            setHookFlag(dir, 'refuse-subject', 'prepare-commit-msg', firstLine);
          }
          const started = await startBothHooked(fork(), ['pick', verb], KEEP_MESSAGE);
          const stopped = oidFree(meldStopState(pair.ours));
          const stoppedPeer = meldStopState(pair.peer);
          for (const dir of [pair.peer, pair.ours]) clearHookFlags(dir);
          const sut = tsgitStep;

          // Act
          const peer = gitRebaseStep(pair.peer, '--continue');
          await sut(pair.ours, '--continue');

          // Assert
          expect(started.peerExit).toBe(1);
          expect(started.error).toMatchObject({ code: 'HOOK_FAILED', hook: 'prepare-commit-msg' });
          expect(stopped).toEqual(oidFree(stoppedPeer));
          expect(peer.exitCode).toBe(0);
          expect(bodyOf(pair.ours)).toBe(bodyOf(pair.peer));
        },
      );

      it('Then a hook emptying the last fixup meld commits an empty message as git does (J18)', async () => {
        // Arrange
        prepare();
        for (const dir of [pair.peer, pair.ours]) setHookFlag(dir, 'empty', 'prepare-commit-msg');
        const sut = startBothHooked;

        // Act
        const started = await sut(fork(), ['pick', 'fixup'], KEEP_MESSAGE);

        // Assert
        expect(started.peerExit).toBe(0);
        expect(started.error).toBeUndefined();
        expect(bodyOf(pair.ours)).toBe(bodyOf(pair.peer));
        expect(reflogOf(pair.ours)).toBe(reflogOf(pair.peer));
      });

      it('Then a hook emptying the last squash meld refuses and leaves the meld stop as git does (J18)', async () => {
        // Arrange
        prepare();
        for (const dir of [pair.peer, pair.ours]) setHookFlag(dir, 'empty', 'prepare-commit-msg');
        const sut = startBothHooked;

        // Act
        const started = await sut(fork(), ['pick', 'squash'], KEEP_MESSAGE);

        // Assert
        expect(started.peerExit).toBe(1);
        expect(started.error).toMatchObject({ code: 'EMPTY_COMMIT_MESSAGE' });
        expect(oidFree(meldStopState(pair.ours))).toEqual(oidFree(meldStopState(pair.peer)));
      });
    });

    describe('When a reword amends under logging commit hooks', () => {
      const COMMIT_HOOKS = [
        'pre-commit',
        'prepare-commit-msg',
        'commit-msg',
        'post-commit',
        'post-rewrite',
      ];
      const T2 = T3.slice(0, 1).concat([['b', 'b\n']]);
      const NEW_SUBJECT_EDITOR = `sh -c 'echo "new subject" > "$0"'`;

      const prepare = (): void => {
        for (const dir of [pair.peer, pair.ours]) {
          buildTopic(dir, T2);
          installHookLog(dir, COMMIT_HOOKS);
          truncateHookLog(dir);
        }
      };

      const rewordLines = (dir: string): ReadonlyArray<string> => [
        `pick ${commitOid(dir, 2, 1)} # t-a`,
        `reword ${commitOid(dir, 2, 2)} # t-b`,
      ];

      const startReword = async (): Promise<unknown> => {
        gitRebaseTodo(pair.peer, 'main', rewordLines(pair.peer), NEW_SUBJECT_EDITOR);
        try {
          await withRepo(pair.ours, (repo) =>
            repo.rebase.run({
              upstream: 'main',
              interactive: [
                { action: 'pick', oid: commitOid(pair.ours, 2, 1) },
                { action: 'reword', oid: commitOid(pair.ours, 2, 2), message: 'new subject' },
              ],
            }),
          );
          return undefined;
        } catch (err) {
          return (err as TsgitError).data;
        }
      };

      /** The hook log from the amend's first hook, ids named by first appearance; git's editor template (comment lines, sizes, blanks) is the only difference. */
      const amendLog = (dir: string): ReadonlyArray<string> => {
        const lines = readHookLog(dir).split('\n');
        const seen: string[] = [];
        const named = (oid: string): string => {
          if (!seen.includes(oid)) seen.push(oid);
          return `<${seen.indexOf(oid)}>`;
        };
        return lines
          .slice(Math.max(0, lines.indexOf('pre-commit')))
          .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line))
          .map((line) => line.replace(/[0-9a-f]{40}/g, named));
      };

      const reflogSubjects = (dir: string): string =>
        git(dir, 'reflog', '-n', '3', '--format=%gs', 'HEAD').trim();

      it('Then the hooks fire in git order with git arguments and message bytes', async () => {
        // Arrange
        prepare();
        const sut = startReword;

        // Act
        await sut();

        // Assert
        expect(amendLog(pair.ours)).toEqual(amendLog(pair.peer));
        expect(amendLog(pair.ours).slice(0, 8)).toEqual([
          'pre-commit',
          'prepare-commit-msg COMMIT_EDITMSG commit HEAD',
          't-b',
          'commit-msg COMMIT_EDITMSG',
          'new subject',
          'post-commit',
          'post-rewrite amend',
          '<0> <1>',
        ]);
      });

      it('Then a commit-msg rewrite lands in the commit and the reflog', async () => {
        // Arrange
        prepare();
        for (const dir of [pair.peer, pair.ours]) setHookFlag(dir, 'rewrite', 'commit-msg');
        const sut = startReword;

        // Act
        await sut();

        // Assert
        for (const dir of [pair.peer, pair.ours]) {
          expect(git(dir, 'log', '-1', '--format=%B', 'topic').trim()).toBe(
            'rewritten by commit-msg',
          );
        }
        expect(reflogSubjects(pair.ours)).toBe(reflogSubjects(pair.peer));
        expect(reflogSubjects(pair.peer).split('\n')[1]).toBe(
          'rebase (reword): rewritten by commit-msg',
        );
      });

      it('Then a file staged by pre-commit lands in the amended tree', async () => {
        // Arrange
        prepare();
        for (const dir of [pair.peer, pair.ours]) setHookFlag(dir, 'stage', 'pre-commit');
        const sut = startReword;

        // Act
        await sut();

        // Assert
        const files = (dir: string): string => git(dir, 'ls-tree', '-r', '--name-only', 'topic');
        expect(files(pair.peer)).toContain('z');
        expect(files(pair.ours)).toBe(files(pair.peer));
      });

      describe.each(['pre-commit', 'prepare-commit-msg', 'commit-msg'])(
        'and %s exits 1',
        (hook) => {
          const refuse = async (): Promise<unknown> => {
            prepare();
            for (const dir of [pair.peer, pair.ours]) {
              setHookFlag(dir, 'fail', hook, hook === 'prepare-commit-msg' ? 'commit' : '');
            }
            return startReword();
          };

          it('Then the rebase stops on the picked commit and throws', async () => {
            // Arrange
            const sut = refuse;

            // Act
            const data = await sut();

            // Assert
            expect(data).toMatchObject({ code: 'HOOK_FAILED', hook, exitCode: 1 });
            for (const dir of [pair.peer, pair.ours]) {
              expect(existsSync(path.join(dir, '.git', 'rebase-merge', 'amend'))).toBe(false);
              expect(existsSync(path.join(dir, '.git', 'REBASE_HEAD'))).toBe(true);
            }
            expect(stateFile(pair.ours, 'stopped-sha')).toBe(stateFile(pair.peer, 'stopped-sha'));
            expect(git(pair.ours, 'rev-parse', 'HEAD^{tree}')).toBe(
              git(pair.peer, 'rev-parse', 'HEAD^{tree}'),
            );
            expect(reflogSubjects(pair.ours)).toBe(reflogSubjects(pair.peer));
            expect(amendLog(pair.ours)).toEqual(amendLog(pair.peer));
          });

          it('Then continue keeps the picked commit and maps it with post-rewrite rebase only', async () => {
            // Arrange
            await refuse();
            for (const dir of [pair.peer, pair.ours]) {
              clearHookFlags(dir);
              truncateHookLog(dir);
            }
            const sut = tsgitStep;

            // Act
            const peer = gitRebaseStep(pair.peer, '--continue');
            await sut(pair.ours, '--continue');

            // Assert
            expect(peer.exitCode).toBe(0);
            expect(readHookLog(pair.ours).split('\n')).not.toContain('post-rewrite amend');
            expect(amendLog(pair.ours)).toEqual(amendLog(pair.peer));
            expect(git(pair.ours, 'rev-parse', 'topic^{tree}')).toBe(
              git(pair.peer, 'rev-parse', 'topic^{tree}'),
            );
            expect(reflogSubjects(pair.ours)).toBe(reflogSubjects(pair.peer));
          });

          it('Then each tool continues the other tool refused reword the same way', async () => {
            // Arrange
            await refuse();
            for (const dir of [pair.peer, pair.ours]) {
              clearHookFlags(dir);
              truncateHookLog(dir);
            }
            const sut = tsgitStep;

            // Act
            const crossed = gitRebaseStep(pair.ours, '--continue');
            await sut(pair.peer, '--continue');

            // Assert
            expect(crossed.exitCode).toBe(0);
            expect(amendLog(pair.ours).map((line) => line.replace(/<\d+>/g, '<oid>'))).toEqual(
              amendLog(pair.peer).map((line) => line.replace(/<\d+>/g, '<oid>')),
            );
            expect(git(pair.ours, 'rev-parse', 'topic^{tree}')).toBe(
              git(pair.peer, 'rev-parse', 'topic^{tree}'),
            );
            expect(git(pair.ours, 'log', '-1', '--format=%s', 'topic')).toBe(
              git(pair.peer, 'log', '-1', '--format=%s', 'topic'),
            );
          });
        },
      );
    });
  });
});

/** main: a-b-c-d; `side` at b; `feat` off `side` adds f and tracks main. HEAD left on feat. */
function buildRevisionSides(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  for (const name of ['a', 'b', 'c', 'd']) commitFileNamed(dir, name);
  git(dir, 'branch', 'side', 'HEAD~2');
  git(dir, 'checkout', '-q', '-b', 'feat', 'side');
  commitFileNamed(dir, 'f');
  git(dir, 'config', 'branch.feat.remote', '.');
  git(dir, 'config', 'branch.feat.merge', 'refs/heads/main');
}

function commitFileNamed(dir: string, name: string): void {
  writeWork(dir, name, `${name}\n`);
  git(dir, 'add', name);
  gitCommit(dir, name);
}

/** base; X on base carries a mergetag and a custom header; Y on X. HEAD left on main. */
function buildHeadered(dir: string): void {
  runGit(['init', '-q', '-b', 'main', dir]);
  configGit(dir);
  commitFileNamed(dir, 'base');
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  const tree = git(dir, 'write-tree').trim();
  const identity = 'Ada <ada@example.com> 1700000000 +0000';
  const raw = `tree ${tree}\nparent ${base}\nauthor ${identity}\ncommitter ${identity}\nmergetag object ${base}\n type commit\n tag t\n tagger T <t@x> 1700000000 +0000\n \n t\nx-custom hello\n\nX subject\n`;
  const x = runGit(['-C', dir, 'hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
    input: raw,
  }).trim();
  git(dir, 'update-ref', 'refs/heads/main', x);
  writeWork(dir, 'y.txt', 'y\n');
  git(dir, 'add', 'y.txt');
  gitCommit(dir, 'Y subject');
}

/** A commit's headers past `committer`, as written. */
function extraHeaderLines(dir: string, rev: string): string {
  const raw = git(dir, 'cat-file', 'commit', rev);
  return raw
    .slice(0, raw.indexOf('\n\n'))
    .split('\n')
    .filter((line) => !/^(tree|parent|author|committer) /.test(line))
    .join('\n');
}

describe.skipIf(!GIT_AVAILABLE)('rebase continue commit hooks interop', () => {
  let pair: PeerPair;
  const COMMIT_HOOKS = [
    'pre-commit',
    'prepare-commit-msg',
    'commit-msg',
    'post-commit',
    'post-rewrite',
  ];

  beforeEach(async () => {
    pair = await makePeerPair('rebase-continue-hooks');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  /** base f=L; topic t1 adds a, t2 adds b, t3 sets f; main sets f too. */
  const buildConflicting = (dir: string): void => {
    runGit(['init', '-q', '-b', 'main', dir]);
    configGit(dir);
    writeWork(dir, 'f.txt', 'L\n');
    git(dir, 'add', 'f.txt');
    gitCommit(dir, 'base');
    git(dir, 'checkout', '-q', '-b', 'topic');
    for (const [rel, body, title] of [
      ['a.txt', 'a\n', 't1 subject'],
      ['b.txt', 'b\n', 't2 subject'],
      ['f.txt', 'TOPIC\n', 't3 subject'],
    ] as const) {
      writeWork(dir, rel, body);
      git(dir, 'add', rel);
      gitCommit(dir, title);
    }
    git(dir, 'checkout', '-q', 'main');
    writeWork(dir, 'f.txt', 'MAIN\n');
    git(dir, 'add', 'f.txt');
    gitCommit(dir, 'm1');
    git(dir, 'checkout', '-q', 'topic');
    installHookLog(dir, COMMIT_HOOKS);
  };

  const topicOid = (dir: string, nth: number): string => oidAt(dir, `topic~${3 - nth}`);

  const stopOn = async (picks: ReadonlyArray<readonly [string, number]>): Promise<void> => {
    for (const dir of [pair.peer, pair.ours]) buildConflicting(dir);
    const todo = (dir: string): ReadonlyArray<string> =>
      picks.map(([action, nth]) => `${action} ${topicOid(dir, nth)}`);
    gitRebaseTodo(pair.peer, 'main', todo(pair.peer));
    const repo = await openRepository({ cwd: pair.ours });
    try {
      await repo.rebase.run({
        upstream: 'main',
        interactive: picks.map(([action, nth]) => ({
          action: action as 'pick' | 'squash',
          oid: topicOid(pair.ours, nth),
        })),
      });
    } finally {
      await repo.dispose();
    }
    for (const dir of [pair.peer, pair.ours]) {
      writeWork(dir, 'f.txt', 'RESOLVED\n');
      git(dir, 'add', 'f.txt');
      truncateHookLog(dir);
    }
  };

  const continueBoth = async (): Promise<number> => {
    const peer = gitRebaseStep(pair.peer, '--continue');
    const repo = await openRepository({ cwd: pair.ours });
    try {
      await repo.rebase.continue();
    } finally {
      await repo.dispose();
    }
    return peer.exitCode;
  };

  /** The hook log, ids named by first appearance; git's editor template (comment lines, sizes, blanks) is the only difference. */
  const hookLines = (dir: string): ReadonlyArray<string> => {
    const seen: string[] = [];
    const named = (oid: string): string => {
      if (!seen.includes(oid)) seen.push(oid);
      return `<${seen.indexOf(oid)}>`;
    };
    return readHookLog(dir)
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#') && !/^[0-9]+$/.test(line))
      .map((line) => line.replace(/[0-9a-f]{40}/g, named));
  };

  describe('Given a pick stop resolved', () => {
    describe('When continued', () => {
      it('Then prepare-commit-msg and post-commit fire as in git, with no pre-commit or commit-msg', async () => {
        // Arrange
        await stopOn([
          ['pick', 1],
          ['pick', 2],
          ['pick', 3],
        ]);
        const sut = continueBoth;

        // Act
        const exitCode = await sut();

        // Assert
        expect(exitCode).toBe(0);
        expect(hookLines(pair.ours)).toEqual(hookLines(pair.peer));
        expect(hookLines(pair.ours).slice(0, 3)).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          't3 subject',
          'post-commit',
        ]);
      });
    });
  });

  describe('Given a meld stop resolved', () => {
    describe('When continued', () => {
      it('Then prepare-commit-msg, post-commit and post-rewrite amend fire as in git', async () => {
        // Arrange
        await stopOn([
          ['pick', 1],
          ['squash', 3],
        ]);
        const sut = continueBoth;

        // Act
        const exitCode = await sut();

        // Assert
        expect(exitCode).toBe(0);
        expect(hookLines(pair.ours)).toEqual(hookLines(pair.peer));
        expect(
          hookLines(pair.ours)
            .filter((line) => /^(pre-commit|prepare|commit-msg|post)/.test(line))
            .slice(0, 3),
        ).toEqual([
          'prepare-commit-msg COMMIT_EDITMSG message',
          'post-commit',
          'post-rewrite amend',
        ]);
      });
    });
  });
});

// ── mode-only sides and held paths, against twin histories ──────────────────

/** `main` is the branch and holds the picked commit; `side` is the upstream the pick is replayed onto. */
const rebaseTwins = async ({ peer, ours }: PeerPair): Promise<TwinRuns> => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, 'rebase', 'side']);
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.rebase
    .run({ upstream: 'side' })
    .then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, stderr, outcome };
};

/** The stop state without the commit ids, which carry the committer's clock. */
const rebaseState = (dir: string) => {
  const { head: _head, stopped: _stopped, ...rest } = twinState(dir);
  return {
    ...rest,
    tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
    rebasing: existsSync(path.join(dir, '.git', 'rebase-merge')),
    rebaseHead: existsSync(path.join(dir, '.git', 'REBASE_HEAD')),
  };
};

describe.skipIf(!GIT_AVAILABLE)('rebase interop — a side that changes the mode only', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('rebase-mode-only');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const SIDES = modeOnlySides('the branch', { name: 'upstream', verb: 'changes' });

  describe.each([
    { kind: 'binary', attributes: '' },
    { kind: 'text', attributes: 'f merge=custom' },
  ] as const)('Given a $kind file under the attributes "$attributes"', ({ kind, attributes }) => {
    const texts = TEXTS[kind];

    describe.each(SIDES)('When $who', ({ us, them }) => {
      it('Then both tools keep the new content as an executable and run no driver', async () => {
        // Arrange
        await buildTwins(pair, modeOnlyHistory({ us: them, them: us }, texts, attributes), [
          ...IDENTITY_CONFIG,
          ['merge.custom.driver', MARKING_DRIVER],
        ]);
        const sut = rebaseTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 0, outcome: 'rebased' });
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
        expect(rebaseState(pair.ours)).toEqual(rebaseState(pair.peer));
      });
    });
  });

  describe.each([
    { who: 'upstream holds the plain file', onto: 'plain', picked: 'exec' },
    { who: 'upstream holds the executable', onto: 'exec', picked: 'plain' },
  ] as const)('Given a symlink turned into one blob each way and $who', ({ onto, picked }) => {
    describe('When both tools rebase the branch onto upstream', () => {
      it('Then both stop on the conflict with the blob of upstream kept at its mode', async () => {
        // Arrange
        await buildTwins(
          pair,
          withRest({ f: ['link', 'A'] }, { f: [picked, 'A'] }, { f: [onto, 'B\n'] }),
          IDENTITY_CONFIG,
        );
        const sut = rebaseTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe('123');
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX && onto === 'exec' ? 'exec' : 'plain'} B\n`);
        expect(rebaseState(pair.ours)).toEqual(rebaseState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('rebase abbreviates its todo before the first pick', () => {
  const ROW_TIMEOUT = 60_000;
  const ENV = {
    ...runGitEnv(),
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_EDITOR: 'true',
  };
  const LINES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  const textOf = (lines: ReadonlyArray<string>): string => `${lines.join('\n')}\n`;
  /** What replaying y1 onto main writes for `k`: both sides' lines. */
  const mergedK = (last: string): string => textOf(['one', ...LINES.slice(1, 8), last]);

  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('rebase-abbrev');
  });
  afterEach(async () => {
    await pair.dispose();
  });

  const commitFiles = (dir: string, files: Record<string, string>, message: string): void => {
    for (const [rel, content] of Object.entries(files)) writeWork(dir, rel, content);
    git(dir, 'add', ...Object.keys(files));
    gitCommit(dir, message);
  };

  /** topic: y1 changes line 1 of `k` (and `g` when it must stop), y2 sets `f`, y3 adds `h`.
   *  extra, off the base too: x1 sets `f`. */
  const buildSides = (dir: string, shape: { tail: boolean; firstConflicts: boolean }): void => {
    runGit(['init', '-q', '-b', 'main', dir]);
    configGit(dir);
    git(dir, 'config', 'core.abbrev', '4');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'merge.conflictStyle', 'merge');
    commitFiles(dir, { k: textOf(LINES), f: 'base\n', g: 'base\n' }, 'base');
    git(dir, 'checkout', '-q', '-b', 'extra');
    commitFiles(dir, { f: 'EXTRA\n' }, 'x1');
    git(dir, 'checkout', '-q', '-b', 'topic', 'main');
    const y1 = { k: textOf(['one', ...LINES.slice(1)]) };
    commitFiles(dir, shape.firstConflicts ? { ...y1, g: 'TOPIC\n' } : y1, 'y1');
    commitFiles(dir, { f: 'TOPIC\n' }, 'y2');
    if (shape.tail) commitFiles(dir, { h: 'h\n' }, 'y3');
    git(dir, 'checkout', '-q', 'main');
  };

  const advanceMain = (dir: string, last: string): void => {
    commitFiles(dir, { k: textOf([...LINES.slice(0, 8), last]), f: 'MAIN\n', g: 'MAIN\n' }, 'm1');
    git(dir, 'checkout', '-q', 'topic');
  };

  const inBoth = (action: (dir: string) => void): void => {
    action(pair.peer);
    action(pair.ours);
  };

  /** Both repositories, with main chosen so that y1's merged `k` shares 4 digits with `rivalled`. */
  const seedColliding = (rivalled: string, tail: boolean): string => {
    inBoth((dir) => buildSides(dir, { tail, firstConflicts: false }));
    const prefix = oidAt(pair.peer, rivalled).slice(0, 4);
    const rival = findObjectWithPrefix(prefix, (counter) => ({
      type: 'blob',
      body: mergedK(`v${counter}`),
    }));
    inBoth((dir) => advanceMain(dir, rival.body.split('\n')[8] ?? ''));
    return runGit(['hash-object', '--stdin'], { input: rival.body }).trim();
  };

  const expectRivalInBoth = (rivalId: string, rivalled: string): void => {
    inBoth((dir) => {
      expect(git(dir, 'cat-file', '-t', rivalId).trim()).toBe('blob');
      expect(rivalId.slice(0, 4)).toBe(oidAt(dir, rivalled).slice(0, 4));
    });
  };

  const readGitDir = (dir: string, rel: string): string =>
    readFileSync(path.join(dir, '.git', rel), 'utf8');

  const stopOf = (dir: string) => ({
    f: readFileSync(path.join(dir, 'f'), 'utf8'),
    autoMerge: readGitDir(dir, 'AUTO_MERGE'),
    todo: ['done', 'git-rebase-todo', 'git-rebase-todo.backup'].map((name) =>
      readGitDir(dir, `rebase-merge/${name}`),
    ),
  });

  const labelLength = (dir: string): number =>
    /^>>>>>>> ([0-9a-f]+) /m.exec(readFileSync(path.join(dir, 'f'), 'utf8'))?.[1]?.length ?? 0;

  const expectSameStop = (length: number): void => {
    expect(labelLength(pair.peer)).toBe(length);
    expect(stopOf(pair.ours)).toEqual(stopOf(pair.peer));
  };

  const withRepo = async <T>(
    act: (repo: Awaited<ReturnType<typeof openRepository>>) => Promise<T>,
  ): Promise<T> => {
    const repo = await openRepository({ cwd: pair.ours });
    try {
      return await withFixedClock(() => act(repo));
    } finally {
      await repo.dispose();
    }
  };

  const picks = (...revs: ReadonlyArray<string>) =>
    revs.map((rev) => ({ action: 'pick' as const, oid: oidAt(pair.ours, rev) }));

  const FORMS = [
    { form: 'a plain', flags: [], input: () => ({}) },
    {
      form: 'an interactive',
      flags: ['-i'],
      input: (revs: ReadonlyArray<string>) => ({ interactive: picks(...revs) }),
    },
    { form: 'a --rebase-merges', flags: ['-r'], input: () => ({ rebaseMerges: true }) },
  ];

  const POSITIONS = [
    { position: 'the last pick', tail: false, rivalled: 'topic', revs: ['topic~1', 'topic'] },
    {
      position: 'a middle pick',
      tail: true,
      rivalled: 'topic~1',
      revs: ['topic~2', 'topic~1', 'topic'],
    },
  ];

  describe.each(POSITIONS)(
    "Given core.abbrev=4 and y1's merged blob sharing 4 digits with $position",
    ({ tail, rivalled, revs }) => {
      describe.each(FORMS)('When both tools run $form rebase', ({ flags, input }) => {
        it(
          'Then both label that pick with the 4 characters read before y1',
          async () => {
            // Arrange
            const rivalId = seedColliding(rivalled, tail);
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, 'rebase', ...flags, 'main'], {
              env: { ...ENV, GIT_SEQUENCE_EDITOR: 'true' },
            });
            const result = await sut((repo) =>
              repo.rebase.run({ upstream: 'main', ...input(revs) }),
            );

            // Assert
            expect(result.kind).toBe('conflict');
            expectRivalInBoth(rivalId, rivalled);
            expectSameStop(4);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe("Given core.abbrev=4 and y1's merged blob sharing 4 digits with the last step", () => {
    describe.each(['edit', 'reword', 'squash', 'fixup'] as const)(
      'When both tools rebase with a todo whose last step is a %s',
      (action) => {
        it(
          'Then both label that step with the 4 characters read before y1',
          async () => {
            // Arrange
            const rivalId = seedColliding('topic', false);
            const [first = '', last = ''] = ['topic~1', 'topic'].map((rev) =>
              oidAt(pair.ours, rev),
            );
            const todoFile = `${pair.peer}.todo`;
            writeFileSync(todoFile, `pick ${first}\n${action} ${last}\n`);
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, 'rebase', '-i', 'main'], {
              env: { ...ENV, GIT_SEQUENCE_EDITOR: `cp ${todoFile}` },
            });
            const result = await sut((repo) =>
              repo.rebase.run({
                upstream: 'main',
                interactive: [
                  { action: 'pick', oid: first },
                  action === 'reword'
                    ? { action, oid: last, message: 'y2' }
                    : { action, oid: last },
                ],
              }),
            );
            rmSync(todoFile);

            // Assert
            expect(result.kind).toBe('conflict');
            expectRivalInBoth(rivalId, 'topic');
            expect(labelLength(pair.peer)).toBe(4);
            expect(readFileSync(path.join(pair.ours, 'f'), 'utf8')).toBe(
              readFileSync(path.join(pair.peer, 'f'), 'utf8'),
            );
            expect(readGitDir(pair.ours, 'AUTO_MERGE')).toBe(readGitDir(pair.peer, 'AUTO_MERGE'));
          },
          ROW_TIMEOUT,
        );
      },
    );
  });

  describe.each(['--continue', '--skip'] as const)(
    'Given y1 stopped, its resolution writing a blob that shares 4 digits with y2',
    (step) => {
      describe(`When both tools run rebase ${step}`, () => {
        it(
          'Then both look y2 up at its pick and label it with 5 characters',
          async () => {
            // Arrange
            inBoth((dir) => buildSides(dir, { tail: false, firstConflicts: true }));
            inBoth((dir) => advanceMain(dir, 'nine'));
            const prefix = oidAt(pair.peer, 'topic').slice(0, 4);
            const resolution = findObjectWithPrefix(prefix, (counter) => ({
              type: 'blob',
              body: `resolved ${counter}\n`,
            }));
            tryRunGitWithExit(['-C', pair.peer, 'rebase', 'main'], { env: ENV });
            await withRepo((repo) => repo.rebase.run({ upstream: 'main' }));
            inBoth((dir) => {
              writeWork(dir, 'g', resolution.body);
              git(dir, 'add', 'g');
            });
            const sut = withRepo;

            // Act
            tryRunGitWithExit(['-C', pair.peer, 'rebase', step], { env: ENV });
            const result = await sut((repo) =>
              step === '--continue' ? repo.rebase.continue() : repo.rebase.skip(),
            );

            // Assert
            expect(result.kind).toBe('conflict');
            expect(labelLength(pair.peer)).toBe(5);
            expect(readFileSync(path.join(pair.ours, 'f'), 'utf8')).toBe(
              readFileSync(path.join(pair.peer, 'f'), 'utf8'),
            );
            expect(readGitDir(pair.ours, 'AUTO_MERGE')).toBe(readGitDir(pair.peer, 'AUTO_MERGE'));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe("Given an interactive todo naming a commit outside the default todo, y1's blob sharing 4 digits with it", () => {
    describe('When both tools rebase with that todo', () => {
      it(
        'Then both look it up at its pick and label it with 5 characters',
        async () => {
          // Arrange
          const rivalId = seedColliding('extra', false);
          const todo = picks('topic~1', 'extra');
          const todoFile = `${pair.peer}.todo`;
          writeFileSync(todoFile, todo.map(({ action, oid }) => `${action} ${oid}\n`).join(''));
          const sut = withRepo;

          // Act
          tryRunGitWithExit(['-C', pair.peer, 'rebase', '-i', 'main'], {
            env: { ...ENV, GIT_SEQUENCE_EDITOR: `cp ${todoFile}` },
          });
          const result = await sut((repo) =>
            repo.rebase.run({ upstream: 'main', interactive: todo }),
          );
          rmSync(todoFile);

          // Assert
          expect(result.kind).toBe('conflict');
          expectRivalInBoth(rivalId, 'extra');
          expect(labelLength(pair.peer)).toBe(5);
          expect(readFileSync(path.join(pair.ours, 'f'), 'utf8')).toBe(
            readFileSync(path.join(pair.peer, 'f'), 'utf8'),
          );
          expect(readGitDir(pair.ours, 'AUTO_MERGE')).toBe(readGitDir(pair.peer, 'AUTO_MERGE'));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
